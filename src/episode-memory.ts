import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import type { MemoryEvidence } from './memory-types.ts';
import type { NaturalEvidenceReference } from './subjective-evidence.ts';
import type { NovelEntry } from './narrative-types.ts';
import { evidenceScore, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { isUnderstandingRetired } from './understanding-curation.ts';
import { projectUnderstandingEvidence } from './understanding-evidence.ts';
import { projectCharacterProse } from './character-surface.ts';
import { renderWorkingEntry } from './character-context-render.ts';
import { narrativeClock } from './narrative-time.ts';
import { THREAD_STATUS_LABELS, type ThreadStatus } from './experience-threads.ts';

/** A read-time view of existing evidence and accepted character judgments. This
 * module never creates evidence, edits beliefs or asks a model for a new story. */
export type EpisodePartKind = 'observed' | 'report' | 'interpretation' | 'progress' | 'clarification' | 'outcome' | 'meaning';
export interface EpisodeMemoryPart {
  at:number; kind:EpisodePartKind; text:string;
  nature:'observation'|'reported'|'subjective';
  status?:'historical'|'current'; subject?:string;
  excerpt?:boolean; originalChars?:number;
}
export interface EpisodeMemory {
  title:string; startedAt:number; updatedAt:number; parts:EpisodeMemoryPart[];
  omittedParts:number; recallOnly?:boolean;
}
export interface EpisodeOptions {
  currentUserEventId?:string; automatic?:boolean;
  /** Actual raw experiences already rendered in this prompt. If they cover
   * every external part, do not automatically repeat the episode as well. */
  excludeSourceIds?:string[];
  limit?:number; maxBytes?:number; offset?:number;
}
export interface EpisodeReceipt {
  /** Host-only. Never include receipts in character-visible prose. */
  key:string; version:string; sourceIds:string[];
  sourceVersions:Record<string,string>;
  sourceEvidence:MemoryEvidence[];
  /** Direct displayed-part bindings. Full sourceIds above are forgetting
   * dependencies, not a claim that every ancestor was shown in this view. */
  partBindings:Array<{partIndex:number;sourceIds:string[];judgment?:{kind:'thread'|'understanding';seq:number}}>
  judgments:Array<{kind:'thread'|'understanding';seq:number}>;
  occurrenceKeys:string[];
  /** Captured host access scope. Mixed automatic/tool references must each be
   * validated under their original scope, not a caller-wide default. */
  automatic:boolean;
  window:{partOffset:number;partLimit:number;cueOnly?:boolean};
  entry:EpisodeMemory;
}
export interface EpisodePage {
  entries:EpisodeMemory[]; receipts:EpisodeReceipt[];
  total:number; hasMore:boolean; nextOffset?:number;
}
interface ThreadRow {
  seq:number; thread_key:string; previous_seq:number|null; event_id:string;
  topic:string; status:ThreadStatus; why:string; current_choice:string|null;
  next_condition:string|null; last_outcome:string|null; occurred_at:number;
  source_ids:string; source_versions:string; related_subject:string|null;
}
interface UnderstandingRow {
  seq:number; event_id:string; subject:string; subject_key:string; kind:string; aspect:string;
  text:string; conclusion:string|null; occurred_at:number; source_ids:string; evidence:string;
  corrects_seq:number|null; narrative_cutoff:number; message_cutoff:number; life_cutoff:number;
}
interface BoundPart {part:EpisodeMemoryPart; sourceIds:string[]; judgment?:EpisodeReceipt['judgments'][number]}
interface Episode {key:string;title:string;parts:BoundPart[];sourceIds:Set<string>;events:Set<string>;judgments:EpisodeReceipt['judgments'];order:number}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceVersion=(source:MemoryEvidence)=>hash([source.kind,source.at,source.text,source.sourceEventId,source.aliasOf??null]);
const EXTERNAL=new Set(['user_message','perception','observation','tool_result','world','life']);
function integer(value:number|undefined,fallback:number,min:number,max:number,name:string):number {
  const result=value??fallback;if(!Number.isSafeInteger(result)||result<min||result>max)throw new Error(`${name}超出范围`);return result;
}
function jsonIds(raw:string):string[]{const value:unknown=JSON.parse(raw);return Array.isArray(value)&&value.every(x=>typeof x==='string')?value:[];}
function zone(store:Store):string{return store.get<{timezone?:string}>('persona')?.timezone??'Asia/Shanghai';}
function occurrence(source:MemoryEvidence):string{return source.sourceEventId?`event:${source.sourceEventId}`:source.aliasOf??source.id;}

/** Keep the original record for precise recall, but use its natural surface for
 * reading. Never dump tool JSON, actor IDs or delivery metadata into the role. */
function naturalSource(store:Store,source:MemoryEvidence):string {
  const row=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(source.id) as {body:string}|undefined;
  if(row){
    const entry=JSON.parse(row.body) as NovelEntry;
    if(source.kind==='user_message')return entry.text;
    if(source.kind==='tool_result')return renderWorkingEntry(entry,zone(store));
    return projectCharacterProse(entry.text);
  }
  try{
    const body=JSON.parse(source.text) as Record<string,unknown>;
    if(source.kind==='user_message')return typeof body.text==='string'?body.text:'';
    const text=['text','title','detail','description','reason'].flatMap(key=>typeof body[key]==='string'?[body[key] as string]:[]);
    if(Array.isArray(body.observations))for(const item of body.observations)if(typeof item?.text==='string')text.push(item.text);
    // Legacy structured tool output needs its ordinary tool renderer. Do not
    // improvise a parser that turns arbitrary IDs/status fields into memories.
    return [...new Set(text)].map(projectCharacterProse).filter(Boolean).join('\n');
  }catch{return projectCharacterProse(source.text);}
}
function sourcePart(store:Store,source:MemoryEvidence):EpisodeMemoryPart|undefined {
  if(!EXTERNAL.has(source.kind))return;
  const raw=naturalSource(store,source);if(!raw.trim())return;
  return {at:source.at,kind:source.kind==='user_message'?'report':source.kind==='tool_result'?'outcome':'observed',
    nature:source.kind==='user_message'?'reported':'observation',text:raw};
}
function snapshot(store:Store,at:number,options:EpisodeOptions) {
  const cache=new Map<string,MemoryEvidence|undefined>();
  const resolve=(id:string):MemoryEvidence|undefined=>{
    if(cache.has(id))return cache.get(id);
    let source=resolveFullMemoryEvidence(store,id,at,options.currentUserEventId);
    if(source?.aliasOf)source=resolveFullMemoryEvidence(store,source.aliasOf,at,options.currentUserEventId);
    if(source&&options.automatic&&(!sourceAllowsAutomaticRecall(store,id,at)||!sourceAllowsAutomaticRecall(store,source.id,at)))source=undefined;
    cache.set(id,source);return source;
  };
  const available=(ids:string[],versions?:Record<string,string>)=>ids.length>0&&ids.every(id=>{
    const raw=resolveFullMemoryEvidence(store,id,at,options.currentUserEventId);
    return !!resolve(id)&&(!versions||!!raw&&versions[id]===sourceVersion(raw));
  });
  return {resolve,available};
}

function buildEpisodes(store:Store,at:number,options:EpisodeOptions):Episode[] {
  integer(at,0,0,Number.MAX_SAFE_INTEGER,'回想时间');
  const {resolve,available}=snapshot(store,at,options),episodes:Episode[]=[];
  const threads=store.db.prepare(`SELECT j.* FROM experience_thread_journal j JOIN runs r ON r.id=j.run_id
    WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.occurred_at DESC,j.seq DESC`).all(at,at) as unknown as ThreadRow[];
  const bySeq=new Map(threads.map(row=>[row.seq,row])),heads=new Map<string,ThreadRow>();
  for(const row of threads)if(!heads.has(row.thread_key))heads.set(row.thread_key,row);
  const claimedEvents=new Set<string>();
  for(const head of heads.values()){
    // A hidden or forgotten later correction must never restore an older state.
    const headIds=jsonIds(head.source_ids);if(!available(headIds,JSON.parse(head.source_versions)))continue;
    const chain:ThreadRow[]=[];let row:ThreadRow|undefined=head;const seen=new Set<number>();
    while(row&&!seen.has(row.seq)){
      if(row.thread_key!==head.thread_key||!available(jsonIds(row.source_ids),JSON.parse(row.source_versions))){chain.length=0;break;}
      seen.add(row.seq);chain.unshift(row);if(row.previous_seq===null)break;
      row=bySeq.get(row.previous_seq);if(!row){chain.length=0;break;}
    }
    if(!chain.length)continue;
    const episode:Episode={key:`thread:${head.thread_key}`,title:projectCharacterProse(head.topic),parts:[],sourceIds:new Set(),events:new Set(),judgments:[],order:head.seq};
    const shownSources=new Set<string>();
    for(const step of chain){
      const ids=jsonIds(step.source_ids);episode.judgments.push({kind:'thread',seq:step.seq});
      for(const id of ids){
        episode.sourceIds.add(id);const source=resolve(id)!;
        // Only explicitly cited experiences belong to this thread, never the
        // other observations that happened to share the character's prompt.
        if(shownSources.has(source.id))continue;shownSources.add(source.id);
        const part=sourcePart(store,source);if(part){episode.parts.push({part,sourceIds:[id]});episode.events.add(occurrence(source));}
      }
      const current=step.seq===head.seq;
      const kind:EpisodePartKind=step.status==='explained'?'clarification':step.status==='completed'?'outcome':chain[0]===step?'interpretation':'progress';
      const text=[THREAD_STATUS_LABELS[step.status]+'。'+step.why,step.current_choice?'当时的选择：'+step.current_choice:'',
        step.last_outcome?'当时记下的结果：'+step.last_outcome:'',step.next_condition?'当时在等：'+step.next_condition:''].filter(Boolean).map(projectCharacterProse).join('\n');
      episode.parts.push({part:{at:step.occurred_at,kind,nature:'subjective',text,status:current?'current':'historical'},sourceIds:ids,judgment:{kind:'thread',seq:step.seq}});
    }
    // A thought or dream alone cannot manufacture an external episode. Plans
    // remain available through continuity's prospective view instead.
    if(!episode.events.size)continue;
    for(const key of episode.events)claimedEvents.add(key);episodes.push(episode);
  }

  const understandings=store.db.prepare(`SELECT j.* FROM understanding_journal j JOIN runs r ON r.id=j.run_id
    WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.occurred_at DESC,j.seq DESC`).all(at,at) as unknown as UnderstandingRow[];
  const current=new Map<string,number>(),corrected=new Set(understandings.flatMap(row=>row.corrects_seq===null?[]:[row.corrects_seq]));
  for(const row of understandings){const key=hash([row.subject_key,row.aspect]);if(!current.has(key))current.set(key,row.seq);}
  // Completed, actually perceived events that do not yet have a named thread.
  // Read original tables directly; searching memory never advances any cursor.
  // On the automatic path only genuine current meanings can make an isolated
  // event useful. Resolve their source events rather than scanning every scene
  // from the character's lifetime at each foreground prompt.
  const sourceIds=options.automatic?(()=>{
    const ids=new Set<string>(),events=new Set<string>();
    for(const row of understandings){
      if(current.get(hash([row.subject_key,row.aspect]))!==row.seq||corrected.has(row.seq)||isUnderstandingRetired(store,row.seq))continue;
      if(row.narrative_cutoff!==(store.get('narrative_context_cutoff')??0)||row.message_cutoff!==(store.get('context_cutoff')??0)||row.life_cutoff!==(store.get('life_context_cutoff')??-1))continue;
      for(const id of jsonIds(row.source_ids)){const source=resolve(id);if(source&&EXTERNAL.has(source.kind)){ids.add(id);if(source.sourceEventId)events.add(source.sourceEventId);}}
    }
    for(const eventId of events)for(const row of store.db.prepare('SELECT id FROM narrative_entries WHERE source_event_id=? AND occurred_at<=?').all(eventId,at) as {id:string}[])ids.add(row.id);
    return [...ids];
  })():(store.db.prepare(`SELECT id FROM narrative_entries WHERE occurred_at<=?
    UNION SELECT 'event:'||id AS id FROM events WHERE status='done' AND created_at<=?
      AND kind IN ('user_message','observation','tool_result','world','life')
    UNION SELECT 'life:'||id AS id FROM life_experiences WHERE occurred_at<=?`).all(at,at,at) as {id:string}[]).map(row=>row.id);
  const loose=new Map<string,Episode>(),seenSources=new Set<string>();
  for(const id of sourceIds){
    const source=resolve(id);if(!source||!EXTERNAL.has(source.kind)||seenSources.has(source.id))continue;
    seenSources.add(source.id);const key=occurrence(source);if(claimedEvents.has(key))continue;
    // Prefer individually perceived narrative records to their legacy aggregate
    // observation alias, which could repeat all those observations a second time.
    if(id.startsWith('event:')&&source.kind!=='user_message'&&store.db.prepare("SELECT 1 FROM narrative_entries WHERE source_event_id=? AND kind IN ('perception','user_message','tool_result') LIMIT 1").get(source.sourceEventId))continue;
    const part=sourcePart(store,source);if(!part)continue;
    let episode=loose.get(key);
    if(!episode){episode={key,title:source.kind==='user_message'?'与对方的一次交流':source.kind==='tool_result'?'一次操作与实际结果':'一次亲身经历',parts:[],sourceIds:new Set(),events:new Set([key]),judgments:[],order:source.seq};loose.set(key,episode);}
    if(episode.parts.some(item=>item.part.kind===part.kind&&item.part.text===part.text&&item.part.at===part.at))continue;
    episode.parts.push({part,sourceIds:[id]});episode.sourceIds.add(id);
  }
  episodes.push(...loose.values());

  // Currentness is determined before visibility/retirement. A later inaccessible
  // view does not make the earlier interpretation true again.
  const containsDirect=(episode:Episode,direct:Set<string>)=>episode.parts.some(part=>!part.judgment&&part.sourceIds.some(id=>{const source=resolve(id);return !!source&&direct.has(source.id);}));
  const accepted=new Map<number,{row:UnderstandingRow;ids:string[];linked:Set<string>}>();
  for(const row of understandings){
    const ids=jsonIds(row.source_ids);
    if(isUnderstandingRetired(store,row.seq)||row.narrative_cutoff!==(store.get('narrative_context_cutoff')??0)
      ||row.message_cutoff!==(store.get('context_cutoff')??0)||row.life_cutoff!==(store.get('life_context_cutoff')??-1)||!available(ids))continue;
    const evidence=projectUnderstandingEvidence(store,{seq:row.seq,sourceIds:ids,evidence:JSON.parse(row.evidence) as NaturalEvidenceReference[],at:row.occurred_at,text:row.text},at,options);
    // Inherited provenance is needed for forgetting, but is not a direct link
    // between this belief and every episode represented by those ancestors.
    const direct=evidence.sourceEvidence.map(item=>resolve(item.id)).filter((item):item is MemoryEvidence=>!!item&&EXTERNAL.has(item.kind));
    if(!direct.length)continue;
    const linked=new Set(direct.map(item=>item.id));accepted.set(row.seq,{row,ids,linked});
  }
  // An explicit correction is a reliable link between an earlier interpretation
  // and later feedback. Similar topics or merely shared ancestors are not.
  for(const {row,linked} of [...accepted.values()].reverse()){
    if(row.corrects_seq===null)continue;const prior=accepted.get(row.corrects_seq);if(!prior)continue;
    const connected=new Set([...linked,...prior.linked]);
    const matching=episodes.filter(episode=>containsDirect(episode,connected));
    if(matching.length<2||matching.filter(episode=>episode.key.startsWith('thread:')).length>1)continue;
    const target=matching.find(episode=>episode.key.startsWith('thread:'))??matching.reduce((a,b)=>a.parts[0].part.at<=b.parts[0].part.at?a:b);
    if(!target.key.startsWith('thread:'))target.title=projectCharacterProse(`对${row.subject}${row.aspect?'在'+row.aspect+'方面':''}的理解经过`);
    for(const other of matching){if(other===target)continue;
      target.parts.push(...other.parts);for(const id of other.sourceIds)target.sourceIds.add(id);
      for(const key of other.events)target.events.add(key);target.judgments.push(...other.judgments);episodes.splice(episodes.indexOf(other),1);
    }
  }
  for(const {row,ids,linked} of accepted.values()){
    const isCurrent=current.get(hash([row.subject_key,row.aspect]))===row.seq&&!corrected.has(row.seq);
    for(const episode of episodes){
      if(!containsDirect(episode,linked))continue;
      // Keep the full accepted paragraph; a summary from a background worker is
      // never an alternative source of current emotional meaning.
      const text=projectCharacterProse(row.conclusion??row.text);
      episode.parts.push({part:{at:row.occurred_at,kind:isCurrent?'meaning':'interpretation',nature:'subjective',text,
        subject:projectCharacterProse(row.subject),status:isCurrent?'current':'historical'},sourceIds:ids,judgment:{kind:'understanding',seq:row.seq}});
      for(const id of ids)episode.sourceIds.add(id);episode.judgments.push({kind:'understanding',seq:row.seq});
    }
  }
  for(const episode of episodes)episode.parts.sort((a,b)=>a.part.at-b.part.at||Number(a.part.nature==='subjective')-Number(b.part.nature==='subjective'));
  return episodes.filter(item=>item.parts.length>0);
}

function present(store:Store,episode:Episode,at:number,options:EpisodeOptions,window:EpisodeReceipt['window']):{entry:EpisodeMemory;receipt:EpisodeReceipt} {
  const all=episode.parts,selected=window.cueOnly?[]:all.slice(window.partOffset,window.partOffset+window.partLimit);
  const entry:EpisodeMemory={title:episode.title,startedAt:all[0].part.at,updatedAt:all[all.length-1].part.at,parts:selected.map(item=>item.part),omittedParts:all.length-selected.length,...(window.cueOnly?{recallOnly:true}:{})};
  const sourceIds=[...episode.sourceIds].sort(),sourceVersions:Record<string,string>={};
  for(const id of sourceIds)sourceVersions[id]=sourceVersion(resolveFullMemoryEvidence(store,id,at,options.currentUserEventId)!);
  const evidenceIds=[...new Set(selected.filter(item=>!item.judgment).flatMap(item=>item.sourceIds))],sources=evidenceIds.map(id=>resolveFullMemoryEvidence(store,id,at,options.currentUserEventId)!).filter(Boolean);
  const sourceEvidence=[...new Map(sources.map(item=>[item.aliasOf??item.id,item])).values()];
  const receipt:EpisodeReceipt={key:episode.key,version:hash([episode.title,all,sourceVersions,episode.judgments]),sourceIds,sourceVersions,sourceEvidence,
    partBindings:selected.map((item,partIndex)=>({partIndex,sourceIds:item.sourceIds,...(item.judgment?{judgment:item.judgment}:{})})),
    judgments:episode.judgments,occurrenceKeys:[...episode.events].sort(),automatic:options.automatic===true,window,entry};
  return {entry,receipt};
}

export function queryEpisodeMemories(store:Store,query:string,at:number,options:EpisodeOptions={}):EpisodePage {
  if(typeof query!=='string'||query.length>2000)throw new Error('回忆查找文字过长');
  const limit=integer(options.limit,4,1,20,'回忆条数'),maxBytes=integer(options.maxBytes,12_000,512,64_000,'回忆容量'),offset=integer(options.offset,0,0,1_000_000,'回忆位置');
  if(options.excludeSourceIds!==undefined&&(!Array.isArray(options.excludeSourceIds)||options.excludeSourceIds.length>5000||options.excludeSourceIds.some(id=>typeof id!=='string'||id.length>240)))throw new Error('已展开经历范围无效');
  // Ordinary automatic context is relevant recall, not a second raw-history
  // stream that undoes workspace compaction or expands unrelated daily events.
  if(options.automatic&&!query.trim())return {entries:[],receipts:[],total:0,hasMore:false};
  const {resolve}=snapshot(store,at,options);
  const excluded=new Set((options.excludeSourceIds??[]).map(id=>resolve(id)?.id??id));
  const useful=(episode:Episode)=>{
    if(!options.automatic)return true;
    const advanced=episode.parts.some(item=>item.part.kind==='clarification'||item.part.kind==='meaning')
      ||episode.events.size>1&&episode.judgments.filter(item=>item.kind==='thread').length>1;
    if(!advanced)return false;
    const external=episode.parts.filter(item=>!item.judgment).flatMap(item=>item.sourceIds);
    return !external.length||!external.every(id=>excluded.has(resolve(id)?.id??id));
  };
  const score=(episode:Episode)=>evidenceScore(episode.title+' '+episode.parts.map(x=>x.part.text).join(' '),query);
  const episodes=buildEpisodes(store,at,options).filter(item=>useful(item)&&(!query||score(item)>0)).sort((a,b)=>score(b)-score(a)||b.parts.at(-1)!.part.at-a.parts.at(-1)!.part.at||b.order-a.order||a.key.localeCompare(b.key));
  if(offset>episodes.length)throw new Error('回忆结果已变化，请重新查找');
  const entries:EpisodeMemory[]=[],receipts:EpisodeReceipt[]=[];let next=offset;
  for(let index=offset;index<episodes.length;index++){
    if(entries.length>=limit)break;
    let result=present(store,episodes[index],at,options,{partOffset:0,partLimit:episodes[index].parts.length});
    if(Buffer.byteLength(JSON.stringify([...entries,result.entry]))>maxBytes){
      result=present(store,episodes[index],at,options,{partOffset:0,partLimit:0,cueOnly:true});
      if(Buffer.byteLength(JSON.stringify([...entries,result.entry]))>maxBytes){if(entries.length)break;next=index+1;continue;}
    }
    entries.push(result.entry);receipts.push(result.receipt);next=index+1;
  }
  return {entries,receipts,total:episodes.length,hasMore:next<episodes.length,...(next<episodes.length?{nextOffset:next}:{})};
}

/** The natural title plus original start time disambiguates independent events.
 * Pages preserve old interpretations as history, never as replacement beliefs. */
export function readEpisodeMemory(store:Store,reference:{title:string;startedAt:number;partOffset?:number;partLimit?:number},at:number,options:EpisodeOptions={}):{entry:EpisodeMemory;receipt:EpisodeReceipt;hasMore:boolean;nextPartOffset?:number} {
  if(typeof reference.title!=='string'||!reference.title.trim()||reference.title.length>240)throw new Error('请提供先前回想的主题');
  integer(reference.startedAt,0,0,at,'经历起始时间');
  const episodes=buildEpisodes(store,at,options).filter(item=>item.title===reference.title&&item.parts[0].part.at===reference.startedAt);
  if(episodes.length!==1)throw new Error('未找到唯一且仍可回想的经过，请重新查找');
  const episode=episodes[0],partOffset=integer(reference.partOffset,0,0,episode.parts.length,'经过位置'),partLimit=integer(reference.partLimit,12,1,48,'经过段数');
  const result=present(store,episode,at,options,{partOffset,partLimit}),next=partOffset+result.entry.parts.length,hasMore=next<episode.parts.length;
  return {...result,hasMore,...(hasMore?{nextPartOffset:next}:{})};
}

/** Validate after asynchronous model/tool work, including new corrections and
 * retirement, not only whether the old raw sources still happen to exist. */
export function episodeReceiptIsCurrent(store:Store,receipt:EpisodeReceipt,at:number,options:EpisodeOptions={}):boolean {
  try{
    // The current message boundary still comes from the caller; only automatic
    // versus deliberate recall is restored from this particular receipt.
    const checked={...options,automatic:receipt.automatic};
    const episode=buildEpisodes(store,at,checked).find(item=>item.key===receipt.key);if(!episode)return false;
    const next=present(store,episode,at,checked,receipt.window).receipt;
    return next.version===receipt.version&&hash(next.entry)===hash(receipt.entry);
  }catch{return false;}
}

export function renderEpisodeMemory(entry:EpisodeMemory,timezone='Asia/Shanghai'):string {
  const labels:Record<EpisodePartKind,string>={observed:'当时实际感知',report:'当时听到或读到的说法',interpretation:'当时的理解',progress:'后来怎样继续',clarification:'后来获得解释',outcome:'实际结果或当时确认的结果',meaning:'现在怎样理解这件事'};
  return [entry.title,...entry.parts.map(part=>`${narrativeClock(timezone,part.at).localDateTime} · ${labels[part.kind]}${part.nature==='subjective'?'（自己的理解与判断）':''}${part.status==='historical'?'，这是当时的想法':''}\n${part.text}${part.excerpt?'\n（这里只回想起一部分，完整经过可以继续回想。）':''}`),
    entry.omittedParts?'这件事还有经过没有在这里展开，需要时应回想完整经过，再判断当时怎样、后来又怎样。':''].filter(Boolean).join('\n\n');
}
