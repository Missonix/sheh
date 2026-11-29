import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPrompt, createInitialState, evolveState, generateWorldObservation, isSleeping,
  loadPersona, nextAwakeAt, normalizeModelDecision, validateDecision, validateDecisionForContext,
} from '../src/domain.ts';
import { DemoProvider } from '../src/providers/demo.ts';
import type { DecisionContext, Persona } from '../src/types.ts';
import type { LifeExperience } from '../src/life-types.ts';

const persona = await loadPersona(fileURLToPath(new URL('../characters/linche.json', import.meta.url)));
const now = Date.parse('2026-09-10T02:00:00Z'); // 10:00 in character timezone.
const valid = () => ({ messages: [], summary: '观察后暂不行动。', nextWakeMinutes: 60 });
const context = (kind: DecisionContext['trigger']['kind'] = 'wake', body: Record<string, unknown> = {}): DecisionContext => ({
  instanceId: 'member-a', trigger: { id: 'event-a', kind, body, createdAt: now },
  persona, state: createInitialState(persona, now), memories: [], recentMessages: [],
  availableTools: ['write_note', 'read_note'], now,
});
const seaExperience = (): LifeExperience => ({
  id: 'life-sea-moment', activityId: 'walk-1', activityKind: 'walk', kind: 'small_event', at: now - 1000,
  title: '海边的一束光', detail: '海岸上的云散开了一点，水面多了一条明亮的光带。',
  source: 'simulated_life', salience: 0.7, emotionDelta: { valence: 0.02, arousal: 0.01 },
});
const withLife = (kind: DecisionContext['trigger']['kind'] = 'life', body: Record<string, unknown> = {}): DecisionContext => ({
  ...context(kind, body),
  life: {
    current: { id: 'work-1', kind: 'creative_work', title: '整理照片', detail: '挑选摄影小册子的候选照片。', durationMinutes: 60, startedAt: now - 10 * 60_000, endsAt: now + 50 * 60_000, nextMomentAt: now + 5 * 60_000, moment: 0 },
    planned: [], drives: { curiosity: 0.3, shareDesire: 0.3, socialNeed: 0.3 },
    recentExperiences: [seaExperience()], unsharedExperiences: [seaExperience()],
  },
});
const walkPlan = () => ({ mode: 'after_current', activities: [{ kind: 'walk', title: '沿海岸散步', detail: '看看海岸上的光线。', durationMinutes: 45 }], reason: '工作后给自己留一段散步时间。' });

test('life decisions validate bounded future activities and reject direct edits to living facts', () => {
  const input = { ...valid(), lifePlan: walkPlan(), driveDelta: { curiosity: 0.1 }, socialIntent: { kind: 'share', reason: '已经发生的片段与用户兴趣有关。', experienceIds: ['life-sea-moment'] } };
  assert.doesNotThrow(() => validateDecisionForContext(input, withLife()));
  assert.throws(() => validateDecisionForContext(input, context()), /life context/);
  assert.throws(() => validateDecision({ ...valid(), life: { current: 'pretend past activity' } }), /unknown field/);
  for (const plan of [
    { ...walkPlan(), activities: [] },
    { ...walkPlan(), activities: Array.from({ length: 5 }, () => walkPlan().activities[0]) },
    { ...walkPlan(), mode: 'rewrite_past' },
    { ...walkPlan(), reason: 'x'.repeat(501) },
    ...[
      { kind: 'sleep' }, { kind: 'register_account' }, { durationMinutes: 14 }, { durationMinutes: 181 }, { durationMinutes: 15.5 },
      { title: 'x'.repeat(101) }, { detail: 'x'.repeat(501) }, { completed: true },
    ].map(change => ({ ...walkPlan(), activities: [{ ...walkPlan().activities[0], ...change }] })),
  ]) assert.throws(() => validateDecision({ ...valid(), lifePlan: plan }));
});

test('drive normalization bounds finite supplied fields without inventing changes in omitted needs', () => {
  const input = { ...valid(), driveDelta: { curiosity: 0.8, socialNeed: -0.1 } };
  assert.throws(() => validateDecision(input), /driveDelta.curiosity/);
  const normalized = normalizeModelDecision(input);
  assert.deepEqual(normalized.decision.driveDelta, { curiosity: 0.15, socialNeed: -0.1 });
  assert.deepEqual(normalized.adjustments, [{ code: 'DELTA_CLAMPED', path: 'driveDelta.curiosity', original: 0.8, applied: 0.15, min: -0.15, max: 0.15 }]);
  assert.deepEqual(normalizeModelDecision({ ...valid(), driveDelta: {} }).adjustments, []);
  for (const driveDelta of [{ curiosity: '0.1' }, { curiosity: Infinity }, { curiosity: undefined }, { hunger: 0.1 }, []]) {
    assert.throws(() => normalizeModelDecision({ ...valid(), driveDelta }));
  }
});

