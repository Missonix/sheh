import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { appendNovel, novelEntries } from '../src/narrative-store.ts';
import { queueNarration, runNarrativeStage } from '../src/narrative-runtime.ts';
import { narrativeRecoveryDiagnostics, narrativeRetryDelay } from '../src/narrative-recovery.ts';
import { PERCEPTION_MAX_AGE_MS } from '../src/narrative-time.ts';
import type { NarrativeProvider } from '../src/narrative-types.ts';
import { OpenClawError } from '../src/providers/openclaw.ts';

const MINUTE = 60_000, NOW = Date.parse('2026-09-20T07:00:00Z');
const get = (store: Store, id: string) => store.db.prepare('SELECT * FROM events WHERE id=?').get(id) as any;
const countRuns = (store: Store) => Number((store.db.prepare('SELECT count(*) AS n FROM runs').get() as any).n);
function provider(overrides: Partial<NarrativeProvider> = {}): NarrativeProvider {
  return { narrate: async () => ({ decision: { summary: '根据当前时刻重新确认场景。', paragraphs: [], cast: [], continuity: '等待当前实际观察。', nextEventMinutes: 60 } }),
    perceive: async () => ({ decision: { summary: '没有新的感知。', observations: [] } }),
    decideCharacter: async () => { throw new Error('No character calls in recovery tests'); }, ...overrides };
}
async function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-narrative-recovery-'));
  let store = new Store(root);
  const persona = await loadPersona(resolve('characters/linche.json'));
  store.set('persona', persona); store.set('state', createInitialState(persona, NOW));
  store.set('config', { id: 'fixture', provider: 'demo', clock: 'test', testNow: NOW, paused: false, allowedHosts: [], allowedTools: [], maxDailyCalls: 80, lifeEnabled: true, lifeEngine: 'narrative' });
  store.set('next_narrative_at', NOW + 60 * MINUTE);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { get store() { return store; }, restart() { store.close(); store = new Store(root); } };
}
function failed(store: Store, kind: 'narration' | 'perception', at: number, attempts: number, body: any = { reason: '世界推进' }) {
  const { eventId } = store.enqueue(kind, body, `${kind}:${at}:${attempts}`, at, at + narrativeRetryDelay(attempts));
  store.db.prepare("UPDATE events SET status='failed',attempts=?,error='network timeout' WHERE id=?").run(attempts, eventId);
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose,error) VALUES (?,?,0,?,?,'failed',?,'network timeout')").run(`old-run:${eventId}`, eventId, at, at, kind === 'narration' ? 'narrator' : 'perception');
  return eventId;
}
function world(store: Store, at: number, id = 'old-world') {
  return appendNovel(store, { id, at, sourceEventId: 'original-world-event', author: 'narrator', kind: 'world', text: '窗外是当时的夜色。', knownBy: [], sourceIds: [] });
}

test('legacy terminal narrator failure resumes the same event once with current-time context', async t => {
  const f = await fixture(t), old = NOW - 9 * 86400000;
  const id = failed(f.store, 'narration', old, 5);
  queueNarration(f.store, NOW); queueNarration(f.store, NOW);
  assert.equal(get(f.store, id).status, 'pending'); assert.equal(get(f.store, id).attempts, 5);
  assert.equal((f.store.db.prepare("SELECT count(*) n FROM events WHERE kind='narration'").get() as any).n, 1);
  let calls = 0;
  await runNarrativeStage(f.store, provider({ narrate: async context => {
    calls++; assert.equal(context.now, NOW); return provider().narrate(context);
  } }), get(f.store, id), () => NOW);
  assert.equal(calls, 1); assert.equal(get(f.store, id).status, 'done'); assert.equal(get(f.store, id).attempts, 6);
  assert.equal(countRuns(f.store), 2);
  assert.equal((f.store.db.prepare("SELECT error FROM runs WHERE status='failed'").get() as any).error, 'network timeout');
  assert.equal(novelEntries(f.store).length, 0, 'recovery never invents missed life');
});

