import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { MemoryConsolidationContext, MemoryConsolidationPolicy, MemoryConsolidationResult, MemoryProvider } from './memory-types.ts';
import { buildMemoryConsolidationContext, commitMemoryConsolidation, isMemoryConsolidationContextCurrent } from './memory-store.ts';
import { MemoryValidationError, validateMemoryConsolidationDecision } from './memory-consolidation.ts';
import { createMemoryResearchSession, memoryReviewReasons, memoryStepUsage, validateReviewScope, trackMemoryRunCalls } from './memory-research.ts';
import type { JudgmentStep } from './jev.ts';
import { saveSemanticCalls } from './semantic-store.ts';
import { sleepSnapshot } from './sleep-state.ts';
import { captureWorkingMemoryCompaction, commitWorkingMemoryCompaction } from './working-memory.ts';

const MINUTE = 60_000;
const active = new Set<string>();
export const DEFAULT_MEMORY_POLICY = { enabled: true, minEvents: 12, maxWaitMinutes: 30 } as const;
interface Job {
  id: string; status: string; snapshot: string; attempts: number; due_at: number;
  run_id: string | null; from_seq: number; through_seq: number;
  proposal?: string | null;
  error?: string | null;
}
function policy(configured: MemoryConsolidationPolicy = {}): Required<MemoryConsolidationPolicy> {
  const integer = (value: unknown, fallback: number, min: number, max: number) =>
    Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max ? Number(value) : fallback;
  return { minEvents: integer(configured.minEvents, DEFAULT_MEMORY_POLICY.minEvents, 1, 40),
    maxWaitMinutes: integer(configured.maxWaitMinutes, DEFAULT_MEMORY_POLICY.maxWaitMinutes, 1, 1440),
    enabled: configured.enabled !== false };
}
function safeError(error: unknown): string {
  if (error instanceof MemoryValidationError) return error.message;
  // The OpenClaw adapter deliberately emits credential-free errors. Never store
  // arbitrary thrown provider text, which can include request bodies or secrets.
  if (error instanceof Error && error.name === 'OpenClawError') return error.message.slice(0, 1000);
  return '后台记忆整理失败；未提交记忆变更，将按计划重试。';
}
function stale(store: Store, job: Job, now: number, reason: string): void {
  store.transaction(() => {
    store.db.prepare("UPDATE memory_jobs SET status='stale',finished_at=?,error=? WHERE id=? AND status!='done'").run(now, reason, job.id);
    if (job.run_id) store.db.prepare("UPDATE runs SET status='stale',finished_at=?,error=? WHERE id=? AND status='running'").run(now, reason, job.run_id);
  });
}
function workspaceContext(store:Store,at:number):MemoryConsolidationContext|null{
  const workspace=captureWorkingMemoryCompaction(store,at);
  if(!workspace)return null;
  return{kind:'workspace',workspace,instanceId:store.config.id,now:at,tier:'light',fromSeq:0,throughSeq:0,
    revision:store.get<number>('memory_revision')??0,cutoff:0,
    persona:{name:store.persona.name.slice(0,200),personality:[],values:[],desires:[],timezone:store.persona.timezone},evidence:[],memories:[]};
}
function commitWorkspace(store:Store,context:MemoryConsolidationContext,decision:MemoryConsolidationResult['decision'],job:Job,at:number):void{
  if(!context.workspace||!decision.workspaceSummary)throw new MemoryValidationError('Workspace compression has no captured batch or summary');
  // The workspace uses savepoints, so replacement and the existing job receipt
  // commit atomically. A crash cannot leave a released batch without a receipt.
  store.transaction(()=>{
    const result=commitWorkingMemoryCompaction(store,context.workspace!,decision.workspaceSummary!,at);
    if(!result.committed)throw new MemoryValidationError('工作区摘要未减少容量或来源已失效，原文仍保留，等待重试。');
    store.db.prepare("UPDATE memory_jobs SET status='done',finished_at=?,summary=?,error=NULL WHERE id=?").run(at,decision.summary,job.id);
    if(job.run_id)store.db.prepare("UPDATE runs SET status='completed',finished_at=?,decision=?,error=NULL WHERE id=?").run(at,JSON.stringify({...decision,workspaceReceipt:result}),job.run_id);
  });
}

