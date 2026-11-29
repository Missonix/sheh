import { continuityReceiptIsCurrent } from './continuity-tools.ts';
import type { Store } from './store.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { readUnderstanding, resolveUnderstandingSources, type UnderstandingReference } from './understanding.ts';
import { queryRelationships, RELATIONSHIP_ASPECTS, type RelationshipAspect, type RelationshipRecallEntry } from './relationship.ts';

const EXPERIENCE_TOOLS=new Set(['search_experiences','read_experience']);
const UNDERSTANDING_TOOLS=new Set(['search_understandings','read_understanding']);
const RELATIONSHIP_TOOLS=new Set(['recall_relationships']);
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

/** Check the exact judgment that was retrieved, including its historical/current
 * qualification. Deliberate recall remains available for recall_only sources. */
function relationshipReceiptIsCurrent(store:Store,output:Record<string,unknown>,now:number,currentUserEventId?:string):boolean {
  if(!Array.isArray(output.entries)||output.entries.length>20)return false;
  const cached=new Map<string,RelationshipRecallEntry[]>();
  for(const value of output.entries){
    if(!record(value)||typeof value.subject!=='string'||!RELATIONSHIP_ASPECTS.includes(value.aspect as RelationshipAspect)
      ||!Number.isSafeInteger(value.at)||typeof value.view!=='string'||typeof value.current!=='boolean'
      ||!Array.isArray(value.sourceIds)||!value.sourceIds.length||value.sourceIds.some(id=>typeof id!=='string'))return false;
    try{
      const key=JSON.stringify([value.subject,value.aspect]);
      let entries=cached.get(key);
      if(!entries){
        entries=[];let offset=0;
        const oldest=Math.min(...output.entries.filter(row=>record(row)&&row.subject===value.subject&&row.aspect===value.aspect).map(row=>Number(row.at)));
        // Receipts can refer to arbitrarily old pages. Do not silently restrict
        // validation to the newest page, or a valid history lookup stops working.
        for(;;){
          const page=queryRelationships(store,{subject:value.subject,aspect:value.aspect as RelationshipAspect,mode:'history',offset,limit:20},now,{currentUserEventId});
          entries.push(...page.entries);
          if(!page.hasMore||page.entries.at(-1)!.at<oldest)break;
          offset=page.nextOffset!;
        }
        cached.set(key,entries);
      }
      const fields=['subject','aspect','domain','view','reason','confidence','basis','expectation','stance','at','current','limits'] as const;
      const matching=entries.find(entry=>fields.every(field=>entry[field]===value[field])
        &&JSON.stringify([...entry.sourceIds].sort())===JSON.stringify([...(value.sourceIds as string[])].sort()));
      if(!matching||JSON.stringify(matching.evidenceOverview)!==JSON.stringify(value.evidenceOverview))return false;
      if(value.sourceEvidence!==undefined&&(!Array.isArray(value.sourceEvidence)||!value.sourceEvidence.every(source=>record(source)
        &&typeof source.id==='string'&&!!resolveFullMemoryEvidence(store,source.id,now,currentUserEventId))))return false;
    }catch{return false;}
  }
  return true;
}

/** A queued retrieval result is only a snapshot. Revalidate its original
 * evidence before exposing it after a correction, restart or delayed wake.
 * Other tools and failed lookups retain their ordinary delivery semantics. */
export function recallReceiptIsCurrent(store:Store,body:unknown,now:number,currentUserEventId?:string):boolean {
  if(!record(body)||body.status!=='succeeded'||typeof body.tool!=='string'
    ||body.tool!=='recall_continuity'&&!EXPERIENCE_TOOLS.has(body.tool)&&!UNDERSTANDING_TOOLS.has(body.tool)&&!RELATIONSHIP_TOOLS.has(body.tool))return true;
  if(!record(body.output))return false;
  const output=body.output;
  if(body.tool==='recall_continuity')return continuityReceiptIsCurrent(store,output,now,currentUserEventId);
  if(RELATIONSHIP_TOOLS.has(body.tool))return relationshipReceiptIsCurrent(store,output,now,currentUserEventId);
  const visibleEvidence=(value:unknown)=>record(value)&&typeof value.id==='string'
    &&!!resolveFullMemoryEvidence(store,value.id,now,currentUserEventId);
  if(EXPERIENCE_TOOLS.has(body.tool))return Array.isArray(output.entries)&&output.entries.every(visibleEvidence);
  if(output.sourceEvidence!==undefined&&(!Array.isArray(output.sourceEvidence)||!output.sourceEvidence.every(visibleEvidence)))return false;
  const entries=body.tool==='search_understandings'?output.entries:[output];
  if(!Array.isArray(entries))return false;
  return entries.every(value=>{
    if(!record(value)||typeof value.subject!=='string'||typeof value.kind!=='string'||!Number.isSafeInteger(value.at)
      ||typeof value.passage!=='string'||!value.passage.trim())return false;
    try{
      const reference={subject:value.subject,kind:value.kind,at:value.at,passage:value.passage} as UnderstandingReference;
      if(!resolveUnderstandingSources(store,reference,now,{currentUserEventId}).length)return false;
      // A clarification does not delete its original evidence. Consequently a
      // queued pre-clarification receipt must also recheck the judgment status,
      // or the old opinion would arrive without its now-required qualification.
      const current=readUnderstanding(store,{...reference,limit:1},now,{currentUserEventId});
      if((value.status??'historical')!==current.status||value.conclusion!==current.conclusion)return false;
      // Legacy untouched passages may lack status metadata; an explicitly
      // reconsidered passage must always carry the current natural-language note.
      return current.status!=='reconsidered'||value.revisionNote===current.revisionNote;
    }catch{return false;}
  });
}
