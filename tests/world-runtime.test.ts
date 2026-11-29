import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { OpenClawError } from '../src/providers/openclaw.ts';
import { Kernel } from '../src/kernel.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { changeCausalLifePlan, createCausalLifeState } from '../src/causal-life.ts';
import { queueWorldGeneration, runWorldTurn } from '../src/world-runtime.ts';
import { worldSnapshot } from '../src/world.ts';
import type { LifeState } from '../src/life-types.ts';
import type { WorldContext, WorldGenerationResult, WorldProvider } from '../src/world-types.ts';

const personaPath = fileURLToPath(new URL('../characters/linche.json', import.meta.url));
const persona = await loadPersona(personaPath);
const MINUTE = 60_000;
const daytime = Date.parse('2026-09-11T02:00:00Z');
const quiet = (): WorldGenerationResult => ({ decision: { summary: '当前无新的外部变化。', event: null, nextEventMinutes: 30 } });
function deferred() {
  let release!: (result: WorldGenerationResult) => void;
  let entered!: (context: WorldContext) => void;
  const result = new Promise<WorldGenerationResult>(resolve => { release = resolve; });
  const started = new Promise<WorldContext>(resolve => { entered = resolve; });
  let calls = 0;
  const provider: WorldProvider = { async generateWorld(context) { calls++; entered(context); return result; } };
  return { provider, started, release, calls: () => calls };
}
async function fixture(at = daytime) {
  const dir = await mkdtemp(join(tmpdir(), 'ssai-world-runtime-'));
  const store = new Store(dir);
  store.set('config', { id: 'world-runtime', provider: 'demo', clock: 'test', testNow: at, paused: false,
    allowedHosts: [], allowedTools: [], maxDailyCalls: 80, lifeEnabled: true, lifeEngine: 'causal' });
  store.set('persona', persona); store.set('state', createInitialState(persona, at));
  store.set('life', createCausalLifeState('world-runtime', persona, at));
  queueWorldGeneration(store, at);
  const row = store.db.prepare("SELECT * FROM events WHERE kind='world_generation'").get() as any;
  return { store, row, cleanup: async () => { store.close(); await rm(dir, { recursive: true, force: true }); } };
}
const eventRow = (store: Store, id: string): any => store.db.prepare('SELECT * FROM events WHERE id=?').get(id);
const runs = (store: Store): any[] => store.db.prepare('SELECT * FROM runs ORDER BY rowid').all();

test('an outcome returning after sleep starts is stale before any fact or outcome is committed', async () => {
  let now = Date.parse('2026-09-11T14:59:30Z'); // 22:59:30 local.
  const { store, row, cleanup } = await fixture(now);
  const pending = deferred(); let active: Promise<void> | undefined;
  try {
    const life = store.get<LifeState>('life')!;
    life.current = { id: 'work-before-sleep', kind: 'creative_work', status: 'awaiting_outcome', title: '检查试印', detail: '还没确认完成。',
      durationMinutes: 20, startedAt: now - 20 * MINUTE, endsAt: now, nextMomentAt: now, moment: 0 };
    life.nextEventAt = now; store.set('life', life);
    active = runWorldTurn(store, pending.provider, row, () => now);
    const input = await pending.started;
    now += MINUTE;
    pending.release({ decision: { summary: '完成试印检查。', event: { kind: 'activity_outcome', title: '试印确认', detail: '虚构小册子的试印检查完成。',
      causes: [input.life.current.id], activityId: input.life.current.id, outcome: 'succeeded', changes: [{ key: 'project.book.proof', before: null, after: 'checked' }] }, nextEventMinutes: 30 },
      usage: { inputTokens: 17, outputTokens: 9, model: 'delayed-fixture' } });
    await active;
    assert.deepEqual(worldSnapshot(store), { revision: 0, facts: [], recentEvents: [] });
    assert.equal(store.get<LifeState>('life')!.current.status, 'sleeping');
    assert.equal(store.get<LifeState>('life')!.planned.filter(plan => plan.title === '检查试印').length, 1);
    assert.equal(store.lifeExperiences().filter(experience => experience.kind === 'activity_outcome').length, 0);
    assert.equal(store.db.prepare("SELECT id FROM events WHERE kind='world'").get(), undefined);
    assert.equal(runs(store)[0].status, 'stale');
    assert.equal(JSON.parse(runs(store)[0].usage).outputTokens, 9);
    assert.equal(eventRow(store, row.id).status, 'pending');
    assert.equal(eventRow(store, row.id).due_at, now);
    await runWorldTurn(store, { async generateWorld(context) {
      assert.equal(context.life.current.status, 'sleeping');
      assert.match(context.previousError!, /睡眠时段已变化/);
      return { decision: { summary: '睡眠中有一段梦。', event: { kind: 'dream', title: '梦中的书页', detail: '梦见书页漂浮；不是现实进度。',
        causes: [context.life.current.id], activityId: context.life.current.id, changes: [] }, nextEventMinutes: 60 } };
    } }, eventRow(store, row.id), () => now);
    assert.equal(worldSnapshot(store).recentEvents[0].kind, 'dream');
    assert.equal(store.lifeExperiences().filter(experience => experience.kind === 'dream').length, 1);
    assert.equal(store.messages().length, 0);
  } finally { pending.release(quiet()); await active; await cleanup(); }
});

