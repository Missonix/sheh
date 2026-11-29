/** The character's persistent active workspace. Coverage changes only automatic
 * loading; original evidence remains in the archive and can still be recalled. */
import { createHash,randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { NovelEntry } from './narrative-types.ts';
import type { Message } from './types.ts';
import type { MemoryEvidence } from './memory-types.ts';
import { evidenceScore,resolveFullMemoryEvidence,syncMemoryEvidence } from './memory-evidence.ts';
import { messageAwareness,messageIsRead } from './message-awareness.ts';
import { contextBudget,estimateContextTokens,initializeContextBudgetStorage,snapshotWorkingMemoryBudget } from './context-budget.ts';
import { renderWorkingEntry,renderWorkingBrief } from './character-context-render.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { memoryCallsToday } from './memory-research.ts';
import { currentExchangeSources } from './current-situation.ts';
import { interpretationRevisions, unresolvedInterpretationRevisions, type InterpretationRevision } from './knowledge-revisions.ts';
import type { WorkingMemoryItem,WorkingMemoryCapture,WorkingMemoryCommit,WorkingMemoryOverview,WorkingMemoryProjection,WorkingMemorySection,WorkingMemoryAttentionOptions } from './working-memory-types.ts';
export type { WorkingMemoryItem,WorkingMemoryCapture,WorkingMemoryCommit,WorkingMemoryOverview,WorkingMemoryProjection } from './working-memory-types.ts';

const DEFAULT_CAPACITY=48_000,MIGRATION_BYTES=32_000,BATCH_BYTES=20_000,TAIL_PROTECTION=8;
const CAPTURE_BYTES=44_000;
const DAY=86_400_000;
const CATEGORIES:Record<string,string>={conversation:'近期交流',psychology:'近期心理',perception:'近期感知',actions:'动作与结果',brief:'已整理摘要'};
interface State {revision:number;cursor:number;initializedAt:number;updatedAt:number;requestedAt:number|null;highSince:number|null;lastCompactedAt:number|null;lastReleasedBytes:number;lastReleasedTokens?:number;compactionReasons?:string[];migration:NonNullable<WorkingMemoryOverview['migration']>}
interface ItemRow {id:string;status:string;body:string;version:number;hash:string;bytes:number;acquired_at:number}
function atomic<T>(store:Store,fn:()=>T):T{const name=`workspace_${randomUUID().replaceAll('-','')}`;store.db.exec(`SAVEPOINT ${name}`);try{const result=fn();store.db.exec(`RELEASE ${name}`);return result;}catch(error){store.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);throw error;}}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const readState=(store:Store)=>store.get<State>('working_memory_state');
/** Deprecated byte capacity is returned solely for older diagnostics, never selection or pressure. */
function legacyByteCapacity(store:Store):number {
  const setting=store.get<number>('working_memory_capacity_bytes'),environment=process.env.SSAI_WORKING_MEMORY_BYTES;
  const value=setting??(environment&&/^\d+$/.test(environment.trim())?Number(environment):DEFAULT_CAPACITY);
  return Number.isSafeInteger(value)&&Number(value)>=16_000&&Number(value)<=64_000?Number(value):DEFAULT_CAPACITY;
}
function cutoffs(store:Store):WorkingMemoryCapture['cutoff'] {return{context:store.get<number>('context_cutoff')??0,narrative:store.get<number>('narrative_context_cutoff')??0,life:store.get<number>('life_context_cutoff')??-1};}
function evidenceHash(value:MemoryEvidence):string{return hash({id:value.id,kind:value.kind,text:value.text,at:value.at,acquiredAt:value.acquiredAt,sourceEventId:value.sourceEventId});}
function canonicalEvidence(store:Store,evidence:MemoryEvidence):boolean {
  if(evidence.aliasOf)return false;
  // Completed observation events are indexing compatibility aliases. Their
  // perception rows already contain the actual acquired experience.
  if(evidence.id.startsWith('event:')&&store.db.prepare("SELECT 1 FROM narrative_entries WHERE source_event_id=? AND (kind=? OR (?='observation' AND kind='perception')) LIMIT 1").get(evidence.sourceEventId,evidence.kind,evidence.kind))return false;
  if(evidence.id.startsWith('event:')&&evidence.kind==='observation'){
    const row=store.db.prepare('SELECT body FROM events WHERE id=?').get(evidence.sourceEventId) as {body:string}|undefined;
    const observations=row?JSON.parse(row.body).observations:undefined;
    if(Array.isArray(observations)&&observations.length&&observations.every(item=>item&&typeof item.id==='string'&&store.db.prepare("SELECT 1 FROM narrative_entries WHERE id=? AND kind='perception'").get(item.id)))return false;
  }
  return true;
}
function payload(item:Pick<WorkingMemoryItem,'kind'|'entry'|'text'|'fromAt'|'throughAt'>):string {
  if(item.kind==='brief')return JSON.stringify({text:item.text,fromAt:item.fromAt,throughAt:item.throughAt});
  const entry=item.entry!;
  // Host addresses and coverage maps never consume the model's workspace budget.
  // This is a conservative visible-content byte measure before final projection.
  return JSON.stringify({kind:entry.kind,text:entry.text,at:entry.at,...(entry.actorId?{actor:entry.actorId}:{}),...(entry.details?{details:entry.details}:{})});
}
function materialText(store:Store,item:WorkingMemoryItem):string {
  const timezone=store.persona?.timezone??'UTC';
  if(item.kind==='brief')return renderWorkingBrief(item.text,item.fromAt,item.throughAt,timezone);
  const entry=projectedEntry(store,item.entry!);
  const ids=[...new Set([entry.actorId,entry.details?.to,entry.details?.targetId]
    .filter((id):id is string=>typeof id==='string'&&!['user','character',store.persona?.id].includes(id)))];
  // This is a read-only projection of names already learned by the character.
  // The world's private cast, descriptions and knowledge updater are not used.
  const known=ids.length?store.db.prepare(`SELECT id,name FROM narrative_known_cast WHERE id IN (${ids.map(()=>'?').join(',')})`)
    .all(...ids) as Array<{id:string;name:string}>:[];
  return renderWorkingEntry(entry,timezone,known.map(person=>({...person,name:person.name||'尚未得知姓名的人',description:''})));
}
function materialTokens(store:Store,item:WorkingMemoryItem):number{return estimateContextTokens(materialText(store,item));}
function seal(item:Omit<WorkingMemoryItem,'hash'|'bytes'>):WorkingMemoryItem {
  return{...item,bytes:Buffer.byteLength(payload(item)),hash:hash(item)};
}
function digestValid(item:WorkingMemoryItem):boolean{const{hash:stored,bytes,...data}=item;return stored===hash(data)&&bytes===Buffer.byteLength(payload(item));}
function activeRows(store:Store):ItemRow[]{return store.db.prepare("SELECT id,status,body,version,hash,bytes,acquired_at FROM working_memory_items WHERE status='active' ORDER BY acquired_at,rowid").all() as unknown as ItemRow[];}
function supportRows(store:Store):Array<{id:string;label:string;text:string;bytes:number}>{return store.db.prepare('SELECT id,label,text,bytes FROM working_memory_support ORDER BY rowid').all() as any;}
function saveItem(store:Store,item:WorkingMemoryItem,now:number):void {
  store.db.prepare("INSERT INTO working_memory_items(id,kind,category,status,version,hash,bytes,from_at,through_at,acquired_at,created_at,updated_at,body) VALUES (?,?,?,'active',?,?,?,?,?,?,?,?,?)")
    .run(item.id,item.kind,item.category,item.version,item.hash,item.bytes,item.fromAt,item.throughAt,item.acquiredAt,now,now,JSON.stringify(item));
}
export function initializeWorkingMemoryStorage(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS working_memory_items (
    id TEXT PRIMARY KEY,kind TEXT NOT NULL,category TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,
    hash TEXT NOT NULL,bytes INTEGER NOT NULL,from_at INTEGER NOT NULL,through_at INTEGER NOT NULL,acquired_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,body TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS working_memory_active ON working_memory_items(status,acquired_at);
  CREATE TABLE IF NOT EXISTS working_memory_sources (source_id TEXT PRIMARY KEY,item_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS working_memory_deferred (source_id TEXT PRIMARY KEY,seq INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS working_memory_support (id TEXT PRIMARY KEY,label TEXT NOT NULL,text TEXT NOT NULL,bytes INTEGER NOT NULL,updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS working_memory_compactions (id TEXT PRIMARY KEY,capture_hash TEXT NOT NULL,summary_hash TEXT NOT NULL,result TEXT NOT NULL,created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS working_memory_lifecycle (item_id TEXT PRIMARY KEY,reason TEXT NOT NULL,created_at INTEGER NOT NULL);`);
  initializeContextBudgetStorage(store);
}
function deferSource(store:Store,id:string,now:number):boolean {
  if(store.db.prepare('SELECT 1 FROM memory_suppressed_sources WHERE source_id=?').get(id))return false;
  const row=store.db.prepare('SELECT source_event_id,occurred_at FROM narrative_entries WHERE id=?').get(id) as {source_event_id:string;occurred_at:number}|undefined;
  const eventId=row?.source_event_id??(id.startsWith('event:')?id.slice(6):undefined);
  if(!eventId)return false;
  const event=store.db.prepare('SELECT kind,status,created_at FROM events WHERE id=?').get(eventId) as {kind:string;status:string;created_at:number}|undefined;
  if(event?.status==='superseded'||store.db.prepare('SELECT 1 FROM memory_suppressed_sources WHERE source_id=?').get(`event:${eventId}`))return false;
  if((row?.occurred_at??0)>now||(event?.created_at??0)>now)return true;
  return Boolean(event&&(event.kind==='tool_result'&&event.status==='unperceived'||event.kind==='user_message'&&!messageIsRead(store,eventId,now)));
}

function speechDelivered(store:Store,entry:NovelEntry):boolean {
  if(entry.kind!=='speech')return true;
  const to=entry.details?.to,messageId=entry.details?.messageId;
  if(to!=='user'&&!(entry.details?.imported&&entry.knownBy.includes('user')))return true;
  if(typeof messageId!=='number')return false;
  const message=store.db.prepare("SELECT text,source_event_id FROM messages WHERE id=? AND direction='out'").get(messageId) as {text:string;source_event_id:string}|undefined;
  return Boolean(message&&message.text===entry.text&&message.source_event_id===entry.sourceEventId);
}
function projectedEntry(store:Store,entry:NovelEntry):NovelEntry {
  if(entry.kind!=='delivery'||typeof entry.details?.messageId!=='number')return entry;
  const message=store.db.prepare("SELECT text,source_event_id FROM messages WHERE id=? AND direction='out'").get(entry.details.messageId) as {text:string;source_event_id:string}|undefined;
  // Reminder fulfillment has a real outbox receipt too. Retain its actual words
  // when the ordinary message-table history is no longer automatically loaded.
  return message&&message.text===entry.text&&message.source_event_id===entry.sourceEventId
    ? {...entry,kind:'speech',details:{...entry.details,to:'user'}}:entry;
}
function asEntry(store:Store,evidence:MemoryEvidence):NovelEntry|null {
  if(evidence.kind==='interpretation_revision')return{seq:evidence.seq,id:evidence.id,at:evidence.at,sourceEventId:evidence.sourceEventId,author:'character',kind:'psychology',text:evidence.text,actorId:'character',knownBy:['character'],sourceIds:[evidence.id]};
  const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(evidence.id) as {seq:number;body:string}|undefined;
  if(row){const entry={...JSON.parse(row.body),seq:row.seq} as NovelEntry;
    if(!speechDelivered(store,entry))return null;
    if(evidence.kind==='user_message')return{...entry,kind:'user_message',actorId:'user',sourceIds:[evidence.id],details:{...entry.details,receivedAt:evidence.at,readAt:evidence.acquiredAt??entry.at}};
    return entry;
  }
  // A compatibility event can be the sole source before the novel migration.
  const source=evidence.id.startsWith('event:')?store.db.prepare('SELECT body,kind FROM events WHERE id=?').get(evidence.id.slice(6)) as {body:string;kind:string}|undefined:undefined;
  const body=source?JSON.parse(source.body):{};
  const kind:NovelEntry['kind']=evidence.kind==='user_message'?'user_message':evidence.kind==='tool_result'?'tool_result':'perception';
  const natural=kind==='tool_result'?'一次操作的结果。':typeof body.text==='string'?body.text:
    Array.isArray(body.observations)?body.observations.map((item:any)=>typeof item==='string'?item:typeof item?.text==='string'?item.text:'').filter(Boolean).join('\n'):
    ['title','detail','reason'].map(key=>typeof body[key]==='string'?body[key]:'').filter(Boolean).join('\n');
  if(!natural)return null;
  return{seq:evidence.seq,id:evidence.id,at:evidence.acquiredAt??evidence.at,sourceEventId:evidence.sourceEventId,author:kind==='user_message'?'user':'runtime',kind,
    text:natural,actorId:kind==='user_message'?'user':'character',knownBy:['character'],sourceIds:[evidence.id],
    ...(kind==='tool_result'?{details:body}:{}),...(kind==='user_message'?{details:{receivedAt:evidence.at,readAt:evidence.acquiredAt??evidence.at}}:{})};
}
function rawItem(store:Store,evidence:MemoryEvidence):WorkingMemoryItem|null {
  if(!sourceAllowsAutomaticRecall(store,evidence.id,evidence.acquiredAt??evidence.at))return null;
  const entry=asEntry(store,evidence);if(!entry)return null;
  const category=['user_message','speech','delivery'].includes(entry.kind)?'conversation':['psychology','dream'].includes(entry.kind)?'psychology':entry.kind==='perception'?'perception':'actions';
  return seal({id:randomUUID(),kind:'raw',category,version:1,sourceIds:[evidence.id],sourceDigests:{[evidence.id]:evidenceHash(evidence)},
    fromAt:evidence.at,throughAt:evidence.at,acquiredAt:evidence.acquiredAt??entry.at,text:entry.text,entry});
}
/** Enforce the same processing-order gate as current narrative context. A body
 * may be read already but still belong to a later dedicated user turn. */
function inputReady(store:Store,evidence:MemoryEvidence,currentUserEventId?:string):boolean {
  const event=store.db.prepare('SELECT kind,status FROM events WHERE id=?').get(evidence.sourceEventId) as {kind:string;status:string}|undefined;
  if(event?.kind!=='user_message'||event.status==='done'||evidence.sourceEventId===currentUserEventId)return true;
  const batch=messageAwareness(store,evidence.sourceEventId)?.readBatchId,currentBatch=currentUserEventId?messageAwareness(store,currentUserEventId)?.readBatchId:undefined;
  return Boolean(batch&&!batch.startsWith('direct:')&&batch===currentBatch);
}
function sourceCurrent(store:Store,item:WorkingMemoryItem,now:number,currentUserEventId?:string,processingGate=false,cache=new Map<string,MemoryEvidence|undefined>(),revisions?:InterpretationRevision[]):boolean {
  if(!digestValid(item)||item.acquiredAt>now)return false;
  if(item.kind==='brief'){
    const formedAt=(store.db.prepare('SELECT created_at FROM working_memory_items WHERE id=?').get(item.id) as {created_at:number}|undefined)?.created_at??item.acquiredAt;
    if(unresolvedInterpretationRevisions(store,item.sourceIds,formedAt,now,revisions).length)return false;
  }
  for(const id of item.sourceIds){
    if(!cache.has(id))cache.set(id,resolveFullMemoryEvidence(store,id,now,currentUserEventId));
    const evidence=cache.get(id);
    if(!evidence||evidence.aliasOf||!sourceAllowsAutomaticRecall(store,id,now)||item.sourceDigests[id]!==evidenceHash(evidence)||processingGate&&!inputReady(store,evidence,currentUserEventId))return false;
  }
  return item.sourceIds.length>0&&(item.kind!=='raw'||Boolean(item.entry&&speechDelivered(store,item.entry)));
}
function pressureUpdate(store:Store,state:State,now:number):void {
  const items=activeRows(store).map(row=>JSON.parse(row.body) as WorkingMemoryItem),budget=contextBudget(store);
  const used=items.reduce((sum,item)=>sum+materialTokens(store,item),0)+supportRows(store).reduce((sum,section)=>sum+estimateContextTokens(section.text),0);
  const ratio=used/budget.materialCapacityTokens,protectedSet=protectedIds(store,items,now);
  const old=items.filter(item=>item.kind==='raw'&&!protectedSet.has(item.id)),tokens=old.reduce((sum,item)=>sum+materialTokens(store,item),0);
  const reasons:string[]=[];
  if(ratio>=.7)reasons.push('capacity');
  if(old.length>=4&&tokens>=1000&&old.some(item=>now-item.acquiredAt>=30*60_000))reasons.push('aged_material');
  if(tokens>=Math.max(6000,budget.attentionTokens*1.5))reasons.push('accumulation');
  if(ratio<.6){state.requestedAt=null;state.highSince=null;}
  if(reasons.length&&state.requestedAt===null)state.requestedAt=now;
  if(ratio>=.85&&state.highSince===null)state.highSince=now;
  state.compactionReasons=reasons;
}
function storeState(store:Store,state:State,now:number,changed:boolean):void {
  const previous=JSON.stringify(state);pressureUpdate(store,state,now);
  if(changed){state.revision++;state.updatedAt=now;}
  if(changed||previous!==JSON.stringify(state))store.set('working_memory_state',state);
}

/** Runtime-owned synchronization; administrator reads must never call this. */
export function syncWorkingMemory(store:Store,now:number):WorkingMemoryOverview {
  if(!store.get('working_memory_budget_snapshot'))snapshotWorkingMemoryBudget(store,now);
  syncMemoryEvidence(store,now);
  atomic(store,()=>{
    let state=readState(store),changed=false;
    const cache=new Map<string,MemoryEvidence|undefined>();
    if(!state){
      const tail=Number((store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM memory_evidence_index').get() as any).n);
      const rows=store.db.prepare('SELECT seq,id FROM memory_evidence_index ORDER BY seq DESC LIMIT 600').all() as {seq:number;id:string}[];
      const selected:WorkingMemoryItem[]=[];let bytes=0;
      for(const row of rows){const evidence=resolveFullMemoryEvidence(store,row.id,now);if(!evidence){if(deferSource(store,row.id,now))store.db.prepare('INSERT OR IGNORE INTO working_memory_deferred(source_id,seq) VALUES (?,?)').run(row.id,row.seq);continue;}if(!canonicalEvidence(store,evidence))continue;const item=rawItem(store,evidence);if(!item||bytes+item.bytes>MIGRATION_BYTES)continue;selected.push(item);bytes+=item.bytes;}
      for(const item of selected.reverse()){saveItem(store,item,now);for(const id of item.sourceIds)store.db.prepare('INSERT OR IGNORE INTO working_memory_sources(source_id,item_id) VALUES (?,?)').run(id,item.id);}
      state={revision:1,cursor:tail,initializedAt:now,updatedAt:now,requestedAt:null,highSince:null,lastCompactedAt:null,lastReleasedBytes:0,
        migration:{at:now,seededItems:selected.length,seededBytes:bytes,skippedHistorical:Math.max(0,Number((store.db.prepare('SELECT count(*) AS n FROM memory_evidence_index').get() as any).n)-selected.length),note:'工作区从当前可知的近期尾部开始，较早历史保留在经历档案，可主动回想；没有把全历史重新灌入。'}};
      pressureUpdate(store,state,now);store.set('working_memory_state',state);return;
    }
    // Source correction invalidates a brief as a whole; it cannot quietly keep
    // the sentence derived from the now-unread/forgotten source.
    const revisions=interpretationRevisions(store,now);
    for(const row of activeRows(store)){const item=JSON.parse(row.body) as WorkingMemoryItem;if(item.acquiredAt<=now&&!sourceCurrent(store,item,now,undefined,false,cache,revisions)){
      const reconsidered=item.kind==='brief'&&unresolvedInterpretationRevisions(store,item.sourceIds,
        (store.db.prepare('SELECT created_at FROM working_memory_items WHERE id=?').get(item.id) as {created_at:number}).created_at,now,revisions).length>0;
      const limited=item.sourceIds.every(id=>!!resolveFullMemoryEvidence(store,id,now))&&item.sourceIds.some(id=>!sourceAllowsAutomaticRecall(store,id,now));
      store.db.prepare("UPDATE working_memory_items SET status=?,version=version+1,updated_at=? WHERE id=? AND status='active'").run(limited||reconsidered?'inactive':'retired',now,item.id);
      store.db.prepare('INSERT OR REPLACE INTO working_memory_lifecycle(item_id,reason,created_at) VALUES (?,?,?)').run(item.id,reconsidered?'interpretation_reconsidered':limited?'automatic_recall_disabled':'source_revoked_or_changed',now);changed=true;
      // Do not edit a mixed paragraph by guessing which sentences are wrong.
      // Reopen its still-readable originals for a later evidence-backed rewrite.
      if(reconsidered||item.kind==='brief'&&!limited)for(const id of item.sourceIds){
        const pointer=store.db.prepare('SELECT item_id FROM working_memory_sources WHERE source_id=?').get(id) as {item_id:string}|undefined;
        if(pointer?.item_id!==item.id)continue;
        const evidence=resolveFullMemoryEvidence(store,id,now),raw=evidence&&canonicalEvidence(store,evidence)?rawItem(store,evidence):null;
        if(raw){saveItem(store,raw,now);store.db.prepare('UPDATE working_memory_sources SET item_id=? WHERE source_id=?').run(raw.id,id);}
      }
    }}
    const rows=store.db.prepare('SELECT seq,id FROM memory_evidence_index WHERE seq>? ORDER BY seq LIMIT 500').all(state.cursor) as {seq:number;id:string}[];
    const deferred=store.db.prepare('SELECT seq,source_id AS id FROM working_memory_deferred ORDER BY seq LIMIT 500').all() as {seq:number;id:string}[];
    for(const row of [...new Map([...deferred,...rows].map(row=>[row.id,row])).values()]){
      state.cursor=Math.max(state.cursor,row.seq);
      if(store.db.prepare('SELECT 1 FROM working_memory_sources WHERE source_id=?').get(row.id)){store.db.prepare('DELETE FROM working_memory_deferred WHERE source_id=?').run(row.id);continue;}
      const evidence=resolveFullMemoryEvidence(store,row.id,now);
      if(!evidence){if(deferSource(store,row.id,now))store.db.prepare('INSERT OR IGNORE INTO working_memory_deferred(source_id,seq) VALUES (?,?)').run(row.id,row.seq);else store.db.prepare('DELETE FROM working_memory_deferred WHERE source_id=?').run(row.id);continue;}
      store.db.prepare('DELETE FROM working_memory_deferred WHERE source_id=?').run(row.id);
      if(!canonicalEvidence(store,evidence))continue;
      const item=rawItem(store,evidence);if(!item)continue;
      saveItem(store,item,now);store.db.prepare('INSERT INTO working_memory_sources(source_id,item_id) VALUES (?,?)').run(evidence.id,item.id);changed=true;
    }
    const active=activeRows(store).map(row=>JSON.parse(row.body) as WorkingMemoryItem),protectedSet=protectedIds(store,active,now);
    const profile=store.persona?.cognitiveProfile?.memoryRetention,retention=typeof profile==='number'&&Number.isFinite(profile)?Math.max(.5,Math.min(1.5,.5+profile)):1;
    for(const item of active){
      const days=item.kind==='brief'?14:item.category==='conversation'?7:item.category==='psychology'?3:2;
      if(protectedSet.has(item.id)||now-item.acquiredAt<=days*DAY*retention)continue;
      store.db.prepare("UPDATE working_memory_items SET status='inactive',version=version+1,updated_at=? WHERE id=? AND status='active'").run(now,item.id);
      store.db.prepare('INSERT OR REPLACE INTO working_memory_lifecycle(item_id,reason,created_at) VALUES (?,\'left_active_attention\',?)').run(item.id,now);changed=true;
    }
    storeState(store,state,now,changed||rows.length>0);
  });
  return workingMemoryOverview(store,now);
}

export function updateWorkingMemorySupport(store:Store,sections:Array<{id:string;label:string;text:string}>,now:number):WorkingMemoryOverview {
  if(!Array.isArray(sections)||sections.length>32||new Set(sections.map(s=>s.id)).size!==sections.length||sections.some(s=>!s||typeof s.id!=='string'||!/^[a-z][a-z0-9_.-]{0,79}$/.test(s.id)||typeof s.label!=='string'||s.label.length>100||typeof s.text!=='string'||Buffer.byteLength(s.text)>96_000))throw new Error('Invalid working memory support sections');
  atomic(store,()=>{
    const before=supportRows(store),after=sections.map(section=>({...section,bytes:Buffer.byteLength(section.text)}));
    if(JSON.stringify(before)===JSON.stringify(after))return;
    store.db.prepare('DELETE FROM working_memory_support').run();
    for(const section of after)store.db.prepare('INSERT INTO working_memory_support(id,label,text,bytes,updated_at) VALUES (?,?,?,?,?)').run(section.id,section.label,section.text,section.bytes,now);
    const state=readState(store);if(state)storeState(store,state,now,true);
  });return workingMemoryOverview(store,now);
}

function visibleItems(store:Store,now:number,currentUserEventId?:string,processingGate=false):WorkingMemoryItem[]{
  const cache=new Map<string,MemoryEvidence|undefined>(),revisions=interpretationRevisions(store,now);
  return activeRows(store).map(row=>JSON.parse(row.body) as WorkingMemoryItem).filter(item=>sourceCurrent(store,item,now,currentUserEventId,processingGate,cache,revisions));
}
export function projectWorkingMemory(store:Store,now:number,currentUserEventId?:string,options:WorkingMemoryAttentionOptions={}):WorkingMemoryProjection {
  const all=activeRows(store),items=visibleItems(store,now,currentUserEventId,true),budgetSnapshot=contextBudget(store);
  const support=supportRows(store).reduce((sum,item)=>sum+estimateContextTokens(item.text),0);
  const configured=options.attentionTokens,attentionBudgetTokens=Math.min(budgetSnapshot.materialCapacityTokens,
    Number.isSafeInteger(configured)&&Number(configured)>=256?Number(configured):budgetSnapshot.attentionTokens);
  const excluded=new Set(options.excludeSourceIds??[]),current=new Set(options.currentSourceIds??[]),query=options.query?.slice(0,20_000)??'';
  const recentDialogue=new Set(items.filter(item=>item.category==='conversation').slice(-4).map(item=>item.id));
  const required=requiredIds(store,items,now),selections=new Map<string,WorkingMemoryProjection['selection'][number]>();
  const ranked=items.filter(item=>!item.sourceIds.every(id=>excluded.has(id))).map(item=>{
    const isCurrent=item.sourceIds.some(id=>current.has(id))||!!currentUserEventId&&item.entry?.sourceEventId===currentUserEventId;
    const priority=isCurrent?3:required.has(item.id)?2:recentDialogue.has(item.id)?1:0;
    const relevance=query?evidenceScore(item.text,query):0;
    const recency=6/(1+Math.max(0,now-item.acquiredAt)/(30*60_000));
    const reason:WorkingMemoryProjection['selection'][number]['reason']=isCurrent?'current':required.has(item.id)?'required':recentDialogue.has(item.id)?'recent_dialogue':relevance>0?'relevant':item.kind==='brief'?'summary':'recent';
    return{item,priority,score:Math.log2(1+relevance)*5+recency+(item.kind==='brief'?2:0),tokens:materialTokens(store,item),reason};
  }).sort((a,b)=>b.priority-a.priority||b.score-a.score||b.item.acquiredAt-a.item.acquiredAt||a.item.id.localeCompare(b.item.id));
  const selected:WorkingMemoryItem[]=[];let bytes=0,tokens=support;
  for(const candidate of ranked){
    // Required inputs can exceed the soft attention allowance. Report that fact;
    // never silently lose an unfinished request to make a gauge look smaller.
    if(candidate.priority<2&&tokens+candidate.tokens>attentionBudgetTokens)continue;
    selected.push(candidate.item);bytes+=candidate.item.bytes;tokens+=candidate.tokens;
    selections.set(candidate.item.id,{itemId:candidate.item.id,sourceIds:[...candidate.item.sourceIds],reason:candidate.reason,tokens:candidate.tokens});
  }
  selected.sort((a,b)=>a.acquiredAt-b.acquiredAt||a.fromAt-b.fromAt);
  const messages=new Map<number,Message>();
  for(const item of selected){const entry=item.entry;if(!entry||!['user_message','speech','delivery'].includes(entry.kind))continue;
    const row=typeof entry.details?.messageId==='number'?store.db.prepare('SELECT * FROM messages WHERE id=?').get(entry.details.messageId) as any:
      entry.kind==='user_message'?store.db.prepare("SELECT * FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(entry.sourceEventId) as any:undefined;
    if(!row||row.text!==entry.text||row.source_event_id!==entry.sourceEventId||row.direction!==(entry.kind==='user_message'?'in':'out'))continue;
    messages.set(row.id,{id:row.id,batchId:row.batch_id,ordinal:row.ordinal,direction:row.direction,text:row.text,createdAt:row.created_at,sourceEventId:row.source_event_id,proactive:Boolean(row.proactive)});
  }
  return{revision:readState(store)?.revision??0,rawEntries:selected.filter(item=>item.kind==='raw').map(item=>projectedEntry(store,item.entry!)),recentMessages:[...messages.values()].sort((a,b)=>a.id-b.id),
    briefs:selected.filter(item=>item.kind==='brief').map(item=>({text:item.text,fromAt:item.fromAt,throughAt:item.throughAt,acquiredAt:item.acquiredAt,sourceIds:[...item.sourceIds]})),
    sourceIds:[...new Set(selected.flatMap(item=>item.sourceIds))],hiddenCount:all.length-items.length,omittedCount:items.length-selected.length,
    omittedBytes:items.reduce((sum,item)=>sum+item.bytes,0)-bytes,projectedBytes:bytes,selectedTokens:tokens,attentionBudgetTokens,
    requiredOverflowTokens:Math.max(0,tokens-attentionBudgetTokens),budgetSnapshot,selection:selected.map(item=>selections.get(item.id)!)};
}

/** Runtime-only attention receipt; the administrator never changes selection by reading it. */
export function recordWorkingMemorySelection(store:Store,projection:WorkingMemoryProjection,now:number,options:{supports?:Array<{id:string;text:string}>}={}):void {
  const activeSupport=supportRows(store);
  const supports=(options.supports??activeSupport).flatMap(section=>{
    const active=activeSupport.find(item=>item.id===section.id);if(!active)return [];
    return[{id:section.id,hash:hash(active.text),tokens:Math.min(estimateContextTokens(active.text),estimateContextTokens(section.text))}];
  });
  const selectedTokens=projection.selection.reduce((sum,item)=>sum+item.tokens,0)+supports.reduce((sum,item)=>sum+item.tokens,0);
  const next={revision:projection.revision,configurationId:projection.budgetSnapshot.configurationId,attentionBudgetTokens:projection.attentionBudgetTokens,
    selectedTokens,requiredOverflowTokens:Math.max(0,selectedTokens-projection.attentionBudgetTokens),selection:projection.selection,supports};
  const previous=store.get<any>('working_memory_attention');
  if(previous?.at===now&&JSON.stringify({...previous,at:undefined})===JSON.stringify(next))return;
  store.set('working_memory_attention',{...next,at:now});
}

function requiredIds(store:Store,items:WorkingMemoryItem[],now:number):Set<string> {
  const protectedSet=new Set<string>();
  // Protect both directions of the latest known exchange before attention
  // ranking and compaction, not only after the final prompt has already lost it.
  const profile=store.persona?.cognitiveProfile?.memoryRetention,retention=typeof profile==='number'&&Number.isFinite(profile)?Math.max(.5,Math.min(1.5,.5+profile)):1;
  const exchange=new Set(currentExchangeSources(items.flatMap(item=>item.entry&&now-item.acquiredAt<=7*DAY*retention?[projectedEntry(store,item.entry)]:[])));
  for(const item of items)if(item.sourceIds.some(id=>exchange.has(id)))protectedSet.add(item.id);
  const current=store.get<string>('conversation_current_id'),row=current?store.db.prepare('SELECT body FROM conversation_episodes WHERE id=?').get(current) as {body:string}|undefined:undefined;
  const episode=row?JSON.parse(row.body):null;
  const unresolved=episode&&['continue','wait_event','interrupted'].includes(episode.status);
  const latestThought=unresolved&&(episode.openPoints?.length||episode.draft)?items.findLast(item=>item.category==='psychology'&&item.throughAt>=episode.createdAt):undefined;
  if(latestThought)protectedSet.add(latestThought.id);
  for(const item of items){
    if(unresolved&&item.entry?.sourceEventId===episode.rootEventId)protectedSet.add(item.id);
    for(const id of item.sourceIds){const evidence=resolveFullMemoryEvidence(store,id,now);if(!evidence)continue;
      const event=store.db.prepare('SELECT status FROM events WHERE id=?').get(evidence.sourceEventId) as {status:string}|undefined;
      if(event&&['pending','running','unperceived','attention_buffered'].includes(event.status))protectedSet.add(item.id);
      if(store.db.prepare("SELECT 1 FROM reminders WHERE source_event_id=? AND status='pending'").get(evidence.sourceEventId))protectedSet.add(item.id);
    }
    if(item.entry?.kind==='tool_request'){
      const action=item.entry.details?.actionId;
      if(typeof action==='string'&&store.db.prepare("SELECT 1 FROM actions WHERE id=? AND status IN ('requested','running')").get(action))protectedSet.add(item.id);
    }
  }
  return protectedSet;
}

function protectedIds(store:Store,items:WorkingMemoryItem[],now:number):Set<string> {
  return new Set([...requiredIds(store,items,now),...items.slice(-TAIL_PROTECTION).map(item=>item.id)]);
}
function candidates(store:Store,now:number):WorkingMemoryItem[]{const items=visibleItems(store,now,undefined,true),protectedSet=protectedIds(store,items,now);return items.filter(item=>!protectedSet.has(item.id));}
/** The maintenance model sees each text once. Coverage proofs and the stored
 * entry's copy are host audit data, independently bounded by CAPTURE_BYTES. */
function compactionSurface(items:WorkingMemoryItem[]):string {
  return JSON.stringify(items.map(item=>({kind:item.kind,category:item.category,fromAt:new Date(item.fromAt).toISOString(),throughAt:new Date(item.throughAt).toISOString(),acquiredAt:new Date(item.acquiredAt).toISOString(),text:item.text,
    ...(item.entry?{author:item.entry.author,experienceKind:item.entry.kind,actor:item.entry.actorId,details:item.entry.details}:{})})));
}
export function captureWorkingMemoryCompaction(store:Store,now:number):WorkingMemoryCapture|null {
  const state=readState(store);if(!state||state.requestedAt===null)return null;
  const entries=candidates(store,now),items:WorkingMemoryItem[]=[];
  for(const item of entries){
    const next=[...items,item],sourceDigests=Object.assign({},...next.map(value=>value.sourceDigests));
    if(Buffer.byteLength(compactionSurface(next))>BATCH_BYTES||Buffer.byteLength(JSON.stringify({items:next,sourceDigests}))>CAPTURE_BYTES-1600)continue;items.push(item);
  }
  // A new summary must include the actual clarification, not just reprocess the
  // same old sources after a correction arrived while they were being compacted.
  const allSources=items.flatMap(item=>item.sourceIds),revisions=interpretationRevisions(store,now);
  const blocked=new Set(unresolvedInterpretationRevisions(store,allSources,now,now,revisions).flatMap(revision=>revision.previousSources));
  for(let index=items.length-1;index>=0;index--)if(items[index]!.sourceIds.some(id=>blocked.has(resolveFullMemoryEvidence(store,id,now)?.aliasOf??id)))items.splice(index,1);
  if(!items.length||items.length===1&&items[0]!.bytes<=1024)return null;
  return{id:randomUUID(),instanceId:store.config.id,createdAt:now,workspaceRevision:state.revision,cutoff:cutoffs(store),items,
    sourceDigests:Object.assign({},...items.map(item=>item.sourceDigests)),beforeBytes:items.reduce((sum,item)=>sum+item.bytes,0),
    beforeTokens:items.reduce((sum,item)=>sum+materialTokens(store,item),0),budgetSnapshot:contextBudget(store)};
}
function captureHash(capture:WorkingMemoryCapture):string{return hash(capture);}
export function isWorkingMemoryCaptureCurrent(store:Store,capture:WorkingMemoryCapture,now:number):boolean {
  if(!capture||capture.instanceId!==store.config.id||capture.createdAt>now||!Array.isArray(capture.items)||!capture.items.length||JSON.stringify(capture.cutoff)!==JSON.stringify(cutoffs(store)))return false;
  const committed=store.db.prepare('SELECT capture_hash FROM working_memory_compactions WHERE id=?').get(capture.id) as {capture_hash:string}|undefined;
  if(committed)return committed.capture_hash===captureHash(capture);
  if(unresolvedInterpretationRevisions(store,capture.items.flatMap(item=>item.sourceIds),capture.createdAt,now).length)return false;
  const cache=new Map<string,MemoryEvidence|undefined>();
  const ids=new Set<string>();
  for(const item of capture.items){
    if(ids.has(item.id)||!digestValid(item))return false;ids.add(item.id);
    const current=store.db.prepare("SELECT version,hash FROM working_memory_items WHERE id=? AND status='active'").get(item.id) as {version:number;hash:string}|undefined;
    if(!current||current.version!==item.version||current.hash!==item.hash||!sourceCurrent(store,item,now,undefined,true,cache))return false;
    for(const id of item.sourceIds)if(capture.sourceDigests[id]!==item.sourceDigests[id])return false;
  }
  return capture.beforeBytes===capture.items.reduce((sum,item)=>sum+item.bytes,0);
}
export function commitWorkingMemoryCompaction(store:Store,capture:WorkingMemoryCapture,summary:string,now:number):WorkingMemoryCommit {
  const declined=(reason:string):WorkingMemoryCommit=>({committed:false,reason,beforeBytes:capture?.beforeBytes??0,afterBytes:capture?.beforeBytes??0,releasedBytes:0,revision:readState(store)?.revision??0});
  if(typeof summary!=='string'||!summary.trim()||Buffer.byteLength(summary)>BATCH_BYTES)return declined('empty_or_oversized_summary');
  return atomic(store,()=>{
    const existing=store.db.prepare('SELECT capture_hash,summary_hash,result FROM working_memory_compactions WHERE id=?').get(capture.id) as {capture_hash:string;summary_hash:string;result:string}|undefined;
    if(existing)return existing.capture_hash===captureHash(capture)&&existing.summary_hash===hash(summary)?JSON.parse(existing.result):declined('conflicting_replay');
    if(!isWorkingMemoryCaptureCurrent(store,capture,now))return declined('stale_sources_or_items');
    const state=readState(store)!;
    const item=seal({id:randomUUID(),kind:'brief',category:'brief',version:1,sourceIds:[...new Set(capture.items.flatMap(item=>item.sourceIds))],sourceDigests:{...capture.sourceDigests},
      fromAt:Math.min(...capture.items.map(item=>item.fromAt)),throughAt:Math.max(...capture.items.map(item=>item.throughAt)),
      acquiredAt:Math.max(...capture.items.map(item=>item.acquiredAt)),text:summary.trim()});
    const beforeTokens=capture.items.reduce((sum,item)=>sum+materialTokens(store,item),0),afterTokens=materialTokens(store,item);
    // Capacity is measured in visible estimated tokens. UTF-8 bytes can grow
    // when a smaller-token summary changes language; byte deltas remain audit
    // data and must not veto a real reduction in model context usage.
    if(afterTokens>=beforeTokens)return declined('summary_did_not_release_space');
    saveItem(store,item,now);
    for(const previous of capture.items)store.db.prepare("UPDATE working_memory_items SET status='covered',version=version+1,updated_at=? WHERE id=? AND status='active'").run(now,previous.id);
    for(const id of item.sourceIds)store.db.prepare('UPDATE working_memory_sources SET item_id=? WHERE source_id=?').run(item.id,id);
    state.lastCompactedAt=now;state.lastReleasedBytes=capture.beforeBytes-item.bytes;state.lastReleasedTokens=beforeTokens-afterTokens;storeState(store,state,now,true);
    const result:WorkingMemoryCommit={committed:true,beforeBytes:capture.beforeBytes,afterBytes:item.bytes,releasedBytes:state.lastReleasedBytes,beforeTokens,afterTokens,releasedTokens:state.lastReleasedTokens,briefId:item.id,revision:state.revision};
    store.db.prepare('INSERT INTO working_memory_compactions(id,capture_hash,summary_hash,result,created_at) VALUES (?,?,?,?,?)').run(capture.id,captureHash(capture),hash(summary),JSON.stringify(result),now);
    return result;
  });
}

export function workingMemoryOverview(store:Store,now:number,details=false):WorkingMemoryOverview {
  const state=readState(store),items=visibleItems(store,now),supports=supportRows(store),protectedBytes=supports.reduce((sum,section)=>sum+section.bytes,0);
  const used=items.reduce((sum,item)=>sum+item.bytes,0)+protectedBytes,legacyBudget=legacyByteCapacity(store),budget=contextBudget(store),sections:WorkingMemorySection[]=[];
  const measured=new Map(items.map(item=>{const text=materialText(store,item);return[item.id,{text,tokens:estimateContextTokens(text)}] as const;}));
  const attention=store.get<any>('working_memory_attention'),selected=new Set<string>((attention?.selection??[]).map((item:any)=>item.itemId));
  const protectedTokens=supports.reduce((sum,section)=>sum+estimateContextTokens(section.text),0),usedTokens=[...measured.values()].reduce((sum,value)=>sum+value.tokens,0)+protectedTokens;
  for(const [id,label] of Object.entries(CATEGORIES)){const grouped=items.filter(item=>item.category===id),bytes=grouped.reduce((sum,item)=>sum+item.bytes,0),tokens=grouped.reduce((sum,item)=>sum+measured.get(item.id)!.tokens,0);
    sections.push({id,label,bytes,tokens,estimatedTokens:tokens,selectedTokens:grouped.filter(item=>selected.has(item.id)).reduce((sum,item)=>sum+measured.get(item.id)!.tokens,0),
      percentOfUsed:usedTokens?tokens/usedTokens*100:0,percentOfWindow:tokens/budget.windowTokens*100,items:grouped.length,...(details?{text:grouped.map(item=>measured.get(item.id)!.text).join('\n')}:{})});}
  for(const support of supports){const tokens=estimateContextTokens(support.text),selectedSupport=attention?.supports?.find((item:any)=>item.id===support.id&&item.hash===hash(support.text));
    sections.push({id:support.id,label:support.label,bytes:support.bytes,tokens,estimatedTokens:tokens,selectedTokens:selectedSupport?Math.min(tokens,selectedSupport.tokens):0,percentOfUsed:usedTokens?tokens/usedTokens*100:0,percentOfWindow:tokens/budget.windowTokens*100,items:support.bytes?1:0,...(details?{text:support.text}:{})});}
  const selectedTokens=sections.reduce((sum,section)=>sum+section.selectedTokens,0),ratio=usedTokens/budget.materialCapacityTokens;
  const reasons=state?.compactionReasons??[];
  const high=ratio>=.85||state?.highSince!==null&&state?.highSince!==undefined&&ratio>=.6,requested=ratio>=.7||reasons.length>0||state?.requestedAt!==null&&state?.requestedAt!==undefined&&ratio>=.6;
  const level=high?'high':requested?'organizing':'normal',status=high?'high_load':requested?'requested':'idle';
  const retired=Number((store.db.prepare("SELECT count(*) AS n FROM working_memory_items WHERE status='retired'").get() as any).n);
  const inactive=Number((store.db.prepare("SELECT count(*) AS n FROM working_memory_items WHERE status='inactive'").get() as any).n);
  const day=Date.parse(new Date(now).toISOString().slice(0,10));
  const lightUsed=Number((store.db.prepare("SELECT count(*) AS n FROM memory_job_steps s JOIN memory_jobs j ON j.id=s.job_id WHERE s.kind IN ('consolidation','review') AND s.started_at>=? AND s.started_at<? AND json_extract(j.snapshot,'$.tier')='light'").get(day,day+86400000) as any).n);
  const budgetState={used:memoryCallsToday(store,now),limit:null,lightUsed,lightLimit:null,resetsAt:null};
  const job=store.db.prepare("SELECT status,due_at,error FROM memory_jobs WHERE json_extract(snapshot,'$.kind')='workspace' AND status IN ('running','pending','failed') ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END,rowid LIMIT 1").get() as {status:'running'|'pending'|'failed';due_at:number;error:string|null}|undefined;
  let maintenanceStatus:WorkingMemoryOverview['maintenance']['status']=job?.status??status,nextAttemptAt=job&&job.status!=='running'?job.due_at:null;
  if(maintenanceStatus!=='running'&&requested){
    if(store.config.memoryConsolidation?.enabled===false)maintenanceStatus='disabled';
  }
  return{available:Boolean(state),initialized:Boolean(state),version:state?.revision??0,revision:state?.revision??0,updatedAt:state?.updatedAt??null,
    budgetBytes:legacyBudget,capacityBytes:legacyBudget,usedBytes:used,remainingBytes:Math.max(0,legacyBudget-used),freeBytes:Math.max(0,legacyBudget-used),overflowBytes:Math.max(0,used-legacyBudget),protectedBytes,
    accountingVersion:2,byteCapacityDeprecated:true,budgetSnapshot:budget,windowTokens:budget.windowTokens,capacityTokens:budget.materialCapacityTokens,usedTokens,freeTokens:Math.max(0,budget.materialCapacityTokens-usedTokens),overflowTokens:Math.max(0,usedTokens-budget.materialCapacityTokens),protectedTokens,selectedTokens,
    usedPercent:(usedTokens+budget.reservedTokens)/budget.windowTokens*100,materialUsedPercent:ratio*100,reservedTokens:{protocol:budget.protocolTokens,output:budget.outputReserveTokens,safety:budget.safetyTokens,total:budget.reservedTokens},
    attention:{selectedAt:attention?.at??null,containerRevision:attention?.revision??null,selectedTokens,attentionBudgetTokens:attention?.attentionBudgetTokens??null,requiredOverflowTokens:attention?.requiredOverflowTokens??0,basis:'last_assembly'},
    estimatedTokens:sections.reduce((sum,section)=>sum+section.estimatedTokens,0),sections,...(details?{items}:{}),
    pressure:{level,since:high?state?.highSince??null:requested?state?.requestedAt??null:null,message:high?'维护材料较多，正在等待整理释放空间。':requested?'已有较早或较多材料，已安排后台整理。':'当前材料容量有充足余量。'},
    maintenance:{status:maintenanceStatus,lastFreedBytes:state?.lastReleasedBytes??0,lastFreedTokens:state?.lastReleasedTokens??0,lastFinishedAt:state?.lastCompactedAt??null,requestedAt:state?.requestedAt??null,error:job?.error??null,nextAttemptAt,budget:budgetState},
    compaction:{requested:Boolean(requested),requestedAt:state?.requestedAt??null,highSince:state?.highSince??null,lastCompactedAt:state?.lastCompactedAt??null,lastReleasedBytes:state?.lastReleasedBytes??0,status,candidateCount:Math.max(0,items.length-TAIL_PROTECTION),reasons},
    counts:{raw:items.filter(item=>item.kind==='raw').length,brief:items.filter(item=>item.kind==='brief').length,retired,inactive},modelContextWindow:budget.windowTokens,migration:state?.migration??null};
}
