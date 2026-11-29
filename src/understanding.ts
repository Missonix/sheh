import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './store.ts';
import { evidenceScore, evidenceTerms, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { markSemanticDirty, readSemanticLinks, semanticEnabled, semanticHash, type SemanticObject } from './semantic-store.ts';
import { validateNaturalEvidence, type NaturalEvidenceReference } from './subjective-evidence.ts';
import { projectUnderstandingEvidence } from './understanding-evidence.ts';
import { isUnderstandingRetired } from './understanding-curation.ts';

export type UnderstandingKind = 'person' | 'self' | 'activity' | 'thing' | 'idea' | 'event' | 'world';
/** A subjective paragraph, not a factual profile or a fixed relationship ladder. */
export interface UnderstandingUpdate {
  subject: string; kind: UnderstandingKind; text: string;
  /** The natural aspect being understood; different aspects develop independently. */
  aspect?: string;
  evidence?: NaturalEvidenceReference[];
  /** Literal words from a prior understanding of this same object. */
  corrects?: string;
  /** Complete current conclusion, independent of how long the experience is. */
  conclusion?: string;
}
export interface UnderstandingCommitContext {
  runId: string; triggerEventId: string; sourceIds: string[]; currentUserEventId?: string;
  /** Resolved from the actual model input; each element belongs only to its update. */
  sourcesByUpdate?: string[][];
}
export interface UnderstandingVisibility { currentUserEventId?: string }
interface JournalVisibility extends UnderstandingVisibility { includeRetired?: boolean }
export interface UnderstandingReference { subject: string; kind?: UnderstandingKind; aspect?: string; passage?: string; at?: number }
export interface UnderstandingSearch {
  subject?: string; kind?: UnderstandingKind; aspect?: string; query?: string; at?: number; offset?: number; limit?: number;
  /** Host may retain this timestamp when paging a search across turns. */
  asOf?: number;
}
export interface UnderstandingPassage {
  subject: string; kind: UnderstandingKind; aspect?: string; at: number; text: string; passage: string;
  originalChars: number; truncated: boolean;
  conclusion?: string;
  status?: 'historical' | 'reconsidered';
  revisionNote?: string;
}
export interface UnderstandingSearchPage {
  entries: UnderstandingPassage[]; total: number; hasMore: boolean; nextOffset?: number; asOf: number;
}
export interface UnderstandingReadPage extends UnderstandingPassage {
  offset: number; hasMore: boolean; nextOffset?: number;
}
export interface UnderstandingContext {
  subjects: Array<{
    subject: string; kind: UnderstandingKind; aspect?: string; latestAt: number; latest: string;
    latestContent: 'complete' | 'conclusion' | 'not_loaded'; latestOriginalChars: number;
    latestPassage?: string; latestNote?: string;
    recent: Array<{ at: number; text: string; status?: 'historical' | 'reconsidered'; revisionNote?: string }>;
  }>;
  omitted: number;
}
interface JournalRow {
  seq: number; dedup: string; run_id: string; event_id: string; subject: string; subject_key: string;
  kind: UnderstandingKind; aspect: string; text: string; occurred_at: number; source_ids: string;
  narrative_cutoff: number; message_cutoff: number; life_cutoff: number;
  conclusion: string | null; corrects_seq: number | null; evidence: string;
}
const KINDS = new Set<UnderstandingKind>(['person', 'self', 'activity', 'thing', 'idea', 'event', 'world']);
const GENERATED_FILE = /^(person|self|activity|thing|idea|event|world)-[\p{L}\p{N}_-]{1,48}-[a-f0-9]{20}\.md$/u;
const MAX_TEXT = 4000;
const MAX_CONCLUSION = 1000;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const subjectKey = (kind: UnderstandingKind, subject: string) => hash([kind, subject.normalize('NFKC').toLocaleLowerCase()]);

function cleanSubject(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('理解对象须为 1–100 字的自然名称');
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ');
}
function cleanAspect(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('理解方面须为 1–80 字的自然主题');
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ');
}
const aspectFields = (row: { aspect?: string }): { aspect?: string } => row.aspect ? { aspect: row.aspect } : {};
const dimensionKey = (row: JournalRow): string => hash([row.subject_key, row.aspect]);
function kind(value: unknown): UnderstandingKind {
  if (!KINDS.has(value as UnderstandingKind)) throw new Error('理解对象类型须为 person、self、activity、thing、idea、event 或 world');
  return value as UnderstandingKind;
}
function integer(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`${label} 超出范围`);
  return Number(value);
}
export function validateUnderstandingUpdates(value: unknown): UnderstandingUpdate[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4) throw new Error('每轮最多记录 4 段对象理解变化');
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('对象理解须包含 subject、kind、text');
    if (Object.keys(item).some(key => !['subject', 'kind', 'text', 'evidence', 'corrects', 'conclusion', 'aspect'].includes(key))) throw new Error('对象理解仅使用自然名称、类型、经历段落、原句依据和当下结论');
    if (typeof item.text !== 'string' || !item.text.trim() || item.text.length > MAX_TEXT || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item.text)) throw new Error('理解段落须为 1–4000 字的经历与感受');
    const update: UnderstandingUpdate = { subject: cleanSubject(item.subject), kind: kind(item.kind), text: item.text.trim() };
    if (item.aspect !== undefined) update.aspect = cleanAspect(item.aspect);
    for (const field of ['corrects', 'conclusion'] as const) if (item[field] !== undefined) {
      const limit = field === 'conclusion' ? MAX_CONCLUSION : MAX_TEXT;
      if (typeof item[field] !== 'string' || !item[field].trim() || item[field].length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item[field])) throw new Error(`${field} 须为 1–${limit} 字的完整自然表述`);
      update[field] = item[field].trim();
    }
    if (item.evidence !== undefined) update.evidence = validateNaturalEvidence(item.evidence, '这段理解的依据');
    return update;
  });
}