test('social intentions can only reference observed life experiences, including explicitly identified dreams', () => {
  const decision = { ...valid(), socialIntent: { kind: 'share', reason: '有依据的分享。', experienceIds: ['life-sea-moment'] } };
  assert.doesNotThrow(() => validateDecisionForContext(decision, withLife()));
  const future = withLife();
  future.life!.recentExperiences[0]!.at = now + 1000;
  future.life!.unsharedExperiences[0]!.at = now + 1000;
  assert.throws(() => validateDecisionForContext(decision, future), /observed past or current/);
  assert.throws(() => validateDecisionForContext({ ...decision, socialIntent: { ...decision.socialIntent, experienceIds: ['invented'] } }, withLife()), /observed past or current/);
  assert.throws(() => validateDecision({ ...decision, socialIntent: { ...decision.socialIntent, experienceIds: ['life-sea-moment', 'life-sea-moment'] } }), /unique/);
  assert.throws(() => validateDecision({ ...decision, socialIntent: { ...decision.socialIntent, kind: 'none' } }), /must not mark/);
  const dream = withLife();
  const dreamExperience: LifeExperience = { ...seaExperience(), id: 'dream-last-night', kind: 'dream', source: 'dream', title: '昨晚的梦', detail: '梦见照片变成了一片海。' };
  dream.life!.recentExperiences = [dreamExperience]; dream.life!.unsharedExperiences = [dreamExperience];
  assert.doesNotThrow(() => validateDecisionForContext({ ...decision, socialIntent: { ...decision.socialIntent, experienceIds: [dreamExperience.id] } }, dream));
  const prompt = buildPrompt(dream);
  assert.match(prompt, /只能说“我梦到/);
  assert.match(prompt, /不证明现实发生过/);
  assert.match(prompt, /current 表示正在进行的活动/);
  assert.match(prompt, /不要每次思考或聊天都重写计划/);
  assert.match(prompt, /普通消息不会因固定联系间隔或未回复数量被运行端拦截/);
  assert.match(prompt, /供你结合用户边界、印象、关系与当前经历自主决定是否联系/);
});

test('sleep prevents immediate activity switching but allows a plan after the current activity', () => {
  const sleeping = withLife();
  sleeping.now = Date.parse('2026-09-10T15:00:00Z');
  sleeping.life!.current.kind = 'sleep';
  assert.throws(() => validateDecisionForContext({ ...valid(), lifePlan: { ...walkPlan(), mode: 'switch_now' } }, sleeping), /during sleep/);
  assert.doesNotThrow(() => validateDecisionForContext({ ...valid(), lifePlan: walkPlan() }, sleeping));
  assert.doesNotThrow(() => validateDecisionForContext({ ...valid(), lifePlan: { ...walkPlan(), mode: 'switch_now' } }, withLife()));
});

test('demo lets a user influence future life and later shares an actual related experience', async () => {
  const provider = new DemoProvider();
  const request = withLife('user_message', { text: '我喜欢看海，你有空去海边走走。' });
  const plan = (await provider.decide(request)).decision;
  assert.equal(plan.lifePlan?.mode, 'after_current');
  assert.equal(plan.lifePlan?.activities[0]?.kind, 'walk');
  assert.match(plan.lifePlan!.reason, /用户/);
  assert.match(plan.messages.join(''), /准备去海边/);
  assert.equal(plan.memories?.[0]?.key, 'user.interest.sea');
  const lived = withLife();
  lived.life!.planned = plan.lifePlan!.activities;
  lived.memories = plan.memories!.map(memory => ({ ...memory, id: 'sea-interest', sourceEventId: request.trigger.id, createdAt: now - 1000 }));
  const shared = (await provider.decide(lived)).decision;
  assert.equal(shared.socialIntent?.kind, 'share');
  assert.deepEqual(shared.socialIntent?.experienceIds, ['life-sea-moment']);
  assert.equal(shared.lifePlan, undefined); // An existing finite plan is not rewritten each turn.
  assert.match(shared.messages.join(''), /你说过喜欢看海/);
  assert.match(shared.messages.join(''), /水面多了一条明亮的光带/);
});

