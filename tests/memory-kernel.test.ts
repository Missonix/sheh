import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { listMemoryItems, memoryEvidence, ingestMemoryCandidates } from '../src/memory-store.ts';
import { buildCharacterPrompt, validateCharacterTurn } from '../src/character-narrative.ts';
import type { CharacterContext, NarrativeProvider } from '../src/narrative-types.ts';

async function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-memory-kernel-'));
  const kernel = new Kernel(root);
  await kernel.init({ id: 'alice', personaPath: resolve('characters/linche.json'), provider: 'demo', clock: 'test' });
  const store = kernel.store('alice'), now = kernel.now(store);
  migrateNarrative(store, now);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  store.set('next_wake_at', now + 7_200_000);
  store.set('next_narrative_at', now + 7_200_000);
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  const provider = (decideCharacter: NarrativeProvider['decideCharacter']): NarrativeProvider => ({
    narrate: async () => { throw Error('No world generation expected'); },
    perceive: async () => { throw Error('No perception expected'); }, decideCharacter,
  });
  return { kernel, store, now, provider };
}

test('character candidates enter recent memory and next actual prompt captures their bounded selection', async t => {
  const { kernel, store, provider } = await fixture(t);
  let calls = 0, promptAtInference = '';
  kernel.narrativeProviders.set('alice', provider(async context => {
    calls++;
    promptAtInference = buildCharacterPrompt(context);
    assert.ok(context.availableTools.includes('search_experiences'));
    if (calls === 2) {
      const recalled = context.memoryContext?.recent[0], original = listMemoryItems(store)[0];
      assert.equal(original.content, '用户最近开始练吉他。', 'time projection does not rewrite the persisted candidate');
      assert.equal(original.temporal, undefined);
      assert.match(recalled!.content, /^用户最近〔历史描述，具体所指时间待核验；见原始来源时间〕开始练吉他。$/);
      assert.equal(recalled!.temporal?.status, 'needs_verification', 'recently has no invented exact start date');
      assert.deepEqual(recalled!.sourceIds, original.sourceIds);
      assert.deepEqual(recalled!.temporal?.sourceTimes, [new Date(original.occurredAt).toLocaleString('sv-SE', { timeZone: store.persona.timezone, hour12: false })]);
      assert.match(recalled!.temporal!.note, /不得按整理时间或当前时间重新起算/);
    }
    return validateCharacterTurn({ psychology: { text: '这件事可以下次接着聊。', ...(calls === 1 ? { memories: [{ key: 'user.guitar', kind: 'user_fact' as const, content: '用户最近开始练吉他。', confidence: .9 }] } : {}) }, speech: [{ to: 'user', text: '最近在练哪一首？' }], actions: [], nextWakeMinutes: 120 }, context);
  }));
  await kernel.dispatch('send', { id: 'alice', text: '我最近开始练吉他。' });
  await kernel.tickInstance('alice');
  assert.equal(listMemoryItems(store)[0].layer, 'recent');
  assert.equal(store.memories().length, 0, 'new candidate is not written straight into permanent legacy memory');
  await kernel.dispatch('send', { id: 'alice', text: '我在练晴天。' });
  await kernel.tickInstance('alice');
  const snapshot = await kernel.dispatch('memory_snapshot', { id: 'alice' }) as any;
  const captured = await kernel.dispatch('memory_context', { id: 'alice', runId: snapshot.contexts[0].runId }) as any;
  assert.equal(captured.status, 'completed');
  assert.equal(captured.prompt,promptAtInference,'the audit matches the input for the second inference');
  assert.deepEqual(captured.selection.recent.map((item: any) => item.key), ['user.guitar']);
  assert.equal(captured.selection.recent[0].temporal.status, 'needs_verification');
  assert.match(captured.selection.recent[0].content, /开始练吉他。$/);
  assert.equal(listMemoryItems(store)[0].content, '用户最近开始练吉他。');
  assert.deepEqual(captured.input.memories, [], 'the same selected memories are not injected twice');
});

