import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Kernel } from '../src/kernel.ts';
import { runServer } from '../src/server.ts';
import { request } from '../src/client.ts';
import type { CognitionProvider, DecisionContext, DecisionResult } from '../src/types.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const personaPath = fileURLToPath(new URL('../characters/linche.json', import.meta.url));
const requestText = '好吧, 对了等会儿3分钟后你能提醒我一下吗?我在座地铁怕坐过站了';
const deliveryText = '到点了，看看是不是该下车了，别坐过站';
const silent = (): DecisionResult => ({ decision: { messages: [], summary: '先留意自己的生活。', nextWakeMinutes: 720 } });
const accepted = (): DecisionResult => ({ decision: {
  messages: ['行，我记着了，三分钟后提醒你。'], summary: '接受明确的三分钟提醒，并记录到期任务。', nextWakeMinutes: 720,
  reminder: { action: 'schedule', reason: '用户明确请求三分钟后提醒下车。', deliveryText },
} });

async function fixture(t: any, ids = ['linche'], lifeEnabled = false, socketSafe = false) {
  const root = await mkdtemp(join(socketSafe ? '/private/tmp' : tmpdir(), 'ssai-reminder-runtime-'));
  let kernel = new Kernel(root);
  const attach = (id: string) => kernel.providers.set(id, { decide: async () => silent() });
  for (const id of ids) {
    await kernel.init({ id, personaPath, provider: 'demo', clock: 'test' });
    const store = kernel.store(id);
    store.set('config', { ...store.config, lifeEngine:'causal', lifeEnabled });
    attach(id);
  }
  t.after(async () => { if (!kernel.closed) kernel.close(); await rm(root, { recursive: true, force: true }); });
  // Finish first-contact and initial world observations before the actual test input.
  for (let turn = 0; turn < 3; turn++) await kernel.tickAll();
  return {
    root,
    get kernel() { return kernel; },
    restart() { kernel.close(); kernel = new Kernel(root); for (const id of ids) attach(id); return kernel; },
  };
}

function at(kernel: Kernel, id: string, now: number): void {
  const store = kernel.store(id);
  // Move only the test clock; unlike the administrator advance command this does not invalidate a pending model result.
  store.set('config', { ...store.config, testNow: now });
}
function outgoing(kernel: Kernel, id = 'linche') { return kernel.store(id).messages().filter(message => message.direction === 'out'); }
function delivered(kernel: Kernel, id = 'linche') { return outgoing(kernel, id).filter(message => message.text === deliveryText); }
function reminders(kernel: Kernel, id = 'linche') { return kernel.store(id).inspect('reminders') as any[]; }
async function schedule(kernel: Kernel, id = 'linche', decide: CognitionProvider['decide'] = async () => accepted()) {
  const receivedAt = kernel.now(kernel.store(id));
  kernel.providers.set(id, { decide });
  const sent = await kernel.dispatch('send', { id, text: requestText }) as { eventId: string };
  await kernel.tickInstance(id);
  return { ...sent, receivedAt, dueAt: receivedAt + 3 * MINUTE };
}

test('the exact subway request is due from receipt, delivered at three minutes once and survives restart', async t => {
  const f = await fixture(t);
  let seen: DecisionContext | undefined;
  const scheduled = await schedule(f.kernel, 'linche', async context => {
    seen = context;
    at(f.kernel, 'linche', context.now + 20 * SECOND);
    return accepted();
  });
  assert.equal(seen?.reminderRequest?.kind, 'schedule');
  assert.equal(reminders(f.kernel).length, 1);
  assert.equal(reminders(f.kernel)[0].dueAt, scheduled.dueAt, 'model latency must not shift an accepted deadline');
  assert.equal(outgoing(f.kernel).length, 1, 'only the acceptance reply exists before the deadline');
  at(f.kernel, 'linche', scheduled.receivedAt + 179 * SECOND);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 0);
  f.restart();
  at(f.kernel, 'linche', scheduled.dueAt);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 1);
  assert.equal(delivered(f.kernel)[0].createdAt, scheduled.dueAt);
  assert.equal(reminders(f.kernel)[0].status, 'delivered');
  await f.kernel.tickReminders();
  f.restart();
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 1, 'committed deliveries must not repeat after a process restart');
});

