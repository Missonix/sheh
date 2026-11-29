import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../src/kernel.ts';
import { worldSnapshot } from '../src/world.ts';
import type { DecisionContext, DecisionResult, GoalCreation } from '../src/types.ts';
import type { LifeState } from '../src/life-types.ts';
import type { WorldContext, WorldGenerationResult } from '../src/world-types.ts';

const MINUTE = 60_000;
const personaPath = fileURLToPath(new URL('../characters/linche.json', import.meta.url));
const silent = (): DecisionResult => ({ decision: { messages: [], summary: '观察现状，尚未有需要执行的新决定。', nextWakeMinutes: 720 } });
const noWorld = (): WorldGenerationResult => ({ decision: { summary: '当前没有新的外部变化。', event: null, nextEventMinutes: 720 } });
function external(): WorldGenerationResult {
  return { decision: { summary: '画廊的空间限制给后续活动带来具体问题。', nextEventMinutes: 720,
    event: { kind: 'external', title: '画廊调整了展墙空间', detail: '虚构画廊留给小型摄影展的墙面比之前预计更窄，需要重新考虑排布。', causes: [],
      changes: [{ key: 'gallery.layout', before: null, after: '原方案放不下' }] } } };
}
const newGoal = (source: string, id = 'gallery-layout'): GoalCreation => ({ id, title: '找到适合展墙的排布', reason: '空间改变让原方案无法继续',
  successCriteria: '两张照片适配现有展墙', sourceIds: [source], completion: { kind: 'world_fact', key: 'gallery.layout', value: '两张照片适配现有展墙' } });
function actor(context: DecisionContext): DecisionResult {
  if (context.trigger.kind !== 'world') return silent();
  const observation = context.trigger.body.worldEvent as any;
  if (observation.kind === 'external') return { decision: { ...silent().decision, summary: '空间变化让我想重新尝试排布。', goalCreations: [newGoal(observation.id)],
    lifePlan: { mode: 'switch_now', reason: '先比较几种排列，看看真正卡在哪里', activities: [{ kind: 'creative_work', title: '比较三张照片的排布', detail: '使用世界中已知的墙面宽度比较三张照片', durationMinutes: 15, goalIds: ['gallery-layout'], successCriteria: '明确三张照片是否能够放下' }] } } };
  if (observation.outcome === 'setback') return { decision: { ...silent().decision, summary: '三张照片仍放不下，改为两张并研究取舍。',
    goalCreations: [{ id: 'selection-reason', title: '理解照片之间的取舍', reason: '排布受阻需要重新选择内容', successCriteria: '能解释留下两张的理由', sourceIds: [observation.id], completion: { kind: 'reflection' } }],
    lifePlan: { mode: 'switch_now', reason: '根据实际受阻结果调整方案', activities: [{ kind: 'creative_work', title: '比较两张照片的排布', detail: '根据三张放不下的结果，重新选择两张并排比较', durationMinutes: 15, goalIds: ['gallery-layout', 'selection-reason'], successCriteria: '两张能够放下并且有明确的选择理由' }] } } };
  if (observation.outcome === 'succeeded') return { decision: { ...silent().decision, summary: '世界结果证实两张照片能放下，也明确了取舍理由。', messages: ['试过了，两张放得下，这次的取舍也清楚了。'],
    goalUpdates: [{ id: 'gallery-layout', status: 'completed', note: '持久世界事实已经匹配目标' }, { id: 'selection-reason', status: 'completed', note: '关联的实际比较结果已经形成' }] } };
  return silent();
}
async function fixture(t: any, ids = ['alice']) {
  const root = await mkdtemp(join(tmpdir(), 'ssai-causal-runtime-'));
  let kernel = new Kernel(root);
  function attach() { for (const id of ids) { kernel.providers.set(id, { decide: async () => silent() }); kernel.worldProviders.set(id, { generateWorld: async () => noWorld() }); } }
  for (const id of ids) {
    await kernel.init({ id, personaPath, provider: 'demo', clock: 'test' });
    const store = kernel.store(id), state = store.state;
    store.set('config',{...store.config,lifeEngine:'causal'});
    state.goals.forEach(goal => { goal.status = 'completed'; }); store.set('state', state);
  }
  attach();
  t.after(async () => { if (!kernel.closed) kernel.close(); await rm(root, { recursive: true, force: true }); });
  return { root, get kernel() { return kernel; }, restart() { kernel.close(); kernel = new Kernel(root); attach(); } };
}
function current(kernel: Kernel, id = 'alice') { return kernel.store(id).get<LifeState>('life')!; }
function at(kernel: Kernel, now: number, id = 'alice') { const store = kernel.store(id); store.set('config', { ...store.config, testNow: now }); }
async function tick(kernel: Kernel, count = 1, id = 'alice') { for (let n = 0; n < count; n++) await kernel.tickInstance(id); }

