import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
import {characterRunUsage, foregroundCallCount, foregroundCallsByPurpose} from '../src/model-usage.ts';
import {callBudget} from '../src/diagnostics.ts';

const DAY = 86_400_000, START = Date.UTC(2026, 8, 22);
function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-model-usage-')), store = new Store(root);
  store.set('config', {id: 'isolated', maxDailyCalls: 80});
  t.after(() => {store.close(); rmSync(root, {recursive: true, force: true});});
  function run(id: string, purpose = 'character', at = START + 1000, status = 'completed') {
    const event = store.enqueue('wake', {reason: '隔离测试'}, id, at);
    store.db.prepare('INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,1,?,?,?)').run(id, event.eventId, at, status, purpose);
  }
  function request(id: string, ordinal: number, at = START + 1000, status = 'completed') {
    store.db.prepare('INSERT INTO character_calls(run_id,ordinal,mode,started_at,status,prompt) VALUES (?,?,?,?,?,?)').run(id, ordinal, ordinal === 1 ? 'shallow' : 'deep', at, status, '隔离测试输入');
  }
  function perceptionStep(id:string,ordinal:number,step:unknown,at=START+1000){
    store.db.prepare('INSERT INTO semantic_calls(id,job_id,task,created_at,step) VALUES (?,?,\'perception\',?,?)').run(`${id}:${ordinal}`,id,at,JSON.stringify(step));
  }
  return {store, run, request, perceptionStep, count: (start = START) => foregroundCallCount(store, start, start + DAY)};
}

test('legacy character, narration, perception and world calls count once and memory remains separate', t => {
  const f = fixture(t);
  f.run('old-character'); f.run('world', 'world'); f.run('narrator', 'narrator'); f.run('perception', 'perception'); f.run('memory', 'memory');
  assert.equal(f.count(), 4);
  assert.deepEqual(foregroundCallsByPurpose(f.store, START, START + DAY), [
    {purpose: 'character', calls: 1}, {purpose: 'narrator', calls: 1}, {purpose: 'perception', calls: 1}, {purpose: 'world', calls: 1},
  ]);
  const budget = callBudget(f.store, START + 1000);
  assert.equal(budget.used, 4); assert.equal(budget.memory.used, 1); assert.equal(budget.byPurpose.reduce((n, p) => n + p.calls, 0), budget.used);
});

test('a new character run reserves one call then replaces the reservation with actual requests', t => {
  const f = fixture(t);
  f.run('new', 'character', START + 1000, 'running'); assert.equal(f.count(), 1);
  f.request('new', 1); assert.equal(f.count(), 1, 'first request replaces rather than adds to the reservation');
  f.request('new', 2); assert.equal(f.count(), 2, 'deep escalation is another real request');
  assert.equal(callBudget(f.store, START + 1000).used, 2);
  assert.deepEqual(callBudget(f.store, START + 1000).byPurpose, [{purpose: 'character', calls: 2}]);
});

test('failed, running, interrupted and stale requests still consume actual call count', t => {
  const f = fixture(t);
  for (const status of ['failed', 'running', 'interrupted', 'stale']) {
    f.run(status, 'character', START + 1000, status); f.request(status, 1, START + 1000, status);
  }
  f.request('failed', 2, START + 2000, 'completed');
  assert.equal(f.count(), 5);
  f.run('old-failure', 'character', START + 3000, 'failed'); assert.equal(f.count(), 6, 'legacy failures do not disappear');
});

test('Jev transport records do not enter foreground LLM accounting', t => {
  const f = fixture(t);
  for (const task of ['reflection', 'perception', 'memory_index']) f.store.db.prepare('INSERT INTO semantic_calls(id,task,created_at,step) VALUES (?,?,?,?)')
    .run(task, task, START + 1000, JSON.stringify({provider: 'jev', status: 'completed', durationMs: 1}));
  assert.equal(f.count(), 0); assert.equal(callBudget(f.store, START + 1000).used, 0);
});

test('completed Jev and local perception replacements consume no foreground LLM budget',t=>{
  const f=fixture(t);
  for(const provider of ['jev','local']){
    f.run(provider,'perception');f.perceptionStep(provider,1,{provider,status:'completed',adopted:true,durationMs:2});
  }
  assert.equal(f.count(),0);assert.equal(callBudget(f.store,START+1000).used,0);
  assert.deepEqual(foregroundCallsByPurpose(f.store,START,START+DAY),[]);
});

test('perception fallback attempts count even when they fail or an earlier Jev step succeeded',t=>{
  const f=fixture(t);
  f.run('fallback','perception',START+1000,'failed');
  f.perceptionStep('fallback',1,{provider:'jev',status:'completed',adopted:true,durationMs:10});
  f.perceptionStep('fallback',2,{provider:'llm',status:'failed',adopted:false,durationMs:100});
  assert.equal(f.count(),1,'actual fallback evidence wins over a Jev success or adoption label');
  f.perceptionStep('fallback',3,{provider:'llm',status:'completed',adopted:true,durationMs:100});
  assert.equal(f.count(),2,'each actual LLM attempt counts independently');
  f.perceptionStep('fallback',4,{provider:'llm',status:'skipped',durationMs:0});
  assert.equal(f.count(),2,'a skipped request is not a billable attempt');
  f.run('shadow','perception');f.perceptionStep('shadow',1,{provider:'jev',status:'completed',adopted:false});
  f.perceptionStep('shadow',2,{provider:'llm',status:'completed',adopted:true});assert.equal(f.count(),3);
});

