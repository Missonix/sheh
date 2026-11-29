import test from 'node:test';
import assert from 'node:assert/strict';
import { createLifeState, advanceLife, changeLifePlan } from '../src/life.ts';
import { createInitialState, isSleeping } from '../src/domain.ts';
import type { Persona, Memory } from '../src/types.ts';
import type { LifeAdvanceContext, LifeExperience, LifeState } from '../src/life-types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const noon = Date.UTC(2026, 8, 10, 4);
const persona: Persona = {
  id: 'linche', version: 1, name: '林澈', identity: '虚构小城里的一位创作者', background: '喜欢留意生活细节。',
  personality: ['慢热而克制', '有好奇心，留意新的细节'], values: ['诚实', '尊重别人的生活'], desires: ['探索不同的创作方向'],
  timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 8 }, initialEmotion: { valence: 0.1, arousal: 0.3, energy: 0.8 },
  initialGoals: [{ id: 'indoor-portrait', title: '练习室内人像的构图' }],
};
const memories: Memory[] = [{ id: 'memory-1', kind: 'experience', key: 'lighthouse', content: '最近聊过蓝色灯塔和海上的光', confidence: 1, sourceEventId: 'chat-1', createdAt: 0 }];
function context(now: number, instanceId = 'private-one', selected = persona): LifeAdvanceContext {
  return { instanceId, persona: selected, character: createInitialState(selected, noon), memories, now };
}
function walk(original: LifeState, from: number, until: number, step: number, instance = 'private-one', selected = persona): { life: LifeState; experiences: LifeExperience[] } {
  let life = original;
  const experiences: LifeExperience[] = [];
  for (let now = from; now <= until; now += step) {
    const result = advanceLife(life, context(now, instance, selected));
    life = result.life;
    experiences.push(...result.experiences);
  }
  return { life, experiences };
}

test('awake life contains ongoing varied activities and durable 10–25 minute moments', () => {
  const initial = createLifeState('private-one', persona, noon);
  const original = structuredClone(initial);
  const result = walk(initial, noon, noon + 6 * HOUR, 15 * MINUTE);
  assert.deepEqual(initial, original, 'the engine must not mutate input state');
  assert.ok(result.experiences.filter(event => event.kind === 'small_event').length >= 10);
  assert.ok(new Set(result.experiences.map(event => event.activityKind)).size >= 3);
  assert.ok(result.experiences.some(event => event.kind === 'activity_completed'));
  assert.ok(result.experiences.some(event => event.kind === 'activity_started'));
  const activityStarts = new Map<string, number>();
  const previousMoment = new Map<string, number>();
  for (const event of result.experiences) {
    assert.equal(event.source, 'simulated_life');
    if (event.kind === 'activity_started') activityStarts.set(event.activityId, event.at);
    if (event.kind === 'small_event') {
      const previous = previousMoment.get(event.activityId) ?? activityStarts.get(event.activityId)!;
      assert.ok(event.at - previous >= 10 * MINUTE && event.at - previous <= 25 * MINUTE);
      previousMoment.set(event.activityId, event.at);
    }
  }
  assert.ok(result.life.current.durationMinutes >= 30 && result.life.current.durationMinutes <= 120);
  assert.ok(result.life.nextEventAt > result.life.updatedAt);
  for (const drive of Object.values(result.life.drives)) assert.ok(drive >= 0 && drive <= 1);
});

test('same state and time are deterministic and replaying a committed time emits nothing', () => {
  const initial = createLifeState('private-one', persona, noon);
  const first = advanceLife(initial, context(noon + HOUR));
  assert.deepEqual(first, advanceLife(initial, context(noon + HOUR)));
  const repeated = advanceLife(first.life, context(noon + HOUR));
  assert.deepEqual(repeated.life, first.life);
  assert.deepEqual(repeated.experiences, []);
  const frequent = walk(initial, noon, noon + HOUR, MINUTE);
  assert.deepEqual(frequent.experiences, first.experiences, 'poll frequency must not change event identity or text');
  assert.equal(frequent.life.current.id, first.life.current.id);
  const other = advanceLife(createLifeState('private-two', persona, noon), context(noon + HOUR, 'private-two'));
  assert.notEqual(other.life.current.id, first.life.current.id);
});

