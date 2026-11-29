import {privateStatementAboutQqMember} from './qq-introductions.ts';
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Decision, Observation } from './types.ts';
import type { MemoryItem, MemoryLayer, MemorySelection, MemoryConsolidationContext, MemoryConsolidationDecision, MemoryEvidence, MemoryTopic, MemoryCatalog, MemoryDiagnostic } from './memory-types.ts';
import { DAY, bounded, evidenceScore, memoryCutoff, memoryEvidence, resolveMemoryEvidence, resolveFullMemoryEvidence, syncMemoryEvidence } from './memory-evidence.ts';
import { groupMemoryEvidence, validateMemoryAttention, validateMemoryTierChange } from './memory-consolidation.ts';
import { projectMemoryTime } from './memory-time.ts';
import { markSemanticDirty, memorySemanticObject, readSemanticLinks, semanticDiagnostics, semanticEnabled } from './semantic-store.ts';
import { selectCognition, cognitionRevision } from './cognition-store.ts';
import { isWorkingMemoryCaptureCurrent } from './working-memory.ts';
import { initializeMemoryLifecycleStorage, memoryHistoricalSources, memorySourceAncestry, memorySourceIsRevoked, sourceAllowsAutomaticRecall, type MemoryAccessMode } from './memory-lifecycle.ts';
import { interpretationRevisions, unresolvedInterpretationRevisions, hasNewIndependentEvidence, type InterpretationRevision } from './knowledge-revisions.ts';
export { memoryEvidence, searchExperiences, readExperiences } from './memory-evidence.ts';

type Revision={id:number;jobId:string|null;key:string;operation:string;before:MemoryItem|null;after:MemoryItem;reason:string;sourceIds:string[];at:number;revision:number;canRestore?:boolean};
const revision=(store:Store)=>store.get<number>('memory_revision')??0;
function atomic<T>(store:Store,fn:()=>T):T{const name=`memory_${randomUUID().replaceAll('-','')}`;store.db.exec(`SAVEPOINT ${name}`);try{const result=fn();store.db.exec(`RELEASE ${name}`);return result;}catch(error){store.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);throw error;}}
export function initializeMemoryStorage(store:Store):void{
  store.db.exec(`CREATE TABLE IF NOT EXISTS memory_items (
    key TEXT PRIMARY KEY,id TEXT NOT NULL,layer TEXT NOT NULL,status TEXT NOT NULL,owner_set INTEGER NOT NULL DEFAULT 0,
    valid_until INTEGER,retention TEXT NOT NULL,updated_at INTEGER NOT NULL,body TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS memory_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,job_id TEXT,key TEXT NOT NULL,operation TEXT NOT NULL,before_body TEXT,
    after_body TEXT NOT NULL,reason TEXT NOT NULL,source_ids TEXT NOT NULL,created_at INTEGER NOT NULL,revision INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS memory_revision_key ON memory_revisions(key,id);
  CREATE TABLE IF NOT EXISTS memory_evidence_index (seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,source_type TEXT NOT NULL,source_id TEXT NOT NULL,occurred_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS memory_suppressed_sources (source_id TEXT PRIMARY KEY,key TEXT NOT NULL,created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS memory_jobs (
    id TEXT PRIMARY KEY,status TEXT NOT NULL,started_at INTEGER,finished_at INTEGER,from_seq INTEGER NOT NULL,through_seq INTEGER NOT NULL,
    revision INTEGER NOT NULL,summary TEXT,error TEXT,usage TEXT,snapshot TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,due_at INTEGER NOT NULL,run_id TEXT,proposal TEXT
  ); CREATE TABLE IF NOT EXISTS memory_contexts (
    id TEXT PRIMARY KEY,run_id TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,revision INTEGER NOT NULL,input TEXT NOT NULL,
    prompt TEXT NOT NULL,selection TEXT NOT NULL,prompt_bytes INTEGER NOT NULL,provider TEXT
  ); CREATE TABLE IF NOT EXISTS memory_job_steps (
    id TEXT PRIMARY KEY,job_id TEXT NOT NULL,run_id TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,
    started_at INTEGER NOT NULL,finished_at INTEGER,input TEXT,output TEXT,usage TEXT,error TEXT
  ); CREATE INDEX IF NOT EXISTS memory_steps_job ON memory_job_steps(job_id,started_at);`);
  if(!(store.db.prepare('PRAGMA table_info(memory_contexts)').all() as any[]).some(column=>column.name==='provider'))store.db.exec('ALTER TABLE memory_contexts ADD COLUMN provider TEXT');
  if(!(store.db.prepare('PRAGMA table_info(memory_contexts)').all() as any[]).some(column=>column.name==='audit'))store.db.exec('ALTER TABLE memory_contexts ADD COLUMN audit TEXT');
  if(!(store.db.prepare('PRAGMA table_info(memory_jobs)').all() as any[]).some(column=>column.name==='proposal'))store.db.exec('ALTER TABLE memory_jobs ADD COLUMN proposal TEXT');
  initializeMemoryLifecycleStorage(store);
}
function item(store:Store,key:string):MemoryItem|undefined{const row=store.db.prepare('SELECT body FROM memory_items WHERE key=?').get(key) as any;return row?JSON.parse(row.body):undefined;}
function write(store:Store,next:MemoryItem,before:MemoryItem|undefined,operation:string,reason:string,now:number,jobId:string|null=null):void{
  store.db.prepare(`INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET layer=excluded.layer,status=excluded.status,owner_set=excluded.owner_set,valid_until=excluded.valid_until,retention=excluded.retention,updated_at=excluded.updated_at,body=excluded.body`).run(next.key,next.id,next.layer,next.status,next.ownerSet?1:0,next.validUntil,next.retention,next.updatedAt,JSON.stringify(next));
  store.db.prepare('INSERT INTO memory_revisions(job_id,key,operation,before_body,after_body,reason,source_ids,created_at,revision) VALUES (?,?,?,?,?,?,?,?,?)').run(jobId,next.key,operation,before?JSON.stringify(before):null,JSON.stringify(next),reason,JSON.stringify(next.sourceIds),now,next.revision);
  markSemanticDirty(store,now);
}
function text(value:unknown,label:string,max=2400):asserts value is string{if(typeof value!=='string'||!value.trim()||value.length>max||value.includes('\0'))throw new Error(`${label} must be nonempty text up to ${max} characters`);}
function active(memory:MemoryItem,now:number):boolean{return memory.status==='active'&&memory.occurredAt<=now&&(memory.retention==='ongoing'||memory.validUntil===null||memory.validUntil>now);}
function sourceSafe(store:Store,memory:MemoryItem,now:number,currentUserEventId?:string):boolean{return memory.ownerSet||memory.sourceIds.length>0&&memory.sourceIds.every(id=>!!resolveMemoryEvidence(store,id,now,currentUserEventId));}
function capturedSource(store:Store,id:string,captured:MemoryEvidence|undefined,context:MemoryConsolidationContext):MemoryEvidence{
  const source=resolveFullMemoryEvidence(store,id,context.now);
  if(!captured||!source||source.kind!==captured.kind||source.at!==captured.at||source.acquiredAt!==captured.acquiredAt||source.sourceEventId!==captured.sourceEventId||context.evidenceCeiling!==undefined&&source.seq>context.evidenceCeiling)throw new Error('Memory source is private, forgotten, absent or outside the captured context');
  if(captured.offset!==undefined){
    const offset=captured.offset;
    if(!Number.isSafeInteger(offset)||offset<0||!captured.text.length||source.text.slice(offset,offset+captured.text.length)!==captured.text||captured.originalChars!==undefined&&captured.originalChars!==source.text.length||captured.nextOffset!==undefined&&captured.nextOffset!==offset+captured.text.length)throw new Error('Memory source fragment does not match its original record');
  }else if(source.text!==captured.text&&resolveMemoryEvidence(store,id,context.now)?.text!==captured.text)throw new Error('Memory source does not match its captured text');
  return captured;
}

