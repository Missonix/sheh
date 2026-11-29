import type { Store } from './store.ts';
import type { NovelEntry } from './narrative-types.ts';
import { messageAwareness, messageIsRead } from './message-awareness.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { isTemporallyTrusted } from './narrative-temporal-store.ts';
import { recallReceiptIsCurrent } from './recall-visibility.ts';
import { boundCharacterFields } from './character-surface.ts';

const TOOLS=new Set(['search_experiences','read_experience','list_cognition','search_cognition','read_cognition','search_understandings','read_understanding','recall_relationships','recall_continuity']);
const COGNITION=new Set(['list_cognition','search_cognition','read_cognition']);
const TTL=15*60_000;
const record=(value:unknown):Record<string,any>|null=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:null;
function parsed(text:unknown):Record<string,any>|null{try{return typeof text==='string'?record(JSON.parse(text)):null;}catch{return null;}}
type Options={currentUserEventId?:string;cognitionRevision?:string};
function blocked(store:Store,id:string):boolean{return Boolean(store.db.prepare('SELECT 1 FROM memory_suppressed_sources WHERE source_id=?').get(id));}

/** A result can descend from another tool or a conversation continuation.
 * Inspect the originating input, not just the last tool event's timestamp. */
function eventKnown(store:Store,eventId:string,now:number,currentUserEventId:string|undefined,seen=new Set<string>()):boolean{
  if(seen.has(eventId)||seen.size>=32||blocked(store,`event:${eventId}`))return false;
  seen.add(eventId);
  const event=store.db.prepare('SELECT kind,status,created_at,body FROM events WHERE id=?').get(eventId) as any;
  if(!event||event.created_at>now||event.created_at<=(store.get<number>('life_context_cutoff')??-1)||['unperceived','unread','superseded'].includes(event.status))return false;
  if(event.kind==='user_message'){
    if(!messageIsRead(store,eventId,now))return false;
    const message=store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(eventId) as {id:number}|undefined;
    if(!message||message.id<=(store.get<number>('context_cutoff')??0))return false;
    if(currentUserEventId){const current=store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(currentUserEventId) as {id:number}|undefined;if(!current||message.id>current.id)return false;}
    if(event.status!=='done'&&eventId!==currentUserEventId){
      const batch=messageAwareness(store,eventId)?.readBatchId,current=currentUserEventId?messageAwareness(store,currentUserEventId)?.readBatchId:undefined;
      if(!batch||batch.startsWith('direct:')||batch!==current)return false;
    }
    return true;
  }
  if(event.status!=='done')return false;
  const body=parsed(event.body);if(!body)return false;
  if(event.kind==='tool_result'){
    const action=typeof body.actionId==='string'?store.db.prepare('SELECT source_event_id FROM actions WHERE id=?').get(body.actionId) as {source_event_id:string}|undefined:undefined;
    return !!action&&store.get(`action_context_retired:${body.actionId}`)!==true&&eventKnown(store,action.source_event_id,now,currentUserEventId,seen);
  }
  if(event.kind==='conversation'){
    const episode=typeof body.episodeId==='string'?store.db.prepare('SELECT root_event_id FROM conversation_episodes WHERE id=?').get(body.episodeId) as {root_event_id:string}|undefined:undefined;
    return !!episode&&eventKnown(store,episode.root_event_id,now,currentUserEventId,seen);
  }
  if(event.kind==='observation'&&Array.isArray(body.observations)){
    for(const item of body.observations){const row=record(item);if(row&&[row.id,...(Array.isArray(row.sourceIds)?row.sourceIds:[])].some(id=>typeof id==='string'&&!isTemporallyTrusted(store,id)))return false;}
  }
  return true;
}

