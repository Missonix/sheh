import type { Store } from './store.ts';
import type { NovelEntry } from './narrative-types.ts';
import { messageAwareness } from './message-awareness.ts';
import { conversationProgress } from './diagnostics.ts';
import { temporalCorrection } from './narrative-temporal-store.ts';

export const TRACE_LANES = ['narrative', 'user', 'perception', 'psychology', 'speech', 'action', 'tool', 'system'] as const;
export type TraceLane = typeof TRACE_LANES[number];
export type TraceView = 'all' | 'narrative' | 'character' | 'conversation' | 'user' | 'tools';
export interface TraceItem extends NovelEntry { lane: TraceLane; label: string; sourceEventStatus: string | null; error: string | null }
export interface TraceQuery { view?: TraceView; lane?: TraceLane; q?: string; before?: number; limit?: number }
export type TraceTimelineQuery = Pick<TraceQuery, 'view' | 'lane' | 'q'>;
export interface TraceSpan {
  id: string; seq: number; lane: TraceLane; kind: NovelEntry['kind']; at: number;
  startAt: number; endAt: number | null; durationMs: number | null;
  durationSource: 'model' | 'tool_lifecycle' | null;
  runId: string | null; actionId: string | null; status: string | null;
}
const VIEWS: TraceView[] = ['all', 'narrative', 'character', 'conversation', 'user', 'tools'];
const LANE_SQL = `CASE kind
  WHEN 'world' THEN 'narrative' WHEN 'npc_action' THEN 'narrative' WHEN 'npc_thought' THEN 'narrative'
  WHEN 'user_message' THEN 'user' WHEN 'perception' THEN 'perception'
  WHEN 'psychology' THEN 'psychology' WHEN 'dream' THEN 'psychology'
  WHEN 'speech' THEN 'speech' WHEN 'delivery' THEN 'speech'
  WHEN 'embodied' THEN 'action' WHEN 'reminder' THEN 'action'
  WHEN 'tool_request' THEN 'tool' WHEN 'tool_result' THEN 'tool' ELSE 'system' END`;
const VIEW_LANES: Record<TraceView, readonly TraceLane[]> = {
  all: TRACE_LANES, narrative: ['narrative'], character: ['perception', 'psychology', 'speech', 'action', 'tool'], conversation: ['user', 'speech'], user: ['user'], tools: ['tool'],
};
// Outgoing conversations require the persisted user outbox receipt. NPC or fictional
// speech never becomes a user conversation merely because it occupies the speech lane.
const CONVERSATION_SQL = `(kind='user_message' OR (
  (kind='delivery' OR (kind='speech' AND json_extract(body,'$.details.to')='user'))
  AND json_extract(body,'$.details.disposition')='stored'
  AND EXISTS (SELECT 1 FROM messages WHERE messages.id=json_extract(narrative_entries.body,'$.details.messageId')
    AND messages.source_event_id=narrative_entries.source_event_id AND messages.direction='out')
))`;
const KIND_LABELS: Record<NovelEntry['kind'], string> = {
  world: '事件叙事', npc_action: 'NPC 行为', npc_thought: 'NPC 心理', user_message: '用户输入',
  perception: '角色外部输入', psychology: '角色心理', dream: '梦境', speech: '角色语言',
  embodied: '角色动作', tool_request: '工具调用', tool_result: '工具结果', delivery: '角色消息',
  reminder: '提醒安排', migration: '历史迁移',
};
function lane(entry: NovelEntry): TraceLane {
  if (['world', 'npc_action', 'npc_thought'].includes(entry.kind)) return 'narrative';
  if (entry.kind === 'user_message') return 'user';
  if (entry.kind === 'perception') return 'perception';
  if (['psychology', 'dream'].includes(entry.kind)) return 'psychology';
  if (['speech', 'delivery'].includes(entry.kind)) return 'speech';
  if (['embodied', 'reminder'].includes(entry.kind)) return 'action';
  if (['tool_request', 'tool_result'].includes(entry.kind)) return 'tool';
  return 'system';
}
function item(row: { seq: number; body: string }, store: Store): TraceItem {
  const entry = { ...JSON.parse(row.body), seq: row.seq } as NovelEntry;
  const awareness=entry.kind==='user_message'?messageAwareness(store,entry.sourceEventId):undefined;
  const correction=temporalCorrection(store,entry.id);
  const event = store.db.prepare('SELECT status,error FROM events WHERE id=?').get(awareness?.processedEventId??entry.sourceEventId) as { status: string; error: string | null } | undefined;
  return { ...entry, ...(awareness||correction?{details:{...entry.details,...(awareness?{awareness}:{}),...(correction?{temporalCorrection:correction}:{})}}:{}), lane: lane(entry), label: entry.details?.legacyWorld ? '历史世界记录' : KIND_LABELS[entry.kind], sourceEventStatus: event?.status==='superseded'?'superseded':awareness?.readAt===null?'unread':event?.status ?? null, error: event?.error ?? null };
}
export function traceQuery(value: Record<string, unknown>): Required<Pick<TraceQuery, 'view' | 'q' | 'limit'>> & Pick<TraceQuery, 'before' | 'lane'> {
  if (Object.keys(value).some(key => !['id', 'view', 'lane', 'q', 'before', 'limit'].includes(key))) throw new Error('轨迹查询参数无效。');
  const view = value.view ?? 'all', q = value.q ?? '', limit = value.limit ?? 100, before = value.before;
  if (typeof view !== 'string' || !VIEWS.includes(view as TraceView)) throw new Error('轨迹筛选无效。');
  if (value.lane !== undefined && (typeof value.lane !== 'string' || !(TRACE_LANES as readonly string[]).includes(value.lane))) throw new Error('轨迹类型无效。');
  if (typeof q !== 'string' || q.length > 200 || q.includes('\0')) throw new Error('搜索内容须为不超过 200 字符的文本。');
  if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 100) throw new Error('轨迹分页 limit 须为 1–100 的整数。');
  if (before !== undefined && (!Number.isSafeInteger(before) || Number(before) < 1)) throw new Error('轨迹分页 before 须为正整数。');
  return { view: view as TraceView, q: q.trim(), limit: limit as number, ...(before === undefined ? {} : { before: before as number }), ...(value.lane === undefined ? {} : { lane: value.lane as TraceLane }) };
}
export function traceEntryId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 240 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('轨迹记录 ID 无效。');
  return value;
}