test('planned activities remain plans until their start and retain causal sources', () => {
  const initial = advanceLife(createLifeState('private-one', persona, noon), context(noon)).life;
  const changed = changeLifePlan(initial, {
    mode: 'after_current', reason: '用户提到蓝色灯塔，让我想到一个新构图', activities: [
      { kind: 'creative_work', title: '构思蓝色灯塔', detail: '围绕蓝色灯塔比较不同的构图', durationMinutes: 60 },
      { kind: 'reading', title: '读一点色彩随笔', detail: '留意关于蓝色的描述', durationMinutes: 40 },
    ],
  }, 'conversation-42', noon, persona);
  assert.deepEqual(changed.experiences, []);
  assert.equal(changed.life.current.id, initial.current.id);
  assert.equal(changed.life.planned.length, 2);
  const before = advanceLife(changed.life, context(initial.current.endsAt - 1));
  assert.ok(!before.experiences.some(event => event.title.includes('构思蓝色灯塔')));
  const started = advanceLife(before.life, context(initial.current.endsAt));
  assert.equal(started.life.current.title, '构思蓝色灯塔');
  assert.equal(started.life.current.causedByEventId, 'conversation-42');
  assert.equal(started.life.planned[0].title, '读一点色彩随笔');
  assert.ok(!started.experiences.some(event => event.title.includes('读一点色彩随笔')));
  const moment = advanceLife(started.life, context(started.life.nextEventAt));
  assert.match(moment.experiences[0].detail, /蓝色灯塔/);
  assert.equal(moment.experiences[0].causedByEventId, 'conversation-42');
});

test('switch_now records interruption and starting causes without repeating the source', () => {
  const initial = advanceLife(createLifeState('private-one', persona, noon), context(noon)).life;
  const change = { mode: 'switch_now' as const, reason: '想先让思路放松下来', activities: [{ kind: 'walk' as const, title: '走到安静的转角', detail: '留意路边的影子', durationMinutes: 45 }] };
  const result = changeLifePlan(initial, change, 'decision-2', noon + 5 * MINUTE, persona);
  assert.deepEqual(result.experiences.map(event => event.kind), ['activity_interrupted', 'activity_started']);
  assert.ok(result.experiences.every(event => event.causedByEventId === 'decision-2'));
  assert.equal(result.life.current.kind, 'walk');
  assert.equal(result.life.current.startedAt, noon + 5 * MINUTE);
  assert.deepEqual(changeLifePlan(result.life, change, 'decision-2', noon + 5 * MINUTE, persona).experiences, []);
});

test('sleep interrupts awake activities, does not run queued plans early and resumes after waking', () => {
  const late = Date.UTC(2026, 8, 10, 14, 50); // 22:50 locally.
  const result = walk(createLifeState('private-one', persona, late), late, late + 30 * MINUTE, 10 * MINUTE);
  assert.equal(result.life.current.kind, 'sleep');
  assert.ok(result.experiences.some(event => event.kind === 'activity_interrupted' && event.at === Date.UTC(2026, 8, 10, 15)));
  const planned = changeLifePlan(result.life, { mode: 'switch_now', reason: '醒来后再想想新的话题', activities: [{ kind: 'reading', title: '读新话题', detail: '留意一段与灯塔有关的文字', durationMinutes: 35 }] }, 'night-conversation', late + 30 * MINUTE, persona);
  assert.equal(planned.life.current.kind, 'sleep');
  assert.equal(planned.experiences.length, 0);
  const morning = Date.UTC(2026, 8, 11, 0);
  const overnight = walk(planned.life, late + 30 * MINUTE, morning - 40 * MINUTE, HOUR);
  const awake = advanceLife(overnight.life, context(morning));
  assert.equal(awake.life.current.title, '读新话题');
  assert.equal(awake.life.current.causedByEventId, 'night-conversation');
  assert.ok(awake.experiences.some(event => event.activityKind === 'sleep' && event.kind === 'activity_completed'));
  assert.ok(awake.experiences.some(event => event.kind === 'activity_started' && event.at === morning));
});

