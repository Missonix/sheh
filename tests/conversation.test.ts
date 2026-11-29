import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { buildCharacterPrompt, prepareCharacterPrompt, validateCharacterTurn } from '../src/character-narrative.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { currentConversation, prepareConversation, reflectionAudit } from '../src/conversation.ts';
import { messageReceipt } from '../src/diagnostics.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';

const minute=60_000;
const quiet=():CharacterTurn=>({psychology:{text:'想清楚当前这一点。'},speech:[],actions:[],nextWakeMinutes:120});
const continuing=(text='先说已经明确的部分。'):CharacterTurn=>({...quiet(),psychology:{text:'先表达当前判断，另有一点需要组织。',scope:'brief'},speech:text?[{to:'user',text}]:[],conversation:{next:'continue',focus:'讨论当前问题',openPoints:['尚需组织的另一点'],reflectionScope:'extended'}});
const provider=(decide:(c:CharacterContext)=>Promise<CharacterTurn>|CharacterTurn):NarrativeProvider=>({
  narrate:async()=>({decision:{summary:'无新事件',paragraphs:[],cast:[],continuity:'场景平静',nextEventMinutes:120}}),
  perceive:async()=>({decision:{summary:'无新感知',observations:[]}}),
  decideCharacter:async c=>validateCharacterTurn(await decide(c),c),
});
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-conversation-'));let k=new Kernel(root);
  await k.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const s=k.store('alice');migrateNarrative(s,k.now(s));s.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  s.set('next_wake_at',k.now(s)+120*minute);s.set('next_narrative_at',k.now(s)+120*minute);
  k.narrativeProviders.set('alice',provider(quiet));
  t.after(()=>{if(!k.closed)k.close();rmSync(root,{recursive:true,force:true});});
  return {root,get k(){return k;},get s(){return k.store('alice');},now(){return k.now(k.store('alice'));},
    advance(ms=1000){const s=k.store('alice');s.set('config',{...s.config,testNow:k.now(s)+ms});},
    set(fn:(c:CharacterContext)=>Promise<CharacterTurn>|CharacterTurn){k.narrativeProviders.set('alice',provider(fn));},
    async send(text='想聊聊这件事',key?:string){return k.dispatch('send',{id:'alice',text,...(key?{key}:{})}) as Promise<any>;},
    async tick(){await k.tickInstance('alice');},
    restart(){k.close();k=new Kernel(root);k.narrativeProviders.set('alice',provider(quiet));}};
}
const count=(s:any,table:string,where='1=1')=>Number(s.db.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get().n);

test('multiple silent steps can produce one complete long message; receipts follow the root across restart',async t=>{
  const f=await fixture(t);const sent=await f.send();f.set(()=>({...continuing(''),conversation:{...continuing().conversation!,draft:'尚未发表的长文草稿'}}));await f.tick();
  assert.equal(count(f.s,'messages',"direction='out'"),0);assert.equal(messageReceipt(f.s,f.k.status('alice'),sent.eventId).stage,'thinking');
  assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),1);
  const first=currentConversation(f.s)!;f.restart();f.advance();f.set(c=>{assert.equal(c.conversation?.episode?.draft,'尚未发表的长文草稿');assert.equal(c.conversation?.preferredScope,'extended');return continuing('');});await f.tick();
  f.advance();const long='这是认真组织后才决定表达的话。'.repeat(110);
  f.set(c=>{assert.equal(c.conversation?.episode?.step,2);return {...quiet(),speech:[{to:'user',text:long}],conversation:{next:'finish'}};});await f.tick();await f.tick();
  assert.equal(count(f.s,'messages',"direction='out'"),1);assert.equal(f.s.messages().at(-1)?.text,long);assert.equal(count(f.s,'conversation_steps'),3);
  assert.equal(currentConversation(f.s)?.id,first.id);assert.equal(currentConversation(f.s)?.draft,'');
  const receipt=messageReceipt(f.s,f.k.status('alice'),sent.eventId,f.s.messages().at(-1)!.id);assert.equal(receipt.replyCount,1);assert.equal(receipt.stage,'replied');assert.equal(receipt.displayed,true);
});

