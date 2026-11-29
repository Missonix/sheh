import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialState } from '../src/domain.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { renderCharacterContext } from '../src/character-context-render.ts';
import { estimateContextTokens, resolveContextBudget } from '../src/context-budget.ts';
import { contextAnchors, materialText } from '../src/context-orchestration.ts';
import { Store } from '../src/store.ts';
import { appendNovel, characterNarrativeContext } from '../src/narrative-store.ts';
import { acquireMessage } from '../src/message-awareness.ts';
import { commitConversation, prepareConversation } from '../src/conversation.ts';
import { applyWorkingContext } from '../src/working-context.ts';
import { syncWorkingMemory } from '../src/working-memory.ts';
import type { CharacterContext, NovelEntry } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';

const now = Date.parse('2026-09-23T08:00:00Z');
const persona: Persona = {
  id: 'HOST_PERSONA_SECRET', version: 1, name: '小澄', identity: '我在海边居住。', background: '喜欢观察海面的变化。',
  personality: ['愿意认真核实'], values: ['尊重彼此'], desires: ['把手边的小事做好'], timezone: 'Asia/Shanghai',
  sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: .1, arousal: .2, energy: .8 },
};
function budget(attentionTokens = 16_000) {
  return resolveContextBudget({ contextWindow: 120_000, outputReserveTokens: 8192, incomingReserveTokens: 1024, attentionTokens }, {});
}
function context(): CharacterContext {
  return {
    instanceId: 'HOST_INSTANCE_SECRET', persona: structuredClone(persona), now, state: createInitialState(persona, now),
    trigger: { id: 'HOST_CURRENT_EVENT', kind: 'user_message', createdAt: now, body: { text: '蓝鹭渡轮现在还有末班吗？' } },
    memories: [], recentMessages: [], availableTools: [], workingMemory: { revision: 53, briefs: [], budget: budget() },
    narrative: { sleeping: false, cast: [], recentExperience: [], mind: {
      focus: '留意眼前', intentions: [], location: '窗边', updatedAt: now,
      drives: { curiosity: .4, shareDesire: .3, socialNeed: .5 },
    } },
  };
}
function entry(id: string, text: string, at = now - 1000): NovelEntry {
  return { id, seq: 321, kind: 'perception', text, sourceEventId: `${id}-event`, sourceIds: [`${id}-source`],
    at, author: 'perception', knownBy: ['character'], details: { sense: 'sight' } };
}
function allowance(ctx: CharacterContext, tokens: number) { ctx.workingMemory!.budget = budget(Math.max(256, tokens)); }
function rendered(ctx: CharacterContext) { return renderCharacterContext(prepareCharacterPrompt(ctx).input).text; }

