import {browsingReviewStatus} from './online-browsing.ts';
import { connectionReviewStatus } from './connection-plan.ts';
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Observation } from './types.ts';
import type { CharacterContext, CharacterTurn, NovelEntry } from './narrative-types.ts';
import { REFLECTION_TARGETS, type ConversationContext, type ConversationDecision, type ConversationEpisode, type ReflectionScope, type WorldWait, type NextWakeOrigin } from './conversation-types.ts';
import { messageIsRead } from './message-awareness.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { isTemporallyTrusted } from './narrative-temporal-store.ts';
import { memorySourceIsRevoked } from './memory-lifecycle.ts';
import { attentionBuffer } from './activity-attention.ts';
import { perceptionConnectsToSources } from './action-outcomes.ts';
import { focusReviewStatus, retireFocusReview } from './focus-state.ts';

export type { NextWakeOrigin } from './conversation-types.ts';

export function initializeConversationStorage(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS conversation_episodes (
    id TEXT PRIMARY KEY, root_event_id TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS conversation_steps (
    run_id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES conversation_episodes(id), event_id TEXT NOT NULL,
    step INTEGER NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(episode_id,step)
  ); CREATE INDEX IF NOT EXISTS conversation_event ON conversation_steps(event_id);
  CREATE INDEX IF NOT EXISTS conversation_root ON conversation_episodes(root_event_id);`);
}
export function conversationEnabled(store: Store): boolean {
  return store.config.lifeEngine === 'narrative' && store.config.lifeEnabled !== false && store.config.conversation?.enabled !== false;
}
export function conversationLimit(store: Store): number {
  const n = store.config.conversation?.maxAutomaticSteps;
  return Number.isSafeInteger(n) && n! >= 1 && n! <= 64 ? n! : 8;
}
export function inboundRevision(store: Store): number { return store.get<number>('conversation_inbound_revision') ?? 0; }
function save(store: Store, episode: ConversationEpisode): void {
  store.db.prepare(`INSERT INTO conversation_episodes VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,body=excluded.body`)
    .run(episode.id, episode.rootEventId, episode.status, episode.updatedAt, JSON.stringify(episode));
  store.set('conversation_current_id', episode.id);
}
export function currentConversation(store: Store): ConversationEpisode | null {
  const id = store.get<string>('conversation_current_id');
  const row = id ? store.db.prepare('SELECT body FROM conversation_episodes WHERE id=?').get(id) as {body:string}|undefined : undefined;
  return row ? JSON.parse(row.body) : null;
}
function episodeById(store:Store,id:string):ConversationEpisode|null {
  const row=store.db.prepare('SELECT body FROM conversation_episodes WHERE id=?').get(id) as {body:string}|undefined;
  return row?JSON.parse(row.body):null;
}
function ledgerEntry(store:Store,id:string,now:number):NovelEntry|undefined {
  const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as {seq:number;body:string}|undefined;
  if(!row||row.seq<=(store.get<number>('narrative_context_cutoff')??0)||!isTemporallyTrusted(store,id)||memorySourceIsRevoked(store,id))return;
  const entry={...JSON.parse(row.body),seq:row.seq} as NovelEntry;
  return entry.at<=now?entry:undefined;
}
/** Return actual feedback, never an omniscient settlement or an elapsed timer.
 * A partial result is enough to think again without claiming the rest is known. */
export function worldWaitProgress(store:Store,episode:ConversationEpisode,now:number,trigger?:Observation):{relatedPerceptionIds:string[];changed:boolean} {
  const wait=episode.worldWait;
  if(!wait?.anchors.length)return{relatedPerceptionIds:[],changed:false};
  const anchors=wait.anchors.filter(id=>!!resolveFullMemoryEvidence(store,id,now));
  if(!anchors.length)return{relatedPerceptionIds:[],changed:false};
  // When testing one observation, validate its persisted body and use only its
  // actual acquired entries; another unprocessed observation cannot unlock it.
  let ids:string[];const suppliedTexts=new Map<string,string>();
  if(trigger){
    if(trigger.kind!=='observation')return{relatedPerceptionIds:[],changed:false};
    const row=store.db.prepare("SELECT body,status FROM events WHERE id=? AND kind='observation'").get(trigger.id) as {body:string;status:string}|undefined;
    if(!row||['superseded','unperceived','unread'].includes(row.status))return{relatedPerceptionIds:[],changed:false};
    const body=JSON.parse(row.body),actual=Array.isArray(body.observations)?body.observations:[];
    const supplied=Array.isArray(trigger.body.observations)?trigger.body.observations:[];
    ids=actual.filter((item:any)=>typeof item?.id==='string'&&typeof item.text==='string'&&supplied.some((shown:any)=>shown?.id===item.id&&shown.text===item.text))
      .map((item:any)=>{suppliedTexts.set(item.id,item.text);return item.id;});
  }else ids=(store.db.prepare("SELECT id FROM narrative_entries WHERE kind='perception' AND seq>? AND occurred_at<=? ORDER BY seq").all(wait.afterSeq,now) as {id:string}[]).map(row=>row.id);
  const relatedPerceptionIds=ids.filter(id=>{
    const entry=ledgerEntry(store,id,now);
    return !!entry&&entry.kind==='perception'&&entry.seq>wait.afterSeq&&entry.at>=wait.startedAt&&entry.knownBy.includes('character')&&(!trigger||suppliedTexts.get(id)===entry.text)&&
      !!resolveFullMemoryEvidence(store,id,now)&&perceptionConnectsToSources(store,entry,anchors,now);
  });
  return{relatedPerceptionIds:[...new Set(relatedPerceptionIds)],changed:relatedPerceptionIds.length>0};
}
/** Bind timers only to a conversation actually committed by this same turn. */
export function conversationWakeOrigin(store:Store,runId:string):NextWakeOrigin {
  const row=store.db.prepare('SELECT episode_id FROM conversation_steps WHERE run_id=?').get(runId) as {episode_id:string}|undefined;
  const episode=row?episodeById(store,row.episode_id):null;
  return{runId,...(episode?.status==='wait_event'&&episode.waitingFor==='world'?{episodeId:episode.id,episodeRevision:episode.revision}:{})};
}
export type DependentThoughtStatus='independent'|'waiting'|'ready'|'obsolete';
/** Only ordinary owned continuations wait. This never locks all character work
 * merely because an old action remains unresolved elsewhere in the ledger. */
export function dependentThoughtStatus(store:Store,trigger:Observation,now:number,origin?:NextWakeOrigin):DependentThoughtStatus {
  const browsing=browsingReviewStatus(store,trigger,now);
  if(browsing!=='none')return browsing==='ready'?'independent':browsing;
  const connection=connectionReviewStatus(store,trigger,now);
  if(connection!=='none')return connection==='ready'?'independent':connection;
  const focus=focusReviewStatus(store,trigger,now);
  if(focus!=='none')return focus==='ready'?'independent':focus;
  if(!conversationEnabled(store)||!['wake','conversation'].includes(trigger.kind))return'independent';
  if(trigger.kind==='wake'&&(typeof trigger.body.restPeriodId==='string'||trigger.body.alarm===true||
    trigger.body.attentionReview===true&&attentionBuffer(store,now).entries.length>0))return'independent';
  const owner=origin??trigger.body.wakeOrigin as NextWakeOrigin|undefined;
  const legacy=!owner&&trigger.kind==='wake'?currentConversation(store):null;
  const legacyWait=legacy?.status==='wait_event'&&legacy.waitingFor==='world'?legacy:null;
  const id=trigger.kind==='conversation'?trigger.body.episodeId:owner?.episodeId??legacyWait?.id;
  const revision=trigger.kind==='conversation'?trigger.body.revision:owner?.episodeRevision??legacyWait?.revision;
  if(typeof id!=='string')return'independent';
  const episode=episodeById(store,id);
  if(!episode||currentConversation(store)?.id!==id||typeof revision!=='number'||episode.revision!==revision||['interrupted','cleared','finish'].includes(episode.status))return'obsolete';
  if(episode.status!=='wait_event'||episode.waitingFor!=='world')return'independent';
  // Deleted/cut-off evidence cannot indefinitely hold a new context hostage.
  if(episode.worldWait?.anchors.length&&!episode.worldWait.anchors.some(source=>!!resolveFullMemoryEvidence(store,source,now)))return'obsolete';
  return worldWaitProgress(store,episode,now).changed?'ready':'waiting';
}
export function shouldDeferDependentThought(store:Store,trigger:Observation,now:number,origin?:NextWakeOrigin):boolean {
  return dependentThoughtStatus(store,trigger,now,origin)==='waiting';
}
function committedWorldAnchors(store:Store,context:CharacterContext,runId:string,at:number):string[] {
  const rows=store.db.prepare("SELECT seq,body FROM narrative_entries WHERE author='character' AND source_event_id=? AND occurred_at=? ORDER BY seq").all(context.trigger.id,at) as {seq:number;body:string}[];
  return rows.map(row=>({...JSON.parse(row.body),seq:row.seq}) as NovelEntry).filter(entry=>entry.id.startsWith(`${runId}:`)&&
    (entry.kind==='embodied'&&entry.details?.disposition==='attempt'&&!!store.db.prepare('SELECT 1 FROM embodied_action_outcomes WHERE id=?').get(entry.id)||
    entry.kind==='speech'&&typeof entry.details?.to==='string'&&entry.details.to!=='user'&&entry.details.to!=='character')).map(entry=>entry.id);
}
function retireContinuations(store: Store, reason: string): void {
  store.db.prepare("UPDATE events SET status='superseded',error=? WHERE kind='conversation' AND status IN ('pending','running','failed')").run(reason);
}
/** Called inside the incoming message transaction, only after idempotency checks. */
export function interruptConversation(store: Store, now: number): void {
  store.set('conversation_inbound_revision', inboundRevision(store) + 1);
  retireContinuations(store, '新用户输入已到达，旧续想交由新回合重新考虑');
  const episode = currentConversation(store);
  if (episode && !['finish','cleared'].includes(episode.status)) {
    episode.revision++; episode.status = 'interrupted'; episode.nextAt = null; episode.updatedAt = now;
    save(store, episode);
  }
}
/** Existing audit remains, but no cleared draft can be used by a later character turn. */
export function clearConversation(store: Store, now: number, reason: string): void {
  retireContinuations(store, reason);
  retireFocusReview(store,reason);
  const episode = currentConversation(store);
  if (episode) { episode.revision++; episode.status='cleared'; episode.focus=''; episode.draft=''; episode.openPoints=[]; episode.nextAt=null; episode.updatedAt=now; save(store,episode); }
  store.set('conversation_current_id', null);
  // The next timer belongs to the newly cleared context. Already queued timers
  // retain their original ownership in their own bodies and stay obsolete.
  store.db.prepare("DELETE FROM meta WHERE key='next_wake_origin'").run();
}
export function prepareConversation(store: Store, trigger: Observation, now=trigger.createdAt): ConversationContext | undefined {
  if (!conversationEnabled(store)) return undefined;
  let episode = currentConversation(store);
  if (episode && ['finish','cleared'].includes(episode.status)) episode = null;
  // An unrelated life tick must not resume a draft waiting for the user or an event.
  const dependent=dependentThoughtStatus(store,trigger,now);
  const canUse = !episode || trigger.kind === 'user_message' || trigger.kind === 'conversation'
    || (episode.status === 'wait_event' && (episode.waitingFor === 'world' &&
      (['waiting','ready'].includes(dependent)||worldWaitProgress(store,episode,now,trigger).changed)
      || episode.waitingFor === 'tool' && trigger.kind === 'tool_result' && episode.waitingActionId === trigger.body.actionId));
  if (!canUse) episode = null;
  const newer = trigger.kind === 'user_message' ? (store.db.prepare(`SELECT e.id,e.created_at,json_extract(e.body,'$.text') AS text
    FROM events e WHERE e.kind='user_message' AND e.rowid>(SELECT rowid FROM events WHERE id=?) ORDER BY e.rowid`).all(trigger.id) as {id:string;created_at:number;text:string}[])
    .filter(input=>messageIsRead(store,input.id)&&!(trigger.body.readBatchEventIds as string[]|undefined)?.includes(input.id)) : [];
  // Never remove normal history to fit these control notices. Bound separately and report omission.
  const notices: ConversationContext['newerInputs'] = []; let bytes=0;
  for (const input of newer.slice().reverse()) { const size=Buffer.byteLength(input.text); if(bytes+size>24_000)break; bytes+=size; notices.unshift({eventId:input.id,at:input.created_at,text:input.text}); if(notices.length>=8)break; }
  return { enabled:true, inboundRevision:inboundRevision(store), episode:episode ? structuredClone(episode) : null,
    preferredScope:episode?.reflectionScope ?? 'normal', maxAutomaticSteps:conversationLimit(store), newerInputs:notices, newerInputCount:newer.length };
}
export function reconcileConversations(store: Store, now: number): void {
  if (!conversationEnabled(store)) { clearConversation(store,now,'连续交流已关闭'); return; }
  const episode=currentConversation(store);
  if (!episode || episode.status!=='continue') return;
  // No automatic stale monologue after a long outage; a real input can reconsider the saved draft.
  if (now-(episode.nextAt??episode.updatedAt)>30*60_000) {
    retireContinuations(store,'交流续想已过时，等待新输入重新判断'); episode.revision++;episode.status='deferred';episode.nextAt=null;save(store,episode);return;
  }
}
export function validContinuation(store: Store, trigger: Observation): boolean {
  if(trigger.kind!=='conversation')return true;
  const e=currentConversation(store);
  return conversationEnabled(store) && !!e && e.status==='continue' && e.id===trigger.body.episodeId && e.revision===trigger.body.revision && e.inboundRevision===inboundRevision(store);
}
export function conversationStale(store: Store, context: ConversationContext | undefined, trigger: Observation): boolean {
  if(!context)return false;
  if(!conversationEnabled(store)||inboundRevision(store)!==context.inboundRevision)return true;
  if(trigger.kind==='conversation'&&!validContinuation(store,trigger))return true;
  return !!context.episode && currentConversation(store)?.revision!==context.episode.revision;
}
export function validateConversation(value: unknown, context: CharacterContext, actions: CharacterTurn['actions']): ConversationDecision {
  if (!context.conversation?.enabled) throw new Error('conversation is unavailable while continuous conversation is disabled');
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new Error('conversation must be an object');
  const v={...value as Record<string,unknown>};
  if(Object.keys(v).some(k=>!['next','focus','openPoints','draft','reflectionScope','revisitAfterSeconds','waitingFor'].includes(k)))throw new Error('conversation contains an unknown field');
  // Structured-output models sometimes materialize unused optional fields as
  // null (or an empty enum). They carry no scheduling intent. Normalize only
  // absence; never discard an actual conflicting wait target or delay.
  for (const key of ['focus','openPoints','draft','reflectionScope','revisitAfterSeconds','waitingFor']) {
    if (v[key] === null) delete v[key];
  }
  for (const key of ['reflectionScope','waitingFor']) {
    if (typeof v[key] === 'string' && !(v[key] as string).trim()) delete v[key];
  }
  if(typeof v.next!=='string'||!['continue','wait_user','wait_event','finish'].includes(v.next))throw new Error('conversation.next must be continue, wait_user, wait_event or finish');
  const out:ConversationDecision={next:v.next as ConversationDecision['next']};
  for(const [key,max] of [['focus',300],['draft',6000]] as const)if(v[key]!==undefined){if(typeof v[key]!=='string'||v[key].length>max||v[key].includes('\0'))throw new Error(`conversation.${key} must be bounded text`);out[key]=v[key];}
  if(v.openPoints!==undefined){if(!Array.isArray(v.openPoints)||v.openPoints.length>6||v.openPoints.some(t=>typeof t!=='string'||!t.trim()||t.length>300||t.includes('\0')))throw new Error('conversation.openPoints must contain at most six short pending points');out.openPoints=v.openPoints as string[];}
  if(v.reflectionScope!==undefined){if(typeof v.reflectionScope!=='string'||!Object.hasOwn(REFLECTION_TARGETS,v.reflectionScope))throw new Error('reflectionScope must be brief, normal or extended');out.reflectionScope=v.reflectionScope as ReflectionScope;}
  if(v.revisitAfterSeconds!==undefined){if(out.next!=='continue'||typeof v.revisitAfterSeconds!=='number'||!Number.isFinite(v.revisitAfterSeconds)||v.revisitAfterSeconds<1||v.revisitAfterSeconds>1800)throw new Error('revisitAfterSeconds requires continue and 1–1800 seconds');out.revisitAfterSeconds=v.revisitAfterSeconds;}
  if(out.next==='continue'&&!out.openPoints?.length)throw new Error('continue requires a concrete unfinished openPoint; otherwise finish or wait');
  if(v.waitingFor!==undefined){if(out.next!=='wait_event'||typeof v.waitingFor!=='string'||!['tool','world'].includes(v.waitingFor))throw new Error('waitingFor requires wait_event with tool or world');out.waitingFor=v.waitingFor as 'tool'|'world';}
  if(out.next==='wait_event'&&!out.waitingFor)throw new Error('wait_event requires waitingFor tool or world');
  if(out.waitingFor==='tool'&&!actions.some(a=>a.kind==='tool'))throw new Error('waitingFor tool requires an actual tool action in this turn');
  if(out.next==='continue'&&actions.some(a=>a.kind==='rest'&&a.action==='sleep'))throw new Error('sleep cannot start a conversation continuation; wait_event or finish');
  return out;
}
/** Commit in the SAME transaction as messages, effects, narrative and event completion. */
export function commitConversation(store: Store, context: CharacterContext, turn: CharacterTurn, runId: string, at: number, actionId?: string) {
  const control=context.conversation;if(!control)return undefined;
  const prior=control.episode;
  const anchors=committedWorldAnchors(store,context,runId,at);
  const hasAttempt=anchors.some(id=>!!store.db.prepare('SELECT 1 FROM embodied_action_outcomes WHERE id=?').get(id));
  if(!turn.conversation&&!prior&&!hasAttempt)return {reflection:reflectionAudit(turn,control.preferredScope)};
  // An unfinished actual attempt does not become a successful action simply
  // because the model omitted optional conversation control. Explicit choices
  // (including finishing or doing something else) always take precedence.
  const decision:ConversationDecision=turn.conversation??(hasAttempt?{next:'wait_event',waitingFor:'world'}:{next:'finish'});
  // New input takes over the former episode. Keep separate roots for truthful per-input receipts.
  const newEpisode=context.trigger.kind==='user_message'||!prior;
  if(newEpisode){
    const old=currentConversation(store);
    if(old&&!['finish','cleared'].includes(old.status)){old.status='interrupted';old.nextAt=null;old.revision++;save(store,old);retireContinuations(store,'新交流已接管');}
  }
  const e:ConversationEpisode=newEpisode ? {id:randomUUID(),rootEventId:context.trigger.id,revision:0,status:'finish',focus:'',openPoints:[],draft:'',reflectionScope:'normal',step:0,automaticSteps:0,inboundRevision:control.inboundRevision,createdAt:at,updatedAt:at,nextAt:null} : structuredClone(prior!);
  e.revision++;e.step++;e.updatedAt=at;e.inboundRevision=control.inboundRevision;
  if(context.trigger.kind==='conversation')e.automaticSteps++;
  e.status=decision.next;e.focus=decision.focus??e.focus;e.openPoints=decision.openPoints??[];e.draft=decision.draft??'';
  e.reflectionScope=decision.reflectionScope??turn.psychology.scope??control.preferredScope;
  delete e.waitingFor;delete e.waitingActionId;delete e.worldWait;e.nextAt=null;
  if(decision.next==='wait_event'){
    e.waitingFor=decision.waitingFor;
    if(decision.waitingFor==='tool')e.waitingActionId=actionId;
    else {
      // Re-waiting after partial feedback may keep existing causal anchors;
      // never attach arbitrary older pending actions just because they exist.
      const retained=prior?.worldWait?.anchors.filter(id=>!!resolveFullMemoryEvidence(store,id,at))??[];
      const worldWait:WorldWait={sourceRunId:runId,startedAt:at,anchors:anchors.length?anchors:retained,
        afterSeq:Number(store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM narrative_entries').get()!.n)};
      e.worldWait=worldWait;
    }
  }
  if(decision.next==='continue'){
    if(e.automaticSteps>=control.maxAutomaticSteps)e.status='deferred';
    else e.nextAt=at+(decision.revisitAfterSeconds??1)*1000;
  }
  if(decision.next==='finish'){e.openPoints=[];e.draft='';}
  save(store,e);
  const audit={episodeId:e.id,rootEventId:e.rootEventId,step:e.step,revision:e.revision,status:e.status,nextAt:e.nextAt,
    focus:e.focus,openPoints:e.openPoints,reflection:reflectionAudit(turn,control.preferredScope),inboundRevision:control.inboundRevision,
    ...(e.worldWait?{worldWait:e.worldWait}:{}),
    messageIds:(store.db.prepare("SELECT id FROM messages WHERE batch_id=? AND direction='out' ORDER BY ordinal").all(runId) as {id:number}[]).map(r=>r.id)};
  store.db.prepare('INSERT INTO conversation_steps VALUES (?,?,?,?,?,?)').run(runId,e.id,context.trigger.id,e.step,at,JSON.stringify(audit));
  if(e.nextAt!==null)store.enqueue('conversation',{episodeId:e.id,revision:e.revision,reason:'继续尚未完成的交流判断，不预定消息'},`conversation:${e.id}:${e.revision}`,at,e.nextAt);
  return audit;
}
export function reflectionAudit(turn: CharacterTurn, preferred: ReflectionScope) {
  const scope=turn.psychology.scope??preferred,actualCharacters=[...turn.psychology.text].length,targetCharacters=REFLECTION_TARGETS[scope];
  return {scope,source:turn.psychology.scope?'model':'compatibility_default',targetCharacters,actualCharacters,exceeded:actualCharacters>targetCharacters,unit:'characters',enforcement:'soft'};
}
export function conversationDiagnostics(store: Store) {
  return {enabled:conversationEnabled(store),maxAutomaticSteps:conversationLimit(store),current:currentConversation(store),
    pending:store.db.prepare("SELECT id,due_at AS dueAt,status,error FROM events WHERE kind='conversation' AND status IN ('pending','running','failed') ORDER BY created_at DESC LIMIT 20").all(),
    steps:(store.db.prepare('SELECT body FROM conversation_steps ORDER BY rowid DESC LIMIT 20').all() as {body:string}[]).map(r=>JSON.parse(r.body))};
}
export function resumeConversation(store: Store, now: number): void {
  const e=currentConversation(store);
  if(!conversationEnabled(store)||!e||e.status!=='deferred')throw new Error('没有可恢复的待续交流');
  e.revision++;e.status='continue';e.automaticSteps=0;e.nextAt=now;e.inboundRevision=inboundRevision(store);
  // An explicit administrator request authorizes a fresh evaluation, not publishing the draft.
  e.updatedAt=now;
  save(store,e);
  store.enqueue('conversation',{episodeId:e.id,revision:e.revision,reason:'管理员请求重新判断待续交流，先核对当前时间，旧草稿不能照发'},`conversation:${e.id}:${e.revision}`,now);
}
