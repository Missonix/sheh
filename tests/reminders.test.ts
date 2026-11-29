import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { applyReminderRequest, cancelReminder, listReminders, parseReminderRequest, processDueReminders } from '../src/reminders.ts';

const NOW = Date.UTC(2026, 8, 11, 1);
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'ssai-reminders-'));
  const store = new Store(dir);
  store.set('config', { id: 'reminder-fixture', paused: false, clock: 'test', testNow: NOW,
    quietHours: { startHour: 0, endHour: 23 }, maxDailyCalls: 0, maxUnansweredBatches: 0, minContactMinutes: 999 });
  store.set('state', { version: 71, updatedAt: NOW, emotion: { valence: 0, arousal: 0.2 }, goals: [] });
  store.set('unanswered_batches', 9);
  store.set('last_contact_at', NOW);
  return { store, dir, cleanup: async () => { store.close(); await rm(dir, { recursive: true, force: true }); } };
}
function register(store: Store, text = '三分钟后提醒我看看有没有到站', receivedAt = NOW, now = NOW, options = {}) {
  const source = store.enqueue('user_message', { text }, `test:${Math.random()}`, receivedAt);
  const result = store.transaction(() => applyReminderRequest(store, source.eventId, text, receivedAt, now, options));
  return { source, result };
}

test('explicit relative reminders use received time and common exact Chinese and Arabic durations', () => {
  for (const [text, seconds] of [
    ['1秒后提醒我', 1], ['三分钟后提醒我', 180], ['二十四小时后提醒我', 86_400],
    ['四十八小时后提醒我', 172_800], ['1000小时后提醒我', 3_600_000],
    ['半分钟后提醒我', 30], ['半小时后提醒我', 1800], ['一个半小时后提醒我', 5400],
    ['一个小时后提醒我', 3600], ['一小时半后提醒我', 5400], ['1.5分钟后提醒我', 90],
    ['三点五分钟后提醒我', 210], ['一百二十秒后提醒我', 120], ['两分钟以后提醒我', 120],
    ['好吧, 对了等会儿3分钟后你能提醒我一下吗?我在座地铁怕坐过站了', 180],
    ['请在３分钟之后帮我提醒我看一下水烧开没', 180],
    ['别忘了三分钟后提醒我', 180], ['不要忘记半小时后提醒我', 1800],
    ['请提醒我三分钟后看看有没有到站', 180], ['请提醒我在半小时后出门', 1800],
    ['在三分钟后，提醒我一下', 180], ['你能提醒我，在三分钟后看看站名吗', 180],
  ] as const) {
    const request = parseReminderRequest(text, NOW);
    assert.equal(request?.kind, 'schedule', text);
    if (request?.kind !== 'schedule') continue;
    assert.equal(request.delaySeconds, seconds, text);
    assert.equal(request.dueAt, NOW + seconds * 1000, text);
    assert.equal(request.requestText, text);
  }
});

test('vague, multiple, negative, quoted, reported and hypothetical times never become scheduled tasks', () => {
  for (const text of [
    '等会提醒我', '明天提醒我', '大概三分钟后提醒我', '三分钟左右后提醒我', '三五分钟后提醒我',
    '三到五分钟后提醒我', '3分钟后提醒我，5分钟后再提醒我', '一小时三十分钟后提醒我',
    '3分钟后提醒我，下午3点也提醒我', '0秒后提醒我', '0.5秒后提醒我',
    '99999999999999999999小时后提醒我',
    '不是让你三分钟后提醒我', '三分钟后不要提醒我', '三分钟后不用提醒我',
    '如果我说三分钟后提醒我，你会怎么办？', '比如三分钟后提醒我这种句子',
    '他说“三分钟后提醒我”', '“三分钟后提醒我”', '昨天三分钟后提醒我这个约定没成功',
    '我之前说三分钟后提醒我', '上次三分钟后提醒我这件事没有发生', '三分钟后提醒我这句话是什么意思',
    '三分钟后提醒我和五分钟后提醒我选哪个好',
    '明天三分钟后提醒我', '至少三分钟后提醒我', '这个例子是三分钟后提醒我',
  ]) assert.notEqual(parseReminderRequest(text, NOW)?.kind, 'schedule', text);
  assert.equal(parseReminderRequest('今天海边天气真好', NOW), null);
  assert.equal(parseReminderRequest('谢谢你提醒我带相机', NOW), null);
  assert.equal(parseReminderRequest('如果取消所有提醒，会怎样？', NOW), null);
  assert.equal(parseReminderRequest('她说“取消提醒”', NOW), null);
  assert.throws(() => parseReminderRequest('三分钟后提醒我', NaN), /timestamp/);
});