function continuedWorkingContext(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-activation-required-')), store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.set('config', { id: 'fixture', provider: 'demo', lifeEngine: 'narrative', lifeEnabled: true, clock: 'test', testNow: now,
    conversation: { enabled: true }, memoryConsolidation: { maxDailyCalls: 12 } });
  store.set('persona', persona); store.set('state', createInitialState(persona, now - 20_000));
  store.set('narrative_mind', context().narrative.mind);
  store.set('working_memory_budget_config', { contextWindow: 120_000, maxOutputTokens: 8192, incomingReserveTokens: 1024, attentionTokens: 256 });
  syncWorkingMemory(store, now - 20_000);
  const rootAt = now - 10_000, rootId = 'ongoing-root-input';
  const rootText = '我们还没核对完今晚渡轮的安排，不能把旧班表当成今天的确认。' + '最后的天气条件仍需要确认。'.repeat(20);
  store.db.prepare("INSERT INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES (?,?,'user_message',?,?,?,'unread')")
    .run(rootId, rootId, JSON.stringify({ text: rootText }), rootAt, rootAt);
  const messageId = Number(store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)")
    .run(rootId, rootText, rootAt, rootId).lastInsertRowid);
  store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,'awake','direct_read')")
    .run(rootId, messageId, rootAt);
  acquireMessage(store, rootId, rootAt + 1, `direct:${rootId}`);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(rootId);
  const first = context(); first.now = rootAt + 2; first.trigger = { id: rootId, kind: 'user_message', createdAt: rootAt, body: { text: rootText } };
  first.conversation = prepareConversation(store, first.trigger);
  commitConversation(store, first, { psychology: { text: '还要核对当天条件。' }, speech: [], actions: [], nextWakeMinutes: 15,
    conversation: { next: 'continue', focus: '核对渡轮当天安排', openPoints: ['还没有确认天气条件'], revisitAfterSeconds: 1 } }, 'previous-turn', rootAt + 2);
  const thoughtText = '我正在比较当天条件和旧时刻表，还没有得出能够出发的结论。' + '必须分清原先预想和真正得到的确认。'.repeat(30);
  const thoughtEvent = store.enqueue('wake', {}, 'previous-thought', now - 8000).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(thoughtEvent);
  appendNovel(store, { id: 'ongoing-last-thought', at: now - 8000, sourceEventId: thoughtEvent, kind: 'psychology', author: 'character', knownBy: ['character'], sourceIds: [], text: thoughtText });
  const row = store.db.prepare("SELECT id,body,created_at FROM events WHERE kind='conversation' ORDER BY rowid DESC LIMIT 1").get() as any;
  const ctx = context(); ctx.state = store.state;
  ctx.trigger = { id: row.id, kind: 'conversation', body: JSON.parse(row.body), createdAt: row.created_at };
  ctx.narrative = characterNarrativeContext(store, now); ctx.conversation = prepareConversation(store, ctx.trigger);
  applyWorkingContext(store, ctx);
  return { ctx, store, rootText, thoughtText, sourceIds: [`message-read:${rootId}`, 'ongoing-last-thought'] };
}

test('real prompt fitting keeps old applicable evidence ahead of freshly acquired incidental detail', () => {
  const ctx = context(), fixed = estimateContextTokens(rendered(ctx));
  const old = entry('old-ferry-source', '蓝鹭渡轮的末班规则写着：强风时会临时停航，需要当天核对，旧班表不能确定今天是否仍有末班。', now - 90 * 86400_000);
  const incidental = Array.from({ length: 15 }, (_, i) => entry(`new-incidental-${i}`, `路旁第${i}处的橘色灯罩落了一圈灰。` + '空杯摆在桌上，墙边还有一片干叶。'.repeat(5)));
  ctx.narrative.recentExperience = [old, ...incidental];
  allowance(ctx, fixed + 230);
  const before = structuredClone(ctx), prepared = prepareCharacterPrompt(ctx);
  assert.ok(prepared.materialSelection.experienceIds.includes(old.id));
  assert.ok(prepared.prompt.includes(old.text), 'applicable qualification is preserved as a whole, not just the headline');
  assert.ok(incidental.some(item => !prepared.materialSelection.experienceIds.includes(item.id)), 'the fixture genuinely applies capacity pressure');
  assert.ok(prepared.activation!.receipts.some(row => row.reasons.includes('current_input') && row.placement !== 'dormant'));
  assert.deepEqual(ctx, before, 'fitting never rewrites the actual records or character state');
});

test('a current message exceeding the soft attention allowance remains complete without manufacturing fatigue', () => {
  const ctx = context(), original = '请先核对完整的条件，不要漏掉最后的限制。'.repeat(80) + '最后补充：下雨时不要按旧方案行动。';
  ctx.trigger.body.text = original;
  allowance(ctx, 256);
  ctx.narrative.recentExperience = [entry('old-optional', '旧杯子放在窗台上。')];
  const before = structuredClone(ctx), prepared = prepareCharacterPrompt(ctx);
  assert.equal(prepared.input.trigger.body.text, original);
  assert.ok(prepared.prompt.includes(original));
  assert.ok(prepared.activation!.softOverflowTokens > 0);
  assert.equal(prepared.activation!.hardOverflowTokens, 0);
  assert.ok(!prepared.materialSelection.experienceIds.includes('old-optional'));
  assert.deepEqual(ctx, before);
  assert.doesNotMatch(renderCharacterContext(prepared.input).text, /容量已满|必须睡觉|能量降低|token|attentionTokens/);
});