export function initializeUnderstandingStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS understanding_journal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, dedup TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL REFERENCES runs(id), event_id TEXT NOT NULL REFERENCES events(id),
      subject_key TEXT NOT NULL, subject TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
      occurred_at INTEGER NOT NULL, source_ids TEXT NOT NULL,
      narrative_cutoff INTEGER NOT NULL, message_cutoff INTEGER NOT NULL, life_cutoff INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS understanding_subject ON understanding_journal(subject_key,occurred_at,seq);
    CREATE INDEX IF NOT EXISTS understanding_subject_name ON understanding_journal(subject,occurred_at,seq);
    CREATE INDEX IF NOT EXISTS understanding_time ON understanding_journal(occurred_at,seq);
    CREATE TABLE IF NOT EXISTS understanding_terms (
      term TEXT NOT NULL, entry_seq INTEGER NOT NULL REFERENCES understanding_journal(seq), PRIMARY KEY(term,entry_seq)
    );
  `);
  const columns = new Set((store.db.prepare('PRAGMA table_info(understanding_journal)').all() as { name: string }[]).map(row => row.name));
  for (const [name, definition] of [['aspect', "TEXT NOT NULL DEFAULT ''"], ['conclusion', 'TEXT'], ['corrects_seq', 'INTEGER REFERENCES understanding_journal(seq)'], ['evidence', "TEXT NOT NULL DEFAULT '[]'"]] as const) {
    if (!columns.has(name)) store.db.exec(`ALTER TABLE understanding_journal ADD COLUMN ${name} ${definition}`);
  }
  store.db.exec('CREATE INDEX IF NOT EXISTS understanding_dimension ON understanding_journal(subject_key,aspect,occurred_at,seq)');
  store.db.exec('CREATE INDEX IF NOT EXISTS understanding_correction ON understanding_journal(corrects_seq,occurred_at,seq)');
}

function validatedSources(store: Store, value: unknown, at: number, currentUserEventId?: string): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 1024 || value.some(id => typeof id !== 'string' || !id || id.length > 240)) throw new Error('每段理解变化须绑定实际可见的经历依据');
  const sources = [...new Set(value as string[])].sort();
  if (sources.some(id => !resolveFullMemoryEvidence(store, id, at, currentUserEventId))) throw new Error('理解变化引用了未感知、已遗忘或不可用的经历');
  return sources;
}

function correctionTarget(store: Store, update: UnderstandingUpdate, at: number, options: UnderstandingVisibility, excludeEventId?: string): JournalRow | undefined {
  if (!update.corrects) return undefined;
  const matches = queryRows(store, { subject: update.subject, kind: update.kind }, at, options)
    .filter(row => row.event_id !== excludeEventId && row.aspect === (update.aspect ?? ''))
    .filter(row => row.text.includes(update.corrects!) || row.conclusion?.includes(update.corrects!));
  if (!matches.length) throw new Error('修正须引用同一对象同一方面当前可回想的旧理解原句，不能修正其他对象或编造旧判断');
  if (matches.length !== 1) throw new Error('多段旧理解包含这句原文，请先回想并提供能唯一定位的原句');
  return matches[0];
}

/** Host-only provenance for validating a natural correction before accepting a turn. */
export function resolveUnderstandingCorrection(store: Store, update: UnderstandingUpdate, at: number, options: UnderstandingVisibility = {}): { text: string; at: number; sourceIds: string[] } | undefined {
  const target = correctionTarget(store, validateUnderstandingUpdates([update])[0], at, options);
  return target ? { text: target.text, at: target.occurred_at, sourceIds: JSON.parse(target.source_ids) as string[] } : undefined;
}

/** Called inside the character commit transaction. No files or model calls here. */
export function commitUnderstandings(store: Store, updates: UnderstandingUpdate[], context: UnderstandingCommitContext, at: number): number {
  updates = validateUnderstandingUpdates(updates);
  if (!updates.length) return 0;
  integer(at, 0, 0, Number.MAX_SAFE_INTEGER, '记录时间');
  const run = store.db.prepare('SELECT event_id,status,purpose FROM runs WHERE id=?').get(context.runId) as { event_id: string; status: string; purpose: string } | undefined;
  if (!run || run.event_id !== context.triggerEventId || run.purpose !== 'character' || !['running', 'completed'].includes(run.status)) throw new Error('理解变化只能来自当前可提交的角色回合');
  if (context.sourcesByUpdate !== undefined && (!Array.isArray(context.sourcesByUpdate) || context.sourcesByUpdate.length !== updates.length)) throw new Error('每段理解须分别提供已解析的依据，不能错位复用其他段落的来源');
  if (updates.some(update => update.evidence) && context.sourcesByUpdate === undefined) throw new Error('自然原句依据必须由运行端逐段解析，不能退回全部上下文来源');
  // Resolve every target and source before inserting any row, also for callers
  // using this function outside a surrounding transaction.
  const bindings = updates.map((update, index) => {
    const sources = validatedSources(store, context.sourcesByUpdate?.[index] ?? context.sourceIds, at, context.currentUserEventId);
    const corrected = correctionTarget(store, update, at, { currentUserEventId: context.currentUserEventId }, context.triggerEventId);
    const inherited = corrected ? JSON.parse(corrected.source_ids) as string[] : [];
    return { corrected, sources: validatedSources(store, [...new Set([...sources, ...inherited])], at, context.currentUserEventId) };
  });
  const cutoffs = [store.get<number>('narrative_context_cutoff') ?? 0, store.get<number>('context_cutoff') ?? 0, store.get<number>('life_context_cutoff') ?? -1];
  const insert = store.db.prepare(`INSERT OR IGNORE INTO understanding_journal(dedup,run_id,event_id,subject_key,subject,kind,text,occurred_at,source_ids,narrative_cutoff,message_cutoff,life_cutoff,conclusion,corrects_seq,evidence,aspect) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const termInsert = store.db.prepare('INSERT OR IGNORE INTO understanding_terms(term,entry_seq) VALUES (?,?)');
  let written = 0;
  for (const [index, update] of updates.entries()) {
    const { corrected, sources } = bindings[index];
    const key = subjectKey(update.kind, update.subject);
    // Exact repetition of the same evidence is not a new change merely because a
    // later turn repeated it. Keep differently worded judgments and new evidence.
    const canonicalSources = (ids: string[]) => [...new Set(ids.map(id => {
      const source = resolveFullMemoryEvidence(store, id, at, context.currentUserEventId);
      return source?.aliasOf ?? id;
    }))].sort();
    const previous = store.db.prepare(`SELECT j.* FROM understanding_journal j JOIN runs r ON r.id=j.run_id
      WHERE j.subject_key=? AND j.aspect=? AND j.text=? AND j.conclusion IS ? AND j.corrects_seq IS ?
        AND j.narrative_cutoff=? AND j.message_cutoff=? AND j.life_cutoff=?
        AND ((r.status='completed' AND r.finished_at<=?) OR j.run_id=?)`).all(
      key, update.aspect ?? '', update.text, update.conclusion ?? null, corrected?.seq ?? null, ...cutoffs, at, context.runId) as unknown as JournalRow[];
    if (previous.some(row => row.occurred_at <= at && hash(canonicalSources(JSON.parse(row.source_ids))) === hash(canonicalSources(sources)))) continue;
    // The same accepted experience cannot become fresh evidence on retry.
    const dedup = hash([context.triggerEventId, key, update.text, ...(update.conclusion || corrected ? [update.conclusion ?? null, corrected?.seq ?? null] : []), ...(update.aspect ? ['aspect', update.aspect] : [])]);
    const result = insert.run(dedup, context.runId, context.triggerEventId, key, update.subject, update.kind, update.text, at, JSON.stringify(sources), ...cutoffs, update.conclusion ?? null, corrected?.seq ?? null, JSON.stringify(update.evidence ?? []), update.aspect ?? '');
    if (!result.changes) continue;
    const seq = Number(result.lastInsertRowid);
    for (const term of evidenceTerms(update.subject + ' ' + (update.aspect ?? '') + ' ' + update.text + ' ' + (update.conclusion ?? ''))) termInsert.run(term, seq);
    written++;
  }
  if (written) markSemanticDirty(store, at);
  return written;
}

