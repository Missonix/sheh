import { resolveBehaviorSources, type BehaviorReference } from './behavior-continuity.ts';
import { samePersonReference } from './conversation-person.ts';
import { resolveExperienceThreadSources, type ThreadView } from './experience-threads.ts';
import { resolveCommonGroundSources, type CommonGroundView } from './common-ground.ts';
import type { NaturalEvidenceReference } from './subjective-evidence.ts';
import { projectCharacterProse, type CharacterSurfaceReferences } from './character-surface.ts';
import { narrativeClock } from './narrative-time.ts';
import { resolveFullMemoryEvidence, RECALL_TOOLS } from './memory-evidence.ts';
import { resolveUnderstandingSources, type UnderstandingReference } from './understanding.ts';
import { resolveRelationshipSources, type RelationshipAspect } from './relationship.ts';
import type { Store } from './store.ts';
import type { CharacterTurn } from './narrative-types.ts';

type Obj=Record<string,any>;
export interface SubjectiveEvidenceItem {
  text:string; at?:string; occurredAt?:number;
  /** Other actually displayed times for this SAME receipt, never publication
   * dates or a way to change the canonical acquisition time. Host-only. */
  displayedTimes?:string[];
  source:NonNullable<NaturalEvidenceReference['source']>;
  sourceIds:string[]; current?:boolean; derived?:boolean;
  understanding?:UnderstandingReference;
  thread?:ThreadView;
  behavior?:BehaviorReference;
  completeCandidate?:boolean;
  commonGround?:CommonGroundView;
  relationship?:{subject:string;aspect:RelationshipAspect;domain?:string;view:string;at:number};
}
export interface SubjectiveEvidenceCatalog { items:SubjectiveEvidenceItem[] }
export interface BoundSubjectiveEvidence { sourceIds:string[]; occurredAt?:number }
const arr=(v:unknown):any[]=>Array.isArray(v)?v:[];
const strings=(value:unknown):string[]=>typeof value==='string'?[value]:Array.isArray(value)?value.flatMap(strings):value&&typeof value==='object'?Object.values(value).flatMap(strings):[];
const naturalTime=(at:unknown,timezone:string)=>typeof at==='number'&&Number.isFinite(at)?narrativeClock(timezone,at).localDateTime:undefined;
const kind=(value:string):SubjectiveEvidenceItem['source']=>value==='user_message'?'user':value==='psychology'||value==='dream'?'reflection':value==='perception'?'perception':'action';

/** Knowing a string happens to exist in storage is not permission to revise it.
 * The previous view must really be in the current attention or a read result. */
export function validateSubjectiveRevisions(turn:CharacterTurn,prepared:{input:Obj;references:CharacterSurfaceReferences;evidence:SubjectiveEvidenceCatalog}):void {
  for(const update of turn.psychology.understandings??[]){
    if(!update.corrects)continue;
    const quote=update.corrects;
    const shown=prepared.references.understandings.some(item=>samePersonReference(item.shownSubject,update.subject)&&item.kind===update.kind&&(item.aspect??'')===(update.aspect??'')&&item.shownPassage.includes(quote))
      ||arr(prepared.input.understandings?.subjects).some(item=>samePersonReference(item.subject,update.subject)&&item.kind===update.kind&&(item.aspect??'')===(update.aspect??'')&&item.latestContent!=='not_loaded'&&typeof item.latest==='string'&&item.latest.includes(quote));
    if(!shown)throw new Error('要修订的原有理解尚未在本轮展开，请先回想该对象的对应原文。');
  }
  for(const update of turn.psychology.relationships??[]){
    if(!update.revises)continue;
    const shown=prepared.evidence.items.some(item=>item.relationship&&samePersonReference(item.relationship.subject,update.subject)&&item.relationship.aspect===update.aspect&&(item.relationship.domain??'')===(update.domain??'')&&item.relationship.view.includes(update.revises!));
    if(!shown)throw new Error('要修订的关系看法尚未在本轮展开，请先查看这个对象相应方面的看法。');
  }
}