test('cancel requests are explicit and distinguish latest, all and ambiguous only', () => {
  assert.deepEqual(parseReminderRequest('刚才那个提醒取消，不用提醒我了。', NOW), { kind: 'cancel', scope: 'latest' });
  assert.deepEqual(parseReminderRequest('取消所有提醒', NOW), { kind: 'cancel', scope: 'all' });
  assert.deepEqual(parseReminderRequest('不用提醒我了', NOW), { kind: 'cancel', scope: 'only' });
  assert.deepEqual(parseReminderRequest('取消提醒', NOW), { kind: 'cancel', scope: 'only' });
  assert.equal(parseReminderRequest('我想了解如何取消提醒', NOW), null);
  assert.equal(parseReminderRequest('提醒已经取消了', NOW), null);
  assert.equal(parseReminderRequest('我已经取消了提醒', NOW), null);
});

test('cancellation mentioned inside reminder content does not cancel existing agreements', () => {
  for (const [text, seconds] of [
    ['20分钟后提醒我检查控制台取消按钮', 1200],
    ['三分钟后提醒我取消订单', 180],
    ['提醒我在三分钟后取消订单', 180],
    ['三分钟后提醒我取消其他提醒', 180],
    ['三分钟后提醒我研究如何取消订单', 180],
  ] as const) {
    const request = parseReminderRequest(text, NOW);
    assert.equal(request?.kind, 'schedule', text);
    if (request?.kind === 'schedule') assert.equal(request.dueAt, NOW + seconds * 1000);
  }
  for (const text of ['取消提醒', '把刚才的提醒取消', '请把刚才的提醒给我取消', '刚才那个提醒取消，不用提醒我了。']) {
    assert.equal(parseReminderRequest(text, NOW)?.kind, 'cancel', text);
  }
  for (const text of ['提醒已经取消了', '刚才把提醒取消了', '我已经取消了提醒', '我取消过刚才那个提醒', '昨天取消提醒以后就好了']) {
    assert.equal(parseReminderRequest(text, NOW), null, text);
  }
});

test('delivery quotes a bounded original request and does not invent external knowledge', () => {
  const request = parseReminderRequest(`三分钟后提醒我，我在地铁上怕坐过站。${'附加描述'.repeat(100)}`, NOW);
  assert.equal(request?.kind, 'schedule');
  if (request?.kind !== 'schedule') return;
  assert.ok(request.deliveryText.length < 220);
  assert.match(request.deliveryText, /你让我提醒你：“三分钟后提醒我/);
  assert.match(request.deliveryText, /…”$/);
  assert.doesNotMatch(request.deliveryText, /地铁(?:已经)?到站了|你到站了/);
});