test('one followed by two messages is model selected and each step retains prior actual speech',async t=>{
  const f=await fixture(t);await f.send();f.set(()=>continuing());await f.tick();f.advance();
  f.set(c=>{assert.ok(c.recentMessages.some(m=>m.text==='先说已经明确的部分。'));return {...quiet(),speech:[{to:'user',text:'这里还有一件相关的事。'},{to:'user',text:'这是刚刚组织好的补充。'}],conversation:{next:'wait_user'}};});await f.tick();
  assert.equal(count(f.s,'messages',"direction='out'"),3);assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),0);
  // Unrelated life thought cannot silently retrieve or replay the waiting draft.
  f.s.enqueue('wake',{reason:'生活仍在继续'},'life-test',f.now());f.set(c=>{assert.equal(c.conversation?.episode,null);return quiet();});await f.tick();assert.equal(currentConversation(f.s)?.status,'wait_user');
});

test('changing psychological output preference never changes fitted input, memory, history, or input budget',async t=>{
  const f=await fixture(t);await f.send();let ctx!:CharacterContext;f.set(c=>{ctx=structuredClone(c);return quiet();});await f.tick();
  ctx.narrative.recentExperience=Array.from({length:150},(_,i)=>({id:`e${i}`,seq:i+1,at:ctx.now-1000,sourceEventId:'source',kind:'perception' as const,author:'perception' as const,knownBy:['character'],sourceIds:[],text:'保留原文和来源。'.repeat(100)}));
  const before=structuredClone(ctx);const parts=['brief','normal','extended'].map(scope=>{ctx.conversation!.preferredScope=scope as any;return buildCharacterPrompt(ctx).split('角色收到的上下文：\n')[1];});
  assert.equal(parts[0],parts[1]);assert.equal(parts[1],parts[2]);assert.deepEqual(ctx.memories,before.memories);assert.deepEqual(ctx.recentMessages,before.recentMessages);assert.deepEqual(ctx.narrative,before.narrative);
  const short={...quiet(),psychology:{text:'新理解。'.repeat(80),scope:'brief' as const}};
  assert.equal(validateCharacterTurn(short,ctx).turn.psychology.text,short.psychology.text,'soft targets do not truncate or reject');
  assert.equal(reflectionAudit(short,'normal').exceeded,true);
});

test('new input interrupts a running continuation; no stale messages, actions or state deltas commit',async t=>{
  const f=await fixture(t);await f.send();f.set(()=>continuing());await f.tick();f.advance();
  let release!:(t:CharacterTurn)=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);
  f.set(async()=>{entered();return new Promise(r=>release=r);});const running=f.tick();await started;
  const state=structuredClone(f.s.state);await f.send('先别继续讲了，我现在忙。');
  release({...continuing('过时的后续消息'),psychology:{text:'过时决定',relationshipDelta:{trust:.05,familiarity:.05,affinity:.05}},actions:[{kind:'tool',tool:'write_note',args:{path:'stale.txt',content:'不得执行'}}]});await running;
  assert.deepEqual(f.s.state,state);assert.equal(count(f.s,'actions'),0);assert.equal(count(f.s,'messages',"direction='out'"),1);
  assert.equal(count(f.s,'runs',"status='stale'"),1);assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),0);
  f.set(c=>{assert.equal(c.trigger.kind,'user_message');assert.equal(c.conversation?.episode?.status,'interrupted');return {...quiet(),speech:[{to:'user',text:'好，你先忙。'}]};});await f.tick();
  assert.equal(count(f.s,'messages',"direction='out'"),2);assert.equal(currentConversation(f.s)?.status,'finish');
});