test('activation receipts agree with the actual rendered records, including secondary whole-record fitting', () => {
  const ctx = context(), fixed = estimateContextTokens(rendered(ctx));
  ctx.narrative.recentExperience = Array.from({ length: 30 }, (_, index) => entry(`record-${index}`, `蓝鹭渡轮旁的记录片段${index}：` + '实地看过的灯罩颜色尚不能说明当天是否开船。'.repeat(3), now - (index + 1) * 86400_000));
  allowance(ctx, fixed + 380);
  const prepared = prepareCharacterPrompt(ctx), activation = prepared.activation!, material = renderCharacterContext(prepared.input).text;
  const selected = new Set(prepared.materialSelection.experienceIds);
  assert.ok(selected.size > 0 && selected.size < ctx.narrative.recentExperience.length);
  assert.equal(activation.receipts.filter(row => row.placement !== 'dormant').length, selected.size);
  assert.equal(activation.focus.length + activation.background.length, selected.size);
  assert.equal(activation.dormant.length, ctx.narrative.recentExperience.length - selected.size);
  for (const item of ctx.narrative.recentExperience) assert.equal(material.includes(item.text), selected.has(item.id), item.id);
  assert.equal(activation.totalTokens, estimateContextTokens(material));
  assert.deepEqual(new Set(activation.continuation.map(row => row.id)), new Set([...activation.focus, ...activation.background]));
  for (const omitted of activation.receipts.filter(row => row.placement === 'dormant')) {
    assert.ok(['attention_budget', 'hard_budget'].includes(omitted.reason), `omitted row must explain the actual omission: ${omitted.reason}`);
  }
});

test('fitting is repeatable and carried focus never rewrites natural input or emits host accounting', () => {
  const ctx = context(), fixed = estimateContextTokens(rendered(ctx));
  ctx.narrative.recentExperience = Array.from({ length: 12 }, (_, i) => entry(`HOST_RECEIPT_${i}`, `蓝鹭渡轮的候船区域，第${i}条亲见记录。` + '门边有一张尚未核对日期的告示。'.repeat(3)));
  allowance(ctx, fixed + 270);
  const first = prepareCharacterPrompt(ctx), second = prepareCharacterPrompt(ctx);
  assert.equal(first.prompt, second.prompt);
  assert.deepEqual(first.activation, second.activation);
  const carried = prepareCharacterPrompt({ ...ctx, activationPrevious: first.activation!.continuation });
  assert.equal(carried.prompt, first.prompt);
  const text = renderCharacterContext(carried.input).text;
  for (const host of ['HOST_PERSONA_SECRET', 'HOST_INSTANCE_SECRET', 'HOST_CURRENT_EVENT', 'HOST_RECEIPT_', 'activationPrevious', 'fixedTokens', 'hardInputTokens', 'selectedTokens', 'configurationId', 'sourceIds']) assert.ok(!text.includes(host), host);
  const code = '这是我写的原文代码：{"sourceIds":["message:90"],"selectedTokens":42}';
  ctx.trigger.body.text = code;
  assert.ok(prepareCharacterPrompt(ctx).prompt.includes(code), 'actual discussion of technology remains literal user content');
});

test('two distinct brief conclusions supported by the same experience remain separately addressable', () => {
  const ctx = context();
  ctx.workingMemory!.briefs = [
    { text: '蓝鹭渡轮的旧班表仍需要当天确认。', fromAt: now - 8000, throughAt: now - 1000, acquiredAt: now - 1000, sourceIds: ['shared-evidence'] },
    { text: '那次候船时发现，先核对天气会减少白跑一趟。', fromAt: now - 8000, throughAt: now - 1000, acquiredAt: now - 1000, sourceIds: ['shared-evidence'] },
  ];
  const prepared = prepareCharacterPrompt(ctx);
  assert.ok(prepared.prompt.includes(ctx.workingMemory!.briefs[0]!.text));
  assert.ok(prepared.prompt.includes(ctx.workingMemory!.briefs[1]!.text));
  const receipts = prepared.activation!.receipts.filter(row => row.id.startsWith('workspaceBriefs:'));
  assert.equal(receipts.length, 2);
  assert.equal(new Set(receipts.map(row => row.id)).size, 2);
});

