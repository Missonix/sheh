import type {Store} from './store.ts';
import type {DecisionResult,ModelTokenUsage} from './types.ts';

export interface ForegroundPurposeCount {purpose: string; calls: number}

/** Character requests are counted individually, including failed and in-flight
 * attempts. Older runs and a new run awaiting its first request reserve one call.
 * Actual requests belong to their own start day even if their parent run crossed
 * midnight. Perception uses its recorded LLM attempts, while an explicitly
 * adopted Jev/local-only result costs no foreground LLM call. Older perception
 * traces have no request-start timestamp, so they retain the run's start day.
 * Incomplete traces conservatively retain a one-call reservation. */
export function foregroundCallsByPurpose(store: Store, dayStart: number, dayEnd: number): ForegroundPurposeCount[] {
  if (!Number.isSafeInteger(dayStart) || !Number.isSafeInteger(dayEnd) || dayEnd < dayStart) {
    throw new RangeError('model usage requires an ordered integer time range');
  }
  const rows = store.db.prepare(`
    WITH active_runs AS (
      SELECT id,purpose,status,started_at,finished_at,usage,
        CASE WHEN purpose='perception' AND json_valid(decision) THEN decision ELSE '{}' END AS perception
      FROM runs WHERE purpose!='memory' AND started_at<$end
        AND (started_at>=$start OR finished_at>=$start OR status='running')
    ), perception_runs AS (
      SELECT * FROM active_runs WHERE purpose='perception'
    ), perception_steps AS (
      SELECT r.id AS run_id,CASE WHEN json_valid(s.step) THEN s.step ELSE '{}' END AS step
      FROM perception_runs r JOIN semantic_calls s ON s.job_id=r.id AND s.task='perception'
      UNION ALL
      SELECT r.id,j.value FROM perception_runs r,json_each(
        CASE WHEN json_type(r.perception,'$.inferenceSteps')='array' THEN json_extract(r.perception,'$.inferenceSteps') ELSE '[]' END
      ) j WHERE j.type='object' AND NOT EXISTS (SELECT 1 FROM semantic_calls s WHERE s.job_id=r.id AND s.task='perception')
    ), perception_llm_steps AS (
      SELECT run_id,json_extract(step,'$.usage') AS usage FROM perception_steps
      WHERE json_extract(step,'$.provider')='llm'
        AND json_extract(step,'$.status') IN ('completed','failed','running','interrupted','stale')
    ), perception_summary AS (
      SELECT r.id,r.started_at,r.usage,r.status,
        CASE WHEN json_valid(r.usage) THEN coalesce(json_array_length(r.usage,'$.routeAttempts'),0) ELSE 0 END AS routed,
        (SELECT count(*) FROM perception_llm_steps l WHERE l.run_id=r.id) AS llm_calls,
        max(CASE WHEN json_extract(s.step,'$.provider') IN ('jev','local')
          AND json_extract(s.step,'$.status')='completed' AND json_extract(s.step,'$.adopted')=1 THEN 1 ELSE 0 END) AS adopted_direct
      FROM perception_runs r LEFT JOIN perception_steps s ON s.run_id=r.id GROUP BY r.id
    )
    SELECT purpose,started_at,usage,1 AS legacy_calls FROM active_runs r
      WHERE purpose!='perception' AND (purpose!='character' OR NOT EXISTS (SELECT 1 FROM character_calls c WHERE c.run_id=r.id))
    UNION ALL
    SELECT 'perception',started_at,usage,CASE WHEN llm_calls>0 THEN llm_calls
      WHEN status='running' THEN 1 WHEN adopted_direct=1 THEN 0 ELSE 1 END FROM perception_summary
      WHERE routed>0 OR llm_calls=0
    UNION ALL
    SELECT 'perception',r.started_at,l.usage,1 FROM perception_llm_steps l
      JOIN perception_summary r ON r.id=l.run_id WHERE r.routed=0
    UNION ALL
    SELECT 'character',c.started_at,c.usage,1 FROM character_calls c JOIN runs r ON r.id=c.run_id
      WHERE r.purpose='character' AND c.started_at<$end AND (c.started_at>=$start OR c.finished_at>=$start OR c.status='running')
  `).all({$start:dayStart,$end:dayEnd}) as unknown as {
    purpose:string; started_at:number; usage:string|null; legacy_calls:number;
  }[];
  const counts = new Map<string,number>();
  const inWindow = (at:number) => at>=dayStart && at<dayEnd;
  for (const row of rows) {
    let calls = inWindow(row.started_at) ? row.legacy_calls : 0;
    let attempts;
    try { attempts = row.usage && JSON.parse(row.usage)?.routeAttempts; } catch { /* Older records may be incomplete. */ }
    if (Array.isArray(attempts) && attempts.length && attempts.every(a=>a && ['completed','failed','running','not_sent'].includes(a.status))) {
      calls = attempts.filter(a=>a.status!=='not_sent' && inWindow(Number.isSafeInteger(a.startedAt)?a.startedAt:row.started_at)).length;
    }
    if (calls) counts.set(row.purpose,(counts.get(row.purpose)??0)+calls);
  }
  return [...counts].sort(([a],[b])=>a.localeCompare(b)).map(([purpose,calls])=>({purpose,calls}));
}

export function foregroundCallCount(store: Store, dayStart: number, dayEnd: number): number {
  return foregroundCallsByPurpose(store, dayStart, dayEnd).reduce((sum, row) => sum + row.calls, 0);
}


type Usage = NonNullable<DecisionResult['usage']>;

/** A run can contain several shallow/deep calls. Count each transmitted receipt
 * once, even when a call also repeats its final receipt at the top level. */
export function characterRunUsage(store: Store, runId: string): Usage | undefined {
  const rows = store.db.prepare('SELECT usage FROM character_calls WHERE run_id=? ORDER BY ordinal').all(runId) as {usage:string|null}[];
  if (!rows.length) return undefined;
  const calls: Usage[] = rows.map(row=>row.usage?JSON.parse(row.usage):{});
  const attempts = calls.flatMap(call=>call.routeAttempts??[]);
  const receipts = calls.flatMap<ModelTokenUsage>(call=>call.routeAttempts?.length
    ? call.routeAttempts.filter(attempt=>attempt.status!=='not_sent')
    : [call]);
  const totals: Usage = {};
  if (attempts.length) {
    totals.routeAttempts=attempts;
    const finalModel=calls.at(-1)?.model;
    if(finalModel)totals.model=finalModel;
  } else if (calls[0]?.model && calls.every(call=>call.model===calls[0].model)) {
    totals.model=calls[0].model;
  }
  for (const key of ['inputTokens','outputTokens','reasoningTokens','cachedInputTokens'] as const) {
    if (receipts.length && receipts.every(receipt=>Number.isSafeInteger(receipt[key]) && receipt[key]!>=0)) {
      totals[key]=receipts.reduce((sum,receipt)=>sum+receipt[key]!,0);
    }
  }
  return totals;
}
