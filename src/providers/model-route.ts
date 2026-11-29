export const defaultModelBaseUrl = 'https://api.tokener.ai/v1';

/** Keep route labels safe for persisted diagnostics, even for private gateways. */
export function modelProviderId(baseUrl: string = defaultModelBaseUrl) {
  const origin = URL.parse(baseUrl)?.origin;
  if (origin === 'https://open.bigmodel.cn') return 'zhipu';
  if (origin === 'https://api.tokener.ai') return 'tokener';
  return 'openai-compatible';
}

export function configuredModelRoute(env: NodeJS.ProcessEnv = process.env): string | null {
  const modelId = env.SSAI_MODEL_ID?.trim();
  return modelId ? `${modelProviderId(env.SSAI_MODEL_BASE_URL)}/${modelId}` : env.SSAI_OPENCLAW_MODEL?.trim() || null;
}

export function configuredFallbackModelRoute(env: NodeJS.ProcessEnv = process.env): string | null {
  const modelId = env.SSAI_FALLBACK_MODEL_ID?.trim(), base = env.SSAI_FALLBACK_MODEL_BASE_URL?.trim();
  return modelId && base ? `${modelProviderId(base)}/${modelId}` : null;
}

interface ModelRoute {modelId:string;baseUrl:string;apiKeyEnv:string}

export function configuredWorldModelRoute(env: NodeJS.ProcessEnv = process.env): string | null {
  const modelId = env.SSAI_WORLD_MODEL_ID?.trim();
  return modelId ? `${modelProviderId(env.SSAI_WORLD_MODEL_BASE_URL)}/${modelId}` : configuredModelRoute(env);
}

function explicitRoute(env: NodeJS.ProcessEnv, prefix: 'SSAI_WORLD_MODEL'|'SSAI_FALLBACK_MODEL', primary: ModelRoute) {
  const modelId = env[prefix+'_ID']?.trim();
  const baseUrl = env[prefix+'_BASE_URL']?.trim(), apiKeyEnv = env[prefix+'_API_KEY_ENV']?.trim();
  const windowText = env[prefix+'_CONTEXT_WINDOW']?.trim(), contextWindow = Number(windowText);
  if (!modelId) {
    if (prefix === 'SSAI_WORLD_MODEL' && (baseUrl || apiKeyEnv || windowText)) throw new Error('Missing SSAI_WORLD_MODEL_ID for the configured world model.');
    return null;
  }
  if (!baseUrl || !apiKeyEnv || !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv) || !windowText || !/^\d+$/.test(windowText)
    || contextWindow < 4096 || contextWindow > 16_000_000) {
    throw new Error(`Set an explicit ${prefix}_BASE_URL, ${prefix}_API_KEY_ENV and ${prefix}_CONTEXT_WINDOW (4096–16000000).`);
  }
  const primaryUrl = URL.parse(primary.baseUrl), backupUrl = URL.parse(baseUrl);
  if (!primary.modelId || !primaryUrl || !backupUrl || [primaryUrl,backupUrl].some(url => url.username || url.password || url.search || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))))) {
    throw new Error('Foreground models require HTTPS or loopback HTTP routes without URL credentials, query parameters or fragments.');
  }
  if (primaryUrl.origin !== backupUrl.origin && primary.apiKeyEnv === apiKeyEnv) throw new Error('Different foreground provider origins require separate API key environment variables.');
  return {modelId,baseUrl,apiKeyEnv,contextWindow};
}

export function worldModelConfig(env: NodeJS.ProcessEnv, primary: ModelRoute) {
  return explicitRoute(env,'SSAI_WORLD_MODEL',primary);
}

export function foregroundFallbackConfig(env: NodeJS.ProcessEnv, primary: ModelRoute, omitDuplicate=false) {
  const route = explicitRoute(env,'SSAI_FALLBACK_MODEL',primary);
  if (route && route.modelId === primary.modelId && new URL(primary.baseUrl).href.replace(/\/+$/,'') === new URL(route.baseUrl).href.replace(/\/+$/,'')) {
    if (omitDuplicate) return null;
    throw new Error('The fallback must be a different model route.');
  }
  return route;
}

const unavailable = new Set(['network','request_timeout','provider_unavailable','rate_limit','insufficient_credits']);
export function isUnavailableModelFailure(diagnostic: {category:string;httpStatus?:number}): boolean {
  const {category,httpStatus} = diagnostic;
  return unavailable.has(category) && (httpStatus === undefined || [402,408,429].includes(httpStatus) || httpStatus >= 500);
}