test('source-backed brief identities remain stable when collection presentation order changes', () => {
  const ctx = context();
  ctx.workingMemory!.briefs = [
    { text: '蓝鹭渡轮的时刻表要核对当天是否更新。', fromAt: now - 8000, throughAt: now - 1000, acquiredAt: now - 1000, sourceIds: ['first-source'] },
    { text: '海边路线还应考虑临时停航的情况。', fromAt: now - 7000, throughAt: now - 500, acquiredAt: now - 500, sourceIds: ['second-source'] },
  ];
  const first = prepareCharacterPrompt(ctx);
  const reversed = structuredClone(ctx);
  reversed.workingMemory!.briefs.reverse();
  const second = prepareCharacterPrompt(reversed);
  const addresses = (prepared: typeof first) => Object.fromEntries(prepared.activation!.receipts.map(row => [row.version, row.id]));
  assert.deepEqual(addresses(second), addresses(first), 'a stored source must not receive a new identity merely because the collector reordered it');
});

test('anchor collection ranks natural content and does not inspect opaque envelopes', () => {
  const actual = { text: '蓝鹭渡轮还开吗？', id: 'ENGINEERING_SHOULD_NOT_RANK', sourceIds: ['SECRET_TOPIC'] };
  assert.equal(materialText(actual), actual.text);
  assert.equal(contextAnchors({ trigger: { kind: 'user_message', body: { text: 'obsolete wrapper', receivedMessages: [actual] } }, mind: { intentions: [], focus: '', location: '' } }).currentInput, actual.text);
});

test('a known tool result competes on its actual returned content rather than its generic completion headline', () => {
  const ctx = context(), fixed = estimateContextTokens(rendered(ctx));
  const fact = '蓝鹭渡轮的说明写着：遇大风可能停航，出发前先确认当天通知。';
  const result: NovelEntry = { ...entry('known-result', '读取完成。', now - 86400_000), kind: 'tool_result', details: {
    tool: 'read_note', status: 'succeeded', args: { path: 'ferry-notice.md' }, output: { path: 'ferry-notice.md', content: fact },
  } };
  const newDetails = Array.from({ length: 20 }, (_, i) => entry(`new-detail-${i}`, `窗边第${i}片落叶的边缘有点卷起来了。` + '杯子留着一圈浅浅的水痕。'.repeat(4)));
  ctx.narrative.recentExperience = [result, ...newDetails];
  allowance(ctx, fixed + 180);
  const prepared = prepareCharacterPrompt(ctx);
  assert.ok(prepared.materialSelection.experienceIds.includes(result.id), 'the only known relevant result must not lose to fresh unrelated scenery');
  assert.ok(prepared.prompt.includes(fact));
});

test('a tool payload dropped by the character boundary cannot compete as if it were known evidence', () => {
  const ctx = context();
  ctx.trigger.body.text = '渡轮';
  const fixed = estimateContextTokens(rendered(ctx));
  const visible = entry('actually-known', '渡轮可能因为大风暂时停航。', now - 86400_000);
  const hidden: NovelEntry = { ...entry('unprojected-payload', '读取完成。'), kind: 'tool_result', details: {
    tool: 'unsupported_legacy_tool', status: 'succeeded', output: { text: '渡轮', content: 'HIDDEN_UNPROJECTED_PAYLOAD' },
  } };
  ctx.narrative.recentExperience = [visible, hidden];
  const unrestricted = prepareCharacterPrompt(ctx);
  assert.equal(unrestricted.activation!.receipts.filter(row => row.reasons.includes('current_input')).length, 1,
    'only the actually visible ferry fact may match the current question');
  // A full rendered record includes provenance and a section label. Guarantee
  // either single record fits, while the pair cannot both fit this allowance.
  const costs = unrestricted.activation!.receipts.map(row => row.tokens);
  assert.equal(costs.length, 2);
  allowance(ctx, fixed + Math.max(...costs));
  const prepared = prepareCharacterPrompt(ctx);
  assert.ok(!prepared.prompt.includes('HIDDEN_UNPROJECTED_PAYLOAD'));
  assert.ok(prepared.materialSelection.experienceIds.includes(visible.id), 'the unseen payload must not outrank the actual visible ferry fact');
});

