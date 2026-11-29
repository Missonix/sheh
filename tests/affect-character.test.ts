import { estimateContextTokens, resolveContextBudget } from '../src/context-budget.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { applyAffectUpdate } from '../src/affect.ts';
import type { AffectEpisodeUpdate } from '../src/affect.ts';
import { prepareCharacterPrompt, validateCharacterModelTurn, validateCharacterTurn } from '../src/character-narrative.ts';
import type { CharacterContext, CharacterTurn } from '../src/narrative-types.ts';
import type { CharacterRestSnapshot } from '../src/sleep-state.ts';

const persona = await loadPersona(fileURLToPath(new URL('../characters/linche.json', import.meta.url)));
const now = Date.parse('2026-09-21T08:00:00Z');
const hostId = '6806fb1c-32d2-40e2-9a44-a0335817a15c';
const feeling = (change: Partial<AffectEpisodeUpdate> = {}): AffectEpisodeUpdate => ({
  topic: '认真准备的作品', target: '用户', label: '委屈', cause: '作品被简短否定，还不知道对方的具体意思。',
  feeling: '期待自己的投入被看见，所以感到受伤，但愿意先听听解释。', intensity: 0.95, valence: -0.8,
  arousal: 0.7, halfLifeMinutes: 60, basis: 'new_event', reason: '刚刚实际读到对方的评价。', ...change,
});
const context = (): CharacterContext => ({
  instanceId: 'PRIVATE_INSTANCE', now, persona, state: createInitialState(persona, now),
  trigger: { id: hostId, kind: 'user_message', body: { text: '这也值得你弄这么久？' }, createdAt: now },
  memories: [], recentMessages: [], availableTools: ['read_note', 'write_note', 'search_understandings', 'read_understanding'],
  narrative: {
    mind: { focus: '整理刚拍的照片', intentions: [], location: '家里', updatedAt: now, drives: { curiosity: 0.4, shareDesire: 0.5, socialNeed: 0.3 } },
    recentExperience: [], cast: [], sleeping: false,
  },
});
const turn = (): CharacterTurn => ({ psychology: { text: '先确认对方的意思，再说明自己的感受。' }, speech: [], actions: [], nextWakeMinutes: 15 });
const input = (ctx: CharacterContext): Record<string, any> => prepareCharacterPrompt(ctx).input;

test('observed adjacent affect placement is normalized without changing meanings or bypassing dream and deepen limits',()=>{
  const ctx=context(),condition={stress:.3,reason:'受到评价后有些压力'},expression={purpose:'说明感受',manner:'平静',disclosure:.5};
  const proposed={...turn(),psychology:{text:'有些委屈',affect:{episodes:[feeling()]},condition,expression}};
  const checked=validateCharacterModelTurn(proposed,ctx);
  assert.equal(checked.turn.psychology.affect?.condition?.stress,.3);
  assert.equal(checked.turn.psychology.affect?.expression?.disclosure,'表露程度约 50%');
  assert.equal(checked.adjustments?.filter(a=>a.code==='CHARACTER_FIELD_RELOCATED').length,2);
  assert.ok('condition' in proposed.psychology,'validation does not mutate the original audit');
  assert.throws(()=>validateCharacterModelTurn({...proposed,psychology:{...proposed.psychology,affect:{condition}}},ctx),/重复/);
  assert.throws(()=>validateCharacterModelTurn({...turn(),psychology:{text:'还要想',deepen:true,condition}}, {...ctx,reflection:{mode:'shallow'}}),/不能先提交/);
  assert.throws(()=>validateCharacterModelTurn({...turn(),psychology:{text:'梦里',condition}}, {...ctx,trigger:{...ctx.trigger,kind:'dream'}}),/梦境|REM/);
});

test('settling can accurately continue an existing feeling without retelling or inventing its origin',()=>{
  const ctx=context();ctx.state.affect=applyAffectUpdate(undefined,{episodes:[feeling()]},now);
  const old=ctx.state.affect.episodes[0];
  const update={topic:old.topic,target:old.target,label:old.label,intensity:.1,valence:-.1,arousal:.2,basis:'settling',reason:'听到对方道歉，先前的委屈缓和了'};
  const result=validateCharacterModelTurn({...turn(),psychology:{text:'听清解释后好受一些',affect:{episodes:[update]}}},ctx);
  const next=result.turn.psychology.affect!.episodes![0];
  assert.equal(next.cause,old.cause);assert.equal(next.halfLifeMinutes,old.halfLifeMinutes);assert.equal(next.feeling,update.reason);assert.equal(next.intensity,.1);
  assert.throws(()=>validateCharacterModelTurn({...turn(),psychology:{text:'平复',affect:{episodes:[{...update,target:'未出现的别人'}]}}},ctx),/cause/);
  assert.equal(ctx.state.affect.episodes[0].intensity,.95,'validation leaves source state unchanged');
});