test('a dream returning after waking is not attached to the new awake activity', async () => {
  let now = Date.parse('2026-09-11T23:59:30Z'); // 07:59:30 the next local morning.
  const { store, row, cleanup } = await fixture(now);
  const pending = deferred(); let active: Promise<void> | undefined;
  try {
    const life = store.get<LifeState>('life')!;
    life.planned = [{ kind: 'reading', title: '晨间阅读', detail: '继续昨天选好的章节。', durationMinutes: 20 }]; store.set('life', life);
    active = runWorldTurn(store, pending.provider, row, () => now);
    const input = await pending.started;
    assert.equal(input.life.current.status, 'sleeping');
    now += MINUTE;
    pending.release({ decision: { summary: '睡眠中梦到书页。', event: { kind: 'dream', title: '书页的梦', detail: '这是梦境，不是真实书本变化。', causes: [input.life.current.id], activityId: input.life.current.id, changes: [] }, nextEventMinutes: 30 } });
    await active;
    assert.equal(store.get<LifeState>('life')!.current.status, 'active');
    assert.equal(store.get<LifeState>('life')!.current.title, '晨间阅读');
    assert.equal(worldSnapshot(store).recentEvents.length, 0);
    assert.equal(store.lifeExperiences().filter(experience => experience.kind === 'dream').length, 0);
    assert.equal(runs(store)[0].status, 'stale');
    assert.equal(eventRow(store, row.id).status, 'pending');
  } finally { pending.release(quiet()); await active; await cleanup(); }
});

test('progress finishing after the activity deadline is reevaluated as an outcome instead', async () => {
  let now = daytime;
  const { store, row, cleanup } = await fixture(now);
  const pending = deferred(); let active: Promise<void> | undefined;
  try {
    const life = store.get<LifeState>('life')!;
    life.current = { id: 'short-work', kind: 'creative_work', status: 'active', title: '核对封面', detail: '目前正在核对。', durationMinutes: 1,
      startedAt: now, endsAt: now + MINUTE, nextMomentAt: now + MINUTE, moment: 0 };
    life.nextEventAt = now + MINUTE; store.set('life', life);
    active = runWorldTurn(store, pending.provider, row, () => now);
    const input = await pending.started;
    now += 2 * MINUTE;
    pending.release({ decision: { summary: '正在检查纸张。', event: { kind: 'activity_progress', title: '中途检查', detail: '正在进行封面检查。', causes: [input.life.current.id], activityId: input.life.current.id, changes: [] }, nextEventMinutes: 30 } });
    await active;
    assert.equal(store.get<LifeState>('life')!.current.status, 'awaiting_outcome');
    assert.equal(worldSnapshot(store).recentEvents.length, 0);
    assert.equal(runs(store)[0].status, 'stale');
  } finally { pending.release(quiet()); await active; await cleanup(); }
});

