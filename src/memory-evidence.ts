import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.ts';
import type { MemoryEvidence } from './memory-types.ts';
import type { NovelEntry } from './narrative-types.ts';
import { messageIsRead, messageReadAt } from './message-awareness.ts';
import { isTemporallyTrusted } from './narrative-temporal-store.ts';
import { narrativeSceneAt } from './narrative-time.ts';
import { memorySourceIsRevoked } from './memory-lifecycle.ts';
import { interpretationRevisions,resolveInterpretationEvidence } from './knowledge-revisions.ts';

const VISIBLE = new Set(['perception','psychology','speech','embodied','tool_request','tool_result','user_message','delivery','reminder','dream']);
const LEGACY = new Set(['user_message','tool_result','world','life','observation']);
export const RECALL_TOOLS = new Set(['search_experiences','read_experience','read_messages','list_cognition','search_cognition','read_cognition','search_understandings','read_understanding','recall_relationships','recall_continuity']);
export const DAY = 86_400_000;
export function bounded<T>(values:T[],bytes:number,count:number):T[]{let size=0;return values.filter(value=>{const n=Buffer.byteLength(JSON.stringify(value));if(count<=0||size+n>bytes)return false;size+=n;count--;return true;});}
export function memoryCutoff(store:Store):number{return store.get<number>('narrative_context_cutoff')??0;}
export function evidenceTerms(query:string):string[]{const text=query.toLowerCase();const parts=text.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]+/g)??[];const terms=new Set<string>();for(const part of parts){if(/^[\u4e00-\u9fff]+$/.test(part)){for(let i=0;i<part.length-1;i++)terms.add(part.slice(i,i+2));if(part.length<=8)terms.add(part);}else terms.add(part);}return [...terms].filter(term=>!['什么','那个','这个','时候','事情','一下','记得','我们','你们','他们','之前','最近'].includes(term));}
export function evidenceScore(text:string,query:string):number{const lower=text.toLowerCase();return evidenceTerms(query).reduce((sum,term)=>sum+(lower.includes(term)?Math.min(term.length,6):0),0);}
function blocked(store:Store,id:string):boolean{return memorySourceIsRevoked(store,id);}
function messageEligible(store:Store,eventId:string,now:number,currentUserEventId?:string,visited=new Set<string>()):boolean{
  if(visited.has(eventId)||visited.size>=32||blocked(store,`event:${eventId}`))return false;
  visited.add(eventId);
  const event=store.db.prepare('SELECT kind,status,created_at,body FROM events WHERE id=?').get(eventId) as any;
  if(event?.created_at>now)return false;
  if(event?.status==='unperceived'||event?.status==='superseded')return false;
  if(event?.kind==='tool_result'){
    const body=JSON.parse(event.body);
    const action=typeof body.actionId==='string'?store.db.prepare('SELECT source_event_id FROM actions WHERE id=?').get(body.actionId) as any:undefined;
    if(action&&!messageEligible(store,action.source_event_id,now,currentUserEventId,visited))return false;
  }
  const message=store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(eventId) as any;
  // A running/current event is not proof of awareness. Arrival, processing and
  // actually reading the body have independent lifecycles.
  if(event?.kind==='user_message'&&!messageIsRead(store,eventId,now))return false;
  if(message){
    if(message.id<=(store.get<number>('context_cutoff')??0))return false;
    if(currentUserEventId){const current=store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(currentUserEventId) as any;if(!current||message.id>current.id)return false;}
  }
  return true;
}
function detailsText(entry:NovelEntry):string{
  const keys:Record<string,string[]>={perception:['sense'],speech:['to','disposition'],embodied:['mode','targetId','disposition'],tool_request:['tool','args','disposition'],tool_result:['tool','status','output','error'],user_message:['attachments','media','platformEvent'],delivery:['disposition'],reminder:['operation','action']};
  const details=Object.fromEntries((keys[entry.kind]??[]).filter(key=>entry.details?.[key]!==undefined).map(key=>[key,entry.details![key]]));
  return entry.text+(Object.keys(details).length?'\n'+JSON.stringify(details):'');
}
function preview(text:string):Pick<MemoryEvidence,'text'|'truncated'|'originalChars'>{return text.length<=8000?{text}:{text:text.slice(0,8000)+'\n[原始记录过长，此处为前 8000 字符的证据预览。]',truncated:true,originalChars:text.length};}
/** Resolve only character-visible evidence. Raw narrator text and its IDs never become memory sources. */
export function resolveFullMemoryEvidence(store:Store,id:string,now:number,currentUserEventId?:string,interpretationPath=new Set<string>()):MemoryEvidence|undefined{
  if(blocked(store,id)||!isTemporallyTrusted(store,id))return;
  if(id.startsWith('interpretation:')){
    if(interpretationPath.has(id)||interpretationPath.size>=32)return;
    const path=new Set([...interpretationPath,id]);
    return resolveInterpretationEvidence(store,id,now,source=>resolveFullMemoryEvidence(store,source,now,currentUserEventId,path));
  }
  const indexed=store.db.prepare('SELECT seq FROM memory_evidence_index WHERE id=?').get(id) as any;
  const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as any;
  if(row){const entry={...JSON.parse(row.body),seq:row.seq} as NovelEntry;
    if(entry.at>now||entry.seq<=memoryCutoff(store)||!VISIBLE.has(entry.kind)||!entry.knownBy.includes('character')||!messageEligible(store,entry.sourceEventId,now,currentUserEventId)||blocked(store,`event:${entry.sourceEventId}`))return;
    if(entry.kind==='user_message'&&store.db.prepare('SELECT 1 FROM narrative_entries WHERE id=?').get(`message-read:${entry.sourceEventId}`))return;
    if(['tool_request','tool_result'].includes(entry.kind)&&RECALL_TOOLS.has(String(entry.details?.tool)))return;
    const acquisition=entry.kind==='perception'&&entry.details?.messageAcquisition===true;
    const receivedAt=acquisition?entry.details?.receivedAt:undefined;
    const occurredAt=typeof receivedAt==='number'?receivedAt:entry.kind==='perception'?narrativeSceneAt(entry):entry.at;
    // Visibility still depends on entry.at above. Once acquired, a perceived
    // statement keeps the scene's original date even if inference crossed midnight.
    return{id,seq:indexed?.seq??0,at:occurredAt,kind:acquisition?'user_message':entry.kind,text:detailsText(entry),sourceEventId:entry.sourceEventId,sourceIds:[id],...(acquisition?{acquiredAt:messageReadAt(store,entry.sourceEventId)??entry.at}:entry.kind==='perception'&&occurredAt!==entry.at?{acquiredAt:entry.at}:{})};
  }
  if(id.startsWith('event:')){
    const event=store.db.prepare('SELECT * FROM events WHERE id=?').get(id.slice(6)) as any;
    if(!event||!LEGACY.has(event.kind)||event.created_at>now||(event.kind!=='user_message'&&event.status!=='done'&&event.id!==currentUserEventId)||!messageEligible(store,event.id,now,currentUserEventId))return;
    if(event.kind==='user_message'&&store.db.prepare('SELECT 1 FROM narrative_entries WHERE id=?').get(`message-read:${event.id}`)){
      const acquired=resolveFullMemoryEvidence(store,`message-read:${event.id}`,now,currentUserEventId);
      // Existing character/intention contracts supply event:<id>. Preserve that
      // reference, but resolve its text, time and visibility through actual reading.
      return acquired?{...acquired,id,sourceIds:[id],aliasOf:acquired.id}:undefined;
    }
    if(event.created_at<=(store.get<number>('life_context_cutoff')??-1))return;
    const body=JSON.parse(event.body);
    // Older memory sources may cite the observation event rather than its
    // perception rows. That alias must not resurrect time-conflicted evidence.
    // Actual character speech/thought remains historical evidence of what the
    // character said/felt; correcting a world event does not erase that history.
    if(event.kind==='observation'&&Array.isArray(body.observations)&&body.observations.some((observation:unknown)=>{
      if(!observation||typeof observation!=='object'||Array.isArray(observation))return false;
      const record=observation as {id?:unknown;sourceIds?:unknown};
      const ids=[record.id,...(Array.isArray(record.sourceIds)?record.sourceIds:[])].filter((value):value is string=>typeof value==='string');
      return ids.some(source=>!isTemporallyTrusted(store,source));
    }))return;
    if(event.kind==='tool_result'&&RECALL_TOOLS.has(String(body.tool)))return;
    // A perception event carries only received observations. Never resolve narration/world_generation.
    const allowed:Record<string,string[]>={user_message:['text','attachments','media','platformEvent'],tool_result:['tool','args','status','output','error'],observation:['observations'],life:['reason','experienceIds'],world:['title','text','detail','worldEvent']};
    const safe=Object.fromEntries(allowed[event.kind].filter(key=>body[key]!==undefined).map(key=>[key,body[key]]));
    if(!Object.keys(safe).length)return;
    return{id,seq:indexed?.seq??0,at:event.created_at,kind:event.kind,text:JSON.stringify(safe),sourceEventId:event.id,sourceIds:[id]};
  }
  if(id.startsWith('life:')){
    const life=store.db.prepare('SELECT * FROM life_experiences WHERE id=?').get(id.slice(5)) as any;
    if(!life||life.occurred_at>now||life.occurred_at<=(store.get<number>('life_context_cutoff')??-1))return;
    const value=JSON.parse(life.body);if(value.causedByEventId&&(blocked(store,`event:${value.causedByEventId}`)||!messageEligible(store,value.causedByEventId,now,currentUserEventId)))return;return{id,seq:indexed?.seq??0,at:life.occurred_at,kind:value.kind==='dream'?'dream':'life',text:JSON.stringify(value),sourceEventId:value.causedByEventId??'',sourceIds:[id]};
  }
}
/** Existing consolidation callers keep the explicitly marked 8k preview. */
export function resolveMemoryEvidence(store:Store,id:string,now:number,currentUserEventId?:string):MemoryEvidence|undefined{const entry=resolveFullMemoryEvidence(store,id,now,currentUserEventId);return entry?{...entry,...preview(entry.text)}:undefined;}
/** Append source pointers, never copy omniscient content. Pending/future inputs are indexed once eligible. */
export function syncMemoryEvidence(store:Store,now:number):void{
  const insert=store.db.prepare('INSERT OR IGNORE INTO memory_evidence_index(id,source_type,source_id,occurred_at) VALUES (?,?,?,?)');
  for(const revision of interpretationRevisions(store,now))if(revision.judgmentSource&&resolveFullMemoryEvidence(store,revision.judgmentSource,now))insert.run(revision.judgmentSource,'interpretation',revision.id,revision.at);
  const unread=new Set((store.db.prepare("SELECT id FROM events WHERE kind='user_message'").all() as any[]).filter(row=>!messageIsRead(store,row.id,now)).map(row=>row.id));
  // The acquisition row has a new sequence even when the original arrival was
  // already passed by a consolidation cursor. Never index its raw arrival alias.
  for(const row of store.db.prepare('SELECT id,kind,source_event_id,occurred_at FROM narrative_entries WHERE occurred_at<=? AND NOT EXISTS (SELECT 1 FROM memory_evidence_index i WHERE i.id=narrative_entries.id) ORDER BY seq').all(now) as any[]){
    if(unread.has(row.source_event_id))continue;
    if(row.kind==='user_message'&&store.db.prepare('SELECT 1 FROM narrative_entries WHERE id=?').get(`message-read:${row.source_event_id}`))continue;
    insert.run(row.id,'novel',row.id,row.occurred_at);
  }
  for(const row of store.db.prepare("SELECT id,kind,created_at FROM events WHERE status='done' AND created_at<=? AND kind IN ('user_message','tool_result','world','life','observation') AND NOT EXISTS (SELECT 1 FROM memory_evidence_index i WHERE i.id='event:'||events.id) AND NOT EXISTS (SELECT 1 FROM narrative_entries n WHERE n.source_event_id=events.id AND (n.kind=events.kind OR n.id='message-read:'||events.id)) ORDER BY rowid").all(now) as any[]){if(!unread.has(row.id))insert.run(`event:${row.id}`,'event',row.id,row.created_at);}
  for(const row of store.db.prepare("SELECT id,occurred_at FROM life_experiences WHERE occurred_at<=? AND NOT EXISTS (SELECT 1 FROM memory_evidence_index i WHERE i.id='life:'||life_experiences.id) ORDER BY occurred_at,rowid").all(now) as any[])insert.run(`life:${row.id}`,'life',row.id,row.occurred_at);
}
export interface EvidenceOptions{after?:number;through?:number;limit?:number;query?:string;ids?:string[];currentUserEventId?:string;from?:number;to?:number}
export function memoryEvidence(store:Store,now:number,options:EvidenceOptions={}):MemoryEvidence[]{
  syncMemoryEvidence(store,now);const limit=Math.max(1,Math.min(options.limit??100,300));
  if(options.ids){if(options.ids.length>100)throw new Error('At most 100 memory source IDs');return bounded([...new Set(options.ids)].map(id=>resolveMemoryEvidence(store,id,now,options.currentUserEventId)).filter((value):value is MemoryEvidence=>!!value),64_000,limit);}
  const rows=store.db.prepare('SELECT id FROM memory_evidence_index WHERE seq>? AND seq<=? ORDER BY seq DESC').iterate(options.after??0,options.through??Number.MAX_SAFE_INTEGER) as Iterable<{id:string}>;
  const matches:Array<{entry:MemoryEvidence;score:number}>=[];
  for(const row of rows){const entry=resolveMemoryEvidence(store,row.id,now,options.currentUserEventId);if(!entry||entry.aliasOf||entry.at<(options.from??0)||entry.at>(options.to??now))continue;const score=options.query?evidenceScore(entry.text,options.query):0;if(options.query&&!score)continue;matches.push({entry,score});if(!options.query&&matches.length>=limit)break;}
  if(options.query)matches.sort((a,b)=>b.score-a.score||b.entry.at-a.entry.at);
  return bounded(matches.map(item=>item.entry),64_000,limit);
}
export function searchExperiences(store:Store,query:string,now:number,options:ExperienceSearchOptions={}):MemoryEvidence[]{
  return searchExperiencesPage(store,query,now,{...options,limit:Math.max(1,Math.min(options.limit??12,30))}).entries;
}
export function readExperiences(store:Store,ids:string[],now:number):MemoryEvidence[]{if(!Array.isArray(ids)||ids.length>12||ids.some(id=>typeof id!=='string'||id.length>240))throw new Error('Provide at most 12 experience IDs');return memoryEvidence(store,now,{ids,limit:12});}

