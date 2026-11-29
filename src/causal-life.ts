import { createHash } from 'node:crypto';
import { isSleeping } from './domain.ts';
import type { Persona } from './types.ts';
import type { LifeActivity, LifeActivityKind, LifeActivityPlan, LifeAdvanceContext, LifeAdvanceResult, LifeDrives, LifeExperience, LifePlanChange, LifeState } from './life-types.ts';
import type { WorldEvent } from './world-types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_CLOCK_GAP = 6 * HOUR;
const KINDS: LifeActivityKind[] = ['rest', 'meal', 'walk', 'creative_work', 'reading', 'chores', 'social'];
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const id = (seed: string) => createHash('sha256').update(seed).digest('hex').slice(0, 24);
function time(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0 || now > 8.64e15) throw new Error('生活时钟必须是有效的毫秒时间戳');
}
function boundary(persona: Persona, now: number, sleeping: boolean): number {
  let previous = now;
  for (let at = Math.floor(now / MINUTE) * MINUTE + MINUTE; at <= now + 49 * HOUR; at += 30 * MINUTE) {
    if (isSleeping(persona, at) === sleeping) {
      for (let minute = Math.floor(previous / MINUTE) * MINUTE + MINUTE; minute <= at; minute += MINUTE) {
        if (isSleeping(persona, minute) === sleeping) return minute;
      }
    }
    previous = at;
  }
  throw new Error('无法确定下一次作息变化');
}
function equilibrium(persona: Persona): LifeDrives {
  const reserved = /慢热|克制|内向|独处|谨慎/.test(persona.personality.join(' '));
  const curious = /好奇|探索|学习|留意|创作/.test([...persona.personality, ...persona.desires].join(' '));
  return { curiosity: curious ? 0.56 : 0.44, shareDesire: reserved ? 0.16 : 0.24, socialNeed: reserved ? 0.4 : 0.6 };
}
function evolve(drives: LifeDrives, elapsed: number, persona: Persona): LifeDrives {
  const target = equilibrium(persona), hours = Math.max(0, elapsed) / HOUR;
  const toward = (value: number, desired: number, period: number) => clamp(desired + (clamp(value) - desired) * Math.exp(-hours / period));
  return {
    curiosity: toward(drives.curiosity, target.curiosity, 18),
    shareDesire: toward(drives.shareDesire, target.shareDesire, 8),
    // Merely resting or thinking about relationships does not satisfy a need for interaction.
    socialNeed: toward(drives.socialNeed, Math.max(clamp(drives.socialNeed), target.socialNeed), 6),
  };
}
function idle(instanceId: string, now: number): LifeActivity {
  return { id: `causal-idle-${id(`${instanceId}|${now}`)}`, kind: 'rest', status: 'idle', title: '待安排',
    detail: '等待根据当前目标和已发生的事情安排下一步。', durationMinutes: 0, startedAt: now, endsAt: now, nextMomentAt: now + MINUTE, moment: 0 };
}
function sleeping(instanceId: string, persona: Persona, now: number): LifeActivity {
  const endsAt = boundary(persona, now, false);
  return { id: `causal-sleep-${id(`${instanceId}|${now}`)}`, kind: 'sleep', status: 'sleeping', title: '睡眠',
    detail: '当前处于设定的睡眠时段；未完成的安排仍保留。', durationMinutes: (endsAt - now) / MINUTE, startedAt: now, endsAt, nextMomentAt: endsAt, moment: 0 };
}
function schedulerEvent(activity: LifeActivity, kind: LifeExperience['kind'], at: number, title: string, detail: string, cause?: string): LifeExperience {
  return { id: `causal-event-${id(`${activity.id}|${kind}|${title}|${at}|${cause ?? ''}`)}`, activityId: activity.id, activityKind: activity.kind,
    kind, at, title, detail, source: 'runtime_recovery', salience: 0.08, emotionDelta: { valence: 0, arousal: 0 },
    ...(cause || activity.causedByEventId ? { causedByEventId: cause || activity.causedByEventId } : {}),
    ...(activity.goalIds?.length ? { goalIds: [...activity.goalIds] } : {}) };
}
function reschedule(life: LifeState, persona: Persona, now: number): void {
  const current = life.current;
  if (current.status === 'sleeping') {
    current.endsAt = boundary(persona, now, false);
    current.nextMomentAt = current.endsAt;
    life.nextEventAt = current.endsAt;
  } else {
    const sleepAt = boundary(persona, now, true);
    life.nextEventAt = Math.min(now + MINUTE, sleepAt, current.status === 'active' ? current.endsAt : Infinity);
    current.nextMomentAt = current.status === 'active' ? current.endsAt : life.nextEventAt;
  }
}
function startNext(life: LifeState, context: LifeAdvanceContext, now: number, experiences: LifeExperience[]): void {
  const plan = life.planned.shift();
  if (!plan) { life.current = idle(context.instanceId, now); return; }
  life.current = { ...structuredClone(plan), id: `causal-activity-${id(`${context.instanceId}|${now}|${plan.kind}|${plan.title}|${life.influence?.sourceEventId ?? ''}`)}`,
    status: 'active', startedAt: now, endsAt: now + plan.durationMinutes * MINUTE, nextMomentAt: now + plan.durationMinutes * MINUTE,
    moment: 0, ...(life.influence?.sourceEventId ? { causedByEventId: life.influence.sourceEventId } : {}) };
  experiences.push(schedulerEvent(life.current, 'activity_started', now, `开始：${plan.title}`, '开始执行已接受的安排；其结果仍须由后续事实确认。'));
}
function enterSleep(life: LifeState, context: LifeAdvanceContext, now: number, experiences: LifeExperience[]): void {
  const previous = life.current;
  if (previous.status === 'active' || previous.status === 'awaiting_outcome') {
    life.planned.unshift({ kind: previous.kind as LifeActivityKind, title: previous.title, detail: previous.detail,
      durationMinutes: Math.max(1, Math.ceil((previous.endsAt - now) / MINUTE)),
      ...(previous.goalIds ? { goalIds: [...previous.goalIds] } : {}), ...(previous.successCriteria ? { successCriteria: previous.successCriteria } : {}) });
    experiences.push(schedulerEvent(previous, 'activity_interrupted', now, '因睡眠暂停当前安排', '暂停尚未确认结果的安排，保留目标和后续时间；没有将活动或目标认定为完成。'));
  }
  life.current = sleeping(context.instanceId, context.persona, now);
  experiences.push(schedulerEvent(life.current, 'activity_started', now, '进入睡眠时段', '按设定作息暂停日间安排；此记录不描述梦境或其他未观察到的经历。'));
}
function wake(life: LifeState, context: LifeAdvanceContext, now: number, experiences: LifeExperience[]): void {
  experiences.push(schedulerEvent(life.current, 'recovery', now, '结束睡眠时段', '作息已经进入清醒时段，继续保留的安排或等待新计划。'));
  startNext(life, context, now, experiences);
}
function awaitOutcome(life: LifeState, now: number, experiences: LifeExperience[]): void {
  if (life.current.status !== 'active') return;
  life.current.status = 'awaiting_outcome';
  experiences.push(schedulerEvent(life.current, 'recovery', now, '等待活动结果', '为这项活动安排的时间已到；耗时结束不代表已经完成，仍等待世界事件确认结果。'));
}
function repairAtNow(life: LifeState, context: LifeAdvanceContext, experiences: LifeExperience[]): void {
  const now = context.now, shouldSleep = isSleeping(context.persona, now);
  if (shouldSleep && life.current.status !== 'sleeping') enterSleep(life, context, now, experiences);
  else if (!shouldSleep && life.current.status === 'sleeping') wake(life, context, now, experiences);
  else if (!shouldSleep && life.current.status === 'active' && life.current.endsAt <= now) awaitOutcome(life, now, experiences);
  if (!shouldSleep && life.current.status === 'idle' && life.planned.length) startNext(life, context, now, experiences);
}

