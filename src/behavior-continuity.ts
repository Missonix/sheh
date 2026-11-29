import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import type { MemoryItem } from './memory-types.ts';
import { evidenceScore, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { unresolvedInterpretationRevisions } from './knowledge-revisions.ts';
import { validateNaturalEvidence,type NaturalEvidenceReference } from './subjective-evidence.ts';

export interface BehaviorChoice { wants:string[]; concerns:string[]; chooses:string; revisitWhen?:string; evidence?:NaturalEvidenceReference[] }
export interface PracticeUpdate { candidate:string; topic?:string; action:'accept'|'adapt'|'defer'; reason:string; practice?:string; revisitWhen?:string; evidence?:NaturalEvidenceReference[] }
export interface BehaviorCommitContext {
  runId:string;triggerEventId:string;choiceSourceIds?:string[];sourcesByPracticeUpdate?:string[][];currentUserEventId?:string;
  /** Compatibility label only; never sufficient for authorization. */
  shownCandidates?:string[];
  /** Captured BEFORE inference. Strings alone do not establish source versions. */
  shownCandidateReferences?:BehaviorReference[];
}
export interface PracticeCandidate { candidate:string;topic:string;reason:string;at:number }
export interface AdoptedPractice { practice:string;topic:string;reason:string;at:number;revisitWhen?:string }
export type BehaviorReference = {
  kind:'choice'; entry:Omit<BehaviorChoice,'evidence'>&{at:number};
  sourceIds:string[];sourceVersions:Record<string,string>;version:string;
} | {
  kind:'candidate';entry:PracticeCandidate;
  sourceIds:string[];sourceVersions:Record<string,string>;version:string;
} | {
  kind:'practice';entry:AdoptedPractice;
  sourceIds:string[];sourceVersions:Record<string,string>;version:string;
};
export interface BehaviorContinuityContext {
  choice?:Omit<BehaviorChoice,'evidence'>&{at:number};practiceCandidates:PracticeCandidate[];adoptedPractices:AdoptedPractice[];
  omitted:{choices:number;candidates:number;practices:number};
}
interface ChoiceRow {seq:number;run_id:string;event_id:string;dedup:string;body:string;occurred_at:number;source_ids:string;source_versions:string}
interface PracticeRow {seq:number;run_id:string;event_id:string;dedup:string;memory_key:string;candidate_version:string;candidate:string;topic:string;action:PracticeUpdate['action'];reason:string;practice:string|null;revisit_when:string|null;occurred_at:number;source_ids:string;source_versions:string}
type Evidence=NonNullable<ReturnType<typeof resolveFullMemoryEvidence>>;
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function text(value:unknown,label:string,max=1600):string {if(typeof value!=='string'||!value.trim()||value.length>max||/[\x00-\x1f\x7f]/.test(value))throw new Error(`${label}须为 1–${max} 字的自然文字`);return value.trim();}
function object(value:unknown,label:string):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw new Error(`${label}须为对象`);return value as Record<string,unknown>;}
function time(at:number):void{if(!Number.isSafeInteger(at)||at<0)throw new Error('行为记录时间无效');}
function integer(value:number|undefined,fallback:number,min:number,max:number):number{const v=value??fallback;if(!Number.isSafeInteger(v)||v<min||v>max)throw new Error('行为上下文范围无效');return v;}
export function validateBehaviorChoice(value:unknown):BehaviorChoice|undefined {
  if(value===undefined)return;const item=object(value,'当前取舍');
  if(Object.keys(item).some(key=>!['wants','concerns','chooses','revisitWhen','evidence'].includes(key)))throw new Error('当前取舍包含不支持的字段');
  const list=(value:unknown,label:string):string[]=>{if(value===undefined)return [];if(!Array.isArray(value)||value.length>4)throw new Error(`${label}最多 4 项`);return [...new Set(value.map(v=>text(v,label,400)))];};
  const result:BehaviorChoice={wants:list(item.wants,'想要做的事'),concerns:list(item.concerns,'顾虑'),chooses:text(item.chooses,'此刻选择')};
  if(!result.wants.length&&!result.concerns.length)throw new Error('重要取舍须说明至少一项在意或顾虑；普通回合不必填写');
  if(item.revisitWhen!==undefined)result.revisitWhen=text(item.revisitWhen,'重新考虑的时机',800);
  if(item.evidence!==undefined)result.evidence=validateNaturalEvidence(item.evidence,'取舍依据');return result;
}
export function validatePracticeUpdates(value:unknown):PracticeUpdate[]{
  if(value===undefined)return [];if(!Array.isArray(value)||value.length>4)throw new Error('每轮最多回应 4 个做事经验候选');
  const seen=new Set<string>();return value.map(raw=>{const item=object(raw,'经验回应');
    if(Object.keys(item).some(key=>!['candidate','topic','action','reason','practice','revisitWhen','evidence'].includes(key)))throw new Error('经验回应包含不支持的字段');
    if(!['accept','adapt','defer'].includes(String(item.action)))throw new Error('经验回应应明确接受、调整或暂缓');
    const result:PracticeUpdate={candidate:text(item.candidate,'经验候选原文',2400),action:item.action as PracticeUpdate['action'],reason:text(item.reason,'回应理由')};
    if(item.topic!==undefined)result.topic=text(item.topic,'经验话题',200);
    if(item.practice!==undefined)result.practice=text(item.practice,'选择采用的做法',2400);
    if(item.revisitWhen!==undefined)result.revisitWhen=text(item.revisitWhen,'重新考虑的时机',800);
    if(result.action==='adapt'&&!result.practice)throw new Error('调整经验须说明自己的具体做法');
    if(result.action==='defer'&&result.practice)throw new Error('暂缓候选不能同时写成已采用的做法');
    if(result.action==='accept'&&result.practice&&result.practice!==result.candidate)throw new Error('修改候选内容应使用 adapt');
    if(item.evidence!==undefined)result.evidence=validateNaturalEvidence(item.evidence,'经验回应依据');
    const key=hash([result.candidate,result.topic??'']);if(seen.has(key))throw new Error('同轮不能重复回应同一个经验候选');seen.add(key);return result;
  });
}
export function initializeBehaviorContinuity(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS behavior_choice_journal (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL REFERENCES runs(id),event_id TEXT NOT NULL REFERENCES events(id),
    dedup TEXT NOT NULL UNIQUE,body TEXT NOT NULL,occurred_at INTEGER NOT NULL,source_ids TEXT NOT NULL,source_versions TEXT NOT NULL
  );CREATE TABLE IF NOT EXISTS behavior_practice_journal (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL REFERENCES runs(id),event_id TEXT NOT NULL REFERENCES events(id),dedup TEXT NOT NULL UNIQUE,
    memory_key TEXT NOT NULL,candidate_version TEXT NOT NULL,candidate TEXT NOT NULL,topic TEXT NOT NULL,action TEXT NOT NULL,reason TEXT NOT NULL,
    practice TEXT,revisit_when TEXT,occurred_at INTEGER NOT NULL,source_ids TEXT NOT NULL,source_versions TEXT NOT NULL
  );CREATE INDEX IF NOT EXISTS behavior_practice_memory ON behavior_practice_journal(memory_key,seq);
  CREATE TRIGGER IF NOT EXISTS behavior_choice_no_update BEFORE UPDATE ON behavior_choice_journal BEGIN SELECT RAISE(ABORT,'behavior choices are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS behavior_choice_no_delete BEFORE DELETE ON behavior_choice_journal BEGIN SELECT RAISE(ABORT,'behavior choices are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS behavior_practice_no_update BEFORE UPDATE ON behavior_practice_journal BEGIN SELECT RAISE(ABORT,'behavior practices are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS behavior_practice_no_delete BEFORE DELETE ON behavior_practice_journal BEGIN SELECT RAISE(ABORT,'behavior practices are append-only'); END;`);
}
function assertRun(store:Store,ctx:BehaviorCommitContext,at:number):void {
  const run=store.db.prepare('SELECT event_id,status,purpose,started_at,finished_at FROM runs WHERE id=?').get(ctx.runId) as {event_id:string;status:string;purpose:string;started_at:number;finished_at:number|null}|undefined;
  if(!run||run.event_id!==ctx.triggerEventId||run.purpose!=='character'||!['running','completed'].includes(run.status)||run.started_at>at||(run.finished_at!==null&&run.finished_at>at))throw new Error('取舍与经验采用只能来自角色回合，后台整理不能代替角色选择');
}
function sourceVersion(source:Evidence):string{return hash([source.kind,source.at,source.text,source.sourceEventId,source.aliasOf??null]);}
function sourceSnapshot(store:Store,sourceIds:string[],at:number,currentUserEventId?:string):{ids:string[];versions:Record<string,string>} {
  if(!Array.isArray(sourceIds)||!sourceIds.length||sourceIds.length>128||sourceIds.some(id=>typeof id!=='string'||!id||id.length>240))throw new Error('行为选择须有独立解析的实际依据');
  const ids=[...new Set(sourceIds)].sort(),versions:Record<string,string>={};
  for(const id of ids){const source=resolveFullMemoryEvidence(store,id,at,currentUserEventId);if(!source)throw new Error('行为选择引用了未感知、已撤销或不可用材料');versions[id]=sourceVersion(source);}return {ids,versions};
}
function accessible(store:Store,ids:string[],versions:Record<string,string>|undefined,at:number,currentUserEventId?:string,automatic=false):boolean {
  return ids.length>0&&ids.every(id=>{const source=resolveFullMemoryEvidence(store,id,at,currentUserEventId);return !!source&&(!versions||versions[id]===sourceVersion(source))&&(!automatic||sourceAllowsAutomaticRecall(store,id,at));});
}
function choices(store:Store,at:number):ChoiceRow[]{return store.db.prepare(`SELECT j.* FROM behavior_choice_journal j JOIN runs r ON r.id=j.run_id WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.seq DESC`).all(at,at) as unknown as ChoiceRow[];}
function practices(store:Store,at:number):PracticeRow[]{return store.db.prepare(`SELECT j.* FROM behavior_practice_journal j JOIN runs r ON r.id=j.run_id WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.seq DESC`).all(at,at) as unknown as PracticeRow[];}
function practiceBasisCurrent(store:Store,row:PracticeRow,at:number):boolean{
  const current=store.db.prepare('SELECT status FROM memory_items WHERE key=?').get(row.memory_key) as {status:string}|undefined;
  return !!current&&!['superseded','suppressed'].includes(current.status)&&!unresolvedInterpretationRevisions(store,JSON.parse(row.source_ids),row.occurred_at,at).length;
}
function rowAvailable(store:Store,row:ChoiceRow|PracticeRow,at:number,currentUserEventId?:string,automatic=false){
  if(automatic){
    if(unresolvedInterpretationRevisions(store,JSON.parse(row.source_ids),row.occurred_at,at).length)return false;
    if('memory_key' in row){
      // A merely rewritten suggestion cannot dictate a new choice. An explicitly
      // superseded basis, however, must not remain an automatically active rule.
      if(!practiceBasisCurrent(store,row,at))return false;
    }
  }
  return accessible(store,JSON.parse(row.source_ids),JSON.parse(row.source_versions),at,currentUserEventId,automatic);
}
function candidateVersion(memory:MemoryItem):string{return hash([memory.key,memory.content,memory.sourceIds.slice().sort(),memory.topic??'做事经验']);}
function candidateItems(store:Store,at:number,currentUserEventId?:string,automatic=false):MemoryItem[]{
  return (store.db.prepare("SELECT body FROM memory_items WHERE status='active' AND json_extract(body,'$.kind')='procedure' ORDER BY updated_at DESC,key").all() as {body:string}[])
    .map(row=>JSON.parse(row.body) as MemoryItem).filter(memory=>memory.occurredAt<=at&&memory.updatedAt<=at&&memory.layer!=='archive'
      &&(memory.retention==='ongoing'||memory.validUntil===null||memory.validUntil>at)
      &&accessible(store,memory.sourceIds,undefined,at,currentUserEventId,automatic)
      &&(!automatic||!unresolvedInterpretationRevisions(store,memory.sourceIds,memory.updatedAt,at).length));
}
function candidateSurface(memory:MemoryItem):PracticeCandidate{return {candidate:memory.content,topic:memory.topic??'做事经验',reason:memory.reason,at:memory.updatedAt};}
const candidateIdentity=(memory:MemoryItem)=>hash([memory.content,memory.topic??'做事经验']);
function counts<T>(items:T[],key:(item:T)=>string):Map<string,number>{const result=new Map<string,number>();for(const item of items){const k=key(item);result.set(k,(result.get(k)??0)+1);}return result;}
function practiceSurface(row:PracticeRow,store:Store,at:number):AdoptedPractice{return {practice:row.practice!,topic:row.topic,reason:practiceBasisCurrent(store,row,at)?row.reason:'当时曾采用这个做法；后来相关依据有了修正，需要重新考虑它是否仍适用。\n'+row.reason,at:row.occurred_at,...(row.revisit_when?{revisitWhen:row.revisit_when}:{})};}
/** Existing procedure memories stay candidates; no background run may claim an adopted disposition. */
export function commitBehaviorContinuity(store:Store,rawChoice:BehaviorChoice|undefined,rawPractices:PracticeUpdate[],ctx:BehaviorCommitContext,at:number):{choices:number;practices:number} {
  const choice=validateBehaviorChoice(rawChoice),updates=validatePracticeUpdates(rawPractices);if(!choice&&!updates.length)return {choices:0,practices:0};time(at);assertRun(store,ctx,at);
  if(updates.length&&(!ctx.sourcesByPracticeUpdate||ctx.sourcesByPracticeUpdate.length!==updates.length))throw new Error('每个经验回应须独立解析依据');
  const pendingChoices:Array<{body:string;source:ReturnType<typeof sourceSnapshot>;dedup:string}>=[];
  if(choice){const {evidence,...natural}=choice,source=sourceSnapshot(store,ctx.choiceSourceIds??[],at,ctx.currentUserEventId),body=JSON.stringify(natural),dedup=hash([body,source.ids,source.versions]);
    const previous=choices(store,at)[0];
    if(previous?.body===body){if(!rowAvailable(store,previous,at,ctx.currentUserEventId))throw new Error('不能用重复心理重建已不可回想的旧选择');}
    else if(!store.db.prepare('SELECT 1 FROM behavior_choice_journal WHERE dedup=?').get(dedup))pendingChoices.push({body,source,dedup});}
  const pendingPractices:Array<{update:PracticeUpdate;memory:MemoryItem;source:ReturnType<typeof sourceSnapshot>;dedup:string;version:string}>=[];
  const candidates=candidateItems(store,at,ctx.currentUserEventId),claimed=new Set<string>();
  for(const [index,update] of updates.entries()){
    const priorRun=store.db.prepare('SELECT * FROM behavior_practice_journal WHERE run_id=? AND candidate=?').all(ctx.runId,update.candidate) as unknown as PracticeRow[];
    if(priorRun.length){
      const prior=priorRun.find(row=>(update.topic===undefined||row.topic===update.topic)&&row.action===update.action&&row.reason===update.reason&&row.practice===(update.action==='defer'?null:update.practice??update.candidate)&&row.revisit_when===(update.revisitWhen??null));
      if(prior)continue;throw new Error('同一回合已提交过不同的经验回应');
    }
    const displayed=ctx.shownCandidateReferences?.filter(ref=>ref.kind==='candidate'&&ref.entry.candidate===update.candidate&&(update.topic===undefined||ref.entry.topic===update.topic))??[];
    if(displayed.length!==1)throw new Error('只能回应本轮实际展开过并保留来源快照的完整经验候选');
    resolveBehaviorSources(store,displayed[0],at,{currentUserEventId:ctx.currentUserEventId});
    const matching=candidates.filter(memory=>memory.content===update.candidate&&(update.topic===undefined||(memory.topic??'做事经验')===update.topic));
    if(matching.length!==1)throw new Error('经验候选已变化、不可用或有歧义，请重新查看');const memory=matching[0];
    if(claimed.has(memory.key))throw new Error('同轮不能重复回应同一个经验候选');claimed.add(memory.key);
    const source=sourceSnapshot(store,[...memory.sourceIds,...ctx.sourcesByPracticeUpdate![index]],at,ctx.currentUserEventId),version=candidateVersion(memory);
    const dedup=hash([memory.key,version,update.action,update.reason,update.practice??null,update.revisitWhen??null,source.ids,source.versions]);
    if(!store.db.prepare('SELECT 1 FROM behavior_practice_journal WHERE dedup=?').get(dedup))pendingPractices.push({update,memory,source,dedup,version});
  }
  for(const {body,source,dedup} of pendingChoices)store.db.prepare('INSERT INTO behavior_choice_journal(run_id,event_id,dedup,body,occurred_at,source_ids,source_versions) VALUES (?,?,?,?,?,?,?)').run(ctx.runId,ctx.triggerEventId,dedup,body,at,JSON.stringify(source.ids),JSON.stringify(source.versions));
  for(const {update,memory,source,dedup,version} of pendingPractices)store.db.prepare(`INSERT INTO behavior_practice_journal
    (run_id,event_id,dedup,memory_key,candidate_version,candidate,topic,action,reason,practice,revisit_when,occurred_at,source_ids,source_versions) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ctx.runId,ctx.triggerEventId,dedup,memory.key,version,memory.content,memory.topic??'做事经验',update.action,update.reason,update.action==='defer'?null:update.practice??update.candidate,update.revisitWhen??null,at,JSON.stringify(source.ids),JSON.stringify(source.versions));
  return {choices:pendingChoices.length,practices:pendingPractices.length};
}
export function behaviorContinuityContext(store:Store,query:string,at:number,options:{currentUserEventId?:string;maxBytes?:number;limit?:number;automatic?:boolean;includeDeferred?:boolean}={}):BehaviorContinuityContext {
  time(at);if(typeof query!=='string'||query.length>2000)throw new Error('行为查找文字过长');const maxBytes=integer(options.maxBytes,7000,128,24_000),limit=integer(options.limit,4,1,12),automatic=options.automatic!==false;
  const result:BehaviorContinuityContext={practiceCandidates:[],adoptedPractices:[],omitted:{choices:0,candidates:0,practices:0}};
  const latestChoice=choices(store,at)[0];if(latestChoice&&rowAvailable(store,latestChoice,at,options.currentUserEventId,automatic)){
    const choice={...JSON.parse(latestChoice.body),at:latestChoice.occurred_at};if(Buffer.byteLength(JSON.stringify({...result,choice}))<=maxBytes)result.choice=choice;else result.omitted.choices=1;
  }
  const latest=new Map<string,PracticeRow>();for(const row of practices(store,at))if(!latest.has(row.memory_key))latest.set(row.memory_key,row);
  const candidateCounts=counts(candidateItems(store,at,options.currentUserEventId),candidateIdentity);
  const allPending=candidateItems(store,at,options.currentUserEventId,automatic).filter(memory=>{const decision=latest.get(memory.key);return !decision||decision.candidate_version!==candidateVersion(memory)||options.includeDeferred&&decision.action==='defer';});
  // Different host keys do not give the role a way to distinguish identical
  // natural candidates. Omit ambiguity instead of choosing an arbitrary source
  // or breaking ordinary context construction for the entire character.
  const pending=allPending.filter(memory=>candidateCounts.get(candidateIdentity(memory))===1);
  pending.sort((a,b)=>evidenceScore(b.content+' '+b.topic,query)-evidenceScore(a.content+' '+a.topic,query)||b.updatedAt-a.updatedAt);
  const allAdopted=[...latest.values()].filter(row=>row.action!=='defer'&&row.practice&&rowAvailable(store,row,at,options.currentUserEventId,automatic));
  const adoptedCounts=counts(allAdopted,row=>hash(practiceSurface(row,store,at)));
  const adopted=allAdopted.filter(row=>adoptedCounts.get(hash(practiceSurface(row,store,at)))===1);
  adopted.sort((a,b)=>evidenceScore(b.practice+' '+b.topic,query)-evidenceScore(a.practice+' '+a.topic,query)||b.seq-a.seq);
  for(const row of adopted){const entry=practiceSurface(row,store,at);if(result.adoptedPractices.length<limit&&Buffer.byteLength(JSON.stringify({...result,adoptedPractices:[...result.adoptedPractices,entry]}))<=maxBytes)result.adoptedPractices.push(entry);}
  for(const memory of pending){const entry=candidateSurface(memory);if(result.practiceCandidates.length<limit&&Buffer.byteLength(JSON.stringify({...result,practiceCandidates:[...result.practiceCandidates,entry]}))<=maxBytes)result.practiceCandidates.push(entry);}
  result.omitted.candidates=allPending.length-result.practiceCandidates.length;result.omitted.practices=allAdopted.length-result.adoptedPractices.length;return result;
}
export function resolvePracticeCandidateSources(store:Store,candidate:string,at:number,options:{topic?:string;currentUserEventId?:string}={}):string[]{
  const matching=candidateItems(store,at,options.currentUserEventId).filter(memory=>memory.content===candidate&&(options.topic===undefined||(memory.topic??'做事经验')===options.topic));
  if(matching.length!==1)throw new Error('没有找到当前准确的经验候选');return [...matching[0].sourceIds];
}

function currentReferences(store:Store,at:number,currentUserEventId?:string):BehaviorReference[]{
  const result:BehaviorReference[]=[],latestChoice=choices(store,at)[0],allPractices=practices(store,at),latest=new Map<string,PracticeRow>();
  for(const row of allPractices)if(!latest.has(row.memory_key))latest.set(row.memory_key,row);
  if(latestChoice&&rowAvailable(store,latestChoice,at,currentUserEventId))result.push({kind:'choice',entry:{...JSON.parse(latestChoice.body),at:latestChoice.occurred_at},sourceIds:JSON.parse(latestChoice.source_ids),sourceVersions:JSON.parse(latestChoice.source_versions),version:hash(['choice',latestChoice.seq,latestChoice.body])});
  for(const memory of candidateItems(store,at,currentUserEventId)){
    const source=sourceSnapshot(store,memory.sourceIds,at,currentUserEventId);
    result.push({kind:'candidate',entry:candidateSurface(memory),sourceIds:source.ids,sourceVersions:source.versions,
      version:hash(['candidate',candidateVersion(memory),memory.revision,memory.updatedAt,memory.reason,latest.get(memory.key)?.seq??null,source.versions])});
  }
  for(const row of latest.values())if(row.action!=='defer'&&row.practice&&rowAvailable(store,row,at,currentUserEventId))result.push({kind:'practice',entry:practiceSurface(row,store,at),sourceIds:JSON.parse(row.source_ids),sourceVersions:JSON.parse(row.source_versions),version:hash(['practice',row.seq,row.practice,row.reason,row.revisit_when])});
  return result;
}
const entryKey=(value:BehaviorReference)=>hash([value.kind,value.entry]);
/** Host sidecar captured alongside the original pre-call context. Never project this into role prose. */
export function captureBehaviorReferences(store:Store,context:BehaviorContinuityContext,at:number,options:{currentUserEventId?:string}={}):BehaviorReference[]{
  time(at);const current=currentReferences(store,at,options.currentUserEventId),wanted:Array<{kind:BehaviorReference['kind'];entry:BehaviorReference['entry']}>=[
    ...(context.choice?[{kind:'choice' as const,entry:context.choice}]:[]),...context.practiceCandidates.map(entry=>({kind:'candidate' as const,entry})),...context.adoptedPractices.map(entry=>({kind:'practice' as const,entry}))];
  return wanted.map(item=>{const exact=current.filter(ref=>ref.kind===item.kind&&hash(ref.entry)===hash(item.entry));if(exact.length!==1)throw new Error('行为上下文已变化或有歧义，请重新读取');return exact[0];});
}
/** Exact revision plus all source hashes, including source changes with unchanged natural text. */
export function resolveBehaviorSources(store:Store,reference:BehaviorReference,at:number,options:{currentUserEventId?:string}={}):string[]{
  time(at);if(!reference||!['choice','candidate','practice'].includes(reference.kind)||typeof reference.version!=='string'||!Array.isArray(reference.sourceIds))throw new Error('行为回想引用无效');
  const exact=currentReferences(store,at,options.currentUserEventId).filter(ref=>entryKey(ref)===entryKey(reference)&&ref.version===reference.version);
  if(exact.length!==1||hash(exact[0].sourceIds)!==hash(reference.sourceIds)||hash(exact[0].sourceVersions)!==hash(reference.sourceVersions))throw new Error('行为认识或其来源已经变化，请重新查看');
  return [...exact[0].sourceIds];
}
/** Explicit recall includes deferred candidates and adopted practices, with bounded pagination. */
export function queryPractices(store:Store,query:string,at:number,options:{offset?:number;limit?:number;maxBytes?:number;currentUserEventId?:string}={}):{entries:BehaviorReference[];total:number;hasMore:boolean;nextOffset?:number} {
  time(at);if(typeof query!=='string'||query.length>2000)throw new Error('经验查找文字过长');
  const offset=integer(options.offset,0,0,1_000_000),limit=integer(options.limit,8,1,20),maxBytes=integer(options.maxBytes,28_000,1000,64_000);
  const latest=new Map<string,PracticeRow>();for(const row of practices(store,at))if(!latest.has(row.memory_key))latest.set(row.memory_key,row);
  const allCandidates=candidateItems(store,at,options.currentUserEventId),candidateCounts=counts(allCandidates,candidateIdentity);
  const candidates=allCandidates.filter(memory=>candidateCounts.get(candidateIdentity(memory))===1).filter(memory=>{const decision=latest.get(memory.key);return !decision||decision.candidate_version!==candidateVersion(memory)||decision.action==='defer';});
  const wanted=new Set(candidates.map(memory=>hash(candidateSurface(memory))));
  const score=(ref:BehaviorReference)=>evidenceScore(JSON.stringify(ref.entry),query);
  const references=currentReferences(store,at,options.currentUserEventId),referenceCounts=counts(references,entryKey);
  const available=references.filter(ref=>referenceCounts.get(entryKey(ref))===1&&ref.kind!=='choice'&&(ref.kind==='practice'||wanted.has(hash(ref.entry)))&&(!query||score(ref)>0));
  available.sort((a,b)=>score(b)-score(a)||b.entry.at-a.entry.at||a.version.localeCompare(b.version));
  const entries:BehaviorReference[]=[];
  for(const ref of available.slice(offset,offset+limit)){if(Buffer.byteLength(JSON.stringify([...entries,ref]))>maxBytes)break;entries.push(ref);}
  if(!entries.length&&offset<available.length)throw new Error('这项经验的来源较多，请提高回想容量后重试');
  const next=offset+entries.length,hasMore=next<available.length;return {entries,total:available.length,hasMore,...(hasMore?{nextOffset:next}:{})};
}
/** Attach to deliberate raw-memory recalls so even that route cannot imply adoption. */
export function procedureRecallStatus(store:Store,memory:MemoryItem,at:number):'candidate'|'accepted'|'adapted'|'deferred'|undefined {
  if(memory.kind!=='procedure')return;const decision=practices(store,at).find(row=>row.memory_key===memory.key&&row.candidate_version===candidateVersion(memory));
  if(!decision||!rowAvailable(store,decision,at))return 'candidate';return decision.action==='accept'?'accepted':decision.action==='adapt'?'adapted':'deferred';
}
export function behaviorContinuityAudit(store:Store,options:{now?:number;limit?:number}={}):{choices:Array<Omit<BehaviorChoice,'evidence'>&{at:number;seq:number;sourceIds:string[];current:boolean;available:boolean}>;practices:Array<PracticeCandidate&{seq:number;action:PracticeUpdate['action'];practice?:string;decisionReason:string;sourceIds:string[];current:boolean;available:boolean}>} {
  const now=options.now??Date.now();time(now);const limit=integer(options.limit,50,1,300),allChoices=choices(store,now),allPractices=practices(store,now),latest=new Map<string,number>();
  for(const row of allPractices)if(!latest.has(row.memory_key))latest.set(row.memory_key,row.seq);
  return {choices:allChoices.slice(0,limit).map(row=>({...JSON.parse(row.body),at:row.occurred_at,seq:row.seq,sourceIds:JSON.parse(row.source_ids),current:row.seq===allChoices[0]?.seq,available:rowAvailable(store,row,now)})),
    practices:allPractices.slice(0,limit).map(row=>({candidate:row.candidate,topic:row.topic,reason:row.reason,at:row.occurred_at,seq:row.seq,action:row.action,...(row.practice?{practice:row.practice}:{}),decisionReason:row.reason,sourceIds:JSON.parse(row.source_ids),current:latest.get(row.memory_key)===row.seq,available:rowAvailable(store,row,now)}))};
}