test('an accepted reminder is delivered while unrelated model cognition is still pending', async t => {
  const f = await fixture(t);
  const scheduled = await schedule(f.kernel);
  let enter!: () => void;
  let release!: (result: DecisionResult) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  f.kernel.providers.set('linche', { decide: async () => { enter(); return new Promise(resolve => { release = resolve; }); } });
  at(f.kernel, 'linche', scheduled.receivedAt + MINUTE);
  await f.kernel.dispatch('send', { id: 'linche', text: '先聊一件别的事。' });
  let completed = false;
  const running = f.kernel.tickAll().then(() => { completed = true; });
  try {
    await entered;
    at(f.kernel, 'linche', scheduled.dueAt);
    await f.kernel.tickReminders();
    assert.equal(completed, false, 'the reminder timer must not await the provider currently holding the cognition loop');
    assert.equal(delivered(f.kernel).length, 1);
  } finally { release(silent()); await running; }
  assert.equal(delivered(f.kernel).length, 1);
});

test('the daemon reminder timer continues while its main cognition tick is blocked', { timeout: 15_000 }, async t => {
  const f = await fixture(t, ['linche'], false, true);
  const scheduled = await schedule(f.kernel);
  f.kernel.providers.set('linche', { decide: async () => ({ decision: { ...accepted().decision, messages: ['好，十分钟后提醒你休息。'] } }) });
  const second = await f.kernel.dispatch('send', { id: 'linche', text: '十分钟后提醒我休息一下。' }) as { eventId: string };
  await f.kernel.tickInstance('linche');
  const cancellable = reminders(f.kernel).find(reminder => reminder.sourceEventId === second.eventId);
  assert.ok(cancellable);
  at(f.kernel, 'linche', scheduled.receivedAt + MINUTE);
  f.kernel.close();
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const originalTick = Kernel.prototype.tickAll;
  Kernel.prototype.tickAll = async function () { enter(); await blocked; };
  let serverError: unknown;
  const serving = runServer(f.root).catch(error => { serverError = error; });
  try {
    await Promise.race([entered, serving.then(() => { throw serverError ?? new Error('test daemon stopped before starting'); })]);
    const cancellation = await request(f.root, 'reminder_cancel', { id: 'linche', reminderId: cancellable.id }) as any;
    assert.equal(cancellation.cancelled, true);
    assert.equal(cancellation.reminder.status, 'cancelled');
    assert.equal((await request(f.root, 'reminder_cancel', { id: 'linche', reminderId: cancellable.id }) as any).cancelled, false);
    await request(f.root, 'advance', { id: 'linche', minutes: 2 });
    const expires = Date.now() + 4_000;
    let inbox: any;
    do {
      inbox = await request(f.root, 'inbox', { id: 'linche' });
      if (inbox.messages.some((message: any) => message.text === deliveryText)) break;
      await delay(50);
    } while (Date.now() < expires);
    assert.equal(inbox.messages.filter((message: any) => message.text === deliveryText).length, 1,
      'runServer must schedule reminders separately from its non-overlapping cognition tick');
    const status = await request(f.root, 'status', { id: 'linche' }) as any;
    assert.equal(status.instances[0].pendingReminders, 0);
  } finally {
    Kernel.prototype.tickAll = originalTick;
    release();
    if (!serverError) await request(f.root, 'shutdown', {}).catch(() => {});
    await serving;
  }
  if (serverError) throw serverError;
});

test('status and diagnostics distinguish accepted, delivered and terminal-displayed reminders', async t => {
  const f = await fixture(t);
  const scheduled = await schedule(f.kernel);
  const reminder = reminders(f.kernel)[0];
  assert.equal(f.kernel.status('linche').pendingReminders, 1);
  assert.equal(f.kernel.status('linche').nextReminderAt, scheduled.dueAt);
  const receiptBefore = await f.kernel.dispatch('receipt', { id: 'linche', eventId: scheduled.eventId }) as any;
  assert.equal(receiptBefore.receipt.reminders[0].status, 'pending');
  assert.equal(receiptBefore.receipt.reminders[0].displayed, false);
  at(f.kernel, 'linche', scheduled.dueAt);
  await f.kernel.tickReminders();
  const message = delivered(f.kernel)[0];
  assert.equal(message.reminderId, reminder.id);
  assert.equal(f.kernel.status('linche').pendingReminders, 0);
  assert.equal(f.kernel.status('linche').nextReminderAt, undefined);
  let snapshot = await f.kernel.dispatch('diagnostics', { id: 'linche' }) as any;
  assert.equal(snapshot.detail.reminders[0].status, 'delivered');
  assert.equal(snapshot.detail.reminders[0].displayed, false, 'persisting an outbox message is not evidence that the terminal displayed it');
  await writeFile(join(f.root, 'terminal-linche.cursor.json'), JSON.stringify({ cursor: message.id }), { mode: 0o600 });
  snapshot = await f.kernel.dispatch('diagnostics', { id: 'linche' }) as any;
  assert.equal(snapshot.detail.reminders[0].displayed, true);
  const receiptAfter = await f.kernel.dispatch('receipt', { id: 'linche', eventId: scheduled.eventId }) as any;
  assert.equal(receiptAfter.receipt.reminders[0].displayed, true);
  assert.equal(receiptAfter.receipt.reminders[0].messageId, message.id);
});

