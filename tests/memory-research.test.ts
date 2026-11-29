import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { migrateMemories, listMemoryItems, suppressMemory } from '../src/memory-store.ts';
import { runMemoryMaintenance as maintainMemory } from '../src/memory-runtime.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { memoryCallsToday } from '../src/memory-research.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import type { MemoryProvider, MemoryConsolidationContext, MemoryConsolidationResult } from '../src/memory-types.ts';

// These fixtures exercise the heavy worker's transaction/retry protocol.
// Physiology and the light/deep dispatch boundary are tested in memory-sleep.test.ts.
let sleepAttempt=0;
async function runMemoryMaintenance(...args:Parameters<typeof maintainMemory>):Promise<void>{
  const [store,,clock=Date.now]=args,at=clock();
  commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'测试深睡巩固。'},'fixture-sleep',`fixture-sleep-${++sleepAttempt}`,at-60*60_000);
  assert.equal(sleepSnapshot(store,at).stage,'deep');
  await maintainMemory(...args);
}

const NOW = Date.UTC(2026, 8, 20, 2), DAY = 86_400_000;
function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-memory-research-'));
  const store = new Store(join(root, 'instance'));
  store.set('config', { id: 'fixture', paused: false, provider: 'demo', clock: 'test', testNow: NOW, maxDailyCalls: 80, memoryConsolidation: { maxDailyCalls: 12 } });
  store.set('persona', JSON.parse(readFileSync(new URL('../characters/linche.json', import.meta.url), 'utf8')));
  store.set('state', { version: 1, updatedAt: NOW, emotion: { valence: 0.2, arousal: 0.4, energy: 0.8 }, relationship: { trust: 0.3, familiarity: 0.1, affinity: 0.2 }, goals: [] });
  migrateMemories(store, NOW);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, root };
}
function input(store: Store, id: string, text = '我难过的时候，希望你先听我说，不用急着给建议。') {
  const { eventId } = store.enqueue('user_message', { text }, id, NOW);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(id, text, NOW, eventId);
  appendNovel(store, { id, at: NOW, sourceEventId: eventId, author: 'user', kind: 'user_message', text, knownBy: ['character', 'user'], sourceIds: [] });
}
function proposal(ctx: MemoryConsolidationContext, core = false): MemoryConsolidationResult {
  return { decision: { summary: '整理用户明确表达的沟通偏好。', changes: [{ operation: 'upsert', key: 'user.listening', layer: 'long', kind: 'user_fact',
    content: '用户明确说难过时希望先被倾听。', reason: '保留具体情境，避免泛化为永远不要建议。', sourceIds: [ctx.evidence[0].id], confidence: 1,
    retention: 'stable', validUntil: null, ...(core ? { core: true, topic: '沟通偏好', recallCue: '用户表达难过、想倾诉时' } : {}) }] }, usage: { inputTokens: 20, outputTokens: 10, model: 'fixture' } };
}
const job = (store: Store) => store.db.prepare('SELECT * FROM memory_jobs ORDER BY rowid DESC LIMIT 1').get() as any;

test('background can read evidence past 8000 characters and commit the exact inspected segment', async t => {
  const { store } = fixture(t); const prefix = '普通的经过。'.repeat(1700);
  input(store, 'long-history', prefix + '后来我搬到了青岛。');
  const before = structuredClone(store.state);
  const provider: MemoryProvider = { supportsMemoryResearch: true, consolidateMemory: async (context, research) => {
    assert.ok(research);
    await research.call('consolidation', async () => ({ usage: { inputTokens: 10 } }));
    const found = research.lookup({ tool: 'search_experiences', args: { query: '青岛' } }) as any;
    assert.equal(found.entries.length, 1); assert.ok(found.entries[0].offset > 8000);
    assert.match(found.entries[0].text, /搬到了青岛/);
    const read = research.lookup({ tool: 'read_experience', args: { id: found.entries[0].id, offset: prefix.length, limit: 100 } }) as any;
    assert.match(read.entries[0].text, /搬到了青岛/);
    await research.call('consolidation', async () => ({ usage: { inputTokens: 10 } }));
    const answer = proposal(context); answer.decision.changes[0].content = '用户说后来搬到了青岛。';
    return answer;
  } };
  await runMemoryMaintenance(store, provider, () => NOW, () => false, true);
  assert.equal(job(store).status, 'done', job(store).error);
  assert.match(listMemoryItems(store)[0].content, /青岛/);
  assert.equal(memoryCallsToday(store, NOW), 2);
  assert.deepEqual(store.state, before);
  const snapshot = JSON.parse(job(store).snapshot);
  assert.ok(snapshot.sourceEvidence[0].offset > 8000);
  assert.equal(snapshot.sourceEvidence.filter((source: any) => source.id === 'long-history').length, 2, 'earlier search and later read spans both survive');
});

