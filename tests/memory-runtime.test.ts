import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { initializeMemoryStorage, migrateMemories, listMemoryItems } from '../src/memory-store.ts';
import { runMemoryMaintenance as maintainMemory } from '../src/memory-runtime.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import type { MemoryConsolidationContext, MemoryConsolidationResult, MemoryProvider } from '../src/memory-types.ts';
import { memoryCallsToday } from '../src/memory-research.ts';
import { buildMemoryConsolidationPrompt } from '../src/memory-consolidation.ts';

// These fixtures exercise the heavy worker's transaction/retry protocol.
// Physiology and the light/deep dispatch boundary are tested in memory-sleep.test.ts.
let sleepAttempt=0;
async function runMemoryMaintenance(...args:Parameters<typeof maintainMemory>):Promise<void>{
  const [store,,clock=Date.now]=args,at=clock();
  commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'测试深睡巩固。'},'fixture-sleep',`fixture-sleep-${++sleepAttempt}`,at-60*60_000);
  assert.equal(sleepSnapshot(store,at).stage,'deep');
  await maintainMemory(...args);
}

const NOW = Date.UTC(2026, 8, 20, 2), MINUTE = 60_000;
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-memory-runtime-')); let store = new Store(dir);
  initializeMemoryStorage(store);
  store.set('config', { id: 'memory-fixture', paused: false, provider: 'demo', clock: 'test', testNow: NOW, maxDailyCalls: 80 });
  store.set('persona', JSON.parse(readFileSync(new URL('../characters/linche.json', import.meta.url), 'utf8')));
  store.set('state', { version: 7, updatedAt: NOW, emotion: { valence: 0.2, arousal: 0.4, energy: 0.8 }, relationship: { trust: 0.3, familiarity: 0.1, affinity: 0.2 }, goals: [] });
  migrateMemories(store, NOW);
  t.after(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { get store() { return store; }, restart() { store.close(); store = new Store(dir); initializeMemoryStorage(store); store.recover(NOW); }, dir };
}
function input(store: Store, id: string, at = NOW, text = '我现在住在杭州。'): void {
  const { eventId } = store.enqueue('user_message', { text }, id, at);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(id, text, at, eventId);
  appendNovel(store, { id: `novel-${id}`, at, sourceEventId: eventId, author: 'user', kind: 'user_message', text, knownBy: ['character', 'user'], sourceIds: [] });
}
function result(ctx: MemoryConsolidationContext): MemoryConsolidationResult {
  return { decision: { summary: '更新用户明确自述的现居信息。', changes: [{ operation: 'upsert', key: 'user.city', layer: 'long', kind: 'user_fact', content: '用户自述目前住在杭州。', reason: '明确的现居信息。', sourceIds: [ctx.evidence.find(item => item.kind === 'user_message')!.id], confidence: 1, retention: 'stable', validUntil: null }] }, usage: { inputTokens: 12, outputTokens: 8, model: 'fixture' } };
}
const count = (store: Store, sql: string): number => Number(store.db.prepare(sql).get()!.n);
const jobs = (store: Store): any[] => store.db.prepare('SELECT * FROM memory_jobs ORDER BY rowid').all();
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => resolve = r); return { promise, resolve }; }

test('a source-count failure retries the same evidence with bounded repair feedback and no partial memory write', async t => {
  const f = fixture(t); for (let i = 0; i < 17; i++) input(f.store, `source-${i}`);
  let calls = 0, firstIds: string[] = [];
  const provider: MemoryProvider = { consolidateMemory: async ctx => {
    calls++;
    const answer = result(ctx);
    if (calls === 1) {
      assert.equal(ctx.retryAdvice, undefined);
      firstIds = ctx.evidence.map(item => item.id);
      answer.decision.changes[0].sourceIds = firstIds;
    } else {
      assert.equal(ctx.retryAdvice, 'select_supporting_sources');
      assert.match(buildMemoryConsolidationPrompt(ctx), /本次重试需重新选择每项的支持来源/);
      assert.deepEqual(ctx.evidence.map(item => item.id), firstIds, 'retry preserves the actual batch');
    }
    return answer;
  } };
  await runMemoryMaintenance(f.store, provider, () => NOW, () => false, true);
  assert.equal(jobs(f.store)[0].status, 'failed');
  assert.match(jobs(f.store)[0].error, /sourceIds must be an array with at most 16/);
  assert.equal(listMemoryItems(f.store).length, 0);
  assert.equal(f.store.get('memory_cursor') ?? 0, 0);
  await runMemoryMaintenance(f.store, provider, () => NOW + MINUTE, () => false, true);
  assert.equal(calls, 2); assert.equal(jobs(f.store).length, 1); assert.equal(jobs(f.store)[0].status, 'done');
  assert.equal(listMemoryItems(f.store).length, 1);
});

