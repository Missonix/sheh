import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const STOP_REASONS = ['stop', 'end_turn', 'completed', 'length', 'max_tokens', 'max_output_tokens', 'toolUse', 'tool_calls', 'error', 'aborted', 'timeout', 'cancelled'] as const;
type StopReason = typeof STOP_REASONS[number];
export interface OpenClawFailureDiagnostic {
  category: 'output_limit' | 'request_timeout' | 'context_limit' | 'rate_limit' | 'authentication' | 'authorization' | 'insufficient_credits' | 'provider_unavailable' | 'request_rejected' | 'network' | 'unknown';
  httpStatus?: number;
  stopReason?: StopReason;
  /** Requested budget, not proof that the provider emitted this many tokens. */
  maxOutputTokens?: number;
  contextWindow?: number;
  /** Present only when this isolated turn's transport reports a lower limit. */
  effectiveMaxOutputTokens?: number;
  tokenUsage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const stop = (value: unknown): StopReason | undefined => typeof value === 'string' && (STOP_REASONS as readonly string[]).includes(value) ? value as StopReason : undefined;
const truncated = (reason: unknown) => reason === 'length' || reason === 'max_tokens' || reason === 'max_output_tokens';

function usage(value: unknown): OpenClawFailureDiagnostic['tokenUsage'] {
  const data = record(value);
  if (!data) return;
  const result = {
    inputTokens: count(data.input ?? data.inputTokens ?? data.prompt_tokens),
    outputTokens: count(data.output ?? data.outputTokens ?? data.completion_tokens),
    totalTokens: count(data.total ?? data.totalTokens ?? data.total_tokens),
  };
  const entries = Object.entries(result).filter(([, value]) => value !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Only fixed categories and scalar metadata leave this boundary. Never retain error text. */
export function classifyOpenClawFailure(stdout: string, stderr: string, provider?: string): OpenClawFailureDiagnostic {
  let httpStatus: number | undefined, stopReason: StopReason | undefined;
  let insufficientCredits = false, zhipuArrears = false;
  let tokenUsage: OpenClawFailureDiagnostic['tokenUsage'];
  const messages: string[] = [];
  const numericStatus = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
    ? value : typeof value === 'string' && /^[45]\d\d$/.test(value) ? Number(value) : undefined;
  const structured = (value: unknown, depth = 0): void => {
    const data = record(value);
    if (!data || depth > 3) return;
    if (data.code === 'insufficient_credits') insufficientCredits = true;
    if (provider === 'zhipu' && (data.code === '1113' || data.code === 1113)) zhipuArrears = true;
    for (const key of ['status', 'statusCode', 'status_code']) httpStatus ??= numericStatus(data[key]);
    stopReason ??= stop(data.stopReason ?? data.finish_reason ?? data.finishReason);
    if (Array.isArray(data.choices)) stopReason ??= stop(record(data.choices[0])?.finish_reason);
    tokenUsage ??= usage(data.usage);
    for (const key of ['message', 'errorMessage', 'code', 'type']) if (typeof data[key] === 'string') messages.push((data[key] as string).slice(0, 4000));
    for (const key of ['error', 'cause', 'response', 'meta', 'agentMeta', 'completion']) {
      if ((key === 'error' || key === 'cause') && typeof data[key] === 'string') messages.push((data[key] as string).slice(0, 4000));
      else structured(data[key], depth + 1);
    }
  };
  let plainStdout = '';
  try { structured(JSON.parse(stdout)); } catch { plainStdout = stdout.slice(-8000); }
  // A JSON envelope may include copied prompts: never classify its payload text.
  const diagnostics = stderr.slice(-32_000) + '\n' + plainStdout;
  if (httpStatus === undefined) {
    const matches = [...diagnostics.matchAll(/\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:Code|_code)?\s*[=:]\s*|Error:\s*)([45]\d{2})\b/gi)];
    if (matches.length) httpStatus = Number(matches.at(-1)![1]);
  }
  // Only recognize the host's diagnostic marker, not quoted stop strings in model prose.
  const incomplete = [...diagnostics.matchAll(/(?:^|\n)[^\n]{0,150}incomplete turn detected:\s+runId=[\w-]+\s+sessionId=[\w-]+[^\n]{0,300}\bstopReason=(\w+)\b/g)];
  if (incomplete.length) stopReason ??= stop(incomplete.at(-1)![1]);
  const source = messages.join('\n') + '\n' + diagnostics;
  let category: OpenClawFailureDiagnostic['category'];
  if (truncated(stopReason)) category = 'output_limit';
  else if (/context_length_exceeded|context (?:length|window)[^\n]{0,100}(?:exceed|overflow)|(?:exceed|overflow)[^\n]{0,80}context|maximum context (?:length|window)[^\n]{0,160}(?:requested|resulted in)|too many (?:input )?tokens|prompt (?:is )?too long/i.test(source)) category = 'context_limit';
  else if (httpStatus === 408 || httpStatus === 504 || /\b(?:ETIMEDOUT|UND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT|TimeoutError)\b|\b(?:request|upstream|gateway|connection|connect|stream|read|API|LLM)\b[^\n]{0,80}\b(?:timed?\s*out|timeout)\b/i.test(source)) category = 'request_timeout';
  else if (httpStatus === 429 && zhipuArrears) category = 'insufficient_credits';
  else if (httpStatus === 429 || /\brate_limit_exceeded\b|\brate limit (?:exceeded|reached)\b/i.test(source)) category = 'rate_limit';
  else if (httpStatus === 401 || /\binvalid_api_key\b|\bauthentication_error\b/i.test(source)) category = 'authentication';
  else if (httpStatus === 403) category = 'authorization';
  else if (httpStatus === 402 && insufficientCredits) category = 'insufficient_credits';
  else if (httpStatus !== undefined && httpStatus >= 500) category = 'provider_unavailable';
  else if (httpStatus !== undefined) category = 'request_rejected';
  else if (/\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|fetch failed|socket hang up)\b/i.test(source)) category = 'network';
  else category = 'unknown';
  return { category, ...(httpStatus !== undefined ? { httpStatus } : {}), ...(stopReason ? { stopReason } : {}), ...(tokenUsage ? { tokenUsage } : {}) };
}