test('world rows are atomically claimed once and completed rows cannot be generated again', async () => {
  const { store, row, cleanup } = await fixture();
  const pending = deferred(); let active: Promise<void> | undefined;
  try {
    active = runWorldTurn(store, pending.provider, row, () => daytime);
    await pending.started;
    await runWorldTurn(store, pending.provider, row, () => daytime);
    assert.equal(pending.calls(), 1);
    assert.equal(runs(store).length, 1);
    pending.release(quiet()); await active;
    await runWorldTurn(store, pending.provider, row, () => daytime);
    assert.equal(pending.calls(), 1);
    assert.equal(runs(store).length, 1);
    assert.equal(worldSnapshot(store).revision, 1);
    assert.equal(eventRow(store, row.id).status, 'done');
    const input = store.enqueue('user_message', { text: '这是一条用户消息。' }, 'different-domain', daytime);
    await runWorldTurn(store, pending.provider, eventRow(store, input.eventId), () => daytime);
    assert.equal(pending.calls(), 1);
    assert.equal(eventRow(store, input.eventId).status, 'pending');
  } finally { pending.release(quiet()); await active; await cleanup(); }
});

test('five failures stop the same world job until explicit retry and preserve repair feedback', async () => {
  let now = daytime;
  const { store, row, cleanup } = await fixture(now);
  try {
    let calls = 0;
    const failing: WorldProvider = { async generateWorld() { calls++; throw new Error('fixture world unavailable'); } };
    for (let index = 0; index < 5; index++) {
      await runWorldTurn(store, failing, eventRow(store, row.id), () => now);
      const latest = eventRow(store, row.id);
      assert.equal(latest.attempts, index + 1);
      assert.equal(latest.status, index === 4 ? 'failed' : 'pending');
      now = latest.due_at;
    }
    now += 24 * 60 * MINUTE;
    queueWorldGeneration(store, now);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='world_generation'").get()!.n, 1);
    await runWorldTurn(store, failing, row, () => now);
    assert.equal(calls, 5);
    assert.equal(runs(store).length, 5);
    assert.equal(worldSnapshot(store).revision, 0);
    store.db.prepare("UPDATE events SET status='pending',attempts=0,due_at=?,error=NULL WHERE id=?").run(now, row.id);
    await runWorldTurn(store, { async generateWorld(context) { assert.equal(context.previousError, 'fixture world unavailable'); return quiet(); } }, eventRow(store, row.id), () => now);
    assert.equal(eventRow(store, row.id).status, 'done');
    assert.equal(eventRow(store, row.id).attempts, 1);
    assert.equal(runs(store).length, 6);
    assert.equal(store.get('world_error'), null);
  } finally { await cleanup(); }
});

test('a life experience write failure rolls back the world fact, observation and revision together', async () => {
  const { store, row, cleanup } = await fixture();
  try {
    store.db.exec("CREATE TRIGGER reject_world_experience BEFORE INSERT ON life_experiences BEGIN SELECT RAISE(ABORT,'fixture life storage failure'); END");
    await runWorldTurn(store, { async generateWorld() { return { decision: { summary: '外界的一次材料变化。', event: { kind: 'external', title: '样纸暂缺', detail: '工作室的样纸暂时缺货。', causes: [], changes: [{ key: 'resource.sample_paper', before: null, after: 'unavailable' }] }, nextEventMinutes: 30 }, usage: { inputTokens: 23, outputTokens: 10 } }; } }, row, () => daytime);
    assert.deepEqual(worldSnapshot(store), { revision: 0, facts: [], recentEvents: [] });
    assert.equal(store.db.prepare("SELECT id FROM events WHERE kind='world'").get(), undefined);
    assert.equal(store.get('next_world_at'), undefined);
    assert.equal(eventRow(store, row.id).status, 'pending');
    assert.equal(runs(store)[0].status, 'failed');
    assert.equal(JSON.parse(runs(store)[0].usage).inputTokens, 23);
  } finally { await cleanup(); }
});

