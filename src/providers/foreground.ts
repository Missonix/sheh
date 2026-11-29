import { withModelExchangeScope } from '../model-exchange.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Store } from '../store.ts';
import { characterRunUsage } from '../model-usage.ts';
import type { CognitionProvider, DecisionResult, ModelRouteAttempt, ModelTokenUsage } from '../types.ts';
import type { NarrativeProvider } from '../narrative-types.ts';
import type { WorldProvider } from '../world-types.ts';
import { OpenClawError, OpenClawProvider, type OpenClawOptions } from './openclaw.ts';
import { fetchModelCompletion } from './model-fetch.ts';
import { defaultModelBaseUrl, foregroundFallbackConfig, isUnavailableModelFailure, modelProviderId, worldModelConfig } from './model-route.ts';

type Usage = NonNullable<DecisionResult['usage']>;
type ForegroundProvider = CognitionProvider & NarrativeProvider & WorldProvider & Pick<OpenClawProvider,'planQqProfile'|'reviewQqProfile'>;
const audit = new AsyncLocalStorage<{capture:(usage: Usage) => void;mayDispatch?:()=>boolean}>();
const dispatch = new AsyncLocalStorage<() => void>();

/** Persist the first refusal and the next dispatch even if the process stops before either route returns a decision. */
export function withForegroundRouteAudit<T>(store: Store, runId: string, operation: () => Promise<T>, ordinal?: number,mayDispatch?:()=>boolean): Promise<T> {
  return audit.run({mayDispatch,capture:usage => {
    if (!store.db.isOpen) return;
    const json = JSON.stringify(usage);
    if (ordinal === undefined) {
      store.db.prepare("UPDATE runs SET usage=? WHERE id=? AND status='running'").run(json,runId);
    } else store.transaction(() => {
      store.db.prepare("UPDATE character_calls SET usage=? WHERE run_id=? AND ordinal=? AND status='running'").run(json,runId,ordinal);
      store.db.prepare("UPDATE runs SET usage=? WHERE id=? AND status='running'").run(JSON.stringify(characterRunUsage(store,runId)??{}),runId);
    });
  }}, () => withModelExchangeScope(store, {runId, ordinal, mayDispatch}, operation));
}

function mayFailOver(error: unknown): error is OpenClawError {
  if (!(error instanceof OpenClawError) || !['RUN_FAILED','TIMEOUT'].includes(error.code) || !error.diagnostic) return false;
  return isUnavailableModelFailure(error.diagnostic);
}

/** Only a measured token count belongs to an attempted route. An absent receipt stays unknown. */
function tokens(usage?: ModelTokenUsage): ModelTokenUsage {
  const measured: ModelTokenUsage = {};
  for (const key of ['inputTokens','outputTokens','reasoningTokens','cachedInputTokens'] as const) {
    const value = usage?.[key];
    if (value !== undefined && Number.isSafeInteger(value) && value >= 0) measured[key] = value;
  }
  return measured;
}

