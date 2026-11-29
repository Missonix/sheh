import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createInitialState, loadPersona, validateDecisionForContext } from '../src/domain.ts';
import { createCausalLifeState } from '../src/causal-life.ts';
import type { Decision, DecisionContext, GoalCreation } from '../src/types.ts';

const persona = await loadPersona(fileURLToPath(new URL('../characters/linche.json', import.meta.url)));
const now = Date.parse('2026-09-10T04:00:00Z');
function context(): DecisionContext {
  const life = createCausalLifeState('alice', persona, now), state = createInitialState(persona, now);
  state.goals.forEach(goal => { goal.status = 'completed'; });
  return { instanceId: 'alice', trigger: { id: 'external-input', kind: 'world', body: {}, createdAt: now },
    persona, state, memories: [], recentMessages: [], availableTools: ['read_note', 'write_note'], now,
    life: { current: life.current, planned: [], drives: life.drives, recentExperiences: [], unsharedExperiences: [], engine: 'causal' },
    world: { revision: 1, facts: [{ key: 'gallery.wall', value: '空间受限', sourceEventId: 'world-1', updatedAt: now }],
      recentEvents: [{ id: 'world-1', at: now, kind: 'external', title: '展墙尺寸有变化', detail: '虚构画廊的展墙比预计更窄。', causes: [], changes: [] }] } };
}
const valid = (): Decision => ({ messages: [], summary: '根据当前事实选择下一步。', nextWakeMinutes: 60 });
const goal = (): GoalCreation => ({ id: 'gallery-layout', title: '调整展示方案', reason: '展墙尺寸出现新变化', successCriteria: '方案适配现有展墙', sourceIds: ['world-1'], completion: { kind: 'world_fact', key: 'gallery.layout', value: '适配现有展墙' } });
const plan = (): NonNullable<Decision['lifePlan']> => ({ mode: 'switch_now', reason: '实际限制需要调整设计', activities: [{ kind: 'creative_work', title: '重新比较展墙排布', detail: '以已有尺寸为依据尝试两种排布', durationMinutes: 30, goalIds: ['gallery-layout'], successCriteria: '能够指出哪种排布更适配' }] });

test('new observed direction creates a goal and linked next activity after all initial goals finish', () => {
  const ctx = context();
  const decision = validateDecisionForContext({ ...valid(), goalCreations: [goal()], lifePlan: plan() }, ctx);
  assert.equal(decision.goalCreations?.[0].completion.kind, 'world_fact');
  assert.deepEqual(decision.lifePlan?.activities[0].goalIds, ['gallery-layout']);
  assert.ok(ctx.state.goals.every(item => item.status === 'completed'), 'validation must not mutate state');
});

test('new goals need observed sources and unique IDs; activities cannot target completed or invented goals', () => {
  const ctx = context();
  assert.throws(() => validateDecisionForContext({ ...valid(), goalCreations: [{ ...goal(), sourceIds: ['future-invented'] }] }, ctx), /observed/);
  assert.throws(() => validateDecisionForContext({ ...valid(), goalCreations: [{ ...goal(), id: ctx.state.goals[0].id }] }, ctx), /already exists/);
  assert.throws(() => validateDecisionForContext({ ...valid(), lifePlan: plan() }, ctx), /active existing/);
  const completedPlan = plan(); completedPlan.activities[0].goalIds = [ctx.state.goals[0].id];
  assert.throws(() => validateDecisionForContext({ ...valid(), lifePlan: completedPlan }, ctx), /active existing/);
  assert.throws(() => validateDecisionForContext({ ...valid(), goalCreations: [goal()], goalUpdates: [{ id: goal().id, status: 'completed', note: '仅提出计划' }] }, ctx), /Unknown goal/);
});

test('world-fact goal completion requires its exact persisted outcome, not plan text or unrelated facts', () => {
  const ctx = context(), created = goal();
  ctx.state.goals.push({ ...created, status: 'active', completionRule: created.completion });
  const completion = { ...valid(), goalUpdates: [{ id: created.id, status: 'completed', note: '依据实际世界结果' }] };
  assert.throws(() => validateDecisionForContext(completion, ctx), /matching persisted world fact/);
  ctx.world!.facts.push({ key: 'gallery.layout', value: '仍然放不下', sourceEventId: 'setback-1', updatedAt: now });
  assert.throws(() => validateDecisionForContext(completion, ctx), /matching persisted world fact/);
  ctx.world!.facts.at(-1)!.value = '适配现有展墙';
  assert.doesNotThrow(() => validateDecisionForContext(completion, ctx));
});

test('reflection completion needs a goal-linked world outcome, not elapsed scheduler time', () => {
  const ctx = context();
  ctx.state.goals.push({ id: 'personal', title: '想清楚构图方向', status: 'active', completionRule: { kind: 'reflection' } });
  const completion = { ...valid(), goalUpdates: [{ id: 'personal', status: 'completed', note: '已有观察让我形成判断' }] };
  assert.throws(() => validateDecisionForContext(completion, ctx), /observed activity outcome/);
  const event = { id: 'result-1', at: now, kind: 'activity_outcome' as const, title: '比较完成', detail: '已比较两种构图及其问题', causes: [], changes: [], outcome: 'partial' as const, activityId: 'actual-work' };
  ctx.world!.recentEvents.push(event);
  assert.throws(() => validateDecisionForContext(completion, ctx), /linked/);
  ctx.life!.recentExperiences.push({ ...event, source: 'world_generation', activityKind: 'creative_work', salience: 0.5, emotionDelta: { valence: 0, arousal: 0 }, goalIds: ['personal'] });
  assert.doesNotThrow(() => validateDecisionForContext(completion, ctx));
});

test('tool goals retain real tool evidence while paused or abandoned goals cannot receive new activity', () => {
  const ctx = context();
  const created = { ...goal(), completion: { kind: 'tool_result' as const, tool: 'write_note' as const, path: 'gallery/layout.md' } };
  ctx.state.goals.push({ ...created, status: 'active', completionRule: created.completion });
  const completion = { ...valid(), goalUpdates: [{ id: created.id, status: 'completed', note: '真实文件回执已确认' }] };
  assert.throws(() => validateDecisionForContext(completion, ctx), /successful observed tool result/);
  ctx.trigger.kind = 'tool_result'; ctx.trigger.body = { status: 'succeeded', tool: 'write_note', args: { path: 'gallery/wrong.md' }, output: { path: 'gallery/wrong.md' } };
  assert.throws(() => validateDecisionForContext(completion, ctx), /path does not match/);
  ctx.trigger.body.args = { path: 'gallery/layout.md' }; ctx.trigger.body.output = { path: 'gallery/layout.md' };
  assert.doesNotThrow(() => validateDecisionForContext(completion, ctx));
  for (const status of ['paused', 'abandoned'] as const) assert.throws(() => validateDecisionForContext({ ...valid(), goalUpdates: [{ id: created.id, status, note: '改变方向' }], lifePlan: plan() }, ctx), /active existing/);
});
