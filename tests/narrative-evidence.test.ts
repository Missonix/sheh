import { estimateContextTokens, resolveContextBudget } from '../src/context-budget.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { boundedEvidence, migrateNarrative } from '../src/narrative-runtime.ts';
import { buildCharacterPrompt, prepareCharacterPrompt, validateCharacterTurn } from '../src/character-narrative.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { novelEntries } from '../src/narrative-store.ts';
import type { CharacterContext, NovelEntry } from '../src/narrative-types.ts';

const now = Date.parse('2026-09-11T02:00:00Z');
const persona = await loadPersona(resolve('characters/linche.json'));
const context = (): CharacterContext => ({ instanceId: 'evidence', now, persona, state: createInitialState(persona, now),
  trigger: { id: 'current-input', kind: 'user_message', body: { text: '今天怎么样？' }, createdAt: now },
  memories: [], recentMessages: [], availableTools: ['read_note', 'write_note'],
  narrative: { mind: { focus: '想听听用户最近的事', location: '家中', intentions: ['整理照片'], updatedAt: now, drives: { curiosity: 0.5, shareDesire: 0.5, socialNeed: 0.5 } }, recentExperience: [], cast: [], sleeping: false } });

test('evidence previews honor their actual JSON byte budget including escaped and multibyte text', () => {
  for (const content of ['\\'.repeat(50_000), '\n'.repeat(50_000), '\u0001'.repeat(50_000), '海边🙂'.repeat(20_000)]) {
    const source = { content, path: 'note.md' };
    for (const budget of [128, 1000, 8000, 12_000]) {
      const bounded = boundedEvidence(source, budget) as any;
      assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= budget);
      assert.equal(bounded.truncated, true);
      assert.equal(bounded.originalBytes, Buffer.byteLength(JSON.stringify(source)));
      assert.ok(JSON.stringify(source).startsWith(bounded.preview));
      assert.equal(source.content, content);
    }
  }
  const small = { status: 'succeeded', content: '短回执' };
  assert.deepEqual(boundedEvidence(small, 1000), small);
});

test('a large valid read receipt commits completely even though the novel uses a short preview', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-narrative-evidence-'));
  const kernel = new Kernel(root);
  t.after(async () => { kernel.close(); await rm(root, { recursive: true, force: true }); });
  await kernel.init({ id: 'reader', personaPath: resolve('characters/linche.json'), provider: 'demo', clock: 'test' });
  const store = kernel.store('reader');
  const original = '\\'.repeat(50_000);
  await writeFile(join(store.dir, 'workspace', 'large-escaped.txt'), original);
  const source = store.enqueue('wake', { reason: 'test real receipt' }, 'receipt-source', kernel.now(store));
  store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,created_at) VALUES ('read-large',?,'read_note',?,?)").run(source.eventId, JSON.stringify({ path: 'large-escaped.txt' }), kernel.now(store));
  await kernel.processAction(store, kernel.now(store));
  const action = store.db.prepare("SELECT status,result FROM actions WHERE id='read-large'").get() as any;
  assert.equal(action.status, 'succeeded'); assert.equal(JSON.parse(action.result).content, original);
  const event = store.db.prepare("SELECT id,body FROM events WHERE kind='tool_result'").get() as any;
  assert.equal(JSON.parse(event.body).output.content, original);
  const entry = novelEntries(store).find(entry => entry.kind === 'tool_result')!;
  assert.ok(Buffer.byteLength(JSON.stringify(entry.details)) <= 12_000);
  assert.equal((entry.details!.output as any).truncated, true);
  assert.deepEqual(entry.details!.fullRecord, { actionId: 'read-large', eventId: event.id });
  await writeFile(join(store.dir, 'workspace', 'large-escaped.txt'), 'changed after execution');
  await kernel.processAction(store, kernel.now(store));
  assert.equal((store.db.prepare("SELECT count(*) n FROM events WHERE kind='tool_result'").get() as any).n, 1);
  assert.equal(JSON.parse((store.db.prepare("SELECT result FROM actions WHERE id='read-large'").get() as any).result).content, original);
});

