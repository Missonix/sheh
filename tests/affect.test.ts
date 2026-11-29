import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AFFECT_MAX_EPISODES, affectSummary, affectSurface, applyAffectUpdate,
  evolveAffect, seedAffect, validateAffectUpdate,
} from '../src/affect.ts';
import type { AffectEpisodeUpdate, AffectState, AffectUpdate } from '../src/affect.ts';

const now = Date.parse('2026-09-21T08:00:00Z');
const minute = 60_000;
const episode = (change: Partial<AffectEpisodeUpdate> = {}): AffectEpisodeUpdate => ({
  topic: '作品被评价', target: '朋友', label: '委屈', cause: '认真准备的作品被一句话否定。',
  feeling: '期待对方认真看作品，但暂时不确定是否误解了那句话。', intensity: 0.6,
  valence: -0.7, arousal: 0.4, halfLifeMinutes: 60,
  basis: 'new_event', reason: '刚刚看到朋友的评价，让我有些受伤。', ...change,
});
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

test('absolute emotion updates are idempotent and strong perceived events are not delta-clipped', () => {
  const update = { episodes: [episode({ intensity: 0.95 })] };
  const first = applyAffectUpdate(undefined, update, now);
  assert.equal(first.episodes[0].intensity, 0.95);
  assert.deepEqual(applyAffectUpdate(first, update, now), first);
  const later = applyAffectUpdate(first, { episodes: [episode({ intensity: 0.15, basis: 'reappraisal', reason: '了解对方其实没看见完整作品，误会减轻了。' })] }, now + minute);
  assert.equal(later.episodes[0].intensity, 0.15);
  assert.equal(first.episodes[0].intensity, 0.95);
});

test('first adoption preserves legacy mood when only pressure or expression changes', () => {
  const baseline = { valence: 0.15, arousal: 0.35, energy: 0.4 };
  const legacy = { valence: -0.65, arousal: 0.85 };
  const seed = seedAffect(legacy, baseline, now);
  assert.deepEqual(seed.episodes, [], 'migration must not invent a reason or emotional experience');
  const changes: AffectUpdate[] = [
    { condition: { stress: 0.6, reason: '截止时间临近。' } },
    { expression: { purpose: '说明情况', manner: '平静直接', disclosure: '愿意说出压力' } },
  ];
  for (const update of changes) {
    const adopted = applyAffectUpdate(seed, update, now);
    const summary = affectSummary(adopted, baseline);
    close(summary.valence, legacy.valence); close(summary.arousal, legacy.arousal);
    assert.equal(summary.energy, baseline.energy);
    assert.deepEqual(applyAffectUpdate(adopted, update, now), adopted);
    assert.deepEqual(affectSummary(adopted, baseline), summary, 'summary reads never add the carryover twice');
    assert.equal(JSON.stringify(affectSurface(adopted)).includes('carryover'), false);
    assert.equal(JSON.stringify(affectSurface(adopted)).includes('Offset'), false);
  }
});

test('legacy residual mood cools with separate continuous curves and composes across updates', () => {
  const baseline = { valence: 0.1, arousal: 0.3, energy: 0.8 };
  const seed = seedAffect({ valence: -0.7, arousal: 0.9 }, baseline, now);
  const direct = evolveAffect(seed, now + 6 * 60 * minute)!;
  const summary = affectSummary(direct, baseline);
  close(summary.valence, -0.3); close(summary.arousal, 0.45);
  let staged = seed;
  for (let i = 1; i <= 6; i++) staged = applyAffectUpdate(staged, { condition: { stress: 0.5, reason: '问题尚未解决。' } }, now + i * 60 * minute);
  close(staged.carryover!.valenceOffset, direct.carryover!.valenceOffset);
  close(staged.carryover!.arousalOffset, direct.carryover!.arousalOffset);
  assert.deepEqual(evolveAffect(direct, now), direct);
  const returned = affectSummary(evolveAffect(seed, now + 360 * 60 * minute), baseline);
  close(returned.valence, baseline.valence); close(returned.arousal, baseline.arousal);
  close(seed.carryover!.valenceOffset, -0.8); close(seed.carryover!.arousalOffset, 0.6);
});

