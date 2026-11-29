import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { cognitionSnapshot, selectCognition } from '../src/cognition-store.ts';
import { COGNITION_TOOLS, executeCognitionTool } from '../src/cognition-tools.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { executeTool } from '../src/tools.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const now = Date.parse('2026-09-23T04:00:00Z');
const persona = await loadPersona(fileURLToPath(new URL('../characters/linche.json', import.meta.url)));
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-cognition-content-'));
  cpSync(fileURLToPath(new URL('../cognition/linche', import.meta.url)), join(dir, 'cognition'), { recursive: true });
  const store = new Store(dir);
  store.set('config', { id: 'isolated-cognition-content', provider: 'demo', allowedTools: ['read_note', 'write_note'], allowedHosts: [] });
  store.set('persona', persona);
  store.set('state', createInitialState(persona, now));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const context = (): CharacterContext => ({
    instanceId: 'isolated-cognition-content', now, persona, state: store.state,
    trigger: { id: 'private-input', kind: 'user_message', body: { text: '想听听你的想法。' }, createdAt: now },
    memories: [], recentMessages: [], availableTools: [...COGNITION_TOOLS, 'read_note', 'write_note'],
    cognition: selectCognition(store, '', now),
    narrative: { mind: { focus: '留意自己的想法', location: '家里', intentions: [], updatedAt: now, drives: { curiosity: .4, shareDesire: .3, socialNeed: .3 } }, recentExperience: [], cast: [], sleeping: false },
  });
  return { store, dir, context };
}

test('every authored cognition document can actually be read without its frontmatter or file addresses reaching the character prompt', t => {
  const { store, context } = fixture(t);
  const snapshot = cognitionSnapshot(store, now);
  assert.deepEqual(snapshot.issues, []);
  assert.equal(snapshot.entries.length, 19, 'audit the complete current Linche package, not an abbreviated synthetic copy');
  assert.equal(snapshot.entries.filter(entry => entry.kind === 'detail').length, 12);
  const overview = prepareCharacterPrompt(context());
  assert.ok(!overview.prompt.includes('1999 年 7 月 23 日'), 'exact birthday remains progressively retrieved');
  for (const entry of snapshot.entries) {
    const result = executeCognitionTool(store, 'read_cognition', { id: entry.id, limit: '8000' }, now);
    assert.equal(result.status, 'succeeded', entry.title);
    assert.equal(result.output.entry.body, entry.body);
    assert.equal(result.output.hasMore, false);
    const ctx = context();
    ctx.trigger = { id: 'private-receipt', kind: 'tool_result', createdAt: now, body: { tool: 'read_cognition', args: { id: entry.id }, ...result } };
    const prepared = prepareCharacterPrompt(ctx);
    assert.ok(prepared.prompt.includes(entry.title), entry.title);
    if (entry.kind === 'detail') assert.ok(prepared.prompt.includes('性质：具体认识'), entry.title);
    for (const privateText of ['schemaVersion', 'parentId', 'recallCues', 'resident', 'origin', '性质：detail', ...snapshot.entries.flatMap(row => [row.id, row.path])]) {
      assert.ok(!prepared.prompt.includes(privateText), `${entry.title} leaked ${privateText}`);
    }
    assert.ok(!prepared.prompt.includes('这些文件是人物可以主动回想的自我认识'), 'package-external maintenance documentation is not loaded');
    assert.ok(!prepared.prompt.includes('林澈和澄湾属于创作内容'), 'package-external product documentation is not loaded');
  }
});

test('actual technical conversation and personal note contents remain literal while receipt bookkeeping stays private', async t => {
  const { store, dir, context } = fixture(t);
  const text = '我在研究用户体验与角色设计，笔记里用 schemaVersion 区分版本，detail 是列名；数据库索引编号是 6806fb1c-32d2-40e2-9a44-a0335817a15c。';
  const messageContext = context();
  messageContext.trigger.body.text = text;
  assert.ok(prepareCharacterPrompt(messageContext).prompt.includes(text), 'technical user quotations are not keyword-filtered');
  const workspace = join(dir, 'workspace');
  const written = await executeTool(workspace, store.config, 'private-write', 'write_note', { path: '学习笔记.md', content: text });
  assert.equal(written.status, 'succeeded');
  const read = await executeTool(workspace, store.config, 'private-read', 'read_note', { path: '学习笔记.md' });
  assert.equal(read.status, 'succeeded');
  const ctx = context();
  ctx.trigger = { id: 'private-note-receipt', kind: 'tool_result', createdAt: now, body: { tool: 'read_note', args: { path: '学习笔记.md' }, ...read } };
  const prepared = prepareCharacterPrompt(ctx);
  assert.ok(prepared.prompt.includes(text), 'personal note content retains its genuine technical meaning');
  assert.ok(prepared.prompt.includes('学习笔记.md'), 'the usable note name remains available');
  for (const hostText of [dir, 'private-note-receipt', 'private-read', 'executedAt', 'sha256']) assert.ok(!prepared.prompt.includes(hostText), hostText);
});