test('external change -> self-created goal -> attempt -> setback -> revised plan -> evidenced completion survives restart', async t => {
  const f = await fixture(t, ['alice', 'bob']);
  let worldCalls = 0, outcomeCalls = 0;
  const provider = { generateWorld: async (context: WorldContext): Promise<WorldGenerationResult> => {
    worldCalls++;
    if (worldCalls === 1) return external();
    if (context.life.current.status === 'active') return noWorld();
    assert.equal(context.life.current.status, 'awaiting_outcome');
    const succeeded = ++outcomeCalls === 2;
    return { decision: { summary: succeeded ? '两张照片适配展墙，选择理由明确' : '第一次实际尝试受阻，需要缩减照片数量', nextEventMinutes: 720,
      event: { kind: 'activity_outcome', activityId: context.life.current.id, outcome: succeeded ? 'succeeded' : 'setback',
        title: succeeded ? '两张照片能够放下' : '三张照片仍然超出墙面', detail: succeeded ? '实际比较表明两张照片有合适的间距，主题也更集中。' : '三张照片的总宽度仍超出墙面，当前方案无法采用。',
        causes: [context.life.current.id, context.world.recentEvents[0].id], changes: [{ key: 'gallery.layout', before: context.world.facts.find(fact => fact.key === 'gallery.layout')!.value, after: succeeded ? '两张照片适配现有展墙' : '三张照片超出展墙' }] } } };
  } };
  f.kernel.providers.set('alice', { decide: async context => actor(context) }); f.kernel.worldProviders.set('alice', provider);
  await tick(f.kernel, 2); // Arrival, then an independent world turn.
  assert.equal(worldSnapshot(f.kernel.store('alice')).facts[0].value, '原方案放不下');
  assert.ok(f.kernel.store('alice').state.goals.every(goal => goal.status === 'completed'), 'world generation cannot edit the actor goals');
  assert.equal(current(f.kernel).current.status, 'idle');
  await tick(f.kernel); // Actor interprets the external change.
  let active = current(f.kernel);
  assert.equal(active.current.status, 'active');
  assert.deepEqual(active.current.goalIds, ['gallery-layout']);
  assert.equal(f.kernel.store('alice').state.goals.find(goal => goal.id === 'gallery-layout')?.origin, 'self_generated');
  at(f.kernel, active.current.endsAt - 1); await tick(f.kernel);
  assert.equal(current(f.kernel).current.status, 'active');
  assert.equal(worldCalls, 2, 'a newly started activity triggers a separate environmental review');
  at(f.kernel, active.current.endsAt); await tick(f.kernel);
  assert.equal(outcomeCalls, 1);
  assert.equal(f.kernel.store('alice').state.goals.find(goal => goal.id === 'gallery-layout')?.status, 'active');
  assert.equal(current(f.kernel).current.status, 'idle');
  const setback = worldSnapshot(f.kernel.store('alice')).recentEvents[0];
  assert.equal(setback.outcome, 'setback');
  assert.equal(f.kernel.store('alice').lifeExperiences(100).filter(item => item.id === setback.id).length, 1);
  await tick(f.kernel);
  active = current(f.kernel);
  assert.equal(active.current.title, '比较两张照片的排布');
  assert.deepEqual(active.current.goalIds, ['gallery-layout', 'selection-reason']);
  assert.equal(f.kernel.store('alice').state.goals.filter(goal => goal.status === 'active').length, 2);
  at(f.kernel, active.current.endsAt); await tick(f.kernel);
  assert.equal(outcomeCalls, 2);
  const beforeRestart = worldSnapshot(f.kernel.store('alice'));
  assert.equal(beforeRestart.facts[0].value, '两张照片适配现有展墙');
  assert.equal(f.kernel.store('alice').state.goals.filter(goal => goal.status === 'active').length, 2, 'even succeeded world events cannot complete goals without an actor decision');
  f.restart(); f.kernel.providers.set('alice', { decide: async context => actor(context) }); f.kernel.worldProviders.set('alice', provider);
  await tick(f.kernel);
  assert.equal(f.kernel.store('alice').state.goals.filter(goal => goal.status === 'active').length, 0);
  assert.equal(f.kernel.store('alice').messages().filter(message => message.direction === 'out').length, 1);
  assert.deepEqual(worldSnapshot(f.kernel.store('alice')), beforeRestart);
  await tick(f.kernel, 4);
  assert.equal(worldCalls, 4);
  assert.equal(f.kernel.store('alice').messages().filter(message => message.direction === 'out').length, 1);
  assert.equal(f.kernel.store('bob').state.goals.some(goal => goal.id === 'gallery-layout'), false);
  assert.deepEqual(worldSnapshot(f.kernel.store('bob')).facts, []);
  assert.ok(f.kernel.store('alice').lifeExperiences(100).every(event => !['activity_completed', 'dream'].includes(event.kind)));
});