test('research cannot execute general tools or inspect sources appended after its snapshot', async t => {
  const { store } = fixture(t); input(store, 'known');
  const provider: MemoryProvider = { supportsMemoryResearch: true, consolidateMemory: async (context, research) => {
    assert.ok(research); input(store, 'later', '这条是在后台整理过程中才收到的私密新消息。');
    const later = research.lookup({ tool: 'read_experience', args: { id: 'later' } }) as any;
    assert.deepEqual(later.entries, []);
    assert.throws(() => research.lookup({ tool: 'write_note', args: { path: 'identity', content: 'overwrite' } }), /Unsupported/);
    return { decision: { summary: '保持原认识。', changes: [] } };
  } };
  await runMemoryMaintenance(store, provider, () => NOW, () => false, true);
  assert.equal(job(store).status, 'done', job(store).error);
  assert.ok(!JSON.stringify(JSON.parse(job(store).snapshot).sourceEvidence).includes('私密新消息'));
});

test('important proposal is reviewed immediately beyond a retired cap without repeating consolidation', async t => {
  const { store } = fixture(t); input(store, 'preference');
  store.set('config', { ...store.config, memoryConsolidation: { maxDailyCalls: 1 } });
  let generated = 0, reviewed = 0;
  const provider: MemoryProvider = {
    consolidateMemory: async context => { generated++; return proposal(context, true); },
    reviewMemory: async (_context, decision) => { reviewed++; return { decision: { ...decision, summary: '已按原文核对偏好适用范围。' }, usage: { inputTokens: 8, outputTokens: 4, model: 'fixture' } }; },
  };
  await runMemoryMaintenance(store, provider, () => NOW, () => false, true);
  assert.equal(generated, 1); assert.equal(reviewed, 1);
  assert.equal(job(store).status, 'done'); assert.ok(job(store).proposal);
  assert.equal(memoryCallsToday(store, NOW), 2);
  await runMemoryMaintenance(store, provider, () => NOW + 1, () => false, true);
  assert.equal(generated, 1); assert.equal(reviewed, 1);
  assert.equal(job(store).status, 'done', job(store).error);
  assert.equal(listMemoryItems(store)[0].core, true); assert.equal(memoryCallsToday(store, NOW + 1), 2);
  assert.deepEqual(JSON.parse(job(store).usage), { model: 'fixture', inputTokens: 28, outputTokens: 14 }, 'job usage includes consolidation and review');
});

test('review cannot add new keys and failed proposals do not become active memory', async t => {
  const { store } = fixture(t); input(store, 'preference');
  await runMemoryMaintenance(store, {
    consolidateMemory: async context => proposal(context, true),
    reviewMemory: async (_context, decision) => ({ decision: { ...decision, changes: [{ ...decision.changes[0], key: 'user.unrelated' }] } }),
  }, () => NOW, () => false, true);
  assert.equal(job(store).status, 'failed'); assert.match(job(store).error, /expanded/);
  assert.equal(listMemoryItems(store).length, 0); assert.equal(store.get('memory_cursor') ?? 0, 0);
  assert.equal(memoryCallsToday(store, NOW), 2);
});

test('a source suppression during review discards the proposal without restoring forgotten evidence', async t => {
  const { store } = fixture(t); input(store, 'preference');
  await runMemoryMaintenance(store, {
    consolidateMemory: async context => proposal(context, true),
    reviewMemory: async (_context, decision) => { suppressMemory(store, 'user.listening', null, NOW); return { decision }; },
  }, () => NOW, () => false, true);
  assert.equal(job(store).status, 'stale'); assert.equal(store.get('memory_cursor') ?? 0, 0);
  assert.ok(listMemoryItems(store).every(item => item.status !== 'active'));
});

