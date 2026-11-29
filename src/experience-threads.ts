import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import { evidenceScore, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { validateNaturalEvidence, type NaturalEvidenceReference } from './subjective-evidence.ts';

export const CONCERN_STATUSES = ['active', 'waiting', 'shelved', 'explained', 'resolved', 'reopened'] as const;
export const ACTIVITY_STATUSES = ['planned', 'attempting', 'progressing', 'blocked', 'completed', 'abandoned'] as const;
export type ThreadKind = 'concern' | 'activity';
export type ThreadStatus = typeof CONCERN_STATUSES[number] | typeof ACTIVITY_STATUSES[number];
export const THREAD_STATUS_LABELS: Record<ThreadStatus, string> = {
  active:'正在处理', waiting:'等待信息', shelved:'暂时搁置', explained:'已有解释', resolved:'已解决', reopened:'重新出现',
  planned:'打算进行', attempting:'正在尝试', progressing:'已有进展', blocked:'遇到阻碍', completed:'已经完成', abandoned:'已经放下',
};
export interface ThreadUpdate {
  kind: ThreadKind; topic: string; status: ThreadStatus; why: string;
  relatedSubject?: string; currentChoice?: string; nextCondition?: string; lastOutcome?: string;
  evidence?: NaturalEvidenceReference[];
}
export interface ThreadCommitContext {
  runId:string; triggerEventId:string; sourcesByUpdate:string[][];
  subjectBindings?:Record<string,string>; currentUserEventId?:string;
}
export interface ThreadView extends Omit<ThreadUpdate, 'evidence'> { at:number }
export interface ExperienceThreadsContext { entries:ThreadView[]; omitted:number }
interface Row {
  seq:number; dedup:string; thread_key:string; run_id:string; event_id:string; kind:ThreadKind; topic:string; topic_key:string;
  subject_id:string; related_subject:string|null; status:ThreadStatus; why:string; current_choice:string|null;
  next_condition:string|null; last_outcome:string|null; occurred_at:number; source_ids:string; source_versions:string;
  evidence_keys:string; previous_seq:number|null; version:number;
}
type Evidence = NonNullable<ReturnType<typeof resolveFullMemoryEvidence>>;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize=(value:string)=>value.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase();
const CLOSED=new Set<ThreadStatus>(['resolved','completed','abandoned']);
function text(value:unknown,label:string,max:number):string {
  if(typeof value!=='string'||!value.trim()||value.length>max||/[\x00-\x1f\x7f]/.test(value))throw new Error(`${label}须为 1–${max} 字的自然文字`);
  return value.trim();
}
function time(value:number):void {if(!Number.isSafeInteger(value)||value<0)throw new Error('事项时间无效');}
function integer(value:number|undefined,fallback:number,min:number,max:number,label:string):number {
  const result=value??fallback;if(!Number.isSafeInteger(result)||result<min||result>max)throw new Error(`${label}超出范围`);return result;
}
export function validateThreadUpdates(value:unknown):ThreadUpdate[] {
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>8)throw new Error('每轮最多更新 8 个持续事项');
  const slots=new Set<string>();
  return value.map(raw=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw)||![Object.prototype,null].includes(Object.getPrototypeOf(raw)))throw new Error('持续事项须为对象');
    const item=raw as Record<string,unknown>;
    if(Object.keys(item).some(key=>!['kind','topic','status','why','relatedSubject','currentChoice','nextCondition','lastOutcome','evidence'].includes(key)))throw new Error('持续事项包含不支持的字段');
    if(!['concern','activity'].includes(String(item.kind)))throw new Error('持续事项类型无效');
    const statuses:readonly string[]=item.kind==='concern'?CONCERN_STATUSES:ACTIVITY_STATUSES;
    if(!statuses.includes(String(item.status)))throw new Error('持续事项状态与类型不匹配');
    const update:ThreadUpdate={kind:item.kind as ThreadKind,topic:text(item.topic,'事项主题',180),status:item.status as ThreadStatus,why:text(item.why,'变化缘由',1600)};
    for(const key of ['relatedSubject','currentChoice','nextCondition','lastOutcome'] as const)if(item[key]!==undefined)update[key]=text(item[key],key,key==='relatedSubject'?100:1600);
    if(item.evidence!==undefined)update.evidence=validateNaturalEvidence(item.evidence,'事项变化依据');
    if(update.kind==='activity'&&update.status==='completed'&&!update.lastOutcome)throw new Error('完成活动须说明实际获得的结果');
    if(CLOSED.has(update.status)&&update.nextCondition)throw new Error('已结束事项不能同时保留等待条件；需要继续时应重新打开');
    const slot=hash([update.kind,normalize(update.topic),normalize(update.relatedSubject??'')]);
    if(slots.has(slot))throw new Error('同一回合不能重复更新同一事项');slots.add(slot);return update;
  });
}