export interface ExperienceSearchOptions {from?:number;to?:number;limit?:number;cursor?:string;currentUserEventId?:string;throughSeq?:number}
export interface ExperienceReadOptions {offset?:number;limit?:number;before?:number;after?:number;currentUserEventId?:string;throughSeq?:number}
export interface ExperienceSearchPage {entries:MemoryEvidence[];nextCursor?:string;hasMore:boolean;total:number;asOf:number}
export interface ExperienceReadPage {entries:MemoryEvidence[];targetId:string;offset:number;nextOffset?:number;originalChars:number;hasMore:boolean}
interface SearchCursor {version:1;scope:string;query:string;results:string;asOf:number;through:number;offset:number}
const CURSOR_LIFETIME=15*60_000;
// A browser/tool pagination cursor is intentionally short-lived and invalid after runtime restart.
const CURSOR_SECRET=randomBytes(32);
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function cursorError(message:string,code:'MEMORY_CURSOR_INVALID'|'MEMORY_CURSOR_EXPIRED'='MEMORY_CURSOR_INVALID'):Error{return Object.assign(new Error(message),{code});}
function visibilityScope(store:Store,currentUserEventId?:string):string{
  const suppressed=store.db.prepare('SELECT source_id FROM memory_suppressed_sources ORDER BY source_id').all();
  return hash([store.dir,currentUserEventId??null,memoryCutoff(store),store.get('context_cutoff')??0,store.get('life_context_cutoff')??-1,suppressed]);
}
function encodeCursor(cursor:SearchCursor):string{const data=Buffer.from(JSON.stringify(cursor)).toString('base64url');return data+'.'+createHmac('sha256',CURSOR_SECRET).update(data).digest('base64url');}
function decodeCursor(value:string):SearchCursor{
  try{
    if(typeof value!=='string'||value.length>2048||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value))throw new Error();
    const [data,signature]=value.split('.');const actual=Buffer.from(signature,'base64url'),expected=createHmac('sha256',CURSOR_SECRET).update(data).digest();
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new Error();
    const decoded=JSON.parse(Buffer.from(data,'base64url').toString('utf8')) as SearchCursor;
    if(decoded.version!==1||typeof decoded.scope!=='string'||typeof decoded.query!=='string'||typeof decoded.results!=='string'||![decoded.asOf,decoded.through,decoded.offset].every(n=>Number.isSafeInteger(n)&&n>=0))throw new Error();
    return decoded;
  }catch{throw cursorError('Experience cursor is invalid; start a new search');}
}
function integer(value:unknown,fallback:number,min:number,max:number,label:string):number{
  if(value===undefined)return fallback;if(!Number.isSafeInteger(value)||Number(value)<min||Number(value)>max)throw new Error(`${label} must be an integer between ${min} and ${max}`);return Number(value);
}
function searchParameters(query:string,options:ExperienceSearchOptions):{query:string;limit:number}{
  if(typeof query!=='string'||!query.trim()||query.length>500||/[\x00-\x1f\x7f]/.test(query))throw new Error('Experience query must contain 1–500 characters');
  for(const name of ['from','to','throughSeq'] as const)if(options[name]!==undefined)integer(options[name],0,0,Number.MAX_SAFE_INTEGER,name);
  if(options.from!==undefined&&options.to!==undefined&&options.from>options.to)throw new Error('Experience from must not exceed to');
  return{query:query.trim(),limit:integer(options.limit,12,1,100,'search limit')};
}
function sliceEvidence(entry:MemoryEvidence,offset:number,limit:number,role?:MemoryEvidence['role']):MemoryEvidence{
  const end=Math.min(entry.text.length,offset+limit);const truncated=offset>0||end<entry.text.length;
  return{...entry,text:entry.text.slice(offset,end),offset,originalChars:entry.text.length,truncated,...(end<entry.text.length?{nextOffset:end}:{}),...(role?{role}:{})};
}
function searchExcerpt(entry:MemoryEvidence,query:string):MemoryEvidence{
  const text=entry.text.toLowerCase();const exact=text.indexOf(query.toLowerCase());
  const matched=exact>=0?exact:evidenceTerms(query).sort((a,b)=>b.length-a.length).map(term=>text.indexOf(term)).find(index=>index>=0)??0;
  const offset=Math.max(0,matched-180);return{...sliceEvidence(entry,offset,1200),excerpt:true};
}
/** Search complete first-person evidence, then return bounded matching snippets. */
export function searchExperiencesPage(store:Store,query:string,now:number,options:ExperienceSearchOptions={}):ExperienceSearchPage{
  const normalized=searchParameters(query,options);query=normalized.query;
  const scope=visibilityScope(store,options.currentUserEventId),queryHash=hash([query,options.from??null,options.to??null,options.throughSeq??null]);
  const cursor=options.cursor?decodeCursor(options.cursor):undefined;
  if(cursor&&(cursor.scope!==scope||cursor.query!==queryHash))throw cursorError('Experience cursor scope or visibility changed; start a new search');
  if(cursor&&(now<cursor.asOf||now-cursor.asOf>CURSOR_LIFETIME))throw cursorError('Experience cursor is expired; start a new search','MEMORY_CURSOR_EXPIRED');
  syncMemoryEvidence(store,now);
  const asOf=cursor?.asOf??now;
  const through=cursor?.through??Math.min(options.throughSeq??Number.MAX_SAFE_INTEGER,Number(store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM memory_evidence_index').get()!.n));
  const matches:Array<{entry:MemoryEvidence;score:number}>=[];
  for(const row of store.db.prepare('SELECT id FROM memory_evidence_index WHERE seq<=? ORDER BY seq DESC').iterate(through) as Iterable<{id:string}>){
    const entry=resolveFullMemoryEvidence(store,row.id,asOf,options.currentUserEventId);
    if(!entry||entry.aliasOf||entry.at<(options.from??0)||entry.at>(options.to??asOf))continue;
    const score=evidenceScore(entry.text,query);if(score>0)matches.push({entry:searchExcerpt(entry,query),score});
  }
  matches.sort((a,b)=>b.score-a.score||b.entry.at-a.entry.at||b.entry.seq-a.entry.seq||a.entry.id.localeCompare(b.entry.id));
  const results=hash(matches.map(match=>[match.entry.id,match.entry.seq]));
  if(cursor&&cursor.results!==results)throw cursorError('Experience cursor visibility or results changed; start a new search');
  const offset=cursor?.offset??0;if(offset>matches.length)throw cursorError('Experience cursor results changed; start a new search');
  const entries:MemoryEvidence[]=[];let bytes=0;
  for(const match of matches.slice(offset)){
    const size=Buffer.byteLength(JSON.stringify(match.entry));if(entries.length>=normalized.limit||bytes+size>64_000)break;
    entries.push(match.entry);bytes+=size;
  }
  if(visibilityScope(store,options.currentUserEventId)!==scope)throw cursorError('Experience visibility changed during search; retry');
  const next=offset+entries.length,hasMore=next<matches.length;
  return{entries,total:matches.length,asOf,hasMore,...(hasMore?{nextCursor:encodeCursor({version:1,scope,query:queryHash,results,asOf,through,offset:next})}:{})};
}
/** Read one source in character offsets; surrounding entries independently pass every visibility check. */
export function readExperiencePage(store:Store,id:string,now:number,options:ExperienceReadOptions={}):ExperienceReadPage{
  if(typeof id!=='string'||!id.trim()||id.length>240||/[\x00-\x1f\x7f]/.test(id))throw new Error('Provide a valid experience ID');
  const offset=integer(options.offset,0,0,Number.MAX_SAFE_INTEGER,'offset');
  const limit=integer(options.limit,8000,1,8000,'read limit');
  const before=integer(options.before,0,0,5,'before'),after=integer(options.after,0,0,5,'after');
  const through=integer(options.throughSeq,Number.MAX_SAFE_INTEGER,0,Number.MAX_SAFE_INTEGER,'throughSeq');
  syncMemoryEvidence(store,now);const scope=visibilityScope(store,options.currentUserEventId);
  const target=resolveFullMemoryEvidence(store,id,now,options.currentUserEventId);
  if(!target||(options.throughSeq!==undefined&&(!target.seq||target.seq>through)))return{entries:[],targetId:id,offset,originalChars:0,hasMore:false};
  if(offset>target.text.length)throw new Error('Experience offset exceeds its original text length');
  const segment=sliceEvidence(target,offset,limit,'target');
  const earlier:MemoryEvidence[]=[],later:MemoryEvidence[]=[];
  if(before||after){
    const chronological=(a:MemoryEvidence,b:MemoryEvidence)=>a.at-b.at||a.seq-b.seq;
    for(const row of store.db.prepare('SELECT id FROM memory_evidence_index WHERE seq<=? ORDER BY occurred_at,seq').iterate(through) as Iterable<{id:string}>){
      if(row.id===id||row.id===target.aliasOf)continue;const neighbor=resolveFullMemoryEvidence(store,row.id,now,options.currentUserEventId);if(!neighbor||neighbor.aliasOf)continue;
      // Index order records acquisition, while a delayed message's evidence time
      // is its original sending time. Keep the nearest bounded neighbors by the
      // latter rather than assuming index order is chronological for every source.
      if(chronological(neighbor,target)<0){
        if(before){earlier.push(neighbor);earlier.sort(chronological);if(earlier.length>before)earlier.shift();}
      }else if(after){later.push(neighbor);later.sort(chronological);if(later.length>after)later.pop();}
    }
  }
  if(visibilityScope(store,options.currentUserEventId)!==scope)throw new Error('Experience visibility changed during reading; retry');
  const entries=[...earlier.map(entry=>sliceEvidence(entry,0,Math.min(limit,1000),'before')),segment,...later.map(entry=>sliceEvidence(entry,0,Math.min(limit,1000),'after'))];
  return{entries,targetId:id,offset,originalChars:target.text.length,hasMore:segment.nextOffset!==undefined,...(segment.nextOffset!==undefined?{nextOffset:segment.nextOffset}:{})};
}