test('idle ticks never invoke a model; new entries consolidate after a batch or wait threshold', async t => {
  const f = fixture(t); let calls = 0;
  const provider: MemoryProvider = { consolidateMemory: async ctx => { calls++; return result(ctx); } };
  await runMemoryMaintenance(f.store, provider, () => NOW, () => false, true);
  assert.equal(calls, 0);
  input(f.store, 'first');
  await runMemoryMaintenance(f.store, provider, () => NOW);
  assert.equal(calls, 0); assert.equal(jobs(f.store).length, 0);
  const state = f.store.state;
  await runMemoryMaintenance(f.store, provider, () => NOW + 30 * MINUTE);
  assert.equal(calls, 1); assert.equal(jobs(f.store)[0].status, 'done');
  assert.deepEqual(f.store.state, state);
  assert.equal(listMemoryItems(f.store)[0].content, '用户自述目前住在杭州。');
  assert.equal(count(f.store, "SELECT count(*) n FROM runs WHERE purpose='memory' AND status='completed'"), 1);
  assert.equal(count(f.store, "SELECT count(*) n FROM messages WHERE direction='out'"), 0);
  await runMemoryMaintenance(f.store, provider, () => NOW + 120 * MINUTE, () => false, true);
  assert.equal(calls, 1, 'already processed evidence does not call again');
  f.store.set('config', { ...f.store.config, memoryConsolidation: { minEvents: 2 } });
  input(f.store, 'second', NOW + 121 * MINUTE); input(f.store, 'third', NOW + 121 * MINUTE);
  await runMemoryMaintenance(f.store, provider, () => NOW + 121 * MINUTE);
  assert.equal(calls, 2);
});

test('background latency does not hold the character version; same worker cannot double-call and new input stays outside the snapshot', async t => {
  const f = fixture(t); input(f.store, 'first');
  const started = deferred<MemoryConsolidationContext>(), finish = deferred<MemoryConsolidationResult>(); let calls = 0;
  const provider: MemoryProvider = { consolidateMemory: async ctx => { calls++; started.resolve(ctx); return finish.promise; } };
  const running = runMemoryMaintenance(f.store, provider, () => NOW, () => false, true);
  const ctx = await started.promise;
  f.store.set('state', { ...f.store.state, version: 8 }); input(f.store, 'second');
  await runMemoryMaintenance(f.store, provider, () => NOW, () => false, true);
  assert.equal(calls, 1);
  finish.resolve(result(ctx)); await running;
  assert.equal(jobs(f.store)[0].status, 'done'); assert.equal(f.store.state.version, 8);
  assert.equal(f.store.get('memory_cursor'), ctx.throughSeq);
  const later: MemoryProvider = { consolidateMemory: async next => { assert.ok(next.evidence.every(item => !ctx.evidence.some(old => old.id === item.id))); return result(next); } };
  await runMemoryMaintenance(f.store, later, () => NOW, () => false, true);
  assert.equal(jobs(f.store).length, 2);
});

test('a correction during consolidation invalidates its snapshot without overwriting it or advancing the cursor', async t => {
  const f = fixture(t); input(f.store, 'first');
  const started = deferred<MemoryConsolidationContext>(), finish = deferred<MemoryConsolidationResult>();
  const work = runMemoryMaintenance(f.store, { consolidateMemory: async ctx => { started.resolve(ctx); return finish.promise; } }, () => NOW, () => false, true);
  const ctx = await started.promise;
  f.store.set('memory_revision', ctx.revision + 1);
  finish.resolve(result(ctx)); await work;
  assert.equal(jobs(f.store)[0].status, 'stale'); assert.equal(listMemoryItems(f.store).length, 0);
  assert.equal(f.store.get('memory_cursor') ?? 0, 0);
  assert.equal(count(f.store, "SELECT count(*) n FROM runs WHERE status='stale' AND purpose='memory'"), 1);
  await runMemoryMaintenance(f.store, { consolidateMemory: async next => { assert.equal(next.revision, ctx.revision + 1); return result(next); } }, () => NOW, () => false, true);
  assert.equal(jobs(f.store)[1].status, 'done');
});

test('failed attempts retry the persisted batch after restart and redact arbitrary provider errors', async t => {
  const f = fixture(t); input(f.store, 'first'); let calls = 0;
  await runMemoryMaintenance(f.store, { consolidateMemory: async () => { calls++; throw new Error('Bearer private-key-and-conversation'); } }, () => NOW, () => false, true);
  const first = jobs(f.store)[0];
  assert.equal(first.status, 'failed'); assert.ok(!first.error.includes('private-key'));
  assert.equal(f.store.get('memory_cursor') ?? 0, 0);
  f.restart();
  const retry: MemoryProvider = { consolidateMemory: async ctx => { calls++; assert.deepEqual(ctx, JSON.parse(first.snapshot)); return result(ctx); } };
  await runMemoryMaintenance(f.store, retry, () => NOW + 59_999, () => false, true);
  assert.equal(calls, 1, 'force does not skip failure backoff');
  await runMemoryMaintenance(f.store, retry, () => NOW + MINUTE, () => false, true);
  assert.equal(calls, 2); assert.equal(jobs(f.store).length, 1); assert.equal(jobs(f.store)[0].attempts, 2);
  assert.equal(jobs(f.store)[0].status, 'done');
  assert.equal(count(f.store, "SELECT count(*) n FROM runs WHERE purpose='memory'"), 2);
});