test('registration is transactional, idempotent and silent; custom accepted wording is saved', async () => {
  const { store, cleanup } = await fixture();
  try {
    const originalState = store.state;
    const { source, result } = register(store, '三分钟后提醒我', NOW, NOW + 20_000, { deliveryText: '约好的三分钟到了，看看站名？' });
    assert.equal(result?.kind, 'schedule');
    const reminder = listReminders(store)[0];
    assert.equal(reminder.dueAt, NOW + 180_000);
    assert.equal(reminder.expiresAt, null);
    assert.equal(reminder.deliveryText, '约好的三分钟到了，看看站名？');
    assert.deepEqual(store.messages(), []);
    assert.deepEqual(store.state, originalState);
    assert.equal((store.db.prepare('SELECT status FROM events WHERE id=?').get(source.eventId) as any).status, 'pending');
    assert.deepEqual(store.transaction(() => applyReminderRequest(store, source.eventId, '三分钟后提醒我', NOW, NOW + 30_000)), result);
    assert.equal(listReminders(store).length, 1);
    assert.deepEqual(listReminders(store, 10, source.eventId), [reminder]);
    assert.deepEqual(listReminders(store, 10, 'not-this-event'), []);

    const rollback = store.enqueue('user_message', { text: '一秒后提醒我' }, 'rollback', NOW);
    assert.throws(() => store.transaction(() => { applyReminderRequest(store, rollback.eventId, '一秒后提醒我', NOW, NOW); throw new Error('decision rejected'); }), /decision rejected/);
    assert.equal(listReminders(store).length, 1);
    assert.equal(store.db.prepare('SELECT 1 FROM reminder_requests WHERE source_event_id=?').get(rollback.eventId), undefined);
    assert.throws(() => register(store, '三秒后提醒我', NOW, NOW, { deliveryText: { text: 'unsafe shape' } }), /deliveryText/);
    assert.equal(listReminders(store).length, 1);
  } finally { await cleanup(); }
});

test('due delivery writes one linked event and message atomically and ignores non-pause social controls', async () => {
  const { store, cleanup } = await fixture();
  try {
    const originalState = store.state;
    const { source, result } = register(store);
    const id = result!.reminderIds[0];
    assert.deepEqual(processDueReminders(store, NOW + 179_999), { deliveredIds: [], missedIds: [] });
    assert.deepEqual(processDueReminders(store, NOW + 180_000), { deliveredIds: [id], missedIds: [] });
    assert.deepEqual(processDueReminders(store, NOW + 181_000), { deliveredIds: [], missedIds: [] });
    const reminder = listReminders(store)[0];
    const messages = store.messages();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, reminder.messageId);
    assert.equal(messages[0].reminderId, id);
    assert.equal(messages[0].proactive, true);
    assert.equal(messages[0].batchId, `reminder:${id}`);
    assert.equal(reminder.status, 'delivered');
    assert.equal(reminder.deliveredAt, NOW + 180_000);
    const event = store.db.prepare('SELECT * FROM events WHERE id=?').get(messages[0].sourceEventId) as any;
    assert.equal(event.kind, 'reminder');
    assert.equal(event.status, 'done');
    assert.equal(event.created_at, NOW + 180_000);
    assert.equal(event.due_at, NOW + 180_000);
    assert.deepEqual(JSON.parse(event.body), { reminderId: id, sourceEventId: source.eventId, dueAt: NOW + 180_000 });
    assert.equal(store.get('unanswered_batches'), 9);
    assert.equal(store.get('last_contact_at'), NOW + 180_000);
    assert.deepEqual(store.state, originalState);
    assert.equal(cancelReminder(store, id, NOW + 181_000), false);
  } finally { await cleanup(); }
});

test('outbox failure rolls back event, reminder and last contact together and retries exactly once', async () => {
  const { store, cleanup } = await fixture();
  try {
    const { result } = register(store, '一秒后提醒我');
    const id = result!.reminderIds[0];
    store.db.exec("CREATE TRIGGER fail_reminder_message BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'fixture outbox unavailable'); END");
    assert.throws(() => processDueReminders(store, NOW + 1000), /fixture outbox unavailable/);
    assert.equal(listReminders(store)[0].status, 'pending');
    assert.equal(store.db.prepare("SELECT id FROM events WHERE kind='reminder'").get(), undefined);
    assert.equal(store.get('last_contact_at'), NOW);
    store.db.exec('DROP TRIGGER fail_reminder_message');
    assert.deepEqual(processDueReminders(store, NOW + 2000), { deliveredIds: [id], missedIds: [] });
    assert.equal(store.messages().length, 1);
  } finally { await cleanup(); }
});