test('maximum control fields cannot crowd out the original input or exceed adapter prompt capacity',async t=>{
  const f=await fixture(t);await f.send();let ctx!:CharacterContext;f.set(c=>{ctx=structuredClone(c);return quiet();});await f.tick();
  ctx.persona.communicationStyle='风格'.repeat(600);
  ctx.conversation!.episode={id:'e',revision:1,rootEventId:'original',status:'continue',focus:'关注'.repeat(150),openPoints:Array(6).fill('尚未表达'.repeat(75)),draft:'草稿'.repeat(3000),reflectionScope:'extended',step:1,automaticSteps:0,inboundRevision:1,createdAt:ctx.now,updatedAt:ctx.now,nextAt:ctx.now};
  ctx.conversation!.newerInputs=Array.from({length:8},(_,i)=>({eventId:`later${i}`,at:ctx.now,text:'新输入'.repeat(300)}));ctx.conversation!.newerInputCount=8;
  ctx.narrative.recentExperience=Array.from({length:150},(_,i)=>({id:`e${i}`,seq:i+1,at:ctx.now-1000,sourceEventId:'source',kind:'perception' as const,author:'perception' as const,knownBy:['character'],sourceIds:[],text:'历史资料'.repeat(100)}));
  const prompt=buildCharacterPrompt(ctx);assert.ok(Buffer.byteLength(prompt)<=96*1024,`prompt is ${Buffer.byteLength(prompt)} bytes`);
  assert.match(prompt,/只读到了这一部分|尚未全部展开|部分内容|只展开了部分|尚未读完/);assert.equal(prepareCharacterPrompt(ctx).input.trigger.body.text,ctx.trigger.body.text);
});

test('an interrupted initial input is retained; retry sees later notices without marking them processed',async t=>{
  const f=await fixture(t),first=await f.send('我先说第一句。');let release!:(t:CharacterTurn)=>void,entered!:()=>void;const ready=new Promise<void>(r=>entered=r);
  f.set(async()=>{entered();return new Promise(r=>release=r);});const run=f.tick();await ready;const second=await f.send('先别回答上一句。');release(continuing('过时回答'));await run;
  assert.equal(count(f.s,'messages',"direction='out'"),0);
  f.set(c=>{assert.equal(c.trigger.id,first.eventId);assert.equal(c.conversation?.newerInputs[0]?.eventId,second.eventId);return quiet();});await f.tick();
  assert.equal(f.s.db.prepare('SELECT status FROM events WHERE id=?').get(second.eventId)?.status,'pending');
  f.set(c=>{assert.equal(c.trigger.id,second.eventId);return {...quiet(),speech:[{to:'user',text:'好，我先听你说。'}]};});await f.tick();assert.equal(count(f.s,'messages',"direction='out'"),1);
});

test('new input before continuation starts takes priority and duplicate input does not invalidate a step',async t=>{
  const f=await fixture(t);await f.send('第一句','first');f.set(()=>continuing());await f.tick();const rev=currentConversation(f.s)!.revision;
  await f.send('第一句','first');assert.equal(currentConversation(f.s)!.revision,rev);
  await f.send('第二句');f.advance();f.set(c=>{assert.equal(c.trigger.kind,'user_message');return quiet();});await f.tick();assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),0);
});

test('tool waits bind the real action and only resume on its receipt, never through a timer',async t=>{
  const f=await fixture(t);await f.send();f.set(()=>({...quiet(),actions:[{kind:'tool',tool:'write_note',args:{path:'notes/test.md',content:'真实工具调用'}}],conversation:{next:'wait_event',waitingFor:'tool',openPoints:['核对写入结果']}}));await f.tick();
  const e=currentConversation(f.s)!;assert.ok(e.waitingActionId);assert.equal(count(f.s,'events',"kind='conversation'"),0);
  f.set(c=>{assert.equal(c.trigger.kind,'tool_result');assert.equal(c.conversation?.episode?.id,e.id);assert.equal(c.trigger.body.status,'succeeded');return {...quiet(),speech:[{to:'user',text:'写好了。'}],conversation:{next:'finish'}};});await f.tick();
  assert.equal(count(f.s,'actions'),1);assert.equal(count(f.s,'conversation_steps'),2);
});

