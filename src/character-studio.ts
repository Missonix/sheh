import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Persona } from './types.ts';
import { validatePersona } from './domain.ts';
import { COGNITION_SCOPES, type CognitionScope } from './cognition-types.ts';
import { StudioError, createStudioTextGenerator, createStudioImageGenerator, imageMime, studioModelStatus, studioImageTimeoutMs, studioTextTimeoutMs } from './character-studio-model.ts';
import type { StudioTextRequest, StudioImageRequest, StudioImageResult, StudioModelRouteResult } from './character-studio-model.ts';
import { validateStudioLifeProfile, normalizeGeneratedStudioLifeProfile, studioLifeProfileTopics, studioLifeScene } from './studio-life-profile.ts';
import type { StudioLifeProfile } from './studio-life-profile.ts';
import { studioImageArtDirection } from './studio-image-prompts.ts';
export { StudioError } from './character-studio-model.ts';

export interface StudioBundle {
  persona: Persona;
  coreSummary: string;
  cognition: { id: string; title: string; scope: CognitionScope; summary: string; body: string }[];
  appearance: { age: number; description: string };
  /** Concrete authored facts; old drafts remain readable without inventing them. */
  lifeProfile?: StudioLifeProfile;
  /** Preview output is administrator-only fiction, never a character memory. */
  previews: { scenario: string; reply: string; action: string }[];
}
export interface StudioModelAttempt extends Omit<StudioModelRouteResult, 'status'> {
  startedAt: number;
  finishedAt?: number;
  status: StudioModelRouteResult['status'] | 'running' | 'interrupted';
}
export interface StudioJob {
  id: string; draftId: string; draftRevision: number; kind: 'generate' | 'image'; imageStage?: 'turnaround' | 'lifestyle';
  canReplaceInitialBrief?: true;
  /** Saved replacement stages, not yet the draft's current image pair. */
  completedImageStages?: ('turnaround' | 'lifestyle')[];
  /** Routes actually dispatched, in order. Older jobs may have no route evidence. */
  attemptedModelRoutes?: string[]; modelRoute?: string;
  modelAttempts?: StudioModelAttempt[];
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'stale';
  createdAt: number; startedAt: number | null; finishedAt: number | null; instruction: string; errorCode?: string; error?: string;
}
export interface StudioSupplement {
  id: string; draftId: string; instruction: string; status: 'queued' | 'applying' | 'applied' | 'failed' | 'dismissed';
  baseRevision: number; createdAt: number; jobId: string | null; appliedAt: number | null; appliedRevision: number | null; errorCode?: string; error?: string;
}
export interface StudioConversationMessage {
  id: string; role: 'user' | 'assistant'; content: string; createdAt: number; jobId: string | null;
  status: 'pending' | 'applied' | 'failed' | 'dismissed';
  attemptedModelRoutes?: string[];
}
export interface StudioImage { assetId: string; mime: StudioImageResult['mime']; generatedAt: number; bundleRevision: number }
export interface StudioImages { turnaround: StudioImage | null; lifestyle: StudioImage | null }
export interface StudioPublication { reservationId: string; instanceId: string; draftRevision: number; status: 'prepared' | 'published'; createdAt: number; publishedAt: number | null }
export interface StudioDraft {
  id: string; revision: number; brief: string; bundle: StudioBundle | null; image: StudioImage | null; images: StudioImages;
  phase: 'character' | 'images'; confirmedRevision: number | null; conversation: StudioConversationMessage[];
  createdAt: number; updatedAt: number; jobs: StudioJob[]; supplements: StudioSupplement[]; publications: StudioPublication[];
}
export interface PreparedPublication {
  reservationId: string; draftId: string; draftRevision: number; instanceId: string;
  personaPath: string; cognitionFiles: { path: string; content: string }[];
  relationshipStart: { kind: 'none' | 'liking' | 'online_partner' }; createdAt: number; image: StudioImage | null; images: StudioImages;
}
export interface StudioOptions {
  env?: Record<string, string | undefined>; imageEnv?: () => Record<string, string | undefined>; now?: () => number;
  generateText?: (request: StudioTextRequest) => Promise<unknown>;
  generateImage?: (request: StudioImageRequest) => Promise<StudioImageResult>;
}
interface DraftRow { id: string; revision: number; brief: string; bundle: string | null; image: string | null; images: string | null; edit_epoch: number; phase: StudioDraft['phase']; confirmed_revision: number | null; created_at: number; updated_at: number; discarded_at:number|null }
interface JobRow { id: string; draft_id: string; draft_revision: number; kind: StudioJob['kind']; image_stage: StudioJob['imageStage'] | null; completed_image_stages: string | null; model_routes: string | null; model_attempts: string | null; edit_epoch: number; status: StudioJob['status']; created_at: number; started_at: number | null; finished_at: number | null; instruction: string; error_code: string | null; error: string | null; owner: string | null; lease_until: number | null }
interface ImageCandidateRow { kind: 'turnaround' | 'lifestyle'; mime: StudioImageResult['mime']; bytes: Uint8Array; bytes_hash: string; generated_at: number }
interface SupplementRow { id: string; draft_id: string; instruction: string; status: StudioSupplement['status']; base_revision: number; edit_epoch: number; created_at: number; job_id: string | null; applied_at: number | null; applied_revision: number | null; error_code: string | null; error: string | null }
interface PublicationRow { id: string; draft_id: string; draft_revision: number; instance_id: string; status: StudioPublication['status']; created_at: number; published_at: number | null }
interface JobInput { id: string; revision: number; editEpoch: number; brief: string; bundle: StudioBundle | null; images: StudioImages; confirmedRevision: number | null; history: { role: 'user' | 'assistant'; content: string }[] }
const ID = /^[a-z][a-z0-9_-]{0,47}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BUNDLE_BYTES = 100_000;
const TEXT_LEASE_GRACE_MS = 60_000;
const IMAGE_CANDIDATE_TTL = 7 * 24 * 60 * 60_000;
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const BUNDLE_FIELDS = ['persona', 'coreSummary', 'cognition', 'appearance', 'previews'];
const MODEL_PERSONA_FIELDS = ['id', 'version', 'name', 'identity', 'background', 'personality', 'communicationStyle', 'intimacyStyle', 'values', 'desires', 'timezone', 'sleep', 'initialGoals', 'initialEmotion'];
const INTIMACY_FIELDS = ['approach', 'expression', 'uncertainty', 'conflict', 'repair'];
const COGNITION_FIELDS = ['id', 'title', 'scope', 'summary', 'body'];

function object(value: unknown, allowed: string[], location = 'bundle'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new StudioError('invalid_input', `${location}：角色资料须为普通对象。`);
  const row = value as Record<string, unknown>;
  const unknown = Object.keys(row).filter(key => !allowed.includes(key));
  if (unknown.length) {
    // Field names are bounded structural diagnostics, never field values or raw
    // provider text. Arbitrary/oversize names are not safe to echo either.
    const names = unknown.slice(0, 5).map(key => /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(key) ? key : '<非标准字段名>');
    throw new StudioError('invalid_input', `${location}：角色资料包含未支持的字段（${names.join('、')}）。`);
  }
  return row;
}
function bundleSize(value: unknown): void {
  let encoded: string | undefined;
  try { encoded = JSON.stringify(value); } catch { throw new StudioError('invalid_input', 'bundle：角色资料须为可保存的 JSON。'); }
  if (Buffer.byteLength(encoded ?? '') > MAX_BUNDLE_BYTES) throw new StudioError('invalid_input', 'bundle：角色资料超过 100 KB。');
}

/** Normalize only generated JSON. Never merge unknown fields into character
 * prose, obey instructions contained in them, or fabricate missing content. */