function visible(store: Store, row: JournalRow, now: number, options: JournalVisibility): boolean {
  if (!options.includeRetired && isUnderstandingRetired(store, row.seq)) return false;
  if (row.occurred_at > now || row.narrative_cutoff !== (store.get<number>('narrative_context_cutoff') ?? 0)
    || row.message_cutoff !== (store.get<number>('context_cutoff') ?? 0) || row.life_cutoff !== (store.get<number>('life_context_cutoff') ?? -1)) return false;
  const run = store.db.prepare('SELECT status,finished_at FROM runs WHERE id=?').get(row.run_id) as { status: string; finished_at: number | null } | undefined;
  if (run?.status !== 'completed' || run.finished_at === null || run.finished_at > now) return false;
  const sources = JSON.parse(row.source_ids) as string[];
  return sources.length > 0 && sources.every(id => !!resolveFullMemoryEvidence(store, id, now, options.currentUserEventId));
}
/** An accepted correction retires a judgment even if the replacement's sources
 * later disappear. Losing a correction must not resurrect the old belief. */
function reconsidered(store: Store, row: JournalRow, now: number): boolean {
  return !!store.db.prepare(`SELECT 1 FROM understanding_journal j JOIN runs r ON r.id=j.run_id
    WHERE j.corrects_seq=? AND j.occurred_at<=? AND r.status='completed' AND r.finished_at<=?
      AND j.narrative_cutoff=? AND j.message_cutoff=? AND j.life_cutoff=? LIMIT 1`)
    .get(row.seq, now, now, row.narrative_cutoff, row.message_cutoff, row.life_cutoff);
}
function historyStatus(store: Store, row: JournalRow, now: number): Pick<UnderstandingPassage, 'status' | 'revisionNote'> {
  return reconsidered(store, row, now)
    ? { status: 'reconsidered', revisionNote: '这是当时的旧理解，后来已明确重新理解；保留作经历，不把它当作当前结论。' }
    : { status: 'historical', revisionNote: '这是记录当时的主观理解与感受，不证明他人的真实动机。' };
}
function queryRows(store: Store, args: UnderstandingSearch, now: number, options: JournalVisibility): JournalRow[] {
  const clauses = ['occurred_at<=?']; const params: Array<string | number> = [now];
  if (args.subject !== undefined) {
    const subject = cleanSubject(args.subject);
    if (args.kind !== undefined) { clauses.push('subject_key=?'); params.push(subjectKey(kind(args.kind), subject)); }
    else { clauses.push('subject=?'); params.push(subject); }
  } else if (args.kind !== undefined) { clauses.push('kind=?'); params.push(kind(args.kind)); }
  if (args.aspect !== undefined) { clauses.push('aspect=?'); params.push(cleanAspect(args.aspect)); }
  if (args.at !== undefined) { clauses.push('occurred_at=?'); params.push(integer(args.at, 0, 0, now, '经历时间')); }
  let query = '';
  if (args.query !== undefined) {
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 500 || /[\x00-\x1f\x7f]/.test(args.query)) throw new Error('查找内容须为 1–500 字');
    query = args.query.trim();
    const terms = evidenceTerms(query).slice(0, 128);
    if (terms.length) { clauses.push(`seq IN (SELECT entry_seq FROM understanding_terms WHERE term IN (${terms.map(() => '?').join(',')}))`); params.push(...terms); }
    else { clauses.push("(subject LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\' OR conclusion LIKE ? ESCAPE '\\' OR aspect LIKE ? ESCAPE '\\')"); const pattern = '%' + query.replace(/[\\%_]/g, '\\$&') + '%'; params.push(pattern, pattern, pattern, pattern); }
  }
  const rows = (store.db.prepare(`SELECT * FROM understanding_journal WHERE ${clauses.join(' AND ')} ORDER BY occurred_at DESC,seq DESC`).all(...params) as unknown as JournalRow[])
    .filter(row => visible(store, row, now, options));
  if (query) {
    // Expand only from a real local match. Cached semantic relations are recall
    // pointers, never new facts or a reason to run a judge on the chat path.
    if (rows.length && semanticEnabled('memory_index')) {
      const candidates = queryRows(store, { ...args, query: undefined }, now, options);
      const seeds = new Set(rows.map(row => `understanding:${row.seq}`));
      const links = readSemanticLinks(store, 'memory_index', candidates.map(row => semanticObject(store, row, now, options)), { now, subjects: [...seeds] });
      const related = new Set(links.filter(link => !['unrelated', 'uncertain'].includes(link.relation)).flatMap(link => [link.subjectId, link.targetId]));
      for (const row of candidates) if (related.has(`understanding:${row.seq}`) && !seeds.has(`understanding:${row.seq}`)) rows.push(row);
    }
    rows.sort((a, b) => evidenceScore(b.subject + ' ' + b.aspect + ' ' + b.text + ' ' + (b.conclusion ?? ''), query) - evidenceScore(a.subject + ' ' + a.aspect + ' ' + a.text + ' ' + (a.conclusion ?? ''), query) || b.occurred_at - a.occurred_at || b.seq - a.seq);
  }
  return rows;
}
function semanticObject(store: Store, row: JournalRow, now: number, options: UnderstandingVisibility): SemanticObject {
  const sourceIds = JSON.parse(row.source_ids) as string[];
  const value = { id: `understanding:${row.seq}`, kind: 'understanding' as const,
    text: `${historyStatus(store,row,now).revisionNote}\n对${row.subject}${row.aspect ? '在' + row.aspect + '方面' : ''}的理解与感受：${row.text}${row.conclusion ? '\n当时的完整结论：' + row.conclusion : ''}`, sourceIds, at: row.occurred_at, topic: row.subject };
  const sources = sourceIds.map(id => { const evidence = resolveFullMemoryEvidence(store, id, now, options.currentUserEventId); return evidence && [evidence.id, evidence.kind, evidence.at, evidence.text]; });
  return { ...value, version: semanticHash([value, row.dedup, row.narrative_cutoff, row.message_cutoff, row.life_cutoff, sources]) };
}
/** Host-only association objects. Every journal paragraph keeps its own source versions. */
export function understandingSemanticObjects(store: Store, now: number, options: UnderstandingVisibility = {}): SemanticObject[] {
  return queryRows(store, {}, now, options).map(row => semanticObject(store, row, now, options));
}
function excerpt(store: Store, row: JournalRow, now: number, query = ''): UnderstandingPassage {
  const lower = row.text.toLowerCase();
  const position = query ? Math.max(0, ...evidenceTerms(query).map(term => lower.indexOf(term)).filter(index => index >= 0).slice(0, 1)) : 0;
  const offset = Math.max(0, position - 160);
  const text = row.text.slice(offset, offset + 900);
  return { subject: row.subject, kind: row.kind, ...aspectFields(row), at: row.occurred_at, text, passage: text, originalChars: row.text.length, truncated: text.length !== row.text.length,
    ...(row.conclusion ? { conclusion: row.conclusion } : {}), ...historyStatus(store,row,now) };
}

