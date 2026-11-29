/** Typed, read-only judgments. No tools, memory writes or character decisions. */
export type JevMode = 'off' | 'shadow' | 'prefer';
export type SemanticTask = 'perception' | 'intentions' | 'memory_index' | 'evidence';
export interface JevConfig {
  mode: JevMode; model: string; features: Record<SemanticTask, boolean>;
  perceptionTimeoutMs: number; backgroundTimeoutMs: number;
}
export function jevConfig(env: NodeJS.ProcessEnv = process.env): JevConfig {
  const timeout = (key: string, fallback: number) => /^\d+$/.test(env[key] ?? '') && Number(env[key]) >= 1 && Number(env[key]) <= 10_000 ? Number(env[key]) : fallback;
  const mode = env.SSAI_JEV_MODE;
  return { mode: mode === 'prefer' || mode === 'shadow' ? mode : 'off', model: 'jev-1.13.0',
    features: Object.fromEntries(['perception','intentions','memory_index','evidence'].map(task => [task, !['0','false','off'].includes(env[`SSAI_JEV_${task.toUpperCase()}`] ?? '')])) as JevConfig['features'],
    perceptionTimeoutMs: timeout('SSAI_JEV_PERCEPTION_TIMEOUT_MS', 2500), backgroundTimeoutMs: timeout('SSAI_JEV_BACKGROUND_TIMEOUT_MS', 4000) };
}
export interface ChoiceQuestion { type: 'choice'; instructions: string; criteria: Record<string, string> }
export interface JudgmentBatch { state: unknown; questions: Record<string, ChoiceQuestion> }
export interface ChoiceAnswer { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
export interface JudgmentResult {
  answers: Record<string, ChoiceAnswer>; model: string; provider: 'jev' | 'llm'; durationMs: number;
  usage?: { inputTokens?: number; outputTokens?: number; model?: string };
}
export interface JudgmentStep {
  provider: 'jev' | 'llm' | 'local'; model?: string; status: 'completed' | 'failed' | 'skipped';
  durationMs: number; reason?: string; adopted?: boolean; usage?: JudgmentResult['usage'];
  answers?: Record<string, ChoiceAnswer>;
  references?: Record<string,{subjectId:string;subjectVersion:string;targetId?:string;targetVersion?:string;sourceIds:string[];start?:number;end?:number}>;
}
export interface Judge { judge(batch: JudgmentBatch, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<JudgmentResult> }
export type JevErrorCode = 'not_configured' | 'timeout' | 'cancelled' | 'auth' | 'rate_limit' | 'service' | 'network' | 'invalid_response' | 'request_limit' | 'invalid_request' | 'circuit_open';
export class JevError extends Error {
  readonly code: JevErrorCode;
  constructor(code: JevErrorCode) { super(`Jev judgment unavailable (${code}).`); this.name = 'JevError'; this.code = code; }
}
export const judgmentError = (error: unknown): string => error instanceof JevError ? error.code : 'provider_failed';
const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const probability = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

export function validateJudgmentAnswers(value: unknown, batch: JudgmentBatch): Record<string, ChoiceAnswer> {
  if (!record(value) || Object.keys(value).length !== Object.keys(batch.questions).length) throw new JevError('invalid_response');
  const answers: Record<string, ChoiceAnswer> = {};
  for (const [id, question] of Object.entries(batch.questions)) {
    const a = value[id], options = Object.keys(question.criteria);
    if (!record(a) || a.type !== 'choice' || !options.includes(a.choice) || !probability(a.confidence) || !record(a.probabilities)
      || Object.keys(a.probabilities).length !== options.length || options.some(key => !probability(a.probabilities[key]))) throw new JevError('invalid_response');
    const scores = options.map(key => a.probabilities[key] as number);
    if (Math.abs(scores.reduce((n, p) => n + p, 0) - 1) > .025 || a.probabilities[a.choice] < Math.max(...scores) - .001) throw new JevError('invalid_response');
    answers[id] = { type: 'choice', choice: a.choice, confidence: a.confidence, probabilities: { ...a.probabilities } };
  }
  return answers;
}

export function validateJudgmentBatch(batch: JudgmentBatch, model: string): string {
  const questions = Object.values(batch.questions);
  if (!questions.length || questions.length > 64 || questions.some(q => q.type !== 'choice' || !q.instructions || Object.keys(q.criteria).length < 2 || Object.keys(q.criteria).length > 255)) throw new JevError('invalid_request');
  const body = JSON.stringify({ model, state: batch.state, questions: batch.questions });
  if (Buffer.byteLength(body) > 48_000) throw new JevError('request_limit');
  return body;
}

/** Native fetch pools connections. One attempt includes headers AND the complete response body. */
export class JevClient implements Judge {
  private readonly key: string;
  readonly model: string;
  private readonly url: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private failures = 0;
  private blockedUntil = 0;
  private probe = false;
  private circuitEpoch = 0;
  private controllers = new Set<AbortController>();
  private closed = false;
  constructor(options: { apiKey?: string; model?: string; url?: string; fetch?: typeof fetch; now?: () => number } = {}) {
    this.key = options.apiKey ?? process.env.TYPESAFE_API_KEY ?? '';
    this.model = options.model ?? 'jev-1.13.0';
    this.url = options.url ?? 'https://api.typesafe.ai/v1/systemone';
    const url = new URL(this.url);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)))) throw new JevError('invalid_request');
    this.fetcher = options.fetch ?? fetch; this.now = options.now ?? Date.now;
  }
  status() { return { configured: Boolean(this.key), model: this.model, blockedUntil: this.blockedUntil || null, failures: this.failures, probing: this.probe }; }
  close() { this.closed = true; for (const controller of this.controllers) controller.abort(); }
  async judge(batch: JudgmentBatch, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JudgmentResult> {
    if (!this.key) throw new JevError('not_configured');
    if (this.closed || options.signal?.aborted) throw new JevError('cancelled');
    const body = validateJudgmentBatch(batch, this.model), started = this.now();
    if (this.blockedUntil > started || this.blockedUntil && this.probe) throw new JevError('circuit_open');
    const probing = Boolean(this.blockedUntil); if (probing) this.probe = true;
    const epoch = this.circuitEpoch;
    const controller = new AbortController(); this.controllers.add(controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort: ((error: Error) => void) | undefined;
    const cancel = () => { controller.abort(); rejectAbort?.(new JevError('cancelled')); };
    options.signal?.addEventListener('abort', cancel, { once: true });
    const deadline = new Promise<never>((_, reject) => {
      rejectAbort = reject;
      timer = setTimeout(() => { reject(new JevError('timeout')); controller.abort(); }, options.timeoutMs ?? 4000);
      controller.signal.addEventListener('abort', () => reject(new JevError('cancelled')), { once: true });
    });
    try {
      const work = async (): Promise<JudgmentResult> => {
        const response = await this.fetcher(this.url, { method: 'POST', headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' }, body, signal: controller.signal, redirect: 'error' });
        if (!response.ok) {
          const code: JevErrorCode = [401,403].includes(response.status) ? 'auth' : [429,529].includes(response.status) ? 'rate_limit' : response.status >= 500 ? 'service' : 'invalid_request';
          const retry = response.headers.get('retry-after');
          if (code === 'rate_limit') {
            const ms = retry && /^\d+(\.\d+)?$/.test(retry) ? Number(retry) * 1000 : retry ? Date.parse(retry) - this.now() : 60_000;
            this.blockedUntil = this.now() + Math.max(1000, Math.min(Number.isFinite(ms) ? ms : 60_000, 300_000));
            this.circuitEpoch++;
          }
          await response.body?.cancel().catch(() => {});
          throw new JevError(code);
        }
        const reader = response.body?.getReader(); if (!reader) throw new JevError('invalid_response');
        const chunks: Uint8Array[] = []; let bytes = 0;
        try {
          for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.length; if (bytes > 1_000_000) throw new JevError('invalid_response'); chunks.push(part.value); }
        } finally { await reader.cancel().catch(() => {}); }
        let json: any; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new JevError('invalid_response'); }
        if (!record(json) || json.model !== this.model || !record(json.usage)
          || !Number.isSafeInteger(json.usage.input_tokens) || json.usage.input_tokens < 0 || !Number.isSafeInteger(json.usage.output_tokens) || json.usage.output_tokens < 0) throw new JevError('invalid_response');
        return { answers: validateJudgmentAnswers(json.answers, batch), provider: 'jev', model: json.model, durationMs: Math.max(0, this.now() - started),
          usage: { model: json.model, inputTokens: json.usage.input_tokens, outputTokens: json.usage.output_tokens } };
      };
      const result = await Promise.race([work(), deadline]);
      if (epoch === this.circuitEpoch) { this.failures = 0; this.blockedUntil = 0; } return result;
    } catch (error) {
      const failure = error instanceof JevError ? error : new JevError(controller.signal.aborted ? 'cancelled' : 'network');
      if (failure.code === 'auth') { this.blockedUntil = Math.max(this.blockedUntil,this.now() + 300_000); this.circuitEpoch++; }
      if (['timeout','network','service','invalid_response'].includes(failure.code) && ++this.failures >= 3) { this.blockedUntil = Math.max(this.blockedUntil,this.now() + 60_000); this.circuitEpoch++; }
      throw failure;
    } finally {
      clearTimeout(timer); options.signal?.removeEventListener('abort', cancel); this.controllers.delete(controller); if (probing) this.probe = false;
    }
  }
}