test('a highly escaped but valid tool request cannot be rejected by the novel presentation limit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-narrative-request-evidence-')); const kernel = new Kernel(root);
  t.after(async () => { kernel.close(); await rm(root, { recursive: true, force: true }); });
  await kernel.init({ id: 'writer', personaPath: resolve('characters/linche.json'), provider: 'demo', clock: 'test' });
  const store = kernel.store('writer'); migrateNarrative(store, kernel.now(store));
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  const original = '\u0001'.repeat(19_000);
  kernel.narrativeProviders.set('writer', {
    async narrate() { throw new Error('No narrative model needed for this user request'); },
    async perceive() { throw new Error('No perception model needed for this user request'); },
    async decideCharacter(context) { return validateCharacterTurn({ psychology: { text: '准备写入测试文本，等真实回执后再确认。' }, speech: [], actions: [{ kind: 'tool', tool: 'write_note', args: { path: 'escaped.txt', content: original } }], nextWakeMinutes: 60 }, context); },
  });
  await kernel.dispatch('send', { id: 'writer', text: '演示写入测试文本', key: 'large-request' });
  await kernel.tickInstance('writer');
  const action = store.db.prepare('SELECT id,status,args FROM actions').get() as any;
  assert.ok(action); assert.equal(action.status, 'requested'); assert.equal(JSON.parse(action.args).content, original);
  const request = novelEntries(store).find(entry => entry.kind === 'tool_request')!;
  assert.equal((request.details!.args as any).truncated, true);
  assert.equal(request.details!.actionId, action.id);
  assert.ok(Buffer.byteLength(JSON.stringify(request.details)) < 12_000);
  await kernel.processAction(store, kernel.now(store));
  assert.equal((store.db.prepare('SELECT status FROM actions WHERE id=?').get(action.id) as any).status, 'succeeded');
});

test('whole character prompt fits its model token budget while preserving the current user input verbatim', () => {
  const ctx = context(); const message = '\u0001'.repeat(7900) + '这是当前用户最后一句。';
  ctx.trigger.body.text = message;
  ctx.narrative.recentExperience = Array.from({ length: 100 }, (_, index): NovelEntry => ({ seq: index + 1, id: `entry-${index}`, at: now - (100 - index) * 1000, author: 'character', kind: 'psychology', text: `old-${index}:` + '回想过去的事情。'.repeat(200), actorId: 'character', knownBy: ['character'], sourceEventId: `past-${index}`, sourceIds: [] }));
  ctx.recentMessages = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, batchId: `batch-${index}`, ordinal: 0, direction: 'in', text: '以前聊过的话。'.repeat(500), createdAt: now - (25 - index) * 1000, sourceEventId: `message-${index}`, proactive: false }));
  ctx.memories = Array.from({ length: 40 }, (_, index) => ({ id: `memory-${index}`, key: `past.${index}`, kind: 'experience', content: '以前经历过的事情。'.repeat(100), confidence: 1, sourceEventId: `past-${index}`, createdAt: now - index * 1000 }));
  ctx.narrative.cast = Array.from({ length: 40 }, (_, index) => ({ id: `npc_${index}`, name: `路人${index}`, description: '已观察到的衣着。'.repeat(50) }));
  const before = JSON.stringify(ctx);
  const prompt = buildCharacterPrompt(ctx); const data = prepareCharacterPrompt(ctx).input;
  assert.ok(estimateContextTokens(prompt) <= resolveContextBudget().inputCapacityTokens);
  assert.equal(data.trigger.body.text, message);
  assert.ok(data.recentExperience.length<ctx.narrative.recentExperience.length);
  assert.equal(data.contextWindow.omitted,undefined,'host budget bookkeeping is not role experience');
  assert.equal(JSON.stringify(ctx), before, 'context fitting never rewrites persisted/shared input objects');
  const remaining = data.recentExperience.map((entry: any) => entry.text);
  if (remaining.length) assert.match(remaining.at(-1), /^old-99:/, 'oldest experiences are omitted before the newest');
});

test('oversized tool trigger keeps a typed partial body while original identifiers remain host-only', () => {
  const ctx = context();
  ctx.trigger = { id: 'receipt-event', kind: 'tool_result', createdAt: now, body: { tool: 'read_note', actionId: 'read-action', args: { path: 'large.txt' }, status: 'succeeded', output: { content: '\\'.repeat(64_000) } } };
  const prompt = buildCharacterPrompt(ctx); const data = prepareCharacterPrompt(ctx).input;
  assert.ok(estimateContextTokens(prompt) <= resolveContextBudget().inputCapacityTokens);
  assert.equal(data.trigger.body.output.truncated, true);
  assert.equal(data.trigger.body.status, 'succeeded');
  assert.ok(data.trigger.body.output.content.length>0);
  assert.ok((ctx.trigger.body.output as any).content.startsWith(data.trigger.body.output.content));
  assert.equal(data.trigger.body.actionId,undefined);
  assert.equal(data.trigger.body.fullRecord,undefined);
  assert.doesNotMatch(prompt,/read-action|receipt-event/);
  assert.equal(ctx.trigger.body.actionId,'read-action');assert.equal(ctx.trigger.id,'receipt-event');
  assert.equal((ctx.trigger.body.output as any).content.length, 64_000);
});

