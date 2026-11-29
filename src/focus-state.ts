import type { Store } from './store.ts';
import type { Observation } from './types.ts';
import { createHash } from 'node:crypto';
import { canAttend, sleepSnapshot } from './sleep-state.ts';

export interface PhoneAttentionUpdate { mode:'conversation'|'focused'; activity?:string; minutes?:number }
export interface PhoneAttentionState { revision:number; mode:'conversation'|'focused'; activity?:string; startedAt:number; until?:number; sourceId:string }
export interface PhoneAttentionContext { mode:'conversation'|'focused'; activity?:string; until?:number; remainingMinutes?:number; endedAt?:number }

export function validatePhoneAttention(value:unknown):PhoneAttentionUpdate {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['mode','activity','minutes'].includes(key)))throw new Error('phoneAttention must contain only mode, activity and minutes');
  const input=value as Record<string,unknown>;
  if(input.mode==='conversation'){
    if(input.activity!==undefined||input.minutes!==undefined)throw new Error('Conversation attention has no activity or duration');
    return {mode:'conversation'};
  }
  if(input.mode!=='focused'||typeof input.activity!=='string'||!input.activity.trim()||input.activity.length>600||input.activity.includes('\0'))throw new Error('Focused attention requires a concrete activity');
  if(typeof input.minutes!=='number'||!Number.isFinite(input.minutes)||input.minutes<1||input.minutes>240)throw new Error('Focused attention must last between 1 and 240 minutes');
  return {mode:'focused',activity:input.activity,minutes:input.minutes};
}
export function phoneAttentionState(store:Store):PhoneAttentionState|undefined {return store.get<PhoneAttentionState>('phone_attention_state_v1');}
export function phoneAttentionContext(store:Store,now:number):PhoneAttentionContext {
  const state=phoneAttentionState(store);
  if(state?.mode==='focused'&&state.until!==undefined&&state.until>now)return {mode:'focused',activity:state.activity,until:state.until,remainingMinutes:Math.max(0,(state.until-now)/60_000)};
  return {mode:'conversation',...(state?.mode==='focused'&&state.until!==undefined?{endedAt:state.until}:{})};
}
export function focusBoundaryToken(store:Store,now:number):string {
  const state=phoneAttentionState(store);return `${state?.revision??0}:${phoneAttentionContext(store,now).mode}:${store.get<number>(REVIEW_RETIRED)??0}`;
}

interface FocusReview {revision:number;token:string}
const REVIEW_RETIRED='phone_focus_review_retired_revision';
function focusReviewToken(store:Store,state:PhoneAttentionState):string {
  return createHash('sha256').update(JSON.stringify([state.revision,state.sourceId,state.startedAt,state.until,
    store.get<number>('narrative_context_cutoff')??0])).digest('hex');
}
function focusReviewKey(state:PhoneAttentionState):string {return `phone-focus-review:${state.revision}:${state.sourceId}`;}
function reviewableFocus(store:Store,now:number):PhoneAttentionState|undefined {
  const state=phoneAttentionState(store);
  if(!state||state.mode!=='focused'||!Number.isSafeInteger(state.revision)||!Number.isSafeInteger(state.until)||
    !state.sourceId||state.until!>now||state.revision<=(store.get<number>(REVIEW_RETIRED)??0))return;
  return state;
}
/** A chosen period ending is a chance to reconsider, never evidence that its
 * activity succeeded. No inbox content or notification is acquired here. */
