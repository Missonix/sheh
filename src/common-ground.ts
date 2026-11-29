import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import { evidenceScore, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { validateNaturalEvidence, type NaturalEvidenceReference } from './subjective-evidence.ts';
import type { NovelEntry } from './narrative-types.ts';

/** These are evidence categories, not levels of guaranteed understanding. */
export const COMMON_GROUND_STATUSES=['shared','acknowledged','claimed','uncertain'] as const;
export type CommonGroundStatus=typeof COMMON_GROUND_STATUSES[number];
export const COMMON_GROUND_LABELS:Record<CommonGroundStatus,string>={shared:'已经说给对方，尚不代表理解或同意',acknowledged:'对方已明确回应，仍以其原话为限',claimed:'对方自述知道，尚未独立证实',uncertain:'对对方知情情况仍不确定'};
export interface CommonGroundUpdate {
  subject:string;topic:string;fact:string;status:CommonGroundStatus;reason:string;
  evidence?:NaturalEvidenceReference[];revises?:string;
  /** Explicit bilateral agreement; never inferred from attraction or our own speech. */
  agreement?:'relationship'|'nickname';
}
export interface CommonGroundView {subject:string;topic:string;fact:string;status:CommonGroundStatus;reason:string;at:number;agreement?:'relationship'|'nickname'}
export interface CommonGroundContext {entries:CommonGroundView[];omitted:number}
export interface CommonGroundCommitContext {
  runId:string;triggerEventId:string;sourcesByUpdate:string[][];subjectBindings:Record<string,string>;
  currentUserEventId?:string;expectedStateVersion?:number;
  /** Only current items actually surviving the final prompt fit. */
  visibleRevisions?:CommonGroundView[];
}
interface Row {seq:number;dedup:string;run_id:string;event_id:string;subject_id:string;subject:string;topic:string;topic_key:string;fact:string;status:CommonGroundStatus;reason:string;occurred_at:number;source_ids:string;source_versions:string;replaces_seq:number|null;agreement:'relationship'|'nickname'|null}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize=(value:string)=>value.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase();
function text(value:unknown,label:string,max:number):string{if(typeof value!=='string'||!value.trim()||value.length>max||/[\x00-\x1f\x7f]/.test(value))throw new Error(`${label}须为 1–${max} 字的自然文字`);return value.trim();}
function time(value:number):void{if(!Number.isSafeInteger(value)||value<0)throw new Error('共同背景时间无效');}
function integer(value:number|undefined,fallback:number,min:number,max:number):number{const n=value??fallback;if(!Number.isSafeInteger(n)||n<min||n>max)throw new Error('共同背景读取范围无效');return n;}
export function validateCommonGroundUpdates(value:unknown):CommonGroundUpdate[]{
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>4)throw new Error('每轮最多更新四项共同背景');
  const slots=new Set<string>();
  return value.map(raw=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(key=>!['subject','topic','fact','status','reason','evidence','revises','agreement'].includes(key)))throw new Error('共同背景字段无效');
    if(!COMMON_GROUND_STATUSES.includes(raw.status))throw new Error('共同背景须区分说过、明确回应、自述或不确定');
    const item:CommonGroundUpdate={subject:text(raw.subject,'对象名称',100),topic:text(raw.topic,'话题',160),fact:text(raw.fact,'共同背景内容',1600),status:raw.status,reason:text(raw.reason,'判断理由',1000)};
    if(raw.agreement!==undefined){
      if(!['relationship','nickname'].includes(raw.agreement)||raw.status!=='acknowledged')throw new Error('关系或昵称约定须有双方明确表达与回应');
      item.agreement=raw.agreement;
    }
    if(raw.evidence!==undefined)item.evidence=validateNaturalEvidence(raw.evidence,'共同背景依据');
    if(raw.revises!==undefined)item.revises=text(raw.revises,'旧共同背景',1600);
    const slot=hash([normalize(item.subject),normalize(item.topic)]);if(slots.has(slot))throw new Error('同一对象同一话题不能重复更新');slots.add(slot);return item;
  });
}
export function initializeCommonGround(store:Store):void{
  store.db.exec(`CREATE TABLE IF NOT EXISTS common_ground_subjects(subject_id TEXT PRIMARY KEY,name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS common_ground_aliases(name_key TEXT PRIMARY KEY,subject_id TEXT NOT NULL REFERENCES common_ground_subjects(subject_id));
    CREATE TABLE IF NOT EXISTS common_ground_journal(seq INTEGER PRIMARY KEY AUTOINCREMENT,dedup TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL REFERENCES runs(id),event_id TEXT NOT NULL REFERENCES events(id),subject_id TEXT NOT NULL REFERENCES common_ground_subjects(subject_id),
      subject TEXT NOT NULL,topic TEXT NOT NULL,topic_key TEXT NOT NULL,fact TEXT NOT NULL,status TEXT NOT NULL,reason TEXT NOT NULL,occurred_at INTEGER NOT NULL,
      source_ids TEXT NOT NULL,source_versions TEXT NOT NULL,replaces_seq INTEGER REFERENCES common_ground_journal(seq));
    CREATE INDEX IF NOT EXISTS common_ground_slot ON common_ground_journal(subject_id,topic_key,occurred_at,seq);
    CREATE TABLE IF NOT EXISTS common_ground_delivery(message_id INTEGER PRIMARY KEY REFERENCES messages(id),displayed_at INTEGER NOT NULL,channel TEXT NOT NULL);`);
  const columns=store.db.prepare('PRAGMA table_info(common_ground_journal)').all() as {name:string}[];
  if(!columns.some(column=>column.name==='agreement'))store.db.exec('ALTER TABLE common_ground_journal ADD COLUMN agreement TEXT');
}
/** Host-only delivery receipt. Call after terminal display/platform receipt,
 * never when putting a message in the outbox or reading the inbox API. */
