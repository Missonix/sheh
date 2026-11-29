import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { OpenClawProvider, OpenClawError, type OpenClawOptions } from '../src/providers/openclaw.ts';
import type { NarratorContext, PerceptionContext } from '../src/narrative-types.ts';
import type { MemoryConsolidationContext } from '../src/memory-types.ts';
import { requireForegroundEvaluationModel } from './evaluation-models.ts';

// Paid transport checks use only the fixed synthetic contexts below. This file
// intentionally does not import Store or Kernel or load a character instance.
const reportPath = resolve('outputs/first-batch-generation-verification.json');
type Role = 'narrator' | 'perception' | 'consolidation';
interface Attempt {
  role: Role; model: string; startedAt: string; durationMs: number; status: 'passed' | 'failed';
  requestCount: number; protocol: { direct: boolean; jsonObject: boolean; noNativeTools: boolean; nonStreaming: boolean };
  usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; cachedInputTokens?: number };
  outputCounts?: { paragraphs?: number; cast?: number; observations?: number; changes?: number };
  failure?: { code: string; category?: string; httpStatus?: number; stopReason?: string; failureKind?: string };
}
interface Report { version: 1; scope: string; startedAt: string; updatedAt: string; verified: boolean; attempts: Attempt[]; configuredModels?: {foreground: string; consolidation: string}; }
const roles: Role[] = ['narrator', 'perception', 'consolidation'];
const safeCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function safeUsage(value: any): Attempt['usage'] {
  if (!value || typeof value !== 'object') return undefined;
  return Object.fromEntries(['inputTokens', 'outputTokens', 'reasoningTokens', 'cachedInputTokens'].flatMap(key => {
    const amount = safeCount(value[key]); return amount === undefined ? [] : [[key, amount]];
  }));
}
function safeFailure(error: unknown): NonNullable<Attempt['failure']> {
  if (!(error instanceof OpenClawError)) return { code: 'VERIFICATION_FAILED' };
  return { code: error.code, ...(error.diagnostic ? { category: error.diagnostic.category, httpStatus: error.diagnostic.httpStatus, stopReason: error.diagnostic.stopReason } : {}),
    ...(error.raw?.failureKind ? { failureKind: error.raw.failureKind } : {}) };
}
function contexts(now: number): { narrator: NarratorContext; perception: PerceptionContext; consolidation: MemoryConsolidationContext } {
  const persona: NarratorContext['persona'] = { id: 'transport-fixture', version: 1, name: '测试角色', identity: '摄影师', background: '住在海边。', personality: ['安静'], values: ['诚实'], desires: ['创作'],
    timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: 0, arousal: .2, energy: .8 } };
  const scene = { id: 'fixture-scene', seq: 1, at: now - 1000, sourceEventId: 'fixture-event', author: 'narrator' as const, kind: 'world' as const,
    text: '窗外一阵风吹动了树叶，桌上的一张空白纸轻轻晃动。', knownBy: [], sourceIds: [] };
  const narrator: NarratorContext = { instanceId: 'synthetic-transport-only', now, sleeping: false,
    reason: '隔离协议验证：只生成一条当前窗边的微小客观变化，不新增人物，不生成角色或用户行为，不安排后续剧情。', persona,
    mind: { location: '窗边', focus: '看书', intentions: [], updatedAt: now, drives: { curiosity: .3, shareDesire: .3, socialNeed: .2 } },
    chapters: [scene], cast: [], continuity: '房间安静，没有未完成事件。' };
  return { narrator, perception: { instanceId: narrator.instanceId, now, sleeping: false, persona,
    mind: { location: '窗边', focus: '看书' }, cast: [], candidates: [scene] },
    consolidation: { instanceId: narrator.instanceId, now, fromSeq: 0, throughSeq: 1, revision: 0, cutoff: 0,
      persona: { name: '测试角色', personality: ['安静'], values: ['诚实'], desires: ['创作'], timezone: 'Asia/Shanghai' }, memories: [],
      evidence: [{ id: 'fixture-birthday', seq: 1, at: now - 1000, kind: 'user_message', text: '我的生日是十一月四日。', sourceEventId: 'fixture-message', sourceIds: [] }] } };
}
async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const foregroundModel = requireForegroundEvaluationModel(process.env.SSAI_MODEL_ID), consolidationModel = process.env.SSAI_MEMORY_MODEL_ID?.trim();
  if (consolidationModel !== 'deepseek-flash' && consolidationModel !== 'claude-sonnet-5') throw Error('Unexpected configured consolidation model route; verification was not sent');
  const roleModel = (role: Role) => role === 'consolidation' ? consolidationModel : foregroundModel;
  const retry = process.argv.includes('--retry-failed');
  if (existsSync(reportPath) && !retry) throw Error('Report already exists; do not repeat paid checks without explicitly selecting failed roles');
  const report: Report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : { version: 1,
    scope: 'Three independent synthetic typed calls through configured Tokener compatible API. No live instance, character history, tools, user messages or raw model reasoning. Protocol verification only; not long-term quality validation.',
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), verified: false, attempts: [] };
  const latest = (role: Role) => report.attempts.filter(attempt => attempt.role === role && attempt.model === roleModel(role)).at(-1);
  const persist = () => {
    report.updatedAt = new Date().toISOString(); report.configuredModels = {foreground: foregroundModel, consolidation: consolidationModel}; report.verified = roles.every(role => latest(role)?.status === 'passed');
    mkdirSync(dirname(reportPath), { recursive: true }); writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  };
  const stateRoot = mkdtempSync(join(tmpdir(), 'ssai-generation-verification-'));
  try {
    for (const role of roles) {
      if (latest(role)?.status === 'passed') continue;
      const at = Date.now(), startedAt = new Date(at).toISOString();
      const attempt: Attempt = { role, model: roleModel(role), startedAt, durationMs: 0,
        status: 'failed', requestCount: 0, protocol: { direct: true, jsonObject: true, noNativeTools: true, nonStreaming: true } };
      report.attempts.push(attempt); persist();
      const options: OpenClawOptions = { stateRoot, modelId: roleModel(role), generationTransport: 'direct', timeoutMs: role === 'consolidation' ? 180_000 : 120_000,
        requestCompletion: async (url, init) => {
          const request = JSON.parse(String(init?.body));
          attempt.requestCount++; attempt.protocol.jsonObject &&= request.response_format?.type === 'json_object';
          attempt.protocol.noNativeTools &&= request.tools === undefined && request.functions === undefined;
          attempt.protocol.nonStreaming &&= request.stream === false;
          persist(); return globalThis.fetch(url, init);
        }, runCommand: async () => { attempt.protocol.direct = false; throw Error('Native execution prohibited in verification'); } };
      if (role === 'consolidation') Object.assign(options, {
        modelId: consolidationModel, baseUrl: process.env.SSAI_MEMORY_MODEL_BASE_URL || process.env.SSAI_MODEL_BASE_URL,
        apiKeyEnv: process.env.SSAI_MEMORY_MODEL_API_KEY_ENV || process.env.SSAI_MODEL_API_KEY_ENV,
        thinking: process.env.SSAI_MEMORY_THINKING || 'high', reasoning: true,
        maxTokens: process.env.SSAI_MEMORY_MODEL_MAX_OUTPUT_TOKENS === undefined ? 8192 : Number(process.env.SSAI_MEMORY_MODEL_MAX_OUTPUT_TOKENS),
        ...(process.env.SSAI_MEMORY_MODEL_CONTEXT_WINDOW === undefined ? {} : { contextWindow: Number(process.env.SSAI_MEMORY_MODEL_CONTEXT_WINDOW) }),
      });
      try {
        const provider = new OpenClawProvider(options), fixture = contexts(at);
        if (role === 'narrator') {
          const result = await provider.narrate(fixture.narrator); attempt.usage = safeUsage(result.usage);
          attempt.outputCounts = { paragraphs: result.decision.paragraphs.length, cast: result.decision.cast.length };
        } else if (role === 'perception') {
          const result = await provider.perceive(fixture.perception); attempt.usage = safeUsage(result.usage);
          attempt.outputCounts = { observations: result.decision.observations.length };
        } else {
          const result = await provider.consolidateMemory(fixture.consolidation); attempt.usage = safeUsage(result.usage);
          attempt.outputCounts = { changes: result.decision.changes.length };
        }
        if (attempt.requestCount !== 1 || !Object.values(attempt.protocol).every(Boolean)) throw Error('Unexpected transport protocol');
        attempt.status = 'passed';
      } catch (error) { attempt.failure = safeFailure(error); attempt.usage = safeUsage(error instanceof OpenClawError ? error.usage : undefined); }
      finally { attempt.durationMs = Date.now() - at; persist(); console.log(JSON.stringify(attempt)); }
    }
    console.log(JSON.stringify({ verified: report.verified, transportAttempts: report.attempts.reduce((total, attempt) => total + attempt.requestCount, 0), report: reportPath }));
    if (!report.verified) process.exitCode = 1;
  } finally { rmSync(stateRoot, { recursive: true, force: true }); }
}
main().catch(() => { console.error(JSON.stringify({ verified: false, failure: 'Verification setup failed; no raw diagnostic or configuration emitted.' })); process.exitCode = 1; });
