import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Kernel } from '../src/kernel.ts';
import { reflectionConfig } from '../src/fast-reflection.ts';
import { jevConfig, type Judge, type JudgmentBatch, type JudgmentResult } from '../src/jev.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { prepareCharacterPrompt, validateCharacterTurn } from '../src/character-narrative.ts';
import { attentionBuffer, activityAttentionDiagnostics, type AttentionPlan } from '../src/activity-attention.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { messageIsRead } from '../src/message-awareness.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';

const MINUTE=60_000;
const plan:AttentionPlan={activity:'整理今天的照片',backgroundConditions:['普通街声无需暂停'],attendConditions:['有人说话或干扰累积到需要留意'],reviewAfterMinutes:10};
const quiet=():CharacterTurn=>({psychology:{text:'留意实际发生的事情。'},speech:[],actions:[],nextWakeMinutes:120});
const judgment=(batch:JudgmentBatch):JudgmentResult=>({provider:'jev',model:'jev-1.13.0',durationMs:1,
  answers:Object.fromEntries(Object.entries(batch.questions).map(([key,q])=>{const choice=key==='continuation'?'continue':'background';return[key,{type:'choice',choice,confidence:.99,probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k===choice?1:0]))}];}))});
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};}
function promptSurface(context:CharacterContext){return prepareCharacterPrompt(context).input;}
const count=(store:any,table:string,where='1=1')=>Number(store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n);
const status=(store:any,id:string)=>store.db.prepare('SELECT status FROM events WHERE id=?').get(id).status;

async function fixture(t:any,judge?:Judge){
  const root=mkdtempSync(join(tmpdir(),'ssai-activity-kernel-'));let role=0,jev=0,ordinal=0;
  let roleFn:(context:CharacterContext)=>CharacterTurn|Promise<CharacterTurn>=quiet;
  const wrapped:Judge={judge:async(batch,options)=>{jev++;return judge?judge.judge(batch,options):judgment(batch);}};
  const options={jev:wrapped,jevConfig:jevConfig({SSAI_JEV_MODE:'prefer'}),reflectionConfig:reflectionConfig({SSAI_REFLECTION_MODE:'direct'})};
  let kernel=new Kernel(root,options);
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const p: NarrativeProvider={
    narrate:async()=>({decision:{summary:'环境没有新的变化。',paragraphs:[],cast:[],continuity:'平静。',nextEventMinutes:120}}),
    perceive:async()=>({decision:{summary:'没有新的感知。',observations:[]}}),
    decideCharacter:async context=>{role++;return validateCharacterTurn(await roleFn(context),context);},
  };
  const initial=kernel.store('alice'),at=kernel.now(initial);migrateNarrative(initial,at);
  initial.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  initial.set('next_wake_at',at+2*86_400_000);initial.set('next_narrative_at',at+2*86_400_000);
  kernel.narrativeProviders.set('alice',p);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  const f={get kernel(){return kernel;},get store(){return kernel.store('alice');},get role(){return role;},get jev(){return jev;},
    now:()=>kernel.now(kernel.store('alice')),
    at(value:number){const s=kernel.store('alice');s.set('config',{...s.config,testNow:value});},
    set(fn:typeof roleFn){roleFn=fn;},
    send:(text='我去倒杯水，一会回来。')=>kernel.dispatch('send',{id:'alice',text}) as Promise<any>,
    tick:()=>kernel.tickInstance('alice'),
    restart(){kernel.close();kernel=new Kernel(root,options);kernel.narrativeProviders.set('alice',p);},
    observation(text='远处一辆车驶过，声响很快消失。'){
      const s=kernel.store('alice'),now=kernel.now(s),source=s.enqueue('perception',{},`source:${++ordinal}`,now);
      s.db.prepare("UPDATE events SET status='done' WHERE id=?").run(source.eventId);
      const entry=appendNovel(s,{id:`attention-perception:${ordinal}`,at:now,sourceEventId:source.eventId,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[],details:{sense:'hearing',actorIds:[],originalAt:now}});
      const event=s.enqueue('observation',{observations:[{id:entry.id,text,sense:'hearing'}]},`observation:${ordinal}`,now);
      return {...event,entry};
    },
    async acceptPlan(){roleFn=()=>({...quiet(),psychology:{text:'先整理照片，过一会再回头留意周围。',attentionPlan:plan}});const sent=await f.send('你先忙自己的事情吧。');await f.tick();assert.equal(status(f.store,sent.eventId),'done');assert.deepEqual(activityAttentionDiagnostics(f.store,f.now()).plan,plan);roleFn=quiet;},
  };
  return f;
}