test('running or incomplete perception traces keep a reservation until direct completion is recorded',t=>{
  const f=fixture(t);f.run('working','perception',START+1000,'running');assert.equal(f.count(),1);
  f.perceptionStep('working',1,{provider:'jev',status:'completed',adopted:false});assert.equal(f.count(),1,'Jev success alone does not prove there was no fallback');
  f.perceptionStep('working',2,{provider:'jev',status:'completed',adopted:true});assert.equal(f.count(),1,'an unfinished run can still have an unrecorded request');
  f.store.db.prepare("UPDATE runs SET status='completed' WHERE id='working'").run();assert.equal(f.count(),0);
  f.run('uncertain','perception',START+1000,'failed');f.perceptionStep('uncertain',1,{provider:'jev',status:'failed',reason:'timeout'});
  assert.equal(f.count(),1,'missing fallback evidence is unknown, not proof of zero requests');
});

test('perception decision-only audit remains compatible and duplicated audit storage is not counted twice',t=>{
  const f=fixture(t),steps=[{provider:'jev',status:'failed',reason:'timeout'},{provider:'llm',status:'failed',durationMs:200}];
  f.run('legacy-trace','perception',START+1000,'failed');
  f.store.db.prepare('UPDATE runs SET decision=? WHERE id=?').run(JSON.stringify({inferenceSteps:steps}),'legacy-trace');assert.equal(f.count(),1);
  steps.forEach((step,i)=>f.perceptionStep('legacy-trace',i,step));assert.equal(f.count(),1,'semantic_calls and run.decision contain the same attempts');
  f.run('direct-trace','perception');f.store.db.prepare('UPDATE runs SET decision=? WHERE id=?').run(JSON.stringify({inferenceSteps:[{provider:'jev',status:'completed',adopted:true}]}),'direct-trace');
  assert.equal(f.count(),1);
  f.run('old-perception','perception');assert.equal(f.count(),2,'old calls without request audit continue to count once');
});

test('malformed and incomplete historical perception audit does not crash or erase call accounting',t=>{
  const f=fixture(t),values=['broken-json',JSON.stringify({inferenceSteps:'not-an-array'}),JSON.stringify({inferenceSteps:[null,'invalid',{}, {provider:'jev',status:'completed'}]})];
  for(const [index,value]of values.entries()){const id=`bad-${index}`;f.run(id,'perception');f.store.db.prepare('UPDATE runs SET decision=? WHERE id=?').run(value,id);}
  f.run('bad-semantic','perception');f.store.db.prepare("INSERT INTO semantic_calls(id,job_id,task,created_at,step) VALUES ('bad','bad-semantic','perception',?,'broken-json')").run(START+1000);
  assert.equal(f.count(),4);
});

test('perception traces retain the run start day when old step records have no request start time',t=>{
  const f=fixture(t);f.run('crossing-perception','perception',START-1000);f.perceptionStep('crossing-perception',1,{provider:'llm',status:'completed'},START+1000);
  assert.equal(f.count(START-DAY),1);assert.equal(f.count(),0,'semantic created_at is receipt time and must not be mistaken for request start');
});

test('day boundaries use request start times, including a run whose shallow and deep calls span midnight', t => {
  const f = fixture(t);
  f.run('crossing', 'character', START - 1000);
  f.request('crossing', 1, START - 1000); f.request('crossing', 2, START);
  f.run('end', 'character', START + DAY - 1); f.request('end', 1, START + DAY - 1); f.request('end', 2, START + DAY);
  f.run('legacy-start', 'narrator', START); f.run('legacy-end', 'narrator', START + DAY);
  f.run('reserved', 'character', START + 1000, 'running');
  assert.equal(f.count(START - DAY), 1);
  assert.equal(f.count(), 4, 'includes exact day start, excludes exact next day');
  assert.equal(f.count(START + DAY), 2);
  assert.equal(callBudget(f.store, START + 12 * 60 * 60_000).used, 4);
});

test('empty ranges count zero and invalid ranges fail rather than silently changing budget scope', t => {
  const f = fixture(t); f.run('call');
  assert.equal(foregroundCallCount(f.store, START, START), 0);
  assert.throws(() => foregroundCallCount(f.store, START + 1, START), RangeError);
  assert.throws(() => foregroundCallCount(f.store, NaN, START), RangeError);
});

