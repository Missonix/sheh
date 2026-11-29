import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import type { CognitionProvider, DecisionContext, DecisionResult } from '../src/types.ts';

const personaPath=resolve('characters/linche.json');
async function fixture(t: any, ids=['alice']) {
  const root=mkdtempSync(join(tmpdir(),'ssai-kernel-'));let kernel=new Kernel(root);
  // Retain the legacy protocol fixtures; continuous life has separate default-on integration coverage.
  for(const id of ids){await kernel.init({id,personaPath,provider:'demo',clock:'test'});const store=kernel.store(id);store.set('config',{...store.config,lifeEnabled:false});}
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  return {root,get kernel(){return kernel;},restart(){kernel.close();kernel=new Kernel(root);return kernel;}};
}
async function drain(kernel: Kernel, times=4){for(let i=0;i<times;i++)await kernel.tickAll();}

test('user memory is isolated and retained after restart, duplicate input changes no state twice',async t=>{
  const f=await fixture(t,['alice','bob']);await drain(f.kernel);
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'我叫小雨',key:'one'});
  assert.deepEqual(await f.kernel.dispatch('send',{id:'alice',text:'我叫小雨',key:'one'}),{...(sent as object),duplicate:true});
  await assert.rejects(()=>f.kernel.dispatch('send',{id:'alice',text:'我叫其他人',key:'one'}),/幂等/);
  await drain(f.kernel);const version=f.kernel.store('alice').state.version;
  await f.kernel.dispatch('send',{id:'alice',text:'我叫小雨',key:'one'});await drain(f.kernel);
  assert.equal(f.kernel.store('alice').state.version,version);
  assert.equal(f.kernel.store('bob').memories().some(m=>m.key==='user.name'),false);
  f.restart();await f.kernel.dispatch('send',{id:'alice',text:'我叫什么',key:'two'});await drain(f.kernel);
  const result=await f.kernel.dispatch('inbox',{id:'alice'}) as any;
  assert.match(result.messages.at(-1).text,/小雨/);
  assert.equal(f.kernel.store('alice').memories().find(m=>m.key==='user.name')?.content,'小雨');
});

test('autonomous goal needs a real file result, persisted outbox keeps ordered proactive messages',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  await f.kernel.dispatch('advance',{id:'alice',minutes:90});await f.kernel.tickAll();
  let store=f.kernel.store('alice');
  assert.equal(store.state.goals[0].status,'active');
  const actions=store.inspect('actions') as any[];assert.equal(actions.length,1);assert.equal(actions[0].status,'requested');
  f.restart();await drain(f.kernel);
  store=f.kernel.store('alice');assert.equal(store.state.goals[0].status,'completed');
  assert.match(readFileSync(join(store.dir,'workspace/market/prepare.md'),'utf8'),/准备清单/);
  const messages=store.messages().filter(m=>m.proactive&&m.batchId!==store.messages()[0].batchId);
  assert.equal(messages.length,2);assert.deepEqual(messages.map(m=>m.ordinal),[0,1]);
  const count=store.messages().length;f.restart();await drain(f.kernel);assert.equal(f.kernel.store('alice').messages().length,count);
});

test('pause while a decision is pending invalidates its state, action and message commit',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  let release!:(value:DecisionResult)=>void;let entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  f.kernel.providers.set('alice',{decide:async()=>{entered();return new Promise(resolve=>{release=resolve;});}});
  await f.kernel.dispatch('send',{id:'alice',text:'等待中的话',key:'wait'});
  const previous=f.kernel.store('alice').messages().length;
  const tick=f.kernel.tickAll();await started;
  await f.kernel.dispatch('pause',{id:'alice'});
  release({decision:{messages:['不能提交的回复'],summary:'旧版本',action:{tool:'write_note',args:{path:'stale.md',content:'bad'}},nextWakeMinutes:30}});
  await tick;
  assert.equal(f.kernel.store('alice').messages().length,previous);
  assert.equal((f.kernel.store('alice').inspect('actions') as any[]).length,0);
  assert.equal((f.kernel.store('alice').inspect('runs') as any[])[0].status,'stale');
});

test('sleep queues user input without cognition; wake resumes and bounded clock advance avoids catch-up bursts',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  await f.kernel.dispatch('advance',{id:'alice',minutes:11*60});
  await f.kernel.dispatch('send',{id:'alice',text:'我叫晚安',key:'night'});
  const runs=(f.kernel.store('alice').inspect('runs') as any[]).length;
  await drain(f.kernel,10);assert.equal((f.kernel.store('alice').inspect('runs') as any[]).length,runs);
  await f.kernel.dispatch('advance',{id:'alice',minutes:9*60});await f.kernel.tickAll();
  assert.equal(f.kernel.store('alice').memories().find(m=>m.key==='user.name')?.content,'晚安');
  assert.ok((f.kernel.store('alice').inspect('runs') as any[]).length<=runs+1);
});