test('paused model results are stale without advancing paused life or mutating world facts', async () => {
  const { store, row, cleanup } = await fixture();
  const pending = deferred(); let active: Promise<void> | undefined;
  try {
    const lifeBefore = store.get('life');
    active = runWorldTurn(store, pending.provider, row, () => daytime);
    await pending.started;
    store.set('config', { ...store.config, paused: true });
    pending.release(quiet()); await active;
    assert.deepEqual(store.get('life'), lifeBefore);
    assert.equal(worldSnapshot(store).revision, 0);
    assert.equal(runs(store)[0].status, 'stale');
    assert.equal(eventRow(store, row.id).status, 'pending');
  } finally { pending.release(quiet()); await active; await cleanup(); }
});

test('world calls ignore a retired zero quota but still require actual evidence to resolve an activity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-world-budget-'));
  const kernel = new Kernel(root);
  try {
    await kernel.init({ id: 'budget', personaPath, provider: 'demo', clock: 'test' });
    const store = kernel.store('budget'), start = store.config.testNow;
    store.set('config', { ...store.config, lifeEngine:'causal', maxDailyCalls: 0 });
    store.db.prepare("UPDATE events SET status='done'").run();
    const initial = createCausalLifeState('budget', store.persona, start);
    const planned = changeCausalLifePlan(initial, { mode: 'after_current', reason: '测试实际结果需等待世界生成', activities: [{ kind: 'creative_work', title: '检查一张试印', detail: '结果还未确定。', durationMinutes: 20 }] },
      { instanceId: 'budget', persona: store.persona, character: store.state, memories: [], now: start }, 'fixture-input');
    store.set('life', planned.life);
    let worldCalls = 0, characterCalls = 0;
    kernel.worldProviders.set('budget', { async generateWorld() { worldCalls++; return quiet(); } });
    kernel.providers.set('budget', { async decide() { characterCalls++; return { decision: { messages: [], summary: '没有新回应。', nextWakeMinutes: 30 } }; } });
    await kernel.tickInstance('budget');
    store.set('config', { ...store.config, testNow: start + 30 * MINUTE });
    await kernel.tickInstance('budget');
    assert.equal(worldCalls, 2); assert.equal(characterCalls, 0);
    assert.equal(store.get<LifeState>('life')!.current.status, 'awaiting_outcome');
    assert.equal(worldSnapshot(store).recentEvents.length, 0);
    assert.equal(store.lifeExperiences().filter(experience => experience.kind === 'activity_outcome').length, 0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='world_generation' AND status='pending'").get()!.n, 1);
    assert.equal(store.get('world_error'), 'The activity awaiting_outcome requires an activity_outcome decision');
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});


test('failed world generation retains each dispatched route even without token receipts',async t=>{
  const now=Date.parse('2026-09-11T14:00:00Z');
  const {store,row,cleanup}=await fixture(now);t.after(cleanup);
  const attempts=['zhipu/main','tokener/backup'].map(model=>({
    model,status:'failed' as const,startedAt:now,finishedAt:now+1,contextWindow:200000,maxOutputTokens:8192
  }));
  await runWorldTurn(store,{async generateWorld(){
    throw new OpenClawError('RUN_FAILED','Model service unavailable.',{category:'provider_unavailable'},{
      usage:{model:'tokener/backup',routeAttempts:attempts}
    });
  }},row,()=>now);
  const [failed]=runs(store);
  assert.equal(failed.status,'failed');
  assert.deepEqual(JSON.parse(failed.usage),{model:'tokener/backup',routeAttempts:attempts});
});