test('demo respects cancelled plans and contact boundaries while continuing its own life', async () => {
  const provider = new DemoProvider();
  const cancel = withLife('user_message', { text: '取消去海边吧。' });
  cancel.life!.current = { ...cancel.life!.current, kind: 'walk', title: '海边散步' };
  const cancelled = (await provider.decide(cancel)).decision;
  assert.equal(cancelled.lifePlan?.mode, 'switch_now');
  assert.equal(cancelled.lifePlan?.activities[0]?.kind, 'creative_work');
  const boundary = (await provider.decide(withLife('user_message', { text: '今天不想聊，先别联系我。' }))).decision;
  assert.equal(boundary.socialIntent?.kind, 'none');
  assert.equal(boundary.relationshipDelta, undefined);
  const later = withLife();
  later.memories = boundary.memories!.map(memory => ({ ...memory, id: 'boundary', sourceEventId: 'boundary-event', createdAt: now - 1000 }));
  later.state.relationship = { trust: 0.9, familiarity: 0.9, affinity: 0.9 };
  later.life!.drives.shareDesire = 1;
  const quiet = (await provider.decide(later)).decision;
  assert.deepEqual(quiet.messages, []);
  assert.equal(quiet.socialIntent?.kind, 'none');
  assert.ok(quiet.lifePlan?.activities.length); // No contact does not stop living.
  const cooled = withLife('user_message', { text: '你现在在做什么？' });
  cooled.life!.contact = { canSend: false, reason: '主动联系冷却', unansweredBatches: 0, maxUnansweredBatches: 2 };
  assert.match((await provider.decide(cooled)).decision.messages.join(''), /正在整理照片/);
  cooled.trigger.kind = 'life';
  assert.deepEqual((await provider.decide(cooled)).decision.messages, []);
});

test('demo shares dreams as dreams and relates curiosity to known user interests', async () => {
  const provider = new DemoProvider();
  const dreaming = withLife();
  dreaming.state.relationship = { trust: 0.8, familiarity: 0.8, affinity: 0.8 };
  const dream: LifeExperience = { ...seaExperience(), id: 'night-dream', kind: 'dream', source: 'dream', detail: '梦见照片变成了一片海。' };
  dreaming.life!.recentExperiences = [dream]; dreaming.life!.unsharedExperiences = [dream];
  const reflection = (await provider.decide(dreaming)).decision;
  assert.equal(reflection.socialIntent?.kind, 'share');
  assert.match(reflection.messages.join(''), /一个梦/);
  assert.match(reflection.messages.join(''), /只是梦里的片段/);
  assert.equal(reflection.memories, undefined);
  const curious = withLife();
  curious.life!.unsharedExperiences = [];
  curious.life!.drives.curiosity = 0.8;
  curious.state.relationship.familiarity = 0.3;
  curious.memories = [{ id: 'interest', kind: 'user_fact', key: 'user.interest.sea', content: '用户明确说喜欢看海。', confidence: 1, sourceEventId: 'prior-user-message', createdAt: now - 1000 }];
  assert.equal((await provider.decide(curious)).decision.socialIntent?.kind, 'ask');
  curious.memories = [];
  assert.equal((await provider.decide(curious)).decision.socialIntent?.kind, 'none');
});

test('decision validation rejects unbounded deltas, unknown fields, unsupported tools and prototype data', () => {
  assert.deepEqual(validateDecision(valid()), valid());
  for (const value of [
    { ...valid(), relationshipDelta: { trust: 1, familiarity: 0, affinity: 0 } },
    { ...valid(), emotionDelta: { valence: NaN, arousal: 0 } },
    { ...valid(), nextWakeMinutes: Infinity },
    { ...valid(), nextWakeMinutes: 0 },
    { ...valid(), newIdentity: '覆盖人物身份' },
    { ...valid(), messages: ['a', 'b', 'c', 'd'] },
    { ...valid(), action: { tool: 'shell', args: { command: 'echo hi' } } },
    { ...valid(), action: { tool: 'write_note', args: { path: 'a.md' } } },
    { ...valid(), action: { tool: 'read_note', args: { path: 'a.md', content: 'unexpected' } } },
    Object.assign(Object.create({ unexpected: true }), valid()),
  ]) assert.throws(() => validateDecision(value));
  assert.throws(() => validateDecision(JSON.parse('{"messages":[],"summary":"ok","nextWakeMinutes":60,"__proto__":{}}')));
});