test('new specific episodes mix with the decaying legacy mood without replaying it', () => {
  const baseline = { valence: 0, arousal: 0.4, energy: 0.7 };
  const seed = seedAffect({ valence: -0.6, arousal: 0.8 }, baseline, now);
  const update = { episodes: [episode({ intensity: 0.5, valence: 1, arousal: 0.6 })] };
  const adopted = applyAffectUpdate(seed, update, now);
  const summary = affectSummary(adopted, baseline);
  close(summary.valence, 0.2); close(summary.arousal, 0.7);
  assert.deepEqual(affectSummary(applyAffectUpdate(adopted, update, now), baseline), summary);
  assert.equal(adopted.episodes.length, 1);
  for (const invalid of [NaN, Infinity, -2, 2]) {
    assert.throws(() => seedAffect({ valence: invalid, arousal: 0.3 }, baseline, now));
    assert.throws(() => seedAffect({ valence: 0, arousal: invalid }, baseline, now));
  }
  assert.throws(() => validateAffectUpdate({ carryover: { valenceOffset: 0.5, arousalOffset: 0.5 } }), /unknown field/);
});

test('time evolution composes and reads cannot accelerate decay or erase the concern', () => {
  const initial = applyAffectUpdate(undefined, {
    episodes: [episode()], condition: { stress: 0.8, tension: 0.7, rumination: 0.6, attentionLoad: 0.5, focus: '想理解朋友的意思', reason: '仍在意这次评价。' },
  }, now);
  const direct = evolveAffect(initial, now + 60 * minute)!;
  let steps = initial;
  for (let i = 1; i <= 60; i++) steps = evolveAffect(steps, now + i * minute)!;
  close(direct.episodes[0].intensity, 0.3);
  close(steps.episodes[0].intensity, direct.episodes[0].intensity);
  for (const key of ['stress', 'tension', 'rumination', 'attentionLoad'] as const) close(steps.condition![key], direct.condition![key]);
  assert.equal(direct.episodes[0].updatedAt, now);
  assert.equal(direct.condition!.updatedAt, now);
  assert.deepEqual(evolveAffect(direct, direct.updatedAt), direct);
  assert.equal(initial.episodes[0].intensity, 0.6);
  const cooled = evolveAffect(initial, now + 100 * 60 * minute)!;
  assert.ok(cooled.episodes[0].intensity < 1e-20);
  assert.equal(cooled.episodes[0].cause, initial.episodes[0].cause);
  assert.equal(cooled.condition!.focus, initial.condition!.focus);
  for (const key of ['stress', 'rumination', 'attentionLoad'] as const) assert.equal(cooled.condition![key], initial.condition![key]);
  assert.ok(cooled.condition!.tension < 1e-20);
});

test('mixed emotions retain independent targets while compatibility overview preserves energy', () => {
  const state = applyAffectUpdate(undefined, { episodes: [
    episode({ label: '失落', intensity: 0.8, valence: -1 }),
    episode({ topic: '有人认真讨论作品', target: '同事', label: '感激', intensity: 0.8, valence: 1 }),
  ] }, now);
  const base = { valence: 0.1, arousal: 0.3, energy: 0.2 };
  const summary = affectSummary(state, base);
  close(summary.valence, 0); close(summary.arousal, 0.4);
  assert.equal(summary.energy, 0.2);
  assert.equal(state.episodes.length, 2);
  assert.equal(state.episodes[0].target, '朋友');
  assert.equal(state.episodes[1].target, '同事');
  assert.deepEqual(affectSummary(undefined, base), base);
  assert.equal('relationship' in state, false);
});