test('accepted activity absorbs one ordinary observation with one Jev call and no role or state mutation',async t=>{
  const f=await fixture(t);await f.acceptPlan();const before=structuredClone(f.store.state),role=f.role,jev=f.jev;
  const event=f.observation();await f.tick();
  assert.equal(f.jev-jev,1);assert.equal(f.role-role,0);assert.equal(status(f.store,event.eventId),'attention_buffered');
  assert.deepEqual(f.store.state,before);assert.equal(attentionBuffer(f.store,f.now()).entries[0].id,event.entry.id);
  assert.equal(count(f.store,'runs',`event_id='${event.eventId}'`),0);
  const call=f.store.db.prepare("SELECT step FROM semantic_calls WHERE task='activity_attention' AND job_id=?").get(event.eventId) as any;
  assert.equal(JSON.parse(call.step).adopted,true);
});

test('subsequent user input skips Jev, sees background at its original time, and consumes only after acceptance',async t=>{
  const f=await fixture(t);await f.acceptPlan();const event=f.observation();await f.tick();f.restart();f.at(f.now()+MINUTE);
  const beforeJev=f.jev;let saw=false;
  f.set(context=>{
    assert.equal(context.trigger.kind,'user_message');assert.equal(context.reflection?.mode,'shallow');
    const entry=context.backgroundPerceptions?.find(entry=>entry.id===event.entry.id);assert.ok(entry);assert.equal(entry.at,event.entry.at);
    const prepared=prepareCharacterPrompt(context),surface=promptSurface(context);assert.ok(prepared.sourceIds.includes(event.entry.id));
    assert.ok(JSON.stringify(surface).includes(event.entry.text));assert.doesNotMatch(JSON.stringify(surface),new RegExp(event.entry.id));
    assert.match(surface.backgroundRecallNote,/原发生时间/);assert.equal(status(f.store,event.eventId),'attention_buffered');saw=true;
    return {...quiet(),speech:[{to:'user',text:'嗯，你回来了。'}]};
  });
  const sent=await f.send('我回来了。');await f.tick();
  assert.equal(saw,true);assert.equal(f.jev,beforeJev);assert.equal(status(f.store,event.eventId),'done');
  assert.equal(status(f.store,sent.eventId),'done');assert.equal(attentionBuffer(f.store,f.now()).events.length,0);
});

test('failed character generation preserves buffered perception across retries',async t=>{
  const f=await fixture(t);await f.acceptPlan();const event=f.observation();await f.tick();
  f.set(context=>{assert.ok(context.backgroundPerceptions?.some(entry=>entry.id===event.entry.id));throw Error('isolated generation failure');});
  const sent=await f.send('我刚刚回来了。');await f.tick();
  assert.equal(status(f.store,event.eventId),'attention_buffered');assert.equal(status(f.store,sent.eventId),'pending');
  assert.equal(attentionBuffer(f.store,f.now()).events.length,1);
  const retry=f.store.db.prepare('SELECT due_at FROM events WHERE id=?').get(sent.eventId) as any;
  f.at(retry.due_at+1);f.set(()=>quiet());await f.tick();
  assert.equal(status(f.store,sent.eventId),'done');assert.equal(status(f.store,event.eventId),'done');
});

test('forgotten background sources are never replayed and do not cause endless review wakes',async t=>{
  const f=await fixture(t);await f.acceptPlan();const event=f.observation();await f.tick();
  await f.kernel.dispatch('memory_forget',{id:'alice',key:'forgotten-background'});
  f.set(context=>{assert.ok(!context.backgroundPerceptions?.length);assert.ok(!JSON.stringify(promptSurface(context)).includes(event.entry.text));return quiet();});
  const sent=await f.send('我回来了。');await f.tick();assert.equal(status(f.store,sent.eventId),'done');
  assert.equal(activityAttentionDiagnostics(f.store,f.now()).bufferCount,0);assert.equal(status(f.store,event.eventId),'done');
  assert.equal(activityAttentionDiagnostics(f.store,f.now()).nextReviewAt,null);
});

test('activity review runs at plan deadline independently of a much later next_wake',async t=>{
  const f=await fixture(t);await f.acceptPlan();const event=f.observation();await f.tick();
  const review=activityAttentionDiagnostics(f.store,f.now());assert.ok(review.nextReviewAt!<f.store.get<number>('next_wake_at')!);
  f.at(review.nextReviewAt!);let saw=false;const role=f.role;
  f.set(context=>{assert.equal(context.trigger.kind,'wake');assert.equal(context.trigger.body.attentionReview,true);assert.ok(context.backgroundPerceptions?.length);saw=true;return quiet();});
  await f.tick();assert.equal(saw,true);assert.equal(f.role-role,1);assert.equal(status(f.store,event.eventId),'done');
});

