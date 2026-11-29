import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { traceDetail, tracePage, traceTimeline } from '../src/admin-trace.ts';
import { instanceDiagnostics, messageReceipt } from '../src/diagnostics.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { receiveMessage } from '../src/message-awareness.ts';
import type { RuntimeStatus } from '../src/types.ts';

async function fixture(t:any){
  const dir=await mkdtemp(join(tmpdir(),'ssai-sleep-admin-')),kernel=new Kernel(dir);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  t.after(async()=>{kernel.close();await rm(dir,{recursive:true,force:true});});
  const store=kernel.store('fixture'),now=kernel.now(store);
  const status:RuntimeStatus={id:'fixture',name:'Fixture',provider:'demo',clock:'test',now,paused:false,sleeping:true,version:store.state.version,pendingEvents:0,pendingActions:0};
  return {dir,store,now,status,kernel};
}

test('one diagnostics snapshot computes daily usage once for all message receipts, and the next snapshot stays fresh',async t=>{
  const {store,dir,now,status}=await fixture(t);status.sleeping=false;
  store.set('config',{...store.config,maxDailyCalls:1});
  for(let index=0;index<40;index++){
    const eventId=store.enqueue('user_message',{text:'隔离批量回执'},`receipt-${index}`,now).eventId;
    store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(eventId,'隔离批量回执',now,eventId);
  }
  const eventId=store.enqueue('wake',{},'usage',now).eventId;
  const addRun=(id:string)=>store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'completed','narrator')").run(id,eventId,now);
  addRun('first-call');
  const prepare=store.db.prepare.bind(store.db);let ledgerReads=0;
  store.db.prepare=((sql:string)=>{if(sql.includes('perception_runs AS'))ledgerReads++;return prepare(sql);}) as typeof store.db.prepare;
  try{
    const first=instanceDiagnostics(store,status,dir);
    assert.equal(first.messages.length,40);assert.equal(first.budget.used,1);assert.equal(ledgerReads,1);
    assert.ok(first.messages.every(message=>message.receipt?.stage==='queued'));
    addRun('second-call');
    const second=instanceDiagnostics(store,status,dir);
    assert.equal(second.budget.used,2);assert.equal(ledgerReads,2,'reuse is confined to one snapshot, never a stale cross-request quota cache');
  }finally{store.db.prepare=prepare;}
});

test('unread receipts and sleep diagnostics are truthful read-only projections even with exhausted quota',async t=>{
  const {store,dir,now,status}=await fixture(t);
  commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'测试睡眠曲线'},'sleep-event','sleep-run',now);
  let deepAt=now;for(let i=0;i<100;i++){deepAt=now+i*60000;if(sleepSnapshot(store,deepAt).stage==='deep')break;}
  assert.equal(sleepSnapshot(store,deepAt).stage,'deep');
  status.now=deepAt;store.set('config',{...store.config,maxDailyCalls:0,testNow:deepAt});
  const eventId=store.enqueue('user_message',{text:'深睡期间消息'},'input',deepAt).eventId;
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(eventId,'深睡期间消息',deepAt,eventId);
  appendNovel(store,{id:`user:${eventId}`,at:deepAt,author:'user',kind:'user_message',text:'深睡期间消息',sourceEventId:eventId,sourceIds:[],knownBy:['user']});
  receiveMessage(store,eventId,deepAt);
  const before=store.db.prepare('SELECT total_changes() AS n').get();
  const receipt=messageReceipt(store,status,eventId);
  assert.equal(receipt.stage,'unread');assert.match(receipt.label,/深睡/);assert.equal(receipt.awareness?.readAt,null);assert.equal(receipt.attempts,0);assert.equal(receipt.runId,null);
  const page=tracePage(store,{view:'user'});assert.equal(page.items[0].sourceEventStatus,'unread');
  const span=traceTimeline(store,{view:'user'}).items[0];assert.equal(span.status,'unread');assert.equal(span.startAt,deepAt);assert.equal(span.durationMs,null);
  const detail=traceDetail(store,`user:${eventId}`);assert.equal(detail.awareness?.decision,'deep_sleep');assert.equal(detail.messageDelivery?.count,0);
  assert.equal(detail.record.details?.awareness,undefined,'original immutable record remains separate from live awareness projection');
  const snapshot=instanceDiagnostics(store,status,dir);
  assert.equal(snapshot.rest?.stage,'deep');assert.ok(snapshot.rest?.curve.length);assert.equal(snapshot.awareness?.unreadCount,1);
  assert.deepEqual(snapshot.awareness?.notificationEnvironment,{mode:'vibrate',placement:'near',revision:0});
  assert.equal((snapshot.awareness as any).environment,undefined,'use a narrow non-secret alias without weakening HTTP redaction');
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(),before,'viewing a receipt, a curve or a detail cannot read a message for the character');
});