/** Preserve the legacy table as audit. Migration is intentionally conservative and content-idempotent. */
export function migrateMemories(store:Store,now:number):void{
  initializeMemoryStorage(store);if(store.get('memory_migration_v1'))return;
  atomic(store,()=>{if(store.get('memory_migration_v1'))return;syncMemoryEvidence(store,now);let count=0;
    for(const row of store.db.prepare('SELECT * FROM memories ORDER BY created_at').all() as any[]){if(item(store,row.key))continue;
      const owner=!!row.owner_set||row.source_event_id==='owner';
      const possible=`event:${row.source_event_id}`;const original=resolveMemoryEvidence(store,possible,now);
      const sources=original?[original.id]:[];const old=row.created_at+7*DAY<=now;
      const reason=owner?'迁移管理员明确设定；继续优先保留。':sources.length?(old?'旧细节已超过近期窗口，留档待按需回想。':'旧记忆作为近期候选，尚未经过长期意义整理。'):'旧条目缺少可核验的角色知情来源；仅保留审计，不自动召回。';
      const next:MemoryItem={id:row.id,key:row.key,kind:row.kind,content:row.content,confidence:row.confidence,reason,sourceIds:sources,layer:owner?'long':old||!sources.length?'archive':'recent',retention:owner?'stable':'dated',validUntil:owner?null:row.created_at+7*DAY,occurredAt:row.created_at,createdAt:row.created_at,updatedAt:now,revision:revision(store)+1,status:row.deleted?'suppressed':'active',ownerSet:owner};
      store.set('memory_revision',next.revision);write(store,next,undefined,'migration',reason,now);count++;
      if(row.deleted)for(const id of sources)store.db.prepare('INSERT OR IGNORE INTO memory_suppressed_sources VALUES (?,?,?)').run(id,row.key,now);
    }
    store.set('memory_migration_v1',{at:now,count,policy:'owner-long; evidence-backed-recent; old-or-unverified-archive; legacy-preserved'});
  });
}
export function listMemoryItems(store:Store,options:{layer?:MemoryLayer;status?:MemoryItem['status'];limit?:number}={}):MemoryItem[]{
  const limit=Math.max(1,Math.min(options.limit??500,2000));return(store.db.prepare(`SELECT body FROM memory_items WHERE (? IS NULL OR layer=?) AND (? IS NULL OR status=?) ORDER BY owner_set DESC,updated_at DESC,key LIMIT ?`).all(options.layer??null,options.layer??null,options.status??null,options.status??null,limit) as any[]).map(row=>JSON.parse(row.body));
}
const CORE_MAX_ITEMS=6,CORE_MAX_BYTES=6000;
const KIND_TOPICS:Record<MemoryItem['kind'],string>={user_fact:'用户明确告知的信息',impression:'主观印象',experience:'亲历事件',self_knowledge:'自我认识',procedure:'做事经验'};
function allItems(store:Store):MemoryItem[]{return(store.db.prepare('SELECT body FROM memory_items ORDER BY owner_set DESC,updated_at DESC,key').all() as {body:string}[]).map(row=>JSON.parse(row.body));}
export function visibleMemoryItems(store:Store,now:number,currentUserEventId?:string):MemoryItem[]{return allItems(store).filter(memory=>memory.status==='active'&&memory.occurredAt<=now&&sourceSafe(store,memory,now,currentUserEventId)).map(memory=>projectMemoryTime(memory,memory.sourceIds.map(id=>resolveMemoryEvidence(store,id,now,currentUserEventId)).filter((source):source is MemoryEvidence=>!!source),now,store.persona.timezone));}
const visibleItems=visibleMemoryItems;
function topicOf(memory:MemoryItem):string{return memory.topic?.trim()||KIND_TOPICS[memory.kind];}
function coreEligible(memory:MemoryItem,now:number):boolean{return active(memory,now)&&memory.layer==='long'&&memory.retention==='stable';}
function coreCandidates(items:MemoryItem[],now:number):MemoryItem[]{
  const explicit=items.filter(memory=>coreEligible(memory,now)&&(memory.core===true||memory.ownerSet));
  // Older records did not carry an explicit attention flag. Preserve a small,
  // deterministic compatibility set without treating every old fact as core.
  const legacy=items.filter(memory=>coreEligible(memory,now)&&memory.core===undefined&&!memory.ownerSet&&['user_fact','self_knowledge'].includes(memory.kind)).slice(0,4);
  return [...explicit,...legacy].sort((a,b)=>Number(b.ownerSet)-Number(a.ownerSet)||Number(b.core===true)-Number(a.core===true)||a.createdAt-b.createdAt||a.key.localeCompare(b.key));
}
function topicsFor(items:MemoryItem[],now:number):MemoryTopic[]{
  const coreKeys=new Set(coreCandidates(items,now).map(memory=>memory.key));
  const groups=new Map<string,MemoryItem[]>();for(const memory of items){const topic=topicOf(memory);groups.set(topic,[...(groups.get(topic)??[]),memory]);}
  return [...groups].map(([topic,members])=>({topic,count:members.length,coreCount:members.filter(memory=>coreKeys.has(memory.key)).length,
    keys:members.slice(0,8).map(memory=>memory.key),recallCues:[...new Set(members.flatMap(memory=>memory.recallCue?[memory.recallCue]:[]))].slice(0,3),sourceIds:[...new Set(members.flatMap(memory=>memory.sourceIds))].slice(0,3),
    temporalNotes:[...new Set(members.flatMap(memory=>memory.temporal?.references.length?[`来源 ${memory.temporal.sourceDates.join('、')}；${memory.temporal.note}`]:[]))].slice(0,3)}))
    .sort((a,b)=>b.coreCount-a.coreCount||b.count-a.count||a.topic.localeCompare(b.topic));
}
function catalogFrom(store:Store,items:MemoryItem[],now:number):MemoryCatalog{
  const candidates=coreCandidates(items,now),core=bounded(candidates,CORE_MAX_BYTES,CORE_MAX_ITEMS),allTopics=topicsFor(items,now),topics=bounded(allTopics,12_000,40);
  return{revision:revision(store),core,topics,counts:{visible:items.length,coreCandidates:candidates.length,coreLoaded:core.length,topicCount:allTopics.length},omitted:{core:candidates.length-core.length,topics:allTopics.length-topics.length},budget:{coreMaxItems:CORE_MAX_ITEMS,coreMaxBytes:CORE_MAX_BYTES,coreBytes:core.reduce((bytes,memory)=>bytes+Buffer.byteLength(JSON.stringify(memory)),0)}};
}
/** A discoverable catalog of character-visible memories, independent of the last 500 UI rows. */
export function memoryCatalog(store:Store,now:number,currentUserEventId?:string):MemoryCatalog{return catalogFrom(store,visibleItems(store,now,currentUserEventId),now);}
function accessMode(store:Store,key:string):MemoryAccessMode{return (store.db.prepare('SELECT mode FROM memory_access WHERE key=?').get(key) as {mode:MemoryAccessMode}|undefined)?.mode??'automatic';}
function attentionProtected(memory:MemoryItem):boolean{return memory.ownerSet||memory.core===true||memory.retention==='ongoing';}
function automaticMemory(store:Store,memory:MemoryItem,now:number,revisions:InterpretationRevision[]):boolean{return accessMode(store,memory.key)!=='recall_only'&&memory.sourceIds.every(id=>sourceAllowsAutomaticRecall(store,id,now))&&(memory.ownerSet||!unresolvedInterpretationRevisions(store,memory.sourceIds,memory.updatedAt,now,revisions).length);}
/** Decay changes accessibility, never evidence, confidence, promises or the underlying record. */
function readilyAvailable(store:Store,memory:MemoryItem,now:number):boolean{
  if(attentionProtected(memory)||memory.retention==='stable')return true;
  const retention=store.persona.cognitiveProfile?.memoryRetention??.5;
  const days=memory.layer==='long'?14+166*retention:2+10*retention;
  return now-memory.occurredAt<days*DAY;
}
export function selectMemories(store:Store,query:string,now:number,currentUserEventId?:string):MemorySelection{
  const revisions=interpretationRevisions(store,now);
  const eligible=visibleItems(store,now,currentUserEventId).filter(memory=>memory.kind!=='procedure'&&automaticMemory(store,memory,now,revisions)),catalog=catalogFrom(store,eligible,now),core=catalog.core;
  const ranked=eligible.map(memory=>({memory,score:evidenceScore([memory.content,memory.key,memory.topic??'',memory.recallCue??''].join(' '),query)})).sort((a,b)=>b.score-a.score||b.memory.updatedAt-a.memory.updatedAt||a.memory.key.localeCompare(b.memory.key));
  // Only one-hop expansion from this input's lexical hits; never reuse another query's scores.
  const seeds=new Set(ranked.filter(r=>r.score>0).slice(0,8).map(r=>`memory:${r.memory.key}`));
  const semanticKeys=new Set<string>();
  if(seeds.size&&semanticEnabled('memory_index'))for(const link of readSemanticLinks(store,'memory_index',eligible.map(m=>memorySemanticObject(m,store,now)),{subjects:[...seeds],now})){
    if(['unrelated','uncertain'].includes(link.relation))continue;
    const target=seeds.has(link.subjectId)?link.targetId:link.subjectId;
    semanticKeys.add(target.slice('memory:'.length));
  }
  for(const row of ranked)if(row.score===0&&semanticKeys.has(row.memory.key))row.score=.5;
  ranked.sort((a,b)=>b.score-a.score||b.memory.updatedAt-a.memory.updatedAt||a.memory.key.localeCompare(b.memory.key));
  const coreKeys=new Set(core.map(memory=>memory.key));
  const recentCandidates=ranked.filter(({memory,score})=>active(memory,now)&&readilyAvailable(store,memory,now)&&memory.layer==='recent'&&(score>0||memory.temporal?.status!=='past_due_unknown'&&(memory.retention==='ongoing'||now-memory.occurredAt<DAY)));
  const recent=bounded(recentCandidates.map(value=>value.memory),9000,12);
  const longCandidates=ranked.filter(({memory,score})=>active(memory,now)&&readilyAvailable(store,memory,now)&&memory.layer==='long'&&!coreKeys.has(memory.key)&&score>0);
  // Core uses the same long-memory budget and is inserted first, never evicted by keyword hits.
  const long=bounded([...core,...longCandidates.map(value=>value.memory)],9000,10);
  const selected=new Set([...recent,...long].map(memory=>memory.key));
  const indexCandidates=ranked.filter(({memory,score})=>!selected.has(memory.key)&&score>0);
  const index=bounded(indexCandidates.map(({memory})=>({key:memory.key,content:active(memory,now)&&readilyAvailable(store,memory,now)?memory.content.slice(0,160):memory.recallCue??`关于${topicOf(memory)}的一段经历，可按需回想。`,sourceIds:memory.sourceIds.slice(0,4),temporal:memory.temporal})),3000,8);
  const topics=bounded(catalog.topics,3000,8);
  const scores=new Map(ranked.map(value=>[value.memory.key,value.score]));
  const reasons:NonNullable<MemorySelection['reasons']>=[...recent,...long].map(memory=>({key:memory.key,reason:coreKeys.has(memory.key)?memory.ownerSet?'owner':memory.core===true?'core':'legacy_core':scores.get(memory.key)===.5&&semanticKeys.has(memory.key)?'semantic_related':(scores.get(memory.key)??0)>0?'related':memory.retention==='ongoing'?'ongoing':'recent',...((scores.get(memory.key)??0)>0?{score:scores.get(memory.key)}:{})}));
  return{revision:revision(store),recent,long,index,core,topics,reasons,omitted:{core:catalog.omitted.core,recent:recentCandidates.length-recent.length,long:longCandidates.length-(long.length-core.length),topics:catalog.counts.topicCount-topics.length,index:indexCandidates.length-index.length}};
}
/** Restricted read-only lookup for a consolidation worker; memory summaries are not source evidence. */
export function queryMemories(store:Store,now:number,options:{query?:string;keys?:string[];topic?:string;layer?:MemoryLayer;limit?:number;offset?:number;currentUserEventId?:string}={}):{items:MemoryItem[];total:number;nextOffset:number|null;revision:number}{
  if(options.query!==undefined&&(typeof options.query!=='string'||options.query.length>500))throw new Error('Memory query must contain at most 500 characters');
  if(options.keys!==undefined&&(!Array.isArray(options.keys)||options.keys.length>20||options.keys.some(key=>typeof key!=='string'||key.length>120)))throw new Error('At most 20 memory keys');
  if(options.topic!==undefined&&(typeof options.topic!=='string'||options.topic.length>60))throw new Error('Invalid memory topic');
  if(options.layer!==undefined&&!['recent','long','archive'].includes(options.layer))throw new Error('Invalid memory layer');
  const limit=options.limit??12,offset=options.offset??0;if(!Number.isSafeInteger(limit)||limit<1||limit>20||!Number.isSafeInteger(offset)||offset<0)throw new Error('Memory pagination requires limit 1–20 and nonnegative offset');
  const candidates=visibleItems(store,now,options.currentUserEventId).filter(memory=>(!options.keys||options.keys.includes(memory.key))&&(!options.topic||topicOf(memory)===options.topic)&&(!options.layer||(active(memory,now)?memory.layer:'archive')===options.layer));
  const scored=candidates.map(memory=>({memory,score:options.query?evidenceScore([memory.content,memory.key,topicOf(memory),memory.recallCue??''].join(' '),options.query):0}));
  if(options.query&&!options.keys&&semanticEnabled('memory_index')){
    const seeds=new Set(scored.filter(r=>r.score>0).sort((a,b)=>b.score-a.score).slice(0,8).map(r=>`memory:${r.memory.key}`));
    if(seeds.size){const related=new Set(readSemanticLinks(store,'memory_index',candidates.map(m=>memorySemanticObject(m,store,now)),{subjects:[...seeds],now}).filter(l=>!['unrelated','uncertain'].includes(l.relation)).flatMap(l=>[l.subjectId,l.targetId]));
      for(const row of scored)if(row.score===0&&related.has(`memory:${row.memory.key}`))row.score=.5;
    }
  }
  const rows=scored.filter(value=>!options.query||value.score>0).sort((a,b)=>b.score-a.score||a.memory.key.localeCompare(b.memory.key));
  const revisions=interpretationRevisions(store,now);
  const items:MemoryItem[]=[];let bytes=0;for(const {memory} of rows.slice(offset,offset+limit)){
    const recalled=!memory.ownerSet&&unresolvedInterpretationRevisions(store,memory.sourceIds,memory.updatedAt,now,revisions).length
      ?{...memory,content:'这是当时的理解，后来有了新的澄清，不能直接当作现在的结论。\n'+memory.content}:memory;
    const size=Buffer.byteLength(JSON.stringify(recalled));if(bytes+size>24_000)break;items.push(recalled);bytes+=size;
  }
  return{items,total:rows.length,nextOffset:offset+items.length<rows.length?offset+items.length:null,revision:revision(store)};
}
export function diagnoseMemory(store:Store,now:number):{scope:'structural';issues:MemoryDiagnostic[];counts:{items:number;issues:number;warnings:number}}{
  const items=allItems(store),issues:MemoryDiagnostic[]=[],duplicates=new Map<string,string[]>();
  for(const memory of items.filter(memory=>memory.status==='active')){
    const normalized=memory.content.toLowerCase().replace(/[\s\p{P}]/gu,'');if(normalized)duplicates.set(normalized,[...(duplicates.get(normalized)??[]),memory.key]);
    if(!sourceSafe(store,memory,now))issues.push({code:'unavailable_source',severity:'warning',keys:[memory.key],message:'来源缺失、已屏蔽或当前不可知；不会自动召回。',sourceIds:memory.sourceIds});
    const timed=projectMemoryTime(memory,memory.sourceIds.map(id=>resolveMemoryEvidence(store,id,now)).filter((source):source is MemoryEvidence=>!!source),now,store.persona.timezone);
    if(timed.temporal?.status==='past_due_unknown')issues.push({code:'ongoing_past_deadline',severity:'warning',keys:[memory.key],message:'原约定日期已过，结果未知；需要核对后续进展，不能当作今天的待办或断言已经结束。'});
    else if(memory.retention==='ongoing'&&now-memory.occurredAt>14*DAY)issues.push({code:'ongoing_needs_review',severity:'info',keys:[memory.key],message:'持续事项的最新来源已超过 14 天，请核对是否仍在进行；系统未判定结果。'});
    if(memory.core===true&&!coreEligible(memory,now))issues.push({code:'invalid_core',severity:'warning',keys:[memory.key],message:'核心标记不满足有效的长期稳定记忆条件，未作为核心加载。'});
  }
  for(const keys of duplicates.values())if(keys.length>1)issues.push({code:'duplicate_content',severity:'info',keys,message:'正文规范化后相同，可检查是否重复；不代表已判断语义矛盾。'});
  const catalog=memoryCatalog(store,now);if(catalog.omitted.core)issues.push({code:'core_budget',severity:'warning',keys:coreCandidates(visibleItems(store,now),now).filter(memory=>!catalog.core.some(selected=>selected.key===memory.key)).map(memory=>memory.key),message:`核心候选超过 ${CORE_MAX_ITEMS} 条或 ${CORE_MAX_BYTES} 字节预算，有 ${catalog.omitted.core} 条未常驻。`});
  return{scope:'structural',issues:issues.slice(0,100),counts:{items:items.length,issues:issues.length,warnings:issues.filter(issue=>issue.severity==='warning').length}};
}
const cursorKey=(tier:MemoryConsolidationContext['tier'])=>tier==='light'?'memory_light_cursor':'memory_cursor';
function consolidationCursor(store:Store,tier:MemoryConsolidationContext['tier']):number{return store.get<number>(cursorKey(tier))??(tier==='light'?store.get<number>('memory_cursor'):undefined)??0;}
export function buildMemoryConsolidationContext(store:Store,now:number,limit=40,tier:MemoryConsolidationContext['tier']='deep'):MemoryConsolidationContext|null{
  syncMemoryEvidence(store,now);const fromSeq=consolidationCursor(store,tier);
  const rows=store.db.prepare('SELECT seq,id FROM memory_evidence_index WHERE seq>? ORDER BY seq LIMIT ?').all(fromSeq,Math.max(1,Math.min(limit,200))) as {seq:number;id:string}[];
  if(!rows.length)return null;
  const fragment=(source:MemoryEvidence,maxChars:number):MemoryEvidence=>source.text.length<=maxChars?source:{...source,text:source.text.slice(0,maxChars),offset:0,nextOffset:maxChars,originalChars:source.text.length,truncated:true};
  const candidates=rows.map(row=>resolveFullMemoryEvidence(store,row.id,now)).filter((value):value is MemoryEvidence=>!!value&&!value.aliasOf);
  // A CJK record's old 8000-character preview could itself exceed the entire
  // batch allowance. Start with a resumable fragment so the cursor can advance.
  const evidence=bounded(candidates.map(source=>fragment(source,3000)),20_000,limit);
  // Never advance beyond a visible record that did not fit this batch's context budget.
  const supplied=new Set(evidence.map(value=>value.id));let throughSeq=fromSeq;
  for(const row of rows){const source=resolveMemoryEvidence(store,row.id,now);if(source&&!source.aliasOf&&!supplied.has(row.id))break;throughSeq=row.seq;}
  const actual=evidence.filter(value=>value.seq<=throughSeq);const query=actual.map(value=>value.text).join('\n');
  const memoryCandidates=visibleItems(store,now).sort((a,b)=>Number(b.core===true)-Number(a.core===true)||evidenceScore(b.content,query)-evidenceScore(a.content,query)||b.updatedAt-a.updatedAt);
  const memories=bounded(memoryCandidates,10_000,40);
  const historicalIds=[...new Set(memories.flatMap(memory=>memory.sourceIds))].filter(id=>!actual.some(source=>source.id===id));
  const historical=historicalIds.slice(0,100).map(id=>resolveFullMemoryEvidence(store,id,now)).filter((value):value is MemoryEvidence=>!!value);
  const sourceEvidence=bounded(historical.map(source=>fragment(source,1000)),6000,100);
  const evidenceCeiling=Number((store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM memory_evidence_index').get() as any).n);
  const originalPersona=store.persona;
  const selectedCognition=selectCognition(store,query,now);
  const resident=selectedCognition.resident.map(({id,summary})=>({id,summary}));
  const relatedCandidates=(selectedCognition.mode==='package'?selectedCognition.directory:selectedCognition.relevant).filter(entry=>!resident.some(item=>item.id===entry.id)).map(({id,summary})=>({id,summary}));
  const related=bounded(relatedCandidates,Math.max(0,6000-Buffer.byteLength(JSON.stringify(resident))),4);
  const cognition={revision:selectedCognition.revision,resident,related,omitted:(selectedCognition.mode==='package'?selectedCognition.omitted.directory:selectedCognition.omitted.relevant)+relatedCandidates.length-related.length};
  // The authored cognition tree is now authoritative, not the migration's old persona copy.
  const persona={name:originalPersona.name.slice(0,200),personality:[],values:[],desires:[],timezone:originalPersona.timezone};
  const budget={maxContextBytes:48_000,maxEvidenceBytes:20_000,maxMemoriesBytes:10_000,maxSourceEvidenceBytes:6000,
    omitted:{batchEvidence:candidates.length-actual.length,memories:memoryCandidates.length-memories.length,historicalSources:historicalIds.length-sourceEvidence.length,personaEntries:originalPersona.personality.length-persona.personality.length+originalPersona.values.length-persona.values.length+originalPersona.desires.length-persona.desires.length},personaNameTruncated:persona.name!==originalPersona.name};
  const context={instanceId:store.config.id,now,fromSeq,throughSeq,tier,revision:revision(store),cutoff:memoryCutoff(store),evidenceCeiling,persona,cognition,evidence:actual,memories,sourceEvidence,budget};
  if(Buffer.byteLength(JSON.stringify(context))>budget.maxContextBytes)throw new Error('Initial memory context exceeds 48000 bytes');
  if(candidates.length&&throughSeq===fromSeq)throw new Error('Memory evidence metadata exceeds the initial context budget');
  return context;
}
export function isMemoryConsolidationContextCurrent(store:Store,context:MemoryConsolidationContext):boolean{
  if(context.kind==='workspace')return !!context.workspace&&context.instanceId===store.config.id&&isWorkingMemoryCaptureCurrent(store,context.workspace,context.now);
  return context.instanceId===store.config.id&&context.revision===revision(store)&&context.cutoff===memoryCutoff(store)&&context.fromSeq===consolidationCursor(store,context.tier)&&(!context.cognition||context.cognition.revision===cognitionRevision(store,context.now));
}
export function commitMemoryConsolidation(store:Store,context:MemoryConsolidationContext,decision:MemoryConsolidationDecision,jobId:string,now:number):{revision:number;changes:number;throughSeq:number}{
  if(context.kind==='workspace'||decision.workspaceSummary!==undefined)throw new Error('Workspace summaries cannot update durable memories or their cursors');
  return atomic(store,()=>{
    const committed=store.get<{decision:string;revision:number;changes:number;throughSeq:number}>(`memory_commit:${jobId}`);
    if(committed){if(committed.decision!==JSON.stringify(decision))throw new Error('Memory job already committed different content');return{revision:committed.revision,changes:committed.changes,throughSeq:committed.throughSeq};}
    const job=store.db.prepare('SELECT status,summary FROM memory_jobs WHERE id=?').get(jobId) as any;
    if(job?.status==='done'){if(job.summary!==decision.summary)throw new Error('Memory job already committed different content');return{revision:revision(store),changes:0,throughSeq:context.throughSeq};}
    if(!isMemoryConsolidationContextCurrent(store,context)||now<context.now)throw new Error('Memory context is stale: revision or cutoff changed');
    text(decision.summary,'summary',2400);if(!Array.isArray(decision.changes)||decision.changes.length>40)throw new Error('At most 40 memory changes');
    if(Buffer.byteLength(JSON.stringify(decision))>40_000)throw new Error('Memory decision exceeds 40000 bytes');
    const supplied=groupMemoryEvidence(context);const seen=new Set<string>();
    // Verify every supplied span, not only the final fragment for a cited id.
    // A valid later read must never hide a forged preview or another fragment.
    for(const [id,fragments] of supplied)for(const fragment of fragments)capturedSource(store,id,fragment,context);
    const nextRevision=revision(store)+1;
    for(const change of decision.changes){text(change.key,'key',120);text(change.reason,'reason',1200);if(seen.has(change.key))throw new Error('Duplicate memory key');seen.add(change.key);
      const before=item(store,change.key);if(before?.ownerSet||before?.status==='suppressed')throw new Error('Owner or suppressed memory cannot be overwritten');
      validateMemoryTierChange(context,change,before);
      if(!Array.isArray(change.sourceIds)||!change.sourceIds.length||change.sourceIds.length>16||new Set(change.sourceIds).size!==change.sourceIds.length)throw new Error('Memory changes require 1–16 unique sources');
      const sources=change.sourceIds.flatMap(id=>{const fragments=supplied.get(id);if(!fragments?.length)throw new Error('Memory source is private, forgotten, absent or outside the captured context');return fragments;});
      if(!['upsert','archive','supersede'].includes(change.operation))throw new Error('Invalid memory operation');
      if(change.operation!=='upsert'&&!before)throw new Error('Cannot archive or supersede unknown memory');
      if(!before&&!change.content)throw new Error('New memory needs content');
      const kind=change.kind??before?.kind??'experience',layer=change.operation==='archive'?'archive':change.layer??before?.layer??'recent';
      if(change.operation==='upsert'&&layer!=='archive'&&unresolvedInterpretationRevisions(store,change.sourceIds,context.now,now).length)throw new Error('Memory interpretation was explicitly corrected; reread its clarification before replacing the summary');
      if(!['user_fact','impression','experience','self_knowledge','procedure'].includes(kind)||!['recent','long','archive'].includes(layer))throw new Error('Invalid memory kind or layer');
      if(before&&before.kind!==kind)throw new Error('Cannot silently change a memory fact or impression category');
      if(change.operation==='upsert'&&kind==='user_fact'&&sources.some(source=>privateStatementAboutQqMember(store,source.sourceEventId)))
        throw new Error('群友介绍属于第三方转述，不能作为通信者本人属性的依据。');
      if(change.operation==='upsert'&&kind==='user_fact'&&!sources.some(source=>source.kind==='user_message'))throw new Error('User facts require a received user message source');
      const content=change.content??before!.content;text(content,'content');
      if(change.operation==='upsert'&&sources.some(source=>source.kind==='dream')&&(!['experience','impression'].includes(kind)||!/(梦|dream)/i.test(content)))throw new Error('Dream evidence must remain explicitly a dream');
      let confidence=change.confidence??before?.confidence??.7;if(!Number.isFinite(confidence)||confidence<0||confidence>1||(change.operation==='upsert'&&kind==='impression'&&confidence>.85))throw new Error('Invalid memory confidence');
      if(before&&change.operation==='upsert'&&!hasNewIndependentEvidence(store,before.sourceIds,change.sourceIds,now))confidence=Math.min(confidence,before.confidence);
      const retention=change.retention??before?.retention??(layer==='long'?'stable':'dated');if(!['ongoing','dated','stable'].includes(retention))throw new Error('Invalid memory retention');
      const occurredAt=change.operation==='upsert'?Math.max(...sources.map(source=>source.at)):before!.occurredAt;
      const validUntil=change.operation!=='upsert'?before!.validUntil:change.validUntil!=null?change.validUntil:retention==='ongoing'?null:layer==='recent'&&retention==='dated'?occurredAt+7*DAY:null;
      if(validUntil!==null&&(!Number.isSafeInteger(validUntil)||validUntil<0))throw new Error('Invalid memory validity time');
      const attention=change.operation==='upsert'?validateMemoryAttention({...change,layer,retention,validUntil},before,sources,now):{...(before?.topic?{topic:before.topic}:{}),...(before?.recallCue?{recallCue:before.recallCue}:{}),core:false};
      const next:MemoryItem={id:before?.id??randomUUID(),key:change.key,kind,layer,content,reason:change.reason,sourceIds:change.operation==='upsert'?change.sourceIds:[...new Set([...(before?.sourceIds??[]),...change.sourceIds])],confidence,retention,validUntil,occurredAt,createdAt:before?.createdAt??now,updatedAt:now,revision:nextRevision,status:change.operation==='supersede'?'superseded':'active',ownerSet:false,...attention};
      write(store,next,before,change.operation,change.reason,now,jobId);
    }
    store.set('memory_revision',nextRevision);store.set(cursorKey(context.tier),context.throughSeq);
    store.set(context.tier==='light'?'memory_last_light_at':'memory_last_consolidated_at',now);
    store.db.prepare("UPDATE memory_jobs SET status='done',finished_at=?,summary=?,error=NULL WHERE id=?").run(now,decision.summary,jobId);
    store.db.prepare("UPDATE runs SET status='completed',finished_at=?,decision=?,error=NULL WHERE id=(SELECT run_id FROM memory_jobs WHERE id=?)").run(now,JSON.stringify(decision),jobId);
    store.set(`memory_commit:${jobId}`,{decision:JSON.stringify(decision),revision:nextRevision,changes:decision.changes.length,throughSeq:context.throughSeq});
    return{revision:nextRevision,changes:decision.changes.length,throughSeq:context.throughSeq};
  });
}
/** Caller may already own the character-turn transaction; savepoints preserve atomicity. */
export function ingestMemoryCandidates(store:Store,memories:Decision['memories'],trigger:Observation,now:number,topics:Record<string,string>={}):void{
  if(!memories?.length)return;atomic(store,()=>{for(const candidate of memories){const before=item(store,candidate.key);if(before?.ownerSet||before?.status==='suppressed')continue;
    // Existing consolidated knowledge is changed only by background consolidation
    // and its required review. This turn's original evidence remains in the ledger.
    if(before?.status==='active'&&before.layer==='long')continue;
    if(before&&before.kind!==candidate.kind)throw new Error('Memory key cannot change category');
    const naturalTopic=topics[candidate.key];
    if(naturalTopic!==undefined&&(typeof naturalTopic!=='string'||!naturalTopic.trim()||naturalTopic.length>120||naturalTopic.includes('\0')))throw new Error('Memory topic must be bounded natural text');
    const eventSource=`event:${trigger.id}`;
    const psychology=store.db.prepare("SELECT id FROM narrative_entries WHERE source_event_id=? AND author='character' AND kind='psychology' ORDER BY seq DESC LIMIT 1").get(trigger.id) as {id:string}|undefined;
    const original=resolveMemoryEvidence(store,`message-read:${trigger.id}`,now)??resolveMemoryEvidence(store,eventSource,now,trigger.kind==='user_message'?trigger.id:undefined)??(psychology?resolveMemoryEvidence(store,psychology.id,now):undefined);
    if(!original)continue;
    const batchIds=trigger.kind==='user_message'&&Array.isArray(trigger.body.readBatchEventIds)?trigger.body.readBatchEventIds.filter((id):id is string=>typeof id==='string'):[];
    // The runtime splits opened messages into at most 16 source-backed inputs.
    // Never invent a narrower provenance set for an oversized legacy batch.
    if(batchIds.length>16)continue;
    const batchSources=batchIds.map(id=>resolveMemoryEvidence(store,`message-read:${id}`,now)).filter((value):value is MemoryEvidence=>!!value);
    const sources=batchSources.length?batchSources:[original],sourceIds=[...new Set(sources.map(source=>source.id))];
    if(candidate.kind==='user_fact'&&sources.some(source=>privateStatementAboutQqMember(store,source.sourceEventId)))continue;
    const next:MemoryItem={id:before?.id??randomUUID(),key:candidate.key,kind:candidate.kind,layer:'recent',content:candidate.content,reason:'角色当下提出的近期记忆候选，等待后台整理。',sourceIds,confidence:candidate.kind==='impression'?Math.min(candidate.confidence,.85):candidate.confidence,retention:'dated',validUntil:now+7*DAY,occurredAt:Math.max(...sources.map(source=>source.at)),createdAt:before?.createdAt??now,updatedAt:now,revision:revision(store)+1,status:'active',ownerSet:false,
      ...(before?.core!==undefined?{core:false}:{}),...(naturalTopic?{topic:naturalTopic}:before?.topic?{topic:before.topic}:{}),...(before?.recallCue?{recallCue:before.recallCue}:{})};
    if(before?.content===next.content&&before?.topic===next.topic&&sourceIds.every(source=>before.sourceIds.includes(source)))continue;store.set('memory_revision',next.revision);write(store,next,before,'candidate',next.reason,now);
  }});
}
/** An administrator can withdraw faulty outbound prose without erasing the
 * shared event (which may also contain the person's genuine incoming message).
 * Original dialogue, ledger, and revision bodies remain immutable audit data. */
export function quarantineChatMessages(store:Store,messageIds:number[],now:number):{messageIds:number[];sourceIds:string[];retiredMemories:string[]} {
  if(!messageIds.length||messageIds.length>500||messageIds.some(id=>!Number.isSafeInteger(id)||id<1))throw new Error('Select 1–500 existing outbound messages');
  return atomic(store,()=>{
    const messages=[...new Set(messageIds)].map(id=>{
      const message=store.db.prepare('SELECT id,batch_id,direction FROM messages WHERE id=?').get(id) as {id:number;batch_id:string;direction:string}|undefined;
      if(!message||message.direction!=='out')throw new Error('Only outbound character messages can be quarantined');
      if(store.db.prepare('SELECT 1 FROM reminders WHERE message_id=?').get(id))throw new Error('Reminder delivery records cannot be quarantined as chat');
      return message;
    }).filter(message=>!memorySourceIsRevoked(store,`message:${message.id}`));
    if(!messages.length)return {messageIds:[],sourceIds:[],retiredMemories:[]};
    const sources=new Set(messages.map(message=>`message:${message.id}`)),batches=new Set(messages.map(message=>message.batch_id));
    for(const row of store.db.prepare("SELECT id,kind,body FROM narrative_entries WHERE kind IN ('speech','delivery','psychology')").all() as {id:string;kind:string;body:string}[]){
      const entry=JSON.parse(row.body);
      if(sources.has(`message:${entry.details?.messageId}`)||row.kind==='psychology'&&[...batches].some(batch=>row.id.startsWith(batch+':')))sources.add(row.id);
    }
    const key=`chat-quarantine:${randomUUID()}`,reason='管理员隔离历史异常聊天；原始记录保留供审计。';
    for(const id of sources)store.db.prepare('INSERT OR IGNORE INTO memory_suppressed_sources VALUES (?,?,?)').run(id,key,now);
    const nextRevision=revision(store)+1,retiredMemories:string[]=[];
    for(const dependent of allItems(store))if(!dependent.ownerSet&&dependent.status==='active'&&dependent.sourceIds.some(id=>memorySourceIsRevoked(store,id))){
      write(store,{...dependent,layer:'archive',status:'superseded',revision:nextRevision,updatedAt:now,reason},dependent,'source_revoked',reason,now);
      retiredMemories.push(dependent.key);
    }
    store.set('memory_revision',nextRevision);
    // The narrator's free-form rolling summary has no sentence-level provenance.
    // Discard this rebuildable cache, never guess a clean replacement history.
    store.set(key,{at:now,messageIds:messages.map(m=>m.id),sourceIds:[...sources],retiredMemories,previousContinuity:store.get('narrative_continuity')??null});
    store.db.prepare("DELETE FROM meta WHERE key IN ('narrative_continuity','narrative_continuity_updated_at','narrative_continuity_scene_at')").run();
    markSemanticDirty(store,now);
    return {messageIds:messages.map(m=>m.id),sourceIds:[...sources],retiredMemories};
  });
}

export function suppressMemory(store:Store,key:string,content:string|null,now:number):MemoryItem{
  text(key,'key',120);if(content!==null)text(content,'content',1200);
  return atomic(store,()=>{const before=item(store,key);
    if(before?.ownerSet&&(content===null?before.status==='suppressed':before.status==='active'&&before.content===content))return before;
    const sources=memoryHistoricalSources(store,key);
    if(pendingReminderDependsOn(store,sources))throw new Error('Cancel the pending reminder explicitly before revoking its source memory');
    for(const id of sources)store.db.prepare('INSERT OR IGNORE INTO memory_suppressed_sources VALUES (?,?,?)').run(id,key,now);
    const next:MemoryItem={id:before?.id??randomUUID(),key,kind:before?.kind??'user_fact',layer:content===null?'archive':'long',content:content??'',reason:content===null?'管理员屏蔽；历史来源不再用于回忆。':'管理员明确纠正，优先使用此版本。',sourceIds:[],confidence:1,retention:'stable',validUntil:null,occurredAt:now,createdAt:before?.createdAt??now,updatedAt:now,revision:revision(store)+1,status:content===null?'suppressed':'active',ownerSet:true,core:content!==null,...(before?.topic?{topic:before.topic}:{}),...(before?.recallCue?{recallCue:before.recallCue}:{})};
    store.set('memory_revision',next.revision);write(store,next,before,content===null?'suppress':'owner_set',next.reason,now);
    // A mixed-source summary cannot safely keep only its unrevoked half without
    // a new, evidence-backed rewrite. Retire it; unrelated sources are unchanged.
    for(const dependent of allItems(store))if(dependent.key!==key&&!dependent.ownerSet&&dependent.status==='active'&&dependent.sourceIds.some(id=>memorySourceIsRevoked(store,id))){
      const reason='该条记忆依赖已撤销的来源，退出角色记忆；原记录仅作管理员审计。';
      write(store,{...dependent,layer:'archive',status:'superseded',revision:next.revision,updatedAt:now,reason},dependent,'source_revoked',reason,now);
    }
    return next;
  });
}
function pendingReminderDependsOn(store:Store,sources:string[]):boolean{
  const pending=store.db.prepare("SELECT source_event_id FROM reminders WHERE status='pending'").all() as {source_event_id:string}[];
  if(!pending.length||!sources.length)return false;
  const ancestry=memorySourceAncestry(store,sources);
  return pending.some(row=>ancestry.has(row.source_event_id)||ancestry.has(`event:${row.source_event_id}`));
}
/** Move between ordinary attention and deliberate recall, without deleting any evidence. */
export function setMemoryAccess(store:Store,key:string,mode:MemoryAccessMode,now:number,reason?:string):{key:string;mode:MemoryAccessMode;revision:number;sourceIds:string[];note:string}{
  text(key,'key',120);if(!['automatic','recall_only'].includes(mode))throw new Error('Memory access must be automatic or recall_only');
  if(reason!==undefined)text(reason,'reason',1200);
  return atomic(store,()=>{
    const before=item(store,key);if(!before||before.status!=='active'||!sourceSafe(store,before,now))throw new Error('Memory access requires an active memory with available sources');
    const sourceIds=memoryHistoricalSources(store,key),note=mode==='recall_only'?'退出自动上下文，原始经历与记忆仍可主动检索；并未删除。':'恢复自动检索资格；是否进入当次上下文仍取决于时间、相关性与注意范围。';
    if(mode==='recall_only'){
      if(attentionProtected(before)||pendingReminderDependsOn(store,sourceIds))throw new Error('Core, owner-set or ongoing commitments cannot be demoted to recall-only');
      const denied=new Set(sourceIds);
      for(const memory of allItems(store))if(memory.key!==key&&memory.status==='active'&&attentionProtected(memory)&&memory.sourceIds.some(id=>[...memorySourceAncestry(store,[id])].some(source=>denied.has(source))))throw new Error('A protected memory shares these sources; separate its evidence before changing access');
    }
    if(accessMode(store,key)===mode)return{key,mode,revision:revision(store),sourceIds,note};
    const nextRevision=revision(store)+1,why=reason??note;
    store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET mode=excluded.mode,source_ids=excluded.source_ids,reason=excluded.reason,updated_at=excluded.updated_at,revision=excluded.revision').run(key,mode,JSON.stringify(sourceIds),why,now,nextRevision);
    // Access is not a belief edit. Keeping the exact stored body also preserves
    // the evidence-reviewed learned-cognition projection and its explicit reads.
    store.db.prepare('INSERT INTO memory_revisions(job_id,key,operation,before_body,after_body,reason,source_ids,created_at,revision) VALUES (NULL,?,?,?,?,?,?,?,?)').run(key,`access_${mode}`,JSON.stringify(before),JSON.stringify(before),why,JSON.stringify(sourceIds),now,nextRevision);
    store.set('memory_revision',nextRevision);markSemanticDirty(store,now);
    return{key,mode,revision:nextRevision,sourceIds,note};
  });
}
export function listMemoryRevisions(store:Store,key?:string):Revision[]{return(store.db.prepare('SELECT * FROM memory_revisions WHERE (? IS NULL OR key=?) ORDER BY id DESC LIMIT 300').all(key??null,key??null) as any[]).map(row=>({id:row.id,jobId:row.job_id,key:row.key,operation:row.operation,before:row.before_body?JSON.parse(row.before_body):null,after:JSON.parse(row.after_body),reason:row.reason,sourceIds:JSON.parse(row.source_ids),at:row.created_at,revision:row.revision}));}
export function restoreMemoryRevision(store:Store,key:string,requested:number,now:number):MemoryItem{
  return atomic(store,()=>{const current=item(store,key);const change=listMemoryRevisions(store,key).find(change=>change.revision===requested);const old=change?.operation.startsWith('access_')?undefined:change?.after;
    if(!current||!old||current.ownerSet||current.status==='suppressed'||old.ownerSet||old.status!=='active'||!sourceSafe(store,old,now))throw new Error('Memory version cannot be restored: owner, suppression or source boundary');
    const next={...old,revision:revision(store)+1,updatedAt:now,reason:`管理员恢复记忆版本 ${requested}；原始历史未回退。`};store.set('memory_revision',next.revision);write(store,next,current,'restore',next.reason,now);return next;
  });
}
export function recordMemoryContext(store:Store,runId:string,input:unknown,prompt:string,now:number,audit?:{memorySelection?:MemorySelection;cognition?:unknown;sourceIds?:string[];intentionIds?:string[]}):void{
  const value=input as any;const selection:MemorySelection=audit?.memorySelection??value?.memorySelection??value?.memoryContext??value?.memory??{revision:revision(store),recent:[],long:[],index:[]};
  store.db.prepare('INSERT INTO memory_contexts(id,run_id,created_at,revision,input,prompt,selection,prompt_bytes,provider,audit) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO NOTHING').run(randomUUID(),runId,now,selection.revision??revision(store),JSON.stringify(input),prompt,JSON.stringify(selection),Buffer.byteLength(prompt),store.config.provider??null,audit?JSON.stringify(audit):null);
}
export function readMemoryContext(store:Store,idOrRunId:string):unknown{const row=store.db.prepare('SELECT c.*,r.status,r.purpose FROM memory_contexts c LEFT JOIN runs r ON r.id=c.run_id WHERE c.id=? OR c.run_id=?').get(idOrRunId,idOrRunId) as any;return row?{id:row.id,runId:row.run_id,at:row.created_at,revision:row.revision,status:row.status??null,purpose:row.purpose??null,provider:row.provider??null,input:JSON.parse(row.input),prompt:row.prompt,selection:JSON.parse(row.selection),audit:row.audit?JSON.parse(row.audit):null,calls:store.db.prepare('SELECT ordinal,mode,started_at,finished_at,status,usage,error FROM character_calls WHERE run_id=? ORDER BY ordinal').all(row.run_id)}:null;}
export function memoryOverview(store:Store,now:number):unknown{
  const counts={recent:0,long:0,archive:0};for(const row of store.db.prepare("SELECT CASE WHEN retention!='ongoing' AND valid_until IS NOT NULL AND valid_until<=? THEN 'archive' ELSE layer END AS layer,count(*) AS n FROM memory_items WHERE status='active' GROUP BY 1").all(now) as any[])counts[row.layer as MemoryLayer]=row.n;
  const last=store.db.prepare('SELECT status FROM memory_jobs ORDER BY rowid DESC LIMIT 1').get() as any;
  return{counts,revision:revision(store),cursor:store.get<number>('memory_cursor')??0,lightCursor:consolidationCursor(store,'light'),lastLightAt:store.get('memory_last_light_at')??null,lastConsolidatedAt:store.get('memory_last_consolidated_at')??null,lastJobStatus:last?.status??null,contextCount:(store.db.prepare('SELECT count(*) AS n FROM memory_contexts').get() as any).n};
}
export function memorySnapshot(store:Store,now:number):unknown{
  const items=listMemoryItems(store);const revisions=listMemoryRevisions(store).map(change=>{const current=items.find(value=>value.key===change.key);return{...change,canRestore:!change.operation.startsWith('access_')&&!!current&&!current.ownerSet&&current.status!=='suppressed'&&!change.after.ownerSet&&change.after.status==='active'&&sourceSafe(store,change.after,now)};});
  const jobs=(store.db.prepare("SELECT id,status,coalesce(json_extract(snapshot,'$.kind'),'consolidation') AS kind,coalesce(json_extract(snapshot,'$.tier'),'deep') AS tier,started_at AS startedAt,finished_at AS finishedAt,from_seq AS fromSeq,through_seq AS throughSeq,summary,error,attempts,due_at AS dueAt,proposal FROM memory_jobs ORDER BY rowid DESC LIMIT 50").all() as any[]).map(row=>({...row,proposal:row.proposal?JSON.parse(row.proposal):null,
    steps:(store.db.prepare('SELECT id,run_id AS runId,kind,status,started_at AS startedAt,finished_at AS finishedAt,input,output,usage,error FROM memory_job_steps WHERE job_id=? ORDER BY started_at,rowid').all(row.id) as any[]).map(step=>({...step,input:step.input?JSON.parse(step.input):null,output:step.output?JSON.parse(step.output):null,usage:step.usage?JSON.parse(step.usage):null}))}));
  const contexts=(store.db.prepare('SELECT c.id,c.run_id AS runId,c.created_at AS at,c.revision,c.selection,c.prompt_bytes AS promptBytes,c.provider,r.status,r.purpose FROM memory_contexts c LEFT JOIN runs r ON r.id=c.run_id ORDER BY c.rowid DESC LIMIT 50').all() as any[]).map(({selection,...row})=>{const value=JSON.parse(selection);return{...row,recentKeys:(value.recent??[]).map((item:MemoryItem)=>item.key),longKeys:(value.long??[]).map((item:MemoryItem)=>item.key),coreKeys:(value.core??[]).map((item:MemoryItem)=>item.key),topics:value.topics??[],reasons:value.reasons??[],omitted:value.omitted??null,indexCount:value.index?.length??0};});
  const visible=visibleItems(store,now);
  return{...memoryOverview(store,now) as object,items:items.map(value=>({...value,effectiveLayer:active(value,now)?value.layer:'archive',accessMode:accessMode(store,value.key)})),revisions,jobs,contexts,catalog:memoryCatalog(store,now),diagnostics:diagnoseMemory(store,now),
    semantic:{...semanticDiagnostics(store,now),links:readSemanticLinks(store,'memory_index',visible.map(m=>memorySemanticObject(m,store,now)),{enabled:true,now}).slice(0,100)},migration:store.get('memory_migration_v1')??null};
}