test('shutdown does not submit in-flight changes and interrupted runs resume durably at startup', async t => {
  const f = fixture(t); input(f.store, 'first'); let closed = false;
  const started = deferred<MemoryConsolidationContext>(), finish = deferred<MemoryConsolidationResult>();
  const work = runMemoryMaintenance(f.store, { consolidateMemory: async ctx => { started.resolve(ctx); return finish.promise; } }, () => NOW, () => closed, true);
  const ctx = await started.promise; closed = true;
  finish.resolve(result(ctx)); await work;
  assert.equal(jobs(f.store)[0].status, 'running'); assert.equal(listMemoryItems(f.store).length, 0);
  f.restart();
  await runMemoryMaintenance(f.store, { consolidateMemory: async next => result(next) }, () => NOW + 10, () => false, true);
  assert.equal(jobs(f.store)[0].status, 'done'); assert.equal(jobs(f.store)[0].attempts, 2);
  assert.equal(count(f.store, "SELECT count(*) n FROM runs WHERE purpose='memory' AND status='interrupted'"), 1);
});

test('memory ignores retired daily caps while pause and explicit disable prevent new calls', async t => {
  const f = fixture(t); input(f.store, 'first'); let calls = 0;
  f.store.set('config', { ...f.store.config, maxDailyCalls: 0, memoryConsolidation: { maxDailyCalls: 1 } });
  const provider: MemoryProvider = { consolidateMemory: async ctx => { calls++; return result(ctx); } };
  await runMemoryMaintenance(f.store, provider, () => NOW, () => false, true);
  assert.equal(calls, 1, 'main character budget does not accidentally suppress the independent worker');
  input(f.store, 'second');
  await runMemoryMaintenance(f.store, provider, () => NOW, () => false, true);
  assert.equal(calls, 2); assert.equal(f.store.get('memory_next_at'), null);
  input(f.store, 'third');
  f.store.set('config', { ...f.store.config, paused: true });
  await runMemoryMaintenance(f.store, provider, () => NOW + 86_400_000, () => false, true); assert.equal(calls, 2);
  f.store.set('config', { ...f.store.config, paused: false, memoryConsolidation: { enabled: false } });
  await runMemoryMaintenance(f.store, provider, () => NOW + 86_400_000, () => false, true); assert.equal(calls, 2);
  f.store.set('config', { ...f.store.config, memoryConsolidation: { enabled: true, maxDailyCalls: 0 } });
  await runMemoryMaintenance(f.store, provider, () => NOW + 86_400_000, () => false, true); assert.equal(calls, 3);
});

test('invalid provider changes atomically fail with no new memory, messages, or state changes', async t => {
  const f = fixture(t); input(f.store, 'first'); const state = f.store.state;
  await runMemoryMaintenance(f.store, { consolidateMemory: async ctx => { const next = result(ctx); (next.decision as any).messages = ['forbidden']; return next; } }, () => NOW, () => false, true);
  assert.equal(jobs(f.store)[0].status, 'failed'); assert.equal(listMemoryItems(f.store).length, 0);
  assert.deepEqual(f.store.state, state); assert.equal(f.store.get('memory_cursor') ?? 0, 0);
  assert.equal(count(f.store, "SELECT count(*) n FROM messages WHERE direction='out'"), 0);
  assert.deepEqual(JSON.parse(jobs(f.store)[0].usage), { inputTokens: 12, outputTokens: 8, model: 'fixture' });
});

test('failed preparation costs no model calls across restart while actual and legacy attempts remain counted',async t=>{
  const f=fixture(t);input(f.store,'source');let calls=0;
  const provider:MemoryProvider={consolidateMemory:async context=>{calls++;return result(context);}};
  await runMemoryMaintenance(f.store,provider,()=>NOW,()=>false,true,async()=>{throw new Error('synthetic preparation failure');});
  assert.equal(calls,0);assert.equal(memoryCallsToday(f.store,NOW),0);
  f.restart();assert.equal(memoryCallsToday(f.store,NOW),0,'durable accounting must not reinterpret zero-call runs as legacy calls');
  await runMemoryMaintenance(f.store,provider,()=>NOW+MINUTE,()=>false,true);
  assert.equal(calls,1);assert.equal(memoryCallsToday(f.store,NOW+MINUTE),1);
  const event=f.store.enqueue('memory_maintenance',{},'legacy-memory',NOW).eventId;
  f.store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES ('legacy-memory',?,1,?,'completed','memory')").run(event,NOW);
  assert.equal(memoryCallsToday(f.store,NOW+MINUTE),2,'older attempts without step accounting retain conservative compatibility');
});