export function createForegroundProvider(options: OpenClawOptions, control: {
  now?: () => number;
  /** A pause, shutdown or changed evidence invalidates dispatch to another provider. */
  currentRevision?: () => string | null;
} = {}): ForegroundProvider {
  const env = options.env ?? process.env;
  const primaryId = (options.modelId ?? env.SSAI_MODEL_ID)?.trim() ?? '';
  const primaryBase = options.baseUrl ?? env.SSAI_MODEL_BASE_URL ?? defaultModelBaseUrl;
  const primaryKey = options.apiKeyEnv ?? env.SSAI_MODEL_API_KEY_ENV ?? (modelProviderId(primaryBase) === 'zhipu' ? 'ZHIPU_API_KEY' : 'TOKENER_API_KEY');
  const characterRoute = {modelId:primaryId,baseUrl:primaryBase,apiKeyEnv:primaryKey};
  const fallback = foregroundFallbackConfig(env,characterRoute);
  const worldRoute = worldModelConfig(env,characterRoute);
  const worldFallback = worldRoute ? foregroundFallbackConfig(env,worldRoute,true) : fallback;
  // Both transports perform inference only. The kernel validates and commits the final decision once.
  const wire = options.requestCompletion ?? options.requestCharacter ?? fetchModelCompletion;
  const requestCompletion: typeof fetch = (url,init) => {
    if(audit.getStore()?.mayDispatch?.()===false)throw new OpenClawError('RUN_FAILED','此回合的会话或来源已失效');
    dispatch.getStore()?.();
    return wire(url,init);
  };
  if (!fallback && !worldRoute) return new OpenClawProvider({...options,requestCompletion});
  const common = {...options,...(fallback ? {generationTransport:'direct' as const} : {}),requestCompletion};
  const primary = new OpenClawProvider(common);
  const backup = fallback ? new OpenClawProvider({...common,...fallback}) : null;
  const world = worldRoute ? new OpenClawProvider({...common,...worldRoute}) : primary;
  const now = control.now ?? Date.now;

  async function run<T extends {usage?: Usage}>(operation: (provider: OpenClawProvider) => Promise<T>, source = primary): Promise<T> {
    const attempts: ModelRouteAttempt[] = [];
    const {capture,mayDispatch}=audit.getStore()??{};
    const revision = control.currentRevision?.();
    async function call(provider: OpenClawProvider): Promise<T> {
      const cfg = provider.getCharacterContextConfiguration();
      const attempt: ModelRouteAttempt = {model:cfg.modelId!,contextWindow:cfg.contextWindow!,maxOutputTokens:cfg.maxOutputTokens!,
        startedAt:now(),status:'not_sent'};
      attempts.push(attempt);
      try {
        const result = await dispatch.run(() => {
          attempt.startedAt = now();
          attempt.status = 'running';
          capture?.({model:attempt.model,routeAttempts:attempts});
        }, () => operation(provider));
        Object.assign(attempt,tokens(result.usage),{status:'completed',finishedAt:now()});
        const usage = {...result.usage,model:attempt.model,routeAttempts:attempts};
        capture?.(usage);
        return {...result,usage};
      } catch (error) {
        // Errors while assembling host context have no upstream receipt and cannot authorize another call.
        if (!(error instanceof OpenClawError)) throw error;
        const counts = {...tokens(error.diagnostic?.tokenUsage),...tokens(error.usage)};
        Object.assign(attempt,counts,{status:attempt.status === 'running' ? 'failed' : 'not_sent',finishedAt:now(),errorCode:error.code},
          error.diagnostic ? {category:error.diagnostic.category,httpStatus:error.diagnostic.httpStatus} : {});
        const usage = {...counts,model:attempt.model,routeAttempts:attempts};
        capture?.(usage);
        throw new OpenClawError(error.code,error.message,error.diagnostic,{usage,raw:error.raw});
      }
    }
    try { return await call(source); }
    catch (error) {
      if (!backup || (source === world && !worldFallback) || !mayFailOver(error) || attempts[0]?.status !== 'failed' || revision === null
        || control.currentRevision?.() !== revision || mayDispatch?.()===false) throw error;
      return call(backup);
    }
  }

  return {
    getCharacterContextConfiguration: () => primary.getCharacterContextConfiguration(),
    decide: ctx => run(provider => provider.decide(ctx)),
    generateWorld: ctx => run(provider => provider.generateWorld(ctx), world),
    narrate: ctx => run(provider => provider.narrate(ctx), world),
    perceive: ctx => run(provider => provider.perceive(ctx), world),
    decideCharacter: ctx => run(provider => provider.decideCharacter(ctx)),
    planQqProfile: (ctx,claimRepair) => run(provider => provider.planQqProfile(ctx,claimRepair)),
    reviewQqProfile: (ctx,claimRepair) => run(provider => provider.reviewQqProfile(ctx,claimRepair)),
    decideGroup: ctx => run(provider => provider.decideGroup(ctx)),
    observeGroupHistory: ctx => run(provider => provider.observeGroupHistory(ctx)),
  };
}