export function createCausalLifeState(instanceId: string, persona: Persona, now: number): LifeState {
  time(now);
  if (!instanceId) throw new Error('生活状态需要实例 ID');
  const life: LifeState = { schemaVersion: 2, revision: 0, updatedAt: now, nextEventAt: now + MINUTE,
    current: isSleeping(persona, now) ? sleeping(instanceId, persona, now) : idle(instanceId, now), planned: [], drives: equilibrium(persona) };
  reschedule(life, persona, now);
  return life;
}

/** Retain old observations in storage; only the current runtime representation is upgraded. */
export function migrateCausalLife(original: LifeState, context: LifeAdvanceContext): LifeState {
  time(context.now);
  const life = structuredClone(original);
  if (life.schemaVersion === 2) return life;
  life.schemaVersion = 2;
  if (life.current.kind === 'sleep') life.current.status = 'sleeping';
  else if (life.current.causedByEventId) life.current.status = life.current.endsAt <= life.updatedAt ? 'awaiting_outcome' : 'active';
  else { life.current = idle(context.instanceId, context.now); life.updatedAt = context.now; }
  life.revision++;
  life.nextEventAt = context.now;
  return life;
}

/** Advance scheduler state only. Fictional experiences and outcomes come from a separate world generator. */
export function advanceCausalLife(original: LifeState, context: LifeAdvanceContext): LifeAdvanceResult {
  time(context.now);
  if (context.now < original.updatedAt) return { life: structuredClone(original), experiences: [] };
  const life = migrateCausalLife(original, context), experiences: LifeExperience[] = [];
  const elapsed = context.now - life.updatedAt;
  life.drives = evolve(life.drives, elapsed, context.persona);
  const outOfPhase = (life.current.status === 'sleeping') !== isSleeping(context.persona, life.updatedAt);
  if (elapsed > MAX_CLOCK_GAP || outOfPhase) {
    experiences.push(schedulerEvent(life.current, 'recovery', context.now, '恢复生活时钟',
      `从 ${new Date(life.updatedAt).toISOString()} 恢复到 ${new Date(context.now).toISOString()}；不补造间隔中的世界经历、工具操作或社交结果。`));
    repairAtNow(life, context, experiences);
  } else {
    let cursor = life.updatedAt;
    while (true) {
      const current = life.current;
      const next = current.status === 'sleeping' ? boundary(context.persona, cursor, false)
        : Math.min(boundary(context.persona, cursor, true), current.status === 'active' ? Math.max(cursor, current.endsAt) : Infinity);
      if (next > context.now) break;
      if (current.status === 'sleeping') wake(life, context, next, experiences);
      else if (isSleeping(context.persona, next)) enterSleep(life, context, next, experiences);
      else awaitOutcome(life, next, experiences);
      cursor = next;
    }
    if (life.current.status === 'idle' && life.planned.length && !isSleeping(context.persona, context.now)) startNext(life, context, context.now, experiences);
  }
  life.updatedAt = context.now;
  life.revision += experiences.length;
  reschedule(life, context.persona, context.now);
  return { life, experiences };
}

