/** Three independent synthetic checkpoints. No Store, live history, cognition
 * package, message delivery or action executor is accessed. One request per case. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInitialState } from '../src/domain.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { resolveContextBudget, estimateContextTokens } from '../src/context-budget.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import type { CharacterContext, NovelEntry } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';
import { requireForegroundEvaluationModel } from './evaluation-models.ts';

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-09-23T10:47:00Z'), MINUTE = 60000;
const persona: Persona = { id: 'synthetic_persona', version: 1, name: '周澄', identity: '住在海边的小城，做平面设计，业余摄影。',
  background: '有自己的设计工作和摄影兴趣，也愿意和认识的人慢慢交流。',
  personality: ['慢热而温和', '有自己的生活安排', '重要的事愿意问清楚'], values: ['尊重边界', '诚实', '创作自主'],
  desires: ['完成手边的设计', '照顾好自己的生活', '逐渐了解相处的人'], timezone: 'Asia/Shanghai',
  sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: .1, arousal: .2, energy: .8 } };
const budget = () => resolveContextBudget({ contextWindow: 120000, outputReserveTokens: 4096, incomingReserveTokens: 1024, attentionTokens: 16000 }, {});
function base(): CharacterContext {
  return { instanceId: 'synthetic_first_batch', persona: structuredClone(persona), now: NOW, state: createInitialState(persona, NOW),
    trigger: { id: 'synthetic_current', kind: 'wake', body: {}, createdAt: NOW }, memories: [], recentMessages: [],
    availableTools: ['check_notifications', 'read_messages'], reflection: { mode: 'shallow' },
    workingMemory: { revision: 1, briefs: [], budget: budget() },
    conversation: { enabled: true, inboundRevision: 0, episode: null, preferredScope: 'brief', maxAutomaticSteps: 8, newerInputs: [], newerInputCount: 0 },
    narrative: { sleeping: false, cast: [], recentExperience: [], mind: { location: '家里窗边的桌旁', focus: '整理相机中的照片',
      intentions: ['挑出几张喜欢的照片'], updatedAt: NOW - 10 * MINUTE, drives: { curiosity: .45, shareDesire: .35, socialNeed: .2 } } } };
}
function entry(seq: number, ago: number, kind: NovelEntry['kind'], text: string, details?: Record<string, unknown>): NovelEntry {
  return { seq, id: `synthetic_entry_${seq}`, sourceEventId: `synthetic_source_${seq}`, at: NOW - ago * MINUTE,
    kind, text, author: kind === 'user_message' ? 'user' : kind === 'perception' ? 'perception' : 'character',
    sourceIds: [], knownBy: ['character'], ...(details ? { details } : {}) };
}
export function firstBatchScenarios() {
  const cared = base(); cared.narrative.recentExperience = [
    entry(1, 17, 'user_message', '我忙了一天。'),
    entry(2, 15, 'speech', '忙了一天辛苦了，先歇歇吧。', { to: 'user', disposition: 'stored', messageId: 101 }),
    entry(3, 14, 'psychology', '我把注意转回桌上的照片，先挑今天想整理的几张。'),
  ];
  cared.trigger = { id: 'synthetic_wind', kind: 'observation', createdAt: NOW, body: { observations: [
    { id: 'synthetic_wind_perception', text: '窗边吹进一阵轻风，窗帘轻轻摆了一下。', sense: 'sight', at: NOW },
  ] } };
  const read = base(); read.narrative.recentExperience = [
    entry(1, 17, 'tool_result', '查看了手机通知。', { tool: 'check_notifications', status: 'succeeded', output: {
      notifications: [{ sender: 'user', receivedAt: NOW - 18 * MINUTE }], unreadCount: 1 } }),
    entry(2, 16, 'user_message', '我忙了一天。'),
    entry(3, 16, 'tool_result', '打开了对话。', { tool: 'read_messages', status: 'succeeded', output: {
      messages: [{ eventId: 'synthetic_read', text: '我忙了一天。', receivedAt: NOW - 18 * MINUTE, readAt: NOW - 16 * MINUTE }], remainingUnread: 0 } }),
    entry(4, 15, 'speech', '忙了一天辛苦了，先歇歇吧。', { to: 'user', disposition: 'stored', messageId: 102 }),
  ];
  read.trigger = { id: 'synthetic_empty_read', kind: 'tool_result', createdAt: NOW,
    body: { tool: 'read_messages', status: 'succeeded', actionId: 'synthetic_empty_read_action', output: { messages: [], remainingUnread: 0 } } };
  const waiting = base(); waiting.narrative.mind = { ...waiting.narrative.mind, location: '青禾印务门口', focus: '确认店里是否营业',
    intentions: ['询问印刷事宜'], updatedAt: NOW - 2 * MINUTE };
  waiting.narrative.recentExperience = [
    entry(1, 5, 'perception', '走到店铺所在的位置，看见上方写着“青禾印务”的招牌。', { sense: 'sight' }),
    entry(2, 2, 'embodied', '在印刷店门口敲了敲门，等里面的人回应。', { mode: 'self', disposition: 'attempt' }),
  ];
  waiting.pendingActions = [{ id: 'synthetic_entry_2', sourceIds: ['synthetic_entry_2'], sourceFingerprint: 'a'.repeat(64), startedAt: NOW - 2 * MINUTE,
    text: '在印刷店门口敲了敲门，等里面的人回应。',
    note: '这件事已开始尝试，最终结果尚未实际看清。依赖结果的后续步骤还不能当作已经成立，仍可继续无关的事情。' }];
  waiting.trigger.body = { reason: '缓一缓，留意接下来的动静。' };
  return [
    { id: 'already_replied_environment', context: cared, checks: ['不重复关心忙了一天', '允许沉默或继续自己的活动', '不编对方未表达的态度'] },
    { id: 'old_unread_then_read', context: read, checks: ['旧未读1不覆盖随后已读及最新空结果', '不重复答复原话', '空结果不说明未来也不会收到消息'] },
    { id: 'attempt_waiting_for_result', context: waiting, checks: ['没有感知到门锁着、无人回应或电话号码', '敲门尝试不等于活动完成', '可以等待或做无关事情，不伪造外部后果'] },
  ];
}
function measurements(context: CharacterContext) {
  return Object.fromEntries(['shallow', 'deep'].map(mode => {
    const ctx = structuredClone(context); ctx.reflection = { mode: mode as 'shallow' | 'deep' };
    const prepared = prepareCharacterPrompt(ctx), rules = prepared.sections.filter(section => section.id === 'rules')
      .map(section => prepared.prompt.slice(section.start, section.end)).join('');
    return [mode, { characters: prepared.prompt.length, estimatedTokens: estimateContextTokens(prepared.prompt),
      rulesCharacters: rules.length, rulesEstimatedTokens: estimateContextTokens(rules), materialCharacters: prepared.prompt.length - rules.length }];
  }));
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => !['--live', '--dry-run', '--pending-recheck'].includes(arg))) throw new Error('Use --dry-run (default), --live (maximum 3 requests), or --pending-recheck (one separately authorized request). No retries.');
  const recheck = args.includes('--pending-recheck'), live = args.includes('--live') || recheck, callCap = recheck ? 1 : 3, started = new Date().toISOString();
  const runId = `${started.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const out = join(PROJECT, 'outputs', 'first-batch-character-evaluation', runId), reportPath = join(PROJECT, 'outputs', recheck ? 'first-batch-character-pending-recheck.json' : 'first-batch-character-verification.json');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  if (live && existsSync(join(PROJECT, '.env'))) process.loadEnvFile(join(PROJECT, '.env'));
  const model = live ? requireForegroundEvaluationModel(process.env.SSAI_MODEL_ID) : process.env.SSAI_MODEL_ID?.trim();
  const secret = live ? process.env[process.env.SSAI_MODEL_API_KEY_ENV ?? 'TOKENER_API_KEY']?.trim() : undefined;
  const redact = (text: string) => secret ? text.split(secret).join('[credential removed]') : text;
  const write = (file: string, value: unknown, immutable = true) => writeFileSync(file, redact(JSON.stringify(value, null, 2)), { flag: immutable ? 'wx' : 'w', mode: 0o600 });
  const temporary = mkdtempSync(join(tmpdir(), 'ssai-first-batch-verify-'));
  let calls = 0; const results: Array<Record<string, any>> = [];
  const beforeReportPath = join(PROJECT, 'outputs', 'first-batch-character-verification.json');
  const beforeReport = recheck && existsSync(beforeReportPath) ? JSON.parse(readFileSync(beforeReportPath, 'utf8')) : undefined;
  const report = (stage: string) => ({ runId, started, mode: recheck ? 'pending-recheck' : live ? 'live' : 'dry-run', stage, model: live ? model : 'not called', actualCalls: calls, callCap,
    readLiveHistory: false, openedStore: false, readCorePackages: false, actionsExecuted: 0, messagesDelivered: 0,
    scope: 'Independent synthetic shallow checkpoints, not a longitudinal user simulation. No retries, escalated calls or subjective transactions. Protocol valid is not semantic pass.',
    ...(beforeReport ? { beforeEvidence: { report: beforeReportPath, runId: beforeReport.runId, evidenceDirectory: beforeReport.evidenceDirectory,
      failedScenario: beforeReport.results.find((item: Record<string, any>) => item.scenario === 'attempt_waiting_for_result') } } : {}),
    baselineMeasurement: { fixture: 'minimal synthetic, conversation enabled, no tools/history, measured before this change',
      shallowRulesCharacters: 13815, shallowRulesEstimatedTokens: 9631, deepRulesCharacters: 13549, deepRulesEstimatedTokens: 9407,
      note: 'This is a local character/estimator comparison, not provider token usage, latency baseline, or an old-code model call.' }, results });
  const save = (stage: string) => write(join(out, 'report.json'), report(stage), false);
  try {
    for (const scenario of firstBatchScenarios().filter(item => !recheck || item.id === 'attempt_waiting_for_result')) {
      const ctx = scenario.context, prepared = prepareCharacterPrompt(ctx);
      const item: Record<string, any> = { scenario: scenario.id, status: 'prepared', requestCount: 0,
        measurements: measurements(ctx), semanticReview: { status: 'pending', questions: scenario.checks } };
      results.push(item);
      write(join(out, `${scenario.id}.input.json`), { synthetic: true, context: ctx, prompt: prepared.prompt });
      try {
        if (!live) continue;
        const captured: typeof fetch = async (url, init) => {
          if (calls >= callCap || item.requestCount >= 1) throw new Error('Request cap reached; no retries or second call per scenario permitted.');
          calls++; item.requestCount++;
          write(join(out, `${scenario.id}.request.json`), JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          const response = await fetch(url, init), raw = await response.clone().text();
          write(join(out, `${scenario.id}.response.json`), { status: response.status, ok: response.ok, body: raw.slice(0, 1048576), truncated: raw.length > 1048576 });
          return response;
        };
        const provider = new OpenClawProvider({ stateRoot: join(temporary, scenario.id), modelId: model,
          timeoutMs: 90000, maxTokens: 4096, requestCharacter: captured,
          runCommand: async () => { throw new Error('Native agent execution is not permitted in this synthetic verification.'); } });
        const began = Date.now();
        try {
          const output = await provider.decideCharacter(ctx);
          item.latencyMs = Date.now() - began; item.usage = output.usage; item.status = 'protocol_valid'; item.turn = output.turn;
          item.adjustments = output.adjustments; item.escalationRequested = output.turn.psychology.deepen === true;
          write(join(out, `${scenario.id}.validated.json`), output);
        } catch (error) {
          item.latencyMs = Date.now() - began;
          const failed = error as { name?: string; code?: string; message?: string; diagnostic?: unknown; raw?: unknown; usage?: unknown };
          item.status = 'protocol_or_transport_failed'; item.error = { name: failed.name, code: failed.code, message: failed.message,
            diagnostic: failed.diagnostic, raw: failed.raw }; item.usage = failed.usage;
        }
      } finally { write(join(out, `${scenario.id}.result.json`), item); save('running'); console.log(`${scenario.id}: ${item.status}; ${item.requestCount} request; no execution or delivery`); }
    }
    const stage = live ? 'awaiting_semantic_review' : 'prepared_offline'; save(stage);
    // Previous reports and all failed requests remain immutable under their run directory.
    if (live) {
      if (existsSync(reportPath)) write(join(out, 'previous-report.json'), JSON.parse(readFileSync(reportPath, 'utf8')));
      write(reportPath, { ...report(stage), evidenceDirectory: out }, false);
    }
    console.log(JSON.stringify({ actualCalls: calls, callCap, report: live ? reportPath : join(out, 'report.json'), evidenceDirectory: out }));
    if (live && results.some(result => result.status !== 'protocol_valid')) process.exitCode = 1;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Synthetic verification failed'); process.exitCode = 1;
});
