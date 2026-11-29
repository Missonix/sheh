import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../src/kernel.ts';
import { normalizeModelDecision } from '../src/domain.ts';
import type { DecisionContext, DecisionResult } from '../src/types.ts';

const personaPath = fileURLToPath(new URL('../characters/linche.json', import.meta.url));
const MINUTE = 60_000;
const result = (messages: string[] = ['收到，我听到了。']): DecisionResult => ({
  decision: { messages, summary: messages.length ? '依据当前消息作出回应。' : '本轮已理解，选择暂不发送消息。', nextWakeMinutes: 60 },
});

async function fixture(id = 'linche') {
  const root = await mkdtemp(join(tmpdir(), 'ssai-diagnostics-'));
  const kernel = new Kernel(root);
  await kernel.init({ id, personaPath, provider: 'demo', clock: 'test' });
  const store=kernel.store(id);store.set('config',{...store.config,lifeEnabled:false});
  return { root, kernel, id };
}

interface Receipt {
  eventId: string;
  eventStatus: string;
  stage: string;
  attempts: number;
  dueAt: number;
  error: string | null;
  summary: string | null;
  runId: string | null;
  displayed: boolean;
  replyCount: number;
}

async function receipt(kernel: Kernel, id: string, eventId?: string): Promise<Receipt | null> {
  return (await kernel.dispatch('receipt', { id, ...(eventId ? { eventId } : {}) }) as { receipt: Receipt | null }).receipt;
}

async function send(kernel: Kernel, id: string, text: string, key?: string) {
  return await kernel.dispatch('send', { id, text, ...(key ? { key } : {}) }) as { eventId: string; duplicate: boolean; receipt: Receipt };
}

test('message receipt survives restart and tracks queued, processing, replied and terminal display', async () => {
  const setup = await fixture();
  let kernel = setup.kernel;
  let finish: ((value: DecisionResult) => void) | undefined;
  let active: Promise<void> | undefined;
  try {
    const sent = await send(kernel, setup.id, '澄湾在哪啊？', 'receipt-fixture');
    assert.equal(sent.receipt.stage, 'queued');
    assert.equal(sent.receipt.eventId, sent.eventId);
    assert.equal(sent.receipt.replyCount, 0);
    kernel.close();
    kernel = new Kernel(setup.root);
    assert.equal((await receipt(kernel, setup.id, sent.eventId))?.stage, 'queued');
    assert.equal(kernel.store(setup.id).messages().filter(message => message.direction === 'in').length, 1);

    const completion = new Promise<DecisionResult>(resolve => { finish = resolve; });
    let signalStarted!: (context: DecisionContext) => void;
    const started = new Promise<DecisionContext>(resolve => { signalStarted = resolve; });
    let calls = 0;
    kernel.providers.set(setup.id, { decide: async context => { calls++; signalStarted(context); return completion; } });
    active = kernel.tickInstance(setup.id);
    assert.equal((await started).trigger.id, sent.eventId);
    const processing = await receipt(kernel, setup.id, sent.eventId);
    assert.equal(processing?.stage, 'processing');
    assert.equal(processing?.attempts, 1);
    assert.ok(processing?.runId);
    assert.deepEqual(await kernel.dispatch('retry', { id: setup.id, eventId: sent.eventId }).then(value => (value as { retried: number }).retried), 0);
    const duplicate = await send(kernel, setup.id, '澄湾在哪啊？', 'receipt-fixture');
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.eventId, sent.eventId);

    finish!(result(['是我生活的虚构海边小城。', '你可以把它想成平行世界的一个地方。']));
    await active;
    const replied = await receipt(kernel, setup.id, sent.eventId);
    assert.equal(replied?.stage, 'replied');
    assert.equal(replied?.replyCount, 2);
    assert.equal(replied?.displayed, false);
    assert.equal(replied?.runId, processing?.runId);
    assert.equal(calls, 1);
    assert.equal((await kernel.dispatch('retry', { id: setup.id, eventId: sent.eventId }) as { retried: number }).retried, 0);
    const outbound = kernel.store(setup.id).messages().filter(message => message.direction === 'out');
    assert.equal(outbound.length, 2);
    await writeFile(join(setup.root, `terminal-${setup.id}.cursor.json`), JSON.stringify({ cursor: outbound.at(-1)!.id }));
    assert.equal((await receipt(kernel, setup.id, sent.eventId))?.displayed, true);

    kernel.close();
    kernel = new Kernel(setup.root);
    const persisted = await receipt(kernel, setup.id, sent.eventId);
    assert.equal(persisted?.stage, 'replied');
    assert.equal(persisted?.replyCount, 2);
    assert.equal(persisted?.displayed, true);
    assert.equal(kernel.store(setup.id).messages().length, 3);
  } finally {
    finish?.(result());
    await active;
    kernel.close();
    await rm(setup.root, { recursive: true, force: true });
  }
});