function plans(change: LifePlanChange): LifeActivityPlan[] {
  if (!change || !['after_current', 'switch_now'].includes(change.mode) || !Array.isArray(change.activities) || !change.activities.length || typeof change.reason !== 'string' || !change.reason.trim()) throw new Error('需要明确的计划及变更原因');
  return change.activities.map(plan => {
    if (!KINDS.includes(plan.kind) || typeof plan.title !== 'string' || !plan.title.trim() || typeof plan.detail !== 'string' || !plan.detail.trim()
      || !Number.isSafeInteger(plan.durationMinutes) || plan.durationMinutes <= 0) throw new Error('活动需要合法类型、内容及正整数分钟');
    return structuredClone(plan);
  });
}
export function changeCausalLifePlan(original: LifeState, change: LifePlanChange, context: LifeAdvanceContext, sourceEventId: string): LifeAdvanceResult {
  if (!sourceEventId) throw new Error('活动计划需要来源事件');
  if (context.now < original.updatedAt) throw new Error('活动计划不能回写到过去');
  const result = advanceCausalLife(original, context), life = result.life;
  if (life.influence?.sourceEventId === sourceEventId) return result;
  const selected = plans(change);
  if (selected.some(plan => !Number.isSafeInteger(context.now + plan.durationMinutes * MINUTE) || context.now + plan.durationMinutes * MINUTE > 8.64e15)) throw new Error('活动时间超出有效范围');
  life.planned = selected;
  life.influence = { sourceEventId, reason: change.reason, at: context.now };
  if (life.current.status !== 'sleeping' && !isSleeping(context.persona, context.now)) {
    if (change.mode === 'switch_now' && life.current.status !== 'idle') {
      result.experiences.push(schedulerEvent(life.current, 'activity_interrupted', context.now, '重新安排当前活动', `因「${change.reason}」中断原安排；未认定其完成。`, sourceEventId));
      life.current = idle(context.instanceId, context.now);
    }
    if (life.current.status === 'idle') startNext(life, context, context.now, result.experiences);
  }
  life.revision++;
  reschedule(life, context.persona, context.now);
  return result;
}

export function resolveCausalActivity(original: LifeState, worldEvent: WorldEvent, context: LifeAdvanceContext): LifeAdvanceResult {
  time(context.now);
  if (worldEvent.kind !== 'activity_outcome' || worldEvent.activityId !== original.current.id
    || !['active', 'awaiting_outcome'].includes(original.current.status ?? '')) return { life: structuredClone(original), experiences: [] };
  time(worldEvent.at);
  if (worldEvent.at > context.now || worldEvent.at < original.current.startedAt) throw new Error('活动结果必须来自当前活动开始后已发生的世界事件');
  if (!worldEvent.id || !['succeeded', 'partial', 'setback'].includes(worldEvent.outcome ?? '')) throw new Error('活动结果必须有明确的事件 ID 和结果状态');
  if (context.now < original.updatedAt) throw new Error('活动结果不能回写到过去');
  const result = advanceCausalLife(original, context), life = result.life;
  if (life.current.id !== worldEvent.activityId || life.current.status === 'sleeping') return result;
  const current = life.current;
  result.experiences.push({ id: worldEvent.id, activityId: current.id, activityKind: current.kind, kind: 'activity_outcome', at: worldEvent.at,
    title: worldEvent.title, detail: worldEvent.detail, source: 'world_generation', salience: 0.6, emotionDelta: { valence: 0, arousal: 0 },
    causes: [...new Set(worldEvent.causes.filter(cause => cause !== worldEvent.id))], outcome: worldEvent.outcome,
    ...(current.goalIds ? { goalIds: [...current.goalIds] } : {}), ...(current.causedByEventId ? { causedByEventId: current.causedByEventId } : {}) });
  startNext(life, context, context.now, result.experiences);
  life.updatedAt = context.now;
  life.revision++;
  reschedule(life, context.persona, context.now);
  return result;
}