test('OpenClaw runs read-only research as real model follow-ups with no native tools', async t => {
  const { store, root } = fixture(t); input(store, 'preference');
  let calls = 0;
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: join(root, 'model'), modelId: 'fixture', baseUrl: 'http://127.0.0.1:9000/v1', env: { TOKENER_API_KEY: 'fixture-only' },
    runCommand: async request => {
      calls++;
      const prompt = request.args[request.args.indexOf('--message') + 1];
      const config = JSON.parse(readFileSync(request.env.OPENCLAW_CONFIG_PATH!, 'utf8'));
      assert.deepEqual(config.tools.deny, ['*']);
      const answer = calls === 1 ? { lookup: { tool: 'read_experience', args: { id: 'preference', limit: 1000 } } }
        : { summary: '原文已核对，无需添加重复认识。', changes: [] };
      if (calls === 2) assert.match(prompt, /"role":"target"/);
      return { code: 0, stderr: '', stdout: JSON.stringify({ payloads: [{ text: JSON.stringify(answer) }], meta: { stopReason: 'stop', systemPromptReport: { tools: { entries: [] } }, agentMeta: { model: 'fixture', usage: { input: 10, output: 5 } } } }) };
    } });
  await runMemoryMaintenance(store, provider, () => NOW, () => false, true);
  assert.equal(calls, 2); assert.equal(job(store).status, 'done', job(store).error);
  const steps = store.db.prepare('SELECT kind,status FROM memory_job_steps ORDER BY rowid').all();
  assert.deepEqual(steps.map(step => step.kind), ['consolidation', 'lookup', 'consolidation']);
  assert.ok(steps.every(step => step.status === 'completed')); assert.equal(memoryCallsToday(store, NOW), 2);
});

test('large CJK research stays within the complete prompt budget and refuses extra context without poisoning the snapshot', async t => {
  const { store, root } = fixture(t);
  const text = '春天走过河边的小路，想起那次重要的谈话。'.repeat(1200);
  for (let i = 0; i < 8; i++) input(store, `large-${i}`, text);
  let calls = 0, sawLimit = false;
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: join(root, 'model'), modelId: 'fixture', baseUrl: 'http://127.0.0.1:9000/v1', env: { TOKENER_API_KEY: 'fixture-only' },
    runCommand: async request => {
      calls++;
      const prompt = request.args[request.args.indexOf('--message') + 1];
      assert.ok(Buffer.byteLength(prompt) < 96 * 1024, 'the complete provider prompt fits, not just individual arrays');
      sawLimit ||= prompt.includes('"budgetLimited":true');
      const answer = calls <= 3 ? { lookup: { tool: 'read_experience', args: { id: 'large-0', offset: calls * 4000, limit: 4000 } } }
        : { summary: '仅整理已经读取的部分，无需新增长期条目。', changes: [] };
      return { code: 0, stderr: '', stdout: JSON.stringify({ payloads: [{ text: JSON.stringify(answer) }], meta: { stopReason: 'stop', systemPromptReport: { tools: { entries: [] } }, agentMeta: { model: 'fixture', usage: { input: 10, output: 5 } } } }) };
    } });
  await runMemoryMaintenance(store, provider, () => NOW, () => false, true);
  assert.equal(calls, 4); assert.equal(job(store).status, 'done', job(store).error);
  assert.ok(sawLimit); assert.ok(Buffer.byteLength(job(store).snapshot) <= 48_000);
});

test('malformed consolidation is a failed paid step, and a later valid attempt retains separate success and failure evidence', async t => {
  const { store, root } = fixture(t); input(store, 'preference');
  let calls = 0, broken = true;
  const provider = new OpenClawProvider({ stateRoot: join(root, 'model'), modelId: 'claude-sonnet-5', env: { TOKENER_API_KEY: 'fixture-only' },
    requestCompletion: async () => {
      calls++;
      return Response.json({ choices: [{ message: { role: 'assistant', content: broken ? 'private-invalid-answer' : JSON.stringify({ summary: '没有新增修改。', changes: [] }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 111, completion_tokens: 22 } });
    }, runCommand: async () => { throw Error('Direct memory must not start native agent'); } });
  await runMemoryMaintenance(store, provider, () => NOW, () => false, true);
  let steps = store.db.prepare('SELECT status,output,usage,error FROM memory_job_steps WHERE kind=\'consolidation\' ORDER BY rowid').all();
  assert.equal(steps.length, 1); assert.equal(steps[0].status, 'failed');
  assert.deepEqual(JSON.parse(String(steps[0].usage)), { model: 'tokener/claude-sonnet-5', inputTokens: 111, outputTokens: 22 });
  assert.deepEqual(JSON.parse(String(steps[0].output)), { failureKind: 'json_syntax' });
  assert.doesNotMatch(JSON.stringify(steps), /private-invalid-answer|fixture-only/);
  assert.equal(memoryCallsToday(store, NOW), 1); assert.equal(store.get('memory_cursor') ?? 0, 0);
  broken = false;
  await runMemoryMaintenance(store, provider, () => NOW + 10 * 60_000, () => false, true);
  steps = store.db.prepare('SELECT status,output,usage,error FROM memory_job_steps WHERE kind=\'consolidation\' ORDER BY rowid').all();
  assert.deepEqual(steps.map(step => step.status), ['failed', 'completed']);
  assert.equal(memoryCallsToday(store, NOW), 2); assert.equal(calls, 2);
  assert.equal(JSON.parse(String(steps[0].usage)).inputTokens, 111);
  assert.equal(job(store).status, 'done');
});
