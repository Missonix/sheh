import test from 'node:test';
import assert from 'node:assert/strict';
import { planContextActivation, type ContextActivationCandidate, type ContextActivationRequest } from '../src/context-activation.ts';

const now = Date.parse('2026-09-23T06:00:00Z');
const candidate = (id: string, text: string, extra: Partial<ContextActivationCandidate> = {}): ContextActivationCandidate => ({ id, text, tokens: 100, placement: 'focus', ...extra });
const request = (candidates: ContextActivationCandidate[], extra: Partial<ContextActivationRequest> = {}): ContextActivationRequest => ({ now, anchors: {}, candidates, attentionTokens: 500, hardInputTokens: 1000, ...extra });

test('mandatory current material survives soft pressure, while hard overflow is explicit and no record is sliced', () => {
  const current = candidate('current', '对方完整说的话。'.repeat(60), { current: true, tokens: 600 });
  const core = candidate('core', '已经形成的基本自我认识。', { placement: 'background', required: true, tokens: 200 });
  const plan = planContextActivation(request([current, core, candidate('optional', '无关往事。')], { fixedTokens: 150, attentionTokens: 300, hardInputTokens: 900 }));
  assert.deepEqual(plan.focus, ['current']);
  assert.deepEqual(plan.background, ['core']);
  assert.deepEqual(plan.dormant, ['optional']);
  assert.equal(plan.requiredTokens, 950);
  assert.equal(plan.selectedTokens, 800);
  assert.equal(plan.totalTokens, 950);
  assert.equal(plan.softOverflowTokens, 650);
  assert.equal(plan.hardOverflowTokens, 50);
  assert.equal(plan.receipts.find(item => item.id === 'optional')!.reason, 'hard_budget');
  assert.equal(current.text, '对方完整说的话。'.repeat(60));
  assert.ok(!JSON.stringify(plan).includes('对方完整说的话'), 'the plan stores addresses and reasons, never makes replacement prose');
});

test('new input relevance outranks a formerly selected detail, recency, and a stale problem anchor', () => {
  const old = candidate('old', '印刷店纸张确认。', { at: now, purpose: 'recollection' });
  const previous = planContextActivation(request([old], { attentionTokens: 100 }));
  const next = planContextActivation(request([old, candidate('new', '海边渡轮的末班班次。', { at: now - 5 * 86400_000, purpose: 'fact_check' })], {
    now: now + 1000, anchors: { currentInput: '今晚渡轮还有末班吗？', currentProblem: '印刷店纸张确认' }, previous: previous.continuation, attentionTokens: 100,
  }));
  assert.deepEqual(next.focus, ['new']);
  assert.equal(next.receipts.find(item => item.id === 'new')!.reason, 'current_input');
  assert.ok(next.receipts.find(item => item.id === 'old')!.reasons.includes('continuation'));
});

test('each anchor has an independent priority, and optional zero-hit detail cannot evict applicable evidence', () => {
  const plan = planContextActivation(request([
    candidate('incidental', '桌上有一只空杯子。', { at: now }),
    candidate('situation', '雨天道路湿滑。'), candidate('intention', '想把摄影小册子的版式对清楚。'),
    candidate('problem', '需要确认码头渡轮是否停航。'), candidate('input', '药店已经关门，门口有值班电话。'),
  ], { anchors: { currentInput: '药店', currentProblem: '码头渡轮停航', intentions: ['摄影小册子版式'], situation: '雨天道路湿滑' }, attentionTokens: 400 }));
  assert.deepEqual(plan.focus, ['input', 'problem', 'intention', 'situation']);
  assert.deepEqual(plan.dormant, ['incidental']);
});

test('bounded focus inertia expires from its first activation and source or text changes invalidate it', () => {
  const old = candidate('b', '某段已经展开的材料。', { version: 'source-v1', sourceIds: ['source:one'] });
  const first = planContextActivation(request([old]));
  const second = planContextActivation(request([candidate('a', '另一段同等可用的材料。'), old], { now: now + 60_000, previous: first.continuation, attentionTokens: 100 }));
  assert.deepEqual(second.focus, ['b']);
  assert.equal(second.continuation[0].selectedAt, now);
  const expired = planContextActivation(request([candidate('a', '另一段同等可用的材料。'), old], { now: now + 31 * 60_000, previous: second.continuation, attentionTokens: 100 }));
  assert.deepEqual(expired.focus, ['a']);
  for (const change of [{ text: '原文已经更正。' }, { version: 'source-v2' }, { sourceIds: ['source:two'] }]) {
    const changed = planContextActivation(request([{ ...old, ...change }], { previous: first.continuation, now: now + 60_000 }));
    assert.ok(!changed.receipts[0].reasons.includes('continuation'));
    assert.equal(changed.continuation[0].selectedAt, now + 60_000);
  }
});