export function queueFocusReview(store:Store,now:number):string|undefined {
  if(store.config.paused||!canAttend(store,now)||sleepSnapshot(store,now).stage!=='awake')return;
  const state=reviewableFocus(store,now);if(!state)return;
  const key=focusReviewKey(state),prior=store.db.prepare('SELECT id,status FROM events WHERE dedup=?').get(key) as {id:string;status:string}|undefined;
  if(prior)return ['pending','running'].includes(prior.status)?prior.id:undefined;
  // Successful foreground turns already started with the expired attention
  // context. Old installations need no retrospective extra review for those.
  if(store.db.prepare(`SELECT 1 FROM runs r JOIN events e ON e.id=r.event_id
    WHERE r.status='completed' AND r.purpose='character' AND r.started_at>=? AND r.finished_at<=? AND e.kind<>'dream' LIMIT 1`).get(state.until!,now))return;
  // Let an actual natural wake reconsider both things once. If it fails this
  // condition remains pending; if it succeeds the completed-turn check applies.
  if(store.db.prepare("SELECT 1 FROM events WHERE kind='wake' AND status IN ('pending','running') AND json_type(body,'$.restPeriodId')='text' AND due_at<=? LIMIT 1").get(now))return;
  const focusReview:FocusReview={revision:state.revision,token:focusReviewToken(store,state)};
  return store.enqueue('wake',{reason:'原先留给专注活动的这段时间到了，可以停下来重新决定接下来做什么；这并不说明活动已经完成，也没有新增外界反馈。',focusReview},key,now).eventId;
}
export function focusReviewStatus(store:Store,trigger:Observation,now:number):'none'|'ready'|'waiting'|'obsolete' {
  if(trigger.kind!=='wake'||!Object.hasOwn(trigger.body,'focusReview'))return'none';
  const state=reviewableFocus(store,now),supplied=trigger.body.focusReview as FocusReview|undefined;
  if(!state||!supplied||supplied.revision!==state.revision||supplied.token!==focusReviewToken(store,state))return'obsolete';
  const row=store.db.prepare("SELECT body,status,dedup,created_at FROM events WHERE id=? AND kind='wake'").get(trigger.id) as {body:string;status:string;dedup:string;created_at:number}|undefined;
  if(!row||!['pending','running'].includes(row.status)||row.dedup!==focusReviewKey(state)||row.created_at<state.until!||row.created_at>now)return'obsolete';
  const saved=JSON.parse(row.body).focusReview as FocusReview|undefined;
  if(!saved||saved.revision!==supplied.revision||saved.token!==supplied.token)return'obsolete';
  return !store.config.paused&&canAttend(store,now)&&sleepSnapshot(store,now).stage==='awake'?'ready':'waiting';
}
/** Clearing the context retires this opportunity, preserving its historical
 * focus choice without replaying that old activity after a reset. */
export function retireFocusReview(store:Store,reason:string):void {
  const state=phoneAttentionState(store);if(!state)return;
  store.set(REVIEW_RETIRED,Math.max(store.get<number>(REVIEW_RETIRED)??0,state.revision));
  store.db.prepare("UPDATE events SET status='superseded',error=? WHERE kind='wake' AND json_type(body,'$.focusReview')='object' AND status IN ('pending','running','failed')").run(reason);
}

/** Caller owns the turn transaction. Replayed decisions cannot prolong a focus period. */
export function commitPhoneAttention(store:Store,value:PhoneAttentionUpdate,now:number,sourceId:string):PhoneAttentionState {
  const update=validatePhoneAttention(value),key=`phone-attention-commit:${sourceId}`;
  const prior=store.get<{input:string;state:PhoneAttentionState}>(key),input=JSON.stringify(update);
  if(prior){if(prior.input!==input)throw new Error('Phone attention already committed differently');return prior.state;}
  if(!Number.isSafeInteger(now)||now<0||!sourceId)throw new Error('Phone attention requires a valid time and source');
  const state:PhoneAttentionState={revision:(phoneAttentionState(store)?.revision??0)+1,mode:update.mode,startedAt:now,sourceId,
    ...(update.mode==='focused'?{activity:update.activity!,until:now+Math.round(update.minutes!*60_000)}:{})};
  if(state.until!==undefined&&!Number.isSafeInteger(state.until))throw new Error('Focused attention end time is out of range');
  store.set('phone_attention_state_v1',state);store.set(key,{input,state});
  store.db.prepare("UPDATE events SET status='superseded',error='专注安排已经更新，旧的到期回顾不再适用' WHERE kind='wake' AND json_type(body,'$.focusReview')='object' AND status IN ('pending','running','failed')").run();
  // Explicitly putting the phone aside changes only future perception, never read receipts.
  store.set('phone_attention_until',update.mode==='focused'?0:now+5*60_000);
  if(state.until!==undefined)store.set('next_wake_at',Math.min(store.get<number>('next_wake_at')??state.until,state.until));
  return state;
}

/** One foreground cue per explicit focus decision; later cues remain auditable without a call each. */
export function claimFocusedNotification(store:Store,now:number,eventId:string):boolean {
  const state=phoneAttentionState(store);if(!state||phoneAttentionContext(store,now).mode!=='focused')return true;
  const key=`phone-focus-notification:${state.revision}`;
  if(store.get(key))return false;
  store.set(key,{eventId,at:now});return true;
}
