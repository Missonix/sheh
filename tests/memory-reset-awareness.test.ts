import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { acquireMessage, awarenessDiagnostics, executeInboxTool, initializeAwarenessStorage, messageAwareness, messageReadAt } from '../src/message-awareness.ts';
import { memoryEvidence, readExperiencePage } from '../src/memory-evidence.ts';
import { characterNarrativeContext } from '../src/narrative-store.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';

async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-memory-reset-')),kernel=new Kernel(root);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),now=kernel.now(store),triggers:unknown[]=[];
  migrateNarrative(store,now);store.db.prepare("UPDATE events SET status='done'").run();
  store.set('next_narrative_at',now+7200000);store.set('next_wake_at',now+7200000);
  kernel.narrativeProviders.set('fixture',{
    narrate:async()=>({decision:{summary:'无变化',paragraphs:[],cast:[],continuity:'环境安静',nextEventMinutes:120}}),
    perceive:async()=>({decision:{summary:'无新感知',observations:[]}}),
    decideCharacter:async context=>{triggers.push(context.trigger);return validateCharacterTurn({psychology:{text:'留意实际可知的信息。'},speech:[],actions:[],nextWakeMinutes:120},context);},
  });
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  const send=async(text:string)=>(await kernel.dispatch('send',{id:'fixture',text})) as {eventId:string};
  const reset=async(method='memory_forget')=>kernel.dispatch(method,{id:'fixture',key:'user.secret',...(method==='memory_set'?{content:'以管理员的新认识为准。'}:{})});
  const sleep=()=>{commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'测试休息'},'sleep','sleep',now-60*60000);assert.equal(sleepSnapshot(store,now).stage,'deep');};
  const wake=()=>commitRestAction(store,{kind:'rest',action:'wake',reason:'测试醒来'},'wake','wake',now);
  return{kernel,store,now,triggers,send,reset,sleep,wake};
}
const status=(store:any,id:string)=>store.db.prepare('SELECT status FROM events WHERE id=?').get(id)!.status;

for(const method of ['memory_set','memory_forget'])test(`${method} retires sleeping unread inputs without rewriting historical read timestamps`,async t=>{
  const f=await fixture(t),known=await f.send('此前真实查看过的消息');
  const originalReadAt=messageReadAt(f.store,known.eventId);assert.equal(originalReadAt,f.now);
  f.sleep();const old=await f.send('OLD_UNREAD_SECRET');assert.equal(status(f.store,old.eventId),'unread');
  await f.reset(method);f.wake();
  assert.equal(status(f.store,old.eventId),'superseded');assert.equal(messageReadAt(f.store,known.eventId),originalReadAt);
  assert.equal(messageReadAt(f.store,old.eventId),null);assert.equal(awarenessDiagnostics(f.store,f.now).unreadCount,0);
  assert.deepEqual((executeInboxTool(f.store,'check_notifications',{},f.now,'notifications') as any).output.notifications,[]);
  assert.deepEqual((executeInboxTool(f.store,'read_messages',{},f.now,'read-old') as any).output.messages,[]);
  f.store.transaction(()=>acquireMessage(f.store,old.eventId,f.now,'forced-old-read'));
  assert.equal(messageReadAt(f.store,old.eventId),null);assert.equal(f.store.db.prepare('SELECT 1 FROM narrative_entries WHERE id=?').get(`message-read:${old.eventId}`),undefined);
  f.store.set('phone_attention_until',0);f.store.set('notification_environment',{mode:'silent',placement:'near',revision:1});
  const fresh=await f.send('FRESH_AFTER_RESET');assert.equal(awarenessDiagnostics(f.store,f.now).unreadCount,1);
  assert.deepEqual((executeInboxTool(f.store,'read_messages',{},f.now,'read-fresh') as any).output.messages.map((m:any)=>m.eventId),[fresh.eventId]);
  await f.kernel.tickInstance('fixture');assert.ok(JSON.stringify(f.triggers).includes('FRESH_AFTER_RESET'));assert.ok(!JSON.stringify(f.triggers).includes('OLD_UNREAD_SECRET'));
  assert.ok(f.store.messages().some(m=>m.text==='OLD_UNREAD_SECRET'),'raw history is retained for audit');
});

test('terminal events and reset cutoffs independently block inbox lists, direct acquisition and legacy migration',async t=>{
  const f=await fixture(t);f.store.set('phone_attention_until',0);f.store.set('notification_environment',{mode:'silent',placement:'near',revision:1});
  const cut=await f.send('CUT_OFF_SECRET'),terminal=await f.send('TERMINAL_SECRET');
  const cutId=messageAwareness(f.store,cut.eventId)!.messageId;
  f.store.set('context_cutoff',cutId);f.store.db.prepare("UPDATE events SET status='superseded' WHERE id=?").run(terminal.eventId);
  assert.equal(awarenessDiagnostics(f.store,f.now).unreadCount,0);
  for(const eventId of [cut.eventId,terminal.eventId])f.store.transaction(()=>acquireMessage(f.store,eventId,f.now,'direct-attempt'));
  assert.equal(messageReadAt(f.store,cut.eventId),null);assert.equal(messageReadAt(f.store,terminal.eventId),null);
  f.store.db.prepare('DELETE FROM message_awareness').run();f.store.set('awareness_protocol',0);
  initializeAwarenessStorage(f.store);
  assert.equal(status(f.store,cut.eventId),'superseded');assert.equal(status(f.store,terminal.eventId),'superseded');
  assert.equal(awarenessDiagnostics(f.store,f.now).unreadCount,0);
  assert.deepEqual((executeInboxTool(f.store,'read_messages',{},f.now,'migrated-read') as any).output.messages,[]);
});