/** Each invocation owns this file. Read a bounded tail without following symlinks. */
export async function readTurnDiagnostic(directory: string, sessionId: string): Promise<Partial<OpenClawFailureDiagnostic>> {
  const found: Partial<OpenClawFailureDiagnostic> = {};
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(sessionId)) return found;
  let file;
  try {
    file = await open(join(directory, 'diagnostic.log'), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile()) return found;
    const size = Math.min(stat.size, 256 * 1024), buffer = Buffer.alloc(size);
    await file.read(buffer, 0, size, Math.max(0, stat.size - size));
    for (const line of buffer.toString('utf8').split('\n')) {
      let data: Record<string, unknown> | undefined;
      try { data = record(JSON.parse(line)); } catch { continue; }
      if (!data) continue;
      for (const key of ['0', '1', 'message']) {
        const message = data[key];
        if (typeof message !== 'string') continue;
        // The exact isolated session must match; no global log or prior attempt is consulted.
        if (message.startsWith('incomplete turn detected: ') && new RegExp(`\\bsessionId=${sessionId}(?:\\s|$)`).test(message)) {
          const reason = stop(/\bstopReason=(\w+)\b/.exec(message)?.[1]);
          if (reason) found.stopReason = reason;
        }
        if (message.startsWith('[completions] clamp_max_tokens ')) {
          const limit = Number(/\boutput=(\d+)\b/.exec(message)?.[1]);
          if (Number.isSafeInteger(limit) && limit > 0) found.effectiveMaxOutputTokens = limit;
        }
      }
    }
  } catch { /* Missing logs never replace the original failure with another error. */ }
  finally { await file?.close().catch(() => {}); }
  // OpenClaw can discard stopReason/usage when it formats an incomplete turn for
  // the CLI. Query only projected metadata from this exact isolated session;
  // model content, prompts and reasoning never cross the SQLite read boundary.
  let database: DatabaseSync | undefined;
  try {
    const root = await realpath(directory);
    const expected = join(root, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
    if (await realpath(expected) !== expected) return found;
    database = new DatabaseSync(expected, { readOnly: true });
    const row = database.prepare(`SELECT json_extract(event_json,'$.message.stopReason') AS stopReason,
      json_extract(event_json,'$.message.errorMessage') AS errorMessage,
      json_extract(event_json,'$.message.usage.input') AS input,
      json_extract(event_json,'$.message.usage.output') AS output,
      json_extract(event_json,'$.message.usage.totalTokens') AS total
      FROM transcript_events WHERE session_id=? AND json_extract(event_json,'$.message.role')='assistant'
      ORDER BY seq DESC LIMIT 1`).get(sessionId) as Record<string, unknown> | undefined;
    const stopReason = stop(row?.stopReason), tokenUsage = usage(row);
    if (stopReason && !found.stopReason) found.stopReason = stopReason;
    if (tokenUsage) found.tokenUsage = tokenUsage;
    // Some CLI envelopes omit the failed assistant's error metadata. Reduce the
    // exact session's final error to categories here; never retain error text.
    if (['error', 'aborted', 'timeout'].includes(stopReason ?? '') && typeof row?.errorMessage === 'string') {
      const diagnostic = classifyOpenClawFailure('', row.errorMessage.slice(-8000));
      if (diagnostic.category !== 'unknown') found.category = diagnostic.category;
      if (diagnostic.httpStatus !== undefined) found.httpStatus = diagnostic.httpStatus;
    }
  } catch { /* Older or changed OpenClaw storage may omit these optional fields. */ }
  finally { database?.close(); }
  return found;
}