test('restart recovery closes only unfinished requests of interrupted turns without losing usage or budget', t => {
  const f = fixture(t), completedAt = START + 2000, recoveredAt = START + 5000;
  f.run('interrupted-turn', 'character', START + 1000, 'running');
  f.request('interrupted-turn', 1, START + 1000, 'completed');
  f.request('interrupted-turn', 2, START + 3000, 'running');
  f.store.db.prepare('UPDATE character_calls SET finished_at=?,usage=?,decision=? WHERE run_id=? AND ordinal=1')
    .run(completedAt, JSON.stringify({inputTokens: 12, outputTokens: 3}), '{"completed":"evidence"}', 'interrupted-turn');
  f.run('already-interrupted', 'character', START + 1000, 'interrupted');
  f.request('already-interrupted', 1, START + 1000, 'running');
  f.run('completed-parent'); f.request('completed-parent', 1, START + 1000, 'running');
  f.run('failed-parent', 'character', START + 1000, 'failed'); f.request('failed-parent', 1, START + 1000, 'running');
  f.run('ended-request', 'character', START + 1000, 'running'); f.request('ended-request', 1, START + 1000, 'running');
  f.store.db.prepare('UPDATE character_calls SET finished_at=? WHERE run_id=?').run(completedAt, 'ended-request');
  const saved = () => f.store.db.prepare('SELECT * FROM character_calls WHERE run_id=? AND ordinal=1').get('interrupted-turn');
  const beforeCompleted = saved(), beforeCount = f.count();
  f.store.recover(recoveredAt);
  assert.deepEqual(saved(), beforeCompleted, 'completed call status, finish time, usage and answer remain unchanged');
  const resumed = f.store.db.prepare('SELECT status,finished_at,error FROM character_calls WHERE run_id=? AND ordinal=2').get('interrupted-turn') as any;
  assert.equal(resumed.status, 'interrupted'); assert.equal(resumed.finished_at, recoveredAt); assert.match(resumed.error, /中断/);
  assert.equal((f.store.db.prepare('SELECT status FROM character_calls WHERE run_id=?').get('already-interrupted') as any).status, 'interrupted');
  for (const id of ['completed-parent', 'failed-parent', 'ended-request']) {
    assert.equal((f.store.db.prepare('SELECT status FROM character_calls WHERE run_id=?').get(id) as any).status, 'running', id);
  }
  assert.equal(f.count(), beforeCount, 'interrupted requests were still actually attempted');
  const recovered = f.store.db.prepare('SELECT * FROM character_calls ORDER BY run_id,ordinal').all();
  f.store.recover(recoveredAt + 1000);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM character_calls ORDER BY run_id,ordinal').all(), recovered, 'repeated recovery does not rewrite audit timestamps');
});


test('physical primary and fallback requests count once across call/run/step mirrors and UTC midnight', t=>{
  const f=fixture(t), last=START+DAY-1;
  const attempts=[
    {model:'zhipu/primary',status:'failed',startedAt:last,inputTokens:7,outputTokens:2},
    {model:'tokener/fallback',status:'completed',startedAt:last+2,inputTokens:10,outputTokens:3},
    {model:'tokener/skipped',status:'not_sent',startedAt:last+2}
  ];
  const usage={model:'tokener/fallback',inputTokens:10,outputTokens:3,routeAttempts:attempts};
  for(const purpose of ['character','narrator','perception','world']){
    f.run(purpose,purpose,last);f.store.db.prepare('UPDATE runs SET finished_at=?,usage=? WHERE id=?').run(last+3,JSON.stringify(usage),purpose);
  }
  f.request('character',1,last);
  f.store.db.prepare("UPDATE character_calls SET finished_at=?,usage=? WHERE run_id='character'").run(last+3,JSON.stringify(usage));
  f.perceptionStep('perception',1,{provider:'llm',status:'completed',usage});
  assert.equal(f.count(),4);assert.equal(f.count(START+DAY),4);
  f.store.db.prepare("UPDATE runs SET usage=NULL WHERE id='perception'").run();
  assert.equal(f.count(),4);assert.equal(f.count(START+DAY),4,'semantic-call receipts can stand alone');
  const total=characterRunUsage(f.store,'character')!;
  assert.equal(total.inputTokens,17);assert.equal(total.outputTokens,5);
  assert.deepEqual(total.routeAttempts,attempts);
  delete (attempts[0] as any).inputTokens;
  f.store.db.prepare("UPDATE character_calls SET usage=? WHERE run_id='character'").run(JSON.stringify(usage));
  assert.equal(characterRunUsage(f.store,'character')!.inputTokens,undefined,'missing usage must not become zero or the final-route subtotal');
});

test('in-flight fallback is counted on its own row and preflight failures do not count as sends',t=>{
  const f=fixture(t);f.run('inflight','character',START+1000,'running');f.request('inflight',1,START+1000,'running');
  const write=(statuses:string[])=>f.store.db.prepare('UPDATE character_calls SET usage=?').run(JSON.stringify({routeAttempts:statuses.map(status=>({status,startedAt:START+1000}))}));
  write(['failed','running']);assert.equal(f.count(),2);
  write(['not_sent','running']);assert.equal(f.count(),1);
  write(['not_sent']);assert.equal(f.count(),0);
});