export function validateGeneratedStudioBundle(value: unknown): StudioBundle {
  // Bound the original response, including fields that will be discarded.
  bundleSize(value);
  const pick = (value: unknown, fields: string[], location: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new StudioError('invalid_output', `${location}：模型须返回普通对象。`);
    const source = value as Record<string, unknown>;
    const missing = fields.filter(key => !Object.hasOwn(source, key) || source[key] === undefined);
    if (missing.length) throw new StudioError('invalid_output', `${location}：缺少必要字段（${missing.slice(0, 5).join('、')}）。`);
    return Object.fromEntries(fields.map(key => [key, source[key]]));
  };
  const row = pick(value, ['persona', 'coreSummary'], 'bundle');
  const bundle = value as Record<string, unknown>;
  const profile = Object.hasOwn(bundle, 'lifeProfile') ? bundle.lifeProfile : undefined;
  // Some completed model outputs put the entire trailing block one level too
  // deep. Only accept the unambiguous layout, then run all the normal checks.
  const trailing = ['cognition', 'appearance', 'previews'];
  const nested = profile && typeof profile === 'object' &&
    trailing.every(key => !Object.hasOwn(bundle, key) && Object.hasOwn(profile, key));
  Object.assign(row, pick(nested ? profile : bundle, trailing, 'bundle'));
  if (Object.hasOwn(bundle, 'lifeProfile')) row.lifeProfile = normalizeGeneratedStudioLifeProfile(profile);
  const persona = pick(row.persona, MODEL_PERSONA_FIELDS, 'bundle.persona');
  persona.intimacyStyle = pick(persona.intimacyStyle, INTIMACY_FIELDS, 'bundle.persona.intimacyStyle');
  persona.sleep = pick(persona.sleep, ['startHour', 'endHour'], 'bundle.persona.sleep');
  persona.initialEmotion = pick(persona.initialEmotion, ['valence', 'arousal', 'energy'], 'bundle.persona.initialEmotion');
  if (Array.isArray(persona.initialGoals)) persona.initialGoals = persona.initialGoals.map((goal, i) => pick(goal, ['id', 'title'], `bundle.persona.initialGoals[${i}]`));
  row.persona = persona;
  if (Array.isArray(row.cognition)) row.cognition = row.cognition.map((topic, i) => pick(topic, COGNITION_FIELDS, `bundle.cognition[${i}]`));
  row.appearance = pick(row.appearance, ['age', 'description'], 'bundle.appearance');
  if (Array.isArray(row.previews)) row.previews = row.previews.map((preview, i) => pick(preview, ['scenario', 'reply', 'action'], `bundle.previews[${i}]`));
  return validateStudioBundle(row);
}
function text(value: unknown, max: number, label: string, empty = false): string {
  if (typeof value !== 'string' || !empty && !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new StudioError('invalid_input', `${label}须为${empty ? '不超过' : '非空且不超过'} ${max} 字的文字。`);
  return value.trim();
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new StudioError('invalid_id', '草稿或任务编号无效。');
  return value;
}
function revision(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new StudioError('invalid_revision', '草稿版本无效。');
  return Number(value);
}

export function validateStudioBundle(value: unknown): StudioBundle {
  bundleSize(value);
  const row = object(value, [...BUNDLE_FIELDS, 'lifeProfile']);
  // Keep the administrator's update API strict, with actionable structural
  // errors rather than echoing a provider's content or invalid scalar values.
  const person = object(row.persona, [...MODEL_PERSONA_FIELDS, 'cognitiveProfile'], 'bundle.persona');
  object(person.sleep, ['startHour', 'endHour'], 'bundle.persona.sleep');
  object(person.initialEmotion, ['valence', 'arousal', 'energy'], 'bundle.persona.initialEmotion');
  if (person.intimacyStyle !== undefined) object(person.intimacyStyle, INTIMACY_FIELDS, 'bundle.persona.intimacyStyle');
  if (person.cognitiveProfile !== undefined) object(person.cognitiveProfile, ['attentionTokens', 'memoryRetention', 'deliberation'], 'bundle.persona.cognitiveProfile');
  if (Array.isArray(person.initialGoals)) person.initialGoals.forEach((goal, i) => {
    const item = object(goal, ['id', 'title', 'completionEvidence'], `bundle.persona.initialGoals[${i}]`);
    if (item.completionEvidence !== undefined) object(item.completionEvidence, ['tool', 'path'], `bundle.persona.initialGoals[${i}].completionEvidence`);
  });
  let persona: Persona;
  try { persona = validatePersona(person); } catch { throw new StudioError('invalid_output', 'bundle.persona：人物基本资料未通过校验，请检查字段类型、作息、目标和表达方式。'); }
  if (!ID.test(persona.id) || !persona.personality.length || !persona.values.length || !persona.desires.length || !persona.initialGoals.length || !persona.intimacyStyle) throw new StudioError('invalid_output', '角色须包含有效标识、性格、价值、愿望、目标及完整的亲密表达方式。');
  const summary = text(row.coreSummary, 300, '核心摘要');
  if (/\r|\n/.test(summary)) throw new StudioError('invalid_output', '核心摘要须为一段话。');
  if (!Array.isArray(row.cognition) || row.cognition.length < 3 || row.cognition.length > 10) throw new StudioError('invalid_output', '核心认知须包含 3–10 个主题。');
  const seen = new Set<string>();
  const cognition = row.cognition.map((value, i) => {
    const item = object(value, COGNITION_FIELDS, `bundle.cognition[${i}]`);
    if (typeof item.id !== 'string' || !ID.test(item.id) || seen.has(item.id)) throw new StudioError('invalid_output', '认知主题标识须独立且有效。');
    seen.add(item.id);
    if (!COGNITION_SCOPES.includes(item.scope as CognitionScope)) throw new StudioError('invalid_output', '认知主题类型无效。');
    return { id: item.id, title: text(item.title, 80, '认知标题'), scope: item.scope as CognitionScope, summary: text(item.summary, 300, '认知摘要'), body: text(item.body, 6000, '认知正文') };
  });
  const appearance = object(row.appearance, ['age', 'description'], 'bundle.appearance');
  if (!Number.isSafeInteger(appearance.age) || Number(appearance.age) < 18 || Number(appearance.age) > 100) throw new StudioError('invalid_output', '此版本支持创建 18–100 岁的成年角色。');
  if (!Array.isArray(row.previews) || row.previews.length < 3 || row.previews.length > 6) throw new StudioError('invalid_output', '须提供 3–6 个管理员行为预演。');
  const previews = row.previews.map((value, i) => { const p = object(value, ['scenario', 'reply', 'action'], `bundle.previews[${i}]`); return { scenario: text(p.scenario, 500, '预演情境'), reply: text(p.reply, 1200, '预演话语', true), action: text(p.action, 1200, '预演行为') }; });
  const lifeProfile = Object.hasOwn(row, 'lifeProfile') ? validateStudioLifeProfile(row.lifeProfile) : undefined;
  return { persona, coreSummary: summary, cognition, appearance: { age: Number(appearance.age), description: text(appearance.description, 2500, '外貌描述') }, ...(lifeProfile ? { lifeProfile } : {}), previews };
}

/** The only data crossing into a role's files; excludes briefs, jobs and previews. */
export function studioCognitionFiles(bundle: StudioBundle): { path: string; content: string }[] {
  const encode = (meta: Record<string, unknown>, body: string) => `---\n${JSON.stringify({ schemaVersion: 1, origin: 'authored', recallCues: [], ...meta }, null, 2)}\n---\n\n${body}\n`;
  // Appearance and image generation share one source. The full description is
  // recalled on demand; only its topic cue accompanies the package summary.
  const lifeTopics = bundle.lifeProfile ? studioLifeProfileTopics(bundle.lifeProfile) : [];
  const replaced = new Set(['appearance', ...lifeTopics.map(topic => topic.id)]);
  const topics = [...bundle.cognition.filter(t => !replaced.has(t.id)), ...lifeTopics, { id: 'appearance', title: '我的外貌', scope: 'identity', summary: '我的外貌、体态与日常衣着。', body: bundle.appearance.description }];
  const files = [{ path: 'CORE.md', content: encode({ id: 'self.core', title: `${bundle.persona.name} · 自我认识`, summary: bundle.coreSummary, scope: 'identity', resident: true, kind: 'package' }, `${bundle.coreSummary}\n\n${topics.map(t => `- [${t.title}](${t.id}/INDEX.md)：${t.summary}`).join('\n')}`) }];
  for (const topic of topics) {
    files.push({ path: `${topic.id}/INDEX.md`, content: encode({ id: `self.${topic.id}`, title: topic.title, summary: topic.summary, scope: topic.scope, resident: false, kind: 'topic', parentId: 'self.core' }, `${topic.summary}\n\n[更具体的认识](references/detail.md)`) });
    files.push({ path: `${topic.id}/references/detail.md`, content: encode({ id: `self.${topic.id}.detail`, title: `${topic.title} · 具体认识`, summary: topic.summary, scope: topic.scope, resident: false, kind: 'detail', parentId: `self.${topic.id}` }, topic.body) });
  }
  return files;
}

function safeDirectory(path: string): string {
  const target = resolve(path); let current = target.startsWith(sep) ? sep : '';
  for (const part of target.split(sep).filter(Boolean)) {
    current = join(current, part);
    try { const stat = lstatSync(current); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new StudioError('unsafe_path', '创作数据目录不能是符号链接或普通文件。'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; mkdirSync(current, { mode: 0o700 }); }
  }
  return target;
}
function safeFile(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { const st = lstatSync(path); if (!st.isFile() || st.size > maxBytes) throw new StudioError('unsafe_path', '创作资料文件无效或过大。'); return readFileSync(fd); } finally { closeSync(fd); }
}
function atomicFile(path: string, bytes: string | Uint8Array, exclusive = false): void {
  safeDirectory(dirname(path));
  if (existsSync(path)) { const st = lstatSync(path); if (!st.isFile() || st.isSymbolicLink() || exclusive) throw new StudioError('file_conflict', '创作资料已经存在，未覆盖原文件。'); }
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 }); renameSync(temp, path); } finally { try { unlinkSync(temp); } catch {} }
}
function rootDirectory(dataRoot: string): string {
  // The administrator's data root is trusted configuration. Canonicalize it so
  // standard macOS /var -> /private/var aliases work, then reject links below it.
  mkdirSync(resolve(dataRoot), { recursive: true, mode: 0o700 });
  return safeDirectory(join(realpathSync(resolve(dataRoot)), 'studio'));
}
function normalizeImage(value: unknown): StudioImage | null {
  if (value === null || value === undefined) return null;
  const image = object(value, ['assetId', 'mime', 'generatedAt', 'bundleRevision'], 'image');
  uuid(image.assetId); revision(image.bundleRevision);
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(String(image.mime)) || !Number.isSafeInteger(image.generatedAt) || Number(image.generatedAt) < 0) throw new StudioError('invalid_image', '人物图片元数据无效。');
  return image as unknown as StudioImage;
}
function normalizeImages(value: unknown, legacy: unknown): StudioImages {
  if (value === null || value === undefined) return { turnaround: normalizeImage(legacy), lifestyle: null };
  const images = object(value, ['turnaround', 'lifestyle'], 'images');
  return { turnaround: normalizeImage(images.turnaround), lifestyle: normalizeImage(images.lifestyle) };
}
function retainedImages(previous: StudioBundle | null, next: StudioBundle, images: StudioImages): StudioImages {
  const sameAppearance = previous?.appearance.age === next.appearance.age && previous.appearance.description === next.appearance.description;
  if (!sameAppearance) return { turnaround: null, lifestyle: null };
  const sameScene = previous!.persona.identity === next.persona.identity && previous!.persona.background === next.persona.background && studioLifeScene(previous!.lifeProfile) === studioLifeScene(next.lifeProfile);
  return { turnaround: images.turnaround, lifestyle: sameScene ? images.lifestyle : null };
}
function rowImages(row: Pick<DraftRow, 'image' | 'images'>): StudioImages {
  return normalizeImages(row.images ? JSON.parse(row.images) : null, row.image ? JSON.parse(row.image) : null);
}

function job(row: JobRow): StudioJob {
  const routes: string[] = row.model_routes ? JSON.parse(row.model_routes) : [];
  return { id: row.id, draftId: row.draft_id, draftRevision: row.draft_revision, kind: row.kind, status: row.status, createdAt: row.created_at, startedAt: row.started_at, finishedAt: row.finished_at, instruction: row.instruction,
    ...(routes.length ? {attemptedModelRoutes: routes, modelRoute: routes.at(-1)} : {}),
    ...(row.model_attempts ? {modelAttempts: JSON.parse(row.model_attempts)} : {}),
    ...(row.completed_image_stages ? { completedImageStages: JSON.parse(row.completed_image_stages) } : {}),
    ...(row.image_stage ? { imageStage: row.image_stage } : {}), ...(row.error_code ? { errorCode: row.error_code } : {}), ...(row.error ? { error: row.error } : {}) };
}
function supplement(row: SupplementRow): StudioSupplement {
  return { id: row.id, draftId: row.draft_id, instruction: row.instruction, status: row.status, baseRevision: row.base_revision, createdAt: row.created_at, jobId: row.job_id, appliedAt: row.applied_at, appliedRevision: row.applied_revision,
    ...(row.error_code ? { errorCode: row.error_code } : {}), ...(row.error ? { error: row.error } : {}) };
}
function publication(row: PublicationRow): StudioPublication { return { reservationId: row.id, instanceId: row.instance_id, draftRevision: row.draft_revision, status: row.status, createdAt: row.created_at, publishedAt: row.published_at }; }