test('model boundary clamps only finite deltas, preserves messages and records every adjustment without mutation', () => {
  const input = {
    ...valid(), messages: ['澄湾是我生活的那座虚构海边小城。', '你更好奇它的哪一面？'],
    emotionDelta: { valence: 1.5, arousal: -0.8 },
    relationshipDelta: { trust: 0.15, familiarity: 0.05, affinity: -0.4 },
  };
  const snapshot = structuredClone(input);
  assert.throws(() => validateDecision(input), /emotionDelta.valence/);
  const normalized = normalizeModelDecision(input);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(normalized.decision.messages, input.messages);
  assert.deepEqual(normalized.decision.emotionDelta, { valence: 0.2, arousal: -0.2 });
  assert.deepEqual(normalized.decision.relationshipDelta, { trust: 0.05, familiarity: 0.05, affinity: -0.05 });
  assert.deepEqual(normalized.adjustments, [
    { code: 'DELTA_CLAMPED', path: 'emotionDelta.valence', original: 1.5, applied: 0.2, min: -0.2, max: 0.2 },
    { code: 'DELTA_CLAMPED', path: 'emotionDelta.arousal', original: -0.8, applied: -0.2, min: -0.2, max: 0.2 },
    { code: 'DELTA_CLAMPED', path: 'relationshipDelta.trust', original: 0.15, applied: 0.05, min: -0.05, max: 0.05 },
    { code: 'DELTA_CLAMPED', path: 'relationshipDelta.affinity', original: -0.4, applied: -0.05, min: -0.05, max: 0.05 },
  ]);
  assert.deepEqual(normalizeModelDecision(normalized.decision).adjustments, []);
  assert.doesNotThrow(() => validateDecisionForContext(normalized.decision, context('user_message')));
});

test('model boundary does not coerce malformed deltas, unsafe actions, messages or other numeric fields', () => {
  for (const trust of [NaN, Infinity, -Infinity, '0.1', null, undefined, true, {}]) {
    assert.throws(() => normalizeModelDecision({ ...valid(), relationshipDelta: { trust, familiarity: 0, affinity: 0 } }));
  }
  for (const changes of [
    { emotionDelta: { valence: 0.8, arousal: null } },
    { relationshipDelta: { trust: 0.5, familiarity: 0, affinity: 0, permission: 'all' } },
    { nextWakeMinutes: 1000 },
    { messages: [''] },
    { messages: [{ text: '不要自动转换对象' }] },
    { messages: ['x'.repeat(1201)] },
    { action: { tool: 'shell', args: { command: 'should fail' } } },
  ]) assert.throws(() => normalizeModelDecision({ ...valid(), ...changes }));
});

test('model boundary defaults only omitted delta fields to zero and preserves strict domain validation', () => {
  const input = { ...valid(), messages: ['澄湾在我生活的虚构世界里。'], emotionDelta: { valence: 0.4 }, relationshipDelta: { familiarity: 0.02 } };
  const snapshot = structuredClone(input);
  assert.throws(() => validateDecision({ ...valid(), relationshipDelta: { familiarity: 0.02 } }), /relationshipDelta.trust.*received undefined/);
  const normalized = normalizeModelDecision(input);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(normalized.decision.messages, input.messages);
  assert.deepEqual(normalized.decision.emotionDelta, { valence: 0.2, arousal: 0 });
  assert.deepEqual(normalized.decision.relationshipDelta, { trust: 0, familiarity: 0.02, affinity: 0 });
  assert.deepEqual(normalized.adjustments, [
    { code: 'DELTA_CLAMPED', path: 'emotionDelta.valence', original: 0.4, applied: 0.2, min: -0.2, max: 0.2 },
    { code: 'DELTA_DEFAULTED', path: 'emotionDelta.arousal', applied: 0 },
    { code: 'DELTA_DEFAULTED', path: 'relationshipDelta.trust', applied: 0 },
    { code: 'DELTA_DEFAULTED', path: 'relationshipDelta.affinity', applied: 0 },
  ]);
  assert.doesNotThrow(() => validateDecisionForContext(normalized.decision, context('user_message')));
  assert.deepEqual(normalizeModelDecision(valid()).adjustments, []);
  const empty = normalizeModelDecision({ ...valid(), relationshipDelta: {} });
  assert.deepEqual(empty.decision.relationshipDelta, { trust: 0, familiarity: 0, affinity: 0 });
  assert.equal(empty.adjustments.length, 3);
  for (const invalid of [
    { emotionDelta: [] }, { emotionDelta: null },
    { relationshipDelta: { trust: undefined } },
    { relationshipDelta: { trust: '0.02' } },
    { relationshipDelta: { familiarity: 0.02, surprise: 0 } },
  ]) assert.throws(() => normalizeModelDecision({ ...valid(), ...invalid }));
});