test('unusually large persona and intentions cannot make every later model call fail for prompt size', () => {
  const ctx = context();
  ctx.persona = { ...persona, personality: Array.from({ length: 30 }, () => '性'.repeat(1200)), values: Array.from({ length: 30 }, () => '值'.repeat(1200)), desires: Array.from({ length: 30 }, () => '愿'.repeat(1200)) };
  ctx.narrative.mind.intentions = Array.from({ length: 20 }, () => '打算慢慢考虑这件事'.repeat(90));
  ctx.trigger.body.text = '\u0001'.repeat(7900) + '今天的用户消息';
  const prompt = buildCharacterPrompt(ctx); const data = prepareCharacterPrompt(ctx).input;
  assert.ok(estimateContextTokens(prompt) <= resolveContextBudget().inputCapacityTokens);
  assert.equal(data.trigger.body.text, ctx.trigger.body.text);
  assert.equal(data.persona.truncated, true);
  assert.ok(data.persona.personality.length>0);
  assert.ok(data.persona.personality[0].length>0);
  assert.equal(data.persona.preview,undefined);
});

test('the current observation stays in the trigger even if old first-person history is omitted', () => {
  const ctx = context();
  ctx.trigger = { id: 'observation-now', kind: 'observation', createdAt: now, body: { observations: [{ id: 'perceived-now', text: '有人轻轻拍了拍肩膀。', sense: 'touch' }] } };
  const data = prepareCharacterPrompt(ctx).input;
  assert.equal(data.trigger.body.observations[0].id,undefined);
  assert.equal(ctx.trigger.body.observations instanceof Array&&ctx.trigger.body.observations[0].id,'perceived-now');
  assert.equal(data.trigger.body.observations[0].text, '有人轻轻拍了拍肩膀。');
});

test('large pinned reminder selections retain complete state counts without overflowing the prompt', () => {
  const ctx = context(); ctx.trigger.body.text = '取消全部提醒';
  const targets = Array.from({ length: 1000 }, (_, index) => ({ id: `reminder-${String(index).padStart(5, '0')}-aaaaaaaa-bbbb-cccc-dddd`, dueAt: now + index, status: index === 500 ? 'delivered' : 'pending' }));
  ctx.trigger.body.reminderCancellationIds = targets.map(target => target.id); ctx.trigger.body.reminderCancellationTargets = targets;
  const prompt = buildCharacterPrompt(ctx); const data = prepareCharacterPrompt(ctx).input;
  assert.ok(estimateContextTokens(prompt) <= resolveContextBudget().inputCapacityTokens);
  assert.deepEqual(data.trigger.body.reminderCancellationOverview, { selectedCount: 1000, statusCounts: { pending: 999, delivered: 1 } });
  assert.equal(data.trigger.body.reminderCancellationTargets.truncated, true);
  assert.ok(data.trigger.body.reminderCancellationTargets.items.length>0);
  assert.equal(data.trigger.body.reminderCancellationTargets.preview,undefined);
  assert.ok(data.trigger.body.reminderCancellationTargets.items.every((item:any)=>item.id===undefined));
  assert.equal(ctx.trigger.body.reminderCancellationTargets, targets);
});

test('unknown reminder fields are named without including their values', () => {
  const ctx = context(); const secret = 'do-not-include-this-value';
  assert.throws(() => validateCharacterTurn({ psychology: { text: '测试提醒格式。' }, speech: [{ to: 'user', text: '收到。' }], actions: [{ kind: 'reminder', action: 'schedule', reason: '测试', deliveryText: '时间到了', dueAt: secret }], nextWakeMinutes: 3 }, ctx), error => {
    assert.match((error as Error).message, /unknown field \(dueAt\)/);
    assert.ok(!(error as Error).message.includes(secret)); return true;
  });
  assert.match(buildCharacterPrompt(ctx), /不把请求里的 dueAt、delaySeconds、requestText 复制成动作字段/);
});