/** Natural names, timestamps and literal passages only; never return host identifiers. */
export function searchUnderstandings(store: Store, args: UnderstandingSearch, now: number, options: UnderstandingVisibility = {}): UnderstandingSearchPage {
  const asOf = integer(args.asOf, now, 0, now, '查找时间');
  const offset = integer(args.offset, 0, 0, Number.MAX_SAFE_INTEGER, '分页位置');
  const limit = integer(args.limit, 12, 1, 40, '查找条数');
  // asOf fixes the selection window; current visibility is always evaluated now.
  const rows = queryRows(store, args, now, options).filter(row => row.occurred_at <= asOf);
  if (offset > rows.length) throw new Error('查找结果已变化，请从头查找');
  const entries: UnderstandingPassage[] = []; let bytes = 0;
  for (const row of rows.slice(offset, offset + limit)) {
    const entry = excerpt(store, row, now, args.query); const size = Buffer.byteLength(JSON.stringify(entry));
    if (bytes + size > 24_000) break;
    bytes += size; entries.push(entry);
  }
  const next = offset + entries.length; const hasMore = next < rows.length;
  return { entries, total: rows.length, hasMore, asOf, ...(hasMore ? { nextOffset: next } : {}) };
}
function resolveRow(store: Store, reference: UnderstandingReference, now: number, options: UnderstandingVisibility): JournalRow {
  cleanSubject(reference.subject);
  if (reference.passage !== undefined && (typeof reference.passage !== 'string' || !reference.passage || reference.passage.length > MAX_TEXT)) throw new Error('请提供先前找到的经历片段原文');
  const rows = queryRows(store, reference, now, options).filter(row => reference.passage === undefined || row.text.includes(reference.passage) || row.conclusion?.includes(reference.passage));
  if (!rows.length) throw new Error('没有找到当前仍可回想的这段理解，请重新查找');
  if (rows.length > 1) throw new Error('有多段相似经历，请补充具体时间、对象类型或片段原文');
  return rows[0];
}
export function readUnderstanding(store: Store, reference: UnderstandingReference & { offset?: number; limit?: number }, now: number, options: UnderstandingVisibility = {}): UnderstandingReadPage {
  const row = resolveRow(store, reference, now, options);
  const offset = integer(reference.offset, 0, 0, row.text.length, '读取位置');
  const limit = integer(reference.limit, 2400, 1, 4000, '读取长度');
  const end = Math.min(row.text.length, offset + limit); const text = row.text.slice(offset, end); const hasMore = end < row.text.length;
  return { subject: row.subject, kind: row.kind, ...aspectFields(row), at: row.occurred_at, text, passage: row.text.slice(0, 900), originalChars: row.text.length,
    truncated: offset > 0 || hasMore, offset, hasMore, ...(hasMore ? { nextOffset: end } : {}),
    ...(row.conclusion ? { conclusion: row.conclusion } : {}), ...historyStatus(store,row,now) };
}
/** Host-only provenance for exact source retrieval. Do not serialize into the role prompt. */
export function resolveUnderstandingSources(store: Store, reference: UnderstandingReference, now: number, options: UnderstandingVisibility = {}): string[] {
  return JSON.parse(resolveRow(store, reference, now, options).source_ids) as string[];
}