test('protocol validates real progress, waits and sleep; legacy turns remain valid when disabled',async t=>{
  const f=await fixture(t);const msg=await f.send();let ctx!:CharacterContext;f.set(c=>{ctx=c;return quiet();});await f.tick();
  for(const conversation of [{next:'continue'},{next:'wait_user',revisitAfterSeconds:3},{next:'wait_event',waitingFor:'tool'},{next:'continue',openPoints:['一点'],revisitAfterSeconds:NaN},{next:'invented'}])assert.throws(()=>validateCharacterTurn({...quiet(),conversation},ctx));
  assert.throws(()=>validateCharacterTurn({...continuing(),actions:[{kind:'rest',action:'sleep',reason:'休息',durationMinutes:30}]},ctx));
  assert.throws(()=>validateCharacterTurn({...quiet(),psychology:{text:'思考',scope:'invalid'}},ctx));
  await f.k.dispatch('conversation_config',{id:'alice',enabled:false});const off={...ctx,conversation:undefined};assert.ok(validateCharacterTurn(quiet(),off));assert.throws(()=>validateCharacterTurn(continuing(),off));
  assert.equal(prepareConversation(f.s,{id:msg.eventId,kind:'user_message',body:{},createdAt:f.now()}),undefined);
});

test('unused optional conversation fields may be null without inventing a wait or continuation',async t=>{
  const f=await fixture(t);await f.send();let ctx!:CharacterContext;f.set(c=>{ctx=c;return quiet();});await f.tick();
  for (const next of ['finish','wait_user'] as const) {
    const input={next,focus:null,openPoints:null,draft:null,reflectionScope:null,revisitAfterSeconds:null,waitingFor:null};
    assert.deepEqual(validateCharacterTurn({...quiet(),conversation:input} as any,ctx).turn.conversation,{next});
    assert.equal(input.waitingFor,null,'validation does not mutate the model output');
    assert.deepEqual(validateCharacterTurn({...quiet(),conversation:{next,waitingFor:'  ',reflectionScope:''}} as any,ctx).turn.conversation,{next});
  }
  assert.deepEqual(validateCharacterTurn({...quiet(),conversation:{next:'continue',openPoints:['还有一点要想清楚'],waitingFor:null,revisitAfterSeconds:null}} as any,ctx).turn.conversation,
    {next:'continue',openPoints:['还有一点要想清楚']});
  assert.deepEqual(validateCharacterTurn({...quiet(),conversation:{next:'wait_event',waitingFor:'world',revisitAfterSeconds:null}} as any,ctx).turn.conversation,
    {next:'wait_event',waitingFor:'world'});
});

test('empty normalization cannot erase real contradictory control fields or authorize tools',async t=>{
  const f=await fixture(t);await f.send();let ctx!:CharacterContext;f.set(c=>{ctx=c;return quiet();});await f.tick();
  const invalid=[
    {next:'finish',waitingFor:'world'}, {next:'wait_user',waitingFor:'tool'},
    {next:'continue',openPoints:['未完成'],waitingFor:'world'},
    {next:'finish',revisitAfterSeconds:1}, {next:'finish',revisitAfterSeconds:''},
    {next:'wait_event',waitingFor:null}, {next:'wait_event',waitingFor:''},
    {next:'wait_event',waitingFor:'tool'}, {next:'wait_event',waitingFor:'user'},
    {next:'wait_user',waitingFor:false}, {next:'finish',reflectionScope:'invented'},
    {next:'continue',openPoints:null}, {next:null,waitingFor:null},
    {next:'finish',invented:null}, {next:['finish']},
    {next:'wait_event',waitingFor:['world']}, {next:'finish',reflectionScope:['normal']},
  ];
  for (const conversation of invalid) {
    assert.throws(()=>validateCharacterTurn({...quiet(),conversation} as any,ctx),JSON.stringify(conversation));
  }
});