export function completeFailureDiagnostic(base: OpenClawFailureDiagnostic, turn: Partial<OpenClawFailureDiagnostic>, budget: { maxOutputTokens: number; contextWindow?: number }): OpenClawFailureDiagnostic {
  // Generic CLI `error` loses the provider's terminal reason. This turn's
  // confirmed truncation is more specific, but does not override another known failure.
  const terminalFailure = turn.stopReason && !['stop', 'end_turn', 'completed'].includes(turn.stopReason);
  const stopReason = base.category === 'unknown' && terminalFailure ? turn.stopReason : base.stopReason ?? turn.stopReason;
  const category = base.category === 'unknown' ? truncated(stopReason) ? 'output_limit' : turn.category ?? base.category : base.category;
  return { ...base, ...budget, category, ...(stopReason ? { stopReason } : {}),
    ...(base.httpStatus === undefined && turn.httpStatus !== undefined ? { httpStatus: turn.httpStatus } : {}),
    ...(!base.tokenUsage && turn.tokenUsage ? { tokenUsage: turn.tokenUsage } : {}),
    ...(turn.effectiveMaxOutputTokens !== undefined ? { effectiveMaxOutputTokens: turn.effectiveMaxOutputTokens } : {}) };
}

const outputLimitLabel = '模型达到本次输出长度上限，未生成完整回复';

/** Recognize the host's saved diagnostic, not a validation message quoting model text. */
export function isOutputLimitFailureMessage(error?: string | null): boolean {
  return !!error?.startsWith(outputLimitLabel) && /\(category=output_limit(?:, |\))/.test(error);
}

export function failureMessage(diagnostic: OpenClawFailureDiagnostic): string {
  const labels: Record<OpenClawFailureDiagnostic['category'], string> = {
    output_limit: outputLimitLabel,
    context_limit: '模型输入超过上下文上限，需要缩减输入或核对模型上下文配置',
    request_timeout: '模型服务请求超时', rate_limit: '模型服务暂时限流',
    authentication: '模型服务认证失败，请核对项目模型凭证', authorization: '当前模型凭证没有访问权限',
    insufficient_credits: '模型网关因额度拒绝了本次请求，请核对可用额度和请求的输出预留',
    provider_unavailable: '模型服务暂时不可用', request_rejected: '模型服务拒绝了这次请求',
    network: '连接模型服务失败', unknown: '模型调用异常，尚未识别具体原因',
  };
  const detail = [`category=${diagnostic.category}`,
    diagnostic.httpStatus !== undefined ? `httpStatus=${diagnostic.httpStatus}` : '',
    diagnostic.stopReason ? `stopReason=${diagnostic.stopReason}` : '',
    diagnostic.maxOutputTokens !== undefined ? `maxOutputTokens=${diagnostic.maxOutputTokens}` : '',
    diagnostic.contextWindow !== undefined ? `contextWindow=${diagnostic.contextWindow}` : '',
    diagnostic.effectiveMaxOutputTokens !== undefined ? `effectiveMaxOutputTokens=${diagnostic.effectiveMaxOutputTokens}` : '',
    ...Object.entries(diagnostic.tokenUsage ?? {}).map(([key, value]) => `${key}=${value}`),
  ].filter(Boolean).join(', ');
  return `${labels[diagnostic.category]}；本轮未提交。(${detail})`;
}