export function initializeExperienceThreads(store:Store):void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS experience_thread_aliases (name_key TEXT PRIMARY KEY, subject_id TEXT NOT NULL, display_name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS experience_thread_journal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, dedup TEXT NOT NULL UNIQUE, thread_key TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(id), event_id TEXT NOT NULL REFERENCES events(id),
      kind TEXT NOT NULL, topic TEXT NOT NULL, topic_key TEXT NOT NULL, subject_id TEXT NOT NULL, related_subject TEXT,
      status TEXT NOT NULL, why TEXT NOT NULL, current_choice TEXT, next_condition TEXT, last_outcome TEXT,
      occurred_at INTEGER NOT NULL, source_ids TEXT NOT NULL, source_versions TEXT NOT NULL, evidence_keys TEXT NOT NULL,
      previous_seq INTEGER REFERENCES experience_thread_journal(seq), version INTEGER NOT NULL,
      UNIQUE(thread_key,version)
    );
    CREATE INDEX IF NOT EXISTS experience_thread_current ON experience_thread_journal(thread_key,occurred_at,seq);
    CREATE TRIGGER IF NOT EXISTS experience_thread_no_update BEFORE UPDATE ON experience_thread_journal
      BEGIN SELECT RAISE(ABORT,'experience threads are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS experience_thread_no_delete BEFORE DELETE ON experience_thread_journal
      BEGIN SELECT RAISE(ABORT,'experience threads are append-only'); END;
  `);
}
function assertRun(store:Store,context:ThreadCommitContext,at:number):void {
  const run=store.db.prepare('SELECT event_id,status,purpose,started_at,finished_at FROM runs WHERE id=?').get(context.runId) as {event_id:string;status:string;purpose:string;started_at:number;finished_at:number|null}|undefined;
  if(!run||run.event_id!==context.triggerEventId||run.purpose!=='character'||!['running','completed'].includes(run.status)||run.started_at>at||(run.finished_at!==null&&run.finished_at>at))throw new Error('事项变化只能来自当前可提交的角色回合');
}
function identity(store:Store,subject:string|undefined,bindings?:Record<string,string>):{id:string;name?:string;aliases:string[]} {
  if(!subject)return {id:'',aliases:[]};
  const key=normalize(subject),matching=Object.entries(bindings??{}).filter(([name])=>normalize(name)===key);
  const ids=[...new Set(matching.map(([,id])=>text(id,'对象绑定',240)))];
  if(ids.length>1)throw new Error('事项关联对象有歧义，不能猜测人物身份');
  const prior=store.db.prepare('SELECT subject_id,display_name FROM experience_thread_aliases WHERE name_key=?').get(key) as {subject_id:string;display_name:string}|undefined;
  if(bindings&&!ids.length&&!prior)throw new Error('事项关联对象须使用已知自然名称');
  if(prior&&ids[0]&&prior.subject_id!==ids[0])throw new Error('事项对象已绑定另一身份');
  const id=ids[0]??prior?.subject_id??`named:${hash(key)}`;
  const aliases=[...new Set([key,...Object.entries(bindings??{}).filter(([,value])=>value===id).map(([name])=>normalize(name))])];
  for(const alias of aliases){const existing=store.db.prepare('SELECT subject_id FROM experience_thread_aliases WHERE name_key=?').get(alias) as {subject_id:string}|undefined;if(existing&&existing.subject_id!==id)throw new Error('事项人物别名冲突');}
  return {id,name:prior?.display_name??subject,aliases};
}
function sourceVersion(source:Evidence):string{return hash([source.kind,source.at,source.text,source.sourceEventId,source.aliasOf??null]);}
function sources(store:Store,ids:string[],at:number,currentUserEventId?:string):{ids:string[];versions:Record<string,string>;keys:string[];entries:Evidence[]} {
  if(!Array.isArray(ids)||ids.length>256||ids.some(id=>typeof id!=='string'||!id||id.length>240))throw new Error('事项依据无效');
  const unique=[...new Set(ids)].sort(),versions:Record<string,string>={},keys=new Set<string>(),entries:Evidence[]=[];
  for(const id of unique){const source=resolveFullMemoryEvidence(store,id,at,currentUserEventId);if(!source)throw new Error('事项引用了未感知、已撤销或不可用的经历');versions[id]=sourceVersion(source);keys.add(source.sourceEventId?`event:${source.sourceEventId}`:source.aliasOf??source.id);entries.push(source);}
  return {ids:unique,versions,keys:[...keys].sort(),entries};
}
function rows(store:Store,at:number):Row[] {
  return store.db.prepare(`SELECT j.* FROM experience_thread_journal j JOIN runs r ON r.id=j.run_id
    WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.occurred_at DESC,j.seq DESC`).all(at,at) as unknown as Row[];
}
function heads(store:Store,at:number):Map<string,Row>{const latest=new Map<string,Row>();for(const row of rows(store,at))if(!latest.has(row.thread_key))latest.set(row.thread_key,row);return latest;}
function visible(store:Store,row:Row,at:number,currentUserEventId?:string,automatic=false):boolean {
  const ids=JSON.parse(row.source_ids) as string[],versions=JSON.parse(row.source_versions) as Record<string,string>;
  return ids.length>0&&ids.every(id=>{const source=resolveFullMemoryEvidence(store,id,at,currentUserEventId);return !!source&&versions[id]===sourceVersion(source)&&(!automatic||sourceAllowsAutomaticRecall(store,id,at));});
}
function actualResult(store:Store,source:Evidence,requireSuccess=false):boolean {
  if(['perception','observation'].includes(source.kind))return true;
  if(source.kind!=='tool_result')return false;
  const novel=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(source.id) as {body:string}|undefined;
  const event=novel?undefined:store.db.prepare('SELECT body FROM events WHERE id=?').get(source.sourceEventId) as {body:string}|undefined;
  const body=novel?JSON.parse(novel.body).details:event?JSON.parse(event.body):undefined;
  // A failed/unfinished action is a real observation, but not evidence that the
  // attempted activity succeeded. Memory tools are already excluded by resolver.
  return !!body&&(requireSuccess?['succeeded','completed','success']:['succeeded','completed','success','failed','unknown']).includes(String(body.status));
}
function transition(previous:Row|undefined,update:ThreadUpdate):void {
  if(!previous){if(update.status==='reopened')throw new Error('没有旧事项，不能声明重新出现');return;}
  const before=previous.status,after=update.status;if(before===after)return;
  if(update.kind==='concern'){
    if(before==='resolved'&&after!=='reopened')throw new Error('已解决事项有新变化时须明确重新出现');
    if(after==='reopened'&&!['shelved','explained','resolved'].includes(before))throw new Error('只有搁置、已解释或已解决的事项可以重新出现');
    return;
  }
  if(before==='completed')throw new Error('已完成活动不能回写成未完成；新的尝试须使用新的明确主题');
  if(before==='abandoned'&&!['planned','attempting'].includes(after))throw new Error('恢复已放下的活动须先说明重新打算或尝试');
  if(before==='progressing'&&after==='planned')throw new Error('已有进展不能退写成尚未开始；可记录阻碍或新的尝试');
}
function surface(row:Row):ThreadView {
  return {kind:row.kind,topic:row.topic,status:row.status,why:row.why,at:row.occurred_at,
    ...(row.related_subject?{relatedSubject:row.related_subject}:{}),...(row.current_choice?{currentChoice:row.current_choice}:{}),
    ...(row.next_condition?{nextCondition:row.next_condition}:{}),...(row.last_outcome?{lastOutcome:row.last_outcome}:{})};
}
function content(view:Omit<ThreadView,'at'>):unknown{return [view.kind,normalize(view.topic),view.status,view.why,view.currentChoice??null,view.nextCondition??null,view.lastOutcome??null];}

/** Caller uses the same transaction as state, psychology and run completion. */
export function commitExperienceThreads(store:Store,raw:ThreadUpdate[],context:ThreadCommitContext,at:number):number {
  const updates=validateThreadUpdates(raw);if(!updates.length)return 0;time(at);assertRun(store,context,at);
  if(!Array.isArray(context.sourcesByUpdate)||context.sourcesByUpdate.length!==updates.length)throw new Error('每个事项须独立解析依据');
  const current=heads(store,at),claimed=new Set<string>();
  const pending:Array<{update:ThreadUpdate;entity:ReturnType<typeof identity>;key:string;previous?:Row;source:ReturnType<typeof sources>;dedup:string}>=[];
  for(const [index,rawUpdate] of updates.entries()){
    const entity=identity(store,rawUpdate.relatedSubject,context.subjectBindings),key=hash([rawUpdate.kind,normalize(rawUpdate.topic),entity.id]);
    if(claimed.has(key))throw new Error('人物不同别名不能重复更新同一事项');claimed.add(key);
    const previous=current.get(key),supplied=sources(store,context.sourcesByUpdate[index],at,context.currentUserEventId);
    // Retry identity does not depend on whether the transaction already marked
    // this run complete; source aliases from one event remain one occurrence.
    const dedup=hash([context.runId,key,content(rawUpdate),supplied.keys]);
    if(store.db.prepare('SELECT 1 FROM experience_thread_journal WHERE dedup=?').get(dedup))continue;
    if(previous&&!visible(store,previous,at,context.currentUserEventId))throw new Error('不能猜测或重写已不可回想的持续事项');
    const update:ThreadUpdate={...rawUpdate,...(entity.name?{relatedSubject:entity.name}:{}),
      ...(rawUpdate.currentChoice===undefined&&previous?.current_choice?{currentChoice:previous.current_choice}:{}),
      ...(rawUpdate.nextCondition===undefined&&previous?.next_condition&&!CLOSED.has(rawUpdate.status)?{nextCondition:previous.next_condition}:{}),
      ...(rawUpdate.lastOutcome===undefined&&previous?.last_outcome?{lastOutcome:previous.last_outcome}:{})};
    const previousKeys=new Set(previous?JSON.parse(previous.evidence_keys) as string[]:[]);
    const onlySelfReflection=supplied.entries.length>0&&supplied.entries.every(source=>['psychology','speech','dream'].includes(source.kind));
    if(previous&&hash(content(update))===hash(content(surface(previous)))&&(onlySelfReflection||supplied.keys.every(key=>previousKeys.has(key))))continue;
    transition(previous,update);
    if(!supplied.ids.length)throw new Error('事项变化须来自实际感知或本轮真实心理选择');
    if(update.kind==='activity'&&(update.status==='completed'||rawUpdate.lastOutcome!==undefined)){
      const real=supplied.entries.filter(source=>actualResult(store,source,update.status==='completed'));
      if(!real.length)throw new Error('活动结果须来自实际观察或成功工具回执；心理、台词、梦、用户自述与动作意图不能证明完成');
      if(update.status==='completed'&&previous){
        const prior=JSON.parse(previous.evidence_keys) as string[];
        if(!real.some(source=>(source.acquiredAt??source.at)>=previous.occurred_at&&!prior.includes(source.sourceEventId?`event:${source.sourceEventId}`:source.aliasOf??source.id)))throw new Error('完成活动须有上次选择之后获得的新结果，不能把旧观察重放成新完成');
      }
    }
    if(update.kind==='concern'&&update.status==='explained'&&!supplied.entries.some(source=>['perception','observation','user_message','tool_result'].includes(source.kind)))throw new Error('已有解释须引用实际得到的解释；自己猜测不能代替反馈');
    // Preserve dependencies when elaborating the same persistent concern. A
    // source revocation cannot leak back through a rewritten continuation.
    const source=sources(store,[...supplied.ids,...(previous?JSON.parse(previous.source_ids) as string[]:[])],at,context.currentUserEventId);
    pending.push({update,entity,key,previous,source,dedup});
  }
  const insert=store.db.prepare(`INSERT INTO experience_thread_journal
    (dedup,thread_key,run_id,event_id,kind,topic,topic_key,subject_id,related_subject,status,why,current_choice,next_condition,last_outcome,occurred_at,source_ids,source_versions,evidence_keys,previous_seq,version)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for(const {update,entity,key,previous,source,dedup} of pending){
    for(const alias of entity.aliases)store.db.prepare('INSERT OR IGNORE INTO experience_thread_aliases(name_key,subject_id,display_name) VALUES (?,?,?)').run(alias,entity.id,entity.name!);
    insert.run(dedup,key,context.runId,context.triggerEventId,update.kind,previous?.topic??update.topic,normalize(update.topic),entity.id,entity.name??null,update.status,update.why,update.currentChoice??null,update.nextCondition??null,update.lastOutcome??null,at,JSON.stringify(source.ids),JSON.stringify(source.versions),JSON.stringify(source.keys),previous?.seq??null,(previous?.version??0)+1);
  }
  return pending.length;
}

