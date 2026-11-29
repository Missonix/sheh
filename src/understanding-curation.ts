import { createHash, randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { UnderstandingKind } from './understanding.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { markSemanticDirty } from './semantic-store.ts';

export type UnderstandingCurationCategory = 'dream_reflection' | 'event_concern' | 'action_plan' | 'not_understanding';
export interface UnderstandingRetirementItem {
  at: number;
  /** Complete, literal original paragraph; a substring is never enough. */
  passage: string;
  reason: string;
  category: UnderstandingCurationCategory;
}
export interface UnderstandingRetirementRequest {
  subject: string;
  kind: UnderstandingKind;
  items: UnderstandingRetirementItem[];
}
/** Administrator-only provenance. Never project into character context. */
export interface UnderstandingCurationRecord extends UnderstandingRetirementItem {
  seq: number;
  subject: string;
  kind: UnderstandingKind;
  retiredAt: number;
}
interface JournalRow {
  seq: number; dedup: string; run_id: string; event_id: string; subject_key: string; subject: string;
  kind: UnderstandingKind; text: string; occurred_at: number; source_ids: string;
  narrative_cutoff: number; message_cutoff: number; life_cutoff: number;
  aspect?: string; conclusion?: string | null; corrects_seq?: number | null; evidence?: string;
}
interface CurationRow {
  journal_seq: number; journal_hash: string; subject_key: string; subject: string; kind: UnderstandingKind;
  occurred_at: number; passage: string; reason: string; category: UnderstandingCurationCategory; retired_at: number;
}
const KINDS = new Set<UnderstandingKind>(['person', 'self', 'activity', 'thing', 'idea', 'event', 'world']);
const CATEGORIES = new Set<UnderstandingCurationCategory>(['dream_reflection', 'event_concern', 'action_plan', 'not_understanding']);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function originHash(row: JournalRow): string {
  // Pin every existing journal field explicitly so adding an unrelated optional
  // schema column later does not resurrect retired material accidentally.
  return hash([row.seq, row.dedup, row.run_id, row.event_id, row.subject_key, row.subject, row.kind, row.text, row.occurred_at, row.source_ids,
    row.narrative_cutoff, row.message_cutoff, row.life_cutoff, row.aspect ?? '', row.conclusion ?? null, row.corrects_seq ?? null, row.evidence ?? '[]']);
}
function reference(subject: unknown, kind: unknown): { subject: string; kind: UnderstandingKind; key: string } {
  if (typeof subject !== 'string' || !subject.trim() || subject.length > 100 || /[\x00-\x1f\x7f]/.test(subject)) throw new Error('认识退出须指定自然对象名称');
  if (!KINDS.has(kind as UnderstandingKind)) throw new Error('认识对象类型无效');
  const normalized = subject.normalize('NFKC').trim().replace(/\s+/g, ' ');
  return { subject: normalized, kind: kind as UnderstandingKind, key: hash([kind, normalized.toLocaleLowerCase()]) };
}
function validateNow(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('认识退出时间无效');
}
function validateItems(value: unknown, now: number): UnderstandingRetirementItem[] {
  if (!Array.isArray(value) || !value.length || value.length > 32) throw new Error('一次退出须明确指定 1–32 段原记录');
  const seen = new Set<string>();
  return value.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['at', 'passage', 'reason', 'category'].includes(key))) throw new Error('认识退出仅接受原文、准确时间、理由与分类');
    if (!Number.isSafeInteger(raw.at) || raw.at < 0 || raw.at > now) throw new Error('认识退出须引用已发生记录的准确时间');
    if (typeof raw.passage !== 'string' || !raw.passage.trim() || raw.passage.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw.passage)) throw new Error('认识退出须提供完整原段，不接受空白或超长内容');
    if (typeof raw.reason !== 'string' || !raw.reason.trim() || raw.reason.length > 1200 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw.reason)) throw new Error('认识退出理由须为 1–1200 字');
    if (!CATEGORIES.has(raw.category)) throw new Error('认识退出分类无效');
    const key = hash([raw.at, raw.passage]);
    if (seen.has(key)) throw new Error('同一份原记录无需重复指定');
    seen.add(key);
    return { at: raw.at, passage: raw.passage, reason: raw.reason.trim(), category: raw.category };
  });
}
function visibleCompleted(store: Store, row: JournalRow, now: number): boolean {
  if (row.occurred_at > now || row.narrative_cutoff !== (store.get<number>('narrative_context_cutoff') ?? 0)
    || row.message_cutoff !== (store.get<number>('context_cutoff') ?? 0) || row.life_cutoff !== (store.get<number>('life_context_cutoff') ?? -1)) return false;
  const run = store.db.prepare('SELECT status,finished_at FROM runs WHERE id=?').get(row.run_id) as { status: string; finished_at: number | null } | undefined;
  if (run?.status !== 'completed' || run.finished_at === null || run.finished_at > now) return false;
  const ids = JSON.parse(row.source_ids) as unknown;
  return Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && !!resolveFullMemoryEvidence(store, id, now));
}