export function traceTimelineQuery(value: Record<string, unknown>): TraceTimelineQuery {
  if (Object.keys(value).some(key => !['id', 'view', 'lane', 'q'].includes(key))) throw new Error('完整轨迹不接受分页或额外参数。');
  const { view, lane, q } = traceQuery(value);
  return { view, q, ...(lane === undefined ? {} : { lane }) };
}

function traceFilter(query: TraceTimelineQuery) {
  const lanes = VIEW_LANES[query.view ?? 'all'];
  const where = [`(${LANE_SQL}) IN (${lanes.map(() => '?').join(',')})`];
  const parameters: Array<string | number> = [...lanes];
  if (query.view === 'conversation') where.push(CONVERSATION_SQL);
  if (query.lane) { where.push(`(${LANE_SQL})=?`); parameters.push(query.lane); }
  if (query.q) {
    where.push("(instr(lower(json_extract(body,'$.text')),lower(?))>0 OR instr(lower(id),lower(?))>0 OR instr(lower(source_event_id),lower(?))>0 OR instr(lower(coalesce(json_extract(body,'$.details'),'')),lower(?))>0)");
    parameters.push(query.q, query.q, query.q, query.q);
  }
  return { filter: where.join(' AND '), parameters };
}

function laneCounts(store: Store) {
  const counts = Object.fromEntries(TRACE_LANES.map(name => [name, 0])) as Record<TraceLane, number>;
  for (const row of store.db.prepare(`SELECT ${LANE_SQL} AS lane,count(*) AS n FROM narrative_entries GROUP BY lane`).all() as { lane: TraceLane; n: number }[]) counts[row.lane] = Number(row.n);
  return counts;
}