test('background influence remains separate from focal recollection and preserves its intended use', () => {
  const relation = candidate('relation', '谈作品时可以坦诚表达分歧。', { placement: 'background', purpose: 'relationship_background', sourceIds: ['known-source'] });
  const habit = candidate('habit', '决定前先核实店面的营业信息。', { placement: 'background', purpose: 'behavior_guidance' });
  const history = candidate('history', '当时门旁站着一个拿着杯子的人。');
  const plan = planContextActivation(request([history, relation, habit], { attentionTokens: 200 }));
  assert.deepEqual(plan.background, ['habit', 'relation']);
  assert.deepEqual(plan.focus, []);
  assert.deepEqual(plan.dormant, ['history']);
  assert.equal(plan.receipts.find(row => row.id === 'relation')!.purpose, 'relationship_background');
  assert.deepEqual(plan.receipts.find(row => row.id === 'relation')!.sourceIds, ['known-source']);
});

test('whole-record packing skips an oversized optional passage without blocking a smaller useful one', () => {
  const plan = planContextActivation(request([
    candidate('large', '渡轮的完整长记录，保留最后的澄清。', { tokens: 350 }),
    candidate('small', '渡轮今晚仍有末班。', { tokens: 100 }),
  ], { fixedTokens: 50, attentionTokens: 200, anchors: { currentInput: '渡轮' } }));
  assert.deepEqual(plan.focus, ['small']);
  assert.deepEqual(plan.dormant, ['large']);
  assert.equal(plan.totalTokens, 150);
});

test('selection and receipts are deterministic across order permutations and do not mutate their inputs', () => {
  const input = request([candidate('z', '字母相同的材料。'), candidate('a', '字母相同的材料。')], { attentionTokens: 100 });
  const before = structuredClone(input), first = planContextActivation(input);
  assert.deepEqual(first.focus, ['a']);
  assert.deepEqual(planContextActivation({ ...input, candidates: [...input.candidates].reverse() }), first);
  assert.deepEqual(input, before);
  first.continuation[0].version = 'modified-output';
  assert.deepEqual(input, before);
});

test('engineering identifiers and declared purpose never masquerade as topical evidence', () => {
  const plan = planContextActivation(request([
    candidate('渡轮-host-address', '杯子放在桌边。', { sourceIds: ['渡轮-hidden-id'], version: '渡轮-revision', purpose: 'fact_check', at: now }),
    candidate('known-timetable', '海边渡轮的末班时间。', { at: now - 5 * 86400_000 }),
  ], { anchors: { currentInput: '渡轮的末班' }, attentionTokens: 100 }));
  assert.deepEqual(plan.focus, ['known-timetable']);
  const omitted = plan.receipts.find(row => row.id === '渡轮-host-address')!;
  assert.ok(!omitted.reasons.includes('current_input'));
  assert.equal(omitted.purpose, 'fact_check', 'purpose is an audit description, not proof of relevance');
});

test('selection receipts isolate source metadata and do not revive a formerly selected item missing from the candidate set', () => {
  const sourceIds = ['source:b', 'source:a'];
  const first = planContextActivation(request([candidate('removed', '已经无法取得的内容。'), candidate('retained', '仍可取得的内容。', { sourceIds })]));
  first.receipts.find(row => row.id === 'retained')!.sourceIds!.push('changed-output-only');
  assert.deepEqual(sourceIds, ['source:b', 'source:a']);
  const next = planContextActivation(request([candidate('retained', '仍可取得的内容。', { sourceIds: ['source:a', 'source:b'] })], {
    previous: first.continuation, now: now + 60_000,
  }));
  assert.deepEqual(next.focus, ['retained']);
  assert.ok(next.receipts[0].reasons.includes('continuation'), 'a source set is independent of its supplied order');
  assert.ok(!JSON.stringify(next).includes('removed'), 'inertia never retrieves a missing or upstream-revoked source');
});

test('changing only capacity changes packing, never input prose, bodily state, or an obligation', () => {
  const input = request([candidate('input', '请问末班渡轮什么时候开？', { current: true }), candidate('reference', '末班渡轮的已知时刻。')], { anchors: { currentInput: '末班渡轮' }, attentionTokens: 100 });
  const before = structuredClone(input);
  const small = planContextActivation(input), large = planContextActivation({ ...input, attentionTokens: 200 });
  assert.deepEqual(small.focus, ['input']);
  assert.deepEqual(large.focus, ['input', 'reference']);
  assert.deepEqual(input, before);
  for (const key of ['emotion', 'energy', 'sleep', 'actions', 'speech', 'nextWakeMinutes']) assert.equal(Object.hasOwn(large, key), false);
});

test('invalid and ambiguous host candidates cannot produce a misleading selection receipt', () => {
  for (const change of [{ tokens: -1 }, { tokens: 1.5 }, { placement: 'invalid' }, { sourceIds: [7] }]) {
    assert.throws(() => planContextActivation(request([{ ...candidate('a', '材料。'), ...change } as any])));
  }
  assert.throws(() => planContextActivation(request([candidate('a', '第一条。'), candidate('a', '第二条。')])), /duplicate/);
  assert.throws(() => planContextActivation(request([], { fixedTokens: -1 })), /fixedTokens/);
  assert.throws(() => planContextActivation(request([], { attentionTokens: Infinity })), /attentionTokens/);
  assert.throws(() => planContextActivation(request([], { anchors: { intentions: [1] } as any })), /intentions/);
  const empty = planContextActivation(request([], { fixedTokens: 20, attentionTokens: 0, hardInputTokens: 10 }));
  assert.equal(empty.hardOverflowTokens, 10);
  assert.equal(empty.softOverflowTokens, 20);
});