test('owner correction invalidates old model context and forget tombstones resist re-extraction',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  await f.kernel.dispatch('send',{id:'alice',text:'我叫旧名',key:'old'});await drain(f.kernel);
  await f.kernel.dispatch('memory_set',{id:'alice',key:'user.name',content:'新名'});
  assert.equal(f.kernel.store('alice').contextMessages().length,0);
  await f.kernel.dispatch('send',{id:'alice',text:'我叫什么',key:'query'});await drain(f.kernel);
  assert.match(f.kernel.store('alice').messages().at(-1)!.text,/新名/);
  await f.kernel.dispatch('memory_forget',{id:'alice',key:'user.name'});
  await f.kernel.dispatch('send',{id:'alice',text:'我叫旧名',key:'again'});await drain(f.kernel);
  assert.equal(f.kernel.store('alice').memories().some(m=>m.key==='user.name'),false);
});

test('model failure persists retry state without a fake reply or partial state change',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  f.kernel.providers.set('alice',{decide:async()=>{throw new Error('test provider unavailable');}});
  await f.kernel.dispatch('send',{id:'alice',text:'别丢掉',key:'fail'});
  const version=f.kernel.store('alice').state.version,count=f.kernel.store('alice').messages().length;
  await f.kernel.tickAll();
  assert.equal(f.kernel.store('alice').state.version,version);assert.equal(f.kernel.store('alice').messages().length,count);
  const event=(f.kernel.store('alice').inspect('events') as any[]).find(e=>e.dedup==='user:fail');
  assert.equal(event.status,'pending');assert.equal(event.attempts,1);assert.ok(event.due_at>event.created_at);
  f.restart();await f.kernel.dispatch('advance',{id:'alice',minutes:3});await drain(f.kernel);
  assert.equal((f.kernel.store('alice').inspect('events') as any[]).find(e=>e.dedup==='user:fail').status,'done');
});

test('interrupted write is reconciled using actual content, unknown effects never blindly replay',async t=>{
  const f=await fixture(t);await drain(f.kernel);await f.kernel.dispatch('advance',{id:'alice',minutes:90});await f.kernel.tickAll();
  const store=f.kernel.store('alice'),action=(store.inspect('actions') as any[])[0];
  store.db.prepare("UPDATE actions SET status='running' WHERE id=?").run(action.id);
  f.restart();await drain(f.kernel);
  const recovered=f.kernel.store('alice');
  assert.equal((recovered.inspect('actions') as any[])[0].status,'unknown');
  assert.equal(recovered.state.goals[0].status,'paused');
  await f.kernel.dispatch('advance',{id:'alice',minutes:180});await drain(f.kernel);
  assert.equal((recovered.inspect('actions') as any[]).length,1);
});

test('confirmed file from interrupted action is accepted once with recovery evidence',async t=>{
  const f=await fixture(t);await drain(f.kernel);await f.kernel.dispatch('advance',{id:'alice',minutes:90});await f.kernel.tickAll();
  const store=f.kernel.store('alice'),action=(store.inspect('actions') as any[])[0];
  const {mkdirSync}=await import('node:fs');mkdirSync(join(store.dir,'workspace/market'),{recursive:true});
  writeFileSync(join(store.dir,'workspace',action.args.path),action.args.content);
  store.db.prepare("UPDATE actions SET status='running' WHERE id=?").run(action.id);
  f.restart();await drain(f.kernel);
  const current=f.kernel.store('alice');assert.equal(current.state.goals[0].status,'completed');
  assert.equal((current.inspect('actions') as any[])[0].result.reconciled,true);
  assert.equal((current.inspect('events') as any[]).filter(e=>e.kind==='tool_result').length,1);
});