export function recordCommonGroundDelivery(store:Store,messageIds:number[],at:number,channel='terminal'):number{
  time(at);text(channel,'投递渠道',100);
  if(!Array.isArray(messageIds)||messageIds.length>1000||messageIds.some(id=>!Number.isSafeInteger(id)||id<1))throw new Error('投递消息范围无效');
  const ids=[...new Set(messageIds)];
  for(const id of ids){const msg=store.db.prepare("SELECT created_at FROM messages WHERE id=? AND direction='out'").get(id) as {created_at:number}|undefined;if(!msg||msg.created_at>at)throw new Error('只有真实存在且已经发出的角色消息可以确认投递');}
  let count=0;for(const id of ids)count+=Number(store.db.prepare('INSERT OR IGNORE INTO common_ground_delivery(message_id,displayed_at,channel) VALUES (?,?,?)').run(id,at,channel).changes);return count;
}
function identity(store:Store,subject:string,bindings:Record<string,string>):{id:string;name:string;aliases:string[]}{
  const key=normalize(subject),bound=[...new Set(Object.entries(bindings).filter(([name])=>normalize(name)===key).map(([,id])=>text(id,'对象身份',240)))];
  if(bound.length!==1)throw new Error('共同背景对象必须是本轮已知且无歧义的自然名称');
  const id=bound[0],aliases=[...new Set([key,...Object.entries(bindings).filter(([,value])=>value===id).map(([name])=>normalize(name))])];
  for(const alias of aliases){const old=store.db.prepare('SELECT subject_id FROM common_ground_aliases WHERE name_key=?').get(alias) as {subject_id:string}|undefined;if(old&&old.subject_id!==id)throw new Error('不能跨人物合并共同背景');}
  const prior=store.db.prepare('SELECT name FROM common_ground_subjects WHERE subject_id=?').get(id) as {name:string}|undefined;return{id,name:prior?.name??subject,aliases};
}
function version(source:NonNullable<ReturnType<typeof resolveFullMemoryEvidence>>):string{return hash([source.kind,source.at,source.text,source.sourceEventId,source.aliasOf??null]);}
function sources(store:Store,ids:string[],at:number,currentUserEventId?:string){
  if(!Array.isArray(ids)||!ids.length||ids.length>128||ids.some(id=>typeof id!=='string'||!id||id.length>240))throw new Error('共同背景须绑定实际感知到的具体材料');
  const result=[...new Set(ids)].sort().map(id=>{const item=resolveFullMemoryEvidence(store,id,at,currentUserEventId);if(!item)throw new Error('共同背景引用了未读、撤销或不可用的材料');return item;});
  return {ids:result.map(item=>item.id),versions:Object.fromEntries(result.map(item=>[item.id,version(item)])),items:result};
}
function rows(store:Store,at:number):Row[]{return store.db.prepare("SELECT j.* FROM common_ground_journal j JOIN runs r ON r.id=j.run_id WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.occurred_at DESC,j.seq DESC").all(at,at) as unknown as Row[];}
function visible(store:Store,row:Row,at:number,currentUserEventId?:string,automatic=false):boolean{
  const versions=JSON.parse(row.source_versions) as Record<string,string>,ids=JSON.parse(row.source_ids) as string[];
  return ids.length>0&&ids.every(id=>{const value=resolveFullMemoryEvidence(store,id,at,currentUserEventId);return !!value&&version(value)===versions[id]&&(!automatic||sourceAllowsAutomaticRecall(store,id,at));});
}
function surface(row:Row):CommonGroundView{return{subject:row.subject,topic:row.topic,fact:row.fact,status:row.status,reason:row.reason,at:row.occurred_at,...(row.agreement?{agreement:row.agreement}:{})};}
function novel(store:Store,id:string):NovelEntry|undefined{const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as {seq:number;body:string}|undefined;return row?{...JSON.parse(row.body),seq:row.seq}:undefined;}
function directStatement(store:Store,source:ReturnType<typeof sources>['items'][number],subjectId:string):boolean{
  if(source.kind==='user_message')return subjectId==='user';
  if(source.kind!=='perception')return false;
  const entry=novel(store,source.aliasOf??source.id);if(!entry)return false;
  const actorIds=entry.actorId&&entry.actorId!=='character'?[entry.actorId]:Array.isArray(entry.details?.actorIds)?entry.details.actorIds:[];
  // A scene containing several people is not proof of which one spoke. Do not
  // promote narrator/private NPC text or our imagined response to their words.
  return actorIds.length===1&&actorIds[0]===subjectId&&entry.details?.sense==='hearing';
}
function saidTo(store:Store,source:ReturnType<typeof sources>['items'][number],subjectId:string,at:number):boolean{
  if(!['speech','delivery'].includes(source.kind))return false;
  const entry=novel(store,source.aliasOf??source.id);if(!entry)return false;
  const recipient=entry.details?.to??(entry.kind==='delivery'?'user':undefined);
  if(recipient!==subjectId)return false;
  if(subjectId!=='user')return entry.author==='character'&&entry.kind==='speech'&&entry.details?.disposition==='fictional';
  const id=entry.details?.messageId;if(typeof id!=='number')return false;
  const receipt=store.db.prepare("SELECT m.text,m.source_event_id FROM common_ground_delivery d JOIN messages m ON m.id=d.message_id WHERE d.message_id=? AND d.displayed_at<=? AND m.direction='out'").get(id,at) as {text:string;source_event_id:string}|undefined;
  return !!receipt&&receipt.text===entry.text&&receipt.source_event_id===entry.sourceEventId;
}
/** Caller supplies final-context source bindings and owns the state transaction. */
export function commitCommonGround(store:Store,raw:CommonGroundUpdate[],context:CommonGroundCommitContext,at:number):number{
  const updates=validateCommonGroundUpdates(raw);if(!updates.length)return 0;time(at);
  const run=store.db.prepare('SELECT event_id,status,purpose,state_version,started_at,finished_at FROM runs WHERE id=?').get(context.runId) as {event_id:string;status:string;purpose:string;state_version:number;started_at:number;finished_at:number|null}|undefined;
  if(!run||run.event_id!==context.triggerEventId||run.purpose!=='character'||!['running','completed'].includes(run.status)||run.started_at>at||(run.finished_at!==null&&run.finished_at>at))throw new Error('共同背景只能来自当前可提交的角色回合');
  if(context.expectedStateVersion!==undefined&&run.state_version!==context.expectedStateVersion)throw new Error('共同背景回合版本已过期');
  if(context.sourcesByUpdate.length!==updates.length)throw new Error('共同背景须逐项解析依据');
  const accepted=rows(store,at),slots=new Set<string>();
  const pending=updates.flatMap((update,index)=>{
    const entity=identity(store,update.subject,context.subjectBindings),topicKey=normalize(update.topic),slot=hash([entity.id,topicKey]);
    if(slots.has(slot))throw new Error('同一人物的别名不能重复更新共同背景');slots.add(slot);
    const provided=sources(store,context.sourcesByUpdate[index],at,context.currentUserEventId);
    if(update.status==='shared'&&!provided.items.some(item=>saidTo(store,item,entity.id,at)))throw new Error('说给对方须有对应的实际话语及投递依据，入箱不等于送达');
    if(['acknowledged','claimed'].includes(update.status)&&!provided.items.some(item=>directStatement(store,item,entity.id)))throw new Error('对方回应或自述必须来自该对象已实际感知的原话');
    if(update.agreement&&!provided.items.some(item=>saidTo(store,item,entity.id,at)))throw new Error('关系或昵称约定还须引用自己已实际送达给对方的话，单方表达不能确认双方关系');
    const dedup=hash([entity.id,topicKey,update.fact,update.status,update.reason,provided.items.map(item=>item.sourceEventId||item.aliasOf||item.id).sort(),...(update.agreement?[update.agreement]:[])]);
    if(store.db.prepare('SELECT 1 FROM common_ground_journal WHERE dedup=?').get(dedup))return [];
    const prior=accepted.find(row=>row.subject_id===entity.id&&row.topic_key===topicKey);
    if(prior){
      const shown=context.visibleRevisions?.some(item=>normalize(item.subject)===normalize(prior.subject)&&normalize(item.topic)===topicKey&&item.fact===prior.fact&&item.reason===prior.reason&&item.status===prior.status&&item.at===prior.occurred_at&&(item.agreement??null)===(prior.agreement??null));
      if(!update.revises||!prior.fact.includes(update.revises)||!shown||!visible(store,prior,at,context.currentUserEventId))throw new Error('更新已有共同背景须指向本轮实际展开的当前认识');
    }else if(update.revises)throw new Error('没有对应的当前共同背景可以修订');
    const all=prior?sources(store,[...provided.ids,...JSON.parse(prior.source_ids) as string[]],at,context.currentUserEventId):provided;
    return[{update,entity,topicKey,dedup,source:all,replaces:prior?.seq??null}];
  });
  for(const {update,entity,topicKey,dedup,source,replaces} of pending){
    store.db.prepare('INSERT OR IGNORE INTO common_ground_subjects VALUES (?,?)').run(entity.id,entity.name);
    for(const alias of entity.aliases)store.db.prepare('INSERT OR IGNORE INTO common_ground_aliases VALUES (?,?)').run(alias,entity.id);
    store.db.prepare('INSERT INTO common_ground_journal(dedup,run_id,event_id,subject_id,subject,topic,topic_key,fact,status,reason,occurred_at,source_ids,source_versions,replaces_seq,agreement) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(dedup,context.runId,context.triggerEventId,entity.id,entity.name,update.topic,topicKey,update.fact,update.status,update.reason,at,JSON.stringify(source.ids),JSON.stringify(source.versions),replaces,update.agreement??null);
  }return pending.length;
}
export function commonGroundContext(store:Store,query:string,at:number,options:{currentUserEventId?:string;maxBytes?:number;limit?:number;subjects?:string[];automatic?:boolean}={}):CommonGroundContext{
  time(at);if(typeof query!=='string'||query.length>2000)throw new Error('共同背景查找内容过长');
  const limit=integer(options.limit,4,1,20),maxBytes=integer(options.maxBytes,4000,128,24000),heads=new Map<string,Row>();
  for(const row of rows(store,at)){const key=hash([row.subject_id,row.topic_key]);if(!heads.has(key))heads.set(key,row);}
  const ids=options.subjects?.map(name=>(store.db.prepare('SELECT subject_id FROM common_ground_aliases WHERE name_key=?').get(normalize(name)) as {subject_id:string}|undefined)?.subject_id);
  const candidates=[...heads.values()].filter(row=>(!ids||ids.includes(row.subject_id))&&visible(store,row,at,options.currentUserEventId,options.automatic!==false));
  candidates.sort((a,b)=>evidenceScore(`${b.subject} ${b.topic} ${b.fact}`,query)-evidenceScore(`${a.subject} ${a.topic} ${a.fact}`,query)||b.occurred_at-a.occurred_at||b.seq-a.seq);
  const entries:CommonGroundView[]=[];
  for(const row of candidates){if(entries.length>=limit)break;const next=surface(row);if(Buffer.byteLength(JSON.stringify({entries:[...entries,next],omitted:candidates.length-entries.length-1}))<=maxBytes)entries.push(next);}
  return{entries,omitted:candidates.length-entries.length};
}
export function resolveCommonGroundSources(store:Store,reference:CommonGroundView,at:number,options:{currentUserEventId?:string}={}):string[]{
  const alias=store.db.prepare('SELECT subject_id FROM common_ground_aliases WHERE name_key=?').get(normalize(reference.subject)) as {subject_id:string}|undefined;
  const found=rows(store,at).find(row=>row.subject_id===alias?.subject_id&&row.topic_key===normalize(reference.topic));
  if(!found||found.fact!==reference.fact||found.reason!==reference.reason||found.topic!==reference.topic||found.status!==reference.status||found.occurred_at!==reference.at||(found.agreement??null)!==(reference.agreement??null)||!visible(store,found,at,options.currentUserEventId))throw new Error('共同背景已经改变或不可回想');
  return JSON.parse(found.source_ids) as string[];
}
/** Deliberate recall can expand recall-only material; source hashes and actual
 * awareness are checked again on every page. History is never labeled current. */
export function queryCommonGround(store:Store,args:{subject?:string;query?:string;mode?:'current'|'history';offset?:number;limit?:number},at:number,options:{currentUserEventId?:string}={}):{
  entries:Array<CommonGroundView&{current:boolean;sourceIds:string[]}>;total:number;hasMore:boolean;nextOffset?:number;
}{
  time(at);const offset=integer(args.offset,0,0,Number.MAX_SAFE_INTEGER),limit=integer(args.limit,8,1,20),query=args.query===undefined?'':text(args.query,'共同背景查询',500);
  const subject=args.subject===undefined?undefined:normalize(text(args.subject,'对象名称',100));
  if(!subject&&!query)throw new Error('共同背景回想需要对象或话题');
  if(args.mode!==undefined&&!['current','history'].includes(args.mode))throw new Error('共同背景回想模式无效');
  const subjectId=subject?(store.db.prepare('SELECT subject_id FROM common_ground_aliases WHERE name_key=?').get(subject) as {subject_id:string}|undefined)?.subject_id:undefined;
  const all=rows(store,at),heads=new Map<string,number>();
  for(const row of all){const key=hash([row.subject_id,row.topic_key]);if(!heads.has(key))heads.set(key,row.seq);}
  const current=(row:Row)=>heads.get(hash([row.subject_id,row.topic_key]))===row.seq;
  const candidates=all.filter(row=>(!subject||row.subject_id===subjectId)&&(args.mode==='history'||current(row))&&visible(store,row,at,options.currentUserEventId)
    &&(!query||evidenceScore(`${row.subject} ${row.topic} ${row.fact} ${row.reason}`,query)>0));
  if(query)candidates.sort((a,b)=>evidenceScore(`${b.subject} ${b.topic} ${b.fact}`,query)-evidenceScore(`${a.subject} ${a.topic} ${a.fact}`,query)||b.occurred_at-a.occurred_at||b.seq-a.seq);
  if(offset>candidates.length)throw new Error('共同背景结果已变化，请从头回想');
  const entries=candidates.slice(offset,offset+limit).map(row=>({...surface(row),current:current(row),sourceIds:JSON.parse(row.source_ids) as string[]}));
  const next=offset+entries.length,hasMore=next<candidates.length;return{entries,total:candidates.length,hasMore,...(hasMore?{nextOffset:next}:{})};
}
export function commonGroundAudit(store:Store,options:{now?:number;limit?:number}={}):Array<CommonGroundView&{seq:number;sourceIds:string[];current:boolean;available:boolean;previousFact?:string}>{
  const now=options.now??Date.now(),limit=integer(options.limit,40,1,200);time(now);const heads=new Map<string,number>();
  for(const row of rows(store,now)){const key=hash([row.subject_id,row.topic_key]);if(!heads.has(key))heads.set(key,row.seq);}
  return (store.db.prepare('SELECT * FROM common_ground_journal ORDER BY seq DESC LIMIT ?').all(limit) as unknown as Row[]).map(row=>{
    const prior=row.replaces_seq===null?undefined:(store.db.prepare('SELECT fact FROM common_ground_journal WHERE seq=?').get(row.replaces_seq) as {fact:string}|undefined)?.fact;
    return{...surface(row),seq:row.seq,sourceIds:JSON.parse(row.source_ids),current:heads.get(hash([row.subject_id,row.topic_key]))===row.seq,available:visible(store,row,now),...(prior?{previousFact:prior}:{})};
  });
}