/** Separate persisted worker: no main cognition lock, messages, emotion or state-version mutation. */
export async function runMemoryMaintenance(store: Store, provider: MemoryProvider, now: () => number = Date.now,
  closed: () => boolean = () => false, force = false, prepareEvidence?: (context:MemoryConsolidationContext)=>Promise<JudgmentStep[]>): Promise<void> {
  if (closed() || store.config.paused || active.has(store.dir)) return;
  active.add(store.dir);
  try {
    const at = now();
    const limits = policy(store.config.memoryConsolidation);
    if (!limits.enabled) return;
    const stageTier:NonNullable<MemoryConsolidationContext['tier']>=sleepSnapshot(store,at).stage==='deep'?'deep':'light';
    // Store.recover is owned by runtime startup. Recover only attempts it marked
    // interrupted; another live worker's running lease must never be stolen.
    store.db.prepare(`UPDATE memory_jobs SET status='pending',due_at=?,error='运行中断，待重新整理'
      WHERE status='running' AND run_id IN (SELECT id FROM runs WHERE status='interrupted')`).run(at);
    store.db.prepare(`UPDATE memory_job_steps SET status='failed',finished_at=?,error='运行中断，本步骤没有完成回执。'
      WHERE status='running' AND run_id IN (SELECT id FROM runs WHERE status='interrupted')`).run(at);
    if(store.db.prepare("SELECT 1 FROM memory_jobs WHERE status='running' LIMIT 1").get())return;
    let job:Job|undefined,context:MemoryConsolidationContext|null=null;
    const waitingWorkspace=store.db.prepare("SELECT * FROM memory_jobs WHERE status IN ('pending','failed') AND json_extract(snapshot,'$.kind')='workspace' ORDER BY rowid LIMIT 1").get() as unknown as Job|undefined;
    if(provider.supportsWorkspaceCompaction!==false){
      if(waitingWorkspace){
        const snapshot=JSON.parse(waitingWorkspace.snapshot) as MemoryConsolidationContext;
        if(!isMemoryConsolidationContextCurrent(store,snapshot))stale(store,waitingWorkspace,at,'工作区来源已失效，重新建立压缩快照。');
        else if(waitingWorkspace.due_at<=at){job=waitingWorkspace;context=snapshot;}
      }else context=workspaceContext(store,at);
    }
    // A workspace retry in backoff never blocks ordinary light/deep maintenance.
    // Deferred deep work still waits for deep sleep; compression never requests it.
    if(!context){
      job=store.db.prepare("SELECT * FROM memory_jobs WHERE status IN ('pending','failed') AND coalesce(json_extract(snapshot,'$.kind'),'')!='workspace' AND coalesce(json_extract(snapshot,'$.tier'),'deep')=? ORDER BY rowid LIMIT 1").get(stageTier) as unknown as Job|undefined;
      context=job?JSON.parse(job.snapshot):null;
    }
    if (job && context && (context.kind!=='workspace'&&!context.cognition || !isMemoryConsolidationContextCurrent(store, context))) {
      stale(store, job, at, '记忆或可见经历已更新，旧整理快照不再提交。'); job = undefined; context = null;
    }
    if (job && context && (Buffer.byteLength(JSON.stringify(context)) > 48_000 || (job.proposal && Buffer.byteLength(job.proposal) > 40_000))) {
      stale(store, job, at, '旧整理快照超过当前输入预算；重新按较小批次整理。'); job = undefined; context = null;
    }
    if (job && job.due_at > at) return;
    if (!context) {
      context = buildMemoryConsolidationContext(store, at, 40,stageTier);
      if (!context) return;
      const oldest = context.evidence.reduce((minimum, item) => Math.min(minimum, item.acquiredAt??item.at), at);
      if (context.evidence.length && !force && context.evidence.length < limits.minEvents && at - oldest < limits.maxWaitMinutes * MINUTE) return;
    }
    const tier=context.tier??'deep';
    // Semantic preparation can yield; only a batch actually dispatched in deep
    // sleep may finish after waking. Once dispatched, sleep changes do not stale it.
    if (!job) {
      const id = randomUUID();
      store.db.prepare(`INSERT INTO memory_jobs(id,status,started_at,from_seq,through_seq,revision,snapshot,attempts,due_at)
        VALUES (?,'pending',?,?,?,?,?,0,?)`).run(id, at, context.fromSeq, context.throughSeq, context.revision, JSON.stringify(context), at);
      job = store.db.prepare('SELECT * FROM memory_jobs WHERE id=?').get(id) as unknown as Job;
    }
    // A batch containing only non-visible archive rows may advance its cursor,
    // but must not call a model with nothing useful to consolidate.
    if (context.kind!=='workspace'&&!context.evidence.length) {
      commitMemoryConsolidation(store, context, { summary: '本批没有角色可知的新经历，无需模型整理。', changes: [] }, job.id, at);
      return;
    }
    context = { ...context };
    delete context.retryAdvice;
    if (/^changes\[\d+\]\.sourceIds must be an array with at most 16 entries$/.test(job.error ?? ''))
      context.retryAdvice = 'select_supporting_sources';
    const runId = randomUUID(), eventId = `memory:${job.id}`;
    const claimed = store.transaction(() => {
      const claim = store.db.prepare("UPDATE memory_jobs SET status='running',attempts=attempts+1,started_at=?,finished_at=NULL,run_id=?,error=NULL WHERE id=? AND status IN ('pending','failed') AND due_at<=?").run(at, runId, job!.id, at);
      if (!claim.changes) return false;
      store.db.prepare("INSERT OR IGNORE INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES (?,?,'memory_maintenance','{}',?,?,'done')").run(eventId, eventId, at, at);
      store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,?,?,'running','memory')").run(runId, eventId, store.state.version, at);
      trackMemoryRunCalls(store, runId);
      return true;
    });
    if (!claimed) return;
    job.run_id = runId;
    let usage: MemoryConsolidationResult['usage'];
    try {
      if(context.kind!=='workspace'&&!job.proposal&&prepareEvidence){
        const preparation=await prepareEvidence(context);
        if(closed())return;
        saveSemanticCalls(store,'evidence',preparation,now(),job.id);
        if(store.config.paused||!isMemoryConsolidationContextCurrent(store,context)){stale(store,job,now(),'证据整理期间来源或版本已变化');return;}
        store.db.prepare('UPDATE memory_jobs SET snapshot=? WHERE id=?').run(JSON.stringify(context),job.id);
      }
      if(tier==='deep'&&sleepSnapshot(store,now()).stage!=='deep'){
        store.db.prepare("UPDATE memory_jobs SET status='pending',run_id=NULL,error=NULL WHERE id=?").run(job.id);
        store.db.prepare("UPDATE runs SET status='stale',finished_at=?,error='深睡已结束，本批尚未调用巩固模型。' WHERE id=?").run(now(),runId);
        return;
      }
      const research = createMemoryResearchSession(store, context, job.id, runId, now, closed);
      const result = job.proposal
        ? { decision: validateMemoryConsolidationDecision(JSON.parse(job.proposal), context) }
        : provider.supportsMemoryResearch&&context.kind!=='workspace'
          ? await provider.consolidateMemory(context, research)
          : await research.call('consolidation', () => provider.consolidateMemory(context!));
      // Shutdown intentionally leaves the durable attempt recoverable at startup.
      // Do not access a store that its caller may already have closed.
      if (closed()) return;
      usage = result.usage;
      const returnedAt = now();
      store.transaction(() => {
        store.db.prepare('UPDATE memory_jobs SET usage=? WHERE id=?').run(JSON.stringify(memoryStepUsage(store, job!.id) ?? usage ?? {}), job!.id);
        store.db.prepare('UPDATE runs SET usage=? WHERE id=?').run(JSON.stringify(memoryStepUsage(store, runId, 'run_id') ?? usage ?? {}), runId);
      });
      if (store.config.paused || !isMemoryConsolidationContextCurrent(store, context)) {
        stale(store, job, returnedAt, '整理期间记忆、可见范围或暂停状态发生变化，旧结果未提交。'); return;
      }
      let decision = validateMemoryConsolidationDecision(result.decision, context);
      const reasons = memoryReviewReasons(context, decision);
      if (reasons.length) {
        // Preserve the exact proposal and researched evidence. Review failure
        // resumes this phase without repeating successful consolidation.
        store.db.prepare('UPDATE memory_jobs SET proposal=?,snapshot=? WHERE id=?').run(JSON.stringify(decision), JSON.stringify(context), job.id);
        if (!provider.reviewMemory) throw new MemoryValidationError('该模型适配器尚不支持重要记忆复核，提案已保存但未生效。');
        const reviewed = await research.call('review', async () => {
          const response = await provider.reviewMemory!(context!, decision);
          const checked = validateMemoryConsolidationDecision(response.decision, context!);
          validateReviewScope(decision, checked);
          return { ...response, decision: checked };
        }, { keys: decision.changes.map(change => change.key), reasons });
        if (closed()) return;
        usage = { model: reviewed.usage?.model ?? usage?.model, inputTokens: (usage?.inputTokens ?? 0) + (reviewed.usage?.inputTokens ?? 0), outputTokens: (usage?.outputTokens ?? 0) + (reviewed.usage?.outputTokens ?? 0) };
        const next = validateMemoryConsolidationDecision(reviewed.decision, context);
        validateReviewScope(decision, next);
        decision = next;
        store.db.prepare('UPDATE memory_jobs SET usage=? WHERE id=?').run(JSON.stringify(memoryStepUsage(store, job.id) ?? usage), job.id);
        store.db.prepare('UPDATE runs SET usage=? WHERE id=?').run(JSON.stringify(memoryStepUsage(store, runId, 'run_id') ?? usage), runId);
      }
      if (store.config.paused || !isMemoryConsolidationContextCurrent(store, context)) {
        stale(store, job, now(), '复核期间记忆或可见范围已变化；旧提案未提交。'); return;
      }
      if(context.kind==='workspace')commitWorkspace(store,context,decision,job,now());
      else commitMemoryConsolidation(store, context, decision, job.id, now());
      store.set('memory_error', null); store.set('memory_next_at', null);
    } catch (error) {
      if (closed()) return;
      const failedAt = now();
      if (!isMemoryConsolidationContextCurrent(store, context)) {
        stale(store, job, failedAt, '整理提交前记忆来源或版本已变化；重新建立快照。'); return;
      }
      const message = safeError(error);
      const attempts = Number(store.db.prepare('SELECT attempts FROM memory_jobs WHERE id=?').get(job.id)!.attempts);
      const nextAt = failedAt + Math.min(60, 2 ** Math.min(attempts - 1, 6)) * MINUTE;
      store.transaction(() => {
        store.db.prepare("UPDATE memory_jobs SET status='failed',finished_at=?,due_at=?,error=?,usage=? WHERE id=?").run(failedAt, nextAt, message, JSON.stringify(memoryStepUsage(store, job!.id) ?? usage ?? {}), job!.id);
        store.db.prepare("UPDATE runs SET status='failed',finished_at=?,error=?,usage=? WHERE id=?").run(failedAt, message, JSON.stringify(memoryStepUsage(store, runId, 'run_id') ?? usage ?? {}), runId);
        store.set('memory_error', message); store.set('memory_next_at', nextAt);
      });
    }
  } finally { active.delete(store.dir); }
}