test('starting a new activity requests a fresh world review without settling its outcome early', async t => {
  const f = await fixture(t);
  await tick(f.kernel, 2); // Arrival and a quiet initial world turn scheduled far into the future.
  const store = f.kernel.store('alice'), now = f.kernel.now(store);
  assert.equal(store.get<number>('next_world_at'), now + 720 * MINUTE);
  f.kernel.providers.set('alice', { decide: async context => ({ decision: {
    ...silent().decision, goalCreations: [newGoal(context.trigger.id)],
    lifePlan: { mode: 'switch_now', reason: '想尝试一个新方向', activities: [{ kind: 'creative_work', title: '检查新的排布条件', detail: '先查看可以用的空间，再决定如何安排', durationMinutes: 30, goalIds: ['gallery-layout'] }] },
  } }) });
  await f.kernel.dispatch('send', { id: 'alice', text: '可以试试新的方向。' });
  await tick(f.kernel);
  const activityId = current(f.kernel).current.id;
  assert.equal(store.get<number>('next_world_at'), now, 'a previous quiet-world timer must not hide the new attempt');
  let calls = 0;
  f.kernel.worldProviders.set('alice', { generateWorld: async context => {
    calls++;
    assert.equal(context.life.current.id, activityId);
    assert.equal(context.life.current.status, 'active');
    assert.ok(context.life.current.endsAt > context.now);
    return { decision: { summary: '新尝试先发现一个环境条件，还没有结果', nextEventMinutes: 60,
      event: { kind: 'activity_progress', activityId, title: '确认展墙的可用宽度', detail: '开始检查排布时，发现可用宽度还需要精确比较，活动仍在继续。',
        causes: [activityId], changes: [{ key: 'gallery.measurement', before: null, after: '已开始核对宽度' }] } } };
  } });
  await tick(f.kernel);
  assert.equal(calls, 1);
  assert.equal(current(f.kernel).current.id, activityId);
  assert.equal(current(f.kernel).current.status, 'active');
  assert.ok(worldSnapshot(store).recentEvents.every(event => event.kind !== 'activity_outcome'));
  assert.ok(store.lifeExperiences(100).every(event => !['activity_completed', 'activity_outcome'].includes(event.kind)));
  assert.equal(store.state.goals.find(goal => goal.id === 'gallery-layout')?.status, 'active');
});

test('invalid world output records failure and retry without falling back to template experiences or facts', async t => {
  const f = await fixture(t);
  await tick(f.kernel); // Arrival.
  f.kernel.worldProviders.set('alice', { generateWorld: async () => ({ decision: { ...external().decision, messages: ['世界不能替角色发消息'] } } as any) });
  await tick(f.kernel);
  const store = f.kernel.store('alice');
  assert.deepEqual(worldSnapshot(store).facts, []);
  assert.deepEqual(worldSnapshot(store).recentEvents, []);
  assert.equal(current(f.kernel).current.status, 'idle');
  assert.deepEqual(store.lifeExperiences(100), []);
  assert.equal(store.messages().length, 0);
  const failure = (store.inspect('runs') as any[]).find(run => run.purpose === 'world');
  assert.equal(failure.status, 'failed');
  assert.match(failure.error, /unknown field/);
  const generation = (store.inspect('events') as any[]).find(event => event.kind === 'world_generation');
  assert.equal(generation.status, 'pending');
  assert.equal(generation.attempts, 1);
  assert.ok(generation.due_at > generation.created_at);
});

