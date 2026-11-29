import { createHash, randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { SubjectiveEvidenceCatalog } from './character-evidence.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import type { MemoryEvidence } from './memory-types.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { narrativeClock } from './narrative-time.ts';

export interface UnderstandingReviewResult { outcome:'changed'|'unchanged'|'deferred'; reason:string }
export interface UnderstandingReviewContext {
  instruction:string;
  experiences:Array<{text:string; at:string; source:'user'|'perception'|'action'; excerpt?:true; originalChars?:number; note?:string}>;
}
interface SourceSnapshot { id:string; hash:string }
interface QueueRow {
  key:string; sources:string; text:string; at:string; source:'user'|'perception'|'action';
  scope:string; created_at:number; due_at:number; status:'pending'|'reviewed'; revision:number; attempts:number; original_chars:number;
}
/** Host-only receipt. Never serialize this object into a character prompt. */
export interface UnderstandingReviewPreparation {
  context:UnderstandingReviewContext;
  receipt:{ scope:string; preparedAt:number; items:Array<{key:string; revision:number; sources:SourceSnapshot[]}>; key:string };
}
export interface UnderstandingReviewOptions {
  /** Must be collected AFTER character projection and fitting. Only current, direct inputs are queued. */
  evidence?:SubjectiveEvidenceCatalog;
  limit?:number; maxChars?:number; minPerceptionBatch?:number; maxWaitMinutes?:number;
}
export interface UnderstandingReviewCommit {
  runId:string; eventId:string; currentUserEventId?:string;
}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scope=(store:Store)=>JSON.stringify([store.get('narrative_context_cutoff')??0,store.get('context_cutoff')??0,store.get('life_context_cutoff')??-1]);
const allowedKinds=new Set(['user_message','perception','observation','tool_result']);
const sourceHash=(entry:MemoryEvidence)=>hash([entry.id,entry.at,entry.acquiredAt??null,entry.kind,entry.text,entry.sourceEventId]);
const instruction='回想这些已经亲历的交流或见闻：它们有没有改变我对某个人、自己、某件事、某个事物或世界的理解？有值得保留的变化就把经历、前后理解和目前看法写下来；没有变化可以明确保持原看法，尚难判断可以留待以后。别人说的话只是对方的说法，我的感受也不证明他人的动机；不必每次都形成新结论或增加亲近。';

function boundedInt(value:number|undefined,fallback:number,min:number,max:number):number {
  if(value===undefined)return fallback;
  if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error('认识审视范围超出限制');
  return value;
}
export function validateUnderstandingReviewResult(value:unknown):UnderstandingReviewResult|undefined {
  if(value===undefined)return undefined;
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('认识审视须说明是否变化及原因');
  const row=value as Record<string,unknown>;
  if(Object.keys(row).some(key=>!['outcome','reason'].includes(key))||!['changed','unchanged','deferred'].includes(String(row.outcome))
    ||typeof row.reason!=='string'||!row.reason.trim()||row.reason.length>1200||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(row.reason))throw new Error('认识审视须选择 changed、unchanged 或 deferred，并写简短自然原因');
  return {outcome:row.outcome as UnderstandingReviewResult['outcome'],reason:row.reason.trim()};
}

export function initializeUnderstandingReviewStorage(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS understanding_review_queue (
    key TEXT PRIMARY KEY,sources TEXT NOT NULL,text TEXT NOT NULL,at TEXT NOT NULL,source TEXT NOT NULL,
    scope TEXT NOT NULL,created_at INTEGER NOT NULL,due_at INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
    revision INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,original_chars INTEGER NOT NULL DEFAULT 0
  ); CREATE INDEX IF NOT EXISTS understanding_review_due ON understanding_review_queue(scope,status,due_at,created_at);
  CREATE TABLE IF NOT EXISTS understanding_review_receipts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,receipt_key TEXT NOT NULL UNIQUE,run_id TEXT NOT NULL REFERENCES runs(id),
    event_id TEXT NOT NULL REFERENCES events(id),queue_keys TEXT NOT NULL,reviewed_keys TEXT NOT NULL DEFAULT '[]',outcome TEXT NOT NULL,reason TEXT NOT NULL,
    explicit INTEGER NOT NULL,occurred_at INTEGER NOT NULL
  );`);
  const columns=store.db.prepare('PRAGMA table_info(understanding_review_queue)').all() as {name:string}[];
  if(!columns.some(row=>row.name==='original_chars'))store.db.exec('ALTER TABLE understanding_review_queue ADD COLUMN original_chars INTEGER NOT NULL DEFAULT 0');
  const receipts=store.db.prepare('PRAGMA table_info(understanding_review_receipts)').all() as {name:string}[];
  if(!receipts.some(row=>row.name==='reviewed_keys'))store.db.exec("ALTER TABLE understanding_review_receipts ADD COLUMN reviewed_keys TEXT NOT NULL DEFAULT '[]'");
}
function canonicalSource(store:Store,id:string,now:number,currentUserEventId?:string):MemoryEvidence|undefined {
  let entry=resolveFullMemoryEvidence(store,id,now,currentUserEventId);
  if(entry?.aliasOf)entry=resolveFullMemoryEvidence(store,entry.aliasOf,now,currentUserEventId);
  return entry;
}
function strings(value:unknown):string[] {
  return typeof value==='string'?[value]:Array.isArray(value)?value.flatMap(strings):value&&typeof value==='object'?Object.values(value).flatMap(strings):[];
}
function containsQuote(entry:MemoryEvidence,quote:string):boolean {
  if(entry.text.includes(quote))return true;
  try{return strings(JSON.parse(entry.text)).some(text=>text.includes(quote));}catch{return false;}
}
/** No historical scan: a host may only offer actual current inputs that survived
 * the prompt fit. A background model cannot invent reviews or enqueue guesses. */
function enqueueCurrent(store:Store,catalog:SubjectiveEvidenceCatalog,now:number,currentUserEventId?:string):void {
  const insert=store.db.prepare('INSERT OR IGNORE INTO understanding_review_queue(key,sources,text,at,source,scope,created_at,due_at,original_chars) VALUES (?,?,?,?,?,?,?,?,?)');
  const currentScope=scope(store),timezone=store.get<{timezone?:string}>('persona')?.timezone??'Asia/Shanghai';
  for(const item of catalog.items.slice(0,200)){
    if(!item.current||item.derived||!['user','perception','action'].includes(item.source)||!item.text.trim()||!item.sourceIds.length||item.sourceIds.length>32)continue;
    const resolved=item.sourceIds.map(id=>canonicalSource(store,id,now,currentUserEventId));
    if(resolved.some(entry=>!entry||!allowedKinds.has(entry.kind)||!sourceAllowsAutomaticRecall(store,entry.id,now)))continue;
    const sources=[...new Map((resolved as MemoryEvidence[]).map(entry=>[entry.id,entry])).values()].sort((a,b)=>a.id.localeCompare(b.id));
    if(!sources.some(entry=>containsQuote(entry,item.text)))continue;
    const category:QueueRow['source']=sources.every(entry=>entry.kind==='user_message')?'user':sources.every(entry=>entry.kind==='tool_result')?'action':'perception';
    // Acquisition aliases share one key. Repeated prompt inclusion and restart
    // cannot turn the same external experience into repeated demands for a view.
    const key=hash([currentScope,sources.map(entry=>entry.id)]);
    // A literal excerpt is a recall cue, never a substitute summary. Long
    // messages must not disappear forever merely because their whole text
    // cannot fit this small review section.
    const text=item.text.length>1200?Array.from(item.text).slice(0,1200).join(''):item.text;
    insert.run(key,JSON.stringify(sources.map(entry=>({id:entry.id,hash:sourceHash(entry)}))),text,narrativeClock(timezone,Math.min(...sources.map(entry=>entry.at))).localDateTime,category,currentScope,now,now,item.text.length);
  }
}
function sourceSnapshotCurrent(store:Store,sources:SourceSnapshot[],now:number,currentUserEventId?:string):boolean {
  return sources.length>0&&sources.every(source=>{
    const entry=canonicalSource(store,source.id,now,currentUserEventId);
    return !!entry&&allowedKinds.has(entry.kind)&&sourceAllowsAutomaticRecall(store,entry.id,now)&&sourceHash(entry)===source.hash;
  });
}

/** Piggybacks on an existing awake character call; this module never schedules
 * a wake, inference or timer. Ordinary perceptions accumulate before review. */
export function buildUnderstandingReview(store:Store,now:number,currentUserEventId?:string,options:UnderstandingReviewOptions={}):UnderstandingReviewPreparation|undefined {
  const limit=boundedInt(options.limit,4,1,8),maxChars=boundedInt(options.maxChars,6000,200,24_000);
  const batch=boundedInt(options.minPerceptionBatch,3,1,30),maxWait=boundedInt(options.maxWaitMinutes,30,1,1440)*60_000;
  if(options.evidence)enqueueCurrent(store,options.evidence,now,currentUserEventId);
  const currentScope=scope(store);
  const rows=(store.db.prepare("SELECT * FROM understanding_review_queue WHERE scope=? AND status='pending' AND due_at<=? ORDER BY created_at,key").all(currentScope,now) as unknown as QueueRow[])
    .filter(row=>sourceSnapshotCurrent(store,JSON.parse(row.sources),now,currentUserEventId));
  const ordinary=rows.filter(row=>row.source!=='user');
  const ordinaryReady=ordinary.length>=batch||ordinary.some(row=>now-row.created_at>=maxWait||row.attempts>0);
  const selected:QueueRow[]=[];let used=instruction.length;
  for(const row of rows){
    if(row.source!=='user'&&!ordinaryReady)continue;
    if(selected.length>=limit)break;
    const size=row.text.length+row.at.length+(row.original_chars>row.text.length?100:0);
    if(used+size>maxChars)continue;
    selected.push(row);used+=size;
  }
  if(!selected.length)return undefined;
  const items=selected.map(row=>({key:row.key,revision:row.revision,sources:JSON.parse(row.sources) as SourceSnapshot[]}));
  return {context:{instruction,experiences:selected.map(row=>({text:row.text,at:row.at,source:row.source,...(row.original_chars>row.text.length?{excerpt:true as const,originalChars:row.original_chars,note:'这里只展开了这段经历的开头原文，并非完整内容或摘要；若后文影响判断，请先回想完整经历。'}:{})}))},receipt:{scope:currentScope,preparedAt:now,items,key:hash([currentScope,items])}};
}

/** Drop entries trimmed out of the final prompt. Never acknowledge a review the
 * character did not actually see. The remaining host receipt matches this fit. */
export function fitUnderstandingReview(preparation:UnderstandingReviewPreparation|undefined,shown:string):UnderstandingReviewPreparation|undefined {
  if(!preparation||!shown.includes(preparation.context.instruction))return undefined;
  const indices=preparation.context.experiences.map((entry,index)=>shown.includes(entry.text)&&shown.includes(entry.at)?index:-1).filter(index=>index>=0);
  if(!indices.length)return undefined;
  const items=indices.map(index=>preparation.receipt.items[index]);
  return {context:{instruction:preparation.context.instruction,experiences:indices.map(index=>preparation.context.experiences[index])},receipt:{...preparation.receipt,items,key:hash([preparation.receipt.scope,items])}};
}

export class UnderstandingReviewStaleError extends Error {
  constructor(){super('认识审视所依据的经历或审视进度已经变化，需要按当前可知内容重新查看');this.name='UnderstandingReviewStaleError';}
}
export function assertUnderstandingReviewCurrent(store:Store,preparation:UnderstandingReviewPreparation,now:number,currentUserEventId?:string):void {
  if(preparation.receipt.scope!==scope(store))throw new UnderstandingReviewStaleError();
  for(const item of preparation.receipt.items){
    const row=store.db.prepare('SELECT status,revision,sources FROM understanding_review_queue WHERE key=?').get(item.key) as Pick<QueueRow,'status'|'revision'|'sources'>|undefined;
    if(!row||row.status!=='pending'||row.revision!==item.revision||row.sources!==JSON.stringify(item.sources)||!sourceSnapshotCurrent(store,item.sources,now,currentUserEventId))throw new UnderstandingReviewStaleError();
  }
}

/** Runs inside the character commit transaction after commitUnderstandings.
 * SAVEPOINT also keeps standalone callers atomic. A missing review response
 * acknowledges only entries already covered by actual accepted understanding
 * writes; other entries stay pending. This is an engineering receipt, never an
 * invented character judgment. No new request is scheduled here. */
export function commitUnderstandingReview(store:Store,preparation:UnderstandingReviewPreparation|undefined,result:UnderstandingReviewResult|undefined,context:UnderstandingReviewCommit,now:number):{outcome:UnderstandingReviewResult['outcome'];duplicate:boolean}|undefined {
  if(!preparation)return undefined;
  const normalized=validateUnderstandingReviewResult(result);
  const receiptKey=hash([context.runId,preparation.receipt.key]);
  const savepoint='understanding_review_'+randomUUID().replaceAll('-','');store.db.exec(`SAVEPOINT ${savepoint}`);
  try{
    const prior=store.db.prepare('SELECT outcome FROM understanding_review_receipts WHERE receipt_key=?').get(receiptKey) as {outcome:UnderstandingReviewResult['outcome']}|undefined;
    if(prior){store.db.exec(`RELEASE ${savepoint}`);return {outcome:prior.outcome,duplicate:true};}
    const run=store.db.prepare('SELECT event_id,status,purpose FROM runs WHERE id=?').get(context.runId) as {event_id:string;status:string;purpose:string}|undefined;
    if(!run||run.event_id!==context.eventId||run.purpose!=='character'||!['running','completed'].includes(run.status))throw new Error('认识审视只能由当前角色回合提交，后台整理不能替角色形成认识');
    assertUnderstandingReviewCurrent(store,preparation,now,context.currentUserEventId);
    const actual=store.db.prepare('SELECT source_ids FROM understanding_journal WHERE run_id=? AND event_id=? AND occurred_at<=?').all(context.runId,context.eventId,now) as {source_ids:string}[];
    const actualSources=new Set(actual.flatMap(row=>(JSON.parse(row.source_ids) as string[]).flatMap(id=>{const entry=canonicalSource(store,id,now,context.currentUserEventId);return entry?[entry.id]:[];})));
    // A queue item may have several dependencies. Without an explicit review,
    // partial source overlap cannot certify that the whole item was considered.
    const coveredKeys=new Set(preparation.receipt.items.filter(item=>item.sources.every(source=>actualSources.has(source.id))).map(item=>item.key));
    const allCovered=coveredKeys.size===preparation.receipt.items.length;
    const accepted=normalized??{outcome:allCovered?'changed' as const:'deferred' as const,reason:coveredKeys.size
      ?`工程回执：同轮已接受的认识覆盖本次展示中的 ${coveredKeys.size} 项经历，这些项已停止待审。${allCovered?'未补造角色的审视理由。':`其余 ${preparation.receipt.items.length-coveredKeys.size} 项没有明确审视结论，继续保留待审；不推断角色对这些经历的看法。`}`
      :'工程回执：本轮没有明确审视结论，也没有对应的已接受认识写入，留待后续实际思考时再看。'};
    if(normalized?.outcome==='changed'){
      const reviewed=new Set(preparation.receipt.items.flatMap(item=>item.sources.map(source=>source.id)));
      if(![...actualSources].some(id=>reviewed.has(id)))throw new Error('认识审视标为 changed 时，须在同一角色回合实际留下对应经历的新理解，不能只写已完成');
    }
    const reviewedKeys:string[]=[];
    for(const item of preparation.receipt.items){
      const row=store.db.prepare('SELECT attempts FROM understanding_review_queue WHERE key=?').get(item.key) as {attempts:number};
      const delay=Math.min(6*60*60_000,15*60_000*2**Math.min(row.attempts,5));
      const deferred=normalized?normalized.outcome==='deferred':!coveredKeys.has(item.key);
      if(!deferred)reviewedKeys.push(item.key);
      store.db.prepare('UPDATE understanding_review_queue SET status=?,revision=revision+1,attempts=attempts+1,due_at=? WHERE key=?').run(deferred?'pending':'reviewed',deferred?now+delay:now,item.key);
    }
    store.db.prepare('INSERT INTO understanding_review_receipts(receipt_key,run_id,event_id,queue_keys,reviewed_keys,outcome,reason,explicit,occurred_at) VALUES (?,?,?,?,?,?,?,?,?)').run(receiptKey,context.runId,context.eventId,JSON.stringify(preparation.receipt.items.map(item=>item.key)),JSON.stringify(reviewedKeys),accepted.outcome,accepted.reason,normalized?1:0,now);
    store.db.exec(`RELEASE ${savepoint}`);return {outcome:accepted.outcome,duplicate:false};
  }catch(error){store.db.exec(`ROLLBACK TO ${savepoint}`);store.db.exec(`RELEASE ${savepoint}`);throw error;}
}