test('actual character validators retain absolute intense feelings without legacy delta clipping', () => {
  const ctx = context(), proposed = {
    ...turn(), psychology: {
      text: '确实很受伤，不过我还不确定对方是不是在挖苦。', affect: {
        episodes: [feeling()], condition: { stress: 0.5, tension: 0.8, reason: '刚才的话让我紧绷。' },
        expression: { purpose: '确认对方的意思', manner: '克制地直接询问', disclosure: '说出认真，不预先指责动机' },
      },
    }, speech: [{ to: 'user', text: '我确实认真做了很久。你是觉得作品不好，还是觉得不值得花这个时间？' }],
  };
  for (const validate of [validateCharacterModelTurn, validateCharacterTurn]) {
    const result = validate(proposed, ctx);
    assert.equal(result.turn.psychology.affect!.episodes![0].intensity, 0.95);
    assert.equal(result.turn.psychology.affect!.episodes![0].valence, -0.8);
    assert.equal(result.turn.psychology.affect!.expression!.manner, '克制地直接询问');
    assert.equal(result.decision.emotionDelta, undefined);
    assert.equal(result.decision.relationshipDelta, undefined);
    assert.deepEqual(result.decision.messages, proposed.speech.map(item => item.text));
    assert.equal(result.adjustments?.some(item => item.code === 'DELTA_CLAMPED'), false);
    assert.deepEqual(validateCharacterTurn(result.turn, ctx).turn, result.turn);
  }
});

test('affect and legacy deltas are mutually exclusive, including later turns with established affect', () => {
  const ctx = context();
  const mixed = { ...turn(), psychology: { text: '需要明确表达。', affect: { episodes: [feeling()] }, emotionDelta: { valence: -0.2, arousal: 0.2 } } };
  for (const validate of [validateCharacterModelTurn, validateCharacterTurn]) assert.throws(() => validate(mixed, ctx), /affect.*emotionDelta/);
  ctx.state.affect = applyAffectUpdate(undefined, { episodes: [feeling()] }, now);
  assert.throws(() => validateCharacterModelTurn({ ...turn(), psychology: { text: '重复累加并不代表新事件。', emotionDelta: { valence: -0.1, arousal: 0 } } }, ctx), /affect/);
});

test('committed feelings reach the next real role prompt with every semantic field and no engine metadata', () => {
  const ctx = context();
  const episode = feeling({
    topic: '作品话题 message 90', target: '用户', label: '委屈', cause: '感受缘由 message 90',
    feeling: '具体体验 message 90', reason: '变化理由 message 90',
  });
  const validated = validateCharacterModelTurn({ ...turn(), psychology: {
    text: '虽然受伤，还是先问清楚。', affect: {
      episodes: [episode], condition: { stress: 0.6, tension: 0.5, rumination: 0.4, attentionLoad: 0.3, focus: '注意所在 message 90', reason: '状态缘由 message 90' },
      expression: { purpose: '表达目的 message 90', manner: '表达方式 message 90', disclosure: '表露程度 message 90' },
    },
    understandings: [{ subject: '用户', kind: 'person', text: '我还不能确定对方的意思，希望先听听解释。' }],
  } }, ctx);
  ctx.state.affect = applyAffectUpdate(ctx.state.affect, validated.turn.psychology.affect!, now);
  const stored = ctx.state.affect as unknown as Record<string, any>;
  stored.sourceEventId = hostId; stored.episodes[0].id = 'PRIVATE_EPISODE'; stored.condition.revision = 'PRIVATE_REVISION';
  ctx.reflection = { mode: 'shallow', hint: '初步直觉 message 90，需要核对。' };
  ctx.understandings = { subjects: [{ subject: '用户', kind: 'person', latestAt: now, latest: '当前理解 message 90', recent: [{ at: now, text: '单次经历 message 90' }] }], omitted: 0 };
  (ctx.understandings.subjects[0] as unknown as Record<string, unknown>).sourceIds = [hostId];
  const before = structuredClone(ctx), projected = input(ctx), encoded = JSON.stringify(projected);
  for (const phrase of ['作品话题', '正在通信的对方', '委屈', '感受缘由', '具体体验', '变化理由', '注意所在', '状态缘由', '初步直觉', '当前理解', '单次经历']) assert.ok(encoded.includes(phrase), phrase);
  for(const previousPurpose of ['表达目的','表达方式','表露程度'])assert.equal(encoded.includes(previousPurpose),false,'a previous speaking strategy is audit-only, not a standing instruction');
  assert.ok(ctx.state.affect?.expression,'audit is preserved');
  for (const forbidden of ['PRIVATE_', hostId, 'message 90', 'updatedAt', 'sourceEventId', 'sourceIds', 'halfLifeMinutes', '"basis"', '"revision"']) assert.equal(encoded.includes(forbidden), false, forbidden);
  assert.equal(projected.state.affect.episodes[0].intensity, 0.95);
  assert.equal(projected.state.affect.condition.attentionLoad, 0.3);
  assert.equal(projected.understandings.subjects[0].recent[0].at, '2026-09-21 16:00:00');
  assert.deepEqual(ctx, before, 'preparing the next role prompt cannot mutate stored feelings');
});

