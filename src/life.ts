import { createHash } from 'node:crypto';
import { isSleeping } from './domain.ts';
import type { Persona } from './types.ts';
import type { LifeActivity, LifeActivityKind, LifeActivityPlan, LifeAdvanceContext, LifeAdvanceResult, LifeDrives, LifeExperience, LifePlanChange, LifeState } from './life-types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_CATCHUP = 6 * HOUR;
const MAX_EXPERIENCES = 24;
const KINDS: LifeActivityKind[] = ['meal', 'walk', 'creative_work', 'reading', 'chores', 'rest', 'social'];
const LABEL: Record<LifeActivityKind, string> = { meal: '慢慢吃一顿饭', walk: '出去走一小段路', creative_work: '留一段时间创作', reading: '读一点感兴趣的东西', chores: '整理身边的小事', rest: '给自己留一点空白', social: '想想最近的交往' };
const DETAILS: Record<LifeActivityKind, string[]> = {
  meal: ['留意食物的温度和味道', '安静吃饭，暂时放下手头的安排', '换个位置吃饭，看看窗边的光', '用一顿简单的饭把生活节奏放慢', '收拾餐桌，也给下午留一点余地', '边吃边理清一个还没想好的问题'],
  walk: ['沿熟悉的街道走走，留意今天不一样的细节', '走到一处安静的转角再回来', '让注意力从手头的事转向周围的颜色', '在虚构小城里随意选择一条岔路', '看看路边的植物和建筑留下的影子', '带着一个没有答案的问题慢慢散步'],
  creative_work: ['试试把一个熟悉的主题换种方式表达', '挑出旧想法里仍然喜欢的部分', '给创作留一些试错空间，不急着形成作品', '比较两种细微不同的安排', '从生活里的一处小细节开始构思', '暂时搁下最难的部分，做一个轻松的练习', '回头看看之前舍不得放弃的想法', '整理一个以后还想继续探索的方向'],
  reading: ['翻开一段与最近心事稍有关系的文字', '顺着一个陌生概念读几页', '重新读一段以前没有读进去的内容', '留意作者怎样描述平常的一天', '遇到不认同的观点时停下来想一会儿', '读一点不直接服务于目标的闲书'],
  chores: ['把手边散乱的小物放回合适的位置', '整理桌面，给常用物件腾出空间', '处理生活里一直拖着的小整理', '整理虚构住处的一角，不追求一次收拾完', '看看哪些东西值得留下，哪些可以暂时收起', '把容易忽略的角落也照顾一下'],
  rest: ['不急着安排下一件事，让思绪自己慢下来', '靠着椅背休息，听听虚构住处周围的声音', '把尚未解决的问题暂时放在一边', '花一点时间发呆，不把每分钟都塞满', '闭目片刻，感觉身体从紧绷中松开', '给自己一个无需产出的空档'],
  social: ['回想最近的交流，分清自己知道的事和猜测', '想一想有哪些问题愿意以后再聊', '留意自己此刻是想分享，还是需要安静', '整理一次交往留下的感受，暂时不采取联系动作', '想起一个可以轻松聊起的小话题', '琢磨怎样表达自己的看法更合适'],
};
const MOMENTS: Record<LifeActivityKind, string[]> = {
  meal: ['第一口比预想的烫，停下来等了一会儿。', '换了个坐姿，突然注意到桌面的光。', '吃到一半慢了下来，思绪飘向别的事情。', '某个熟悉的味道带来一点安心。', '先把杂乱的念头放在一边，认真吃了几口。', '听到虚构环境里的轻微声响，短暂走神。', '发现自己并没有那么饿，决定不赶进度。', '饭快吃完时，脑中的问题反而松动了一点。'],
  walk: ['拐角的风让步子慢了下来。', '注意到一小片颜色，想多看一会儿。', '走到岔路时选了平时较少留意的方向。', '路面上的影子像一个没想完的画面。', '停在一处安静的地方，原先的焦躁淡了一点。', '发现一件很普通的东西也有有趣的纹理。', '忽然想起一个旧问题，但没有急着解决。', '回头看刚走过的路，感觉和来时不太一样。'],
  creative_work: ['比较两个小变化，仍没有决定更喜欢哪一个。', '一个局部有了新想法，先记在心里。', '原先很顺手的安排突然显得有点拥挤。', '给一个细节留出空白后，思路松快了一些。', '推翻了一点刚才的构思，想换个角度。', '发现自己在重复熟悉的做法，停下来试另一种。', '有一小部分终于合乎心意，但整体还没定下来。', '遇到卡住的地方，决定先保留问题。'],
  reading: ['读到一个细节，想起最近留意过的事情。', '有一句话没有完全读懂，又看了一遍。', '对某个观点有些保留，在心里形成一个问题。', '翻过几页后才发现，自己更在意其中的旁枝。', '一个普通的描述让注意力停住了。', '把刚读到的内容与原有看法比较了一下。', '发现自己读得太快，重新放慢节奏。', '读累了，暂时移开目光，让内容沉淀一会儿。'],
  chores: ['碰到一件被忘在角落的小物，停下来端详。', '把一小片空间理顺后，心里也清楚一点。', '发现原来的摆放方式不太方便，换了个次序。', '有些东西还舍不得处理，暂时留在一旁。', '整理到一半才注意到另一个小角落。', '决定今天只处理这一部分，余下的另找时间。', '反复挪了两次，找到一个更舒服的位置。', '手上做着简单的事，脑中的紧绷慢慢减轻。'],
  rest: ['一开始还有些闲不下来的念头，后来安静了一点。', '注意到自己的呼吸慢了下来。', '让一个没想明白的问题暂时悬着。', '短暂闭了闭眼，没有刻意追着思绪走。', '想到一个无关紧要的小画面，觉得有些好笑。', '发现休息也不一定需要做出什么成果。', '重新感觉到一点精力，但不急着马上行动。', '把下一步的安排往后放了放。'],
  social: ['想到一个想问的问题，但还没有联系任何人。', '意识到刚才的一点猜测未必准确，先保留判断。', '觉得某件小事也许值得分享，又想等等时机。', '回想自己表达过的话，发现有一处可以更坦白。', '此刻更想听听别人的想法，但没有把愿望当成已发生的交流。', '想起交流中的一点默契，也留意到彼此尚不熟悉。', '决定先整理自己的看法，不急着要一个回应。', '在想分享和想安静之间犹豫了一会儿。'],
};