/** Complete lightweight history, with no page/body limit and only persisted timing facts. */
export function traceTimeline(store: Store, options: TraceTimelineQuery = {}) {
  const query = traceTimelineQuery(options as Record<string, unknown>);
  const { filter, parameters } = traceFilter(query);
  const counts = laneCounts(store);
  type TimingRun = { id: string; event_id: string; started_at: number; finished_at: number | null; status: string };
  const runs = new Map((store.db.prepare(`SELECT id,event_id,started_at,finished_at,status FROM runs WHERE event_id IN (SELECT source_event_id FROM narrative_entries WHERE ${filter})`).all(...parameters) as TimingRun[]).map(run => [run.id, run]));
  const rows = store.db.prepare(`WITH selected AS (
    SELECT id,seq,occurred_at AS at,kind,source_event_id,${LANE_SQL} AS lane,
      json_extract(body,'$.details.actionId') AS requested_action_id,json_extract(body,'$.details.messageId') AS message_id
    FROM narrative_entries WHERE ${filter}
  ) SELECT selected.*,CASE WHEN e.status='superseded' THEN 'superseded' WHEN attention.event_id IS NOT NULL AND attention.read_at IS NULL THEN 'unread' ELSE e.status END AS event_status,m.batch_id AS message_batch_id,
    a.id AS action_id,a.created_at AS action_created_at,a.finished_at AS action_finished_at,a.status AS action_status
    FROM selected LEFT JOIN message_awareness attention ON selected.kind='user_message' AND attention.event_id=selected.source_event_id
    LEFT JOIN events e ON e.id=coalesce(attention.processed_event_id,selected.source_event_id)
    LEFT JOIN messages m ON m.id=selected.message_id AND m.source_event_id=selected.source_event_id
    LEFT JOIN actions a ON a.id=coalesce(selected.requested_action_id,CASE WHEN selected.kind='tool_result' THEN json_extract(e.body,'$.actionId') END)
    ORDER BY selected.seq`).all(...parameters) as Array<{
      id: string; seq: number; at: number; kind: NovelEntry['kind']; source_event_id: string; lane: TraceLane;
      event_status: string | null; message_batch_id: string | null;
      action_id: string | null; action_created_at: number | null; action_finished_at: number | null; action_status: string | null;
    }>;
  const items: TraceSpan[] = rows.map(row => {
    const span: TraceSpan = { id: row.id, seq: row.seq, lane: row.lane, kind: row.kind, at: row.at,
      startAt: row.at, endAt: row.at, durationMs: null, durationSource: null, runId: null, actionId: null, status: row.event_status };
    // User input is an instantaneous input, not the duration of its later processing run.
    if (row.kind === 'user_message') return span;
    const generatedId = row.id.match(/^(?:narrator:|perception:)?(.+):\d+$/)?.[1];
    const candidate = (generatedId ? runs.get(generatedId) : undefined) ?? (row.message_batch_id ? runs.get(row.message_batch_id) : undefined);
    const run = candidate?.event_id === row.source_event_id ? candidate : undefined;
    if (run) {
      span.runId = run.id; span.status = run.status; span.startAt = run.started_at;
      span.endAt = run.finished_at; span.durationSource = 'model';
    }
    if (row.lane === 'tool' && row.action_id && row.action_created_at !== null) {
      span.actionId = row.action_id; span.status = row.action_status; span.startAt = row.action_created_at;
      span.endAt = row.action_finished_at; span.durationSource = 'tool_lifecycle';
    }
    if (span.durationSource && span.endAt !== null && span.endAt >= span.startAt) span.durationMs = span.endAt - span.startAt;
    // An invalid persisted interval is unknown, never a fabricated positive duration.
    if (span.endAt !== null && span.endAt < span.startAt) { span.endAt = null; span.durationMs = null; }
    return span;
  });
  let startAt: number | null = null, endAt: number | null = null;
  for (const span of items) {
    startAt = Math.min(startAt ?? Infinity, span.startAt, span.at);
    endAt = Math.max(endAt ?? -Infinity, span.endAt ?? span.startAt, span.at);
  }
  return { items, total: Object.values(counts).reduce((sum, n) => sum + n, 0), matchedCount: items.length, counts,
    bounds: { startAt, endAt, firstSeq: items[0]?.seq ?? null, lastSeq: items.at(-1)?.seq ?? null } };
}

/** Query the immutable ledger in SQLite, so filters and search cover every historical page. */
export function tracePage(store: Store, options: TraceQuery = {}) {
  const query = traceQuery(options as Record<string, unknown>);
  const { filter, parameters } = traceFilter(query);
  const counts = laneCounts(store);
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const aggregate = store.db.prepare(`SELECT count(*) AS n,min(occurred_at) AS firstAt,max(occurred_at) AS lastAt FROM narrative_entries WHERE ${filter}`).get(...parameters) as { n: number; firstAt: number | null; lastAt: number | null };
  const rows = store.db.prepare(`SELECT seq,body FROM narrative_entries WHERE ${filter} AND seq<? ORDER BY seq DESC LIMIT ?`).all(...parameters, query.before ?? Number.MAX_SAFE_INTEGER, query.limit + 1) as { seq: number; body: string }[];
  const hasMore = rows.length > query.limit;
  const items = rows.slice(0, query.limit).reverse().map(row => item(row, store));
  return { items, total, matchedCount: Number(aggregate.n), hasMore, nextBefore: items[0]?.seq ?? null, counts, firstAt: aggregate.firstAt, lastAt: aggregate.lastAt };
}

function parsed(row: unknown, keys: string[]): Record<string, any> | null {
  if (!row) return null;
  const result = { ...row as Record<string, unknown> };
  for (const key of keys) if (typeof result[key] === 'string') result[key] = JSON.parse(result[key] as string);
  return result;
}
function parsedRun(row: unknown) {
  const run = parsed(row, ['decision', 'usage']);
  return run ? { ...run, stateBefore: run.decision?.stateBefore ?? null, stateAfter: run.decision?.stateAfter ?? null, turn: run.decision?.turn ?? null } : null;
}
function runForEntry(store: Store, entry: TraceItem, message: Record<string, any> | null, processingEventId=entry.sourceEventId) {
  const generated = entry.id.match(/^(?:narrator:|perception:)?(.+):\d+$/)?.[1];
  let row = generated ? store.db.prepare('SELECT * FROM runs WHERE id=? AND event_id=?').get(generated, entry.sourceEventId) : undefined;
  if (!row && message?.batch_id) row = store.db.prepare('SELECT * FROM runs WHERE id=? AND event_id=?').get(message.batch_id, entry.sourceEventId);
  // A user input has no model result of its own, but its processing run is an exact event link.
  if (!row && entry.kind === 'user_message') row = store.db.prepare('SELECT * FROM runs WHERE event_id=? ORDER BY rowid DESC LIMIT 1').get(processingEventId);
  return parsedRun(row);
}