test('pausing during acceptance invalidates both the promise reply and the reminder transaction', async t => {
  const f = await fixture(t);
  let enter!: () => void;
  let release!: (result: DecisionResult) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  f.kernel.providers.set('linche', { decide: async () => { enter(); return new Promise(resolve => { release = resolve; }); } });
  await f.kernel.dispatch('send', { id: 'linche', text: requestText });
  const running = f.kernel.tickInstance('linche');
  try { await entered; await f.kernel.dispatch('pause', { id: 'linche' }); }
  finally { release(accepted()); await running; }
  assert.equal(reminders(f.kernel).length, 0);
  assert.equal(outgoing(f.kernel).length, 0);
  assert.equal((f.kernel.store('linche').inspect('runs') as any[])[0].status, 'stale');
});

test('later wake and life-plan decisions cannot replace a committed reminder deadline', async t => {
  const f = await fixture(t, ['linche'], true);
  const scheduled = await schedule(f.kernel);
  let sawExistingReminder = false;
  f.kernel.providers.set('linche', { decide: async context => {
    sawExistingReminder = Boolean(context.reminders?.some(reminder => reminder.status === 'pending'));
    return { decision: {
      messages: ['我先去看一会儿书，提醒还记着。'], summary: '改变日常计划，不更改已接受提醒。', nextWakeMinutes: 720,
      lifePlan: { mode: 'switch_now', reason: '想换一件日常活动。', activities: [{ kind: 'reading', title: '读一会儿书', detail: '留意一段喜欢的文字', durationMinutes: 45 }] },
    } };
  } });
  at(f.kernel, 'linche', scheduled.receivedAt + MINUTE);
  await f.kernel.dispatch('send', { id: 'linche', text: '你先看会儿书吧。' });
  await f.kernel.tickInstance('linche');
  assert.equal(sawExistingReminder, true);
  assert.ok(f.kernel.store('linche').get<number>('next_wake_at')! > scheduled.dueAt);
  assert.equal(reminders(f.kernel)[0].dueAt, scheduled.dueAt);
  at(f.kernel, 'linche', scheduled.dueAt);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 1);
});

test('accepted reminders bypass sleep, quiet hours, contact gaps, unanswered counters and model budgets', async t => {
  const f = await fixture(t);
  const beforeSleep = Date.parse('2026-09-10T22:58:00+08:00');
  at(f.kernel, 'linche', beforeSleep);
  const scheduled = await schedule(f.kernel);
  const store = f.kernel.store('linche');
  store.set('config', { ...store.config, minContactMinutes: 1_440, maxUnansweredBatches: 0, maxDailyCalls: 0 });
  store.set('unanswered_batches', 99);
  store.set('last_contact_at', beforeSleep);
  let modelCalls = 0;
  f.kernel.providers.set('linche', { decide: async () => { modelCalls++; return silent(); } });
  at(f.kernel, 'linche', scheduled.dueAt);
  assert.equal(f.kernel.status('linche').sleeping, true);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 1);
  assert.equal(modelCalls, 0, 'a committed reminder must not require a second model call');
});