function hash(seed: string): string { return createHash('sha256').update(seed).digest('hex').slice(0, 20); }
function unit(seed: string): number { return parseInt(hash(seed).slice(0, 8), 16) / 0x1_0000_0000; }
function pick<T>(values: T[], seed: string): T { return values[Math.floor(unit(seed) * values.length)]; }
function clamp(number: number): number { return Math.max(0, Math.min(1, number)); }
function validNow(now: number): void { if (!Number.isFinite(now) || now < 0 || now > 8.64e15) throw new Error('生活时钟必须是有效时间戳'); }
function text(value: string, max = 180): string { return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }
function local(persona: Persona, now: number): { date: string; hour: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: persona.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
function night(persona: Persona, at: number): string {
  const value = local(persona, at);
  return persona.sleep.startHour > persona.sleep.endHour && value.hour < persona.sleep.endHour
    ? new Date(Date.parse(`${value.date}T00:00:00Z`) - 24 * HOUR).toISOString().slice(0, 10) : value.date;
}
function boundary(persona: Persona, now: number, sleeping: boolean): number {
  let previous = now;
  for (let at = Math.floor(now / MINUTE) * MINUTE + MINUTE; at <= now + 49 * HOUR; at += 30 * MINUTE) {
    if (isSleeping(persona, at) === sleeping) {
      for (let minute = Math.floor(previous / MINUTE) * MINUTE + MINUTE; minute <= at; minute += MINUTE) if (isSleeping(persona, minute) === sleeping) return minute;
      return at;
    }
    previous = at;
  }
  throw new Error('48 小时内未找到角色作息边界');
}
function reserved(persona: Persona): boolean { return /慢热|克制|内向|独处|谨慎/.test(persona.personality.join(' ')); }
function socialFactor(context: LifeAdvanceContext): number {
  const relation = context.character.relationship;
  return (reserved(context.persona) ? 0.7 : 1) * (0.55 + 0.15 * clamp(relation.familiarity) + 0.15 * clamp(relation.trust) + 0.15 * clamp(relation.affinity));
}
function evolveDrives(drives: LifeDrives, elapsed: number, sleeping: boolean, context: LifeAdvanceContext): LifeDrives {
  const hours = Math.max(0, elapsed) / HOUR;
  return {
    curiosity: clamp(drives.curiosity + hours * (sleeping ? -0.003 : 0.005)),
    shareDesire: clamp(drives.shareDesire * Math.exp(-hours / (sleeping ? 5 : 12))),
    socialNeed: clamp(drives.socialNeed + hours * (sleeping ? -0.004 : 0.02 * socialFactor(context))),
  };
}
function planText(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) throw new Error('生活计划文字为空、过长或包含无效字符');
  return value;
}
function realActionIntent(value: string): boolean {
  if (/https?:\/\//i.test(value)) return true;
  const actions = /注册|登录|登陆|转账|汇款|付款|支付|下单|充值|开通账号|注销账号|添加好友|加微信|发微信|发邮件|发消息|发送(?:一条)?消息|发送邮件|发布微博|发布视频|上传视频|撤回消息/g;
  for (const clause of value.split(/[。；;！!？?\n]|(?:然后|接着|随后|并且|再去|但是|不过)/)) {
    for (const match of clause.matchAll(actions)) {
      const before = clause.slice(Math.max(0, match.index! - 28), match.index);
      const negative = /(?:不|不要|不会|不再|暂不|未|没有|避免|无需|不打算|不准备|不实际|不直接)[^，,。；;]{0,6}$/.test(before);
      const reflective = /想想|想一想|考虑|思考|琢磨|回想|探讨|了解|研究|阅读|学习|理解|构思|讨论|梦见|梦到/.test(before) && !/直接|实际|执行|就去/.test(before);
      if (!negative && !reflective) return true;
    }
  }
  return false;
}
function safePlan(plan: LifeActivityPlan): LifeActivityPlan {
  if (!plan || !KINDS.includes(plan.kind) || !Number.isInteger(plan.durationMinutes) || plan.durationMinutes < 15 || plan.durationMinutes > 180) throw new Error('生活计划需要合法活动类型及 15–180 的整数分钟');
  if (Object.keys(plan).some(key => !['kind', 'title', 'detail', 'durationMinutes'].includes(key))) throw new Error('生活计划包含未知字段');
  const title = planText(plan.title, 100);
  const detail = planText(plan.detail, 500);
  if (realActionIntent(title) || realActionIntent(detail)) throw new Error('生活模拟不能执行或声称完成现实账号、消息和金钱操作；此类行动需要真实工具结果');
  return { kind: plan.kind, title, detail, durationMinutes: plan.durationMinutes };
}
function defaultPlan(instance: string, persona: Persona, at: number, previous?: LifeActivity['kind']): LifeActivityPlan {
  const hour = local(persona, at).hour;
  const seed = `${instance}|default|${at}`;
  let choices: LifeActivityKind[] = hour < 10 ? ['meal', 'chores', 'reading', 'walk', 'rest']
    : hour < 18 ? ['creative_work', 'walk', 'reading', 'chores', 'rest'] : ['reading', 'walk', 'creative_work', 'rest', 'social'];
  choices = choices.filter(kind => kind !== previous && kind !== 'meal');
  const kind = [8, 12, 19].includes(hour) && previous !== 'meal' ? 'meal' : pick(choices, seed);
  const durationMinutes = kind === 'meal' ? 40 + Math.floor(unit(`${seed}|duration`) * 16) : 30 + Math.floor(unit(`${seed}|duration`) * 91);
  return { kind, title: LABEL[kind], detail: pick(DETAILS[kind], `${seed}|detail`), durationMinutes };
}
function activity(instance: string, persona: Persona, at: number, plan: LifeActivityPlan | undefined, lastDreamNight: string | undefined, cause?: string): LifeActivity {
  const sleeping = isSleeping(persona, at);
  if (sleeping) {
    const endsAt = boundary(persona, at, false);
    const nightId = night(persona, at);
    const id = `life-${hash(`${instance}|sleep|${at}`)}`;
    const dreams = lastDreamNight !== nightId && unit(`${instance}|${nightId}|dream`) < 0.38 && endsAt - at >= 35 * MINUTE;
    const nextMomentAt = dreams ? at + Math.round((endsAt - at) * (0.35 + unit(`${instance}|${nightId}|dream-time`) * 0.35)) : endsAt;
    return { id, kind: 'sleep', title: '睡眠', detail: '进入自己的睡眠时段，生活进度保留到醒来。', durationMinutes: (endsAt - at) / MINUTE, startedAt: at, endsAt, nextMomentAt, moment: 0 };
  }
  const selected = plan || defaultPlan(instance, persona, at);
  const id = `life-${hash(`${instance}|${at}|${selected.kind}|${cause || ''}`)}`;
  return { ...selected, id, startedAt: at, endsAt: at + selected.durationMinutes * MINUTE, nextMomentAt: at + (10 + Math.floor(unit(`${id}|moment-0`) * 16)) * MINUTE, moment: 0, ...(cause ? { causedByEventId: cause } : {}) };
}
function schedule(life: LifeState, persona: Persona): void {
  const current = life.current;
  if (current.moment < 0) { life.nextEventAt = current.startedAt; return; }
  life.nextEventAt = current.kind === 'sleep' ? Math.min(current.nextMomentAt, current.endsAt, boundary(persona, Math.max(current.startedAt, life.updatedAt), false))
    : Math.min(current.nextMomentAt, current.endsAt, boundary(persona, Math.max(current.startedAt, life.updatedAt), true));
}
function experience(current: LifeActivity, kind: LifeExperience['kind'], at: number, title: string, detail: string, source: LifeExperience['source'] = 'simulated_life', salience = 0.2, delta = { valence: 0, arousal: 0 }): LifeExperience {
  return { id: `experience-${hash(`${current.id}|${kind}|${current.moment}|${at}`)}`, activityId: current.id, activityKind: current.kind, kind, at, title, detail, source, salience, emotionDelta: delta, ...(current.causedByEventId ? { causedByEventId: current.causedByEventId } : {}) };
}
function begin(life: LifeState, context: LifeAdvanceContext, at: number, pending = false): void {
  const awake = !isSleeping(context.persona, at);
  const planned = awake && life.planned.length && (!life.influence || at >= life.influence.at) ? life.planned.shift() : undefined;
  const selected = awake ? planned || defaultPlan(context.instanceId, context.persona, at, life.current.kind) : undefined;
  life.current = activity(context.instanceId, context.persona, at, selected, life.lastDreamNight, planned ? life.influence?.sourceEventId : undefined);
  if (pending) life.current.moment = -1;
  life.updatedAt = at;
  schedule(life, context.persona);
}
function started(current: LifeActivity, at: number): LifeExperience {
  return experience(current, 'activity_started', at, current.kind === 'sleep' ? '准备睡觉' : `开始：${current.title}`, current.detail, 'simulated_life', 0.16, { valence: 0, arousal: current.kind === 'sleep' ? -0.008 : 0.002 });
}
function dream(life: LifeState, context: LifeAdvanceContext, at: number): LifeExperience {
  const current = life.current;
  const recent = context.memories.filter(memory => memory.createdAt <= at).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).slice(0, 8).map(memory => text(memory.content, 55));
  const goals = context.character.goals.filter(goal => goal.status === 'active').map(goal => text(goal.title, 55));
  const first = pick(recent.length ? recent : ['虚构住处窗边的光', '前一天留下的一点犹豫', '一段熟悉的路'], `${current.id}|dream-memory`);
  const second = pick(goals.length ? goals : ['一个还没想明白的问题', '想给自己留一点空闲'], `${current.id}|dream-goal`);
  const image = pick(['变成了一条没有走完的走廊', '像散页一样被风吹到一起', '反复出现在一扇颜色变化的门后', '在一个没有明确出口的房间里交换了位置'], `${current.id}|dream-image`);
  const tone = unit(`${current.id}|dream-tone`) - 0.4;
  return experience(current, 'dream', at, '一段梦的片段', `梦里，记忆片段「${first}」和未完成的念头「${second}」${image}。这是梦中的联想，没有发生为现实事件。`, 'dream', 0.4, { valence: tone * 0.025, arousal: 0.008 });
}
function recover(life: LifeState, context: LifeAdvanceContext, at: number, reason: string, pending: boolean): LifeExperience {
  const from = life.updatedAt;
  life.drives = { curiosity: clamp(life.drives.curiosity), shareDesire: clamp(life.drives.shareDesire * 0.75), socialNeed: clamp(life.drives.socialNeed + 0.01) };
  begin(life, context, at, pending);
  return experience(life.current, 'recovery', at, '恢复生活进度', `${reason}。略过 ${new Date(from).toISOString()} 至 ${new Date(at).toISOString()} 的逐项推演，从当前生活继续；没有补造工具操作、用户行为或对外联系。`, 'runtime_recovery', 0.08);
}