/** Host dependencies and selected quotations are separate. Never serialize the
 * entire dependency set as if every item were a supporting citation. */
export function resolveUnderstandingEvidenceRecord(store: Store, reference: UnderstandingReference, now: number, options: UnderstandingVisibility = {}) {
  const row=resolveRow(store,reference,now,options);
  return {seq:row.seq,sourceIds:JSON.parse(row.source_ids) as string[],evidence:JSON.parse(row.evidence) as NaturalEvidenceReference[],at:row.occurred_at,text:row.text};
}

function coarseLegacyContext(row:JournalRow):boolean {
  // Pre-quotation journals linked their whole context. These rows have no
  // articulated conclusion, topic, or selected quotation. Keep their history,
  // but do not repeatedly present that account as a settled current belief.
  return !row.conclusion&&!row.aspect&&JSON.parse(row.evidence).length===0&&JSON.parse(row.source_ids).length>8;
}

export function understandingContext(store: Store, query: string, now: number, options: UnderstandingVisibility & { maxBytes?: number; limit?: number; subject?:string; kind?:UnderstandingKind } = {}): UnderstandingContext {
  const maxBytes = integer(options.maxBytes, 6000, 128, 16_000, '理解上下文预算');
  const limit = integer(options.limit, 4, 1, 12, '理解对象数量');
  const automatic=(row:JournalRow)=>(JSON.parse(row.source_ids) as string[]).every(id=>sourceAllowsAutomaticRecall(store,id,now));
  const rows = queryRows(store, {...(query.trim()?{query:query.slice(0,500).replace(/[\x00-\x1f\x7f]/g,' ')}:{}),...(options.subject?{subject:options.subject}:{}),...(options.kind?{kind:options.kind}:{})}, now, options).filter(automatic);
  const groups = new Map<string, JournalRow[]>();
  for (const row of rows) { const group = groups.get(dimensionKey(row)) ?? []; group.push(row); groups.set(dimensionKey(row), group); }
  const subjects: UnderstandingContext['subjects'] = []; let bytes = 0;
  for (const matches of groups.values()) {
    if (subjects.length >= limit) break;
    // A matching old passage must not replace the latest understanding of that object.
    const all = queryRows(store, { subject: matches[0].subject, kind: matches[0].kind }, now, options).filter(row => row.aspect === matches[0].aspect);
    const latest = all[0]; if (!latest||!automatic(latest)||reconsidered(store,latest,now)) continue;
    const selected = new Map<number, JournalRow>();
    for (const row of [...matches.slice(0, 2), ...all.filter(automatic).slice(0, 2)]) selected.set(row.seq, row);
    const subject: UnderstandingContext['subjects'][number] = {
      subject: latest.subject, kind: latest.kind, ...aspectFields(latest), latestAt: latest.occurred_at,
      latest: latest.conclusion ?? latest.text, latestContent: latest.conclusion ? 'conclusion' : 'complete', latestOriginalChars: latest.text.length,
      ...(latest.conclusion ? { latestPassage: latest.conclusion, latestNote: `这是该次理解的完整当下结论；经历原文共 ${latest.text.length} 字，尚未展开，可按这个对象和时间回想。` } : {}), recent: [],
    };
    if(coarseLegacyContext(latest)){
      subject.latest='此前曾留下有关这个对象的想法，尚未重新归纳。';
      subject.latestContent='not_loaded';delete subject.latestPassage;
      subject.latestNote='这些是旧自述的回想线索，完整经过尚未展开，不是新的外部事实或已经确定的当前结论。可以按对象和时间回想，再决定是否保留或修正。';
    }
    const size = () => Buffer.byteLength(JSON.stringify(subject));
    if (bytes + size() > maxBytes) {
      subject.latest = '这次理解的完整结论尚未展开。';
      subject.latestContent = 'not_loaded'; delete subject.latestPassage;
      subject.latestNote = `原文共 ${latest.text.length} 字，尚未读取。请按这个对象和时间回想完整内容；不要把历史片段当作当前结论。`;
      if (bytes + size() > maxBytes) continue;
    }
    // Current understanding is selected first. History is optional and whole:
    // cutting the front of a paragraph can remove its final clarification.
    if (subject.latestContent !== 'not_loaded') for (const row of [...selected.values()].filter(row => row.seq !== latest.seq&&!coarseLegacyContext(row)).slice(0, 2)) {
      subject.recent.push({ at: row.occurred_at, text: row.text, ...historyStatus(store,row,now) });
      if (bytes + size() > maxBytes) subject.recent.pop();
    }
    bytes += size(); subjects.push(subject);
  }
  return { subjects, omitted: Math.max(0, groups.size - subjects.length) };
}

