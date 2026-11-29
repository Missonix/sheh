import test from 'node:test';
import assert from 'node:assert/strict';
import { createCausalLifeState, advanceCausalLife, changeCausalLifePlan, resolveCausalActivity, migrateCausalLife } from '../src/causal-life.ts';
import { createInitialState, isSleeping } from '../src/domain.ts';
import type { Persona } from '../src/types.ts';
import type { LifeAdvanceContext, LifeActivityPlan, LifeState } from '../src/life-types.ts';
import type { WorldEvent } from '../src/world-types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const noon = Date.UTC(2026, 8, 10, 4);
const persona: Persona = {
  id: 'linche', version: 1, name: '林澈', identity: '虚构小城里的一位创作者', background: '喜欢留意生活细节。',
  personality: ['慢热而克制', '有好奇心'], values: ['诚实'], desires: ['探索不同的创作方向'],
  timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 8 },
  initialEmotion: { valence: 0.1, arousal: 0.3, energy: 0.8 },
  initialGoals: [{ id: 'portrait', title: '练习室内人像的构图' }],
};
const first: LifeActivityPlan = { kind: 'creative_work', title: '比较两种人像构图', detail: '把已有的室内人像草稿并排比较', durationMinutes: 30, goalIds: ['portrait'], successCriteria: '能指出两种构图各自的问题' };
const second: LifeActivityPlan = { kind: 'reading', title: '查阅构图笔记', detail: '核对刚刚发现的问题', durationMinutes: 20, goalIds: ['portrait'] };
function context(now = noon): LifeAdvanceContext {
  return { instanceId: 'private-one', persona, character: createInitialState(persona, noon), memories: [], now };
}
function planned(now = noon, queue = [first, second]): LifeState {
  return changeCausalLifePlan(createCausalLifeState('private-one', persona, now), {
    mode: 'after_current', reason: '继续当前目标中尚未解决的问题', activities: queue,
  }, context(now), 'decision-plan-1').life;
}
function outcome(life: LifeState, at: number, result: WorldEvent['outcome'] = 'partial'): WorldEvent {
  return { id: 'world-result-1', at, kind: 'activity_outcome', activityId: life.current.id, outcome: result,
    title: '发现视线方向仍然不清楚', detail: '两种构图已作比较，但其中一种仍需要重新安排主体的位置。',
    causes: ['world-external-1', 'decision-plan-1', 'world-result-1'], changes: [{ key: 'portrait.comparison', before: null, after: '已比较，仍有问题' }] };
}

test('causal clock stays idle without inventing a default life or per-tick experiences', () => {
  const initial = createCausalLifeState('private-one', persona, noon);
  assert.equal(initial.schemaVersion, 2);
  assert.equal(initial.current.status, 'idle');
  assert.equal(initial.current.title, '待安排');
  const before = structuredClone(initial);
  let life = initial;
  for (let minute = 0; minute <= 6 * 60; minute++) {
    const result = advanceCausalLife(life, context(noon + minute * MINUTE));
    assert.deepEqual(result.experiences, []);
    assert.equal(result.life.current.status, 'idle');
    assert.equal(result.life.current.id, initial.current.id);
    assert.equal(result.life.revision, 0, 'idle clock ticks must not invalidate in-flight world generation');
    life = result.life;
  }
  assert.deepEqual(initial, before);
});

test('explicit plans keep goal links and elapsed duration only awaits an actual outcome', () => {
  const active = planned();
  assert.equal(active.current.title, first.title);
  assert.deepEqual(active.current.goalIds, ['portrait']);
  assert.equal(active.current.successCriteria, first.successCriteria);
  assert.equal(active.current.causedByEventId, 'decision-plan-1');
  assert.equal(active.planned[0].title, second.title);
  const beforeDue = advanceCausalLife(active, context(noon + 30 * MINUTE - 1));
  assert.equal(beforeDue.life.current.status, 'active');
  assert.deepEqual(beforeDue.experiences, []);
  const due = advanceCausalLife(beforeDue.life, context(noon + 30 * MINUTE));
  assert.equal(due.life.current.status, 'awaiting_outcome');
  assert.equal(due.life.current.id, active.current.id);
  assert.equal(due.life.planned[0].title, second.title);
  assert.ok(due.experiences.every(event => event.source === 'runtime_recovery'));
  assert.ok(!due.experiences.some(event => event.kind === 'activity_completed' || event.kind === 'activity_outcome'));
  const later = advanceCausalLife(due.life, context(noon + 3 * HOUR));
  assert.equal(later.life.current.id, active.current.id);
  assert.equal(later.life.current.status, 'awaiting_outcome');
  assert.deepEqual(later.experiences, []);
});