/** Called only AFTER fitting and projection. The catalog never enters the prompt.
 * A quote must survive in the actual prose, not merely an earlier input object. */
export function collectSubjectiveEvidence(data:Obj,input:Obj,refs:CharacterSurfaceReferences,shown:string):SubjectiveEvidenceCatalog {
  const items:SubjectiveEvidenceItem[]=[],zone=refs.timezone;
  const readingTimes=(raw:Obj|undefined,visible:Obj|undefined):Partial<SubjectiveEvidenceItem>=>{
    if(!['browse_topics','read_bilibili','search_bilibili','fetch_page'].includes(raw?.tool)||raw?.status!=='succeeded')return {};
    const fetched=raw?.output?.fetchedAt,displayed=visible?.output?.fetchedAt;
    if(typeof fetched!=='number'||!Number.isFinite(fetched)||fetched>data.now||typeof displayed!=='string'||displayed!==naturalTime(fetched,zone)||!shown.includes(displayed))return {};
    return {displayedTimes:[displayed]};
  };
  const add=(text:unknown,sourceIds:string[],source:SubjectiveEvidenceItem['source'],at?:number,current=false,extra:Partial<SubjectiveEvidenceItem>={})=>{
    if(typeof text!=='string'||!text.trim()||!shown.includes(text)||(!sourceIds.length&&!extra.understanding&&!extra.relationship&&!extra.thread&&!extra.commonGround&&!extra.behavior))return;
    const item={text,sourceIds:[...new Set(sourceIds)].sort(),source,at:naturalTime(at,zone),occurredAt:at,...(current?{current:true}:{}),...extra};
    if(!items.some(existing=>JSON.stringify(existing)===JSON.stringify(item)))items.push(item);
  };
  // The portrait is a natural projection of source-checked memory, never new evidence.
  for(const item of arr(data.counterpartEvidence?.facts))add(projectCharacterProse(item.content),arr(item.sourceIds),'memory',item.at,false,{derived:true});
  const raw=arr(data.recentExperience),projected=arr(input.recentExperience);
  arr(input.pendingActions).forEach((entry,index)=>{
    const host=data.pendingActions?.[index];
    if(host)add(entry.text,arr(host.sourceIds),'action',host.startedAt);
    arr(entry.feedback).forEach((feedback,feedbackIndex)=>{
      const source=host?.feedback?.[feedbackIndex];
      // Already perceived follow-up remains available as exact evidence without
      // becoming another fresh stimulus every time the action is remembered.
      if(source)add(feedback.text,arr(source.sourceIds),'perception',source.at);
    });
  });
  arr(input.understandingReview?.experiences).forEach((entry,index)=>{
    const host=data.understandingReviewSources?.[index];
    if(!host)return;
    // A remembered perception keeps its actual provenance, but reviewing it is
    // not a fresh external stimulus and cannot qualify as a new event by itself.
    add(entry.text,arr(host.sources).map(source=>source.id),'memory',undefined,false,{at:entry.at,derived:true});
  });
  raw.forEach((entry,index)=>{
    const visible=projected[index],at=entry.details?.receivedAt??entry.details?.originalAt??entry.at;
    if(!visible)return;
    if(!['tool_request','tool_result'].includes(entry.kind))add(visible.text,[entry.id],kind(entry.details?.messageAcquisition?'user_message':entry.kind),at);
    else if(entry.kind==='tool_result'&&!RECALL_TOOLS.has(String(entry.details?.tool??'')))
      for(const text of strings(visible.details?.output))add(text,[entry.id],'action',at,false,readingTimes(entry.details,visible.details));
  });
  const trigger=data.trigger??{},body=trigger.body??{},visible=input.trigger??{};
  if(trigger.kind==='user_message'){
    if(arr(body.receivedMessages).length)arr(body.receivedMessages).forEach((message,index)=>add(visible.body?.receivedMessages?.[index]?.text,[`event:${message.eventId}`],'user',message.receivedAt??trigger.createdAt,true));
    else add(visible.body?.text,[`event:${trigger.id}`],'user',trigger.createdAt,true);
  }
  if(trigger.kind==='observation')arr(body.observations).forEach((observation,index)=>{
    const id=observation?.id;
    if(typeof id==='string')add(visible.body?.observations?.[index]?.text,[id],'perception',observation.originalAt??observation.at??trigger.createdAt,true);
  });
  if(trigger.kind==='tool_result'&&!RECALL_TOOLS.has(String(body.tool))){
    const aliases=arr(data.currentSourceAliases).filter(entry=>entry.kind==='tool_result');
    const ids=aliases.length?aliases.map(entry=>entry.id):[`event:${trigger.id}`];
    for(const text of strings(visible.body?.output))add(text,ids,'action',trigger.createdAt,true,readingTimes(body,visible.body));
  }
  // Canonical aliases from the deduplicated current input carry the real scene
  // time; do not treat a retrieved or buffered old perception as happening anew.
  for(const entry of arr(data.currentSourceAliases)){
    if(entry.kind==='tool_result')continue;
    const ref=refs.sources.find(row=>row.id===entry.id);
    if(ref)add(ref.text,[entry.id],kind(entry.details?.messageAcquisition?'user_message':entry.kind),entry.details?.receivedAt??entry.details?.originalAt??entry.at,true);
  }
  for(const ref of refs.experiences)add(ref.passage,[ref.id],'memory',undefined,false,{at:ref.at});
  for(const receipt of refs.episodes??[])for(const binding of receipt.partBindings){
    const part=receipt.entry.parts[binding.partIndex];if(!part)continue;
    // Recollection retains original provenance and time. An accepted meaning is
    // still subjective; it cannot become a newly observed external stimulus.
    add(part.text,binding.sourceIds,part.nature==='subjective'?'reflection':'memory',part.at,false,{derived:part.nature==='subjective'});
  }
  for(const ref of refs.understandings)add(ref.shownPassage,[],'memory',ref.at,false,{derived:true,understanding:{subject:ref.subject,kind:ref.kind as UnderstandingReference['kind'],aspect:ref.aspect,at:ref.at,passage:ref.passage}});
  for(const ref of refs.relationships??[]){
    const relationship={subject:ref.subject,aspect:ref.aspect,domain:ref.domain,view:ref.view,at:ref.at};
    for(const text of [ref.shownView,ref.shownReason])add(text,ref.sourceIds,'reflection',ref.at,false,{derived:true,...(ref.current?{relationship}:{})});
  }
  for(const reference of arr(data.behaviorReferences) as BehaviorReference[]){
    if(reference.kind!=='choice')continue;
    const entry=reference.entry as Obj;
    const visible=input.behaviorContinuity?.choice;
    if(visible)for(const key of ['chooses','candidate','practice','reason'])add(visible[key],[],'reflection',entry.at,false,{derived:true,behavior:reference});
  }
  for(const item of refs.behaviors??[])for(const key of ['candidate','practice','reason'])add(item.shown[key],[],'reflection',item.reference.entry.at,false,{derived:true,behavior:item.reference,...(key==='candidate'&&item.reference.kind==='candidate'?{completeCandidate:true}:{})});
  for(const ref of refs.continuity??[]){
    for(const key of (ref.group==='threads'?['why','currentChoice','lastOutcome']:['fact','reason']))add(ref.shown[key],[],'reflection',ref.entry.at,false,{derived:true,...(ref.group==='threads'?{thread:ref.entry as ThreadView}:{commonGround:ref.entry as CommonGroundView})});
  }
  arr(data.understandings?.subjects).forEach((item,index)=>{
    if(item.latestContent==='conclusion')add(input.understandings?.subjects?.[index]?.latest,[],'memory',item.latestAt,false,{derived:true,understanding:{subject:item.subject,kind:item.kind,aspect:item.aspect,at:item.latestAt}});
  });
  arr(data.relationships?.entries).forEach((item,index)=>{
    const reference={subject:item.subject,aspect:item.aspect,domain:item.domain,view:item.view,at:item.at};
    for(const key of ['view','reason'])add(input.relationships?.entries?.[index]?.[key],[],'reflection',item.at,false,{derived:true,relationship:reference});
  });
  arr(data.experienceThreads?.entries).forEach((item,index)=>{
    for(const key of ['why','currentChoice','lastOutcome'])add(input.experienceThreads?.entries?.[index]?.[key],[],'reflection',item.at,false,{derived:true,thread:item});
  });
  arr(data.commonGround?.entries).forEach((item,index)=>{
    for(const key of ['fact','reason'])add(input.commonGround?.entries?.[index]?.[key],[],'reflection',item.at,false,{derived:true,commonGround:item});
  });
  for(const group of ['core','recent','long'])arr(data.memoryContext?.[group]).forEach((item,index)=>add(input.memoryContext?.[group]?.[index]?.content,arr(item.sourceIds),'memory',item.occurredAt,false,{derived:true}));
  arr(data.workspaceBriefs).forEach((item,index)=>add(input.workspaceBriefs?.[index]?.text,arr(item.sourceIds),'memory',item.throughAt,false,{derived:true}));
  arr(data.state?.affect?.episodes).forEach((item,index)=>{
    const visible=input.state?.affect?.episodes?.[index];
    for(const key of ['cause','feeling','reason'])add(visible?.[key],arr(item.sourceIds),'reflection',item.occurredAt??item.updatedAt,false,{derived:true});
  });
  return {items};
}