test('unmentioned feelings remain and partial conditions do not reset other concerns', () => {
  const first = applyAffectUpdate(undefined, {
    episodes: [episode(), episode({ target: '自己', label: '沮丧' })],
    condition: { stress: 0.7, tension: 0.6, focus: '作品的事', reason: '同时担心交稿。' },
  }, now);
  const update = applyAffectUpdate(first, {
    episodes: [episode({ intensity: 0.2, basis: 'reappraisal', reason: '看到了更完整的解释。' })],
    condition: { attentionLoad: 0.4, reason: '现在还在整理照片。' },
  }, now);
  assert.equal(update.episodes.length, 2);
  assert.deepEqual(update.episodes[1], first.episodes[1]);
  assert.equal(update.condition!.stress, 0.7);
  assert.equal(update.condition!.tension, 0.6);
  assert.equal(update.condition!.focus, '作品的事');
  assert.equal(update.condition!.attentionLoad, 0.4);
  const cleared = applyAffectUpdate(update, { condition: { stress: 0, focus: '', reason: '这件事处理完了。' } }, now);
  assert.equal(cleared.condition!.stress, 0);
  assert.equal(cleared.condition!.tension, 0.6);
  assert.equal(cleared.condition!.focus, undefined);
});

test('clock reversal and stale results neither resurrect emotion nor rewrite the newer meaning', () => {
  const initial = applyAffectUpdate(undefined, { episodes: [episode()] }, now);
  const cooled = evolveAffect(initial, now + 120 * minute)!;
  assert.deepEqual(evolveAffect(cooled, now), cooled);
  assert.deepEqual(applyAffectUpdate(cooled, { episodes: [episode({ intensity: 1 })] }, now + minute), cooled);
  assert.equal(evolveAffect(undefined, now), undefined);
  for (const bad of [NaN, Infinity, -1, 1.5]) {
    assert.throws(() => evolveAffect(initial, bad), /time/);
    assert.throws(() => applyAffectUpdate(undefined, {}, bad), /time/);
  }
});

test('validation rejects invented fields, nonfinite numbers, ambiguous duplicates and absent reasons', () => {
  for (const value of [null, [], 2, '情绪', new Date(), { energy: 0.2 }, { relationship: {} }, { episodes: undefined }, { condition: undefined }, { expression: undefined }]) {
    assert.throws(() => validateAffectUpdate(value));
  }
  for (const change of [
    { intensity: 1.01 }, { intensity: -0.1 }, { intensity: NaN }, { valence: Infinity }, { valence: -1.01 },
    { arousal: '0.5' }, { halfLifeMinutes: 0 }, { halfLifeMinutes: 10_081 }, { basis: 'guess' },
    { reason: '' }, { feeling: ' ' }, { topic: 'a'.repeat(161) }, { target: 'a\0b' }, { id: 'runtime-id' },
  ]) assert.throws(() => validateAffectUpdate({ episodes: [{ ...episode(), ...change }] }));
  assert.throws(() => validateAffectUpdate({ episodes: Array.from({ length: 9 }, (_, i) => episode({ topic: String(i) })) }));
  assert.throws(() => validateAffectUpdate({ episodes: [episode(), episode({ topic: ' 作品被评价 ' })] }), /unique/);
  for (const condition of [{ stress: 2, reason: '压力' }, { stress: undefined, reason: '压力' }, { energy: 0.4, reason: '身体' }, { tension: 0.4 }, { focus: 'x'.repeat(241), reason: '关注' }]) {
    assert.throws(() => validateAffectUpdate({ condition }));
  }
  assert.throws(() => validateAffectUpdate({ expression: { purpose: '解释', manner: '直接' } }));
  assert.throws(() => validateAffectUpdate({ expression: { purpose: '解释', manner: '直接', disclosure: '坦率', send: true } }));
  assert.deepEqual(validateAffectUpdate({}), {});
});

test('semantic key is a tuple, not an ambiguous concatenated title', () => {
  const state = applyAffectUpdate(undefined, { episodes: [
    episode({ topic: 'a|b', target: 'c' }), episode({ topic: 'a', target: 'b|c' }),
  ] }, now);
  assert.equal(state.episodes.length, 2);
});