test('silent is a completed decision with its own explanation rather than queued or failed delivery', async () => {
  const { root, kernel, id } = await fixture();
  try {
    assert.equal(await receipt(kernel, id), null);
    kernel.providers.set(id, { decide: async () => result([]) });
    const sent = await send(kernel, id, '这条不用回复。');
    await kernel.tickInstance(id);
    const silent = await receipt(kernel, id);
    assert.equal(silent?.eventId, sent.eventId);
    assert.equal(silent?.stage, 'silent');
    assert.equal(silent?.eventStatus, 'done');
    assert.equal(silent?.replyCount, 0);
    assert.equal(silent?.error, null);
    assert.match(silent!.summary!, /选择暂不发送/);
    const snapshot = await kernel.dispatch('diagnostics', { id }) as any;
    assert.equal(snapshot.detail.runs.find((run: any) => run.event_id === sent.eventId).decision.messageDisposition, 'silent');
    assert.equal(snapshot.detail.messages.filter((message: any) => message.direction === 'out').length, 0);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('targeted retry makes a failed attempt immediately due and never duplicates the submitted input', async () => {
  const { root, kernel, id } = await fixture();
  try {
    let calls = 0;
    kernel.providers.set(id, { decide: async () => { calls++; throw new Error('fixture provider unavailable'); } });
    const sent = await send(kernel, id, '请告诉我现在的情况。', 'retry-fixture');
    await kernel.tickInstance(id);
    const waiting = await receipt(kernel, id, sent.eventId);
    assert.equal(waiting?.stage, 'retry_wait');
    assert.equal(waiting?.attempts, 1);
    assert.ok(waiting!.dueAt > kernel.now(kernel.store(id)));
    assert.match(waiting!.error!, /fixture provider unavailable/);
    assert.equal(waiting?.replyCount, 0);
    const retried = await kernel.dispatch('retry', { id, eventId: sent.eventId }) as { retried: number };
    assert.equal(retried.retried, 1);
    const queued = await receipt(kernel, id, sent.eventId);
    assert.equal(queued?.stage, 'queued');
    assert.equal(queued?.dueAt, kernel.now(kernel.store(id)));
    assert.equal(queued?.attempts, 0);
    assert.equal(queued?.error, null);
    assert.equal(calls, 1);
    kernel.providers.set(id, { decide: async () => { calls++; return result(); } });
    await kernel.tickInstance(id);
    assert.equal((await receipt(kernel, id, sent.eventId))?.stage, 'replied');
    assert.equal(calls, 2);
    assert.equal((await kernel.dispatch('retry', { id, eventId: sent.eventId }) as { retried: number }).retried, 0);
    assert.equal(kernel.store(id).messages().filter(message => message.direction === 'in').length, 1);
    assert.equal(kernel.store(id).messages().filter(message => message.direction === 'out').length, 1);
    const runs = (await kernel.dispatch('diagnostics', { id }) as any).detail.runs.filter((run: any) => run.event_id === sent.eventId);
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map((run: any) => run.status).sort(), ['completed', 'failed']);
    assert.notEqual(runs[0].id, runs[1].id);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('exhausted automatic retries report failed and explicit retry stays scoped to one event', async () => {
  const { root, kernel, id } = await fixture();
  try {
    kernel.providers.set(id, { decide: async () => { throw new Error('fixture repeated failure'); } });
    const first = await send(kernel, id, '第一条等待恢复。');
    for (let attempt = 1; attempt <= 5; attempt++) {
      await kernel.tickInstance(id);
      const current = (await receipt(kernel, id, first.eventId))!;
      assert.equal(current.attempts, attempt);
      assert.equal(current.stage, attempt === 5 ? 'failed' : 'retry_wait');
      if (attempt < 5) await kernel.dispatch('advance', { id, minutes: (current.dueAt - kernel.now(kernel.store(id))) / MINUTE });
    }
    const second = await send(kernel, id, '第二条也等待恢复。');
    await kernel.tickInstance(id);
    assert.equal((await receipt(kernel, id, second.eventId))?.stage, 'retry_wait');
    assert.equal((await kernel.dispatch('retry', { id, eventId: first.eventId }) as { retried: number }).retried, 1);
    assert.equal((await receipt(kernel, id, first.eventId))?.stage, 'queued');
    assert.equal((await receipt(kernel, id, second.eventId))?.stage, 'retry_wait');
    const other = await kernel.init({ id: 'other', personaPath, provider: 'demo', clock: 'test' });
    assert.ok(other);
    assert.equal((await kernel.dispatch('retry', { id: 'other', eventId: first.eventId }) as { retried: number }).retried, 0);
    await assert.rejects(receipt(kernel, 'other', first.eventId), /找不到/);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('pause and sleep still defer processing but a retired quota never blocks messages', async () => {
  const { root, kernel, id } = await fixture();
  try {
    let calls = 0;
    kernel.providers.set(id, { decide: async () => { calls++; return result([]); } });
    await kernel.dispatch('pause', { id });
    const sent = await send(kernel, id, '醒来再看。');
    assert.equal(sent.receipt.stage, 'paused');
    await kernel.tickInstance(id);
    assert.equal(calls, 0);
    await kernel.dispatch('resume', { id });
    await kernel.dispatch('advance', { id, minutes: 11 * 60 }); // Fixture starts at local noon.
    const sleeping = await receipt(kernel, id, sent.eventId);
    assert.equal(sleeping?.stage, 'sleeping');
    assert.equal(sleeping?.dueAt, Date.parse('2026-09-11T00:00:00Z'));
    await kernel.tickInstance(id);
    assert.equal(calls, 0);
    await kernel.dispatch('advance', { id, minutes: 9 * 60 });
    const config = kernel.store(id).config;
    config.maxDailyCalls = 1;
    kernel.store(id).set('config', config);
    await kernel.tickInstance(id);
    assert.equal(calls, 1);
    assert.equal((await receipt(kernel, id, sent.eventId))?.stage, 'silent');
    const budgetBlocked = await send(kernel, id, '额度用完后这一条仍应保留。');
    assert.equal(budgetBlocked.receipt.stage, 'queued');
    await kernel.tickInstance(id);
    assert.equal(calls, 2);
    assert.equal((await receipt(kernel, id, budgetBlocked.eventId))?.stage, 'silent');
    const diagnostics = await kernel.dispatch('diagnostics', { id }) as any;
    assert.equal(diagnostics.detail.budget.used, 2);
    assert.equal(diagnostics.detail.budget.limit, null);
    assert.equal(diagnostics.detail.budget.resetsAt, null);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('diagnostics selects a real instance, returns the latest 100 messages and isolates private data and configuration', async () => {
  const { root, kernel } = await fixture('a-demo');
  process.env.SSAI_DIAGNOSTICS_FIXTURE_API_KEY = 'fixture-env-secret-not-real';
  try {
    await kernel.init({ id: 'z-real', personaPath, provider: 'openclaw', clock: 'real' });
    // The real-provider instance is inspected only; no tick or model invocation is made.
    const config = kernel.store('z-real').config;
    config.openclaw = { command: 'fixture-private-command', profile: 'fixture-private-profile', agent: 'fixture-private-agent', timeoutMs: 1234 };
    kernel.store('z-real').set('config', config);
    await kernel.dispatch('memory_set', { id: 'a-demo', key: 'user.private', content: 'member-a-private-memory' });
    await send(kernel, 'a-demo', 'member-a-private-message');
    for (let index = 0; index < 130; index++) await send(kernel, 'z-real', `real-message-${index}`, `fixture-${index}`);

    const selected = await kernel.dispatch('diagnostics') as any;
    assert.equal(selected.connected, true);
    assert.equal(selected.selectedId, 'z-real');
    assert.deepEqual(selected.instances.map((instance: any) => instance.id), ['a-demo', 'z-real']);
    assert.equal(selected.detail.messages.length, 100);
    assert.equal(selected.detail.messages[0].text, 'real-message-30');
    assert.equal(selected.detail.messages.at(-1).text, 'real-message-129');
    assert.ok(selected.detail.messages.every((message: any) => message.receipt.eventId === message.sourceEventId));
    assert.equal(selected.detail.limits.messages, 100);
    assert.equal(Object.hasOwn(selected.detail.config, 'openclaw'), false);
    const serialized = JSON.stringify(selected);
    for (const privateValue of ['member-a-private-memory', 'member-a-private-message', 'fixture-env-secret-not-real', 'fixture-private-command', 'fixture-private-profile', 'fixture-private-agent']) {
      assert.equal(serialized.includes(privateValue), false, `Unexpected private value in diagnostics: ${privateValue}`);
    }
    const other = await kernel.dispatch('diagnostics', { id: 'a-demo' }) as any;
    assert.equal(other.selectedId, 'a-demo');
    assert.equal(other.detail.messages.length, 1);
    assert.equal(other.detail.messages[0].text, 'member-a-private-message');
    assert.equal(JSON.stringify(other.detail).includes('real-message-'), false);
    await assert.rejects(kernel.dispatch('diagnostics', { id: 'missing' }), /不存在/);
  } finally {
    delete process.env.SSAI_DIAGNOSTICS_FIXTURE_API_KEY;
    kernel.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('diagnostics keeps run adjustments, actual before/after states and reply provenance together', async () => {
  const { root, kernel, id } = await fixture();
  try {
    const before = structuredClone(kernel.store(id).state);
    const normalized = normalizeModelDecision({
      messages: ['听你这么说，我对你多了解了一点。'], summary: '依据用户当前自述更新关系。', nextWakeMinutes: 60,
      relationshipDelta: { trust: 0.15, familiarity: 0.02, affinity: 0 },
    });
    kernel.providers.set(id, { decide: async () => ({ ...normalized, usage: { inputTokens: 12, outputTokens: 9, model: 'fixture-model' } }) });
    const sent = await send(kernel, id, '我会认真考虑别人的边界。');
    await kernel.tickInstance(id);
    const diagnostics = await kernel.dispatch('diagnostics', { id }) as any;
    const run = diagnostics.detail.runs.find((item: any) => item.event_id === sent.eventId);
    assert.equal(run.status, 'completed');
    assert.deepEqual(run.decision.stateBefore, before);
    assert.deepEqual(run.decision.stateAfter, kernel.store(id).state);
    assert.equal(run.decision.stateAfter.version, before.version + 1);
    assert.ok(Math.abs(run.decision.stateAfter.relationship.trust - before.relationship.trust - 0.05) < 1e-10);
    assert.deepEqual(run.decision.adjustments, normalized.adjustments);
    assert.equal(run.decision.adjustments[0].original, 0.15);
    assert.equal(run.decision.adjustments[0].applied, 0.05);
    assert.equal(run.decision.messageDisposition, 'stored');
    assert.deepEqual(run.usage, { inputTokens: 12, outputTokens: 9, model: 'fixture-model' });
    const inbound = diagnostics.detail.messages.find((message: any) => message.direction === 'in');
    const outbound = diagnostics.detail.messages.find((message: any) => message.direction === 'out');
    assert.equal(inbound.receipt.runId, run.id);
    assert.equal(outbound.batchId, run.id);
    assert.equal(outbound.sourceEventId, sent.eventId);
    assert.equal(outbound.text, normalized.decision.messages[0]);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});
