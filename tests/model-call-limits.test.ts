import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { removeLegacyModelCallLimits } from '../src/model-call-limits-migration.ts';

const NOW=Date.parse('2026-10-30T11:00:00Z'),TOMORROW=Date.parse('2026-10-31T00:00:00Z');
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-no-quota-'));let store=new Store(dir);
  store.set('config',{id:'fixture',clock:'test',testNow:NOW,paused:true,maxDailyCalls:0,memoryConsolidation:{maxDailyCalls:0,minEvents:7}});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {get store(){return store;},restart(){store.close();store=new Store(dir);}};
}
test('startup releases only retired quota waits and preserves all history, proposal, sleep and pause data',t=>{
  const f=fixture(t),s=f.store;
  const blocked=s.enqueue('conversation',{},'quota',NOW).eventId,realFailure=s.enqueue('user_message',{text:'保留原文'},'provider-failure',NOW).eventId;
  const completed=s.enqueue('user_message',{text:'已处理'},'completed',NOW).eventId;
  s.db.prepare("UPDATE events SET due_at=?,error='当日模型调用预算已用完；已保留需要深入思考的输入，额度恢复后继续' WHERE id=?").run(TOMORROW,blocked);
  s.db.prepare("UPDATE events SET status='failed',due_at=?,error='OpenClaw rate_limit HTTP 429' WHERE id=?").run(NOW+60000,realFailure);
  s.db.prepare("UPDATE events SET status='done' WHERE id=?").run(completed);
  s.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in','保留原文',?,?)").run(realFailure,NOW,realFailure);
  s.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,error) VALUES('old-run',?,1,?,'failed','当日模型调用预算已用完')").run(blocked,NOW);
  appendNovel(s,{id:'old-ledger',at:NOW,sourceEventId:realFailure,author:'user',kind:'user_message',text:'保留原文',knownBy:[],sourceIds:[]});
  s.db.prepare("INSERT INTO memory_jobs(id,status,from_seq,through_seq,revision,snapshot,attempts,due_at,error,proposal) VALUES ('quota-memory','failed',0,2,1,'{}',1,?,'后台记忆模型调用预算已用完，保留批次等待恢复。',?)").run(TOMORROW,JSON.stringify({summary:'待复核提案',changes:[]}));
  s.db.prepare("INSERT INTO memory_jobs(id,status,from_seq,through_seq,revision,snapshot,attempts,due_at,error) VALUES ('real-memory','failed',0,2,1,'{}',2,?,'网络故障')").run(NOW+120000);
  s.set('last_error','当日模型调用预算已用完，输入保留待处理');s.set('narrative_error','当日模型调用预算已用完；场景保留待处理');
  s.set('memory_error','后台记忆模型调用预算已用完，保留批次等待恢复。');s.set('memory_next_at',TOMORROW);s.set('sleep_fixture',{stage:'deep',wakeAt:TOMORROW});
  const history=JSON.stringify(['runs','messages','narrative_entries'].map(table=>s.db.prepare(`SELECT * FROM ${table}`).all())),proposal=s.db.prepare("SELECT proposal FROM memory_jobs WHERE id='quota-memory'").get();
  f.restart();const after=f.store;
  assert.equal(after.db.prepare('SELECT due_at FROM events WHERE id=?').get(blocked)!.due_at,TOMORROW,'opening a store for inspection does not requeue work');
  after.recover(NOW);
  assert.equal('maxDailyCalls' in after.config,false);assert.equal('maxDailyCalls' in after.config.memoryConsolidation!,false);
  assert.equal(after.config.paused,true);assert.equal(after.config.memoryConsolidation?.minEvents,7);assert.deepEqual(after.get('sleep_fixture'),{stage:'deep',wakeAt:TOMORROW});
  assert.deepEqual({...after.db.prepare('SELECT status,due_at,error FROM events WHERE id=?').get(blocked)},{status:'pending',due_at:NOW,error:null});
  assert.deepEqual({...after.db.prepare('SELECT status,due_at,error FROM events WHERE id=?').get(realFailure)},{status:'failed',due_at:NOW+60000,error:'OpenClaw rate_limit HTTP 429'});
  assert.equal(after.db.prepare('SELECT status FROM events WHERE id=?').get(completed)!.status,'done');
  assert.equal(after.db.prepare("SELECT due_at FROM memory_jobs WHERE id='quota-memory'").get()!.due_at,NOW);
  assert.equal(after.db.prepare("SELECT due_at FROM memory_jobs WHERE id='real-memory'").get()!.due_at,NOW+120000);
  assert.deepEqual(after.db.prepare("SELECT proposal FROM memory_jobs WHERE id='quota-memory'").get(),proposal);
  assert.equal(JSON.stringify(['runs','messages','narrative_entries'].map(table=>after.db.prepare(`SELECT * FROM ${table}`).all())),history);
  for(const key of ['last_error','narrative_error','memory_error','memory_next_at'])assert.equal(after.get(key),null);
  const changes=after.db.prepare('SELECT total_changes() n').get()!.n;removeLegacyModelCallLimits(after);assert.equal(after.db.prepare('SELECT total_changes() n').get()!.n,changes);
});
test('migration clears a quota-only midnight hint but preserves explicit disable and real error backoff',t=>{
  const f=fixture(t);f.store.set('config',{...f.store.config,memoryConsolidation:{enabled:false,maxDailyCalls:12}});f.store.set('memory_next_at',TOMORROW);
  removeLegacyModelCallLimits(f.store);assert.equal(f.store.get('memory_next_at'),null);assert.equal(f.store.config.memoryConsolidation?.enabled,false);
  const g=fixture(t);g.store.set('memory_error','服务暂时不可用');g.store.set('memory_next_at',NOW+120000);g.store.set('last_error','OpenClaw HTTP 429');
  removeLegacyModelCallLimits(g.store);assert.equal(g.store.get('memory_next_at'),NOW+120000);assert.equal(g.store.get('memory_error'),'服务暂时不可用');assert.equal(g.store.get('last_error'),'OpenClaw HTTP 429');
});
test('the retired default memory quota is cleaned without an explicit limit, while real midnight retries remain',t=>{
  const f=fixture(t);f.store.set('config',{...f.store.config,memoryConsolidation:{minEvents:12}});f.store.set('memory_next_at',TOMORROW);
  // An earlier migration could remove fields but leave the implicit default hint.
  f.store.set('model_call_limits_removed_v1',{at:NOW,releasedEvents:0,releasedMemoryJobs:0});
  removeLegacyModelCallLimits(f.store);assert.equal(f.store.get('memory_next_at'),null);
  const g=fixture(t);g.store.set('memory_next_at',TOMORROW);
  g.store.db.prepare("INSERT INTO memory_jobs(id,status,from_seq,through_seq,revision,snapshot,attempts,due_at,error) VALUES ('real-midnight','failed',0,2,1,'{}',2,?,'网络故障')").run(TOMORROW);
  removeLegacyModelCallLimits(g.store);assert.equal(g.store.get('memory_next_at'),TOMORROW);
});