test('model surface whitelists subjective content and excludes engine clocks and hidden metadata', () => {
  const state = applyAffectUpdate(undefined, {
    episodes: [episode()], condition: { stress: 0.2, reason: '需要完成作品。' },
    expression: { purpose: '说明自己的感受', manner: '平静而直接', disclosure: '愿意说出失落，暂时不作指责' },
  }, now);
  (state as unknown as Record<string, unknown>).sourceEventId = 'secret-source';
  (state.episodes[0] as unknown as Record<string, unknown>).episodeId = 'secret-episode';
  const surface = affectSurface(state)!;
  assert.equal(surface.lastExpression!.manner, '平静而直接');
  assert.equal(surface.episodes[0].reason, episode().reason);
  const serialized = JSON.stringify(surface);
  for (const hidden of ['updatedAt', 'halfLifeMinutes', 'basis', 'sourceEventId', 'episodeId', 'secret-source', 'secret-episode']) assert.equal(serialized.includes(hidden), false);
  assert.equal(affectSurface(undefined), undefined);
});

test('bounded working state retires only settled untouched entries and never silently loses active feelings', () => {
  const state: AffectState = { updatedAt: now, episodes: Array.from({ length: AFFECT_MAX_EPISODES }, (_, i) => ({ ...episode({ topic: `事情${i}` }), updatedAt: now })) };
  const update: AffectUpdate = { episodes: [episode({ topic: '新发生的事情' })] };
  assert.throws(() => applyAffectUpdate(state, update, now), /more than 64 active/);
  assert.equal(state.episodes.length, AFFECT_MAX_EPISODES);
  state.episodes[0].intensity = 0.001;
  const next = applyAffectUpdate(state, update, now);
  assert.equal(next.episodes.length, AFFECT_MAX_EPISODES);
  assert.equal(next.episodes.some(item => item.topic === '事情0'), false);
  assert.equal(next.episodes.some(item => item.topic === '新发生的事情'), true);
  assert.deepEqual(next.episodes.find(item => item.topic === '事情1'), state.episodes[1]);
});

test('numeric disclosure from a model preserves its amount but does not invent an expression motive',()=>{
  const value={expression:{purpose:'说明感受',manner:'平静',disclosure:.6}};
  assert.equal(validateAffectUpdate(value).expression?.disclosure,'表露程度约 60%');
  for(const disclosure of [-.1,1.1,NaN,Infinity])assert.throws(()=>validateAffectUpdate({...value,expression:{...value.expression,disclosure}}));
});

test('a new event can reuse its stated cause as the change reason but reappraisal must explain its new basis',()=>{
  const value:any=episode({basis:'new_event'});delete value.reason;
  assert.equal(validateAffectUpdate({episodes:[value]}).episodes?.[0].reason,value.cause);
  for(const basis of ['reappraisal','settling'])assert.throws(()=>validateAffectUpdate({episodes:[{...value,basis}]}));
});

test('the same perceived event cannot restart cooling even if a later round retells its reason', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode({ intensity: 0.8 })] }, now,
    { eventId: 'turn-one', episodeSources: [{ sourceIds: ['perceived-review'], occurredAt: now - minute }] });
  const afterHour = applyAffectUpdate(first, { episodes: [episode({ intensity: 0.9, reason: '又提到朋友的评价，依然不高兴。' })] }, now + 60 * minute,
    { eventId: 'turn-two', episodeSources: [{ sourceIds: ['perceived-review'] }] });
  close(afterHour.episodes[0].intensity, 0.4);
  assert.equal(afterHour.episodes[0].updatedAt, now);
  assert.equal(afterHour.episodes[0].occurredAt, now - minute);
  assert.equal(afterHour.episodes[0].identity, first.episodes[0].identity);
  assert.equal(afterHour.episodes[0].reason, first.episodes[0].reason);
  assert.deepEqual(first.episodes[0].sourceIds, ['perceived-review']);
});

test('a genuinely new perceived occurrence can renew the same feeling without changing its identity', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode({ intensity: 0.8 })] }, now,
    { episodeSources: [{ sourceIds: ['first-review'], occurredAt: now }] });
  const second = applyAffectUpdate(first, { episodes: [episode({ intensity: 0.9 })] }, now + 60 * minute,
    { episodeSources: [{ sourceIds: ['second-review'], occurredAt: now + 60 * minute }] });
  assert.equal(second.episodes[0].intensity, 0.9);
  assert.equal(second.episodes[0].updatedAt, now + 60 * minute);
  assert.equal(second.episodes[0].identity, first.episodes[0].identity);
  assert.equal(second.episodes[0].occurredAt, now);
  assert.deepEqual(second.episodes[0].sourceIds, ['first-review', 'second-review']);
  const repeatedThought = applyAffectUpdate(second, { episodes: [episode({ basis: 'reappraisal', intensity: 0.9 })] }, now + 120 * minute,
    { episodeSources: [{ sourceIds: [] }] });
  close(repeatedThought.episodes[0].intensity, 0.45, 'having earlier source history must not make the same latest thought look new');
});

