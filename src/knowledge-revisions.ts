/** Host-only interpretation lifecycle. A correction changes what an old summary
 * may assert; it does not erase the conversation or experience it came from. */
import type { Store } from './store.ts';
import { createHash } from 'node:crypto';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import type { MemoryEvidence } from './memory-types.ts';
import { isUnderstandingRetired } from './understanding-curation.ts';

export interface InterpretationRevision {
  id:string; at:number; kind:'understanding'|'relationship'|'memory';
  subject:string; aspect:string; previousSources:string[]; replacementSources:string[];
  previousText:string;replacementText:string;
  replaces?:string;
  /** Exact accepted judgment, not an additional observation of the outside world. */
  judgmentSource?:string;
}
const ids=(value:string):string[]=>{const parsed:unknown=JSON.parse(value);return Array.isArray(parsed)?parsed.filter((id):id is string=>typeof id==='string'):[];};
const hasTable=(store:Store,name:string)=>Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
function canonical(store:Store,id:string,now:number):string{return resolveFullMemoryEvidence(store,id,now)?.aliasOf??id;}
function thoughtSources(store:Store,eventId:string,now:number):string[]{
  return (store.db.prepare("SELECT id FROM narrative_entries WHERE source_event_id=? AND kind='psychology' AND occurred_at<=?").all(eventId,now) as {id:string}[]).map(row=>row.id);
}
/** Exact accepted replacement edges only. A shared topic, a semantic score or a
 * later mention is never enough to invalidate another interpretation. */
export function interpretationRevisions(store:Store,now:number):InterpretationRevision[]{
  const result:InterpretationRevision[]=[];
  const push=(row:{id:string;at:number;kind:InterpretationRevision['kind'];subject:string;aspect:string;old_sources:string;new_sources:string;old_event?:string;new_event?:string;old_text:string;new_text:string;replaces?:string})=>{
    const previousSources=[...new Set([...ids(row.old_sources),...(row.old_event?thoughtSources(store,row.old_event,now):[]),...(row.replaces?[`interpretation:${row.replaces}`]:[])].map(id=>canonical(store,id,now)))];
    const replacementSources=[...new Set([...ids(row.new_sources),...(row.new_event?thoughtSources(store,row.new_event,now):[])].map(id=>canonical(store,id,now)))].filter(id=>!previousSources.includes(id));
    const judgmentSource=!replacementSources.length&&row.kind!=='memory'?`interpretation:${row.id}`:undefined;
    if(judgmentSource)replacementSources.push(judgmentSource);
    if(previousSources.length)result.push({id:row.id,at:row.at,kind:row.kind,subject:row.subject,aspect:row.aspect,previousSources,replacementSources,previousText:row.old_text,replacementText:row.new_text,...(judgmentSource?{judgmentSource}:{}),...(row.replaces?{replaces:row.replaces}:{})});
  };
  if(hasTable(store,'understanding_journal'))for(const row of store.db.prepare(`SELECT newer.seq,older.seq AS old_seq,newer.occurred_at AS at,newer.subject,newer.aspect,
      older.source_ids AS old_sources,newer.source_ids AS new_sources,older.event_id AS old_event,newer.event_id AS new_event,older.text AS old_text,newer.text AS new_text
      FROM understanding_journal newer JOIN understanding_journal older ON older.seq=newer.corrects_seq JOIN runs r ON r.id=newer.run_id
      WHERE newer.occurred_at<=? AND r.status='completed' AND r.finished_at<=?
        AND newer.subject_key=older.subject_key AND newer.aspect=older.aspect
        AND newer.narrative_cutoff=? AND newer.message_cutoff=? AND newer.life_cutoff=?`).all(now,now,store.get('narrative_context_cutoff')??0,store.get('context_cutoff')??0,store.get('life_context_cutoff')??-1) as any[])
    push({...row,id:`understanding:${row.seq}`,kind:'understanding',replaces:`understanding:${row.old_seq}`});
  if(hasTable(store,'relationship_journal'))for(const row of store.db.prepare(`SELECT newer.seq,older.seq AS old_seq,newer.occurred_at AS at,newer.subject,newer.aspect,
      older.source_ids AS old_sources,newer.source_ids AS new_sources,older.event_id AS old_event,newer.event_id AS new_event,older.view AS old_text,newer.view AS new_text
      FROM relationship_journal newer JOIN relationship_journal older ON older.seq=newer.replaces_seq JOIN runs r ON r.id=newer.run_id
      WHERE newer.basis IN ('correction','reflection') AND newer.occurred_at<=? AND r.status='completed' AND r.finished_at<=?
        AND newer.subject_id=older.subject_id AND newer.aspect=older.aspect AND newer.domain=older.domain`).all(now,now) as any[])
    push({...row,id:`relationship:${row.seq}`,kind:'relationship',replaces:`relationship:${row.old_seq}`});
  if(hasTable(store,'memory_revisions'))for(const row of store.db.prepare("SELECT id,key,before_body,after_body,created_at FROM memory_revisions WHERE operation='supersede' AND before_body IS NOT NULL AND created_at<=?").all(now) as any[]){
    const before=JSON.parse(row.before_body),after=JSON.parse(row.after_body);
    push({id:`memory:${row.id}`,at:row.created_at,kind:'memory',subject:row.key,aspect:before.topic??'',old_sources:JSON.stringify(before.sourceIds??[]),new_sources:JSON.stringify(after.sourceIds??[]),old_text:before.content,new_text:after.content});
  }
  return result;
}

/** Materialize only an already accepted character judgment. This is a recall
 * projection, never a generated event, emotion stimulus or independent fact. */