/** Quotes are matched literally (a distinct sentence may be quoted from a longer
 * passage). Identical texts from different occurrences require the shown time. */
function matchesDisplayedTime(shown:string|undefined,quoted:string):boolean {
  if(!shown)return false;
  if(shown===quoted)return true;
  // Match only the final catalog's actual date/time. Never invent a date from
  // today's clock, or round an occurrence to a guessed nearest minute.
  if(!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(shown))return false;
  if(/^\d\d:\d\d$/.test(quoted))return shown.slice(11,16)===quoted;
  if(/^\d\d:\d\d:\d\d$/.test(quoted))return shown.slice(11)===quoted;
  if(/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(quoted))return shown.slice(0,16)===quoted;
  return false;
}
export function selectSubjectiveEvidence(catalog:SubjectiveEvidenceCatalog,refs:NaturalEvidenceReference[]|undefined):SubjectiveEvidenceItem[] {
  if(!refs?.length)return [];
  return refs.flatMap(ref=>{
    const matches=catalog.items.filter(item=>(item.text===ref.text||item.text.includes(ref.text))&&(!ref.at||[item.at,...(item.displayedTimes??[])].some(at=>matchesDisplayedTime(at,ref.at!)))&&(!ref.source||item.source===ref.source));
    if(!matches.length)throw new Error('变化依据不在这次实际看到的原文中；请引用已知的原句，必要时先回想。');
    if(ref.at&&!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(ref.at)&&new Set(matches.map(item=>item.at)).size!==1)
      throw new Error('这个简写时间对应多次经历，请补充原文旁显示的完整日期和时间，不能猜测是哪一次。');
    // Overlapping quotations of the SAME source are equivalent, but repeated
    // copies in a derived summary are not automatically a fresh event.
    return matches;
  });
}