test('validation errors describe received types and lengths without exposing message or secret contents', () => {
  const privateText = 'fixture-private-value';
  const cases: [unknown, RegExp][] = [
    [{ ...valid(), messages: [{ text: privateText }] }, /messages\[0\].*received object/],
    [{ ...valid(), messages: [privateText.repeat(100)] }, /received string \(length=2100\)/],
    [{ ...valid(), messages: [''] }, /received string \(length=0\)/],
    [{ ...valid(), relationshipDelta: { trust: privateText, affinity: 0, familiarity: 0 } }, /received string \(length=21\)/],
    [{ ...valid(), relationshipDelta: { trust: undefined, affinity: 0, familiarity: 0 } }, /received undefined/],
    [{ ...valid(), relationshipDelta: { trust: null, affinity: 0, familiarity: 0 } }, /received null/],
    [{ ...valid(), relationshipDelta: { trust: NaN, affinity: 0, familiarity: 0 } }, /received number \(NaN\)/],
    [{ ...valid(), relationshipDelta: { trust: Infinity, affinity: 0, familiarity: 0 } }, /received number \(non-finite\)/],
    [{ ...valid(), relationshipDelta: { trust: 0.1, affinity: 0, familiarity: 0 } }, /received number \(finite\)/],
    [{ ...valid(), [privateText]: 1 }, /unknown field; allowed fields:/],
  ];
  for (const [input, expected] of cases) {
    assert.throws(() => validateDecision(input), (error: Error) => {
      assert.match(error.message, expected);
      assert.equal(error.message.includes(privateText), false);
      return true;
    });
  }
});

test('prompt separates previous validation feedback from observations and explains omitted deltas', () => {
  const base = context('user_message', { text: '澄湾在哪啊？' });
  const previousError = 'relationshipDelta.trust must be finite and between -0.05 and 0.05; received undefined';
  const prompt = buildPrompt({ ...base, previousError });
  assert.match(prompt, /上次输出校验失败，请修正格式后重新生成/);
  assert.match(prompt, /这不是世界观察，不应写入人物记忆/);
  assert.match(prompt, /组内省略的字段表示没有变化，按 0 处理/);
  assert.equal(prompt.split(previousError).length - 1, 1);
  assert.equal(prompt.includes('"previousError"'), false);
  assert.match(prompt, /"validationError"/);
  assert.equal(buildPrompt(base).includes('运行端格式反馈'), false);
  assert.deepEqual(base.trigger.body, { text: '澄湾在哪啊？' });
});

test('context validation separates goal intentions from observed tool results', () => {
  const completion = { ...valid(), goalUpdates: [{ id: 'market-notes', status: 'completed', note: '有结果支持。' }] };
  assert.throws(() => validateDecisionForContext(completion, context('wake')), /successful observed tool result/);
  assert.throws(() => validateDecisionForContext(completion, context('tool_result', { status: 'unknown', tool: 'write_note', output: {} })));
  assert.throws(() => validateDecisionForContext(completion, context('tool_result', { status: 'succeeded', tool: 'write_note' })));
  const matchingResult = context('tool_result', { status: 'succeeded', tool: 'write_note', args: { path: 'market/prepare.md' }, output: { path: 'market/prepare.md' } });
  assert.equal(validateDecisionForContext(completion, matchingResult).goalUpdates?.[0]?.status, 'completed');
  assert.throws(() => validateDecisionForContext(completion, context('tool_result', { status: 'succeeded', tool: 'read_note', args: { path: 'market/prepare.md' }, output: { path: 'market/prepare.md' } })), /completion condition/);
  assert.throws(() => validateDecisionForContext(completion, context('tool_result', { status: 'succeeded', tool: 'write_note', args: { path: 'other.md' }, output: { path: 'other.md' } })), /path does not match/);
  delete matchingResult.state.goals[0]!.completionEvidence;
  assert.throws(() => validateDecisionForContext(completion, matchingResult), /completion condition/);
  assert.throws(() => validateDecisionForContext({ ...valid(), goalUpdates: [{ id: 'invented', status: 'active', note: 'fake' }] }, context()), /Unknown goal/);
  assert.throws(() => validateDecisionForContext({ ...valid(), action: { tool: 'fetch_page', args: { url: 'https://example.com' } } }, context()), /not available/);
});