export function resolveInterpretationEvidence(store:Store,id:string,now:number,read:(id:string)=>MemoryEvidence|undefined):MemoryEvidence|undefined{
  const match=/^interpretation:(understanding|relationship):(\d+)$/.exec(id);if(!match)return;
  const kind=match[1]!,seq=Number(match[2]);
  const table=kind==='understanding'?'understanding_journal':'relationship_journal';
  if(!hasTable(store,table))return;
  const row=store.db.prepare(`SELECT j.*,r.status AS run_status,r.finished_at FROM ${table} j JOIN runs r ON r.id=j.run_id WHERE j.seq=?`).get(seq) as any;
  if(!row||row.run_status!=='completed'||row.finished_at===null||row.finished_at>now||row.occurred_at>now)return;
  if(kind==='understanding'){
    if(!row.corrects_seq||isUnderstandingRetired(store,seq)||row.narrative_cutoff!==(store.get('narrative_context_cutoff')??0)||row.message_cutoff!==(store.get('context_cutoff')??0)||row.life_cutoff!==(store.get('life_context_cutoff')??-1))return;
  }else if(!row.replaces_seq||!['correction','reflection'].includes(row.basis))return;
  const sourceIds=ids(row.source_ids);if(!sourceIds.length||sourceIds.some(source=>!read(source)))return;
  const text=kind==='understanding'?row.text+(row.conclusion?'\n当时重新理解为：'+row.conclusion:''):row.view+'\n当时这样想，是因为：'+row.reason;
  const indexed=store.db.prepare('SELECT seq FROM memory_evidence_index WHERE id=?').get(id) as {seq:number}|undefined;
  return{id,seq:indexed?.seq??0,at:row.occurred_at,kind:'interpretation_revision',text,sourceEventId:row.event_id,sourceIds};
}

/** Immutable host receipt for a running character call. The caller checks it
 * once immediately before committing, not after recording its own judgments. */
export interface KnowledgeRevisionSignature {instanceId:string;capturedAt:number;cutoffs:{narrative:number;message:number;life:number};digest:string}
export function captureKnowledgeRevisionSignature(store:Store,now:number):KnowledgeRevisionSignature{
  const cutoffs={narrative:store.get<number>('narrative_context_cutoff')??0,message:store.get<number>('context_cutoff')??0,life:store.get<number>('life_context_cutoff')??-1};
  const revisions=interpretationRevisions(store,now).map(revision=>[revision,...revision.replacementSources.map(id=>{
    const source=resolveFullMemoryEvidence(store,id,now);return source?[id,source.text,source.at,source.sourceIds]:[id,null];
  })]);
  const suppressed=store.db.prepare('SELECT source_id FROM memory_suppressed_sources ORDER BY source_id').all();
  const digest=createHash('sha256').update(JSON.stringify([cutoffs,revisions,suppressed])).digest('hex');
  return{instanceId:store.config.id,capturedAt:now,cutoffs,digest};
}
export function assertKnowledgeRevisionSignatureCurrent(store:Store,captured:KnowledgeRevisionSignature,now:number):void{
  if(!captured||captured.instanceId!==store.config.id||captured.capturedAt>now||captured.digest!==captureKnowledgeRevisionSignature(store,now).digest)throw new Error('Knowledge was explicitly revised while the character was thinking; rebuild its context');
}

/** Mixed summaries are withheld as a whole until they were rebuilt with the
 * actual correction evidence. Original raw entries remain historical evidence.
 * Losing replacement evidence never makes an obsolete summary current again. */
export function unresolvedInterpretationRevisions(store:Store,sourceIds:readonly string[],formedAt:number,now:number,revisions=interpretationRevisions(store,now)):InterpretationRevision[]{
  const supplied=new Set(sourceIds.map(id=>canonical(store,id,now)));
  const byId=new Map(revisions.map(revision=>[revision.id,revision])),reconsidered=new Set<string>();
  for(const id of supplied)if(id.startsWith('interpretation:')&&resolveFullMemoryEvidence(store,id,now)){
    let target:string|undefined=id.slice('interpretation:'.length);const visited=new Set<string>();
    while(target&&!visited.has(target)){visited.add(target);reconsidered.add(target);target=byId.get(target)?.replaces;}
  }
  return revisions.filter(revision=>revision.previousSources.some(id=>supplied.has(id))
    &&(formedAt<revision.at||!reconsidered.has(revision.id)&&(!revision.replacementSources.length||revision.replacementSources.some(id=>!supplied.has(id)||!resolveFullMemoryEvidence(store,id,now)))));
}

/** Rephrasing the same observations is not independent corroboration. Own
 * speech/thought and dreams can preserve meaning but do not multiply evidence. */
export function hasNewIndependentEvidence(store:Store,previous:readonly string[],next:readonly string[],now:number):boolean{
  const external=new Set(['user_message','perception','tool_result','life','world','observation']);
  const keys=(values:readonly string[]):Set<string>|null=>{
    const pending=[...values],visited=new Set<string>(),found=new Set<string>();
    while(pending.length){
      const id=pending.pop()!;if(visited.has(id))continue;if(visited.size>=4096)return null;visited.add(id);
      const source=resolveFullMemoryEvidence(store,id,now);if(!source)continue;
      if(external.has(source.kind)){found.add(source.aliasOf??source.id);continue;}
      if(source.kind==='interpretation_revision'){pending.push(...source.sourceIds);continue;}
      const row=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(id) as {body:string}|undefined;
      const origins:unknown=row?JSON.parse(row.body).sourceIds:undefined;
      if(Array.isArray(origins))pending.push(...origins.filter((origin):origin is string=>typeof origin==='string'));
    }
    return found;
  };
  const old=keys(previous),fresh=keys(next);return !!old&&!!fresh&&[...fresh].some(id=>!old.has(id));
}
