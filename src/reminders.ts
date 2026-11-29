import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { appendNovel } from './narrative-store.ts';
import { sleepSnapshot, commitRestAction } from './sleep-state.ts';
import type { Reminder, ReminderApplication, ReminderRequest } from './reminder-types.ts';

const NUMBER = '(?:[零〇一二两三四五六七八九十百千万点\\d.]+(?:个?半|个)?|半)';
const UNIT = '(?:秒钟?|分钟?|小时|钟头)';
const contextual = /如果|假如|假设|要是|比如|例如|举个例|例子|例句|示例|设想|他说|她说|它说|(?:我|你)(?:之前|刚才)?说(?:过|的)?|曾经|昨天|上次|原话|转述|这句话|这句(?:话)?的意思|是否支持|能否支持|支持.{0,12}功能/;

function numberValue(raw: string): number | undefined {
  const value = raw.replaceAll('个', '').replaceAll('两', '二').replaceAll('〇', '零');
  if (value === '半') return 0.5;
  if (value.endsWith('半')) {
    const integer = numberValue(value.slice(0, -1));
    return integer !== undefined && Number.isInteger(integer) ? integer + 0.5 : undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  const digits: Record<string, number> = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (value in digits) return digits[value];
  if (value.includes('点')) {
    const parts = value.split('点');
    const integer = numberValue(parts[0]);
    if (parts.length !== 2 || integer === undefined || !/^[零一二三四五六七八九]+$/.test(parts[1])) return undefined;
    return integer + Number(`0.${[...parts[1]].map(char => digits[char]).join('')}`);
  }
  // Consecutive non-unit digits (三五分钟) are an estimate, not a precise duration.
  if (!/^(?:[一二三四五六七八九]万)?(?:[一二三四五六七八九]千)?零?(?:[一二三四五六七八九]百)?零?(?:[一二三四五六七八九]?十)?[零一二三四五六七八九]?$/.test(value)) return undefined;
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0, digit = 0;
  for (const char of value) {
    if (char in digits) digit = digits[char];
    else { total += (digit || 1) * units[char]; digit = 0; }
  }
  return total + digit;
}

function quoted(text: string, start: number, end: number): boolean {
  for (const match of text.matchAll(/(["'`])[\s\S]*?\1|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』/g)) {
    if (match.index! < end && match.index! + match[0].length > start) return true;
  }
  return false;
}

function time(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a nonnegative safe integer timestamp`);
}

/** Parse a user's explicit agreement request, never facts or model-generated prose. */
export function parseReminderRequest(text: string, receivedAt: number): ReminderRequest | null {
  time(receivedAt, 'receivedAt');
  if (typeof text !== 'string') throw new TypeError('reminder text must be a string');
  const compact = text.normalize('NFKC').trim();
  if (!compact.includes('提醒')) return null;
  const remindAt = compact.indexOf('提醒');
  if (contextual.test(compact.slice(0, remindAt + 2)) || /这句话|这句的意思/.test(compact.slice(remindAt))) return null;
  if (quoted(compact, remindAt, remindAt + 2)) return null;
  // “提醒我” starts the requested content, which can itself discuss cancellation.
  const reminderVerbAt = compact.search(/提醒(?:一下)?我/);
  const cancellationText = reminderVerbAt < 0 ? compact : compact.slice(0, reminderVerbAt);
  if (/(?:如何|怎么).{0,8}取消|取消(?:了|过).{0,8}提醒|提醒(?:已经|已|刚刚|刚才)?被?取消(?:了|过)/.test(cancellationText)) return null;

  const negativeCancellation = reminderVerbAt >= 0 && /(?:不用|不要|不必|无需|不需要|别)再?\s*$/.test(cancellationText)
    && /^提醒(?:一下)?我(?:了|啦|吧|。|！|!|$)/.test(compact.slice(reminderVerbAt));
  const explicitCancel = /取消.{0,16}提醒|提醒\s*(?:(?:都|全部|全都|请|帮我|给我|先)\s*)*取消/.test(cancellationText) || negativeCancellation;
  if (explicitCancel) {
    const scope = /所有|全部|一切/.test(cancellationText) ? 'all' : /最后|最新|最近|刚才|上一个/.test(cancellationText) ? 'latest' : 'only';
    return { kind: 'cancel', scope };
  }
  const intentText = compact.replace(/(?:不要|别)(?:忘记|忘了|忘)/g, '记得');
  if (/(?:不用|不要|不必|无需|不需要|别|不是让|不是要|没有让|没让).{0,12}提醒/.test(intentText)) return { kind: 'unsupported', reason: '这是否定提醒的表达，不会创建新提醒。' };
  if (/谢谢|感谢/.test(compact.slice(0, remindAt)) && !new RegExp(`${NUMBER}\\s*${UNIT}`).test(compact)) return null;

  const durations = [...compact.matchAll(new RegExp(`(${NUMBER})\\s*(${UNIT})(半)?`, 'g'))];
  if (durations.length !== 1) return { kind: 'unsupported', reason: durations.length > 1 ? '目前未能确定单个提醒的时间，需要结合每个约定分别明确。' : '请给出明确的相对时间，例如“三分钟后提醒我”。' };
  const match = durations[0];
  const start = match.index!;
  const before = compact.slice(0, start);
  const after = compact.slice(start + match[0].length);
  if (quoted(compact, start, start + match[0].length) || contextual.test(before)) return null;
  if (/大约|大概|差不多|左右|几|十几|二十几|约莫|不到|超过|至少|最多|明天|后天|下周/.test(before + match[0]) || /^(?:左右|上下|多)/.test(after)) return { kind: 'unsupported', reason: '提醒时间需要精确，不能使用大约、几分钟或左右。' };
  const timeFirst = /^(?:以后|之后|后)[\s，,]*你?\s*(?:能不能|可不可以|可以|能|帮我|记得)?\s*(?:再|给我)?\s*提醒(?:一下)?我/.test(after);
  const reminderFirst = /提醒(?:一下)?我[\s，,]*(?:在|等到)?\s*$/.test(before) && /^(?:以后|之后|后)(?!来)/.test(after);
  if (!timeFirst && !reminderFirst) {
    return { kind: 'unsupported', reason: '请明确说“多久后提醒我”，例如“三分钟后提醒我看看有没有到站”。' };
  }
  // Do not choose one side of a range or another absolute-time condition.
  if (/[\d一二三四五六七八九十](?:到|至|[-~～—])\s*$/.test(before) || /\d{1,2}[:：]\d{2}|[零一二三四五六七八九十\d]+点/.test(before + after)) {
    return { kind: 'unsupported', reason: '请只指定一个精确的相对提醒时间。' };
  }
  const quantity = numberValue(match[1]);
  const multiplier = match[2].startsWith('秒') ? 1 : match[2].startsWith('分') ? 60 : 3600;
  const delaySeconds = quantity === undefined ? NaN : (quantity + (match[3] ? 0.5 : 0)) * multiplier;
  if (!Number.isFinite(delaySeconds) || delaySeconds < 1 || !Number.isSafeInteger(delaySeconds * 1000) || !Number.isSafeInteger(receivedAt + delaySeconds * 1000)) {
    return { kind: 'unsupported', reason: '提醒时间须能换算成有效的时间戳，且至少为一秒。' };
  }
  const snippet = [...text.trim()];
  const quotedRequest = snippet.slice(0, 160).join('') + (snippet.length > 160 ? '…' : '');
  return { kind: 'schedule', dueAt: receivedAt + delaySeconds * 1000, delaySeconds, requestText: text,
    deliveryText: `到约定的时间了。你让我提醒你：“${quotedRequest}”` };
}

function fromRow(row: any): Reminder {
  return { id: row.id, sourceEventId: row.source_event_id, requestText: row.request_text, deliveryText: row.delivery_text,
    createdAt: row.created_at, dueAt: row.due_at, expiresAt: row.expires_at, status: row.status, origin: row.origin,
    ...(row.message_id === null ? {} : { messageId: row.message_id }), ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
    updatedAt: row.updated_at, ...(row.reason === null ? {} : { reason: row.reason }) };
}

export function listReminders(store: Store, limit = 100, eventId?: string): Reminder[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('reminder limit must be an integer between 1 and 1000');
  const rows = eventId === undefined
    ? store.db.prepare("SELECT * FROM reminders ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,created_at DESC,rowid DESC LIMIT ?").all(limit)
    : store.db.prepare("SELECT * FROM reminders WHERE source_event_id=? ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,created_at DESC,rowid DESC LIMIT ?").all(eventId, limit);
  return rows.map(fromRow);
}

export function cancelReminder(store: Store, id: string, now: number, sourceEventId?: string): boolean {
  time(now, 'now');
  return Boolean(store.db.prepare("UPDATE reminders SET status='cancelled',updated_at=?,reason='cancelled',cancelled_by_event_id=? WHERE id=? AND status='pending'")
    .run(now, sourceEventId ?? null, id).changes);
}

/** The caller owns the encompassing decision transaction. No acknowledgement is sent here. */
export function applyReminderRequest(store: Store, sourceEventId: string, text: string, receivedAt: number, now: number,
  options: { legacyAudit?: boolean; deliveryText?: string; expiresAt?: number | null; cancellationIds?: string[] } = {}): ReminderApplication | null {
  time(now, 'now');
  const saved = store.db.prepare('SELECT body FROM reminder_requests WHERE source_event_id=?').get(sourceEventId) as { body: string } | undefined;
  if (saved) return JSON.parse(saved.body);
  const request = parseReminderRequest(text, receivedAt);
  if (!request || (options.legacyAudit && (request.kind !== 'schedule' || request.dueAt > now))) return null;
  const save = (result: ReminderApplication): ReminderApplication => {
    store.db.prepare('INSERT INTO reminder_requests(source_event_id,kind,body) VALUES (?,?,?)').run(sourceEventId, result.kind, JSON.stringify(result));
    return result;
  };
  if (request.kind === 'unsupported') return save({ kind: 'unsupported', reminderIds: [], acknowledgement: request.reason, reason: request.reason });
  if (request.kind === 'cancel') {
    let ids: string[];
    if (options.cancellationIds !== undefined) {
      if (!Array.isArray(options.cancellationIds) || options.cancellationIds.some(id => typeof id !== 'string' || !id) || new Set(options.cancellationIds).size !== options.cancellationIds.length)
        throw new TypeError('cancellationIds must contain unique nonempty reminder IDs');
      ids = options.cancellationIds;
      if (ids.some(id => (store.db.prepare('SELECT status FROM reminders WHERE id=?').get(id) as { status: string } | undefined)?.status !== 'pending'))
        throw new Error('A selected reminder is no longer pending; do not cancel a different reminder');
    } else {
      const pending = store.db.prepare("SELECT id FROM reminders WHERE status='pending' ORDER BY created_at DESC,rowid DESC").all() as { id: string }[];
      if (request.scope === 'only' && pending.length > 1) return save({ kind: 'unsupported', reminderIds: [], acknowledgement: '有多个待提醒的约定，请说明取消最近一个还是全部。', reason: 'ambiguous_cancellation' });
      ids = (request.scope === 'all' ? pending : pending.slice(0, 1)).map(row => row.id);
    }
    for (const id of ids) cancelReminder(store, id, now, sourceEventId);
    return save({ kind: 'cancel', reminderIds: ids, acknowledgement: ids.length ? '已取消对应的提醒。' : '目前没有待提醒的约定。' });
  }
  const missed = request.dueAt <= now;
  const expiresAt = options.expiresAt ?? null;
  if (expiresAt !== null) {
    time(expiresAt, 'expiresAt');
    if (expiresAt <= request.dueAt) throw new RangeError('reminder expiresAt must be later than dueAt');
  }
  const deliveryText = options.deliveryText ?? request.deliveryText;
  if (typeof deliveryText !== 'string' || !deliveryText.trim() || deliveryText.length > 1200) throw new TypeError('reminder deliveryText must be nonempty text of at most 1200 characters');
  const id = randomUUID();
  const reason = missed ? (options.legacyAudit ? 'legacy_request_elapsed' : 'accepted_after_due') : null;
  store.db.prepare(`INSERT INTO reminders(id,source_event_id,request_text,delivery_text,created_at,due_at,expires_at,status,origin,updated_at,reason)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, sourceEventId, request.requestText, deliveryText, now, request.dueAt, expiresAt,
    missed ? 'missed' : 'pending', options.legacyAudit ? 'legacy_audit' : 'request', now, reason);
  return save({ kind: missed ? 'unsupported' : 'schedule', reminderIds: [id],
    acknowledgement: options.legacyAudit ? '' : missed ? '约定的提醒时间已经过去，这次未能及时登记。' : '已登记这次提醒。', ...(reason ? { reason } : {}) });
}

/** An accepted reminder is a persisted alarm and delivery, independent of new inference. */
export function processDueReminders(store: Store, now: number): { deliveredIds: string[]; missedIds: string[] } {
  time(now, 'now');
  return store.transaction(() => {
    const missedIds = (store.db.prepare("SELECT id FROM reminders WHERE status='pending' AND expires_at<=? ORDER BY due_at,rowid").all(now) as { id: string }[]).map(row => row.id);
    store.db.prepare("UPDATE reminders SET status='missed',updated_at=?,reason='delivery_window_elapsed' WHERE status='pending' AND expires_at<=?").run(now, now);
    const deliveredIds: string[] = [];
    if (store.config?.paused) return { deliveredIds, missedIds };
    const due = store.db.prepare("SELECT * FROM reminders WHERE status='pending' AND due_at<=? ORDER BY due_at,rowid").all(now) as any[];
    for (const reminder of due) {
      const dedup = `reminder:${reminder.id}`;
      const body = { reminderId: reminder.id, sourceEventId: reminder.source_event_id, dueAt: reminder.due_at };
      store.db.prepare("INSERT INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES (?,?,'reminder',?,?,?,'done') ON CONFLICT(dedup) DO NOTHING")
        .run(randomUUID(), dedup, JSON.stringify(body), now, reminder.due_at);
      const event = store.db.prepare('SELECT id FROM events WHERE dedup=?').get(dedup) as { id: string };
      if(store.config.lifeEngine==='narrative'&&store.config.lifeEnabled!==false){
        const before=sleepSnapshot(store,now);
        if(before.stage!=='awake'){
          const rest=commitRestAction(store,{kind:'rest',action:'wake',reason:'此前设定的提醒闹钟到点，醒来履行已确认的提醒。'},event.id,`alarm:${reminder.id}`,now);
          appendNovel(store,{id:`alarm-wake:${reminder.id}`,at:now,sourceEventId:event.id,author:'runtime',kind:'embodied',text:'此前设定的提醒闹钟响起，醒来履行提醒。',knownBy:['character'],sourceIds:[reminder.source_event_id],details:{alarm:true,reminderId:reminder.id,rest,previousStage:before.stage}});
        }
      }
      store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id,proactive) VALUES (?,0,'out',?,?,?,1) ON CONFLICT(batch_id,ordinal) DO NOTHING")
        .run(dedup, reminder.delivery_text, now, event.id);
      const message = store.db.prepare('SELECT id,created_at FROM messages WHERE batch_id=? AND ordinal=0').get(dedup) as { id: number; created_at: number };
      store.db.prepare("UPDATE reminders SET status='delivered',message_id=?,delivered_at=?,updated_at=?,reason=NULL WHERE id=? AND status='pending'")
        .run(message.id, message.created_at, now, reminder.id);
      deliveredIds.push(reminder.id);
      if(store.config.lifeEngine==='narrative'&&store.config.lifeEnabled!==false)appendNovel(store,{id:`reminder-delivery:${reminder.id}`,at:now,sourceEventId:event.id,author:'runtime',kind:'delivery',text:reminder.delivery_text,actorId:'character',knownBy:['character','user'],sourceIds:[reminder.source_event_id],details:{messageId:message.id,reminderId:reminder.id,dueAt:reminder.due_at,disposition:'stored'}});
    }
    if (deliveredIds.length) store.set('last_contact_at', Math.max(store.get<number>('last_contact_at') ?? 0, now));
    return { deliveredIds, missedIds };
  });
}