for (const result of ['succeeded', 'partial', 'setback'] as const) test(`world ${result} resolves once with evidence and starts queued work only at commit time`, () => {
  const active = planned();
  const at = noon + 35 * MINUTE;
  const ctx = context(at + 2 * MINUTE);
  const originalGoals = structuredClone(ctx.character.goals);
  const world = outcome(active, at, result);
  const resolved = resolveCausalActivity(active, world, ctx);
  const fact = resolved.experiences.find(event => event.kind === 'activity_outcome')!;
  assert.equal(fact.id, world.id);
  assert.equal(fact.source, 'world_generation');
  assert.equal(fact.outcome, result);
  assert.deepEqual(fact.causes, ['world-external-1', 'decision-plan-1']);
  assert.deepEqual(fact.goalIds, ['portrait']);
  assert.equal(fact.detail, world.detail);
  assert.deepEqual(ctx.character.goals, originalGoals, 'a clock or outcome must never auto-complete a goal');
  assert.equal(resolved.life.current.title, second.title);
  assert.equal(resolved.life.current.startedAt, ctx.now);
  assert.equal(resolved.life.current.status, 'active');
  assert.deepEqual(resolveCausalActivity(resolved.life, world, ctx), { life: resolved.life, experiences: [] });
});

test('mismatched results cannot resolve another activity and future results cannot become facts', () => {
  const active = planned();
  const wrong = { ...outcome(active, noon + 31 * MINUTE), activityId: 'other-instance-activity' };
  assert.deepEqual(resolveCausalActivity(active, wrong, context(noon + HOUR)), { life: active, experiences: [] });
  assert.throws(() => resolveCausalActivity(active, outcome(active, noon + HOUR), context(noon + 30 * MINUTE)), /已发生/);
  assert.throws(() => resolveCausalActivity(active, outcome(active, noon - 1), context(noon + HOUR)), /开始后/);
});

test('switching an activity records interruption, preserves goal status, and replays idempotently', () => {
  const original = planned();
  const change = { mode: 'switch_now' as const, reason: '发现需要先核对基础知识', activities: [second] };
  const at = noon + 10 * MINUTE;
  const changed = changeCausalLifePlan(original, change, context(at), 'decision-switch');
  assert.deepEqual(changed.experiences.map(event => event.kind), ['activity_interrupted', 'activity_started']);
  assert.equal(changed.life.current.title, second.title);
  assert.equal(changed.life.current.startedAt, at);
  assert.ok(changed.experiences.every(event => event.causedByEventId === 'decision-switch'));
  assert.deepEqual(changeCausalLifePlan(changed.life, change, context(at), 'decision-switch'), { life: changed.life, experiences: [] });
});

test('sleep pauses remaining work and wakes at the real boundary without manufacturing a result or dream', () => {
  const start = Date.UTC(2026, 8, 10, 14, 50); // 22:50 local
  const active = planned(start);
  const sleepAt = start + 10 * MINUTE;
  const sleeping = advanceCausalLife(active, context(sleepAt));
  assert.equal(sleeping.life.current.status, 'sleeping');
  assert.equal(sleeping.life.planned[0].durationMinutes, 20);
  assert.deepEqual(sleeping.life.planned[0].goalIds, first.goalIds);
  assert.equal(sleeping.life.planned[0].successCriteria, first.successCriteria);
  assert.ok(sleeping.experiences.some(event => event.kind === 'activity_interrupted'));
  assert.ok(!sleeping.experiences.some(event => event.kind === 'activity_completed' || event.kind === 'dream'));
  const wakeAt = Date.UTC(2026, 8, 11, 0);
  assert.equal(sleeping.life.current.endsAt, wakeAt);
  const nearWake = advanceCausalLife(sleeping.life, context(wakeAt - MINUTE));
  const awake = advanceCausalLife(nearWake.life, context(wakeAt));
  assert.equal(awake.life.current.status, 'active');
  assert.equal(awake.life.current.title, first.title);
  assert.equal(awake.life.current.startedAt, wakeAt);
  assert.equal(awake.life.current.durationMinutes, 20);
  assert.ok(awake.experiences.every(event => event.source === 'runtime_recovery'));
});