test('persistent exponential backoff survives restart, stays bounded and never creates a hot retry loop', async t => {
  const f = await fixture(t), old = NOW - 2 * 60 * MINUTE;
  const id = failed(f.store, 'narration', old, 5), broken = provider({ narrate: async () => { throw new Error('still offline'); } });
  queueNarration(f.store, NOW);
  await runNarrativeStage(f.store, broken, get(f.store, id), () => NOW);
  assert.equal(get(f.store, id).status, 'pending'); assert.equal(get(f.store, id).attempts, 6);
  assert.equal(get(f.store, id).due_at, NOW + 60 * MINUTE);
  const runs = countRuns(f.store); f.restart();
  for (let step = 0; step < 4; step++) {
    queueNarration(f.store, NOW + step * MINUTE);
    await runNarrativeStage(f.store, broken, get(f.store, id), () => NOW + step * MINUTE);
  }
  assert.equal(countRuns(f.store), runs); assert.equal(get(f.store, id).attempts, 6);
  await runNarrativeStage(f.store, broken, get(f.store, id), () => NOW + 60 * MINUTE);
  assert.equal(get(f.store, id).attempts, 7); assert.equal(get(f.store, id).due_at, NOW + 180 * MINUTE);
  assert.equal(narrativeRetryDelay(1000), 6 * 60 * MINUTE);
  const status = narrativeRecoveryDiagnostics(f.store, NOW + 60 * MINUTE).stages[0];
  assert.equal(status.blocked, true); assert.equal(status.lastSuccess, null); assert.equal(status.retryAt, NOW + 180 * MINUTE);
});

test('pause preserves failed and stale events without advancing or calling a model', async t => {
  const f = await fixture(t), source = world(f.store, NOW - 86400000);
  const narrator = failed(f.store, 'narration', NOW - 86400000, 5);
  const perception = failed(f.store, 'perception', NOW - 86400000, 5, { sourceIds: [source.id] });
  const pending = f.store.enqueue('narration', { reason: 'pending' }, 'pending', NOW).eventId;
  f.store.set('config', { ...f.store.config, paused: true });
  queueNarration(f.store, NOW);
  await runNarrativeStage(f.store, provider({ narrate: async () => { throw new Error('must not run'); } }), get(f.store, pending), () => NOW);
  assert.equal(get(f.store, narrator).status, 'failed'); assert.equal(get(f.store, perception).status, 'failed');
  assert.equal(get(f.store, pending).attempts, 0); assert.equal(countRuns(f.store), 2);
  assert.equal(narrativeRecoveryDiagnostics(f.store, NOW).paused, true);
});

test('narrator format repair uses bounded short retries but timeouts retain network backoff',async t=>{
  const f=await fixture(t),id=f.store.enqueue('narration',{reason:'当前世界'},'repair-world',NOW).eventId;
  let calls=0;
  const p=provider({narrate:async()=>{calls++;throw new OpenClawError('INVALID_OUTPUT','Decision must be strict JSON');}});
  for(const [at,delay] of [[NOW,1000],[NOW+1000,5000],[NOW+6000,8*MINUTE]]){
    await runNarrativeStage(f.store,p,get(f.store,id),()=>at!);
    assert.equal(get(f.store,id).due_at,at!+delay!);
    await runNarrativeStage(f.store,p,get(f.store,id),()=>at!);
  }
  assert.equal(calls,3);assert.equal(countRuns(f.store),3);assert.equal(novelEntries(f.store).length,0);
  const timeout=f.store.enqueue('narration',{reason:'超时测试'},'timeout-world',NOW).eventId;
  await runNarrativeStage(f.store,provider({narrate:async()=>{throw new OpenClawError('TIMEOUT','Request timed out');}}),get(f.store,timeout),()=>NOW);
  assert.equal(get(f.store,timeout).due_at,NOW+2*MINUTE);
});