test('one event supports independent mixed feelings and does not consume evidence for other targets', () => {
  const updates = [episode({ label: '委屈' }), episode({ label: '感激', valence: 0.8, feeling: '也感谢他愿意指出问题。' }),
    episode({ target: '自己', label: '羞愧', feeling: '我也看到了自己的疏忽。' })];
  const host = { episodeSources: updates.map(() => ({ sourceIds: ['same-conversation'] })) };
  const first = applyAffectUpdate(undefined, { episodes: updates }, now, host);
  assert.equal(first.episodes.length, 3);
  assert.equal(new Set(first.episodes.map(feeling => feeling.identity)).size, 3);
  const later = applyAffectUpdate(first, { episodes: updates }, now + 60 * minute, host);
  for (const feeling of later.episodes) close(feeling.intensity, 0.3);
});

test('natural continuation can rename a feeling without leaving a second copy, including replay after rename', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode()] }, now,
    { episodeSources: [{ sourceIds: ['review'], occurredAt: now - minute }] });
  const rename = episode({ continues: { topic: '作品被评价', target: '朋友', label: '委屈' }, label: '生气',
    basis: 'reappraisal', reason: '重新想到他说话的语气，意识到自己在意的是被轻视。', intensity: 0.85 });
  const renamed = applyAffectUpdate(first, { episodes: [rename] }, now + minute, { episodeSources: [{ sourceIds: ['review'] }] });
  assert.equal(renamed.episodes.length, 1);
  assert.equal(renamed.episodes[0].label, '生气');
  assert.equal(renamed.episodes[0].identity, first.episodes[0].identity);
  assert.equal(renamed.episodes[0].occurredAt, first.episodes[0].occurredAt);
  const replay = applyAffectUpdate(renamed, { episodes: [rename] }, now + 61 * minute, { episodeSources: [{ sourceIds: ['review'] }] });
  close(replay.episodes[0].intensity, 0.425);
  assert.equal(replay.episodes[0].updatedAt, now + minute);
});

test('continuation inherits cause and curve but cannot silently overwrite or update another feeling twice', () => {
  const state = applyAffectUpdate(undefined, { episodes: [episode(), episode({ label: '感激' })] }, now);
  const ref = { topic: '作品被评价', target: '朋友', label: '委屈' };
  const value: any = episode({ continues: ref, label: '失落', basis: 'settling', intensity: 0.1, reason: '想通了，不需要他完全认可。' });
  delete value.cause; delete value.halfLifeMinutes;
  const parsed = validateAffectUpdate({ episodes: [value] }, state);
  assert.equal(parsed.episodes![0].cause, episode().cause);
  assert.equal(parsed.episodes![0].halfLifeMinutes, 60);
  assert.throws(() => applyAffectUpdate(state, { episodes: [{ ...value, label: '感激' }] }, now), /overwrite another/);
  assert.throws(() => validateAffectUpdate({ episodes: [value, episode({ basis: 'settling', intensity: 0 })] }, state), /same feeling twice/);
  assert.throws(() => applyAffectUpdate(undefined, { episodes: [episode({ continues: ref })] }, now), /existing feeling/);
  assert.throws(() => validateAffectUpdate({ episodes: [episode({ continues: { ...ref, label: '不存在' } })] }, state), /existing feeling/);
});

