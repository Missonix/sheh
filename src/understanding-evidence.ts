import type { Store } from './store.ts';
import type { MemoryEvidence } from './memory-types.ts';
import type { NaturalEvidenceReference } from './subjective-evidence.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { narrativeClock } from './narrative-time.ts';
import { projectCharacterProse } from './character-surface.ts';
import { isUnderstandingRetired } from './understanding-curation.ts';

/** Host provenance remains complete. This projection is not a replacement for
 * source_ids and must never be used to discard forgetting dependencies. */
export interface UnderstandingEvidenceRecord {
  sourceIds:string[]; evidence?:NaturalEvidenceReference[]; at:number;
  text?:string; seq?:number;
}
export interface UnderstandingEvidenceCitation {
  text:string; at:number; readableAt:string; kind:string;
  nature:'experience'|'subjective'; binding:'quote'|'single_source'|'prior_understanding';
  /** Host-only addresses. Render text/time, never these addresses. */
  sourceId?:string;
  understanding?:{subject:string; kind:string; aspect?:string; at:number; passage:string};
}
export interface UnderstandingQuotedEvidence extends MemoryEvidence {
  /** A matched natural quotation, not a truncated structured tool receipt. */
  understandingQuote:true;
}
export interface UnderstandingEvidenceProjection {
  sourceEvidence:UnderstandingQuotedEvidence[];
  /** Omitted explicit citations, not a count of unselected provenance rows. */
  sourceEvidenceOmitted:number;
  sourceEvidenceNote:string;
  /** Host description of recall completeness; prose is rebuilt at the role boundary. */
  sourceEvidenceBasis:'quoted'|'single_source'|'unspecified'|'unavailable';
  /** File/admin renderer view; not automatically serialized into a role prompt. */
  citations:UnderstandingEvidenceCitation[];
}
const LIMIT=3,QUOTE_LIMIT=240,TEXT_BUDGET=900;
const external=new Set(['user_message','perception','observation','tool_result','world','life']);
const subjective=new Set(['psychology','dream','speech']);
function canonical(store:Store,id:string,now:number,currentUserEventId?:string):MemoryEvidence|undefined {
  const entry=resolveFullMemoryEvidence(store,id,now,currentUserEventId);
  return entry?.aliasOf?resolveFullMemoryEvidence(store,entry.aliasOf,now,currentUserEventId):entry;
}
function textLeaves(value:unknown):string[] {
  if(typeof value==='string')return [value];
  if(Array.isArray(value))return value.flatMap(textLeaves);
  return value&&typeof value==='object'?Object.values(value).flatMap(textLeaves):[];
}
/** Only known natural fields, never arbitrary metadata/IDs or sibling events. */
function naturalParts(store:Store,entry:MemoryEvidence):string[] {
  const narrative=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(entry.id) as {body:string}|undefined;
  if(narrative){
    const body=JSON.parse(narrative.body);
    return [...new Set([body.text,...(entry.kind==='tool_result'?textLeaves(body.details?.output):[])].filter((text):text is string=>typeof text==='string'&&!!text.trim()))];
  }
  try{
    const body=JSON.parse(entry.text) as Record<string,unknown>;
    const values=['text','title','detail','description','summary','reason'].flatMap(key=>typeof body[key]==='string'?[body[key] as string]:[]);
    if(Array.isArray(body.observations))for(const observation of body.observations)if(typeof observation?.text==='string')values.push(observation.text);
    if(entry.kind==='tool_result')values.push(...textLeaves(body.output),...(typeof body.error==='string'?[body.error]:[]));
    return [...new Set(values)];
  }catch{return entry.text.trim()?[entry.text]:[];}
}
function projectedText(entry:MemoryEvidence,text:string):string{return entry.kind==='user_message'?text:projectCharacterProse(text);}
function sourceMatches(kind:string,source:NaturalEvidenceReference['source']):boolean {
  if(!source||source==='memory')return true;
  if(source==='user')return kind==='user_message';
  if(source==='reflection')return ['psychology','dream'].includes(kind);
  if(source==='perception')return ['perception','observation','world','life'].includes(kind);
  return ['speech','embodied','tool_request','tool_result','delivery','reminder'].includes(kind);
}
function timeMatches(at:number,quoted:string|undefined,timezone:string):boolean {
  if(!quoted)return true;
  const full=narrativeClock(timezone,at).localDateTime;
  return [full,full.slice(0,16),full.slice(11),full.slice(11,16)].includes(quoted);
}
interface PriorRow {seq:number;subject:string;kind:string;aspect:string;occurred_at:number;text:string;conclusion:string|null;source_ids:string;narrative_cutoff:number;message_cutoff:number;life_cutoff:number}
function priorViews(store:Store,record:UnderstandingEvidenceRecord,quote:NaturalEvidenceReference,dependencies:Set<string>,now:number,timezone:string,currentUserEventId?:string):PriorRow[] {
  if(quote.source&&quote.source!=='memory'&&quote.source!=='reflection')return [];
  // Journal references retain their subjective nature. Do not substitute all
  // of that journal's ancestors for the sentence the character actually cited.
  const rows=store.db.prepare(`SELECT j.* FROM understanding_journal j JOIN runs r ON r.id=j.run_id
    WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.occurred_at DESC,j.seq DESC`).iterate(Math.min(record.at,now),now) as Iterable<PriorRow>;
  const matches:PriorRow[]=[];
  for(const row of rows){
    if(record.seq!==undefined?row.seq>=record.seq:row.occurred_at>=record.at)continue;
    if(isUnderstandingRetired(store,row.seq))continue;
    if(!timeMatches(row.occurred_at,quote.at,timezone)||![row.text,row.conclusion??''].some(text=>text.includes(quote.text)||projectCharacterProse(text).includes(quote.text)))continue;
    if(row.narrative_cutoff!==(store.get('narrative_context_cutoff')??0)||row.message_cutoff!==(store.get('context_cutoff')??0)||row.life_cutoff!==(store.get('life_context_cutoff')??-1))continue;
    const sources=JSON.parse(row.source_ids) as string[];
    if(!sources.length||!sources.every(id=>{const source=canonical(store,id,now,currentUserEventId);return !!source&&dependencies.has(source.id);}))continue;
    matches.push(row);if(matches.length>1)break;
  }
  return matches;
}

