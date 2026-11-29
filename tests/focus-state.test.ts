import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { characterNarrativeContext,narratorContext } from '../src/narrative-store.ts';
import { commitRestAction,sleepSnapshot } from '../src/sleep-state.ts';
import { attentionToken,executeInboxTool,messageAwareness,messageIsRead } from '../src/message-awareness.ts';
import { commitPhoneAttention,phoneAttentionContext,phoneAttentionState,validatePhoneAttention } from '../src/focus-state.ts';
import { memoryEvidence } from '../src/memory-evidence.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import type { NarrativeProvider,CharacterTurn } from '../src/narrative-types.ts';

const MINUTE=60_000;
const quiet=():CharacterTurn=>({psychology:{text:'继续专注眼前的活动，暂时没有查看手机。'},speech:[],actions:[],nextWakeMinutes:120,conversation:{next:'finish'}});
async function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-phone-focus-'));let kernel=new Kernel(dir);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),at=kernel.now(store);migrateNarrative(store,at);
  store.db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();
  store.set('next_wake_at',at+120*MINUTE);store.set('next_narrative_at',at+120*MINUTE);
  const provider:NarrativeProvider={narrate:async()=>({decision:{summary:'没有新变化',paragraphs:[],cast:[],continuity:'环境平静',nextEventMinutes:120}}),
    perceive:async()=>({decision:{summary:'无新感知',observations:[]}}),decideCharacter:async context=>validateCharacterTurn(quiet(),context)};
  kernel.narrativeProviders.set('fixture',provider);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,at,get kernel(){return kernel;},get store(){return kernel.store('fixture');},provider,
    now(){return kernel.now(kernel.store('fixture'));},time(at:number){const s=kernel.store('fixture');s.set('config',{...s.config,testNow:at});},
    async send(text:string){return await kernel.dispatch('send',{id:'fixture',text}) as {eventId:string};},
    restart(){kernel.close();kernel=new Kernel(dir);kernel.narrativeProviders.set('fixture',provider);}};
}
function focus(f:Awaited<ReturnType<typeof fixture>>,minutes=20){return f.store.transaction(()=>commitPhoneAttention(f.store,{mode:'focused',activity:'修整一张照片的色调',minutes},f.now(),'focus-decision'));}
const notifications=(store:any)=>Number(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='notification'").get().n);

test('phone attention contract requires explicit activity and bounded duration',()=>{
  assert.deepEqual(validatePhoneAttention({mode:'focused',activity:'校对文章',minutes:20}),{mode:'focused',activity:'校对文章',minutes:20});
  assert.deepEqual(validatePhoneAttention({mode:'conversation'}),{mode:'conversation'});
  for(const value of [{mode:'focused'},{mode:'focused',activity:'校对',minutes:0},{mode:'focused',activity:'校对',minutes:241},{mode:'conversation',minutes:10},{mode:'focused',activity:'',minutes:20}])assert.throws(()=>validatePhoneAttention(value));
});

test('explicit focus survives restart and retried commits do not extend its end',async t=>{
  const f=await fixture(t),before=attentionToken(f.store,f.now()),state=focus(f);
  assert.notEqual(attentionToken(f.store,f.now()),before);assert.equal(f.store.get('next_wake_at'),state.until);
  f.restart();f.time(f.at+MINUTE);
  assert.equal(phoneAttentionContext(f.store,f.now()).mode,'focused');
  assert.deepEqual(commitPhoneAttention(f.store,{mode:'focused',activity:'修整一张照片的色调',minutes:20},f.now(),'focus-decision'),state);
  assert.equal(phoneAttentionState(f.store)!.until,f.at+20*MINUTE);
});

test('ordinary active terminal conversation still receives each new message directly',async t=>{
  const f=await fixture(t),first=await f.send('你好'),second=await f.send('接着聊刚才的话题。');
  assert.equal(messageIsRead(f.store,first.eventId),true);assert.equal(messageIsRead(f.store,second.eventId),true);assert.equal(notifications(f.store),0);
});

test('focused messages produce one anonymous cue and leave all bodies outside character, narrator and memory',async t=>{
  const f=await fixture(t);focus(f);let calls=0;
  const texts=['保密标记甲：明天改时间。','保密标记乙：取消刚才的约定。','保密标记丙：请不要误解。'];
  f.provider.decideCharacter=async context=>{calls++;assert.equal(context.trigger.kind,'notification');for(const text of texts)assert.ok(!JSON.stringify(context).includes(text));return validateCharacterTurn(quiet(),context);};
  const sent=[];sent.push(await f.send(texts[0]!));await f.kernel.tickInstance('fixture');
  f.restart();sent.push(await f.send(texts[1]!));sent.push(await f.send(texts[2]!));
  for(let index=0;index<3;index++)await f.kernel.tickInstance('fixture');
  assert.equal(calls,1);assert.equal(notifications(f.store),1);
  assert.equal(messageAwareness(f.store,sent[0]!.eventId)!.decision,'focused_noticed');
  assert.equal(messageAwareness(f.store,sent[1]!.eventId)!.decision,'focused_background');
  for(const item of sent)assert.equal(messageIsRead(f.store,item.eventId),false);
  for(const source of [characterNarrativeContext(f.store,f.now()),narratorContext(f.store,f.now(),'检查'),memoryEvidence(f.store,f.now())]){
    for(const text of texts)assert.ok(!JSON.stringify(source).includes(text));
  }
});

test('opening the conversation explicitly breaks focus and acquires each original message once',async t=>{
  const f=await fixture(t);focus(f);const first=await f.send('先说第一件事。');f.time(f.at+MINUTE);const second=await f.send('第二件事改成这样。');
  const before=attentionToken(f.store,f.now()),opened=executeInboxTool(f.store,'read_messages',{},f.now(),'open-while-focused') as any;
  assert.equal(phoneAttentionContext(f.store,f.now()).mode,'conversation');assert.notEqual(attentionToken(f.store,f.now()),before);
  assert.deepEqual(opened.output.messages.map((item:any)=>[item.eventId,item.receivedAt]),[[first.eventId,f.at],[second.eventId,f.at+MINUTE]]);
  const revision=phoneAttentionState(f.store)!.revision;
  assert.deepEqual(executeInboxTool(f.store,'read_messages',{},f.now(),'open-while-focused'),opened);assert.equal(phoneAttentionState(f.store)!.revision,revision);
  const third=await f.send('打开之后的新消息。');assert.equal(messageIsRead(f.store,third.eventId),true);
});

test('focus expiry invalidates stale attention without replaying cues or acquiring old bodies',async t=>{
  const f=await fixture(t);focus(f,2);const sent=await f.send('专注期间留下的信息。');
  await f.kernel.tickInstance('fixture');const before=attentionToken(f.store,f.now()),count=notifications(f.store);
  f.time(f.at+2*MINUTE);assert.equal(phoneAttentionContext(f.store,f.now()).mode,'conversation');assert.notEqual(attentionToken(f.store,f.now()),before);
  assert.equal(phoneAttentionContext(f.store,f.now()).endedAt,f.now());
  assert.equal(messageIsRead(f.store,sent.eventId),false);assert.equal(notifications(f.store),count);
  commitPhoneAttention(f.store,{mode:'conversation'},f.now(),'back-to-phone');
  assert.equal(messageIsRead(f.store,sent.eventId),false,'choosing to return does not invent a read receipt');
  const next=await f.send('现在才到的新消息。');assert.equal(messageIsRead(f.store,next.eventId),true);
});

test('silent notifications do not interrupt focus and cannot reappear after its expiration',async t=>{
  const f=await fixture(t);focus(f,2);f.store.set('notification_environment',{mode:'silent',placement:'near',revision:1});
  const sent=await f.send('静音时的消息。');assert.equal(notifications(f.store),0);assert.equal(messageAwareness(f.store,sent.eventId)!.decision,'silent');
  f.time(f.at+3*MINUTE);assert.equal(notifications(f.store),0);assert.equal(messageIsRead(f.store,sent.eventId),false);
});

test('deep sleep takes priority over a previously chosen focus period',async t=>{
  const f=await fixture(t);focus(f,180);
  const rest=f.store.transaction(()=>commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:240,reason:'准备休息。'},'sleep','sleep-focus',f.now()));
  f.time(rest.asleepAt!+35*MINUTE);assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');
  const sent=await f.send('睡着时不要提前知道的消息。');assert.equal(messageAwareness(f.store,sent.eventId)!.decision,'deep_sleep');assert.equal(notifications(f.store),0);assert.equal(messageIsRead(f.store,sent.eventId),false);
  assert.equal(executeInboxTool(f.store,'read_messages',{},f.now(),'asleep-read').status,'failed');
});

test('an in-flight response loses authority when explicit focus changes the perception boundary',async t=>{
  const f=await fixture(t);let entered!:()=>void,finish!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),release=new Promise<void>(resolve=>{finish=resolve;});
  f.provider.decideCharacter=async context=>{entered();await release;return validateCharacterTurn({...quiet(),speech:[{to:'user',text:'这条旧回合回复不应提交。'}]},context);};
  await f.send('触发旧的交流回合。');const ticking=f.kernel.tickInstance('fixture');await started;
  focus(f);finish();await ticking;
  assert.equal(f.store.messages().filter(message=>message.direction==='out').length,0);
  assert.ok(f.store.db.prepare("SELECT 1 FROM runs WHERE status='stale'").get());
});