test('dreams are occasional, at most once per night, memory-linked and explicitly non-factual', () => {
  let nightsWithDreams = 0;
  let noDreamNights = 0;
  for (let day = 1; day <= 24; day++) {
    const bedtime = Date.UTC(2026, 8, day, 15);
    const overnight = walk(createLifeState('dream-person', persona, bedtime), bedtime, bedtime + 9 * HOUR, 3 * HOUR, 'dream-person');
    const dreams = overnight.experiences.filter(event => event.kind === 'dream');
    assert.ok(dreams.length <= 1);
    if (dreams.length) nightsWithDreams++; else noDreamNights++;
    for (const event of dreams) {
      assert.equal(event.source, 'dream');
      assert.equal(isSleeping(persona, event.at), true);
      assert.match(event.detail, /蓝色灯塔/);
      assert.match(event.detail, /练习室内人像/);
      assert.match(event.detail, /这是梦/);
      assert.ok(Math.abs(event.emotionDelta.valence) <= 0.025);
      assert.ok(Math.abs(event.emotionDelta.arousal) <= 0.025);
    }
    assert.notEqual(overnight.life.current.kind, 'sleep');
  }
  assert.ok(nightsWithDreams > 0 && noDreamNights > 0);
});

test('resuming across sleep boundaries restores the current time without inventing paused life', () => {
  for (const [pausedAt, resumedAt, sleeping] of [
    [Date.UTC(2026, 8, 10, 16), Date.UTC(2026, 8, 11, 2), false],
    [Date.UTC(2026, 8, 10, 14), Date.UTC(2026, 8, 10, 16), true],
  ] as const) {
    const initial = advanceLife(createLifeState('private-one', persona, pausedAt), context(pausedAt)).life;
    const shifted = structuredClone(initial);
    const duration = resumedAt - pausedAt;
    shifted.updatedAt += duration;
    shifted.nextEventAt += duration;
    shifted.current.startedAt += duration;
    shifted.current.endsAt += duration;
    shifted.current.nextMomentAt += duration;
    const result = advanceLife(shifted, context(resumedAt));
    assert.equal(result.life.current.kind === 'sleep', sleeping);
    assert.equal(result.experiences[0].source, 'runtime_recovery');
    assert.match(result.experiences[0].detail, /暂停期间不产生生活经历/);
    assert.ok(result.experiences.every(event => event.at === resumedAt));
    assert.ok(!result.experiences.some(event => event.kind === 'dream' || event.kind === 'small_event'));
    assert.ok(result.life.nextEventAt > resumedAt);
    assert.deepEqual(advanceLife(result.life, context(resumedAt)).experiences, []);
  }
});

test('a paused sleep still wakes at its real boundary when shifted timers end later', () => {
  const pausedAt = Date.UTC(2026, 8, 10, 16); // Midnight locally.
  const resumedAt = Date.UTC(2026, 8, 10, 18); // 02:00, still sleeping.
  const initial = advanceLife(createLifeState('private-one', persona, pausedAt), context(pausedAt)).life;
  const shifted = structuredClone(initial);
  shifted.updatedAt = resumedAt;
  shifted.current.startedAt += 2 * HOUR;
  shifted.current.endsAt += 2 * HOUR;
  // Even when no dream is due, the old shifted timers cannot defer waking to 10:00.
  shifted.current.nextMomentAt = shifted.current.endsAt;
  shifted.nextEventAt = shifted.current.endsAt;
  const morning = Date.UTC(2026, 8, 11, 0);
  const result = advanceLife(shifted, context(morning));
  assert.notEqual(result.life.current.kind, 'sleep');
  assert.ok(result.experiences.some(event => event.activityKind === 'sleep' && event.kind === 'activity_completed' && event.at === morning));
  assert.ok(result.experiences.every(event => event.at >= resumedAt));
});