/** Up to three literal quotations, each at most 240 characters. Unknown quote
 * attribution is reported rather than guessed. No event/source expansion. */
export function projectUnderstandingEvidence(store:Store,record:UnderstandingEvidenceRecord,now:number,options:{currentUserEventId?:string}={}):UnderstandingEvidenceProjection {
  const timezone=store.get<{timezone?:string}>('persona')?.timezone??'Asia/Shanghai';
  const originals=record.sourceIds.map(id=>canonical(store,id,now,options.currentUserEventId));
  const sources=[...new Map(originals.filter((entry):entry is MemoryEvidence=>!!entry).map(entry=>[entry.id,entry])).values()];
  const dependencies=new Set(sources.map(entry=>entry.id));
  const references=(record.evidence??[]).filter(reference=>reference&&typeof reference.text==='string'&&reference.text.trim());
  const sourceEvidence:UnderstandingQuotedEvidence[]=[],citations:UnderstandingEvidenceCitation[]=[];
  if(originals.some(entry=>!entry))return {sourceEvidence,citations,sourceEvidenceOmitted:references.length,sourceEvidenceBasis:'unavailable',
    sourceEvidenceNote:'这段认识所根据的经历已不能完整回想，暂不凭剩余片段为它补充理由。'};
  let omitted=0,long=0,unmatched=0,ambiguous=0,used=0,priorCount=0;
  const add=(entry:MemoryEvidence,text:string,binding:'quote'|'single_source')=>{
    if(citations.some(item=>item.sourceId===entry.id&&item.text===text))return;
    if(citations.length>=LIMIT||text.length>QUOTE_LIMIT||used+text.length>TEXT_BUDGET-180){omitted++;if(text.length>QUOTE_LIMIT)long++;return;}
    const nature=subjective.has(entry.kind)?'subjective' as const:'experience' as const;
    citations.push({text,at:entry.at,readableAt:narrativeClock(timezone,entry.at).localDateTime,kind:entry.kind,nature,binding,sourceId:entry.id});used+=text.length;
    const offset=Math.max(0,entry.text.indexOf(text));
    sourceEvidence.push({...entry,text,sourceIds:[entry.id],understandingQuote:true,originalChars:entry.text.length,excerpt:true,truncated:entry.text!==text,offset});
  };
  if(!references.length){
    // Multiple coarse dependencies provide no evidence about which sentence
    // mattered. Even a single source must be complete and short, not its prefix.
    if(originals.every(Boolean)&&sources.length===1){
      const parts=naturalParts(store,sources[0]);
      const complete=parts.length===1?projectedText(sources[0],parts[0]):undefined;
      if(complete&&complete.length<=QUOTE_LIMIT)add(sources[0],complete,'single_source');
      return {sourceEvidence,citations,sourceEvidenceOmitted:0,sourceEvidenceBasis:citations.length?'single_source':'unspecified',sourceEvidenceNote:citations.length
        ?'此前没有记下究竟哪句话支持这个想法；现在想起了当时的一小段经过，但还不能确定它是否就是理由。想法与梦仍是主观感受。'
        :'此前没有记下究竟哪句话支持这个想法；当时的记录较长或包含多段内容，需要时再回想完整经过，不凭开头几句判断。'};
    }
    return {sourceEvidence,citations,sourceEvidenceOmitted:0,sourceEvidenceBasis:'unspecified',sourceEvidenceNote:'此前没有记下究竟哪句话支持这个想法；需要时再回想当时经过，不能把周围发生的所有事都当作理由。'};
  }
  for(const quote of references){
    if(quote.text.length>QUOTE_LIMIT){omitted++;long++;continue;}
    const matching=sources.filter(entry=>timeMatches(entry.at,quote.at,timezone)&&sourceMatches(entry.kind,quote.source)&&naturalParts(store,entry).some(text=>text.includes(quote.text)||projectedText(entry,text).includes(quote.text)));
    const actual=matching.filter(entry=>external.has(entry.kind));
    if(actual.length===1){add(actual[0],quote.text,'quote');continue;}
    if(actual.length>1){omitted++;ambiguous++;continue;}
    const earlier=priorViews(store,record,quote,dependencies,now,timezone,options.currentUserEventId);
    if(earlier.length===1){
      const row=earlier[0];
      if(citations.some(item=>item.understanding?.at===row.occurred_at&&item.understanding.subject===row.subject&&item.understanding.kind===row.kind&&item.understanding.aspect===(row.aspect||undefined)&&item.text===quote.text))continue;
      if(citations.length>=LIMIT||used+quote.text.length>TEXT_BUDGET-180){omitted++;continue;}
      citations.push({text:quote.text,at:row.occurred_at,readableAt:narrativeClock(timezone,row.occurred_at).localDateTime,kind:'understanding',nature:'subjective',binding:'prior_understanding',understanding:{subject:row.subject,kind:row.kind,...(row.aspect?{aspect:row.aspect}:{}),at:row.occurred_at,passage:quote.text}});
      used+=quote.text.length;priorCount++;continue;
    }
    if(earlier.length>1||matching.length>1){omitted++;ambiguous++;continue;}
    if(matching.length===1){add(matching[0],quote.text,'quote');continue;}
    omitted++;unmatched++;
  }
  const notes=['想起了当时与这个想法相连的几句话和经过；周围发生的其他事未必是理由。'];
  if(priorCount)notes.push('有些话是此前的主观看法，可按对象与时间回想那段认识；它不等于别人真实的动机。');
  if(long)notes.push('那段话较长，需要回想完整意思，不能只凭开头判断。');
  if(ambiguous)notes.push('相似的话出现过不止一次，暂时分不清想到的是哪一次。');
  if(unmatched)notes.push('有些话暂时不能准确回想起出自何处，不凭空补充理由。');
  return {sourceEvidence,citations,sourceEvidenceOmitted:omitted,sourceEvidenceBasis:'quoted',sourceEvidenceNote:notes.join('').slice(0,180)};
}