export function bindSubjectiveEvidence(store:Store,catalog:SubjectiveEvidenceCatalog,refs:NaturalEvidenceReference[]|undefined,now:number,options:{currentUserEventId?:string;fallback?:string[];allowSingleCurrent?:boolean;requireDirect?:boolean}={}):BoundSubjectiveEvidence {
  const selected=selectSubjectiveEvidence(catalog,refs);
  if(!selected.length){
    if(options.fallback?.length)return canonical(store,options.fallback,now,options.currentUserEventId);
    if(options.allowSingleCurrent){
      const current=catalog.items.filter(item=>item.current),groups=new Map<string,BoundSubjectiveEvidence>();
      for(const item of current){const value=canonical(store,item.sourceIds,now,options.currentUserEventId);groups.set(value.sourceIds.join('\n'),value);}
      if(groups.size===1)return [...groups.values()][0]!;
    }
    return {sourceIds:[]};
  }
  const all:BoundSubjectiveEvidence[]=[];
  for(const ref of refs!){
    let matches=selectSubjectiveEvidence(catalog,[ref]);
    const direct=matches.filter(item=>!item.derived&&(!options.requireDirect||item.source!=='reflection'));
    if(direct.length)matches=direct;
    if(options.requireDirect&&!direct.length)throw new Error('整理过的看法不能作为新发生事情的依据；请引用实际经历原文，或把变化表述为重新理解。');
    const groups=new Map<string,BoundSubjectiveEvidence>();
    for(const item of matches){
      const sources=item.behavior?resolveBehaviorSources(store,item.behavior,now,{currentUserEventId:options.currentUserEventId}):item.thread?resolveExperienceThreadSources(store,item.thread,now,{currentUserEventId:options.currentUserEventId}):item.commonGround?resolveCommonGroundSources(store,item.commonGround,now,{currentUserEventId:options.currentUserEventId}):item.understanding?resolveUnderstandingSources(store,item.understanding,now,{currentUserEventId:options.currentUserEventId}):item.relationship?resolveRelationshipSources(store,item.relationship,now,{currentUserEventId:options.currentUserEventId}):item.sourceIds;
      if(options.requireDirect&&sources.some(id=>['psychology','dream','speech'].includes(resolveFullMemoryEvidence(store,id,now,options.currentUserEventId)?.kind??'')))throw new Error('自己的旧想法、梦或已说的话不是新外部刺激；可以重新理解或继续思虑，但不能当成对方又说了一次。');
      const value=canonical(store,sources,now,options.currentUserEventId);groups.set(value.sourceIds.join('\n'),value);
    }
    // When both a direct quote and a summary repeat that same quote, prefer the
    // literal single source only if every candidate depends on that very source.
    const values=[...groups.values()];
    const narrow=values.filter(value=>values.every(other=>value.sourceIds.every(id=>other.sourceIds.includes(id))));
    if(values.length>1&&narrow.length!==1)throw new Error('这段依据在多次经历里出现过，请补充原文旁显示的时间，不能猜测是哪一次。');
    all.push(narrow[0]??values[0]!);
  }
  const sourceIds=[...new Set(all.flatMap(item=>item.sourceIds))].sort(),times=all.map(item=>item.occurredAt).filter((at):at is number=>at!==undefined);
  return {sourceIds,...(times.length?{occurredAt:Math.max(...times)}:{})};
}