test('pause respects the model-selected expiry and never sends after that explicit deadline', async () => {
  const { store, cleanup } = await fixture();
  try {
    const first = register(store, '一秒后提醒我', NOW, NOW, { expiresAt: NOW + 61_000 }).result!.reminderIds[0];
    store.set('config', { ...store.config, paused: true });
    assert.deepEqual(processDueReminders(store, NOW + 1000), { deliveredIds: [], missedIds: [] });
    assert.equal(listReminders(store)[0].status, 'pending');
    store.set('config', { ...store.config, paused: false });
    assert.deepEqual(processDueReminders(store, NOW + 60_999), { deliveredIds: [first], missedIds: [] });
    const second = register(store, '一秒后提醒我', NOW + 61_000, NOW + 61_000, { expiresAt: NOW + 122_000 }).result!.reminderIds[0];
    store.set('config', { ...store.config, paused: true });
    assert.deepEqual(processDueReminders(store, NOW + 122_000), { deliveredIds: [], missedIds: [second] });
    store.set('config', { ...store.config, paused: false });
    assert.deepEqual(processDueReminders(store, NOW + 123_000), { deliveredIds: [], missedIds: [] });
    assert.equal(listReminders(store)[0].reason, 'delivery_window_elapsed');
    assert.equal(store.messages().length, 1);
  } finally { await cleanup(); }
});

test('multiple pending cancellation requires scope and replay cannot cancel a later agreement', async () => {
  const { store, cleanup } = await fixture();
  try {
    const first = register(store).result!.reminderIds[0];
    const second = register(store, '四分钟后提醒我', NOW + 1, NOW + 1).result!.reminderIds[0];
    const ambiguous = register(store, '不用提醒我了').result!;
    assert.equal(ambiguous.kind, 'unsupported');
    assert.equal(ambiguous.reason, 'ambiguous_cancellation');
    assert.ok(listReminders(store).every(reminder => reminder.status === 'pending'));
    const latest = register(store, '刚才那个提醒取消，不用提醒我了。');
    assert.deepEqual(latest.result!.reminderIds, [second]);
    const third = register(store, '五分钟后提醒我', NOW + 2, NOW + 2).result!.reminderIds[0];
    assert.deepEqual(store.transaction(() => applyReminderRequest(store, latest.source.eventId, '刚才那个提醒取消，不用提醒我了。', NOW, NOW + 3)), latest.result);
    assert.equal(listReminders(store).find(reminder => reminder.id === third)!.status, 'pending');
    const all = register(store, '取消所有提醒').result!;
    assert.deepEqual(new Set(all.reminderIds), new Set([first, third]));
    assert.ok(listReminders(store).every(reminder => reminder.status === 'cancelled'));
    assert.equal(cancelReminder(store, second, NOW + 10), false);
    assert.deepEqual(processDueReminders(store, NOW + 200_000).deliveredIds, []);
  } finally { await cleanup(); }
});

test('model-accepted agreements have no fixed count cap and replay still creates only one task', async () => {
  const { store, cleanup } = await fixture();
  try {
    for (let index = 0; index < 20; index++) assert.equal(register(store).result!.kind, 'schedule');
    const additional = register(store);
    assert.equal(additional.result!.kind, 'schedule');
    assert.equal(additional.result!.reminderIds.length, 1);
    assert.equal(listReminders(store).length, 21);
    cancelReminder(store, listReminders(store)[0].id, NOW + 10);
    assert.deepEqual(store.transaction(() => applyReminderRequest(store, additional.source.eventId, '三分钟后提醒我看看有没有到站', NOW, NOW + 20)), additional.result);
    assert.equal(listReminders(store).length, 21);
    assert.equal(register(store).result!.kind, 'schedule');
    assert.equal(listReminders(store).length, 22);
  } finally { await cleanup(); }
});