test('explicit pause holds reminders and a model-selected expiry prevents stale delivery', async t => {
  const f = await fixture(t);
  const scheduled = await schedule(f.kernel, 'linche', async context => {
    const result = accepted();
    assert.equal(context.reminderRequest?.kind, 'schedule');
    result.decision.reminder!.expiresAt = context.reminderRequest!.kind === 'schedule' ? context.reminderRequest!.dueAt + MINUTE : 0;
    return result;
  });
  await f.kernel.dispatch('pause', { id: 'linche' });
  at(f.kernel, 'linche', scheduled.dueAt);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 0);
  at(f.kernel, 'linche', scheduled.dueAt + 61 * SECOND);
  await f.kernel.dispatch('resume', { id: 'linche' });
  await f.kernel.tickReminders();
  assert.equal(reminders(f.kernel)[0].status, 'missed');
  assert.equal(delivered(f.kernel).length, 0);
  f.restart();
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 0);
});

test('a reminder without a selected expiry survives a long pause and delivers once after reconnecting', async t => {
  const f = await fixture(t);
  const scheduled = await schedule(f.kernel);
  assert.equal(reminders(f.kernel)[0].expiresAt, null);
  await f.kernel.dispatch('pause', { id: 'linche' });
  at(f.kernel, 'linche', scheduled.dueAt + 2 * 24 * 60 * MINUTE);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 0);
  assert.equal(reminders(f.kernel)[0].status, 'pending');
  f.restart();
  await f.kernel.dispatch('resume', { id: 'linche' });
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 1);
  assert.equal(reminders(f.kernel)[0].status, 'delivered');
});

test('each member retains a separate deadline, task and delivery inbox', async t => {
  const f = await fixture(t, ['member-a', 'member-b']);
  const a = await schedule(f.kernel, 'member-a');
  assert.equal(reminders(f.kernel, 'member-b').length, 0);
  at(f.kernel, 'member-b', a.receivedAt + MINUTE);
  const b = await schedule(f.kernel, 'member-b');
  assert.notEqual(reminders(f.kernel, 'member-a')[0].id, reminders(f.kernel, 'member-b')[0].id);
  at(f.kernel, 'member-a', a.dueAt);
  at(f.kernel, 'member-b', a.dueAt);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel, 'member-a').length, 1);
  assert.equal(delivered(f.kernel, 'member-b').length, 0);
  at(f.kernel, 'member-b', b.dueAt);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel, 'member-b').length, 1);
  assert.ok(f.kernel.store('member-a').messages().every(message => !f.kernel.store('member-b').messages().some(other => other.sourceEventId === message.sourceEventId)));
});

test('a confirmed cancellation persists and prevents later delivery across restart', async t => {
  const f = await fixture(t);
  const scheduled = await schedule(f.kernel);
  let requestKind: string | undefined;
  f.kernel.providers.set('linche', { decide: async context => {
    requestKind = context.reminderRequest?.kind;
    return { decision: { messages: ['好，刚才那个提醒取消了。'], summary: '按用户明确要求取消提醒。', nextWakeMinutes: 720, reminder: { action: 'cancel', reason: '用户已明确取消刚才的提醒。' } } };
  } });
  await f.kernel.dispatch('send', { id: 'linche', text: '刚才那个提醒取消，不用提醒我了。' });
  await f.kernel.tickInstance('linche');
  assert.equal(requestKind, 'cancel');
  assert.equal(reminders(f.kernel)[0].status, 'cancelled');
  f.restart();
  at(f.kernel, 'linche', scheduled.dueAt);
  await f.kernel.tickReminders();
  assert.equal(delivered(f.kernel).length, 0);
});