test('actor goals, plan, and reply remain in one transaction when paused during a model call', async t => {
  const f = await fixture(t);
  await tick(f.kernel);
  let enter!: () => void, release!: (value: DecisionResult) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  f.kernel.providers.set('alice', { decide: async context => {
    enter(); return new Promise(resolve => { release = value => resolve({ decision: { ...value.decision, goalCreations: [newGoal(context.trigger.id)] } }); });
  } });
  await f.kernel.dispatch('send', { id: 'alice', text: '我们想想新方向。' });
  const running = tick(f.kernel); await entered;
  await f.kernel.dispatch('pause', { id: 'alice' });
  release({ decision: { ...silent().decision, messages: ['不能提交的旧决定'], lifePlan: { mode: 'switch_now', reason: '旧决定', activities: [{ kind: 'creative_work', title: '旧活动', detail: '状态改变后不应启动', durationMinutes: 15, goalIds: ['gallery-layout'] }] } } });
  await running;
  const store = f.kernel.store('alice');
  assert.equal(store.state.goals.some(goal => goal.id === 'gallery-layout'), false);
  assert.equal(current(f.kernel).current.status, 'idle');
  assert.equal(store.messages().filter(message => message.direction === 'out').length, 0);
  assert.ok((store.inspect('runs') as any[]).some(run => run.status === 'stale'));
});

test('world and actor progress beyond retired caps with actual model decisions', async t => {
  const f = await fixture(t);
  const store = f.kernel.store('alice'); store.set('config', { ...store.config, maxDailyCalls: 2 });
  let actorCalls = 0, worldCalls = 0;
  f.kernel.providers.set('alice', { decide: async context => { actorCalls++; return actor(context); } });
  f.kernel.worldProviders.set('alice', { generateWorld: async () => { worldCalls++; return external(); } });
  await tick(f.kernel, 4);
  assert.equal(actorCalls, 2); assert.equal(worldCalls, 2);
  assert.equal((store.inspect('runs') as any[]).length, actorCalls+worldCalls);
  assert.equal(worldSnapshot(store).facts.length, 1);
  assert.equal(store.state.goals.some(goal => goal.id === 'gallery-layout'), true);
  assert.equal(current(f.kernel).current.status, 'active');
  assert.equal(f.kernel.status('alice').lastError, null);
  assert.ok(store.lifeExperiences(100).every(event => ['world_generation','runtime_recovery'].includes(event.source)));
});

test('a persisted reminder still delivers while an independent world call is pending', async t => {
  const f = await fixture(t);
  f.kernel.providers.set('alice', { decide: async context => context.trigger.kind === 'user_message'
    ? { decision: { ...silent().decision, messages: ['三分钟后提醒你。'], reminder: { action: 'schedule', reason: '明确的相对提醒', deliveryText: '提醒时间到了。' } } }
    : silent() });
  await f.kernel.dispatch('send', { id: 'alice', text: '三分钟后提醒我一下。' });
  await tick(f.kernel, 2); // Accept reminder and finish arrival.
  const store = f.kernel.store('alice'), reminder = (store.inspect('reminders') as any[])[0];
  assert.equal(reminder.status, 'pending');
  let enter!: () => void, release!: (value: WorldGenerationResult) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  f.kernel.worldProviders.set('alice', { generateWorld: async () => { enter(); return new Promise(resolve => { release = resolve; }); } });
  const running = tick(f.kernel); await entered;
  at(f.kernel, reminder.dueAt);
  await f.kernel.tickReminders();
  assert.equal((store.inspect('reminders') as any[])[0].status, 'delivered');
  assert.equal(store.messages().filter(message => message.text === '提醒时间到了。').length, 1);
  release(noWorld()); await running;
  f.restart(); await f.kernel.tickReminders();
  assert.equal(f.kernel.store('alice').messages().filter(message => message.text === '提醒时间到了。').length, 1);
});
