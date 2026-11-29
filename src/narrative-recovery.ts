import type { Store } from './store.ts';
import { isFreshPerceptionSource, narrativeSceneAt } from './narrative-time.ts';
import { isTemporallyTrusted } from './narrative-temporal-store.ts';

const MINUTE = 60_000;
type Stage = 'narration' | 'perception';
export interface NarrativeStageRow {
  id: string; kind: Stage; body: string; created_at: number; due_at: number;
  status: string; attempts: number; error: string | null;
}

/** Attempts and their due time live in SQLite, so restarting never resets backoff. */
export function narrativeRetryDelay(attempts: number): number {
  const attempt = Math.max(1, Math.floor(attempts));
  return (attempt <= 5 ? 2 ** attempt : Math.min(360, 60 * 2 ** Math.min(attempt - 6, 3))) * MINUTE;
}

function sourceIds(row: NarrativeStageRow): string[] | undefined {
  try {
    const ids = JSON.parse(row.body).sourceIds;
    return Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids : undefined;
  } catch { return undefined; }
}

export function freshPerceptionSource(store: Store, id: string, now: number): boolean {
  const row = store.db.prepare('SELECT seq,kind,body FROM narrative_entries WHERE id=?').get(id) as { seq: number; kind: string; body: string } | undefined;
  return !!row && ['world', 'npc_action'].includes(row.kind) && row.seq > (store.get<number>('narrative_context_cutoff') ?? 0) && isTemporallyTrusted(store,id) && isFreshPerceptionSource(narrativeSceneAt(JSON.parse(row.body)), now);
}

/** A delayed sensory event is history, not a new sight or sound at recovery time. */
export function supersedePerception(store: Store, row: NarrativeStageRow, now: number): void {
  store.db.prepare("UPDATE events SET status='superseded',error=? WHERE id=? AND status IN ('pending','running','failed')")
    .run('感知来源已过期；原始场景与失败记录保留，重新观察当前世界，不补造离线经历。', row.id);
  store.set('next_narrative_at', Math.min(store.get<number>('next_narrative_at') ?? now, now));
  store.set('narrative_next_reason', '之前的感知因延迟已过期。依据当前时间重新确认世界；旧记录仅是历史，不补写离线经历。');
}

export function perceptionHasExpired(store: Store, row: NarrativeStageRow, now: number): boolean {
  if (row.kind !== 'perception') return false;
  const ids = sourceIds(row);
  // Malformed input still follows the normal audited validation and backoff path.
  return !!ids && !ids.some(id => freshPerceptionSource(store, id, now));
}

/** Recover legacy terminal failures and retire obsolete pending observations once. */
export function recoverNarrativeStages(store: Store, now: number): void {
  if (store.config.paused) return;
  store.transaction(() => {
    const rows = store.db.prepare("SELECT * FROM events WHERE kind IN ('narration','perception') AND status IN ('failed','pending') ORDER BY rowid").all() as unknown as NarrativeStageRow[];
    for (const row of rows) {
      if (perceptionHasExpired(store, row, now)) {
        supersedePerception(store, row, now);
        continue;
      }
      if (row.status !== 'failed') continue;
      const failed = store.db.prepare("SELECT finished_at FROM runs WHERE event_id=? AND status='failed' ORDER BY rowid DESC LIMIT 1").get(row.id) as { finished_at: number | null } | undefined;
      const retryAt = Math.max(row.due_at, failed?.finished_at === null || failed?.finished_at === undefined ? row.due_at : failed.finished_at + narrativeRetryDelay(row.attempts));
      store.db.prepare("UPDATE events SET status='pending',due_at=? WHERE id=? AND status='failed'").run(retryAt, row.id);
    }
  });
}

/** Read-only operational status; this never counts an attempted generation as success. */
export function narrativeRecoveryDiagnostics(store: Store, now: number): {
  paused: boolean;
  stages: Array<{ stage: Stage; lastSuccess: number | null; blocked: boolean; blockedReason: 'paused'|'retry'|'scheduled'|null; resumeAt: number|null; status: string; retryAt: number | null; attempts: number; error: string | null; eventId: string | null }>;
} {
  const paused = store.config.paused;
  return { paused, stages: (['narration', 'perception'] as const).map(stage => {
    const last = store.db.prepare("SELECT max(finished_at) AS at FROM runs WHERE purpose=? AND status='completed'").get(stage === 'narration' ? 'narrator' : 'perception') as { at: number | null };
    const row = store.db.prepare("SELECT * FROM events WHERE kind=? AND status IN ('pending','running','failed') ORDER BY due_at,rowid LIMIT 1").get(stage) as unknown as NarrativeStageRow | undefined;
    const blockedReason = !row ? null : paused ? 'paused' : row.status === 'running' ? null
      : row.status === 'failed' || (row.status === 'pending' && row.error && row.due_at > now) ? 'retry'
      : row.due_at > now ? 'scheduled' : null;
    // Keep the actual retry time separate from administrator pause state.
    // Merely opening diagnostics must never reset attempts or requeue an event.
    const resumeAt = !row || paused || row.status === 'running' ? null
      : Math.max(row.due_at, now);
    return { stage, lastSuccess: last.at, blocked: blockedReason !== null, blockedReason, resumeAt, status: row?.status ?? 'idle', retryAt: row && row.status !== 'running' ? row.due_at : null, attempts: row?.attempts ?? 0, error: row?.error ?? null, eventId: row?.id ?? null };
  }) };
}
