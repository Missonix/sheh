import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { messageIsRead } from '../src/message-awareness.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import { applyReminderRequest } from '../src/reminders.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';

const MINUTE=60_000;
const dream=():CharacterTurn=>({psychology:{text:'意识里浮现白天见过的海边。',dream:'梦里海岸的路变成了一条长长的走廊。',emotionDelta:{valence:0.05,arousal:0}},speech:[],actions:[],nextWakeMinutes:120});
function provider(overrides:Partial<NarrativeProvider>={}):NarrativeProvider{return{
  narrate:async()=>({decision:{summary:'世界照常继续。',paragraphs:[],cast:[],continuity:'窗外安静。',nextEventMinutes:120}}),
  perceive:async()=>({decision:{summary:'没有新的外部感知。',observations:[]}}),
  decideCharacter:async context=>validateCharacterTurn(dream(),context),...overrides,
};}
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-sleep-alarms-dreams-'));let kernel=new Kernel(root),p=provider();
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('alice'),now=kernel.now(store);migrateNarrative(store,now);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  store.set('next_wake_at',now+2*86_400_000);store.set('next_narrative_at',now+2*86_400_000);
  kernel.narrativeProviders.set('alice',p);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  return{get kernel(){return kernel;},get store(){return kernel.store('alice');},now:()=>kernel.now(kernel.store('alice')),
    at(at:number){const s=kernel.store('alice');s.set('config',{...s.config,testNow:at});},
    set(next:Partial<NarrativeProvider>){p=provider(next);kernel.narrativeProviders.set('alice',p);},
    async send(text:string){return await kernel.dispatch('send',{id:'alice',text}) as any;},
    async tick(count=1){for(let i=0;i<count;i++)await kernel.tickInstance('alice');},
    restart(){kernel.close();kernel=new Kernel(root);kernel.narrativeProviders.set('alice',p);},
    sleep(minutes=480){const s=kernel.store('alice');return s.transaction(()=>commitRestAction(s,{kind:'rest',action:'sleep',durationMinutes:minutes,reason:'现在安静休息。'},'sleep',`sleep-${kernel.now(s)}`,kernel.now(s)));},
  };
}
const count=(store:any,table:string,where='1=1')=>Number(store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n);

// These tests use temporary instances, simulated time and synthetic providers only.
test('each actually visited REM cycle generates at most one private dream across restarts, with no unread-message knowledge or offline dream backfill',async t=>{
  const f=await fixture(t),secret='未读秘密：明天搬去火星上的红色房子。';
  appendNovel(f.store,{id:'before-sleep-seaside',at:f.now(),sourceEventId:'known',author:'character',kind:'psychology',text:'白天确实去海边散步，看到了海岸的路。',knownBy:['character'],sourceIds:[]});
  const rest=f.sleep(),onset=rest.asleepAt!;f.at(onset+35*MINUTE);
  const message=await f.send(secret);assert.equal(messageIsRead(f.store,message.eventId),false);
  let calls=0;const contexts:CharacterContext[]=[];
  f.set({decideCharacter:async context=>{
    calls++;contexts.push(context);assert.equal(context.trigger.kind,'dream');assert.equal(context.narrative.rest?.stage,'rem');
    assert.ok(!JSON.stringify(context).includes(secret));assert.ok(JSON.stringify(context).includes('白天确实去海边散步'));
    return validateCharacterTurn(dream(),context);
  }});
  f.at(onset+80*MINUTE);assert.equal(sleepSnapshot(f.store,f.now()).stage,'rem');await f.tick(3);
  assert.equal(calls,1);f.restart();await f.tick(2);assert.equal(calls,1);
  f.at(onset+90*MINUTE+80*MINUTE);await f.tick(2);assert.equal(calls,2);
  f.restart();f.at(onset+3*90*MINUTE+80*MINUTE);await f.tick(2);assert.equal(calls,3);
  assert.deepEqual(contexts.map(context=>context.narrative.rest!.cycle),[1,2,4]);
  assert.equal(count(f.store,'narrative_entries',"kind='dream'"),3);
  assert.equal(count(f.store,'messages',"direction='out'"),0);assert.equal(count(f.store,'actions'),0);
  assert.equal(count(f.store,'events',"kind='dream' AND status='done'"),3);assert.equal(messageIsRead(f.store,message.eventId),false);
});