export function createLifeState(instanceId: string, persona: Persona, now: number): LifeState {
  validNow(now);
  if (!instanceId) throw new Error('生活状态需要实例 ID');
  const current = activity(instanceId, persona, now, undefined, undefined);
  current.moment = -1;
  return { schemaVersion: 1, revision: 0, updatedAt: now, nextEventAt: now, current, planned: [], drives: { curiosity: /好奇|探索|学习|留意|创作/.test([...persona.personality, ...persona.desires].join(' ')) ? 0.56 : 0.44, shareDesire: reserved(persona) ? 0.12 : 0.2, socialNeed: reserved(persona) ? 0.18 : 0.28 } };
}

export function advanceLife(original: LifeState, context: LifeAdvanceContext): LifeAdvanceResult {
  validNow(context.now);
  const outOfPhase = (original.current.kind === 'sleep') !== isSleeping(context.persona, original.updatedAt);
  if (context.now < original.updatedAt || !outOfPhase && context.now === original.updatedAt && original.nextEventAt > context.now) return { life: structuredClone(original), experiences: [] };
  const life = structuredClone(original);
  const experiences: LifeExperience[] = [];
  if (outOfPhase) experiences.push(recover(life, context, context.now, `恢复时作息已改变，停止保留「${life.current.title}」的旧进度，按此刻的${isSleeping(context.persona, context.now) ? '睡眠' : '清醒'}时段继续；暂停期间不产生生活经历`, true));
  else if (context.now - life.updatedAt > MAX_CATCHUP) experiences.push(recover(life, context, context.now - MAX_CATCHUP, '离线间隔超过六小时，只补算最近六小时', true));
  // A paused sleep may have had its timers shifted beyond the real wake time.
  if (life.current.moment >= 0) schedule(life, context.persona);
  while (life.nextEventAt <= context.now) {
    const at = Math.max(life.nextEventAt, life.updatedAt);
    const current = life.current;
    const transition = current.moment >= 0 && (at >= current.endsAt || (current.kind === 'sleep') !== isSleeping(context.persona, at));
    const count = transition ? 2 : 1;
    if (experiences.length + count > MAX_EXPERIENCES - 1) {
      experiences.push(recover(life, context, context.now, '本轮已达到生活事件补算上限，余下间隔不逐项编造', false));
      break;
    }
    life.drives = evolveDrives(life.drives, at - life.updatedAt, current.kind === 'sleep', context);
    life.updatedAt = at;
    if (current.moment < 0) {
      current.moment = 0;
      experiences.push(started(current, at));
    } else if (transition) {
      const interrupted = current.kind !== 'sleep' && at < current.endsAt;
      experiences.push(experience(current, interrupted ? 'activity_interrupted' : 'activity_completed', at, current.kind === 'sleep' ? '醒来' : interrupted ? '到了休息时间，先停下来' : `结束这一段：${current.title}`, current.kind === 'sleep' ? '睡眠时段结束，重新感知身边的生活。' : interrupted ? '把手头的活动暂时放下，进入自己的睡眠时段。' : '暂时收起这一段活动，留下其中的想法和感受，准备换一件事。', 'simulated_life', 0.2, { valence: 0.003, arousal: current.kind === 'sleep' ? 0.008 : -0.003 }));
      begin(life, context, at);
      experiences.push(started(life.current, at));
    } else if (current.kind === 'sleep') {
      const nightId = night(context.persona, at);
      if (life.lastDreamNight !== nightId) {
        const event = dream(life, context, at);
        experiences.push(event);
        life.lastDreamNight = nightId;
        life.drives.shareDesire = clamp(life.drives.shareDesire + 0.055 * socialFactor(context));
        life.drives.curiosity = clamp(life.drives.curiosity + 0.025);
      }
      current.moment++;
      current.nextMomentAt = current.endsAt;
    } else {
      const index = (Math.floor(unit(`${current.id}|template`) * MOMENTS[current.kind].length) + current.moment) % MOMENTS[current.kind].length;
      const salience = 0.24 + unit(`${current.id}|salience|${current.moment}`) * 0.36;
      const event = experience(current, 'small_event', at, pick(['一件小事', '片刻的变化', '注意到一点细节'], `${current.id}|title|${current.moment}`), `围绕「${current.detail}」，${MOMENTS[current.kind][index]}`, 'simulated_life', salience, { valence: (unit(`${current.id}|valence|${current.moment}`) - 0.42) * 0.04, arousal: (unit(`${current.id}|arousal|${current.moment}`) - 0.5) * 0.025 });
      experiences.push(event);
      life.drives.curiosity = clamp(life.drives.curiosity + salience * (current.kind === 'rest' ? -0.015 : 0.035));
      life.drives.shareDesire = clamp(life.drives.shareDesire + salience * 0.12 * socialFactor(context));
      if (current.kind === 'social') life.drives.socialNeed = clamp(life.drives.socialNeed + 0.025 * socialFactor(context));
      current.moment++;
      current.nextMomentAt = at + (10 + Math.floor(unit(`${current.id}|moment-${current.moment}`) * 16)) * MINUTE;
    }
    schedule(life, context.persona);
  }
  life.drives = evolveDrives(life.drives, context.now - life.updatedAt, life.current.kind === 'sleep', context);
  life.updatedAt = context.now;
  life.revision += Math.max(1, experiences.length);
  schedule(life, context.persona);
  return { life, experiences };
}