test('autonomous reappraisal or rumination may intensify emotion, while unchanged interpretations do not replay', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode()] }, now,
    { episodeSources: [{ sourceIds: ['old-review'] }] });
  const changed = episode({ basis: 'rumination', reason: '安静下来又想到，这触动了自己一直担心作品不被认真对待的事。', intensity: 0.9 });
  const second = applyAffectUpdate(first, { episodes: [changed] }, now + 60 * minute,
    { eventId: 'autonomous-wake-one', episodeSources: [{ sourceIds: [] }] });
  assert.equal(second.episodes[0].intensity, 0.9, 'fresh external input is not required for a new internal interpretation');
  const replay = applyAffectUpdate(second, { episodes: [{ ...changed, basis: 'reappraisal', reason: `  ${changed.reason}  ` }] }, now + 120 * minute,
    { eventId: 'autonomous-wake-two', episodeSources: [{ sourceIds: [] }] });
  close(replay.episodes[0].intensity, 0.45);
  assert.equal(replay.episodes[0].updatedAt, now + 60 * minute);
  const resolved = applyAffectUpdate(replay, { episodes: [episode({ basis: 'reappraisal', intensity: 0.02, reason: '回想完整对话，发现那句话是在担心我太辛苦，不是在否定作品。' })] }, now + 121 * minute,
    { episodeSources: [{ sourceIds: [] }] });
  assert.equal(resolved.episodes[0].intensity, 0.02, 'reappraisal can sharply lower a feeling');
  const oldInterpretationAgain = applyAffectUpdate(resolved, { episodes: [changed] }, now + 122 * minute,
    { episodeSources: [{ sourceIds: [] }] });
  assert.ok(oldInterpretationAgain.episodes[0].intensity < 0.02);
  assert.equal(oldInterpretationAgain.episodes[0].reason, resolved.episodes[0].reason);
});

test('the same interpretation supported by new actual evidence remains an eligible reappraisal', () => {
  const update = episode({ basis: 'reappraisal', reason: '这说明他确实想认真帮助我。', intensity: 0.75, valence: 0.8 });
  const first = applyAffectUpdate(undefined, { episodes: [update] }, now, { episodeSources: [{ sourceIds: ['help-one'] }] });
  const later = applyAffectUpdate(first, { episodes: [update] }, now + 60 * minute, { episodeSources: [{ sourceIds: ['help-two'] }] });
  assert.equal(later.episodes[0].intensity, 0.75);
  assert.equal(later.episodes[0].updatedAt, now + 60 * minute);
});

test('replaying an identical pressure report does not reset tension cooling, while changed evidence can', () => {
  const update: AffectUpdate = { condition: { stress: 0.7, tension: 0.8, reason: '还在担心作品交付。' } };
  const first = applyAffectUpdate(undefined, update, now, { conditionSources: ['deadline-one'] });
  const replay = applyAffectUpdate(first, update, now + 45 * minute, { eventId: 'wake-again', conditionSources: ['deadline-one'] });
  close(replay.condition!.tension, 0.4);
  assert.equal(replay.condition!.updatedAt, now);
  const renewed = applyAffectUpdate(replay, update, now + 46 * minute, { conditionSources: ['deadline-moved-forward'] });
  assert.equal(renewed.condition!.tension, 0.8);
  const resolved = applyAffectUpdate(renewed, { condition: { stress: 0, reason: '交付已完成，放下了这件事。' } }, now + 47 * minute);
  assert.equal(resolved.condition!.stress, 0);
});

test('historical episodes stay compatible and their first continuity upgrade does not invent precise origin time', () => {
  const old: AffectState = { updatedAt: now, episodes: [{ ...episode(), updatedAt: now - 60 * minute }] };
  const unmodified = applyAffectUpdate(old, {}, now + minute);
  assert.equal(unmodified.episodes[0].identity, undefined);
  const upgraded = applyAffectUpdate(old, { episodes: [episode({ basis: 'settling', intensity: 0.1, reason: '想清楚了，准备转去做别的。' })] }, now + minute);
  assert.ok(upgraded.episodes[0].identity);
  assert.equal(upgraded.episodes[0].occurredAt, now - 60 * minute);
  assert.equal(upgraded.episodes[0].occurrenceEstimated, true);
  assert.match(affectSurface(upgraded)!.episodes[0].timeContext, /确切发生时间未记录/);
  assert.equal(old.episodes[0].identity, undefined, 'migration must remain pure');
});