test('REM validation prevents speech, tools, relationship updates, durable memories and external confirmation',async t=>{
  const f=await fixture(t),rest=f.sleep();f.at(rest.asleepAt!+80*MINUTE);let calls=0;
  f.set({decideCharacter:async context=>{
    calls++;
    const attempts=[
      {...dream(),speech:[{to:'user',text:'梦里直接回复你。'}]},
      {...dream(),actions:[{kind:'tool',tool:'read_messages',args:{}}]},
      {...dream(),actions:[{kind:'rest',action:'wake',reason:'从梦里自行读取消息。'}]},
      {...dream(),psychology:{...dream().psychology,relationshipDelta:{trust:0.01,familiarity:0,affinity:0.01}}},
      {...dream(),psychology:{...dream().psychology,memories:[{key:'dream.fact',kind:'user_fact',content:'梦中的猜测不能变成用户事实。',confidence:1}]}},
      {...dream(),psychology:{...dream().psychology,confirmFields:['focus']}},
      {...dream(),conversation:{next:'continue'}},
    ];
    for(const turn of attempts)assert.throws(()=>validateCharacterTurn(turn,context),/REM|心理|梦境|睡眠/);
    assert.equal(validateCharacterTurn({...dream(),psychology:{...dream().psychology,scope:'brief'}},context).turn.psychology.scope,'brief');
    return validateCharacterTurn(dream(),context);
  }});
  const relationship={...f.store.state.relationship};await f.tick();
  assert.equal(calls,1);assert.deepEqual(f.store.state.relationship,relationship);
  assert.equal(count(f.store,'messages',"direction='out'"),0);assert.equal(count(f.store,'actions'),0);
});

test('a REM result crossing into the next stage is stale and cannot write a historical dream',async t=>{
  const f=await fixture(t),rest=f.sleep(),onset=rest.asleepAt!;f.at(onset+80*MINUTE);
  let calls=0;
  f.set({decideCharacter:async context=>{calls++;f.at(onset+91*MINUTE);return validateCharacterTurn(dream(),context);}});
  await f.tick();assert.equal(calls,1);assert.equal(count(f.store,'narrative_entries',"kind='dream'"),0);
  assert.equal(count(f.store,'runs',"status='stale'"),1);await f.tick();
  assert.equal(count(f.store,'events',"kind='dream' AND status='superseded'"),1);
});

test('an accepted alarm wakes deep sleep and delivers once at its due time without model calls, including restart and exhausted model budget',async t=>{
  const f=await fixture(t),acceptedAt=f.now(),request='60分钟后提醒我检查时间。',text='约定的时间到了，记得检查一下。';
  const sent=await f.send(request);
  const operation=f.store.transaction(()=>{
    const result=applyReminderRequest(f.store,sent.eventId,request,acceptedAt,acceptedAt,{deliveryText:text});
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(sent.eventId);return result;
  });
  assert.equal(operation?.kind,'schedule');
  const rest=f.sleep();f.store.set('config',{...f.store.config,maxDailyCalls:0});
  let calls=0;f.set({decideCharacter:async()=>{calls++;throw new Error('An accepted alarm must not need inference');}});
  const dueAt=acceptedAt+60*MINUTE;f.at(dueAt-1);assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');
  await f.kernel.tickReminders();assert.equal(count(f.store,'messages',"direction='out'"),0);
  f.restart();f.at(dueAt);await f.kernel.tickReminders();await f.kernel.tickReminders();
  assert.equal(sleepSnapshot(f.store,f.now()).stage,'awake');assert.equal(sleepSnapshot(f.store,f.now()).inertia>0,true);
  f.restart();await f.kernel.tickReminders();assert.equal(calls,0);
  const reminders=f.store.db.prepare('SELECT status,due_at,delivered_at FROM reminders').all() as any[];
  assert.deepEqual(reminders.map(row=>({...row})),[{status:'delivered',due_at:dueAt,delivered_at:dueAt}]);
  const messages=f.store.messages().filter(message=>message.direction==='out');
  assert.equal(messages.length,1);assert.equal(messages[0].text,text);assert.equal(messages[0].createdAt,dueAt);
  assert.equal(count(f.store,'narrative_entries',"id LIKE 'alarm-wake:%'"),1);
  assert.equal(count(f.store,'narrative_entries',"id LIKE 'reminder-delivery:%'"),1);
  const previous=f.store.db.prepare("SELECT ends_at,planned_until FROM character_rest WHERE id=?").get(rest.periodId!) as any;
  assert.equal(previous.ends_at,dueAt);assert.equal(previous.planned_until,rest.plannedWakeAt,'the originally accepted sleep plan remains auditable');
});