function fragmentCurrent(store:Store,value:unknown,now:number,currentUserEventId?:string):boolean{
  const fragment=record(value);if(!fragment||typeof fragment.id!=='string'||typeof fragment.text!=='string')return false;
  const source=resolveFullMemoryEvidence(store,fragment.id,now,currentUserEventId);
  if(!source||source.kind!==fragment.kind||source.at!==fragment.at||source.sourceEventId!==fragment.sourceEventId||source.acquiredAt!==fragment.acquiredAt)return false;
  if(fragment.offset!==undefined)return Number.isSafeInteger(fragment.offset)&&fragment.offset>=0
    &&source.text.slice(fragment.offset,fragment.offset+fragment.text.length)===fragment.text
    &&(fragment.originalChars===undefined||fragment.originalChars===source.text.length);
  return fragment.text===source.text;
}
function sourcesCurrent(store:Store,body:Record<string,any>,now:number,options:Options):boolean{
  if(!recallReceiptIsCurrent(store,body,now,options.currentUserEventId))return false;
  const output=record(body.output);if(!output)return false;
  if(COGNITION.has(body.tool)){
    if(!options.cognitionRevision||output.revision!==options.cognitionRevision)return false;
    const entries=[...(Array.isArray(output.parents)?output.parents:[]),...(Array.isArray(output.entries)?output.entries:[]),...(output.entry?[output.entry]:[])];
    return entries.every(value=>{const entry=record(value);return entry&&(!Array.isArray(entry.sourceIds)||entry.sourceIds.every(id=>typeof id==='string'&&!!resolveFullMemoryEvidence(store,id,now,options.currentUserEventId)));});
  }
  if(['search_experiences','read_experience'].includes(body.tool))return Array.isArray(output.entries)&&output.entries.every(entry=>fragmentCurrent(store,entry,now,options.currentUserEventId));
  return output.sourceEvidence===undefined||Array.isArray(output.sourceEvidence)&&output.sourceEvidence.every(entry=>fragmentCurrent(store,entry,now,options.currentUserEventId));
}

/** Temporary attention is neither a new lived event nor a persistent memory.
 * Read from actual receipts because ordinary history deliberately excludes them.
 * This function only SELECTs: caller supplies its already validated cognition revision. */
export function readWorkingRecalls(store:Store,now:number,options:Options={}):NovelEntry[]{
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  const rows=store.db.prepare("SELECT seq,body FROM narrative_entries WHERE kind='tool_result' AND occurred_at>? AND occurred_at<=? AND seq>? ORDER BY occurred_at DESC,seq DESC LIMIT 100").all(now-TTL,now,cutoff) as {seq:number;body:string}[];
  const result:NovelEntry[]=[],seen=new Set<string>();
  for(const row of rows){
    const original=parsed(row.body);if(!original)continue;
    const entry={...original,seq:row.seq} as unknown as NovelEntry;
    if(!entry.knownBy?.includes('character')||entry.at<=now-TTL||entry.at>now||blocked(store,entry.id)||!isTemporallyTrusted(store,entry.id))continue;
    const event=store.db.prepare("SELECT status,body FROM events WHERE id=? AND kind='tool_result'").get(entry.sourceEventId) as {status:string;body:string}|undefined;
    const body=parsed(event?.body);
    if(event?.status!=='done'||!body||body.status!=='succeeded'||!TOOLS.has(body.tool)||typeof body.actionId!=='string'||seen.has(body.actionId))continue;
    const action=store.db.prepare('SELECT tool,status,result,finished_at FROM actions WHERE id=?').get(body.actionId) as {tool:string;status:string;result:string;finished_at:number|null}|undefined;
    if(!action||action.tool!==body.tool||action.status!=='succeeded'||action.finished_at===null||action.finished_at>entry.at||JSON.stringify(parsed(action.result))!==JSON.stringify(record(body.output)))continue;
    if(!eventKnown(store,entry.sourceEventId,now,options.currentUserEventId)||!sourcesCurrent(store,body,now,options))continue;
    // Restore the actual bounded page from the immutable event, not a display-only
    // generic ledger preview. The same limit is applied on its original tool turn.
    result.push({...entry,details:{...body,output:boundCharacterFields(body.output,32_000),fullRecord:{actionId:body.actionId,eventId:entry.sourceEventId}}});
    seen.add(body.actionId);if(result.length===3)break;
  }
  return result.reverse();
}