test('runtime metadata invented inside a model affect or understanding output is rejected', () => {
  const ctx = context();
  for (const affect of [
    { episodes: [{ ...feeling(), id: hostId }] }, { episodes: [{ ...feeling(), updatedAt: now }] },
    { episodes: [feeling()], stateVersion: 3 }, { condition: { stress: 0.4, reason: '在意作品', sourceEventId: hostId } },
  ]) assert.throws(() => validateCharacterModelTurn({ ...turn(), psychology: { text: '只表达自己的感受。', affect } }, ctx), /unknown field/);
  assert.throws(() => validateCharacterModelTurn({ ...turn(), psychology: { text: '还需要了解。', understandings: [{ subject: '用户', kind: 'person', text: '我不确定对方的意思。', sourceIds: [hostId] }] } }, ctx), /自然名称/);
});

test('deepening is a side-effect-free handoff, including legacy fields normalized later', () => {
  const ctx = context(); ctx.reflection = { mode: 'shallow', hint: '这次可能需要仔细理解。' };
  const handoff = { ...turn(), psychology: { text: '这句话涉及对方的意思，我需要仔细想一想。', deepen: true } };
  assert.equal(validateCharacterModelTurn(handoff, ctx).turn.psychology.deepen, true);
  assert.deepEqual(validateCharacterModelTurn(handoff, ctx).decision.messages, []);
  const psycheChanges = [
    { affect: { episodes: [feeling()] } }, { emotionDelta: { valence: -0.1, arousal: 0.1 } },
    { relationshipDelta: { trust: -0.01, familiarity: 0, affinity: 0 } }, { driveDelta: { shareDesire: 0.1 } },
    { memories: [{ kind: 'impression', key: 'impression.user', content: '暂不确定对方意思。', confidence: 0.3 }] },
    { understandings: [{ subject: '用户', kind: 'person', text: '我不确定对方的意思。' }] },
    { focus: '先别聊了' }, { intentions: [] }, { scope: 'brief' },
  ];
  for (const change of psycheChanges) assert.throws(() => validateCharacterTurn({ ...handoff, psychology: { ...handoff.psychology, ...change } }, ctx), `side effect accepted: ${JSON.stringify(change)}`);
  assert.throws(() => validateCharacterModelTurn({ ...handoff, speech: [{ to: 'user', text: '提前发送了。' }] }, ctx), /不能先提交/);
  assert.throws(() => validateCharacterModelTurn({ ...handoff, actions: [{ kind: 'embodied', mode: 'self', text: '起身离开。' }] }, ctx), /不能先提交/);
  assert.throws(() => validateCharacterModelTurn(handoff, { ...ctx, reflection: { mode: 'deep' } }), /即时反应/);
});

test('dream events cannot form objective object understandings or relation changes, with or without a migrated rest snapshot', () => {
  const ctx = context(); ctx.trigger = { id: 'private-dream', kind: 'dream', body: { reason: '梦境中的主观体验' }, createdAt: now };
  ctx.narrative.sleeping = true;
  const dream = { ...turn(), psychology: { text: '梦到作品变成了一片海。', dream: '纸上的照片变成海浪。' } };
  const rest = { sleeping: true, stage: 'rem', depth: 0.2 } as CharacterRestSnapshot;
  for (const snapshot of [undefined, rest]) {
    ctx.narrative.rest = snapshot;
    assert.doesNotThrow(() => validateCharacterTurn(dream, ctx));
    for (const extra of [
      { understandings: [{ subject: '用户', kind: 'person', text: '梦里对方嘲笑我，所以认为对方刻薄。' }] },
      { relationshipDelta: { trust: -0.05, familiarity: 0, affinity: -0.05 } },
      { memories: [{ kind: 'experience', key: 'dream-as-fact', content: '用户嘲笑了我。', confidence: 1 }] },
    ]) assert.throws(() => validateCharacterTurn({ ...dream, psychology: { ...dream.psychology, ...extra } }, ctx));
  }
});

