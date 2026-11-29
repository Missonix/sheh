import type { Store } from './store.ts';
import type { NovelEntry, NarratorContext, NarratorDecision } from './narrative-types.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { createHash } from 'node:crypto';
import { isTemporallyTrusted } from './narrative-temporal-store.ts';

/** Host-owned action identity. The role sees the attempted activity, never this ID. */
export interface PendingEmbodiedAction { id:string; text:string; targetId?:string; startedAt:number; lastReviewedAt?:number; reviewRevision?:number }
export type ResolvedActionStatus = 'succeeded'|'failed'|'partial';
export interface NarrativeActionOutcome { attemptId:string; status:ResolvedActionStatus|'waiting'|'progress'; paragraphIndexes:number[] }
export interface EmbodiedActionRecord extends PendingEmbodiedAction {
  status:'pending'|'resolved'|'perceived'; outcome?:ResolvedActionStatus;
  resolvedAt?:number; perceivedAt?:number; receiptIds:string[]; perceptionIds:string[]; perceivedReceiptIds?:string[];
}
export interface CharacterPendingAction {
  /** Host-only identity/evidence; natural projection must omit these addresses. */
  id:string;sourceIds:string[];sourceFingerprint:string;text:string;startedAt:number;note:string;
  feedback?:CharacterActionFeedback[];feedbackOmitted?:boolean;
}
export interface CharacterActionFeedback {
  /** Addresses stay in host receipts; only the exact perceived prose and times are shown. */
  id:string;sourceIds:string[];text:string;at:number;acquiredAt:number;sense?:string;
}
export interface PendingActionReceipt { id:string;text:string;startedAt:number;sourceFingerprint:string }

/** Follow actual causal links, not word overlap, elapsed time or the latest
 * unrelated scene. Private intermediate world rows grant linkage, never prose. */
export function perceptionConnectsToSources(store:Store,perception:NovelEntry,anchors:readonly string[],now:number):boolean {
  if(perception.kind!=='perception'||!anchors.length||!sourceAllowsAutomaticRecall(store,perception.id,now))return false;
  const perceived=resolveFullMemoryEvidence(store,perception.id,now);
  if(!perceived||perceived.kind!=='perception')return false;
  const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(perception.id) as {seq:number;body:string}|undefined;
  if(!row)return false;
  const original:NovelEntry=JSON.parse(row.body);
  if(original.text!==perception.text||original.at!==perception.at||JSON.stringify(original.sourceIds)!==JSON.stringify(perception.sourceIds))return false;
  const cutoff=store.get<number>('narrative_context_cutoff')??0,targets=new Set(anchors),seen=new Set<string>(),queue=[...original.sourceIds];
  while(queue.length&&seen.size<256){
    const id=queue.shift()!;if(seen.has(id))continue;seen.add(id);
    const parent=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as {seq:number;body:string}|undefined;
    if(!parent||parent.seq<=cutoff||!isTemporallyTrusted(store,id)||!sourceAllowsAutomaticRecall(store,id,now))continue;
    const entry:NovelEntry=JSON.parse(parent.body);if(entry.at>perception.at||entry.at>now)continue;
    if(targets.has(id)&&resolveFullMemoryEvidence(store,id,now))return true;
    if(['world','npc_action','perception'].includes(entry.kind))queue.push(...entry.sourceIds);
  }
  return false;
}