test('natural evidence is validated but identifiers, receipts and origin clocks never enter the model surface', () => {
  const original = '我看过了，这一张的构图很有意思。';
  const parsed = validateAffectUpdate({ episodes: [episode({ evidence: [{ text: original, source: 'user', at: '2026-09-21 15:59:00' }] })],
    condition: { stress: 0.2, reason: '有了明确反馈。', evidence: [original] },
    expression: { impulse: '很想马上解释', purpose: '先听完对方', manner: '语气克制', disclosure: '暂时少说一点' } });
  assert.equal(parsed.condition!.evidence![0].text, original);
  const state = applyAffectUpdate(undefined, parsed, now,
    { episodeSources: [{ sourceIds: ['hidden-observation'], occurredAt: now - minute }], conditionSources: ['hidden-observation'],
      expressionSources: ['hidden-expression-dependency', 'hidden-observation'] });
  const surface = affectSurface(state, 'Asia/Shanghai')!;
  assert.match(surface.episodes[0].timeContext, /15:59/);
  assert.equal(surface.lastExpression!.impulse, '很想马上解释');
  assert.deepEqual(state.expression!.sourceIds, ['hidden-expression-dependency', 'hidden-observation']);
  const body = JSON.stringify(surface);
  for (const hidden of ['identity', 'occurredAt', 'appliedChanges', 'sourceIds', 'aliases', 'hidden-observation', 'hidden-expression-dependency', state.episodes[0].identity!]) assert.equal(body.includes(hidden), false);
  assert.equal(body.includes(original), false, 'evidence is not redundantly copied into the active feeling surface');
  assert.throws(() => validateAffectUpdate({ episodes: [episode({ evidence: [{ text: original, id: 'engineering-id' } as any] })] }));
  assert.throws(() => validateAffectUpdate({ condition: { stress: 0.2, reason: '反馈', evidence: [{ text: '' }] } }));
  assert.throws(() => validateAffectUpdate({ expression: { purpose: '解释', manner: '直接', disclosure: '坦率', sourceIds: ['invented'] } }), /unknown field/);
});

test('a fresh occurrence replaces a source-hidden namesake without inheriting its private causal state', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode()] }, now,
    { episodeSources: [{ sourceIds: ['forgotten-review'], occurredAt: now - minute }] });
  const next = applyAffectUpdate(first, { episodes: [episode({ intensity: 0.9 })] }, now + minute,
    { continuableEpisodes: [], episodeSources: [{ sourceIds: ['new-review'], occurredAt: now + minute }] });
  assert.equal(next.episodes.length, 1);
  assert.equal(next.episodes[0].intensity, 0.9);
  assert.notEqual(next.episodes[0].identity, first.episodes[0].identity);
  assert.equal(next.episodes[0].occurredAt, now + minute);
  assert.deepEqual(next.episodes[0].sourceIds, ['new-review']);
  assert.deepEqual(next.episodes[0].lastSourceIds, ['new-review']);
  assert.equal(next.episodes[0].aliases, undefined);
  assert.equal(next.episodes[0].appliedChanges!.some(change => first.episodes[0].appliedChanges!.includes(change)), false);
  assert.deepEqual(first.episodes[0].sourceIds, ['forgotten-review'], 'the input and its historical evidence remain unchanged');
  const repeated = applyAffectUpdate(next, { episodes: [episode({ intensity: 0.95 })] }, now + 61 * minute,
    { continuableEpisodes: [episode()], episodeSources: [{ sourceIds: ['new-review'] }] });
  close(repeated.episodes[0].intensity, 0.45);
});