test('omitted or null expiration stays pending across downtime and delivers on resume', async () => {
  const { store, cleanup } = await fixture();
  try {
    const first = register(store, '一秒后提醒我').result!.reminderIds[0];
    const second = register(store, '两秒后提醒我', NOW, NOW, { expiresAt: null }).result!.reminderIds[0];
    assert.ok(listReminders(store).every(reminder => reminder.expiresAt === null));
    store.set('config', { ...store.config, paused: true });
    assert.deepEqual(processDueReminders(store, NOW + 2 * 86_400_000), { deliveredIds: [], missedIds: [] });
    assert.ok(listReminders(store).every(reminder => reminder.status === 'pending'));
    store.set('config', { ...store.config, paused: false });
    assert.deepEqual(processDueReminders(store, NOW + 3 * 86_400_000), { deliveredIds: [first, second], missedIds: [] });
    assert.equal(store.messages().length, 2);
    assert.equal(listReminders(store).find(reminder => reminder.id === first)!.dueAt, NOW + 1000);
    assert.deepEqual(processDueReminders(store, NOW + 4 * 86_400_000), { deliveredIds: [], missedIds: [] });
  } finally { await cleanup(); }
});

test('explicit expiration must be a valid timestamp after the original due time', async () => {
  const { store, cleanup } = await fixture();
  try {
    for (const expiresAt of [NaN, Infinity, -1, NOW + 1000, NOW + 999, 'tomorrow']) {
      assert.throws(() => register(store, '一秒后提醒我', NOW, NOW, { expiresAt }), /expiresAt/);
    }
    assert.equal(listReminders(store).length, 0);
    assert.equal(store.db.prepare('SELECT * FROM reminder_requests').all().length, 0);
    const result = register(store, '一秒后提醒我', NOW, NOW, { expiresAt: NOW + 1001 }).result!;
    assert.equal(result.kind, 'schedule');
    assert.equal(listReminders(store)[0].expiresAt, NOW + 1001);
  } finally { await cleanup(); }
});

test('late model acceptance and legacy audit never create future promises or overwrite source events', async () => {
  const { store, cleanup } = await fixture();
  try {
    const late = register(store, '三分钟后提醒我', NOW, NOW + 181_000);
    assert.equal(late.result!.kind, 'unsupported');
    assert.equal(late.result!.reason, 'accepted_after_due');
    assert.equal(listReminders(store)[0].status, 'missed');
    const old = register(store, '半小时后提醒我', NOW, NOW + 3_600_000, { legacyAudit: true });
    assert.equal(old.result!.acknowledgement, '');
    const record = listReminders(store, 100, old.source.eventId)[0];
    assert.equal(record.origin, 'legacy_audit');
    assert.equal(record.status, 'missed');
    assert.equal(record.dueAt, NOW + 1_800_000);
    assert.equal((store.db.prepare('SELECT status FROM events WHERE id=?').get(old.source.eventId) as any).status, 'pending');
    assert.equal(register(store, '三分钟后提醒我', NOW, NOW + 1000, { legacyAudit: true }).result, null);
    assert.equal(register(store, '取消所有提醒', NOW, NOW + 1000, { legacyAudit: true }).result, null);
    assert.equal(register(store, '谢谢你提醒我', NOW, NOW + 1000, { legacyAudit: true }).result, null);
    assert.equal(listReminders(store).length, 2);
    assert.deepEqual(store.messages(), []);
    assert.deepEqual(processDueReminders(store, NOW + 3_600_001), { deliveredIds: [], missedIds: [] });
  } finally { await cleanup(); }
});

test('reopen preserves delivered idempotency and another instance cannot observe or cancel a reminder', async () => {
  const setup = await fixture();
  const other = await fixture();
  let store = setup.store;
  try {
    const id = register(store, '一秒后提醒我').result!.reminderIds[0];
    processDueReminders(store, NOW + 1000);
    store.close();
    store = new Store(setup.dir);
    assert.deepEqual(processDueReminders(store, NOW + 2000), { deliveredIds: [], missedIds: [] });
    assert.equal(store.messages().length, 1);
    assert.equal(listReminders(store)[0].id, id);
    assert.deepEqual(listReminders(other.store), []);
    assert.equal(cancelReminder(other.store, id, NOW + 3000), false);
  } finally { store.close(); await rm(setup.dir, { recursive: true, force: true }); await other.cleanup(); }
});