test('manual narrator requeue recovers only the same event’s immediately preceding output limit',async t=>{
  const {failureMessage}=await import('../src/providers/openclaw-diagnostics.ts');
  const f=await fixture(t),first=f.store.enqueue('narration',{},'length-case',NOW).eventId;
  const limit=failureMessage({category:'output_limit',stopReason:'length',maxOutputTokens:8192});
  const failing=provider({narrate:async()=>{throw new OpenClawError('INCOMPLETE_RUN',limit);}});
  await runNarrativeStage(f.store,failing,get(f.store,first),()=>NOW);
  const reset=(id:string)=>f.store.db.prepare("UPDATE events SET status='pending',attempts=0,due_at=?,error=NULL WHERE id=?").run(NOW,id);
  reset(first);f.restart();
  const seen:Array<boolean|undefined>=[];
  const checking=provider({narrate:async ctx=>{assert.equal(ctx.previousError,undefined);seen.push(ctx.previousOutputTruncated);throw new Error('other failure');}});
  const other=f.store.enqueue('narration',{},'independent-case',NOW).eventId;
  await runNarrativeStage(f.store,checking,get(f.store,other),()=>NOW);
  await runNarrativeStage(f.store,checking,get(f.store,first),()=>NOW);
  reset(first);await runNarrativeStage(f.store,checking,get(f.store,first),()=>NOW);
  assert.deepEqual(seen,[undefined,true,undefined]);
});

test('obsolete failed perception keeps source and failure audit, retires once and queues the current world', async t => {
  const f = await fixture(t), old = NOW - 9 * 86400000, source = world(f.store, old);
  const id = failed(f.store, 'perception', old, 5, { sourceIds: [source.id] });
  const original = novelEntries(f.store);
  queueNarration(f.store, NOW); queueNarration(f.store, NOW);
  assert.equal(get(f.store, id).status, 'superseded'); assert.match(get(f.store, id).error, /过期/);
  assert.deepEqual(novelEntries(f.store), original);
  assert.equal(countRuns(f.store), 1); assert.equal(get(f.store, id).attempts, 5);
  const next = f.store.db.prepare("SELECT * FROM events WHERE kind='narration' AND status='pending'").all() as any[];
  assert.equal(next.length, 1); assert.equal(next[0].created_at, NOW);
  await runNarrativeStage(f.store, provider({ perceive: async () => { throw new Error('must not replay obsolete senses'); } }), get(f.store, id), () => NOW);
  assert.equal(countRuns(f.store), 1);
});

test('a fresh failed perception retries without regenerating its already committed world', async t => {
  const f = await fixture(t), at = NOW - 3 * MINUTE, source = world(f.store, at);
  const id = failed(f.store, 'perception', at, 1, { sourceIds: [source.id] });
  queueNarration(f.store, NOW);
  await runNarrativeStage(f.store, provider({ perceive: async context => ({ decision: { summary: '只读取仍在当前时段的候选。', observations: [{ text: '窗外的场景。', sourceIds: [context.candidates[0].id], sense: 'sight' }] } }) }), get(f.store, id), () => NOW);
  assert.equal(get(f.store, id).status, 'done'); assert.equal(get(f.store, id).attempts, 2);
  assert.equal(novelEntries(f.store).filter(entry => entry.kind === 'world').length, 1);
  assert.equal(novelEntries(f.store).filter(entry => entry.kind === 'perception').length, 1);
});

test('perception that expires during a slow model call is not committed as a fresh observation', async t => {
  const f = await fixture(t), source = world(f.store, NOW), id = f.store.enqueue('perception', { sourceIds: [source.id] }, 'slow-perception', NOW).eventId;
  let now = NOW;
  await runNarrativeStage(f.store, provider({ perceive: async () => {
    now += PERCEPTION_MAX_AGE_MS + 1;
    return { decision: { summary: '返回过迟。', observations: [{ text: '不应入账的感知。', sourceIds: [source.id], sense: 'sight' }] } };
  } }), get(f.store, id), () => now);
  assert.equal(get(f.store, id).status, 'superseded');
  assert.equal((f.store.db.prepare('SELECT status FROM runs').get() as any).status, 'stale');
  assert.equal(novelEntries(f.store).filter(entry => entry.kind === 'perception').length, 0);
  assert.equal(f.store.get('next_narrative_at'), now);
});