function actionFeedback(store:Store,attempt:NovelEntry,now:number,currentUserEventId?:string):{feedback:CharacterActionFeedback[];feedbackOmitted:boolean} {
  const feedback:CharacterActionFeedback[]=[];let characters=0,feedbackOmitted=false;
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  const rows=store.db.prepare("SELECT seq,body FROM narrative_entries WHERE kind='perception' AND occurred_at>=? AND occurred_at<=? AND seq>? ORDER BY occurred_at DESC,seq DESC")
    .iterate(attempt.at,now,cutoff) as Iterable<{seq:number;body:string}>;
  for(const row of rows){
    const entry:NovelEntry={...JSON.parse(row.body),seq:row.seq};
    if(!perceptionConnectsToSources(store,entry,[attempt.id],now))continue;
    const source=resolveFullMemoryEvidence(store,entry.id,now,currentUserEventId);if(!source||source.kind!=='perception')continue;
    // Whole quotations only. An omitted record is not evidence that nothing
    // happened; the natural projection explicitly keeps that distinction.
    if(feedback.length===3||characters+entry.text.length>4000){feedbackOmitted=true;break;}
    feedback.push({id:entry.id,sourceIds:[entry.id],text:entry.text,at:source.at,acquiredAt:source.acquiredAt??entry.at,
      ...(typeof entry.details?.sense==='string'?{sense:entry.details.sense}:{})});
    characters+=entry.text.length;
  }
  return {feedback:feedback.reverse(),feedbackOmitted};
}

function pendingSource(store:Store,entry:NovelEntry,action:EmbodiedActionRecord,now:number,currentUserEventId?:string):{text:string;fingerprint:string;feedback:CharacterActionFeedback[];feedbackOmitted:boolean}|undefined {
  if(entry.kind!=='embodied'||entry.author!=='character'||entry.details?.disposition!=='attempt'||!entry.knownBy.includes('character'))return;
  if(!sourceAllowsAutomaticRecall(store,entry.id,now))return;
  const source=resolveFullMemoryEvidence(store,entry.id,now,currentUserEventId);if(!source)return;
  const text=typeof entry.details?.attemptText==='string'?entry.details.attemptText:entry.text;
  // A multi-part result may be partially perceived while the attempt remains
  // unresolved from the role's perspective. Any new actual perception expires
  // an in-flight snapshot; private world settlement alone must not do so.
  const awareness=[...(action.perceivedReceiptIds??[])].sort(),perceptions=[...action.perceptionIds].sort();
  const feedback=actionFeedback(store,entry,now,currentUserEventId);
  return {text,...feedback,fingerprint:createHash('sha256').update(JSON.stringify([source.kind,source.text,source.at,source.acquiredAt??null,source.sourceEventId,source.sourceIds,text,entry.at,awareness,perceptions,feedback])).digest('hex')};
}