test('user facts require a direct user observation and memory keys are unique within a decision', () => {
  const memory = { kind: 'user_fact', key: 'user.name', content: '小雨', confidence: 1 };
  assert.throws(() => validateDecisionForContext({ ...valid(), memories: [memory] }, context('world')), /user_message/);
  assert.doesNotThrow(() => validateDecisionForContext({ ...valid(), memories: [memory] }, context('user_message', { text: '我叫小雨' })));
  assert.throws(() => validateDecision({ ...valid(), memories: [memory, memory] }), /Duplicate memory key/);
  assert.throws(() => validateDecision({ ...valid(), memories: [memory, { ...memory, kind: 'impression' }] }), /Duplicate memory key/);
  const knownFactContext = context('user_message', { text: '你好' });
  knownFactContext.memories = [{ ...memory, kind: 'user_fact', id: 'fact', sourceEventId: 'earlier', createdAt: now - 1 }];
  assert.throws(() => validateDecisionForContext({ ...valid(), memories: [{ ...memory, kind: 'impression' }] }, knownFactContext), /cannot change/);
  assert.throws(() => validateDecision({ ...valid(), memories: [{ ...memory, confidence: 1.1 }] }));
});

test('sleep respects timezone, exact boundaries and wake time across midnight', () => {
  assert.equal(isSleeping(persona, Date.parse('2026-09-10T14:59:59Z')), false);
  assert.equal(isSleeping(persona, Date.parse('2026-09-10T15:00:00Z')), true);
  assert.equal(isSleeping(persona, Date.parse('2026-09-10T23:59:59Z')), true);
  assert.equal(isSleeping(persona, Date.parse('2026-09-11T00:00:00Z')), false);
  assert.equal(nextAwakeAt(persona, Date.parse('2026-09-10T15:30:22Z')), Date.parse('2026-09-11T00:00:00Z'));
  assert.equal(nextAwakeAt(persona, now), now);
  const daytime: Persona = { ...persona, sleep: { startHour: 12, endHour: 14 } };
  assert.equal(isSleeping(daytime, Date.parse('2026-09-10T05:00:00Z')), true);
  assert.equal(isSleeping(daytime, Date.parse('2026-09-10T15:00:00Z')), false);
});

test('wake search uses real instants across daylight saving changes', () => {
  const ny = { ...persona, timezone: 'America/New_York' };
  assert.equal(nextAwakeAt(ny, Date.parse('2026-03-08T04:30:00Z')), Date.parse('2026-03-08T12:00:00Z'));
});

test('time-based state evolution is bounded, immutable and does not invent relation changes', () => {
  const state = createInitialState(persona, now);
  state.emotion = { valence: 1, arousal: 1, energy: 0.8 };
  const snapshot = structuredClone(state);
  const later = evolveState(state, persona, now + 6 * 3600_000);
  assert.deepEqual(state, snapshot);
  assert.equal(later.emotion.valence, persona.initialEmotion.valence + (1 - persona.initialEmotion.valence) / 2);
  assert.deepEqual(later.relationship, state.relationship);
  assert.equal(later.version, state.version);
  assert.ok(later.emotion.energy < state.emotion.energy);
  assert.deepEqual(evolveState(state, persona, now - 3600_000), state);
  const longOutage = evolveState(state, persona, now + 365 * 24 * 3600_000);
  assert.ok(longOutage.emotion.energy >= 0 && longOutage.emotion.energy <= 1);
  const sleepingState = createInitialState(persona, Date.parse('2026-09-10T15:00:00Z'));
  sleepingState.emotion.energy = 0.2;
  assert.ok(evolveState(sleepingState, persona, Date.parse('2026-09-10T23:00:00Z')).emotion.energy > 0.8);
});