test('self-understanding rules distinguish actual needs from dream interpretation, event concerns and plans', () => {
  const prepared = prepareCharacterPrompt(context());
  const rules = prepared.sections.find(section => section.id === 'rules');
  assert.ok(rules);
  const instructions = prepared.prompt.slice(rules.start, rules.end);
  for (const phrase of [
    'self记录实际形成的自身偏好、边界、需要或反应方式等认识',
    '仅复述梦、解释梦因、牵挂具体事件或拟定下一步，不等于自我认识',
    '清醒后谈到梦并不禁止形成self认识',
    '梦中情节和梦因推测不是现实事实、稳定性格或实际行为的证据',
    '不能凭没找到后续记录断言自己失信',
  ]) {
    assert.ok(instructions.includes(phrase), phrase);
    assert.ok(!JSON.stringify(prepared.input).includes(phrase), 'contract guidance does not become a character experience');
  }
});

test('awake reflection can leave a dream as psychology only, or form a bounded self-understanding without a keyword ban', () => {
  const ctx = context();
  ctx.narrative.recentExperience.push({
    seq: 1, id: 'dream-private-source', at: now - 60_000, sourceEventId: 'dream-private-event',
    author: 'character', kind: 'dream', text: '梦里照片上的颜色慢慢褪去了。', knownBy: ['character'], sourceIds: [],
  });
  const reflection = {
    ...turn(), psychology: { text: '还记得那个褪色的梦，但不知道它为什么出现。今天先把照片整理好。' },
  };
  const reflected = validateCharacterModelTurn(reflection, ctx);
  assert.equal(reflected.turn.psychology.understandings, undefined, 'reflecting or planning does not require storing a self belief');
  const self = {
    subject: '自己', kind: 'self', aspect: '谈论作品时的需要',
    text: '梦里照片褪色的原因我不知道。刚才听到这句短问，我才注意到自己希望对方先具体说说作品哪里不合适，再讨论投入值不值得。',
    conclusion: '谈到自己认真准备的作品时，我希望先听见具体意见，再讨论投入；这次的反应还不能说明其他场合也是如此。',
    evidence: [{ text: '这也值得你弄这么久？' }],
  };
  const result = validateCharacterModelTurn({ ...turn(), psychology: { text: self.text, understandings: [self] } }, ctx);
  assert.deepEqual(result.turn.psychology.understandings, [self], 'mentioning a dream does not invalidate a waking, independently grounded and limited self judgment');
});

test('understanding recall tools preserve actual passages and local times while hiding persistence fields', () => {
  const ctx = context();
  const raw = { subject: '用户', kind: 'person', at: now, text: '对方后来认真解释了看法，我稍微放下了防备。', passage: '对方后来认真解释了看法', originalChars: 30, truncated: false, seq: 123, source_ids: [hostId], path: '/PRIVATE_HOST/understanding.md' };
  ctx.trigger = { id: hostId, kind: 'tool_result', createdAt: now, body: { tool: 'search_understandings', args: { subject: '用户' }, status: 'succeeded', output: { entries: [raw], total: 1, hasMore: false, asOf: now, revision: 'PRIVATE_REVISION' } } };
  const projected = input(ctx), receipt = projected.trigger.body.output, encoded = JSON.stringify(receipt);
  assert.equal(receipt.entries[0].text, raw.text); assert.equal(receipt.entries[0].passage, raw.passage);
  assert.equal(receipt.entries[0].at, '2026-09-21 16:00:00');
  for (const hidden of ['PRIVATE_', hostId, 'source_ids', '"seq"', '"path"', '"revision"', '"asOf"']) assert.equal(encoded.includes(hidden), false);
  const read = validateCharacterModelTurn({ ...turn(), actions: [{ kind: 'tool', tool: 'read_understanding', args: { subject: '用户', passage: raw.passage, at: receipt.entries[0].at } }] }, ctx);
  assert.equal(read.decision.action!.args.at, String(now));
  assert.equal(read.decision.action!.args.passage, raw.passage);
});

test('large valid affect history fits the next prompt without losing current user input or exposing a JSON preview', () => {
  const ctx = context();
  ctx.state.affect = { updatedAt: now, episodes: Array.from({ length: 64 }, (_, i) => ({
    ...feeling({ topic: `不同事情${i}`, cause: '已经感知的缘由。'.repeat(60), feeling: '仍然在意但尚未解决。'.repeat(50), reason: '依据新的体验重新理解。'.repeat(50), intensity: (i + 1) / 64 }), updatedAt: now,
  })) };
  const prepared = prepareCharacterPrompt(ctx), projected = prepared.input;
  assert.ok(estimateContextTokens(prepared.prompt) <= resolveContextBudget().inputCapacityTokens);
  assert.equal(projected.trigger.body.text, ctx.trigger.body.text);
  assert.ok(Array.isArray(projected.state.affect.episodes));
  assert.ok(projected.state.affect.episodes.length > 0);
  assert.ok(projected.state.affect.episodes.length < 64);
  assert.ok(projected.state.affect.episodes.some((item: any) => item.topic === '不同事情63'), 'retain an intense relevant feeling');
  assert.ok(!JSON.stringify(projected).includes('"updatedAt"'));
});
