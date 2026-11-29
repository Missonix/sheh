import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { StudioError } from './character-studio-model.ts';
import { isQwenImageProtocol } from './studio-image-protocol.ts';

type Env = Record<string, string | undefined>;
interface StoredSettings { version: 1; modelId: string; baseUrl: string; apiKey?: string }
interface EffectiveSettings { modelId: string; baseUrl: string; apiKey?: string; localKey?: string; source: 'environment' | 'local' }
export interface StudioImageSettings { modelId: string; baseUrl: string; apiKeyConfigured: boolean; configured: boolean; source: 'environment' | 'local' }
const PRIVATE_KEY = 'SSAI_STUDIO_IMAGE_PRIVATE_KEY';

function plain(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new StudioError('invalid_settings', '生图模型设置格式无效。');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !allowed.includes(key))) throw new StudioError('invalid_settings', '生图模型设置包含不支持的字段。');
  return record;
}
function model(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 256 || /[\x00-\x1f\x7f]/.test(value)) throw new StudioError('invalid_model', '请填写有效的生图模型名称。');
  return value.trim();
}
function baseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw new StudioError('invalid_base_url', '请填写有效的 API 地址。');
  let url: URL; try { url = new URL(value.trim()); } catch { throw new StudioError('invalid_base_url', '请填写完整的 HTTPS API 地址。'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password || url.search || url.hash) throw new StudioError('invalid_base_url', 'API 地址须使用 HTTPS（本机可用 HTTP），且不能包含账号、密码、查询参数或片段。');
  return url.href.replace(/\/+$/, '');
}
function key(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 8192 || /[^\x21-\x7e]/.test(value.trim())) throw new StudioError('invalid_api_key', '密钥格式无效；请填写密钥本身，不要包含空格或换行。');
  return value.trim() || undefined;
}
function location(dataRoot: string, create = false): string {
  const root = resolve(dataRoot), studio = join(root, 'studio');
  try {
    for (const directory of [root, studio]) {
      if (!existsSync(directory)) { if (!create) return join(studio, 'image-provider.json'); mkdirSync(directory, { recursive: true, mode: 0o700 }); }
      const stat = lstatSync(directory); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('unsafe directory');
    }
    return join(studio, 'image-provider.json');
  } catch { throw new StudioError('settings_storage', '生图设置目录不可用；请检查本机目录权限及是否使用了符号链接。'); }
}
function readStored(dataRoot: string): StoredSettings | null {
  const file = location(dataRoot);
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd); if (!stat.isFile() || stat.size > 16_384) throw new Error('invalid settings file');
    const value = plain(JSON.parse(readFileSync(fd, 'utf8')), ['version', 'modelId', 'baseUrl', 'apiKey']);
    if (value.version !== 1) throw new Error('unsupported version');
    return { version: 1, modelId: model(value.modelId), baseUrl: baseUrl(value.baseUrl), ...(key(value.apiKey) ? { apiKey: key(value.apiKey) } : {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new StudioError('settings_storage', '无法安全读取生图模型设置；原文件未修改。');
  } finally { if (fd !== undefined) closeSync(fd); }
}
function environment(env: Env): EffectiveSettings {
  const keyName = env.SSAI_IMAGE_MODEL_API_KEY_ENV ?? env.SSAI_MODEL_API_KEY_ENV ?? 'TOKENER_API_KEY';
  const apiKey = /^[A-Z][A-Z0-9_]*$/.test(keyName) ? env[keyName] : undefined;
  return { modelId: env.SSAI_IMAGE_MODEL_ID?.trim() || '', baseUrl: baseUrl(env.SSAI_IMAGE_MODEL_BASE_URL ?? env.SSAI_MODEL_BASE_URL ?? 'https://api.tokener.ai/v1'), apiKey, source: 'environment' };
}
function effective(dataRoot: string, env: Env): EffectiveSettings {
  const fallback = environment(env), stored = readStored(dataRoot);
  if (!stored) return fallback;
  const inheritedKey = new URL(stored.baseUrl).origin === new URL(fallback.baseUrl).origin ? fallback.apiKey : undefined;
  return { modelId: stored.modelId, baseUrl: stored.baseUrl, apiKey: stored.apiKey ?? inheritedKey, localKey: stored.apiKey, source: 'local' };
}
function view(value: EffectiveSettings): StudioImageSettings {
  return { modelId: value.modelId, baseUrl: value.baseUrl, apiKeyConfigured: !!value.apiKey, configured: !!value.modelId && !!value.apiKey, source: value.source };
}
export function getStudioImageSettings(dataRoot: string, env: Env = process.env): StudioImageSettings { return view(effective(dataRoot, env)); }

/** Fresh snapshot for each new image job; never expose this internal environment through an HTTP response. */
export function readStudioImageEnv(dataRoot: string, env: Env = process.env): Env {
  const settings = effective(dataRoot, env);
  return { ...env, SSAI_IMAGE_MODEL_ID: settings.modelId, SSAI_IMAGE_MODEL_BASE_URL: settings.baseUrl, SSAI_IMAGE_MODEL_API_KEY_ENV: PRIVATE_KEY, [PRIVATE_KEY]: settings.apiKey };
}
function candidate(dataRoot: string, input: unknown, env: Env): EffectiveSettings {
  const value = plain(input, ['modelId', 'baseUrl', 'apiKey']), previous = effective(dataRoot, env);
  const nextModel = model(value.modelId), nextBase = baseUrl(value.baseUrl), nextKey = key(value.apiKey);
  const sameOrigin = new URL(previous.baseUrl).origin === new URL(nextBase).origin;
  if (!nextKey && !sameOrigin && previous.apiKey) throw new StudioError('key_required_for_origin', '更换 API 服务地址后，请重新填写该服务的密钥；不会把原服务的密钥发送到新地址。');
  const apiKey = nextKey ?? (sameOrigin ? previous.apiKey : undefined);
  if (!apiKey) throw new StudioError('api_key_required', '请填写生图服务的密钥，或先在本机配置对应环境变量。');
  return { modelId: nextModel, baseUrl: nextBase, apiKey, localKey: nextKey ?? (sameOrigin ? previous.localKey : undefined), source: 'local' };
}
export function saveStudioImageSettings(dataRoot: string, input: unknown, env: Env = process.env): StudioImageSettings {
  const next = candidate(dataRoot, input, env), file = location(dataRoot, true), temporary = `${file}.${randomUUID()}.tmp`;
  const stored: StoredSettings = { version: 1, modelId: next.modelId, baseUrl: next.baseUrl, ...(next.localKey ? { apiKey: next.localKey } : {}) };
  try {
    if (existsSync(file)) { const stat = lstatSync(file); if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('unsafe settings file'); }
    writeFileSync(temporary, JSON.stringify(stored), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } catch {
    try { unlinkSync(temporary); } catch {}
    throw new StudioError('settings_storage', '无法保存生图模型设置；请检查本机目录权限。');
  }
  return view(next);
}

/** Catalog check where supported; BaiLian only gets a local configuration check.
 * Neither path generates an image or claims that generation has succeeded. */
export async function verifyStudioImageSettings(dataRoot: string, input: unknown, env: Env = process.env, fetcher: typeof fetch = fetch) {
  const next = candidate(dataRoot, input, env), signal = AbortSignal.timeout(15_000);
  // BaiLian does not expose GET /models; a 401/404 there is not evidence that
  // the saved key is invalid. Do not spend money to silently test generation.
  if (isQwenImageProtocol(next.baseUrl, next.modelId)) return {
    verified: false, modelAvailable: null,
    message: '百炼生图配置格式检查通过。百炼不提供模型目录查询，此处无法验证密钥、模型权限和余额；需实际生成图片验证。本次未发起模型请求，也未保存配置。',
  };
  try {
    const response = await fetcher(`${next.baseUrl}/models`, { headers: { Authorization: `Bearer ${next.apiKey}` }, redirect: 'error', signal });
    if (!response.ok) { await response.body?.cancel(); throw new StudioError('image_verification_failed', `模型服务连接验证失败（HTTP ${response.status}）。请检查 API 地址和密钥。`); }
    if (!response.body) throw new StudioError('image_verification_failed', '模型服务未返回模型目录，无法完成验证。');
    const reader = response.body.getReader(); let length = 0; const chunks: Uint8Array[] = [];
    try { while (true) { const { done, value } = await reader.read(); if (done) break; length += value.byteLength; if (length > 2_000_000) { await reader.cancel(); throw new StudioError('image_verification_failed', '模型目录响应过大，已停止验证。'); } chunks.push(value); } }
    finally { reader.releaseLock(); }
    let data: unknown; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new StudioError('image_verification_failed', '服务未返回有效的模型目录。'); }
    const models = data && typeof data === 'object' && !Array.isArray(data) ? (data as { data?: unknown }).data : undefined;
    if (!Array.isArray(models)) throw new StudioError('image_verification_failed', '服务未返回兼容的模型目录。');
    const modelAvailable = models.some(item => item && typeof item === 'object' && item.id === next.modelId);
    return { verified: true, modelAvailable, message: modelAvailable ? '连接和模型名称验证通过。尚未生成图片；三视图与生活照仍需分别验证生成及参考图接口。' : '连接验证通过，但模型目录中未找到所填名称。请核对模型名称；本次未生成图片。' };
  } catch (error) {
    if (error instanceof StudioError) throw error;
    throw new StudioError('image_verification_failed', signal.aborted ? '模型服务连接验证超时，请稍后重试。' : '无法连接模型服务，请检查 API 地址和本机网络。');
  }
}