export class CharacterStudio {
  readonly root: string;
  private db: DatabaseSync;
  private options: StudioOptions;
  private owner = randomUUID();
  private active = new Map<string, AbortController>();
  private pending = new Set<Promise<void>>();
  private closed = false;
  private pumping = false;
  private timer: ReturnType<typeof setInterval>;
  constructor(dataRoot: string, options: StudioOptions = {}) {
    this.root = rootDirectory(dataRoot); this.options = options;
    const database = join(this.root, 'studio.sqlite');
    if (existsSync(database) && (lstatSync(database).isSymbolicLink() || !lstatSync(database).isFile())) throw new StudioError('unsafe_path', '创作数据库路径不安全。');
    this.db = new DatabaseSync(database); this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,brief TEXT NOT NULL,bundle TEXT,image TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY,draft_id TEXT NOT NULL,draft_revision INTEGER NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,started_at INTEGER,finished_at INTEGER,instruction TEXT NOT NULL DEFAULT '',error_code TEXT,error TEXT,owner TEXT,lease_until INTEGER);
      CREATE INDEX IF NOT EXISTS studio_jobs_draft ON jobs(draft_id,created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS studio_one_active_job ON jobs(draft_id) WHERE status IN ('queued','running');
      CREATE TABLE IF NOT EXISTS publications (id TEXT PRIMARY KEY,draft_id TEXT NOT NULL,draft_revision INTEGER NOT NULL,instance_id TEXT UNIQUE NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,published_at INTEGER);`);
    if (!(this.db.prepare('PRAGMA table_info(publications)').all() as { name: string }[]).some(column => column.name === 'automatic')) this.db.exec('ALTER TABLE publications ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS studio_automatic_publication ON publications(draft_id,draft_revision) WHERE automatic=1');
    if (!(this.db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some(column => column.name === 'instruction')) this.db.exec("ALTER TABLE jobs ADD COLUMN instruction TEXT NOT NULL DEFAULT ''");
    if (!(this.db.prepare('PRAGMA table_info(drafts)').all() as { name: string }[]).some(column => column.name === 'images')) this.db.exec('ALTER TABLE drafts ADD COLUMN images TEXT');
    if (!(this.db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some(column => column.name === 'image_stage')) this.db.exec('ALTER TABLE jobs ADD COLUMN image_stage TEXT');
    if (!(this.db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some(column => column.name === 'completed_image_stages')) this.db.exec('ALTER TABLE jobs ADD COLUMN completed_image_stages TEXT');
    if (!(this.db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some(column => column.name === 'model_routes')) this.db.exec('ALTER TABLE jobs ADD COLUMN model_routes TEXT');
    if (!(this.db.prepare('PRAGMA table_info(drafts)').all() as { name: string }[]).some(column => column.name === 'edit_epoch')) this.db.exec('ALTER TABLE drafts ADD COLUMN edit_epoch INTEGER NOT NULL DEFAULT 0');
    this.transaction(() => {
      if (!this.db.prepare('PRAGMA table_info(drafts)').all().some(column => column.name === 'discarded_at')) this.db.exec('ALTER TABLE drafts ADD COLUMN discarded_at INTEGER');
      if (!this.db.prepare('PRAGMA table_info(jobs)').all().some(column => column.name === 'model_attempts')) this.db.exec('ALTER TABLE jobs ADD COLUMN model_attempts TEXT');
    });
    // Discard, shutdown and lease recovery can come from another worker. Close
    // an outstanding dispatch in the same transaction as the terminal job.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS studio_finish_active_attempt AFTER UPDATE OF status ON jobs
      WHEN NEW.status IN ('succeeded','failed','stale') AND json_extract(NEW.model_attempts,'$[#-1].status')='running'
      BEGIN
        UPDATE jobs SET model_attempts=json_set(NEW.model_attempts,
          '$[#-1].status',CASE WHEN NEW.error_code='draft_discarded' THEN 'cancelled'
            WHEN NEW.status='stale' OR NEW.error_code='interrupted' THEN 'interrupted' ELSE NEW.status END,
          '$[#-1].finishedAt',NEW.finished_at)
        WHERE id=NEW.id;
      END`);
    if (!(this.db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some(column => column.name === 'edit_epoch')) this.db.exec('ALTER TABLE jobs ADD COLUMN edit_epoch INTEGER NOT NULL DEFAULT 0');
    this.db.exec(`CREATE TABLE IF NOT EXISTS supplements (id TEXT PRIMARY KEY,draft_id TEXT NOT NULL,instruction TEXT NOT NULL,status TEXT NOT NULL,base_revision INTEGER NOT NULL,edit_epoch INTEGER NOT NULL,created_at INTEGER NOT NULL,job_id TEXT,applied_at INTEGER,applied_revision INTEGER,error_code TEXT,error TEXT);
      CREATE INDEX IF NOT EXISTS studio_supplements_draft ON supplements(draft_id,status,created_at);`);
    if (!(this.db.prepare('PRAGMA table_info(drafts)').all() as { name: string }[]).some(column => column.name === 'phase')) {
      this.transaction(() => {
        this.db.exec("ALTER TABLE drafts ADD COLUMN phase TEXT NOT NULL DEFAULT 'character'; ALTER TABLE drafts ADD COLUMN confirmed_revision INTEGER;");
        this.db.exec("UPDATE drafts SET phase='images',confirmed_revision=revision WHERE bundle IS NOT NULL AND (image IS NOT NULL OR json_extract(images,'$.turnaround') IS NOT NULL OR json_extract(images,'$.lifestyle') IS NOT NULL);");
        this.db.exec("UPDATE jobs SET status='stale',error_code=NULL,error=NULL,owner=NULL,lease_until=NULL WHERE kind='image' AND draft_id IN (SELECT id FROM drafts WHERE phase='character') AND (status IN ('queued','running') OR error_code='not_configured');");
      });
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS studio_conversation (id TEXT PRIMARY KEY,draft_id TEXT NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL,created_at INTEGER NOT NULL,job_id TEXT,status TEXT NOT NULL,turn_order INTEGER);
      CREATE INDEX IF NOT EXISTS studio_conversation_draft ON studio_conversation(draft_id,created_at);`);
    // At most two temporary candidates per draft. Keeping bytes and metadata in
    // the same transaction avoids crash-orphaned files and partially saved stages.
    this.db.exec(`CREATE TABLE IF NOT EXISTS studio_image_candidates (
      draft_id TEXT NOT NULL,kind TEXT NOT NULL,fingerprint TEXT NOT NULL,draft_revision INTEGER NOT NULL,edit_epoch INTEGER NOT NULL,
      generated_at INTEGER NOT NULL,mime TEXT NOT NULL,bytes BLOB NOT NULL,bytes_hash TEXT NOT NULL,PRIMARY KEY(draft_id,kind));`);
    this.archiveMatchingProfiles();
    this.recover();
    queueMicrotask(() => { if (!this.closed) this.pumpSupplements(); });
    // Expiring ownership prevents a killed administrator process leaving a job
    // permanently running. Another reader never interrupts a live owner's lease.
    this.timer = setInterval(() => { if (!this.closed) { this.recover(); this.pumpSupplements(); } }, 15_000); this.timer.unref();
  }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private recover(): void {
    this.abortDiscardedJobs();
    this.db.prepare("UPDATE jobs SET status='failed',finished_at=?,error_code='interrupted',error='创作任务中断，原草稿已保留，可重试。',owner=NULL,lease_until=NULL WHERE status IN ('queued','running') AND lease_until<=?").run(this.now(), this.now());
    this.db.prepare(`DELETE FROM studio_image_candidates WHERE
      NOT EXISTS (SELECT 1 FROM drafts d WHERE d.id=draft_id AND d.revision=draft_revision AND d.edit_epoch=studio_image_candidates.edit_epoch AND d.phase='images' AND d.confirmed_revision IS NOT NULL)
      OR (generated_at<? AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.draft_id=studio_image_candidates.draft_id AND j.status IN ('queued','running')))`)
      .run(this.now() - IMAGE_CANDIDATE_TTL);
    this.recoverSupplements();
  }
  private abortDiscardedJobs(): void {
    for (const [id, controller] of this.active) {
      if (!controller.signal.aborted && this.db.prepare("SELECT 1 FROM jobs WHERE id=? AND status='stale' AND error_code='draft_discarded'").get(id)) controller.abort();
    }
  }
  private row(id: string, includeDiscarded=false): DraftRow {
    uuid(id); const result=this.db.prepare('SELECT * FROM drafts WHERE id=?').get(id) as DraftRow|undefined;
    if(!result||(!includeDiscarded&&result.discarded_at!==null))throw new StudioError('not_found','角色草稿不存在。');
    return result;
  }
  private jobInput(row: DraftRow, kind: StudioJob['kind']): JobInput {
    const history = kind === 'generate' ? (this.db.prepare("SELECT role,content FROM studio_conversation WHERE draft_id=? AND status='applied' ORDER BY turn_order,rowid")
      .all(row.id) as JobInput['history']).map(({role,content}) => ({role,content})) : [];
    return {id: row.id, revision: row.revision, editEpoch: row.edit_epoch, brief: row.brief, bundle: row.bundle ? JSON.parse(row.bundle) : null,
      images: rowImages(row), confirmedRevision: row.confirmed_revision, history};
  }
  private replaceableInitialBriefJobId(row: DraftRow): string | undefined {
    if (row.bundle || row.phase !== 'character') return;
    const latest = this.db.prepare(`SELECT id,kind,status,error_code,draft_revision FROM jobs
      WHERE draft_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(row.id);
    if (!latest || latest.kind !== 'generate' || latest.status !== 'failed' || latest.error_code !== 'content_filtered' || latest.draft_revision !== row.revision) return;
    if (this.db.prepare("SELECT 1 FROM studio_conversation WHERE draft_id=? AND status='applied' LIMIT 1").get(row.id)) return;
    if (this.db.prepare("SELECT 1 FROM supplements WHERE draft_id=? AND (job_id=? OR (edit_epoch=? AND status IN ('queued','applying','failed'))) LIMIT 1").get(row.id, latest.id, row.edit_epoch)) return;
    return String(latest.id);
  }
  private checked(id: string, expectedRevision: number): DraftRow { const row = this.row(id); if (row.revision !== revision(expectedRevision)) throw new StudioError('revision_conflict', '草稿已有更新，请刷新后重试。'); return row; }
  private transaction<T>(fn: () => T): T { this.db.exec('BEGIN IMMEDIATE'); try { const value = fn(); this.db.exec('COMMIT'); return value; } catch (error) { this.db.exec('ROLLBACK'); throw error; } }
  status() {
    const status = studioModelStatus(this.options.env);
    status.image = studioModelStatus(this.options.imageEnv?.() ?? this.options.env).image;
    return { ...status, text: this.options.generateText ? { configured: true, modelId: status.text.modelId } : status.text, image: this.options.generateImage ? { configured: true, modelId: status.image.modelId } : status.image };
  }
  create(brief: string): StudioDraft {
    brief = text(brief, 8000, '人物创作要求'); const id = randomUUID(), at = this.now();
    this.db.prepare('INSERT INTO drafts(id,revision,brief,created_at,updated_at) VALUES (?,1,?,?,?)').run(id, brief, at, at);
    return this.get(id);
  }
  discard(id: string, expectedRevision: number): {id:string;revision:number;discardedAt:number} {
    if(this.closed)throw new StudioError('closed','角色创作服务已关闭。');
    revision(expectedRevision);
    const receipt=this.transaction(()=>{
      const row=this.row(id,true);
      if(row.discarded_at!==null&&row.revision===expectedRevision+1)return {id,revision:row.revision,discardedAt:row.discarded_at};
      if(row.discarded_at!==null||row.revision!==expectedRevision)throw new StudioError('revision_conflict','草稿已有更新，请刷新后重试。');
      if(this.db.prepare('SELECT 1 FROM publications WHERE draft_id=? LIMIT 1').get(id))throw new StudioError('publication_conflict','这份草稿已进入角色创建流程，不能放弃。');
      const at=this.now();
      this.db.prepare('UPDATE drafts SET discarded_at=?,updated_at=?,edit_epoch=edit_epoch+1,revision=revision+1 WHERE id=?').run(at,at,id);
      this.db.prepare("UPDATE jobs SET status='stale',finished_at=?,error_code='draft_discarded',error='草稿已放弃。',owner=NULL,lease_until=NULL WHERE draft_id=? AND status IN ('queued','running')").run(at,id);
      this.db.prepare("UPDATE supplements SET status='dismissed',error_code=NULL,error=NULL WHERE draft_id=? AND status IN ('queued','applying','failed')").run(id);
      this.db.prepare("UPDATE studio_conversation SET status='dismissed' WHERE draft_id=? AND status='pending'").run(id);
      this.db.prepare('DELETE FROM studio_image_candidates WHERE draft_id=?').run(id);
      return {id,revision:row.revision+1,discardedAt:at};
    });
    this.abortDiscardedJobs();
    return receipt;
  }
  list(): (Pick<StudioDraft, 'id' | 'revision' | 'brief' | 'createdAt' | 'updatedAt' | 'image' | 'images' | 'phase' | 'confirmedRevision'> & { name: string | null; activeJob: StudioJob | null; pendingSupplementCount: number; failedSupplementCount: number })[] {
    this.recover();
    return (this.db.prepare('SELECT id,revision,brief,created_at,updated_at,image,images,edit_epoch,phase,confirmed_revision,json_extract(bundle,\'$.persona.name\') AS name FROM drafts WHERE discarded_at IS NULL ORDER BY updated_at DESC,id LIMIT 200').all() as unknown as (DraftRow & { name: string | null })[]).map(row => {
      const active = this.db.prepare("SELECT * FROM jobs WHERE draft_id=? AND status IN ('queued','running') LIMIT 1").get(row.id) as JobRow | undefined;
      const counts = this.db.prepare("SELECT COALESCE(SUM(status IN ('queued','applying')),0) AS pending,COALESCE(SUM(status='failed'),0) AS failed FROM supplements WHERE draft_id=? AND edit_epoch=?").get(row.id, row.edit_epoch) as { pending: number; failed: number };
      return { id: row.id, revision: row.revision, brief: row.brief, createdAt: row.created_at, updatedAt: row.updated_at, image: rowImages(row).turnaround, images: rowImages(row), phase: row.phase, confirmedRevision: row.confirmed_revision, name: row.name, activeJob: active ? job(active) : null, pendingSupplementCount: Number(counts.pending), failedSupplementCount: Number(counts.failed) };
    });
  }
  get(id: string): StudioDraft {
    this.recover(); const row = this.row(id);
    const replaceable = this.replaceableInitialBriefJobId(row);
    return { id: row.id, revision: row.revision, brief: row.brief, bundle: row.bundle ? JSON.parse(row.bundle) : null, image: rowImages(row).turnaround, images: rowImages(row), phase: row.phase, confirmedRevision: row.confirmed_revision, createdAt: row.created_at, updatedAt: row.updated_at,
      conversation: (this.db.prepare(`SELECT m.id,m.role,m.content,m.created_at AS createdAt,m.job_id AS jobId,m.status,j.model_routes AS routes
        FROM (SELECT rowid,* FROM studio_conversation WHERE draft_id=? ORDER BY created_at DESC,rowid DESC LIMIT 200) m
        LEFT JOIN jobs j ON j.id=m.job_id ORDER BY m.created_at,m.rowid`).all(id) as unknown as (StudioConversationMessage & {routes: string | null})[])
        .map(({routes,...message}) => routes ? {...message,attemptedModelRoutes:JSON.parse(routes)} : message),
      jobs: (this.db.prepare('SELECT * FROM jobs WHERE draft_id=? ORDER BY created_at DESC,rowid DESC LIMIT 30').all(id) as unknown as JobRow[])
        .map(record => record.id === replaceable ? {...job(record), canReplaceInitialBrief:true} : job(record)),
      supplements: (this.db.prepare("SELECT * FROM supplements WHERE draft_id=? ORDER BY CASE WHEN status IN ('queued','applying','failed') AND edit_epoch=(SELECT edit_epoch FROM drafts WHERE id=supplements.draft_id) THEN 0 ELSE 1 END,created_at DESC,rowid DESC LIMIT 200").all(id) as unknown as SupplementRow[]).map(supplement),
      publications: (this.db.prepare('SELECT * FROM publications WHERE draft_id=? ORDER BY created_at DESC').all(id) as unknown as PublicationRow[]).map(publication) };
  }
  update(id: string, expectedRevision: number, patch: { brief?: string; bundle?: StudioBundle }): StudioDraft {
    object(patch, ['brief', 'bundle']);
    if (!Object.keys(patch).length) throw new StudioError('invalid_input', '没有可保存的修改。');
    const brief = patch.brief === undefined ? undefined : text(patch.brief, 8000, '人物创作要求');
    const bundle = patch.bundle === undefined ? undefined : validateStudioBundle(patch.bundle);
    this.transaction(() => {
      const row = this.checked(id, expectedRevision);
      const previous = row.bundle ? JSON.parse(row.bundle) as StudioBundle : null;
      // A full-bundle edit from an older client does not intentionally remove a
      // field that client cannot represent. Revalidate the merged byte budget.
      const nextBundle = bundle && !bundle.lifeProfile && previous?.lifeProfile ? validateStudioBundle({ ...bundle, lifeProfile: previous.lifeProfile }) : bundle;
      const changedBrief = brief !== undefined && brief !== row.brief;
      const images = nextBundle ? retainedImages(previous, nextBundle, rowImages(row)) : changedBrief ? { turnaround: null, lifestyle: null } : rowImages(row);
      this.db.prepare("UPDATE drafts SET revision=revision+1,edit_epoch=edit_epoch+1,phase='character',confirmed_revision=NULL,brief=?,bundle=?,image=?,images=?,updated_at=? WHERE id=?").run(brief ?? row.brief, nextBundle ? JSON.stringify(nextBundle) : changedBrief ? null : row.bundle, images.turnaround ? JSON.stringify(images.turnaround) : null, JSON.stringify(images), this.now(), id);
      this.invalidateImageJobs(id);
      this.db.prepare("UPDATE supplements SET status='failed',error_code='revision_conflict',error='草稿已被直接修改，请核对新资料后重试这条补充。' WHERE draft_id=? AND status IN ('queued','applying')").run(id);
    });
    return this.get(id);
  }
  private invalidateImageJobs(id: string): void {
    const owned = this.db.prepare("SELECT id FROM jobs WHERE draft_id=? AND kind='image' AND owner=? AND status IN ('queued','running')").all(id, this.owner) as { id: string }[];
    this.db.prepare("UPDATE jobs SET status='stale',finished_at=?,error_code='character_changed',error='已返回人物调整，原图像任务不再继续。',owner=NULL,lease_until=NULL WHERE draft_id=? AND kind='image' AND status IN ('queued','running')").run(this.now(), id);
    // Cancellation is best effort, not a promise about upstream billing. Defer
    // it until the surrounding synchronous transaction has committed: a rolled
    // back edit must not abort a still-valid image request.
    if (owned.length) queueMicrotask(() => {
      if (this.closed) return;
      for (const task of owned) {
        if (this.db.prepare("SELECT id FROM jobs WHERE id=? AND status='stale' AND error_code='character_changed'").get(task.id)) this.active.get(task.id)?.abort();
      }
    });
  }
  private returnToCharacter(row: DraftRow): DraftRow {
    if (row.phase === 'images' || row.confirmed_revision !== null) {
      this.db.prepare("UPDATE drafts SET phase='character',confirmed_revision=NULL,edit_epoch=edit_epoch+1,updated_at=? WHERE id=?").run(this.now(), row.id);
      this.invalidateImageJobs(row.id);
    }
    return this.row(row.id);
  }
  editCharacter(id: string, expectedRevision: number): StudioDraft {
    if (this.closed) throw new StudioError('closed', '角色创作服务已关闭。');
    this.transaction(() => {
      const row = this.checked(id, expectedRevision);
      if (row.phase === 'character') return;
      this.returnToCharacter(row);
      this.db.prepare('UPDATE drafts SET revision=revision+1 WHERE id=?').run(id);
    });
    return this.get(id);
  }
  confirmCharacter(id: string, expectedRevision: number): StudioDraft {
    if (this.closed) throw new StudioError('closed', '角色创作服务已关闭。');
    this.recover(); let next: { id: string; input: JobInput } | null = null;
    this.transaction(() => {
      const row = this.row(id); revision(expectedRevision);
      if (row.phase === 'images' && row.confirmed_revision !== null && (row.revision === expectedRevision || row.confirmed_revision === expectedRevision)) return;
      this.checked(id, expectedRevision);
      if (!row.bundle) throw new StudioError('missing_character', '请先通过对话完善人物资料，再确认进入图像阶段。');
      this.checkPublicationWork(row);
      this.db.prepare("UPDATE drafts SET phase='images',confirmed_revision=COALESCE(confirmed_revision,revision),updated_at=? WHERE id=?").run(this.now(), id);
      const images = rowImages(row);
      if ((!images.turnaround || !images.lifestyle) && this.status().image.configured) {
        if (Number((this.db.prepare("SELECT count(*) AS n FROM jobs WHERE status IN ('queued','running')").get() as { n: number }).n) >= 3) throw new StudioError('busy', '已有三项创作任务运行，请稍后再确认进入图像阶段。');
        const jobId = this.insertJob(id, row.revision, 'image', '', images.turnaround ? 'lifestyle' : 'turnaround');
        next = { id: jobId, input: this.jobInput(this.row(id), 'image') };
      }
    });
    if (next) { const task = next as { id: string; input: JobInput }; this.launch(task.id, task.input, 'image', ''); }
    return this.get(id);
  }
  /** A supplement is accepted durably, not injected into an in-flight model request. */
  supplement(id: string, expectedRevision: number, instruction: string, requestId: string, anchorJobId?: string): StudioSupplement {
    if (this.closed) throw new StudioError('closed', '角色创作服务已关闭。');
    uuid(id); uuid(requestId); revision(expectedRevision); instruction = text(instruction, 4000, '补充要求');
    if (anchorJobId !== undefined) uuid(anchorJobId);
    this.recover();
    this.transaction(() => {
      let draft = this.row(id);
      const previous = this.db.prepare('SELECT * FROM supplements WHERE id=?').get(requestId) as SupplementRow | undefined;
      if (previous) {
        if (previous.draft_id !== id || previous.instruction !== instruction) throw new StudioError('idempotency_conflict', '这条补充请求的编号已用于不同内容。');
        return;
      }
      if (draft.revision !== expectedRevision) {
        const anchor = anchorJobId ? this.db.prepare('SELECT * FROM jobs WHERE id=? AND draft_id=?').get(anchorJobId, id) as JobRow | undefined : undefined;
        if (!anchor || anchor.edit_epoch !== draft.edit_epoch || expectedRevision < anchor.draft_revision || expectedRevision > draft.revision) throw new StudioError('revision_conflict', '人物资料已被修改，请核对后重新提交补充。');
      }
      if (Number((this.db.prepare("SELECT count(*) AS n FROM supplements WHERE draft_id=? AND edit_epoch=? AND status IN ('queued','applying','failed')").get(id, draft.edit_epoch) as { n: number }).n) >= 100) throw new StudioError('queue_full', '待处理的补充要求较多，请先应用、重试或忽略已有内容。');
      draft = this.returnToCharacter(draft);
      this.db.prepare("INSERT INTO supplements(id,draft_id,instruction,status,base_revision,edit_epoch,created_at) VALUES (?,?,?,'queued',?,?,?)").run(requestId, id, instruction, expectedRevision, draft.edit_epoch, this.now());
      this.db.prepare("INSERT INTO studio_conversation(id,draft_id,role,content,created_at,status) VALUES (?,?,'user',?,?,'pending')").run(requestId, id, instruction, this.now());
    });
    this.pumpSupplements();
    return supplement(this.db.prepare('SELECT * FROM supplements WHERE id=?').get(requestId) as unknown as SupplementRow);
  }
  retrySupplement(id: string, supplementId: string, expectedRevision: number): StudioSupplement {
    if (this.closed) throw new StudioError('closed', '角色创作服务已关闭。');
    uuid(id); uuid(supplementId); revision(expectedRevision); this.recover();
    this.transaction(() => {
      this.row(id);
      const entry = this.db.prepare('SELECT * FROM supplements WHERE id=? AND draft_id=?').get(supplementId, id) as SupplementRow | undefined;
      if (!entry) throw new StudioError('not_found', '这条补充要求不存在。');
      if (entry.status !== 'failed') return;
      let draft = this.checked(id, expectedRevision);
      if (entry.edit_epoch !== draft.edit_epoch && Number((this.db.prepare("SELECT count(*) AS n FROM supplements WHERE draft_id=? AND edit_epoch=? AND status IN ('queued','applying','failed')").get(id, draft.edit_epoch) as { n: number }).n) >= 100) throw new StudioError('queue_full', '请先处理已有补充要求。');
      draft = this.returnToCharacter(draft);
      this.db.prepare("UPDATE supplements SET status='queued',base_revision=?,edit_epoch=?,job_id=NULL,applied_at=NULL,applied_revision=NULL,error_code=NULL,error=NULL WHERE id=?").run(expectedRevision, draft.edit_epoch, supplementId);
      this.db.prepare("UPDATE studio_conversation SET status='pending',job_id=NULL,turn_order=NULL WHERE id=?").run(supplementId);
    });
    this.pumpSupplements();
    return supplement(this.db.prepare('SELECT * FROM supplements WHERE id=?').get(supplementId) as unknown as SupplementRow);
  }
  dismissSupplement(id: string, supplementId: string, expectedRevision: number): StudioSupplement {
    if (this.closed) throw new StudioError('closed', '角色创作服务已关闭。');
    uuid(id); uuid(supplementId); revision(expectedRevision); this.recover();
    this.transaction(() => {
      this.row(id);
      const entry = this.db.prepare('SELECT * FROM supplements WHERE id=? AND draft_id=?').get(supplementId, id) as SupplementRow | undefined;
      if (!entry) throw new StudioError('not_found', '这条补充要求不存在。');
      if (entry.status === 'dismissed') return;
      this.checked(id, expectedRevision);
      if (entry.status === 'applying') throw new StudioError('supplement_applying', '这条补充已进入正在执行的生成，不能中途撤回；完成后可以继续提出调整。');
      if (entry.status === 'applied') throw new StudioError('supplement_applied', '这条补充已经应用；如需改变，请提出新的调整要求。');
      this.db.prepare("UPDATE supplements SET status='dismissed',error_code=NULL,error=NULL WHERE id=?").run(supplementId);
      this.db.prepare("UPDATE studio_conversation SET status='dismissed' WHERE id=?").run(supplementId);
    });
    return supplement(this.db.prepare('SELECT * FROM supplements WHERE id=?').get(supplementId) as unknown as SupplementRow);
  }
  private hasQueuedSupplements(id: string): boolean {
    return !!this.db.prepare("SELECT s.id FROM supplements s JOIN drafts d ON d.id=s.draft_id WHERE s.draft_id=? AND s.edit_epoch=d.edit_epoch AND s.status='queued' LIMIT 1").get(id);
  }
  private recoverSupplements(): void {
    this.db.prepare("UPDATE supplements SET status='failed',error_code='revision_conflict',error='草稿已被直接修改，请核对新资料后重试这条补充。' WHERE status IN ('queued','applying') AND edit_epoch<>(SELECT edit_epoch FROM drafts WHERE id=supplements.draft_id)").run();
    // A process interruption must not lose accepted requests. A version conflict
    // is different: those requests require an explicit review before retrying.
    this.db.prepare("UPDATE supplements SET status='queued',job_id=NULL,error_code=NULL,error=NULL WHERE status='applying' AND job_id IN (SELECT id FROM jobs WHERE status='failed' AND error_code='interrupted')").run();
    this.db.prepare("UPDATE supplements SET status='failed',error_code=COALESCE((SELECT error_code FROM jobs WHERE id=supplements.job_id),'generation_failed'),error=COALESCE((SELECT error FROM jobs WHERE id=supplements.job_id),'补充要求未能应用，可重试。') WHERE status='applying' AND job_id IN (SELECT id FROM jobs WHERE status IN ('failed','stale'))").run();
    this.db.prepare("UPDATE studio_conversation SET status='failed' WHERE status='pending' AND job_id IN (SELECT id FROM jobs WHERE status IN ('failed','stale'))").run();
    this.db.prepare("UPDATE studio_conversation SET status=CASE (SELECT status FROM supplements WHERE supplements.id=studio_conversation.id) WHEN 'queued' THEN 'pending' WHEN 'applying' THEN 'pending' ELSE (SELECT status FROM supplements WHERE supplements.id=studio_conversation.id) END WHERE id IN (SELECT id FROM supplements)").run();
  }
  private pumpSupplements(): void {
    if (this.closed || this.pumping || !this.status().text.configured) return;
    this.pumping = true;
    try {
      const candidates = this.db.prepare("SELECT DISTINCT draft_id FROM supplements WHERE status='queued' ORDER BY created_at,rowid").all() as { draft_id: string }[];
      for (const candidate of candidates) {
        let next: { jobId: string; instruction: string; input: JobInput } | null = null;
        this.transaction(() => {
          if (this.db.prepare("SELECT id FROM jobs WHERE draft_id=? AND status IN ('queued','running')").get(candidate.draft_id)) return;
          if (Number((this.db.prepare("SELECT count(*) AS n FROM jobs WHERE status IN ('queued','running')").get() as { n: number }).n) >= 3) return;
          const draft = this.db.prepare('SELECT * FROM drafts WHERE id=? AND discarded_at IS NULL').get(candidate.draft_id) as DraftRow|undefined;
          if(!draft)return; // The candidate may have been discarded by another worker before this lock.
          const waiting = this.db.prepare("SELECT * FROM supplements WHERE draft_id=? AND edit_epoch=? AND status='queued' ORDER BY created_at,rowid LIMIT 100").all(draft.id, draft.edit_epoch) as unknown as SupplementRow[];
          const batch: SupplementRow[] = []; let length = 100;
          for (const item of waiting) { if (batch.length && length + item.instruction.length + 30 > 8000) break; batch.push(item); length += item.instruction.length + 30; }
          if (!batch.length) return;
          const instruction = '请依次应用以下已接收的补充要求。后面的要求若明确修改前面的内容，以后面的要求为准；未涉及的资料保持一致。\n' + batch.map((item, i) => `${i + 1}. ${item.instruction}`).join('\n\n');
          const jobId = this.insertJob(draft.id, draft.revision, 'generate', instruction);
          for (const item of batch) {
            this.db.prepare("UPDATE supplements SET status='applying',job_id=?,error_code=NULL,error=NULL WHERE id=? AND status='queued'").run(jobId, item.id);
            this.db.prepare("INSERT INTO studio_conversation(id,draft_id,role,content,created_at,job_id,status) VALUES (?,?,'user',?,?,?,'pending') ON CONFLICT(id) DO UPDATE SET job_id=excluded.job_id,status='pending'").run(item.id, draft.id, item.instruction, item.created_at, jobId);
          }
          next = { jobId, instruction, input: this.jobInput(draft, 'generate') };
        });
        if (next) { const task = next as { jobId: string; instruction: string; input: JobInput }; this.launch(task.jobId, task.input, 'generate', task.instruction); }
      }
    } finally { this.pumping = false; }
  }
  generate(id: string, expectedRevision: number, instruction = '', replaceInitialBriefFromJob?: string): StudioJob {
    const source = replaceInitialBriefFromJob === undefined ? undefined : uuid(replaceInitialBriefFromJob);
    return this.start(id, expectedRevision, 'generate', text(instruction, 8000, '修改要求', source === undefined), source);
  }
  /** Only after explicit character confirmation; retries fill missing images. */
  generateImages(id: string, expectedRevision: number): StudioJob {
    const draft = this.get(id); this.requireConfirmed(this.checked(id, expectedRevision));
    if (draft.images.turnaround && draft.images.lifestyle) {
      const completed = draft.jobs.find(j => j.kind === 'image' && j.status === 'succeeded');
      if (completed) return completed;
      throw new StudioError('image_complete', '人物的三视图和生活照已经生成。');
    }
    return this.start(id, expectedRevision, 'image', '');
  }
  /** Explicit replacement only: old assets remain current until the new pair
   * is complete, and the old turnaround anchors the same person's identity. */
  regenerateImages(id: string, expectedRevision: number, kind: 'both' | 'lifestyle' = 'both'): StudioJob {
    if (kind !== 'both' && kind !== 'lifestyle') throw new StudioError('invalid_input', '仅支持重新生成双图或生活照。');
    const draft = this.get(id); this.requireConfirmed(this.checked(id, expectedRevision));
    if (!draft.images.turnaround || !draft.images.lifestyle) throw new StudioError('missing_images', '双图尚未完成，请先继续生成缺失的图片。');
    return this.start(id, expectedRevision, 'image', kind === 'lifestyle' ? 'regenerate_lifestyle' : 'regenerate');
  }
  private insertJob(id: string, expectedRevision: number, kind: StudioJob['kind'], instruction: string, imageStage?: StudioJob['imageStage'], unavailable = false): string {
    const jobId = randomUUID(), at = this.now();
    const leaseMs = kind === 'generate' ? studioTextTimeoutMs(this.options.env) + TEXT_LEASE_GRACE_MS : 240_000;
    this.db.prepare(`INSERT INTO jobs(id,draft_id,draft_revision,kind,status,created_at,instruction,owner,lease_until,image_stage,finished_at,error_code,error,edit_epoch)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(jobId, id, expectedRevision, kind, unavailable ? 'failed' : 'queued', at, instruction, unavailable ? null : this.owner, unavailable ? null : at + leaseMs, imageStage ?? null,
      unavailable ? at : null, unavailable ? 'not_configured' : null, unavailable ? `人物资料已生成；尚未配置图像模型，${imageStage === 'lifestyle' ? '生活照' : '三视图和生活照'}待生成。` : null, this.row(id).edit_epoch);
    return jobId;
  }
  private launch(jobId: string, draft: JobInput, kind: StudioJob['kind'], instruction: string): void {
    const controller = new AbortController(); this.active.set(jobId, controller);
    const work = Promise.resolve().then(() => this.run(jobId, draft, kind, instruction, controller));
    this.pending.add(work); void work.then(() => this.pending.delete(work), () => this.pending.delete(work));
  }
  private start(id: string, expectedRevision: number, kind: StudioJob['kind'], instruction: string, replaceInitialBriefFromJob?: string): StudioJob {
    if (this.closed) throw new StudioError('closed', '角色创作服务已关闭。');
    this.recover();
    const draft = this.get(id); this.checked(id, expectedRevision);
    if (kind === 'image') this.requireConfirmed(this.row(id));
    if (kind === 'image' && !draft.bundle) throw new StudioError('missing_character', '先生成并检查人物资料，再生成三视图和生活照。');
    const available = kind === 'generate' ? this.status().text.configured : this.status().image.configured;
    if (!available) throw new StudioError('not_configured', kind === 'image' ? '尚未配置图像模型（SSAI_IMAGE_MODEL_ID），三视图和生活照待生成。' : '尚未配置角色创作模型。');
    let jobId = '', input: JobInput | null = null;
    this.transaction(() => {
      let row = kind === 'generate' ? this.returnToCharacter(this.checked(id, expectedRevision)) : this.checked(id, expectedRevision);
      if (kind === 'image') this.requireConfirmed(row);
      if (this.db.prepare("SELECT id FROM jobs WHERE draft_id=? AND status IN ('queued','running')").get(id)) throw new StudioError('job_running', '这个草稿已有任务正在运行，请等待完成。');
      if (this.hasQueuedSupplements(id)) throw new StudioError('pending_supplements', '还有已接收的补充要求等待应用，请等待完成。');
      if (Number((this.db.prepare("SELECT count(*) AS n FROM jobs WHERE status IN ('queued','running')").get() as { n: number }).n) >= 3) throw new StudioError('busy', '已有三项创作任务运行，请稍后重试。');
      if (replaceInitialBriefFromJob !== undefined) {
        if (this.replaceableInitialBriefJobId(row) !== replaceInitialBriefFromJob) throw new StudioError('revision_conflict','这条要求已不能替换最初设定，请刷新后核对草稿。');
        this.db.prepare('UPDATE drafts SET brief=?,revision=revision+1,edit_epoch=edit_epoch+1,updated_at=? WHERE id=?').run(instruction, this.now(), id);
        row = this.row(id);
      }
      jobId = this.insertJob(id, row.revision, kind, instruction, kind === 'image' ? (instruction === 'regenerate' || !draft.images.turnaround ? 'turnaround' : 'lifestyle') : undefined);
      if (kind === 'generate') this.db.prepare("INSERT INTO studio_conversation(id,draft_id,role,content,created_at,job_id,status) VALUES (?,?,'user',?,?,?,'pending')").run(randomUUID(), id, instruction || row.brief, this.now(), jobId);
      input = this.jobInput(row, kind);
    });
    this.launch(jobId, input!, kind, instruction);
    return job(this.db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId) as unknown as JobRow);
  }
  private ownsRevision(jobId: string, draftId: string, expectedRevision: number, expectedEpoch: number): DraftRow | null {
    const owned = this.db.prepare("SELECT * FROM jobs WHERE id=? AND owner=? AND status='running'").get(jobId, this.owner) as JobRow | undefined;
    if (!owned) return null;
    if (owned.lease_until === null || owned.lease_until <= this.now()) {
      this.db.prepare("UPDATE jobs SET status='failed',finished_at=?,error_code='interrupted',error='创作任务已超时，本次结果未写入，原草稿已保留。',owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), jobId); return null;
    }
    const current = this.row(draftId);
    if (owned.draft_id !== draftId || owned.edit_epoch !== expectedEpoch || current.edit_epoch !== expectedEpoch || current.revision !== expectedRevision || (owned.kind === 'image' && (current.phase !== 'images' || current.confirmed_revision === null))) {
      this.db.prepare("UPDATE jobs SET status='stale',finished_at=?,error_code='revision_conflict',error='任务期间草稿已修改，本次结果未覆盖新版本。',owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), jobId); return null;
    }
    return current;
  }
  private async run(id: string, draft: JobInput, kind: StudioJob['kind'], instruction: string, controller: AbortController): Promise<void> {
    if (this.closed) return;
    try {
      if (!this.transaction(() => {
        const claimed = this.db.prepare("SELECT * FROM jobs WHERE id=? AND owner=? AND status='queued'").get(id, this.owner) as JobRow | undefined;
        if (!claimed) return false;
        // The input belongs to the revision claimed under the same database lock,
        // never to a newer draft read after another worker's manual edit.
        this.db.prepare("UPDATE jobs SET status='running',started_at=? WHERE id=?").run(this.now(), id);
        if (claimed.draft_revision !== draft.revision || claimed.kind !== kind || claimed.instruction !== instruction) {
          this.db.prepare("UPDATE jobs SET status='stale',finished_at=?,error_code='revision_conflict',error='任务输入与已登记版本不一致，未发起模型请求。',owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), id); return false;
        }
        return !!this.ownsRevision(id, draft.id, draft.revision, draft.editEpoch);
      })) return;
      if (kind === 'generate') {
        const raw = await (this.options.generateText ?? createStudioTextGenerator(this.options.env))({
          brief: draft.brief, instruction, previous: draft.bundle, history: draft.history, signal: controller.signal,
          onModelRoute: model => {
            const current = !this.closed && !controller.signal.aborted && this.transaction(() => {
              if (!this.ownsRevision(id, draft.id, draft.revision, draft.editEpoch)) return false;
              const at = this.now();
              this.db.prepare(`UPDATE jobs SET model_routes=json_insert(COALESCE(model_routes,'[]'),'$[#]',?),
                model_attempts=json_insert(COALESCE(model_attempts,'[]'),'$[#]',json_object('route',?,'startedAt',?,'status','running')),
                lease_until=? WHERE id=?`).run(model, model, at, at + studioTextTimeoutMs(this.options.env) + TEXT_LEASE_GRACE_MS, id);
              return true;
            });
            if (!current) throw new StudioError('interrupted', '任务已停止或草稿已更新。');
          },
          onModelRouteFinished: ({route, status, code, category, httpStatus, stopReason, providerRequestId}) => {
            if (this.closed) return;
            const result = JSON.stringify({status, finishedAt: this.now(), code, category, httpStatus, stopReason, providerRequestId});
            this.db.prepare(`UPDATE jobs SET model_attempts=json_set(model_attempts,'$[#-1]',
              json_patch(json_extract(model_attempts,'$[#-1]'),json(?)))
              WHERE id=? AND status='running' AND owner=? AND json_extract(model_attempts,'$[#-1].status')='running'
              AND json_extract(model_attempts,'$[#-1].route')=?`).run(result, id, this.owner, route);
          },
        });
        let bundle: StudioBundle | null, reply: string;
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && ('reply' in raw || 'bundle' in raw)) {
          const result = object(raw, ['reply', 'bundle']);
          reply = text(result.reply, 12_000, '创作助手回复');
          bundle = result.bundle === null ? null : validateGeneratedStudioBundle(result.bundle);
        } else { bundle = validateGeneratedStudioBundle(raw); reply = draft.bundle ? '人物资料已调整。' : '人物资料已生成。'; }
        // Older/custom generators may not know this field. Omission is not
        // authorization to erase already-established life facts.
        if (bundle && !bundle.lifeProfile && draft.bundle?.lifeProfile) bundle = validateStudioBundle({ ...bundle, lifeProfile: draft.bundle.lifeProfile });
        if (this.closed || controller.signal.aborted) return;
        this.transaction(() => {
          if (!this.ownsRevision(id, draft.id, draft.revision, draft.editEpoch)) return;
          const images = bundle ? retainedImages(draft.bundle, bundle, draft.images) : draft.images;
          this.db.prepare("UPDATE drafts SET revision=revision+1,phase='character',confirmed_revision=NULL,bundle=?,image=?,images=?,updated_at=? WHERE id=?").run(bundle || draft.bundle ? JSON.stringify(bundle ?? draft.bundle) : null, images.turnaround ? JSON.stringify(images.turnaround) : null, JSON.stringify(images), this.now(), draft.id);
          this.db.prepare("UPDATE jobs SET status='succeeded',finished_at=?,owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), id);
          this.db.prepare("UPDATE supplements SET status='applied',applied_at=?,applied_revision=?,error_code=NULL,error=NULL WHERE job_id=? AND status='applying'").run(this.now(), draft.revision + 1, id);
          const turn = Number((this.db.prepare('SELECT COALESCE(MAX(turn_order),0)+1 AS n FROM studio_conversation WHERE draft_id=?').get(draft.id) as { n: number }).n);
          this.db.prepare("UPDATE studio_conversation SET status='applied',turn_order=? WHERE job_id=? AND role='user' AND status='pending'").run(turn, id);
          this.db.prepare("INSERT INTO studio_conversation(id,draft_id,role,content,created_at,job_id,status,turn_order) VALUES (?,?,'assistant',?,?,?,'applied',?)").run(randomUUID(), draft.id, reply, this.now(), id, turn);
        });
      } else {
        if (instruction === 'regenerate' || instruction === 'regenerate_lifestyle') { await this.runRegeneratedImages(id, draft, controller, instruction === 'regenerate_lifestyle'); return; }
        let expectedRevision = draft.revision;
        let images = { ...draft.images };
        const imageEnv = { ...(this.options.imageEnv?.() ?? this.options.env ?? process.env) };
        const generator = this.options.generateImage ?? createStudioImageGenerator(imageEnv);
        const bundleRevision = images.turnaround?.bundleRevision ?? draft.revision;
        for (const imageKind of ['turnaround', 'lifestyle'] as const) {
          if (images[imageKind]) continue;
          if (this.closed || controller.signal.aborted) return;
          if (!this.transaction(() => {
            if (!this.ownsRevision(id, draft.id, expectedRevision, draft.editEpoch)) return false;
            if (this.hasQueuedSupplements(draft.id)) {
              this.db.prepare("UPDATE jobs SET status='stale',finished_at=?,error_code='supplement_pending',error='已接收补充要求，先更新人物资料，再继续生成图片。',owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), id); return false;
            }
            this.db.prepare('UPDATE jobs SET image_stage=?,lease_until=? WHERE id=?').run(imageKind, this.now() + studioImageTimeoutMs(imageEnv) + 60_000, id); return true;
          })) return;
          const reference = imageKind === 'lifestyle' && images.turnaround ? this.asset(draft.id, images.turnaround.assetId) : undefined;
          const result = await generator({ bundle: draft.bundle!, kind: imageKind, ...(reference ? { reference } : {}), signal: controller.signal });
          if (result.bytes.byteLength < 8 || result.bytes.byteLength > 16_000_000 || imageMime(result.bytes) !== result.mime) throw new StudioError('invalid_image', '图片格式或大小不符合要求。');
          if (this.closed || controller.signal.aborted) return;
          const committed = this.transaction(() => {
            if (!this.ownsRevision(id, draft.id, expectedRevision, draft.editEpoch)) return false;
            const assetId = randomUUID(); atomicFile(join(this.root, 'assets', draft.id, assetId), result.bytes, true);
            images = { ...images, [imageKind]: { assetId, mime: result.mime, generatedAt: this.now(), bundleRevision } };
            this.db.prepare('UPDATE drafts SET revision=revision+1,image=?,images=?,updated_at=? WHERE id=?').run(images.turnaround ? JSON.stringify(images.turnaround) : null, JSON.stringify(images), this.now(), draft.id);
            if (images.turnaround && images.lifestyle) this.db.prepare("UPDATE jobs SET status='succeeded',finished_at=?,owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), id);
            return true;
          });
          if (!committed) return;
          expectedRevision++;
        }
      }
    } catch (error) {
      if (!this.closed) this.db.prepare("UPDATE jobs SET status='failed',finished_at=?,error_code=?,error=?,owner=NULL,lease_until=NULL WHERE id=? AND owner=? AND status IN ('queued','running')").run(this.now(), error instanceof StudioError ? error.code : 'generation_failed', error instanceof StudioError ? error.message : '生成未完成，已完成的人物资料与图片均已保留，请重试。', id, this.owner);
    } finally { this.active.delete(id); if (!this.closed) { this.recoverSupplements(); this.pumpSupplements(); } }
  }
  private async runRegeneratedImages(id: string, draft: JobInput, controller: AbortController, lifestyleOnly = false): Promise<void> {
    const imageEnv = { ...(this.options.imageEnv?.() ?? this.options.env ?? process.env) };
    const generator = this.options.generateImage ?? createStudioImageGenerator(imageEnv);
    const candidates: Partial<Record<'turnaround' | 'lifestyle', { result: StudioImageResult; generatedAt: number }>> = {};
    const stages: ('turnaround' | 'lifestyle')[] = lifestyleOnly ? ['lifestyle'] : ['turnaround', 'lifestyle'];
    const original = this.asset(draft.id, draft.images.turnaround!.assetId);
    const keyName = imageEnv.SSAI_IMAGE_MODEL_API_KEY_ENV ?? imageEnv.SSAI_MODEL_API_KEY_ENV ?? 'TOKENER_API_KEY';
    // Only a one-way digest is stored. Credentials, prompts and raw provider
    // configuration never become candidate metadata or administrator API data.
    const fingerprint = hash(JSON.stringify({
      version: 1, stages, draft: { id: draft.id, revision: draft.revision, editEpoch: draft.editEpoch, confirmedRevision: draft.confirmedRevision, bundle: draft.bundle, images: draft.images },
      original: hash(original.bytes), model: imageEnv.SSAI_IMAGE_MODEL_ID?.trim(),
      base: imageEnv.SSAI_IMAGE_MODEL_BASE_URL ?? imageEnv.SSAI_MODEL_BASE_URL ?? 'https://api.tokener.ai/v1',
      credential: imageEnv[keyName],
      directions: stages.map(kind => studioImageArtDirection(draft.bundle!, kind, true)),
    }));
    const mayCommit = () => {
      if (!this.ownsRevision(id, draft.id, draft.revision, draft.editEpoch)) return false;
      if (!this.hasQueuedSupplements(draft.id)) return true;
      this.db.prepare("UPDATE jobs SET status='stale',finished_at=?,error_code='supplement_pending',error='已收到人物调整，新图未替换原图，请先完成调整。',owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), id);
      return false;
    };
    if (!this.transaction(() => {
      if (!mayCommit()) return false;
      this.db.prepare('DELETE FROM studio_image_candidates WHERE draft_id=? AND (fingerprint<>? OR generated_at<?)').run(draft.id, fingerprint, this.now() - IMAGE_CANDIDATE_TTL);
      const saved = this.db.prepare('SELECT kind,mime,bytes,bytes_hash,generated_at FROM studio_image_candidates WHERE draft_id=? AND fingerprint=?').all(draft.id, fingerprint) as unknown as ImageCandidateRow[];
      for (const kind of stages) {
        const candidate = saved.find(item => item.kind === kind);
        let valid = !!candidate && candidate.bytes.byteLength >= 8 && candidate.bytes.byteLength <= 16_000_000 && hash(candidate.bytes) === candidate.bytes_hash;
        try { valid = valid && imageMime(candidate!.bytes) === candidate!.mime; } catch { valid = false; }
        if (kind === 'lifestyle' && !lifestyleOnly && !candidates.turnaround) valid = false;
        if (valid) candidates[kind] = { result: { bytes: Buffer.from(candidate!.bytes), mime: candidate!.mime }, generatedAt: candidate!.generated_at };
        else this.db.prepare('DELETE FROM studio_image_candidates WHERE draft_id=? AND kind=?').run(draft.id, kind);
      }
      this.db.prepare('UPDATE jobs SET completed_image_stages=? WHERE id=?').run(JSON.stringify(Object.keys(candidates)), id);
      return true;
    })) return;
    for (const kind of stages) {
      if (this.closed || controller.signal.aborted) return;
      if (!this.transaction(() => {
        if (!mayCommit()) return false;
        this.db.prepare('UPDATE jobs SET image_stage=?,lease_until=? WHERE id=?').run(kind, this.now() + studioImageTimeoutMs(imageEnv) + 60_000, id);
        return true;
      })) return;
      if (candidates[kind]) continue;
      const reference = kind === 'turnaround' || lifestyleOnly ? original : candidates.turnaround!.result;
      const result = await generator({ bundle: draft.bundle!, kind, reference, signal: controller.signal });
      if (result.bytes.byteLength < 8 || result.bytes.byteLength > 16_000_000 || imageMime(result.bytes) !== result.mime) throw new StudioError('invalid_image', '图片格式或大小不符合要求，原双图已保留。');
      if (this.closed || controller.signal.aborted) return;
      const generatedAt = this.now();
      if (!this.transaction(() => {
        if (!mayCommit()) return false;
        this.db.prepare(`INSERT OR REPLACE INTO studio_image_candidates(draft_id,kind,fingerprint,draft_revision,edit_epoch,generated_at,mime,bytes,bytes_hash)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(draft.id, kind, fingerprint, draft.revision, draft.editEpoch, generatedAt, result.mime, result.bytes, hash(result.bytes));
        this.db.prepare('UPDATE jobs SET completed_image_stages=? WHERE id=?').run(JSON.stringify([...Object.keys(candidates), kind]), id);
        return true;
      })) return;
      candidates[kind] = { result, generatedAt };
    }
    const created: string[] = [];
    try {
      this.transaction(() => {
        if (!mayCommit()) return;
        const images: StudioImages = { ...draft.images };
        for (const kind of stages) {
          const candidate = candidates[kind]!, assetId = randomUUID(), path = join(this.root, 'assets', draft.id, assetId);
          atomicFile(path, candidate.result.bytes, true); created.push(path);
          images[kind] = { assetId, mime: candidate.result.mime, generatedAt: candidate.generatedAt, bundleRevision: draft.revision };
        }
        this.db.prepare('UPDATE drafts SET revision=revision+1,image=?,images=?,updated_at=? WHERE id=?').run(JSON.stringify(images.turnaround), JSON.stringify(images), this.now(), draft.id);
        this.db.prepare("UPDATE jobs SET status='succeeded',finished_at=?,owner=NULL,lease_until=NULL WHERE id=?").run(this.now(), id);
        this.db.prepare('DELETE FROM studio_image_candidates WHERE draft_id=?').run(draft.id);
      });
    } catch (error) {
      // The database still points at the intact old pair if either write or
      // commit fails. Only uncommitted candidates are safe to remove here.
      for (const path of created) { try { unlinkSync(path); } catch {} }
      throw error;
    }
  }
  preparePublish(id: string, expectedRevision: number, instanceId: string | undefined, options: { relationshipStart?: { kind: 'none' | 'liking' | 'online_partner' } } = {}): PreparedPublication {
    uuid(id); revision(expectedRevision);
    const automatic = instanceId === undefined;
    if (!automatic && !ID.test(instanceId!)) throw new StudioError('invalid_id', '新实例标识须为小写字母开头的英文、数字、横线或下划线。');
    object(options, ['relationshipStart']);
    const seed = options.relationshipStart ?? { kind: 'none' as const }; object(seed, ['kind']);
    if (!['none', 'liking', 'online_partner'].includes(seed.kind)) throw new StudioError('invalid_input', '关系起点仅支持自然相识、初始好感或网恋伴侣。');
    return this.transaction(() => {
      if (automatic) this.checked(id, expectedRevision);
      const previous = (automatic
        ? this.db.prepare('SELECT * FROM publications WHERE draft_id=? AND draft_revision=? AND automatic=1').get(id, expectedRevision)
        : this.db.prepare('SELECT * FROM publications WHERE instance_id=?').get(instanceId!)) as PublicationRow | undefined;
      if (previous) {
        const prepared = readPreparedPublication(dirname(this.root), previous.id);
        if (previous.draft_id === id && previous.draft_revision === expectedRevision && prepared.relationshipStart.kind === seed.kind) return prepared;
        throw new StudioError('publication_conflict', automatic ? '这份人物已按之前选择的关系起点进入创建流程，请沿用原选择重试。' : '这个实例标识已经用于另一份发布，请使用新标识。');
      }
      if (automatic) {
        // Allocate on the server under the publication lock; retries reuse the
        // saved reservation. Existing folders and manually created roles are kept.
        do { instanceId = 'role-' + randomUUID(); }
        while (this.db.prepare('SELECT id FROM publications WHERE instance_id=?').get(instanceId) || existsSync(join(dirname(this.root), 'instances', instanceId)));
      }
      const assignedId = instanceId!;
      const row = this.checked(id, expectedRevision);
      if (!row.bundle) throw new StudioError('missing_character', '请先生成人物资料。');
      this.checkPublicationWork(row);
      this.requireConfirmed(row);
      const images = rowImages(row);
      if (!images.turnaround || !images.lifestyle) throw new StudioError('missing_images', '三视图和生活照均完成后，才能确认创建角色。已生成的人物资料和图片已保留。');
      const bundle = validateStudioBundle(JSON.parse(row.bundle)), reservationId = randomUUID(), at = this.now();
      const directory = safeDirectory(join(this.root, 'publications', reservationId));
      const personaPath = join(directory, 'persona.json');
      const prepared: PreparedPublication = { reservationId, draftId: id, draftRevision: expectedRevision, instanceId: assignedId, personaPath,
        cognitionFiles: studioCognitionFiles(bundle), relationshipStart: seed, createdAt: at, image: rowImages(row).turnaround, images: rowImages(row) };
      // Immutable publication material is written before reserving the instance ID.
      // A crash leaves an unreferenced bundle, not a reservation with missing files.
      atomicFile(personaPath, JSON.stringify({ ...bundle.persona, id: assignedId }), true);
      atomicFile(join(directory, 'profile.json'), JSON.stringify(bundle), true);
      atomicFile(join(directory, 'manifest.json'), JSON.stringify(prepared), true);
      const current = this.checked(id, expectedRevision); this.requireConfirmed(current); this.checkPublicationWork(current);
      if (this.db.prepare('SELECT id FROM publications WHERE instance_id=?').get(assignedId)) throw new StudioError('publication_conflict', '这个实例正在被另一次发布使用。');
      this.db.prepare("INSERT INTO publications(id,draft_id,draft_revision,instance_id,status,created_at,automatic) VALUES (?,?,?,?,'prepared',?,?)").run(reservationId, id, expectedRevision, assignedId, at, automatic ? 1 : 0);
      return prepared;
    });
  }
  private requireConfirmed(row: DraftRow): void {
    if (row.phase !== 'images' || row.confirmed_revision === null) throw new StudioError('not_confirmed', '请先确认当前人物资料，再进入图像阶段。');
  }
  private checkPublicationWork(row: DraftRow): void {
    // Supplements do not change the bundle revision. Recheck them under the
    // reservation lock too, so another worker cannot enqueue between validation
    // and publication and have its accepted requirements silently skipped.
    if (this.db.prepare("SELECT id FROM supplements WHERE draft_id=? AND edit_epoch=? AND status NOT IN ('applied','dismissed') LIMIT 1").get(row.id, row.edit_epoch)) throw new StudioError('pending_supplements', '还有补充要求尚未应用，请完成、重试或忽略后再确认创建角色。');
    if (this.db.prepare("SELECT id FROM jobs WHERE draft_id=? AND status IN ('queued','running')").get(row.id)) throw new StudioError('job_running', '请等待草稿生成完成后发布。');
  }
  recordPublished(reservationId: string): StudioDraft {
    uuid(reservationId); const row = this.db.prepare('SELECT * FROM publications WHERE id=?').get(reservationId) as PublicationRow | undefined;
    if (!row) throw new StudioError('not_found', '发布记录不存在。');
    this.db.prepare("UPDATE publications SET status='published',published_at=COALESCE(published_at,?) WHERE id=?").run(this.now(), reservationId);
    return this.get(row.draft_id);
  }
  /** Upgrade old publications only when the still-present draft is exactly the
   * material that was installed. Later draft edits must never rewrite a role. */
  private archiveMatchingProfiles(): void {
    const rows = this.db.prepare('SELECT p.id,p.draft_id,p.instance_id,d.bundle FROM publications p JOIN drafts d ON d.id=p.draft_id AND d.revision=p.draft_revision WHERE d.bundle IS NOT NULL').all() as {id:string;draft_id:string;instance_id:string;bundle:string}[];
    for (const row of rows) {
      const file = join(this.root, 'publications', row.id, 'profile.json');
      if (existsSync(file)) continue;
      let bundle: StudioBundle;
      try {
        const prepared = readPreparedPublication(dirname(this.root), row.id);
        bundle = validateStudioBundle(JSON.parse(row.bundle));
        const persona = JSON.parse(safeFile(prepared.personaPath, MAX_BUNDLE_BYTES).toString('utf8'));
        if (prepared.instanceId !== row.instance_id || prepared.draftId !== row.draft_id
          || JSON.stringify({...bundle.persona,id:row.instance_id}) !== JSON.stringify(persona)
          || JSON.stringify(studioCognitionFiles(bundle)) !== JSON.stringify(prepared.cognitionFiles)) continue;
      } catch { continue; } // Unverifiable older material stays explicitly incomplete.
      atomicFile(file, JSON.stringify(bundle), true);
    }
  }
  profile(instanceId: string) {
    if (!ID.test(instanceId)) throw new StudioError('invalid_id', '请选择有效的角色。');
    const row = this.db.prepare('SELECT * FROM publications WHERE instance_id=?').get(instanceId) as PublicationRow | undefined;
    if (!row) return null;
    const prepared = readPreparedPublication(dirname(this.root), row.id);
    if (prepared.instanceId !== instanceId) throw new StudioError('invalid_publication', '角色档案与创建记录不一致。');
    const file = join(this.root, 'publications', row.id, 'profile.json');
    const bundle = existsSync(file) ? validateStudioBundle(JSON.parse(safeFile(file, MAX_BUNDLE_BYTES).toString('utf8'))) : null;
    // The older immutable core still contains useful authored prose, without
    // leaking file paths, frontmatter, or pretending it is a complete bundle.
    const prose = prepared.cognitionFiles.map(item => {
      const match = /^---\n([\s\S]*?)\n---\n\s*([\s\S]*)$/.exec(item.content);
      if (!match) return null;
      try { return {meta:JSON.parse(match[1]),body:match[2].trim()}; } catch { return null; }
    }).filter(item => item !== null);
    return { createdAt: row.published_at ?? row.created_at, draftId: prepared.draftId,
      source: bundle ? 'publication' : 'legacy_publication', bundle,
      persona: validatePersona(JSON.parse(safeFile(prepared.personaPath, MAX_BUNDLE_BYTES).toString('utf8'))),
      images: prepared.images,
      coreSummary: prose.find(item => item.meta.kind === 'package')?.meta.summary ?? '',
      cognition: bundle ? [] : prose.filter(item => item.meta.kind === 'detail').map(item => ({title:item.meta.title,summary:item.meta.summary,body:item.body})),
    };
  }
  asset(draftId: string, assetId: string): { bytes: Buffer; mime: StudioImageResult['mime'] } {
    uuid(assetId); const draft = this.get(draftId);
    const current = Object.values(draft.images).some(image => image?.assetId === assetId);
    const published = !current && (this.db.prepare('SELECT id FROM publications WHERE draft_id=?').all(draftId) as { id: string }[])
      .some(row => Object.values(readPreparedPublication(dirname(this.root), row.id).images).some(image => image?.assetId === assetId));
    if (!current && !published) throw new StudioError('not_found', '这张图片不属于当前草稿或已保留的发布版本。');
    const directory = safeDirectory(join(this.root, 'assets', draftId));
    const bytes = safeFile(join(directory, assetId), 16_000_000); return { bytes, mime: imageMime(bytes) };
  }
  async waitForIdle(): Promise<void> { this.pumpSupplements(); while (this.pending.size) { await Promise.allSettled([...this.pending]); this.pumpSupplements(); } }
  close(): void {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    for (const controller of this.active.values()) controller.abort();
    this.db.prepare("UPDATE jobs SET status='failed',finished_at=?,error_code='interrupted',error='创作服务已停止，原草稿已保留，可重试。',owner=NULL,lease_until=NULL WHERE owner=? AND status IN ('queued','running')").run(this.now(), this.owner);
    this.recoverSupplements();
    this.db.close();
  }
}