function assertOrdinary(path: string, directory: boolean): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw new Error('理解文件路径不能是符号链接或非普通文件');
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
function filename(row: JournalRow): string {
  const label = Array.from(row.subject.replace(/[^\p{L}\p{N}_-]+/gu, '-')).slice(0, 48).join('') || '理解';
  return `${row.kind}-${label}-${row.subject_key.slice(0, 20)}.md`;
}
function dateLabel(store: Store, at: number): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: store.persona?.timezone ?? 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(at);
}
/** Compare only to avoid unnecessary writes; these bytes never become character input. */
function projectionMatches(path: string, content: string): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('理解文件路径不能是符号链接或非普通文件');
    if (stat.size !== Buffer.byteLength(content)) return false;
    if (readFileSync(descriptor, 'utf8') !== content) return false;
    // fchmod refers to the opened file and cannot follow a swapped leaf symlink.
    fchmodSync(descriptor, 0o600);
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}
const KIND_LABELS: Record<UnderstandingKind, string> = {
  person: '人物', self: '自己', activity: '活动与实践', thing: '事物', idea: '观念', event: '具体事件', world: '世界与环境',
};
const readable = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const heading = (text: string): string => readable(text).replace(/[\\`*_{}\[\]#]/g, '\\$&');
function evidenceLabel(kind: string): string {
  return ({ perception: '当时注意到', psychology: '当时想到', speech: '当时说过',
    user_message: '对方说过', dream: '梦里', embodied: '当时做过', understanding: '此前的看法',
    tool_request: '尝试去做', tool_result: '事情的结果', observation: '当时注意到', life: '生活经历', world: '当时得知' } as Record<string, string>)[kind] ?? '经历';
}
function sourceSection(store: Store, row: JournalRow, now: number): string {
  const evidence = projectUnderstandingEvidence(store, { seq:row.seq, at:row.occurred_at, text:row.text,
    sourceIds:JSON.parse(row.source_ids), evidence:JSON.parse(row.evidence) }, now);
  const quotes=evidence.citations.map(source => `- ${dateLabel(store, source.at)} · ${evidenceLabel(source.kind)}：${readable(source.text).replace(/\n/g, ' ')}`).join('\n');
  return quotes ? `\n\n**让我这样想的经历**\n\n${quotes}` : '';
}
function historyHeading(store:Store,row:JournalRow,rows:JournalRow[]):string {
  const date=dateLabel(store,row.occurred_at);
  const sameTime=[...rows].reverse().filter(item=>dateLabel(store,item.occurred_at)===date);
  return date+(sameTime.length>1?` · 第 ${sameTime.findIndex(item=>item.seq===row.seq)+1} 段`:'');
}
function archiveLink(store:Store,row:JournalRow,rows:JournalRow[]):string {
  // Ordinary Markdown heading links; database sequence numbers stay host-only.
  const anchor=historyHeading(store,row,rows).toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu,'').replace(/ /g,'-');
  return `${encodeURI('history/'+filename(row))}#${encodeURI(anchor)}`;
}
function objectDocument(store: Store, rows: JournalRow[], now: number): string {
  const active = rows.filter(row => !isUnderstandingRetired(store, row.seq));
  const latestByAspect = new Map<string, JournalRow>();
  for (const row of active) if (!latestByAspect.has(row.aspect)) latestByAspect.set(row.aspect, row);
  let used = 0;
  const current: string[] = [];
  for (const row of [...latestByAspect.values()].slice(0,8)) {
    const full = row.conclusion ?? row.text;
    const status = reconsidered(store,row,now)
      ? '我后来改变过这个看法，还需要仔细回想。'
      : coarseLegacyContext(row) ? '关于这件事，我还没有想清楚。'
      : full.length > 700 || used + full.length > 1800 ? '这次想了很多，可以回看当时的完整想法。' : readable(full);
    used += status.length;
    current.push(`### ${heading(row.aspect || '当前看法')}\n\n${status}${sourceSection(store,row,now)}\n\n${dateLabel(store,row.occurred_at)} · [回看当时的想法](${archiveLink(store,row,active)})`);
  }
  const empty = rows[0].kind === 'self'
    ? '还没有整理出新的自我认识。'
    : '还没有整理出自己的看法。';
  if(!active.length)return `# 对${heading(rows[0].subject)}的理解与感受\n\n${empty}\n`;
  const changes = active.slice(0,5).map(row => `- ${dateLabel(store,row.occurred_at)}${row.aspect?' · '+heading(row.aspect):''}${reconsidered(store,row,now) ? ' · 后来改变了看法' : ''} · [回看当时的想法](${archiveLink(store,row,active)})`).join('\n');
  return `# 对${heading(rows[0].subject)}的理解与感受\n\n## 当前怎样理解\n\n${current.join('\n\n') || empty}\n${latestByAspect.size>8 ? '\n还有一些想法留在过去的笔记里。\n' : ''}\n## 经历与认识怎样变化\n\n${changes}\n\n[回看过去的想法](${encodeURI('history/'+filename(rows[0]))})\n`;
}
function historyDocument(store:Store,rows:JournalRow[],now:number):string {
  const entries = [...rows].reverse().map(row=>{
    return `## ${historyHeading(store,row,rows)}\n${row.aspect?'\n### '+heading(row.aspect)+'\n':''}${reconsidered(store,row,now)?'\n后来对这件事有了不同的理解。\n':''}\n${readable(row.text)}\n${row.conclusion ? '\n**当时怎样理解**\n\n'+readable(row.conclusion)+'\n' : ''}${sourceSection(store,row,now)}`;
  }).join('\n\n---\n\n');
  return `# 过去对${heading(rows[0].subject)}的想法\n\n[现在的看法](../${encodeURI(filename(rows[0]))})\n\n${entries}\n`;
}
function indexDocument(store:Store,groups:Map<string,JournalRow[]>):string {
  const categories = Object.entries(KIND_LABELS).map(([kind,label])=> {
    const objects=[...groups.values()].filter(rows=>rows[0].kind===kind);
    return `## ${label}\n\n`+(objects.length ? objects.map(rows=>{
      const active=rows.filter(row=>!isUnderstandingRetired(store,row.seq));
      return `- [${heading(rows[0].subject)}](${encodeURI(filename(rows[0]))})${active.length?'':' · 还没有整理出自己的看法'}`;
    }).join('\n') : '还没有写下自己的看法。');
  });
  return `# 我对人和事的理解\n\n${categories.join('\n\n')}\n`;
}
/** Rebuildable private projections. Reading files is never a route back into character memory. */
export function syncUnderstandingFiles(store: Store, now = Date.now()): { written: number; removed: number } {
  assertOrdinary(store.dir,true);
  const directory=join(store.dir,'understandings'), history=join(directory,'history');
  if(!assertOrdinary(directory,true)) mkdirSync(directory,{mode:0o700});
  assertOrdinary(directory,true); chmodSync(directory,0o700);
  const hasHistory=assertOrdinary(history,true);
  const groups=new Map<string,JournalRow[]>();
  for(const row of queryRows(store,{},now,{includeRetired:true})) {const group=groups.get(row.subject_key)??[];group.push(row);groups.set(row.subject_key,group);}
  // Preflight all managed leaves, including archived and stale projections.
  for(const dir of [directory,...(hasHistory?[history]:[])])for(const name of readdirSync(dir))if(GENERATED_FILE.test(name)||name==='README.md')assertOrdinary(join(dir,name),false);
  const archives=[...groups.values()].map(rows=>rows.filter(row=>!isUnderstandingRetired(store,row.seq))).filter(rows=>rows.length>0);
  if(archives.length&&!hasHistory)mkdirSync(history,{mode:0o700});
  if(archives.length||hasHistory)chmodSync(history,0o700);
  const documents=[...groups.values()].map(rows=>({dir:directory,name:filename(rows[0]),content:objectDocument(store,rows,now)}));
  documents.push(...archives.map(rows=>({dir:history,name:filename(rows[0]),content:historyDocument(store,rows,now)})));
  documents.push({dir:directory,name:'README.md',content:indexDocument(store,groups)});
  const desired=new Set<string>();let written=0,removed=0;
  for(const {dir,name,content} of documents){
    const path=join(dir,name);desired.add(path);assertOrdinary(dir,true);assertOrdinary(path,false);
    if(projectionMatches(path,content))continue;
    const temporary=join(dir,`.understanding-${randomUUID()}.tmp`);let descriptor:number|undefined;
    try {
      descriptor=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      writeFileSync(descriptor,content,'utf8');fchmodSync(descriptor,0o600);closeSync(descriptor);descriptor=undefined;
      assertOrdinary(directory,true);assertOrdinary(dir,true);assertOrdinary(path,false);renameSync(temporary,path);written++;
    }finally{
      if(descriptor!==undefined)closeSync(descriptor);
      try{unlinkSync(temporary);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
  }
  for(const dir of [directory,...(archives.length||hasHistory?[history]:[])])for(const name of readdirSync(dir))if(GENERATED_FILE.test(name)&&!desired.has(join(dir,name))){const path=join(dir,name);assertOrdinary(path,false);unlinkSync(path);removed++;}
  if(!archives.length&&hasHistory&&readdirSync(history).length===0)rmdirSync(history);
  return {written,removed};
}