test('long absence is bounded to six hours and 24 experiences with explicit skipped intervals', () => {
  const initial = createLifeState('private-one', persona, noon);
  const now = noon + 20 * 24 * HOUR;
  const result = advanceLife(initial, context(now));
  assert.ok(result.experiences.length <= 24);
  assert.ok(result.experiences.some(event => event.kind === 'recovery' && event.source === 'runtime_recovery'));
  assert.match(result.experiences[0].detail, /略过/);
  assert.ok(result.experiences.every(event => event.at >= now - 6 * HOUR && event.at <= now));
  assert.equal(result.life.updatedAt, now);
  assert.ok(result.life.nextEventAt > now);
  assert.deepEqual(advanceLife(result.life, context(now)).experiences, []);
  assert.ok(!result.experiences.some(event => /已发送|已付款|注册成功|已添加好友/.test(event.detail)));
});

test('drives react to novelty and relationship while remaining bounded', () => {
  const initial = advanceLife(createLifeState('private-one', persona, noon), context(noon)).life;
  const cold = context(noon + HOUR);
  cold.character.relationship = { familiarity: 0, trust: 0, affinity: 0 };
  const familiar = context(noon + HOUR);
  familiar.character.relationship = { familiarity: 1, trust: 1, affinity: 1 };
  const reservedResult = advanceLife(initial, cold);
  const familiarResult = advanceLife(initial, familiar);
  assert.ok(familiarResult.life.drives.shareDesire > reservedResult.life.drives.shareDesire);
  assert.ok(familiarResult.life.drives.curiosity > initial.drives.curiosity);
  const liked = context(noon + HOUR);
  liked.character.relationship = { familiarity: 0, trust: 0, affinity: 1 };
  assert.ok(advanceLife(initial, liked).life.drives.shareDesire > reservedResult.life.drives.shareDesire);
  const high = { ...initial, drives: { curiosity: 0.999, shareDesire: 0.999, socialNeed: 0.999 } };
  const result = advanceLife(high, familiar);
  assert.ok(Object.values(result.life.drives).every(value => value >= 0 && value <= 1));
});

test('simulation plans cannot claim real account, money or messaging actions', () => {
  const initial = createLifeState('private-one', persona, noon);
  for (const title of ['注册微博账号', '转账给用户', '发送消息给用户', '登录微信']) {
    assert.throws(() => changeLifePlan(initial, { mode: 'switch_now', reason: '计划测试', activities: [{ kind: 'social', title, detail: '尝试执行这个步骤', durationMinutes: 30 }] }, 'bad-plan', noon, persona), /真实工具结果/);
  }
  for (const durationMinutes of [5, 300, 30.5]) assert.throws(() => changeLifePlan(initial, { mode: 'after_current', reason: '留出时间', activities: [{ kind: 'rest', title: '休息', detail: '放松一下', durationMinutes }] }, 'duration-plan', noon, persona), /整数分钟/);
  const reflective = changeLifePlan(initial, { mode: 'after_current', reason: '先想清楚，不急着采取现实行动', activities: [{ kind: 'social', title: '想想怎样发消息', detail: '不发消息，先整理自己的感受', durationMinutes: 15 }, { kind: 'reading', title: '阅读', detail: '慢慢看一会儿', durationMinutes: 180 }] }, 'reflective-plan', noon, persona);
  assert.deepEqual(reflective.life.planned.map(plan => plan.durationMinutes), [15, 180]);
  assert.throws(() => changeLifePlan(initial, { mode: 'after_current', reason: '计划', activities: [{ kind: 'social', title: '想想怎样发消息，然后发送消息', detail: '准备下一步', durationMinutes: 30 }] }, 'actual-plan', noon, persona), /真实工具结果/);
  assert.throws(() => changeLifePlan(initial, { mode: 'after_current', reason: '清空', activities: [] }, 'empty-plan', noon, persona), /1–4/);
  const fullDetail = '内容'.repeat(250);
  const fullReason = '理由'.repeat(250);
  const preserved = changeLifePlan(initial, { mode: 'after_current', reason: fullReason, activities: [{ kind: 'reading', title: '读书', detail: fullDetail, durationMinutes: 45 }] }, 'full-plan', noon, persona);
  assert.equal(preserved.life.planned[0].detail, fullDetail);
  assert.equal(preserved.life.influence?.reason, fullReason);
});
