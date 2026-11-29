import { setTimeout as delay } from 'node:timers/promises';
import { imageMime } from '../media-library.ts';
import { limitedBytes } from './media.ts';
import { exactOneBotId, OneBotError, type OneBot } from './onebot.ts';

export interface OwnProfileText {
  nickname: string | null;
  signature: string | null;
}
export interface OwnQqProfile extends OwnProfileText {
  avatar: Buffer | null;
}
export interface OwnProfilePatch {
  nickname?: string;
  signature?: string;
}
export interface OwnProfileWriteResult {
  status: 'succeeded' | 'failed' | 'unknown';
  note: string;
}

async function ownLogin(onebot: OneBot, botId: string): Promise<Record<string, unknown>> {
  if (!/^\d{5,20}$/.test(botId)) throw new Error('角色 QQ 绑定无效');
  const login = await onebot.call('get_login_info', {});
  if (exactOneBotId(login.user_id) !== botId) throw new Error('当前登录 QQ 与角色绑定不一致');
  return login;
}

function readText(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 2048 ? value : null;
}

async function readOwnText(onebot: OneBot, botId: string): Promise<OwnProfileText> {
  const login = await ownLogin(onebot, botId);
  let detail;
  try {
    detail = await onebot.call('get_stranger_info', {user_id:botId, no_cache:true});
  } catch {
    return {nickname:readText(login.nickname), signature:null};
  }
  if (exactOneBotId(detail.user_id) !== botId) throw new Error('QQ 返回的个人资料与角色绑定不一致');
  return {nickname:readText(detail.nickname) ?? readText(login.nickname), signature:readText(detail.long_nick)};
}

/** The URL is derived from the verified account, never from profile text or model output. */
async function ownAvatar(botId: string): Promise<Buffer> {
  const url = new URL('https://q1.qlogo.cn/g');
  url.search = new URLSearchParams({b:'qq', nk:botId, s:'640'}).toString();
  const response = await fetch(url, {redirect:'error', cache:'no-store', signal:AbortSignal.timeout(10_000)});
  const bytes = await limitedBytes(response, 2 * 1024 * 1024);
  if (!imageMime(bytes)) throw new Error('QQ 返回的头像格式无法识别');
  return bytes;
}

export async function readOwnProfile(onebot: OneBot, botId: string, options: {
  fetchAvatar?: (botId:string) => Promise<Buffer>;
} = {}): Promise<OwnQqProfile> {
  const text = await readOwnText(onebot, botId);
  const avatar = await (options.fetchAvatar ?? ownAvatar)(botId).catch(() => null);
  return {...text, avatar};
}

function validatePatch(patch: OwnProfilePatch): void {
  if (!patch || typeof patch !== 'object' || !Object.keys(patch).length ||
      Object.keys(patch).some(key => key !== 'nickname' && key !== 'signature')) throw new Error('资料修改要求无效');
  for (const [key,value] of Object.entries(patch)) {
    if (typeof value !== 'string' || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value) ||
        [...value].length > (key === 'nickname' ? 24 : 64) || (key === 'nickname' && !value)) {
      throw new Error('昵称或签名格式无效');
    }
  }
}

/** One platform submission at most. A successful transport may still yield a business rejection or a stale readback. */
export async function writeOwnProfile(onebot: OneBot, botId: string, patch: OwnProfilePatch, options: {
  beforeWrite?: () => void | Promise<void>;
  expected?: Partial<OwnProfileText>;
} = {}): Promise<OwnProfileWriteResult> {
  let sent = false, acknowledged = false;
  try {
    validatePatch(patch);
    const before = await readOwnText(onebot, botId);
    if (Object.entries(options.expected ?? {}).some(([key,value]) => before[key as keyof OwnProfileText] !== value)) {
      return {status:'failed', note:'QQ 资料已变化，请重新查看后再决定。'};
    }
    const fields = Object.keys(patch) as (keyof OwnProfilePatch)[];
    if (fields.some(key => before[key] === null)) return {status:'failed', note:'当前资料无法核实，请稍后重新查看。'};
    if (fields.every(key => before[key] === patch[key])) return {status:'succeeded', note:'QQ 当前已经显示这些内容。'};
    const changingNickname = patch.nickname !== undefined && patch.nickname !== before.nickname;
    // NapCat set_qq_profile requires a nickname and also writes longNick.
    if (changingNickname && before.signature === null) return {status:'failed', note:'无法确认原签名，暂时不能安全修改昵称。'};
    const desired: OwnProfileText = {...before,...patch};
    await ownLogin(onebot, botId);
    await options.beforeWrite?.();
    sent = true;
    const receipt = changingNickname
      ? await onebot.call('set_qq_profile', {nickname:desired.nickname, personal_note:desired.signature})
      : await onebot.call('set_self_longnick', {longNick:patch.signature});
    if (receipt.result !== undefined && receipt.result !== 0 && receipt.result !== '0') {
      return {status:'failed', note:'QQ 拒绝了本次资料修改。'};
    }
    acknowledged = true;
    const verify = changingNickname ? ['nickname','signature'] as const : fields;
    for (const waitMs of [0, 600, 1400]) {
      if (waitMs) await delay(waitMs);
      const current = await readOwnText(onebot, botId);
      if (verify.every(field => current[field] === desired[field])) return {status:'succeeded', note:'已从 QQ 重新读取并确认当前资料。'};
    }
    return {status:'unknown', note:'QQ 已受理修改，重新读取时还未确认新资料。'};
  } catch (error) {
    if (!sent || !acknowledged && error instanceof OneBotError && error.definite) return {status:'failed', note:sent?'QQ 拒绝了本次资料修改。':'无法确认账号、角色状态或资料要求，修改未提交。'};
    return {status:'unknown', note:'资料修改已提交，QQ 最终结果尚未确认。'};
  }
}