test('saved inbox results cannot replay old body or notification metadata after reset, including legacy cache format',async t=>{
  const f=await fixture(t);f.store.set('phone_attention_until',0);f.store.set('notification_environment',{mode:'silent',placement:'near',revision:1});
  const old=await f.send('CACHED_OLD_SECRET');
  executeInboxTool(f.store,'check_notifications',{},f.now,'cached-list');
  const before=executeInboxTool(f.store,'read_messages',{},f.now,'cached-read');assert.match(JSON.stringify(before),/CACHED_OLD_SECRET/);
  assert.deepEqual(executeInboxTool(f.store,'read_messages',{},f.now,'cached-read'),before,'same-context retries remain idempotent');
  await f.reset();
  for(const legacy of [false,true]){
    if(legacy)f.store.db.prepare("DELETE FROM meta WHERE key IN ('inbox-action-context:cached-list','inbox-action-context:cached-read')").run();
    for(const [tool,id] of [['read_messages','cached-read'],['check_notifications','cached-list']]){
      const receipt=executeInboxTool(f.store,tool,{},f.now,id);assert.equal(receipt.status,'failed');assert.ok(!JSON.stringify(receipt).includes('CACHED_OLD_SECRET'));
    }
  }
  assert.deepEqual(f.store.get('inbox-action:cached-read'),before,'cache audit is preserved');assert.equal(messageReadAt(f.store,old.eventId),f.now);
});

test('reset retires unperceived tool receipts and cancels queued actions before any new effect',async t=>{
  const f=await fixture(t),source=f.store.enqueue('wake',{reason:'旧回合'},'old-source',f.now-1000).eventId;
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(source);
  f.store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,status,created_at) VALUES ('queued',?,'write_note',?,'requested',?)").run(source,JSON.stringify({path:'should-not-exist.md',content:'OLD_QUEUED_SECRET'}),f.now-1000);
  f.store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,status,created_at) VALUES ('finished',?,'read_note','{}','succeeded',?)").run(source,f.now-1000);
  const receipt=f.store.enqueue('tool_result',{actionId:'finished',tool:'read_note',status:'succeeded',output:{text:'OLD_RECEIPT_SECRET'}},'tool:finished',f.now-1).eventId;
  f.store.db.prepare("UPDATE events SET status='unperceived' WHERE id=?").run(receipt);
  await f.reset();f.kernel.releaseToolReceipts(f.store,f.now);await f.kernel.processAction(f.store,f.now);
  assert.equal(status(f.store,receipt),'superseded');assert.equal(f.store.db.prepare("SELECT status FROM actions WHERE id='queued'").get()!.status,'cancelled');
  assert.equal(existsSync(join(f.store.dir,'workspace','should-not-exist.md')),false);
  assert.deepEqual(readExperiencePage(f.store,`event:${receipt}`,f.now).entries,[]);
  assert.ok(!JSON.stringify(characterNarrativeContext(f.store,f.now)).includes('OLD_RECEIPT_SECRET'));
  await f.kernel.tickInstance('fixture');assert.ok(!JSON.stringify(f.triggers).includes('OLD_RECEIPT_SECRET'));
});

test('a tool finishing across reset keeps its actual result audit but never publishes a new known receipt',async t=>{
  const f=await fixture(t),secret='INFLIGHT_OLD_SECRET';mkdirSync(join(f.store.dir,'workspace'),{recursive:true});writeFileSync(join(f.store.dir,'workspace','old.md'),secret);
  const source=f.store.enqueue('wake',{reason:'之前决定查看笔记'},'inflight-source',f.now).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(source);
  f.store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,status,created_at) VALUES ('inflight',?,'read_note',?,'requested',?)").run(source,JSON.stringify({path:'old.md'}),f.now);
  const task=f.kernel.processAction(f.store,f.now);assert.equal(f.store.db.prepare("SELECT status FROM actions WHERE id='inflight'").get()!.status,'running');
  await f.reset();await task;
  const action=f.store.db.prepare("SELECT status,result FROM actions WHERE id='inflight'").get()!;assert.equal(action.status,'succeeded');assert.match(String(action.result),/INFLIGHT_OLD_SECRET/);
  const receipt=f.store.db.prepare("SELECT id,status FROM events WHERE dedup='tool:inflight'").get()!;assert.equal(receipt.status,'superseded');
  const entry=JSON.parse(String(f.store.db.prepare("SELECT body FROM narrative_entries WHERE id='tool-result:inflight'").get()!.body));assert.deepEqual(entry.knownBy,[]);
  f.kernel.releaseToolReceipts(f.store,f.now);assert.deepEqual(readExperiencePage(f.store,`event:${receipt.id}`,f.now).entries,[]);
  assert.ok(!JSON.stringify(memoryEvidence(f.store,f.now)).includes(secret));assert.ok(!JSON.stringify(characterNarrativeContext(f.store,f.now)).includes(secret));
  await f.kernel.tickInstance('fixture');assert.ok(!JSON.stringify(f.triggers).includes(secret));
  // A genuinely new action in the same clock millisecond remains executable.
  const fresh=f.store.enqueue('wake',{reason:'新的独立查看'},'fresh-action-source',f.now).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(fresh);
  writeFileSync(join(f.store.dir,'workspace','fresh.md'),'NEW_TOOL_RESULT');
  f.store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,status,created_at) VALUES ('fresh-action',?,'read_note',?,'requested',?)").run(fresh,JSON.stringify({path:'fresh.md'}),f.now);
  await f.kernel.processAction(f.store,f.now);assert.equal(f.store.db.prepare("SELECT status FROM actions WHERE id='fresh-action'").get()!.status,'succeeded');
  assert.equal(f.store.db.prepare("SELECT status FROM events WHERE dedup='tool:fresh-action'").get()!.status,'pending');
});