test('read backlog links to its shared processing run and actual replies without rewriting original receipt time',async t=>{
  const {store,now,status}=await fixture(t);
  const input=store.enqueue('user_message',{text:'昨日未读消息'},'old-input',now-3600000).eventId;
  const message=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(input,'昨日未读消息',now-3600000,input);
  const batch=store.enqueue('user_message',{text:'已查看的消息批次'},'read-batch',now).eventId;
  store.db.prepare(`INSERT INTO message_awareness(event_id,message_id,received_at,notified_at,awakened_at,read_at,processed_event_id,read_batch_id,stage_at_arrival,decision)
    VALUES (?,?,?,NULL,NULL,?,?,?,'deep','deep_sleep')`).run(input,Number(message.lastInsertRowid),now-3600000,now,batch,'read-action');
  appendNovel(store,{id:`user:${input}`,at:now-3600000,author:'user',kind:'user_message',text:'昨日未读消息',sourceEventId:input,sourceIds:[],knownBy:['user']});
  const received=messageReceipt(store,status,input);
  assert.equal(received.stage,'queued');assert.equal(received.receivedAt,now-3600000);assert.equal(received.processingEventId,batch);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(input);
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(batch);
  const processing=traceTimeline(store,{view:'user'}).items[0];assert.equal(processing.status,'running');assert.equal(processing.startAt,now-3600000);assert.equal(processing.durationMs,null);
  assert.equal(tracePage(store,{view:'user'}).items[0].sourceEventStatus,processing.status);
  store.db.prepare("UPDATE events SET status='done' WHERE id IN (?,?)").run(input,batch);
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose,decision) VALUES (?,?,1,?,?,'completed','character',?)")
    .run('shared-run',batch,now,now+1000,JSON.stringify({summary:'醒来后理解这些消息',messageDisposition:'stored'}));
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES ('shared-run',0,'out','刚看到你的消息。',?,?)").run(now+1000,batch);
  appendNovel(store,{id:'shared-reply',at:now+1000,author:'character',kind:'speech',text:'刚看到你的消息。',sourceEventId:batch,sourceIds:[input],knownBy:['user','character'],details:{to:'user',disposition:'stored'}});
  const completed=messageReceipt(store,status,input);assert.equal(completed.stage,'replied');assert.equal(completed.replyCount,1);assert.equal(completed.runId,'shared-run');
  const detail=traceDetail(store,`user:${input}`);assert.equal(detail.receivedEvent?.id,input);assert.equal(detail.event?.id,batch);assert.equal(detail.run?.id,'shared-run');assert.equal(detail.message?.id,Number(message.lastInsertRowid));
  assert.equal(detail.messageDelivery?.count,1);assert.ok(detail.relatedEntries.some(entry=>entry.id==='shared-reply'));
});

test('user detail follows persisted continuation work and replies without requiring awareness for legacy inputs',async t=>{
  const {store,now,status}=await fixture(t);
  const input=store.enqueue('user_message',{text:'一个需要慢慢想的问题'},'conversation-input',now).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(input);
  appendNovel(store,{id:`user:${input}`,at:now,author:'user',kind:'user_message',text:'一个需要慢慢想的问题',sourceEventId:input,sourceIds:[],knownBy:['user']});
  const continuation=store.enqueue('conversation',{episodeId:'episode',revision:1},'conversation:episode:1',now+1000).eventId;
  store.db.prepare("UPDATE events SET status='pending',error='续想输出截断',attempts=1 WHERE id=?").run(continuation);
  store.db.prepare('INSERT INTO conversation_episodes VALUES (?,?,?,?,?)').run('episode',input,'continue',now,JSON.stringify({id:'episode',status:'continue',revision:1,step:1,nextAt:now+1000}));
  const before=store.db.prepare('SELECT total_changes() AS n').get();
  const receipt=messageReceipt(store,status,input),detail=traceDetail(store,`user:${input}`);
  assert.equal(receipt.stage,'retry_wait');assert.equal(detail.event?.status,'done');
  assert.deepEqual(detail.conversation,receipt.conversation);assert.equal(detail.conversation?.taskId,continuation);assert.equal(detail.conversation?.taskStatus,'pending');assert.equal(detail.conversation?.error,'续想输出截断');
  assert.equal(detail.awareness,null);assert.equal(detail.messageDelivery?.count,0);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(),before);
  store.db.prepare('INSERT INTO conversation_steps VALUES (?,?,?,?,?,?)').run('continued-run','episode',continuation,2,now+1000,'{}');
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES ('continued-run',0,'out','刚刚想到了。',?,?)").run(now+1000,continuation);
  assert.equal(traceDetail(store,`user:${input}`).messageDelivery?.count,1,'the continuation reply is audited by its real outbox receipt');
});

test('memory reset retires unread input across receipt, list, timeline and detail without fabricating a read',async t=>{
  const {store,dir,now,status,kernel}=await fixture(t);
  store.set('phone_attention_until',0);
  const eventId=store.enqueue('user_message',{text:'待遗忘的旧输入'},'reset-unread',now).eventId;
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(eventId,'待遗忘的旧输入',now,eventId);
  appendNovel(store,{id:`user:${eventId}`,at:now,author:'user',kind:'user_message',text:'待遗忘的旧输入',sourceEventId:eventId,sourceIds:[],knownBy:['user']});
  receiveMessage(store,eventId,now);
  assert.equal(messageReceipt(store,status,eventId).stage,'unread');
  await kernel.dispatch('memory_forget',{id:'fixture',key:'old-topic'});
  const before=store.db.prepare('SELECT total_changes() AS n').get();
  const receipt=messageReceipt(store,status,eventId),page=tracePage(store,{view:'user'}),timeline=traceTimeline(store,{view:'user'}),detail=traceDetail(store,`user:${eventId}`);
  assert.equal(receipt.stage,'superseded');assert.match(receipt.label,/取消处理/);assert.equal(receipt.awareness?.readAt,null);
  assert.equal(page.items[0].sourceEventStatus,'superseded');assert.equal(timeline.items[0].status,'superseded');assert.equal(detail.entry.sourceEventStatus,'superseded');assert.equal(detail.event?.status,'superseded');
  assert.equal(detail.awareness?.readAt,null);assert.equal(detail.record.details?.awareness,undefined);assert.equal(detail.messageDelivery?.count,0);
  assert.equal(instanceDiagnostics(store,status,dir).awareness?.unreadCount,0);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(),before,'admin projections do not grant knowledge or restore retired input');
});