/** Used by the runtime; callers submit only an opaque reservation ID. */
export function readPreparedPublication(dataRoot: string, reservationId: string): PreparedPublication {
  uuid(reservationId); const root = rootDirectory(dataRoot), directory = safeDirectory(join(root, 'publications', reservationId));
  let raw: unknown;
  try { raw = JSON.parse(safeFile(join(directory, 'manifest.json'), 200_000).toString('utf8')); }
  catch { throw new StudioError('not_found', '未找到完整的角色发布资料。'); }
  const row = object(raw, ['reservationId', 'draftId', 'draftRevision', 'instanceId', 'personaPath', 'cognitionFiles', 'relationshipStart', 'createdAt', 'image', 'images']);
  if (row.reservationId !== reservationId || typeof row.instanceId !== 'string' || !ID.test(row.instanceId) || row.personaPath !== join(directory, 'persona.json')) throw new StudioError('invalid_publication', '角色发布资料不一致。');
  uuid(row.draftId); revision(row.draftRevision);
  const seed = object(row.relationshipStart, ['kind']);
  if (!['none', 'liking', 'online_partner'].includes(String(seed.kind)) || !Number.isSafeInteger(row.createdAt) || Number(row.createdAt) < 0) throw new StudioError('invalid_publication', '角色发布设定无效。');
  const persona = validatePersona(JSON.parse(safeFile(row.personaPath as string, MAX_BUNDLE_BYTES).toString('utf8')));
  if (persona.id !== row.instanceId) throw new StudioError('invalid_publication', '人物资料与新实例标识不一致。');
  if (!Array.isArray(row.cognitionFiles) || row.cognitionFiles.length < 7 || row.cognitionFiles.length > 23) throw new StudioError('invalid_publication', '角色核心资料不完整。');
  const paths = new Set<string>();
  for (const file of row.cognitionFiles) {
    const item = object(file, ['path', 'content']);
    if (typeof item.path !== 'string' || !/^(?:CORE\.md|[a-z][a-z0-9_-]{0,47}\/(?:INDEX\.md|references\/detail\.md))$/.test(item.path) || paths.has(item.path)) throw new StudioError('invalid_publication', '角色核心文件路径无效。');
    paths.add(item.path); text(item.content, 16_000, '角色核心内容');
  }
  if (!paths.has('CORE.md')) throw new StudioError('invalid_publication', '角色核心摘要缺失。');
  const images = normalizeImages(row.images, row.image);
  return { ...row, image: images.turnaround, images } as unknown as PreparedPublication;
}