test('final accounting is recalculated if a legacy oversized field is recovered by a partial view', () => {
  const ctx = context();
  ctx.persona.identity = '始终记得的一段个人背景。'.repeat(1800);
  ctx.workingMemory!.budget = resolveContextBudget({ contextWindow: 32768, outputReserveTokens: 8192, incomingReserveTokens: 1024, attentionTokens: 16_000 }, {});
  const prepared = prepareCharacterPrompt(ctx), actual = estimateContextTokens(renderCharacterContext(prepared.input).text);
  assert.equal(prepared.activation!.totalTokens, actual, 'receipt describes the final readable prompt, not the failed first estimate');
  assert.equal(prepared.activation!.requiredTokens, actual, 'with no optional records, all remaining material is the final mandatory text');
  assert.equal(prepared.activation!.hardOverflowTokens, 0, 'a successfully returned fitting result cannot still claim hard overflow');
});

test('real working-context assembly carries required continuation roots and the last unfinished thought through tiny soft fitting', t => {
  const { ctx, store, sourceIds, rootText, thoughtText } = continuedWorkingContext(t);
  assert.equal(ctx.workingMemory!.budget!.attentionTokens, 256);
  for (const id of sourceIds) assert.ok(ctx.workingMemory!.requiredSourceIds!.includes(id), `missing upstream required receipt: ${id}`);
  const prepared = prepareCharacterPrompt(ctx);
  for (const id of sourceIds) assert.ok(prepared.materialSelection.experienceIds.includes(id), `lost mandatory continuation material: ${id}`);
  assert.ok(prepared.prompt.includes(rootText)); assert.ok(prepared.prompt.includes(thoughtText));
  assert.ok(prepared.activation!.softOverflowTokens > 0);
  assert.equal(prepared.activation!.hardOverflowTokens, 0);
  assert.equal(prepared.activation!.receipts.filter(row => row.reasons.includes('required') && row.placement !== 'dormant').length, 2);
  assert.doesNotMatch(JSON.stringify(prepared.input), /requiredContextSources|requiredSourceIds|ongoing-root-input|ongoing-last-thought/);
  assert.equal(Number(store.db.prepare('SELECT count(*) AS n FROM character_calls').get()!.n), 0);
});

test('a required continuation that cannot fit the actual model allowance fails explicitly instead of dropping or clipping its source', t => {
  const { ctx, store, rootText, thoughtText } = continuedWorkingContext(t), prepared = prepareCharacterPrompt(ctx);
  const protocol = estimateContextTokens(prepared.sections.filter(section => section.id === 'rules').map(section => prepared.prompt.slice(section.start, section.end)).join(''));
  const hardMaterial = Math.max(256, Math.floor(prepared.activation!.requiredTokens / 2));
  ctx.workingMemory!.budget = resolveContextBudget({ contextWindow: protocol + 8192 + 1024 + hardMaterial,
    protocolTokens: protocol, outputReserveTokens: 8192, incomingReserveTokens: 1024, attentionTokens: 256 }, {});
  const before = structuredClone(ctx);
  assert.throws(() => prepareCharacterPrompt(ctx), /Current character input exceeds the model token budget/);
  assert.deepEqual(ctx, before);
  const history = (store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all() as any[]).map(row => JSON.parse(row.body).text);
  assert.ok(history.includes(rootText)); assert.ok(history.includes(thoughtText));
  assert.equal(Number(store.db.prepare('SELECT count(*) AS n FROM character_calls').get()!.n), 0);
});

test('hidden output of the current unsupported tool is not a current-input retrieval anchor', () => {
  const ctx = context();
  ctx.trigger = { id: 'unsupported-result', kind: 'tool_result', createdAt: now, body: {
    tool: 'unsupported_legacy_tool', status: 'succeeded', actionId: 'PRIVATE_TOOL_ACTION', output: { text: '蓝鹭渡轮', content: 'PRIVATE_TOOL_OUTPUT' },
  } };
  ctx.narrative.recentExperience = [entry('known-prior-ferry', '蓝鹭渡轮的末班通知还需要当天核对。')];
  const prepared = prepareCharacterPrompt(ctx);
  assert.doesNotMatch(renderCharacterContext(prepared.input).text, /PRIVATE_TOOL_ACTION|PRIVATE_TOOL_OUTPUT/);
  assert.equal(prepared.input.trigger.body.output, undefined);
  assert.ok(prepared.activation!.receipts.every(row => !row.reasons.includes('current_input')), 'invisible payload text is not a current perception');
});