test('sleep prevents a due activity review from waking the role or consuming its buffer',async t=>{
  const f=await fixture(t);await f.acceptPlan();const event=f.observation();await f.tick();
  const rest=f.store.transaction(()=>commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'现在休息。'},'sleep','attention-sleep',f.now()));
  f.at(rest.asleepAt!+35*MINUTE);assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');const role=f.role,jev=f.jev;
  await f.tick();await f.tick();assert.equal(f.role,role);assert.equal(f.jev,jev);
  assert.equal(status(f.store,event.eventId),'attention_buffered');assert.equal(activityAttentionDiagnostics(f.store,f.now()).bufferCount,1);
  assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');
});

for(const change of ['user','notification','pause','sleep'] as const)test(`in-flight attention judgment cannot commit after ${change} changes the boundary`,async t=>{
  const started=deferred(),release=deferred();const f=await fixture(t,{judge:async batch=>{started.resolve();await release.promise;return judgment(batch);}});
  await f.acceptPlan();const event=f.observation(),role=f.role,version=f.store.state.version;
  if(change==='notification')f.store.set('phone_attention_until',0);
  const ticking=f.tick();await started.promise;
  if(change==='user')await f.send('等等，先听我说件事。');
  if(change==='notification'){
    const sent=await f.send('尚未查看的通知正文，不能提前进入注意判断。');
    assert.equal(messageIsRead(f.store,sent.eventId),false);assert.equal(status(f.store,sent.eventId),'unread');
    assert.equal(count(f.store,'events',"kind='notification' AND status='pending'"),1);
  }
  if(change==='pause')f.store.set('config',{...f.store.config,paused:true});
  if(change==='sleep')f.store.transaction(()=>commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'休息一下。'},'sleep','inflight-sleep',f.now()));
  release.resolve();await ticking;
  assert.equal(f.role,role);assert.equal(f.store.state.version,version);assert.equal(status(f.store,event.eventId),'pending');
  assert.equal(attentionBuffer(f.store,f.now()).events.length,0);
  const call=f.store.db.prepare("SELECT step FROM semantic_calls WHERE task='activity_attention' AND job_id=?").get(event.eventId) as any;
  assert.equal(JSON.parse(call.step).adopted,false);
});

test('a shallow deepen proposal does not install an activity plan before deeper thought accepts',async t=>{
  const f=await fixture(t);let calls=0;
  f.set(context=>{calls++;return {...quiet(),psychology:context.reflection?.mode==='shallow'?{text:'这件事还要再想想。',deepen:true,attentionPlan:plan}:{text:'先把这件事想明白。',attentionPlan:null}};});
  const sent=await f.send();await f.tick();assert.equal(calls,2);assert.equal(status(f.store,sent.eventId),'done');
  assert.equal(activityAttentionDiagnostics(f.store,f.now()).plan,null);
});

test('dream-generated activity plans are rejected and sleeping background remains unconsumed',async t=>{
  const f=await fixture(t);await f.acceptPlan();const event=f.observation();await f.tick();
  const rest=f.store.transaction(()=>commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'整晚休息。'},'sleep','dream-sleep',f.now()));
  let rem=rest.asleepAt!;
  while(rem<rest.plannedWakeAt!){f.at(rem);if(sleepSnapshot(f.store,rem).stage==='rem')break;rem+=MINUTE;}
  assert.equal(sleepSnapshot(f.store,f.now()).stage,'rem');let dreamed=false;const version=f.store.state.version;
  f.set(context=>{assert.equal(context.trigger.kind,'dream');assert.equal(context.backgroundPerceptions,undefined);dreamed=true;return {...quiet(),psychology:{text:'梦中还在看那些照片。',dream:'照片在梦里变成了流动的河。',attentionPlan:plan}};});
  await f.tick();assert.equal(dreamed,true);assert.equal(f.store.state.version,version);
  assert.match(f.store.get<string>('last_error')!,/REM回合/);assert.equal(status(f.store,event.eventId),'attention_buffered');
  f.set(()=>({...quiet(),psychology:{text:'梦里的照片模糊地流动。',dream:'照片变成了流动的河。'}}));
  await f.kernel.dispatch('retry',{id:'alice'});await f.tick();assert.equal(activityAttentionDiagnostics(f.store,f.now()).plan,null);
  assert.equal(status(f.store,event.eventId),'attention_buffered');
});