export function changeLifePlan(original: LifeState, change: LifePlanChange, sourceEventId: string, now: number, persona: Persona): LifeAdvanceResult {
  validNow(now);
  if (now < original.updatedAt) throw new Error('生活计划不能回写到过去');
  if (!sourceEventId || typeof sourceEventId !== 'string') throw new Error('生活计划需要来源事件');
  if (original.influence?.sourceEventId === sourceEventId) return { life: structuredClone(original), experiences: [] };
  if (!change || !['after_current', 'switch_now'].includes(change.mode) || !Array.isArray(change.activities) || change.activities.length < 1 || change.activities.length > 4 || Object.keys(change).some(key => !['mode', 'activities', 'reason'].includes(key))) throw new Error('生活计划变更需要 1–4 项合法活动');
  const reason = planText(change.reason, 500);
  const plans = change.activities.map(safePlan);
  const life = structuredClone(original);
  const experiences: LifeExperience[] = [];
  life.planned = plans;
  life.influence = { sourceEventId, reason, at: now };
  if (change.mode === 'switch_now' && plans.length && life.current.kind !== 'sleep' && !isSleeping(persona, now)) {
    const previous = life.current;
    const interrupted = experience(previous, 'activity_interrupted', now, '重新安排接下来的时间', `因「${life.influence.reason}」，先停下「${previous.title}」。`);
    interrupted.causedByEventId = sourceEventId;
    experiences.push(interrupted);
    life.current = activity(previous.id, persona, now, life.planned.shift(), life.lastDreamNight, sourceEventId);
    experiences.push(started(life.current, now));
    life.updatedAt = now;
  }
  life.revision++;
  schedule(life, persona);
  return { life, experiences };
}