test('pause/resume crossing either sleep boundary repairs at resume time only', () => {
  for (const [before, after] of [
    [Date.UTC(2026, 8, 10, 16), Date.UTC(2026, 8, 11, 2)], // midnight -> 10am
    [Date.UTC(2026, 8, 10, 14), Date.UTC(2026, 8, 10, 16)], // 10pm -> midnight
  ]) {
    const life = isSleeping(persona, before) ? createCausalLifeState('private-one', persona, before) : planned(before);
    const shift = after - before;
    life.updatedAt += shift;
    life.nextEventAt += shift;
    life.current.startedAt += shift;
    life.current.endsAt += shift;
    life.current.nextMomentAt += shift;
    const result = advanceCausalLife(life, context(after));
    assert.equal(result.life.current.status === 'sleeping', isSleeping(persona, after));
    assert.ok(result.experiences.length > 0);
    assert.ok(result.experiences.every(event => event.at === after && event.source === 'runtime_recovery'));
    assert.ok(!result.experiences.some(event => event.kind === 'dream' || event.kind === 'activity_completed'));
    if (isSleeping(persona, after)) assert.equal(result.life.current.endsAt, Date.UTC(2026, 8, 11, 0));
  }
});

test('long offline gaps do not author a backlog of fictional events', () => {
  const active = planned();
  const now = noon + 5 * 24 * HOUR;
  const result = advanceCausalLife(active, context(now));
  assert.equal(result.life.current.id, active.current.id);
  assert.equal(result.life.current.status, 'awaiting_outcome');
  assert.ok(result.experiences.length <= 3);
  assert.ok(result.experiences.every(event => event.at === now && event.source === 'runtime_recovery'));
  assert.ok(result.experiences.some(event => event.title === '恢复生活时钟'));
  assert.equal(result.life.planned[0].title, second.title);
});

test('social need recovers gradually and resting or merely planning social activity cannot satisfy it', () => {
  const idle = createCausalLifeState('private-one', persona, noon);
  idle.drives.socialNeed = 0.008;
  const hour = advanceCausalLife(idle, context(noon + HOUR));
  assert.ok(hour.life.drives.socialNeed > 0.008 && hour.life.drives.socialNeed < 0.1);
  idle.drives.socialNeed = 0.92;
  assert.equal(advanceCausalLife(idle, context(noon + HOUR)).life.drives.socialNeed, 0.92);
  const social = planned(noon, [{ kind: 'social', title: '考虑如何回复朋友', detail: '整理想表达的内容，尚未联系任何人', durationMinutes: 30 }]);
  social.drives.socialNeed = 0.7;
  const result = advanceCausalLife(social, context(noon + HOUR));
  assert.equal(result.life.drives.socialNeed, 0.7);
  assert.ok(Object.values(result.life.drives).every(value => value >= 0 && value <= 1));
});

test('legacy migration preserves model plans and drives but retires uncaused template activity', () => {
  const old = planned();
  old.schemaVersion = 1;
  delete old.current.status;
  old.drives.socialNeed = 0.008;
  const snapshot = structuredClone(old);
  const migrated = migrateCausalLife(old, context());
  assert.equal(migrated.current.status, 'active');
  assert.equal(migrated.current.id, old.current.id);
  assert.deepEqual(migrated.planned, old.planned);
  assert.deepEqual(migrated.drives, old.drives);
  assert.deepEqual(old, snapshot);
  delete old.current.causedByEventId;
  const retired = migrateCausalLife(old, context());
  assert.equal(retired.current.status, 'idle');
  assert.equal(retired.current.title, '待安排');
  assert.equal(retired.drives.socialNeed, 0.008);
  assert.deepEqual(retired.planned, old.planned);
});

test('scheduler replay and serialization preserve deterministic events and state', () => {
  const active = planned();
  const now = noon + HOUR;
  const result = advanceCausalLife(active, context(now));
  assert.deepEqual(advanceCausalLife(active, context(now)), result);
  assert.deepEqual(advanceCausalLife(result.life, context(now)), { life: result.life, experiences: [] });
  const restored = JSON.parse(JSON.stringify(result.life));
  const later = noon + 2 * HOUR;
  assert.deepEqual(advanceCausalLife(restored, context(later)), advanceCausalLife(result.life, context(later)));
});