test('role retrieves old first-person history through real tool receipts without copying private world or creating fresh evidence', async t => {
  const { kernel, store, now, provider } = await fixture(t);
  appendNovel(store, { id: 'old-print', at: now - 10 * 86_400_000, sourceEventId: 'old', author: 'character', kind: 'psychology', text: '印刷延期以后，我找另一家店做了样张。', knownBy: ['character'], sourceIds: [] });
  appendNovel(store, { id: 'hidden-print', at: now - 10 * 86_400_000, sourceEventId: 'hidden', author: 'narrator', actorId: 'npc_printer', kind: 'npc_thought', text: '印刷店老板隐瞒的秘密。', knownBy: ['npc_printer'], sourceIds: [] });
  let calls = 0;
  kernel.narrativeProviders.set('alice', provider(async (context: CharacterContext) => {
    calls++;
    if (calls === 2) {
      assert.equal(context.trigger.kind, 'tool_result');
      const output = context.trigger.body.output as any;
      assert.ok(output.entries.some((entry: any) => entry.id === 'old-print'));
      const originalAt = now - 10 * 86_400_000;
      assert.equal(output.entries.find((entry: any) => entry.id === 'old-print').at, originalAt);
      assert.equal(output.time_reference.sourceTimes['old-print'], new Date(originalAt).toLocaleString('sv-SE', { timeZone: store.persona.timezone, hour12: false }));
      assert.notEqual(output.time_reference.sourceTimes['old-print'], output.time_reference.recalledAt, 'search time never becomes the recalled event time');
      assert.ok(!JSON.stringify(output).includes('秘密'));
    }
    return validateCharacterTurn({ psychology: { text: calls === 1 ? '需要回想上次的处理办法。' : '原来当时联系了另一家店。' }, speech: calls === 1 ? [] : [{ to: 'user', text: '我找另一家店先做了样张。' }], actions: calls === 1 ? [{ kind: 'tool', tool: 'search_experiences', args: { query: '印刷延期', limit: '3' } }] : [], nextWakeMinutes: 120 }, context);
  }));
  await kernel.dispatch('send', { id: 'alice', text: '上次印刷延期你怎么解决的？' });
  await kernel.tickInstance('alice');
  await kernel.tickInstance('alice');
  await kernel.tickInstance('alice');
  assert.equal(calls, 2);
  assert.equal(store.db.prepare('SELECT status FROM actions').get()!.status, 'succeeded');
  assert.equal(store.messages().filter(message => message.direction === 'out').length, 1);
  assert.ok(!memoryEvidence(store, now).some(entry => entry.kind === 'tool_result'));
});

test('a pending background model does not delay chat or consume its one-call budget', async t => {
  const { kernel, store, now, provider } = await fixture(t);
  store.set('config', { ...store.config, maxDailyCalls: 1, memoryConsolidation: { minEvents: 1 } });
  appendNovel(store, { id: 'experience', at: now, sourceEventId: 'old', author: 'character', kind: 'psychology', text: '我发现先检查样张更稳妥。', knownBy: ['character'], sourceIds: [] });
  let started!: () => void, release!: (value: any) => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  kernel.memoryProviders.set('alice', { consolidateMemory: async () => { started(); return new Promise(resolve => { release = resolve; }); } });
  kernel.narrativeProviders.set('alice', provider(async context => validateCharacterTurn({ psychology: { text: '先回应眼前的人。' }, speech: [{ to: 'user', text: '我在，怎么了？' }], actions: [], nextWakeMinutes: 120 }, context)));
  const background = kernel.tickMemoryMaintenance();
  await entered;
  await kernel.dispatch('send', { id: 'alice', text: '在吗？' });
  await kernel.tickInstance('alice');
  assert.equal(store.messages().filter(message => message.direction === 'out').length, 1);
  const afterChat = store.state;
  release({ decision: { summary: '暂不保留新的长期条目。', changes: [] } });
  await background;
  assert.deepEqual(store.state, afterChat);
  assert.equal(store.db.prepare("SELECT status FROM memory_jobs").get()!.status, 'done');
  const budget = (await kernel.dispatch('diagnostics', { id: 'alice' }) as any).detail.budget;
  assert.equal(budget.used, 1);
});

test('restoring a memory version invalidates an in-flight character reply without resetting emotions or history', async t => {
  const { kernel, store, now, provider } = await fixture(t);
  const sent = await kernel.dispatch('send', { id: 'alice', text: '最近在练吉他。' }) as any;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(sent.eventId);
  const trigger = { id: sent.eventId, kind: 'user_message' as const, body: { text: '最近在练吉他。' }, createdAt: now };
  ingestMemoryCandidates(store, [{ key: 'guitar', kind: 'user_fact', content: '最近在练吉他。', confidence: .9 }], trigger, now);
  const first = listMemoryItems(store)[0].revision;
  ingestMemoryCandidates(store, [{ key: 'guitar', kind: 'user_fact', content: '练吉他的细节发生变化。', confidence: .8 }], trigger, now);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  kernel.narrativeProviders.set('alice', provider(async context => {
    entered(); await new Promise<void>(resolve => { release = resolve; });
    return validateCharacterTurn({ psychology: { text: '过时回复不能提交。' }, speech: [{ to: 'user', text: '过时回复。' }], actions: [], nextWakeMinutes: 120 }, context);
  }));
  await kernel.dispatch('send', { id: 'alice', text: '你还记得吗？' });
  const work = kernel.tickInstance('alice'); await started;
  const before = store.state;
  await kernel.dispatch('memory_restore', { id: 'alice', key: 'guitar', revision: first });
  assert.deepEqual(store.state.emotion, before.emotion);
  release(); await work;
  assert.equal(store.messages().filter(message => message.direction === 'out').length, 0);
  assert.equal(listMemoryItems(store)[0].content, '最近在练吉他。');
  assert.equal(store.db.prepare("SELECT status FROM runs WHERE purpose='character'").get()!.status, 'stale');
});
