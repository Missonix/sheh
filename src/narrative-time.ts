import type { CharacterTurn, NarrativeMind, NovelEntry } from './narrative-types.ts';

/** Observation delivery is not a historical replay. Old scenes remain in the ledger. */
export const PERCEPTION_MAX_AGE_MS = 30 * 60_000;
/** A generation cannot refresh a stale scene merely by completing successfully. */
export const NARRATION_MAX_AGE_MS = PERCEPTION_MAX_AGE_MS;

/** at remains ledger append time. Only host-written provenance can anchor a scene. */
export function narrativeSceneAt(entry: Pick<NovelEntry,'at'|'details'>): number {
  const timing=entry.details?.temporal as {version?:unknown;sceneAt?:unknown;recordedAt?:unknown}|undefined;
  if(timing?.version===1&&Number.isSafeInteger(timing.sceneAt)&&Number(timing.sceneAt)>=0&&timing.recordedAt===entry.at&&Number(timing.sceneAt)<=entry.at)return Number(timing.sceneAt);
  // Legacy perception already retained the original source's append time. Do not
  // infer an occurrence time from arbitrary prose or a migrated clock estimate.
  const originalAt=entry.details?.originalAt;
  return Number.isSafeInteger(originalAt)&&Number(originalAt)>=0&&Number(originalAt)<=entry.at?Number(originalAt):entry.at;
}
const MIND_REVALIDATION_MS = 6 * 60 * 60_000;
export const MIND_FIELDS = ['focus', 'intentions', 'location'] as const;
export type MindField = typeof MIND_FIELDS[number];
export interface NarrativeClock {
  now: number; timezone: string; localDateTime: string; localDate: string;
  weekday: string; dayPeriod: '凌晨'|'早晨'|'上午'|'中午'|'下午'|'傍晚'|'夜晚';
}
export interface TemporalReference {
  originalAt: number|null; originalLocalTime: string|null; ageMinutes: number|null;
  status: 'current'|'historical'|'unknown';
}
export interface NarrativeTimeContext {
  clock: NarrativeClock;
  lastScene: TemporalReference;
  lastExternalScene: TemporalReference;
  requiresSceneRevalidation: boolean;
  mind: Record<MindField,TemporalReference>;
  continuity?: TemporalReference;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
export function narrativeClock(timezone: string, now: number): NarrativeClock {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, year:'numeric', month:'2-digit', day:'2-digit', weekday:'long', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' });
    formatters.set(timezone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(now).map(part=>[part.type,part.value]));
  const hour = Number(parts.hour);
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const dayPeriod = hour < 5 ? '凌晨' : hour < 9 ? '早晨' : hour < 12 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 20 ? '傍晚' : '夜晚';
  return {now,timezone,localDate,localDateTime:`${localDate} ${parts.hour}:${parts.minute}:${parts.second}`,weekday:parts.weekday!,dayPeriod};
}

export function isFreshPerceptionSource(at: number, now: number): boolean {
  return Number.isSafeInteger(at) && at >= 0 && now >= at && now - at <= PERCEPTION_MAX_AGE_MS;
}

/** A freshness hint is not a claim that the character moved or a new event occurred. */
export function temporalReference(at: number|null|undefined, now: number, timezone: string, maximumAge = MIND_REVALIDATION_MS): TemporalReference {
  if (!Number.isSafeInteger(at) || (at as number) < 0 || (at as number) > now) return {originalAt:null,originalLocalTime:null,ageMinutes:null,status:'unknown'};
  const previous=narrativeClock(timezone,at as number),current=narrativeClock(timezone,now);
  const crossedDate=previous.localDate!==current.localDate;
  const day=(clock:NarrativeClock)=>!['凌晨','夜晚'].includes(clock.dayPeriod);
  const crossedNight=day(previous)!==day(current);
  return {originalAt:at as number,originalLocalTime:`${previous.localDateTime} ${previous.weekday} ${previous.dayPeriod}`,ageMinutes:Math.round((now-(at as number))/6000)/10,
    status:now-(at as number)>maximumAge||crossedDate||crossedNight?'historical':'current'};
}

/** Generic updatedAt denotes a thought turn; it must never refresh unchanged scene fields. */
export function updateNarrativeMind(mind: NarrativeMind, psychology: CharacterTurn['psychology'], at: number): NarrativeMind {
  const next=structuredClone(mind);
  next.confirmedAt={focus:mind.confirmedAt?.focus??null,intentions:mind.confirmedAt?.intentions??null,location:mind.confirmedAt?.location??null};
  for(const field of MIND_FIELDS){
    const value=psychology[field];
    if(value===undefined||(JSON.stringify(value)===JSON.stringify(mind[field])&&!psychology.confirmFields?.includes(field)))continue;
    if(field==='intentions')next.intentions=[...(value as string[])];
    else next[field]=value as string;
    next.confirmedAt[field]=at;
  }
  next.updatedAt=at;
  return next;
}

export function narrativeTimeContext(timezone:string,now:number,mind:NarrativeMind,lastSceneAt:number|null,lastExternalAt:number|null,continuityAt?:number|null):NarrativeTimeContext {
  const lastScene=temporalReference(lastSceneAt,now,timezone);
  const lastExternalScene=temporalReference(lastExternalAt,now,timezone);
  const fields=Object.fromEntries(MIND_FIELDS.map(field=>[field,temporalReference(mind.confirmedAt?.[field],now,timezone)])) as Record<MindField,TemporalReference>;
  return {clock:narrativeClock(timezone,now),lastScene,lastExternalScene,
    requiresSceneRevalidation:lastScene.status!=='current'||fields.location.status!=='current',mind:fields,
    ...(continuityAt!==undefined?{continuity:temporalReference(continuityAt,now,timezone)}:{})};
}