test('a cancellation keeps its original target when delivery races the model and across retries', async t => {
  const f = await fixture(t);
  const initial = f.kernel.now(f.kernel.store('linche'));
  f.kernel.providers.set('linche', { decide: async () => ({ decision: { ...accepted().decision, messages: ['十分钟后提醒你休息。'] } }) });
  const olderInput = await f.kernel.dispatch('send', { id: 'linche', text: '十分钟后提醒我休息。' }) as { eventId: string };
  await f.kernel.tickInstance('linche');
  const older = reminders(f.kernel).find(reminder => reminder.sourceEventId === olderInput.eventId);
  at(f.kernel, 'linche', initial + SECOND);
  const latest = await schedule(f.kernel);
  const latestTask = reminders(f.kernel).find(reminder => reminder.sourceEventId === latest.eventId);
  assert.ok(older && latestTask);
  at(f.kernel, 'linche', initial + 2 * MINUTE);
  let enter!: () => void;
  let release!: (result: DecisionResult) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const cancelDecision = (): DecisionResult => ({ decision: {
    messages: ['已经取消刚才那个提醒。'], summary: '尝试取消用户指定的最新提醒。', nextWakeMinutes: 720,
    reminder: { action: 'cancel', reason: '用户想取消刚才的提醒。' },
  } });
  f.kernel.providers.set('linche', { decide: async context => {
    assert.deepEqual(context.trigger.body.reminderCancellationIds, [latestTask.id]);
    enter();
    return new Promise(resolve => { release = resolve; });
  } });
  const cancellation = await f.kernel.dispatch('send', { id: 'linche', text: '取消刚才那个提醒。', key: 'cancel-latest-race' }) as { eventId: string };
  const running = f.kernel.tickInstance('linche');
  try {
    await entered;
    at(f.kernel, 'linche', latest.dueAt);
    await f.kernel.tickReminders();
  } finally { release(cancelDecision()); await running; }
  assert.equal(reminders(f.kernel).find(reminder => reminder.id === latestTask.id).status, 'delivered');
  assert.equal(reminders(f.kernel).find(reminder => reminder.id === older.id).status, 'pending');
  assert.equal(outgoing(f.kernel).some(message => message.sourceEventId === cancellation.eventId), false);
  const duplicate = await f.kernel.dispatch('send', { id: 'linche', text: '取消刚才那个提醒。', key: 'cancel-latest-race' }) as { duplicate: boolean };
  assert.equal(duplicate.duplicate, true, 'persisting cancellation targets must not change original-input idempotency');

  f.restart();
  at(f.kernel, 'linche', latest.dueAt + 2 * MINUTE);
  let retryContext: DecisionContext | undefined;
  f.kernel.providers.set('linche', { decide: async context => { retryContext = context; return cancelDecision(); } });
  await f.kernel.tickInstance('linche');
  assert.deepEqual(retryContext?.trigger.body.reminderCancellationIds, [latestTask.id]);
  assert.equal((retryContext?.trigger.body.reminderCancellationTargets as any[])[0].status, 'delivered');
  assert.equal(reminders(f.kernel).find(reminder => reminder.id === older.id).status, 'pending', 'a retry must not retarget the remaining older reminder');
  assert.equal(outgoing(f.kernel).some(message => message.sourceEventId === cancellation.eventId), false);

  f.kernel.providers.set('linche', { decide: async () => ({ decision: {
    messages: ['刚才那条已经送达，没能取消；另一个提醒还保留着。'], summary: '根据实际投递状态解释，保留无关提醒。', nextWakeMinutes: 720,
    reminder: { action: 'decline', reason: '指定目标已经送达，不能再取消。' },
  } }) });
  await f.kernel.dispatch('retry', { id: 'linche', eventId: cancellation.eventId });
  await f.kernel.tickInstance('linche');
  assert.equal(reminders(f.kernel).find(reminder => reminder.id === older.id).status, 'pending');
  assert.equal(outgoing(f.kernel).filter(message => message.sourceEventId === cancellation.eventId).length, 1);
  assert.match(outgoing(f.kernel).at(-1)!.text, /已经送达/);
});