function canonical(store:Store,sources:string[],now:number,currentUserEventId?:string):BoundSubjectiveEvidence {
  const toolReceipt=(eventId:string)=>{
    const event=store.db.prepare('SELECT kind FROM events WHERE id=?').get(eventId) as {kind:string}|undefined;
    if(event?.kind!=='tool_result')return;
    const rows=store.db.prepare("SELECT id FROM narrative_entries WHERE source_event_id=? AND kind='tool_result' ORDER BY occurred_at,seq").all(eventId) as {id:string}[];
    return rows.map(row=>resolveFullMemoryEvidence(store,row.id,now,currentUserEventId)).find(Boolean);
  };
  const values=sources.map(id=>resolveFullMemoryEvidence(store,id,now,currentUserEventId)??(id.startsWith('event:')?toolReceipt(id.slice(6)):undefined));
  if(!values.length||values.some(value=>!value))throw new Error('变化所依据的经历已不可见，请重新查看仍然知道的材料。');
  const canonicalIds=values.map(value=>{
    if(value!.kind==='user_message'){
      const message=resolveFullMemoryEvidence(store,`event:${value!.sourceEventId}`,now,currentUserEventId);
      if(message)return message.aliasOf??message.id;
    }
    if(value!.kind==='tool_result')return toolReceipt(value!.sourceEventId)?.id??value!.id;
    return value!.aliasOf??value!.id;
  });
  return {sourceIds:[...new Set(canonicalIds)].sort(),occurredAt:Math.max(...values.map(value=>value!.at))};
}