export function initializeActionOutcomes(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS embodied_action_outcomes (
    id TEXT PRIMARY KEY,started_at INTEGER NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS embodied_action_pending ON embodied_action_outcomes(status,started_at);`);
}
function save(store:Store,record:EmbodiedActionRecord):void {
  store.db.prepare('INSERT INTO embodied_action_outcomes(id,started_at,status,body) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,body=excluded.body')
    .run(record.id,record.startedAt,record.status,JSON.stringify(record));
}
export function embodiedActionRecord(store:Store,id:string):EmbodiedActionRecord|undefined {
  const row=store.db.prepare('SELECT body FROM embodied_action_outcomes WHERE id=?').get(id) as {body:string}|undefined;
  return row?JSON.parse(row.body):undefined;
}
export function recordEmbodiedAttempt(store:Store,entry:NovelEntry,text:string,targetId?:string):void {
  const previous=embodiedActionRecord(store,entry.id);
  if(previous){if(previous.text!==text||previous.targetId!==targetId||previous.startedAt!==entry.at)throw new Error('Action attempt already exists with different content');return;}
  if(entry.kind!=='embodied'||entry.author!=='character'||entry.details?.disposition!=='attempt')throw new Error('Only a committed character attempt can await a world outcome');
  save(store,{id:entry.id,text,...(targetId?{targetId}:{}),startedAt:entry.at,status:'pending',receiptIds:[],perceptionIds:[]});
}
export function pendingEmbodiedActions(store:Store,now:number,limit=24,priorityIds?:readonly string[]):PendingEmbodiedAction[] {
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  // The ordinary reader retains historical ordering. Narrator selection reserves
  // current anchors and the newest attempt before least-recently-reviewed work.
  const select="SELECT a.body FROM embodied_action_outcomes a JOIN narrative_entries n ON n.id=a.id WHERE a.status='pending' AND a.started_at<=? AND n.seq>?";
  const rows=priorityIds===undefined
    ? store.db.prepare(`${select} ORDER BY a.started_at,n.seq LIMIT ?`).all(now,cutoff,limit)
    : [
      ...(priorityIds.length?store.db.prepare(`${select} AND a.id IN (${priorityIds.map(()=>'?').join(',')}) ORDER BY a.started_at DESC,n.seq DESC LIMIT ?`).all(now,cutoff,...priorityIds,Math.min(limit-1,8)):[]),
      ...store.db.prepare(`${select} ORDER BY a.started_at DESC,n.seq DESC LIMIT 1`).all(now,cutoff),
      ...store.db.prepare(`${select} ORDER BY coalesce(json_extract(a.body,'$.lastReviewedAt'),-1),coalesce(json_extract(a.body,'$.reviewRevision'),0),a.started_at,n.seq LIMIT ?`).all(now,cutoff,limit),
    ];
  const unique=new Map<string,PendingEmbodiedAction>();
  for(const row of rows as {body:string}[]){const item:EmbodiedActionRecord=JSON.parse(row.body);if(unique.has(item.id))continue;
    unique.set(item.id,{id:item.id,text:item.text,startedAt:item.startedAt,...(item.targetId?{targetId:item.targetId}:{}),
      ...(item.lastReviewedAt===undefined?{}:{lastReviewedAt:item.lastReviewedAt}),...(item.reviewRevision===undefined?{}:{reviewRevision:item.reviewRevision})});
    if(unique.size>=limit)break;
  }
  return [...unique.values()];
}

/** A resolved world outcome is still unknown until actually perceived. This
 * projects the existing action receipt rather than maintaining a second queue. */
export function characterPendingActions(store:Store,now:number,options:{currentUserEventId?:string;limit?:number}={}):CharacterPendingAction[] {
  const limit=options.limit??12;
  if(!Number.isSafeInteger(limit)||limit<1||limit>40||!Number.isSafeInteger(now)||now<0)throw new Error('Invalid pending-action context bounds');
  const cutoff=store.get<number>('narrative_context_cutoff')??0,results:CharacterPendingAction[]=[];
  const rows=store.db.prepare("SELECT a.body,n.body entry FROM embodied_action_outcomes a JOIN narrative_entries n ON n.id=a.id WHERE a.status IN ('pending','resolved') AND a.started_at<=? AND n.seq>? ORDER BY a.started_at DESC,n.seq DESC")
    .all(now,cutoff) as {body:string;entry:string}[];
  for(const row of rows){
    const entry:NovelEntry=JSON.parse(row.entry),action:EmbodiedActionRecord=JSON.parse(row.body);
    const source=pendingSource(store,entry,action,now,options.currentUserEventId);if(!source)continue;
    // The immutable attempt entry, not an editable world settlement, is the
    // authority for what the character actually tried.
    results.push({id:entry.id,sourceIds:[entry.id],sourceFingerprint:source.fingerprint,text:source.text,startedAt:entry.at,
      feedback:source.feedback,...(source.feedbackOmitted?{feedbackOmitted:true}:{}),
      note:source.feedbackOmitted?'还有后续经历未在这里展开，可以继续回想。未展开的部分不能当作没有发生。'
        :source.feedback.length?'已经感知到的后续仅如上述；除此之外的结果尚未实际看清。'
          :'这件事已开始尝试，结果尚未实际看清；这次还没有关于后续动静的实际感知，不能据此断定没有回应。'});
    if(results.length>=limit)break;
  }
  return results.reverse();
}

/** Capture only items that survived final prompt selection. No lifecycle state
 * is copied: pending and privately resolved are intentionally indistinguishable. */
export function capturePendingActionReceipts(items:readonly CharacterPendingAction[]):PendingActionReceipt[] {
  if(items.length>40||new Set(items.map(item=>item.id)).size!==items.length)throw new Error('Invalid pending action receipt bounds');
  return items.map(item=>{
    if(typeof item.id!=='string'||!item.id||typeof item.text!=='string'||!Number.isSafeInteger(item.startedAt)||!/^[a-f0-9]{64}$/.test(item.sourceFingerprint))throw new Error('Invalid pending action source receipt');
    return {id:item.id,text:item.text,startedAt:item.startedAt,sourceFingerprint:item.sourceFingerprint};
  });
}
/** Re-read the exact attempts on commit. Settlement alone grants no knowledge;
 * actual perception or source invalidation makes the old role snapshot stale. */
export function assertPendingActionReceiptsCurrent(store:Store,receipts:readonly PendingActionReceipt[],now:number,currentUserEventId?:string):void {
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  for(const receipt of receipts){
    const action=embodiedActionRecord(store,receipt.id);
    const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(receipt.id) as {seq:number;body:string}|undefined;
    if(!action||!['pending','resolved'].includes(action.status)||!row||row.seq<=cutoff)throw new Error('待确认行动已有实际感知结果或不再可回想，需要重新查看当前情况');
    const entry:NovelEntry=JSON.parse(row.body),source=pendingSource(store,entry,action,now,currentUserEventId);
    if(!source||source.fingerprint!==receipt.sourceFingerprint||source.text!==receipt.text||entry.at!==receipt.startedAt)throw new Error('待确认行动的依据或可见性已经变化，需要重新查看当前情况');
  }
}

/** This verifies authority and references, not free-form semantic truth. No regex classifier. */
export function validateActionOutcomes(value:unknown,context:NarratorContext,paragraphs:NarratorDecision['paragraphs'],supplied?:ReadonlySet<string>):NarrativeActionOutcome[] {
  if(!Array.isArray(value)||value.length>12)throw new Error('actionOutcomes must be an array of at most 12 receipts');
  const allowed=new Map((context.pendingActions??[]).filter(item=>!supplied||supplied.has(item.id)).map(item=>[item.id,item]));
  const seen=new Set<string>();
  return value.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(key=>!['attemptId','status','paragraphIndexes'].includes(key)))throw new Error('Invalid action outcome fields');
    if(typeof item.attemptId!=='string'||!allowed.has(item.attemptId)||seen.has(item.attemptId))throw new Error('Action outcome must reference one supplied pending attempt exactly once');
    seen.add(item.attemptId);
    if(!['succeeded','failed','partial','waiting','progress'].includes(item.status))throw new Error('Action outcome status must be succeeded, failed, partial, waiting or progress');
    if(!Array.isArray(item.paragraphIndexes)||item.paragraphIndexes.length>12||new Set(item.paragraphIndexes).size!==item.paragraphIndexes.length)throw new Error('Action outcome requires unique observable paragraph indexes');
    if(item.status==='waiting'?item.paragraphIndexes.length!==0:item.paragraphIndexes.length===0)throw new Error('waiting must have no paragraph indexes; every progress or result requires observable paragraphs');
    if(item.status==='waiting'&&paragraphs.some(paragraph=>paragraph.kind!=='npc_thought'&&paragraph.sourceIds.includes(item.attemptId)))throw new Error('waiting cannot also emit observable feedback linked to that attempt; use progress or a final result');
    for(const index of item.paragraphIndexes){
      if(!Number.isSafeInteger(index)||index<0||index>=paragraphs.length||paragraphs[index]!.kind==='npc_thought')throw new Error('An action result requires observable world or NPC action paragraphs');
      if(!paragraphs[index]!.sourceIds.includes(item.attemptId))throw new Error('Action outcome paragraphs must explicitly reference the attempted action');
    }
    return {attemptId:item.attemptId,status:item.status,paragraphIndexes:[...item.paragraphIndexes]};
  });
}

export function commitActionOutcomes(store:Store,outcomes:NarrativeActionOutcome[],entries:NovelEntry[],at:number):void {
  assertPendingActionOutcomes(store,outcomes);
  for(const outcome of outcomes){
    const previous=embodiedActionRecord(store,outcome.attemptId)!;
    const review={lastReviewedAt:at,reviewRevision:(previous.reviewRevision??0)+1};
    if(outcome.status==='waiting'||outcome.status==='progress')save(store,{...previous,...review});
    else save(store,{...previous,...review,status:'resolved',outcome:outcome.status,resolvedAt:at,receiptIds:outcome.paragraphIndexes.map(index=>entries[index]!.id)});
  }
}
export function assertPendingActionOutcomes(store:Store,outcomes:NarrativeActionOutcome[],captured?:readonly PendingEmbodiedAction[]):void {
  for(const outcome of outcomes){
    const actual=embodiedActionRecord(store,outcome.attemptId),original=captured?.find(item=>item.id===outcome.attemptId);
    if(actual?.status!=='pending'||(captured&&(!original||(original.reviewRevision??0)!==(actual.reviewRevision??0))))throw new Error('Pending action changed before its world outcome was committed');
  }
}

/** Knowledge only follows an actual perception receipt; world settlement alone is private. */
export function perceiveActionOutcomes(store:Store,observations:NovelEntry[],at:number):void {
  if(!observations.length)return;
  const ancestry=(ids:string[])=>{
    const seen=new Set<string>(),queue=[...ids];
    while(queue.length&&seen.size<256){const id=queue.shift()!;if(seen.has(id))continue;seen.add(id);
      const row=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(id) as {body:string}|undefined;
      if(row){const entry:NovelEntry=JSON.parse(row.body);if(['world','npc_action','perception'].includes(entry.kind))queue.push(...entry.sourceIds);}
    }return seen;
  };
  const receipts=observations.map(entry=>({entry,sources:ancestry(entry.sourceIds)}));
  for(const row of store.db.prepare("SELECT body FROM embodied_action_outcomes WHERE status='resolved'").all() as {body:string}[]){
    const previous:EmbodiedActionRecord=JSON.parse(row.body),seen=receipts.filter(receipt=>previous.receiptIds.some(id=>receipt.sources.has(id)));
    if(seen.length){
      const perceivedReceiptIds=[...new Set([...(previous.perceivedReceiptIds??[]),...previous.receiptIds.filter(id=>seen.some(item=>item.sources.has(id)))])];
      const complete=previous.receiptIds.every(id=>perceivedReceiptIds.includes(id));
      save(store,{...previous,status:complete?'perceived':'resolved',...(complete?{perceivedAt:at}:{}),perceivedReceiptIds,
        perceptionIds:[...new Set([...previous.perceptionIds,...seen.map(item=>item.entry.id)])]});
    }
  }
}

/** Projection annotations preserve original text and make epistemic authority explicit. */
export function narrativeEvidenceStatus(entry:NovelEntry):string {
  if(entry.kind==='tool_request')return '只提出了执行请求；还没有真实执行结果';
  if(entry.kind==='tool_result')return entry.details?.status==='succeeded'
    ?'工具回执报告执行成功；只能确认实际返回的内容与范围，不能扩大成未执行的后续行为'
    :`工具回执状态为 ${String(entry.details?.status??'未确认')}；不能认为执行成功，失败或未知也不证明没有任何副作用`;
  if(entry.kind==='psychology'||entry.kind==='dream')return '角色主观想法或梦境，不是外界事实或他人知情的证据';
  if(entry.kind==='speech'||entry.kind==='delivery')return '人物确实说过或发送过这段话；话内的经历、结果与他人承诺仍须另有依据';
  if(entry.kind==='user_message')return '用户实际输入；其中自述、推测和承诺不自动等于客观结果';
  if(entry.kind==='embodied'&&entry.details?.disposition==='attempt')return '角色开始尝试这件事；文字中提到的成功、发现或他人响应尚未确认';
  if(entry.kind==='embodied')return '角色自身动作记录；不证明外界结果、他人同意或未被感知的事实';
  return '按原始记录的作者、来源与知情边界使用';
}