test('world observations are stable per instance/day and unavailable before they can occur', () => {
  assert.equal(generateWorldObservation(persona, 'member-a', Date.parse('2026-09-10T01:59:00Z')), null);
  const first = generateWorldObservation(persona, 'member-a', now)!;
  assert.deepEqual(generateWorldObservation(persona, 'member-a', now + 6 * 3600_000), first);
  assert.notEqual(generateWorldObservation(persona, 'member-b', now)!.key, first.key);
  assert.notEqual(generateWorldObservation(persona, 'member-a', now + 24 * 3600_000)!.key, first.key);
  assert.equal((first.body as Record<string, unknown>).source, 'simulated_world');
});

test('persona loader rejects invalid timezone, ambiguous sleep and protected extra fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ssai-persona-'));
  try {
    for (const invalid of [
      { ...persona, timezone: 'Mars/Here' },
      { ...persona, sleep: { startHour: 8, endHour: 8 } },
      { ...persona, initialGoals: [{ id: 'a', title: 'a' }, { id: 'a', title: 'b' }] },
      { ...persona, apiKey: 'not-a-real-key' },
    ]) {
      const path = join(dir, 'invalid.json');
      await writeFile(path, JSON.stringify(invalid));
      await assert.rejects(loadPersona(path));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('demo remembers explicit facts, corrects using same key, and does not manufacture stranger facts', async () => {
  const provider = new DemoProvider();
  const introduced = (await provider.decide(context('user_message', { text: '我叫小雨，我住在杭州。' }))).decision;
  assert.deepEqual(introduced.memories?.map(({ key, content }) => ({ key, content })), [
    { key: 'user.name', content: '小雨' }, { key: 'user.city', content: '杭州' },
  ]);
  const correctedContext = context('user_message', { text: '记错了，我叫小林。' });
  correctedContext.memories = introduced.memories!.map((memory, index) => ({ ...memory, id: `m${index}`, sourceEventId: 'prior', createdAt: now - 1 }));
  const corrected = (await provider.decide(correctedContext)).decision;
  assert.equal(corrected.memories?.[0]?.key, 'user.name');
  assert.equal(corrected.memories?.[0]?.content, '小林');
  assert.equal(corrected.relationshipDelta, undefined);
  const recalledContext = context('user_message', { text: '我叫什么名字？' });
  recalledContext.memories = [{ ...corrected.memories![0]!, id: 'new', sourceEventId: 'correction', createdAt: now }];
  assert.match((await provider.decide(recalledContext)).decision.messages[0]!, /小林/);
  assert.match((await provider.decide(context('user_message', { text: '我叫什么名字？' }))).decision.messages[0]!, /还没有/);
  const cityQuery = await provider.decide(context('user_message', { text: '我住在哪里？' }));
  assert.equal(cityQuery.decision.memories, undefined);
  assert.match(cityQuery.decision.messages[0]!, /还没告诉/);
});

test('demo own-goal action only completes after matching successful result and pauses uncertain effects', async () => {
  const provider = new DemoProvider();
  const action = (await provider.decide(context())).decision;
  assert.equal(action.action?.tool, 'write_note');
  assert.equal(action.goalUpdates?.[0]?.status, 'active');
  assert.deepEqual(action.messages, []);
  const observed = { tool: 'write_note', args: action.action!.args, status: 'succeeded', output: { path: action.action!.args.path } };
  const completed = (await provider.decide(context('tool_result', observed))).decision;
  assert.equal(completed.goalUpdates?.[0]?.status, 'completed');
  assert.equal(completed.messages.length, 2);
  assert.match(completed.messages.join(''), /小册子还没完成/);
  const unknown = (await provider.decide(context('tool_result', { ...observed, status: 'unknown' }))).decision;
  assert.equal(unknown.goalUpdates?.[0]?.status, 'paused');
  assert.equal(unknown.action, undefined);
  assert.equal((await provider.decide(context('tool_result', { ...observed, args: { path: 'other.md' } }))).decision.goalUpdates, undefined);
});

test('demo and model prompt state boundaries explicitly and preserve no hidden cross-instance context', async () => {
  const greeting = await new DemoProvider().decide(context('arrival'));
  assert.match(greeting.decision.messages[0]!, /规则演示/);
  assert.equal(greeting.usage?.model, 'deterministic-demo-not-an-ai-model');
  const prompt = buildPrompt(context());
  assert.match(prompt, /工具只提出意图/);
  assert.match(prompt, /AI 虚构角色/);
  assert.match(prompt, /member-a/);
  assert.doesNotMatch(prompt, /member-b/);
});