test('source-hidden feelings cannot be continued or revived using their old evidence', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode()] }, now,
    { episodeSources: [{ sourceIds: ['forgotten-review'] }] });
  for (const sourceIds of [[], ['forgotten-review']]) {
    assert.throws(() => applyAffectUpdate(first, { episodes: [episode()] }, now + minute,
      { continuableEpisodes: [], episodeSources: [{ sourceIds }] }), /fresh perceived evidence/);
  }
  assert.throws(() => applyAffectUpdate(first, { episodes: [episode({ continues: {
    topic: episode().topic, target: episode().target, label: episode().label,
  } })] }, now + minute,
    { continuableEpisodes: [], episodeSources: [{ sourceIds: ['new-review'] }] }), /existing feeling/);
  assert.throws(() => applyAffectUpdate(first, { episodes: [episode({ basis: 'reappraisal' })] }, now + minute,
    { continuableEpisodes: [], episodeSources: [{ sourceIds: ['new-review'] }] }), /unavailable feeling/);
  const abbreviated: any = episode({ basis: 'reappraisal' });
  delete abbreviated.cause;
  assert.throws(() => applyAffectUpdate(first, { episodes: [abbreviated] }, now + minute,
    { continuableEpisodes: [], episodeSources: [{ sourceIds: ['new-review'] }] }), /cause/);
});

test('source visibility permits legitimate reflection even when a feeling did not fit this turn\'s attention', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode()] }, now,
    { episodeSources: [{ sourceIds: ['review'] }] });
  const ref = { topic: episode().topic, target: episode().target, label: episode().label };
  const second = applyAffectUpdate(first, { episodes: [episode({ basis: 'rumination', intensity: 0.8,
    reason: '忽然意识到在意的不只是作品，还有自己的投入有没有被看见。' })] }, now + minute,
    { continuableEpisodes: [ref], episodeSources: [{ sourceIds: [] }] });
  assert.equal(second.episodes[0].intensity, 0.8);
  assert.equal(second.episodes[0].identity, first.episodes[0].identity);
  assert.deepEqual(second.episodes[0].sourceIds, ['review']);
});

test('a visible continuation cannot overwrite another hidden feeling by renaming itself', () => {
  const first = applyAffectUpdate(undefined, { episodes: [episode(), episode({ label: '生气' })] }, now,
    { episodeSources: [{ sourceIds: ['visible-review'] }, { sourceIds: ['forgotten-review'] }] });
  assert.throws(() => applyAffectUpdate(first, { episodes: [episode({ label: '生气', basis: 'reappraisal',
    continues: { topic: episode().topic, target: episode().target, label: episode().label } })] }, now + minute,
    { continuableEpisodes: [episode()], episodeSources: [{ sourceIds: ['visible-review'] }] }), /overwrite another/);
});

test('new pressure and expression reports do not inherit inaccessible reasons, focus or source receipts', () => {
  const first = applyAffectUpdate(undefined, {
    condition: { stress: 0.7, tension: 0.8, rumination: 0.4, attentionLoad: 0.6,
      focus: '已无法回忆的旧交付', reason: '旧交付出了问题。' },
    expression: { purpose: '解释旧交付', manner: '紧张', disclosure: '暂时保留' },
  }, now, { conditionSources: ['forgotten-review'], expressionSources: ['forgotten-review'] });
  const unchanged = applyAffectUpdate(first, {}, now + 45 * minute,
    { continuableCondition: false, continuableExpression: false });
  assert.deepEqual(unchanged.condition!.sourceIds, ['forgotten-review']);
  assert.deepEqual(unchanged.expression!.sourceIds, ['forgotten-review']);
  const next = applyAffectUpdate(first, {
    condition: { attentionLoad: 0.2, reason: '手边工作少了一些。' },
    expression: { purpose: '听听眼前的话题', manner: '平静', disclosure: '直接说明' },
  }, now + 45 * minute, { continuableCondition: false, continuableExpression: false, conditionSources: ['current-work'] });
  assert.equal(next.condition!.stress, 0.7);
  close(next.condition!.tension, 0.4);
  assert.equal(next.condition!.rumination, 0.4);
  assert.equal(next.condition!.attentionLoad, 0.2);
  assert.equal(next.condition!.focus, undefined);
  assert.equal(next.condition!.reason, '手边工作少了一些。');
  assert.deepEqual(next.condition!.sourceIds, ['current-work']);
  assert.deepEqual(next.condition!.lastSourceIds, ['current-work']);
  assert.equal(next.condition!.appliedChanges!.length, 1);
  assert.deepEqual(next.expression!.sourceIds, []);
});