/** Historical facts only. Never fill missing snapshots with current role state. */
export function traceDetail(store: Store, value: unknown) {
  const id = traceEntryId(value);
  const row = store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as { seq: number; body: string } | undefined;
  if (!row) throw Object.assign(new Error('这条剧情轨迹记录不存在。'), { code: 'TRACE_ENTRY_NOT_FOUND' });
  const entry = item(row, store);
  const receivedEvent = parsed(store.db.prepare('SELECT * FROM events WHERE id=?').get(entry.sourceEventId), ['body']);
  const awareness=entry.kind==='user_message'?messageAwareness(store,entry.sourceEventId)??null:null;
  const processingEventId=awareness?.processedEventId??entry.sourceEventId;
  const event=processingEventId===entry.sourceEventId?receivedEvent:parsed(store.db.prepare('SELECT * FROM events WHERE id=?').get(processingEventId),['body'])??receivedEvent;
  const actionId = entry.details?.actionId ?? (entry.kind === 'tool_result' ? event?.body?.actionId : undefined);
  const action = typeof actionId === 'string' ? parsed(store.db.prepare('SELECT * FROM actions WHERE id=?').get(actionId), ['args', 'result']) : null;
  const messageId = entry.details?.messageId;
  let message = Number.isSafeInteger(messageId) ? parsed(store.db.prepare('SELECT * FROM messages WHERE id=? AND source_event_id=?').get(messageId as number, entry.sourceEventId), []) : null;
  if (!message && entry.kind === 'user_message') message = parsed(store.db.prepare("SELECT * FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(entry.sourceEventId), []);
  const run = runForEntry(store, entry, message,processingEventId);
  const runsCount = Number((store.db.prepare('SELECT count(*) AS n FROM runs WHERE event_id=?').get(processingEventId) as { n: number }).n);
  const runs = store.db.prepare('SELECT * FROM runs WHERE event_id=? ORDER BY started_at DESC,rowid DESC LIMIT 200').all(processingEventId).reverse().map(parsedRun);
  const correctionSources=(entry.details?.temporalCorrection as {sourceIds?:unknown}|undefined)?.sourceIds;
  const sourceIds = [...new Set([entry.id, entry.sourceEventId, processingEventId, ...entry.sourceIds, ...(Array.isArray(correctionSources)?correctionSources.filter((id:unknown):id is string=>typeof id==='string'):[])])];
  const placeholders = sourceIds.map(() => '?').join(',');
  const relatedFilter = `id<>? AND (source_event_id=? OR id IN (${placeholders}) OR source_event_id IN (${placeholders}) OR EXISTS (SELECT 1 FROM json_each(narrative_entries.body,'$.sourceIds') WHERE value=? OR value=?))`;
  const args = [entry.id, entry.sourceEventId, ...sourceIds, ...sourceIds, entry.id, entry.sourceEventId];
  const relatedCount = Number((store.db.prepare(`SELECT count(*) AS n FROM narrative_entries WHERE ${relatedFilter}`).get(...args) as { n: number }).n);
  const relatedEntries = (store.db.prepare(`SELECT seq,body FROM narrative_entries WHERE ${relatedFilter} ORDER BY seq LIMIT 200`).all(...args) as { seq: number; body: string }[]).map(row => item(row, store));
  const reply=entry.kind==='user_message'?store.db.prepare(`SELECT count(*) AS count,min(created_at) AS firstAt,max(created_at) AS lastAt,max(id) AS lastMessageId FROM messages WHERE direction='out' AND (source_event_id=? OR batch_id IN
    (SELECT s.run_id FROM conversation_steps s JOIN conversation_episodes e ON e.id=s.episode_id WHERE e.root_event_id=?))`).get(processingEventId,processingEventId):null;
  const conversation=entry.kind==='user_message'?conversationProgress(store,processingEventId):null;
  return { entry, record:{...JSON.parse(row.body),seq:row.seq}, run, runs, runsCount, runsTruncated: runsCount > runs.length, event, receivedEvent, action, message, awareness, messageDelivery:reply, conversation, relatedEntries, relatedCount, relatedHasMore: relatedCount > relatedEntries.length, context: null };
}
