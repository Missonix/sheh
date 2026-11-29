import { AsyncLocalStorage } from 'node:async_hooks';
import type { Store } from './store.ts';

interface TraceScope {
  runId?: string;
  ordinal?: number;
  purpose?: string;
  mayDispatch?: () => boolean;
}
const scopes = new AsyncLocalStorage<TraceScope & {store:Store}>();

/** Only an explicitly selected local instance records the model-facing material. */
export function withModelExchangeScope<T>(store: Store, scope: TraceScope, operation: () => Promise<T>): Promise<T> {
  const allowed = (process.env.SSAI_MODEL_TRACE_INSTANCES ?? '').split(',').map(id => id.trim()).filter(Boolean);
  if (!allowed.length || !allowed.includes(store.config.id)) return operation();
  return scopes.run({...scope, store}, operation);
}

// The Tokener streaming adapter can change request options after prompt assembly.
const wireRequestUpdates = new AsyncLocalStorage<(body: string) => void>();

export function recordAdjustedModelRequest(body: string): void {
  wireRequestUpdates.getStore()?.(body);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function publicText(content: unknown): unknown {
  if (typeof content === 'string' || content === null) return content;
  if (!Array.isArray(content)) return undefined;
  return content.flatMap(part => {
    const {type, text} = object(part);
    return (type === 'text' || type === 'output_text') && typeof text === 'string' ? [{type, text}] : [];
  });
}

function functionCall(value: unknown) {
  const call = object(value);
  if (typeof call.name !== 'string' && typeof call.arguments !== 'string') return undefined;
  return {name: typeof call.name === 'string' ? call.name : undefined,
    arguments: typeof call.arguments === 'string' ? call.arguments : undefined};
}

function errorLabel(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^[a-z\d_.:-]{1,80}$/i.test(value) && !/^(?:sk-|apikey_|bearer)/i.test(value)) return value;
}

// Select the API-visible answer before validation, including refused, truncated
// or malformed decision text. Unknown fields may contain private provider traces.
function publicResponse(value: unknown): string | null {
  const {choices, error} = object(value);
  if (!Array.isArray(choices)) {
    const detail = object(error);
    const code = errorLabel(detail.code), type = errorLabel(detail.type);
    return code !== undefined || type !== undefined ? JSON.stringify({error:{code,type}}) : null;
  }
  return JSON.stringify({choices: choices.map(value => {
    const choice = object(value), message = object(choice.message);
    return {
      index: typeof choice.index === 'number' ? choice.index : undefined,
      finish_reason: typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined,
      message: {
        role: message.role === 'assistant' ? 'assistant' : undefined,
        content: publicText(message.content),
        refusal: typeof message.refusal === 'string' ? message.refusal : undefined,
        function_call: functionCall(message.function_call),
        tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls.map(item => {
          const tool = object(item);
          return {id:typeof tool.id === 'string' ? tool.id : undefined, type:tool.type === 'function' ? 'function' : undefined,
            function:functionCall(tool.function)};
        }) : undefined,
      },
    };
  })});
}

export function startModelExchange(provider: string, model: string, request: string) {
  const scope = scopes.getStore();
  if (!scope || !scope.store.db.isOpen || scope.mayDispatch?.() === false) return;
  const {db} = scope.store;
  const row = db.prepare(`INSERT INTO model_exchanges
    (run_id, call_ordinal, purpose, provider, model, started_at, status, request_json)
    VALUES (?, ?, COALESCE(?, (SELECT purpose FROM runs WHERE id=?)), ?, ?, ?, 'running', ?)`)
    .run(scope.runId ?? null, scope.ordinal ?? null, scope.purpose ?? null, scope.runId ?? null, provider, model, Date.now(), request);
  const id = row.lastInsertRowid;
  return {
    dispatch<T>(operation: () => Promise<T>): Promise<T> {
      return wireRequestUpdates.run(body => {
        if (db.isOpen) db.prepare("UPDATE model_exchanges SET request_json=? WHERE id=? AND status='running'").run(body, id);
      }, operation);
    },
    finish(status: 'received' | 'failed', http: number | null, body: unknown, code?: string) {
      if (!db.isOpen) return;
      db.prepare(`UPDATE model_exchanges SET status=?, finished_at=?, http_status=?, response_json=?, error_code=?
        WHERE id=? AND status='running'`).run(status, Date.now(), http, publicResponse(body), code ?? null, id);
    },
  };
}