export function initializeUnderstandingCuration(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS understanding_curation (
    journal_seq INTEGER NOT NULL REFERENCES understanding_journal(seq), journal_hash TEXT NOT NULL,
    subject_key TEXT NOT NULL, subject TEXT NOT NULL, kind TEXT NOT NULL,
    occurred_at INTEGER NOT NULL, passage TEXT NOT NULL, reason TEXT NOT NULL,
    category TEXT NOT NULL, retired_at INTEGER NOT NULL,
    PRIMARY KEY(journal_seq,journal_hash)
  ); CREATE INDEX IF NOT EXISTS understanding_curation_subject ON understanding_curation(subject_key,retired_at,journal_seq)`);
}

/** Retire exactly the reviewed records. Original prose, source material and
 * character state remain intact; new records for the same subject stay valid. */
export function retireUnderstandingEntries(store: Store, request: UnderstandingRetirementRequest, now: number): number {
  validateNow(now);
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => !['subject', 'kind', 'items'].includes(key))) throw new Error('认识退出须指定对象与明确原记录');
  const ref = reference(request.subject, request.kind), items = validateItems(request.items, now);
  const savepoint = `understanding_curation_${randomUUID().replaceAll('-', '')}`;
  store.db.exec(`SAVEPOINT ${savepoint}`);
  try {
    // Resolve all entries first so one invalid item cannot leave half a batch.
    const matches = items.map(item => {
      const rows = store.db.prepare('SELECT * FROM understanding_journal WHERE subject_key=? AND occurred_at=? AND text=?').all(ref.key, item.at, item.passage) as unknown as JournalRow[];
      if (rows.length !== 1) throw new Error('认识退出须以准确时间和完整原段唯一定位同一对象的记录');
      const row = rows[0]!, fingerprint = originHash(row);
      const prior = store.db.prepare('SELECT * FROM understanding_curation WHERE journal_seq=? AND journal_hash=?').get(row.seq, fingerprint) as CurationRow | undefined;
      if (prior) {
        if (prior.reason !== item.reason || prior.category !== item.category) throw new Error('这份原记录已经退出；不能以重试改写先前的分类和理由');
        return { row, fingerprint, item, duplicate: true };
      }
      if (!visibleCompleted(store, row, now)) throw new Error('只能退出已经完成且当前仍可见的认识记录');
      return { row, fingerprint, item, duplicate: false };
    });
    const insert = store.db.prepare(`INSERT INTO understanding_curation(journal_seq,journal_hash,subject_key,subject,kind,occurred_at,passage,reason,category,retired_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
    let written = 0;
    for (const { row, fingerprint, item, duplicate } of matches) {
      if (duplicate) continue;
      insert.run(row.seq, fingerprint, ref.key, row.subject, row.kind, row.occurred_at, row.text, item.reason, item.category, now); written++;
    }
    if (written) markSemanticDirty(store, now);
    store.db.exec(`RELEASE ${savepoint}`); return written;
  } catch (error) {
    store.db.exec(`ROLLBACK TO ${savepoint}`); store.db.exec(`RELEASE ${savepoint}`); throw error;
  }
}

export function isUnderstandingRetired(store: Store, seq: number): boolean {
  if (!Number.isSafeInteger(seq) || seq < 1) return false;
  const row = store.db.prepare('SELECT * FROM understanding_journal WHERE seq=?').get(seq) as JournalRow | undefined;
  return !!row && !!store.db.prepare('SELECT 1 FROM understanding_curation WHERE journal_seq=? AND journal_hash=?').get(seq, originHash(row));
}

/** Audit-only records; callers must not use these as character knowledge.
 * Visibility changes do not erase the administrator's original retirement log. */
export function getUnderstandingCuration(store: Store, subject: string, kind: UnderstandingKind, now: number): UnderstandingCurationRecord[] {
  validateNow(now); const ref = reference(subject, kind);
  const rows = store.db.prepare('SELECT * FROM understanding_curation WHERE subject_key=? AND retired_at<=? ORDER BY occurred_at,journal_seq').all(ref.key, now) as unknown as CurationRow[];
  return rows.map(row => ({ seq: row.journal_seq, subject: row.subject, kind: row.kind, at: row.occurred_at, passage: row.passage, reason: row.reason, category: row.category, retiredAt: row.retired_at }));
}