test('failure retries and restarts retain the same step; atomic rollback prevents orphan continuation',async t=>{
  const f=await fixture(t);await f.send();f.set(()=>continuing());await f.tick();f.advance();f.set(()=>{throw Error('synthetic temporary failure');});await f.tick();
  assert.equal(currentConversation(f.s)?.step,1);assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),1);
  f.restart();await f.k.dispatch('retry',{id:'alice'});f.set(()=>({...quiet(),conversation:{next:'finish'}}));await f.tick();assert.equal(count(f.s,'conversation_steps'),2);assert.equal(count(f.s,'messages',"direction='out'"),1);
  await f.send('另一个问题');f.s.db.exec("CREATE TRIGGER reject_step BEFORE INSERT ON conversation_steps BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END;");f.set(()=>continuing('不能提交'));await f.tick();
  assert.equal(count(f.s,'messages',"direction='out'"),1);assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),0);assert.equal(currentConversation(f.s)?.status,'finish');
});

test('memory changes and disabling the feature clear drafts and make in-flight continuations stale',async t=>{
  for(const method of ['memory_forget','conversation_config']){
    const f=await fixture(t);await f.send();f.set(()=>({...continuing(),conversation:{...continuing().conversation!,draft:'秘密草稿'}}));await f.tick();
    await f.k.dispatch(method,method==='memory_forget'?{id:'alice',key:'some.key'}:{id:'alice',enabled:false});
    assert.equal(currentConversation(f.s),null);assert.equal(count(f.s,'events',"kind='conversation' AND status IN ('pending','running')"),0);
  }
});

test('step budget and long outage defer unfinished work visibly; explicit resume reevaluates it',async t=>{
  const f=await fixture(t);await f.k.dispatch('conversation_config',{id:'alice',maxAutomaticSteps:1});await f.send();f.set(()=>continuing());await f.tick();f.advance();await f.tick();
  assert.equal(currentConversation(f.s)?.status,'deferred');assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),0);
  await f.k.dispatch('conversation_resume',{id:'alice'});f.set(()=>({...quiet(),conversation:{next:'finish'}}));await f.tick();assert.equal(currentConversation(f.s)?.status,'finish');
  await f.send('再聊另一个话题');f.set(()=>continuing());await f.tick();f.advance(31*minute);f.s.set('next_narrative_at',f.now()+120*minute);await f.tick();assert.equal(currentConversation(f.s)?.status,'deferred');
});

test('queued continuations ignore retired quotas while due reminders remain deliverable',async t=>{
  const f=await fixture(t);const start=f.now();await f.send('3分钟后提醒我下车');f.set(()=>({...continuing('好，三分钟后提醒你。'),actions:[{kind:'reminder',action:'schedule',reason:'明确请求',deliveryText:'三分钟到了，注意站名。'}]}));await f.tick();
  f.s.set('config',{...f.s.config,maxDailyCalls:1});f.set(()=>({...quiet(),speech:[{to:'user',text:'路上注意看站名'}],conversation:{next:'finish'}}));f.advance(3*minute);await f.k.tickReminders();await f.tick();
  assert.equal(count(f.s,'messages',"direction='out'"),3);assert.equal(count(f.s,'events',"kind='conversation' AND status='pending'"),0);assert.equal(f.s.db.prepare('SELECT due_at FROM reminders').get()?.due_at,start+3*minute);
});

test('a deliberately scheduled later thought does not expire as it first becomes due',async t=>{
  const f=await fixture(t);await f.send();f.set(()=>({...continuing(),conversation:{...continuing().conversation!,revisitAfterSeconds:1800}}));await f.tick();
  f.advance(1800_001);f.set(c=>{assert.equal(c.trigger.kind,'conversation');return {...quiet(),conversation:{next:'finish'}};});await f.tick();assert.equal(currentConversation(f.s)?.status,'finish');
});