export interface ThreadQueryOptions {currentUserEventId?:string;maxBytes?:number;limit?:number;includeClosed?:boolean;automatic?:boolean;offset?:number}
function selectThreads(store:Store,query:string,at:number,options:ThreadQueryOptions,onlyRelevant=false):ExperienceThreadsContext&{total:number;hasMore:boolean;nextOffset?:number} {
  time(at);if(typeof query!=='string'||query.length>2000)throw new Error('事项查找文字过长');
  const maxBytes=integer(options.maxBytes,6000,128,24_000,'事项上下文预算'),limit=integer(options.limit,6,1,30,'事项条数');
  const offset=integer(options.offset,0,0,1_000_000,'事项查找位置');
  // Determine current versions before filtering: a hidden completion must not
  // resurrect its earlier unfinished version as an active task.
  const score=(row:Row)=>evidenceScore([row.topic,row.related_subject,row.why,row.current_choice,row.next_condition,row.last_outcome].filter(Boolean).join(' '),query);
  const candidates=[...heads(store,at).values()].filter(row=>(options.includeClosed||!CLOSED.has(row.status))
    &&(!onlyRelevant||!query||score(row)>0)
    &&(options.automatic===false||row.status!=='shelved'||score(row)>0)
    &&visible(store,row,at,options.currentUserEventId,options.automatic!==false));
  candidates.sort((a,b)=>score(b)-score(a)||b.occurred_at-a.occurred_at||b.seq-a.seq);
  const entries:ThreadView[]=[];let next=offset;
  for(let index=offset;index<candidates.length;index++){
    if(entries.length>=limit)break;const entry=surface(candidates[index]);
    if(Buffer.byteLength(JSON.stringify({entries:[...entries,entry],omitted:candidates.length-entries.length-1}))>maxBytes){
      if(entries.length)break;next=index+1;continue;
    }
    entries.push(entry);next=index+1;
  }
  const hasMore=next<candidates.length;return {entries,omitted:candidates.length-entries.length,total:candidates.length,hasMore,...(hasMore?{nextOffset:next}:{})};
}
export function experienceThreadsContext(store:Store,query:string,at:number,options:ThreadQueryOptions={}):ExperienceThreadsContext {
  const {entries,omitted}=selectThreads(store,query,at,options);return {entries,omitted};
}
/** Deliberate recall can reach archived states and recall-only material, never revoked sources. */
export function queryExperienceThreads(store:Store,query:string,at:number,options:ThreadQueryOptions={}):{entries:ThreadView[];total:number;hasMore:boolean;nextOffset?:number} {
  const {entries,total,hasMore,nextOffset}=selectThreads(store,query,at,{includeClosed:true,automatic:false,limit:8,maxBytes:24_000,...options},true);
  return {entries,total,hasMore,...(nextOffset===undefined?{}:{nextOffset})};
}
/** Natural current quotation -> exact host evidence; no substring guess. */
export function resolveExperienceThreadSources(store:Store,reference:{kind:ThreadKind;topic:string;relatedSubject?:string;why?:string;at?:number;status?:ThreadStatus;currentChoice?:string;nextCondition?:string;lastOutcome?:string},at:number,options:{currentUserEventId?:string;subjectBindings?:Record<string,string>}={}):string[] {
  time(at);if(!['concern','activity'].includes(reference.kind))throw new Error('事项类型无效');
  const entity=identity(store,reference.relatedSubject,options.subjectBindings),key=hash([reference.kind,normalize(text(reference.topic,'事项主题',180)),entity.id]);
  const row=heads(store,at).get(key);
  if(!row||(reference.why!==undefined&&row.why!==reference.why)||(reference.at!==undefined&&row.occurred_at!==reference.at)||!visible(store,row,at,options.currentUserEventId))throw new Error('没有找到当前仍可回想的准确事项，请重新查看');
  // A complete delayed tool receipt must match the entire selected snapshot,
  // including fields absent then. Timestamps alone are not version numbers.
  if(reference.status!==undefined){const current=surface(row);for(const key of ['status','currentChoice','nextCondition','lastOutcome'] as const)if(current[key]!==reference[key])throw new Error('事项内容已经变化，请重新查看当前状态');}
  return JSON.parse(row.source_ids) as string[];
}
export function experienceThreadsAudit(store:Store,options:{now?:number;limit?:number;runId?:string}={}):Array<ThreadView&{seq:number;version:number;runId:string;sourceIds:string[];previousSeq:number|null;current:boolean;available:boolean;previousStatus?:ThreadStatus}> {
  const now=options.now??Date.now();time(now);const limit=integer(options.limit,100,1,500,'事项审查条数'),current=heads(store,now);
  const history=store.db.prepare(`SELECT * FROM experience_thread_journal ${options.runId?'WHERE run_id=?':''} ORDER BY seq DESC LIMIT ?`).all(...(options.runId?[options.runId,limit]:[limit])) as unknown as Row[];
  return history.map(row=>{const previous=row.previous_seq===null?undefined:(store.db.prepare('SELECT status FROM experience_thread_journal WHERE seq=?').get(row.previous_seq) as {status:ThreadStatus}|undefined)?.status;
    return {...surface(row),seq:row.seq,version:row.version,runId:row.run_id,sourceIds:JSON.parse(row.source_ids) as string[],previousSeq:row.previous_seq,current:current.get(row.thread_key)?.seq===row.seq,available:visible(store,row,now),...(previous?{previousStatus:previous}:{})};});
}