test('more than a thousand completed reminders cannot hide or exclude older pending cancellation targets', async t => {
  const f = await fixture(t);
  const store = f.kernel.store('linche'), initial = f.kernel.now(store);
  f.kernel.providers.set('linche', { decide: async () => ({ decision: { ...accepted().decision, messages: ['好，按约定时间提醒你。'] } }) });
  for (const text of ['四十八小时后提醒我整理桌面。', '七十二小时后提醒我读书。']) {
    await f.kernel.dispatch('send', { id: 'linche', text });
    await f.kernel.tickInstance('linche');
  }
  const pendingIds = reminders(f.kernel).map(reminder => reminder.id).sort();
  assert.equal(pendingIds.length, 2);
  store.transaction(() => {
    for (let index = 0; index < 1001; index++) {
      const occurredAt = initial + (index + 1) * SECOND;
      const eventId = `history-source-${index}`, reminderId = `history-reminder-${index}`;
      store.db.prepare("INSERT INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES (?,?,'user_message',?,?,?,'done')")
        .run(eventId, `history-input-${index}`, JSON.stringify({ text: '过往已完成的提醒' }), occurredAt, occurredAt);
      const message = store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id,proactive) VALUES (?,0,'out',?,?,?,1)")
        .run(`history-batch-${index}`, '一条已投递的历史提醒。', occurredAt + 500, eventId);
      store.db.prepare("INSERT INTO reminders(id,source_event_id,request_text,delivery_text,created_at,due_at,status,origin,message_id,delivered_at,updated_at) VALUES (?,?,?,?,?,?,'delivered','request',?,?,?)")
        .run(reminderId, eventId, '过往已完成的提醒', '一条已投递的历史提醒。', occurredAt, occurredAt + 500, Number(message.lastInsertRowid), occurredAt + 500, occurredAt + 500);
    }
  });
  at(f.kernel, 'linche', initial + 30 * MINUTE);
  assert.deepEqual(reminders(f.kernel).filter(reminder => reminder.status === 'pending').map(reminder => reminder.id).sort(), pendingIds);
  const snapshot = await f.kernel.dispatch('diagnostics', { id: 'linche' }) as any;
  assert.deepEqual(snapshot.detail.reminders.slice(0, 2).map((reminder: any) => reminder.id).sort(), pendingIds);
  let selectedIds: string[] | undefined;
  f.kernel.providers.set('linche', { decide: async context => {
    selectedIds = context.trigger.body.reminderCancellationIds as string[];
    return { decision: { messages: ['好，待提醒的约定都取消。'], summary: '取消用户明确指定的全部待办。', nextWakeMinutes: 720,
      reminder: { action: 'cancel', reason: '用户要求取消所有提醒。' } } };
  } });
  await f.kernel.dispatch('send', { id: 'linche', text: '取消所有提醒。' });
  await f.kernel.tickInstance('linche');
  assert.deepEqual(selectedIds?.sort(), pendingIds);
  assert.equal(f.kernel.status('linche').pendingReminders, 0);
  for (const id of pendingIds) assert.equal((store.db.prepare('SELECT status FROM reminders WHERE id=?').get(id) as any).status, 'cancelled');
});

test('declining, malformed or late decisions and failed model calls cannot persist a false reminder promise', async t => {
  for (const scenario of ['decline', 'malformed', 'late_acceptance', 'provider_failure'] as const) {
    await t.test(scenario, async child => {
      const f = await fixture(child);
      f.kernel.providers.set('linche', { decide: async () => {
        if (scenario === 'provider_failure') throw new Error('test provider unavailable');
        if (scenario === 'malformed') return { decision: { ...accepted().decision, nextWakeMinutes: Number.NaN } };
        if (scenario === 'late_acceptance') {
          at(f.kernel, 'linche', f.kernel.now(f.kernel.store('linche')) + 181 * SECOND);
          return accepted();
        }
        return { decision: { messages: ['这次我没法接下这个提醒。'], summary: '明确拒绝，不保存任务。', nextWakeMinutes: 720, reminder: { action: 'decline', reason: '本次不接受提醒。' } } };
      } });
      await f.kernel.dispatch('send', { id: 'linche', text: requestText });
      await f.kernel.tickInstance('linche');
      assert.equal(reminders(f.kernel).length, 0);
      assert.equal(outgoing(f.kernel).some(message => message.text === accepted().decision.messages[0]), false);
      assert.equal(outgoing(f.kernel).length, scenario === 'decline' ? 1 : 0);
    });
  }
});

test('ordinary proactive messages are committed within a minute despite historical contact caps', async t => {
  const f = await fixture(t);
  const store = f.kernel.store('linche'), start = f.kernel.now(store);
  store.set('config', { ...store.config, minContactMinutes: 60, maxUnansweredBatches: 2 });
  store.set('last_contact_at', start);
  store.set('unanswered_batches', 99);
  f.kernel.providers.set('linche', { decide: async () => ({ decision: { messages: ['忽然又想起一件小事。'], summary: '决定主动补充一句。', nextWakeMinutes: 1 / 60 } }) });
  at(f.kernel, 'linche', start + 10 * SECOND);
  const event = store.enqueue('wake', { reason: '主动想分享一个新念头' }, 'test-short-contact', start + 10 * SECOND);
  await f.kernel.tickInstance('linche');
  assert.equal(outgoing(f.kernel).filter(message => message.sourceEventId === event.eventId).length, 1);
  const run = (store.inspect('runs') as any[]).find(run => run.event_id === event.eventId);
  assert.equal(run.status, 'completed');
  assert.equal(run.decision.messageDisposition, 'stored');
  assert.equal(store.get<number>('next_wake_at'), start + 11 * SECOND, 'one-second wake intervals remain expressible');
});