test('model-selected messages ignore obsolete contact gates and daily call caps',async t=>{
  const f=await fixture(t);await drain(f.kernel);const store=f.kernel.store('alice');
  const config=store.config;config.maxUnansweredBatches=1;config.minContactMinutes=1440;config.quietHours={startHour:11,endHour:14};store.set('config',config);
  const now=f.kernel.now(store),beforeMessages=store.messages().filter(m=>m.direction==='out').length;
  store.set('last_contact_at',now);store.set('unanswered_batches',99);
  f.kernel.providers.set('alice',{decide:async()=>({decision:{messages:['主动一','主动二'],summary:'生活事件',nextWakeMinutes:5}})});
  const event=store.enqueue('wake',{reason:'模型决定主动联系'},'test-contact-without-gates',now);
  await f.kernel.tickAll();
  assert.equal(store.messages().filter(m=>m.direction==='out').length,beforeMessages+2);
  assert.equal((store.inspect('runs') as any[]).find(run=>run.event_id===event.eventId).decision.messageDisposition,'stored');
  const restricted=store.config;restricted.maxDailyCalls=1;store.set('config',restricted);
  const before=(store.inspect('runs') as any[]).length;
  await f.kernel.dispatch('send',{id:'alice',text:'预算测试',key:'budget'});await drain(f.kernel);
  assert.ok((store.inspect('runs') as any[]).length>before);
  assert.equal(f.kernel.status('alice').lastError,null);
});

test('administrator template updates do not overwrite existing instance snapshots',async t=>{
  const f=await fixture(t);const original=f.kernel.store('alice').persona;
  await assert.rejects(()=>f.kernel.init({id:'alice',personaPath,provider:'demo',clock:'test'}),/已存在/);
  assert.deepEqual(f.kernel.store('alice').persona,original);
  assert.throws(()=>f.kernel.store('../bob'),/ID/);
  await assert.rejects(()=>f.kernel.init({id:'bad',personaPath,provider:'openclaw',clock:'test'}),/费用/);
});

test('concurrent initialization creates one instance and never resets an existing snapshot',async t=>{
  const f=await fixture(t,[]);
  const options={id:'alice',personaPath,provider:'demo' as const,clock:'test' as const};
  const results=await Promise.allSettled([f.kernel.init(options),f.kernel.init(options)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((f.kernel.store('alice').inspect('events') as any[]).length,1);
});

test('new tool actions queued before sleep wait until the character wakes',async t=>{
  const f=await fixture(t);await drain(f.kernel);await f.kernel.dispatch('advance',{id:'alice',minutes:90});await f.kernel.tickAll();
  const store=f.kernel.store('alice');assert.equal((store.inspect('actions') as any[])[0].status,'requested');
  await f.kernel.dispatch('advance',{id:'alice',minutes:9.5*60});await f.kernel.tickAll();
  assert.equal(f.kernel.status('alice').sleeping,true);
  assert.equal((store.inspect('actions') as any[])[0].status,'requested');
  await f.kernel.dispatch('advance',{id:'alice',minutes:9*60});await f.kernel.tickAll();
  assert.equal((store.inspect('actions') as any[])[0].status,'succeeded');
});

test('queued messages cannot leak future inputs into an earlier turn and selected context stays bounded',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  const first=await f.kernel.dispatch('send',{id:'alice',text:'先说的事情',key:'first'}) as any;
  await f.kernel.dispatch('send',{id:'alice',text:'后说的秘密',key:'second'});
  const visible=f.kernel.store('alice').contextMessages(first.eventId);
  assert.equal(visible.some(m=>m.text.includes('后说的秘密')),false);
  for(let i=0;i<30;i++)await f.kernel.dispatch('send',{id:'alice',text:'长'.repeat(7000),key:`long-${i}`});
  assert.ok(f.kernel.store('alice').contextMessages().reduce((size,m)=>size+Buffer.byteLength(m.text),0)<=24_000);
});

test('retry requeues failed cognition without requeuing uncertain actions',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  const store=f.kernel.store('alice');
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'我叫恢复',key:'retry'}) as any;
  store.db.prepare("UPDATE events SET status='failed',attempts=5 WHERE id=?").run(sent.eventId);
  const result=await f.kernel.dispatch('retry',{id:'alice'}) as any;assert.equal(result.retried,1);
  await drain(f.kernel);assert.equal(store.memories().find(m=>m.key==='user.name')?.content,'恢复');
});

test('background events cannot consume an input while its own reply is waiting for retry',async t=>{
  const f=await fixture(t);await drain(f.kernel);
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'这条问题仍在等待处理',key:'pending-life'}) as any;
  const store=f.kernel.store('alice');
  store.db.prepare("UPDATE events SET due_at=?,error='validation failed' WHERE id=?").run(f.kernel.now(store)+600_000,sent.eventId);
  assert.equal(store.contextMessages().some(m=>m.sourceEventId===sent.eventId),false);
  assert.equal(store.contextMessages(sent.eventId).some(m=>m.sourceEventId===sent.eventId),true);
  await f.kernel.dispatch('retry',{id:'alice',eventId:sent.eventId});
  await f.kernel.tickAll();
  assert.equal(store.contextMessages().some(m=>m.sourceEventId===sent.eventId),true);
});
