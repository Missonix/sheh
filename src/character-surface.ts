import { originalUtteranceDateNote } from './memory-time.ts';
import { BROWSING_OPPORTUNITY_REASON } from './browsing-intent.ts';
import { CONVERSATION_PERSON, visiblePersonReference, storedPersonReference, samePersonReference } from './conversation-person.ts';
import type { BehaviorReference } from './behavior-continuity.ts';
import type { ThreadView } from './experience-threads.ts';
import type { CommonGroundView } from './common-ground.ts';
import type { EpisodeReceipt } from './episode-memory.ts';
/**
 * The character sees lived content, not persistence addresses. All references in
 * this module are call-local and remain on the host; none are serialized into the
 * prompt. Translation restores the existing internal validation contract.
 */
import { createHash } from 'node:crypto';
import { THREAD_STATUS_LABELS } from './experience-threads.ts';
import { COMMON_GROUND_LABELS } from './common-ground.ts';
import { affectSurface } from './affect.ts';
import { RELATIONSHIP_ASPECT_LABELS, type RelationshipAspect } from './relationship.ts';

type ObjectValue = Record<string, any>;
interface NamedReference { id: string; title: string; topic?: string }
interface PassageReference { id: string; passage: string; at?: string }
interface SourceReference { id: string; text: string; at?: string; trigger?: boolean }
interface SearchContinuation { query: string; from?: string; to?: string; cursor: string }
interface UnderstandingReference { subject:string; kind:string; aspect?:string; at:number; passage:string; entryPassage:string; shownSubject:string; shownPassage:string; shownAt:string }
interface UnderstandingContinuation { subject?:string; kind?:string; aspect?:string; query?:string; at?:string; asOf:number; nextOffset:number }
export interface RelationshipReference { subject:string;aspect:RelationshipAspect;domain?:string;view:string;at:number;current:boolean;sourceIds:string[];shownSubject:string;shownView:string;shownReason:string }
export interface CharacterSurfaceReferences {
  episodes?:EpisodeReceipt[];
  cognition: NamedReference[];
  experiences: PassageReference[];
  actors: Array<{id: string; name: string}>;
  intentions: Array<{id: string; text: string}>;
  sources: SourceReference[];
  currentSingleInput?: string;
  searches: SearchContinuation[];
  understandings: UnderstandingReference[];
  understandingSearches: UnderstandingContinuation[];
  relationships?:RelationshipReference[];
  behaviors?:Array<{reference:BehaviorReference;shown:Record<string,any>}>;
  continuity?:Array<{group:'threads'|'common_ground';entry:ThreadView|CommonGroundView;shown:Record<string,any>}>;
  memoryTopics: Array<{key:string;topic:string;kind:string}>;
  timezone: string;
}
const record = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const array = (value: unknown): any[] => Array.isArray(value) ? value : [];
const strings = (value: unknown): string[] => array(value).filter((item): item is string => typeof item === 'string');
function pick(value: unknown, names: string[]): ObjectValue {
  const source=record(value), result:ObjectValue={};
  for(const name of names)if(['string','number','boolean'].includes(typeof source[name])||source[name]===null)result[name]=source[name];
  return result;
}
/** Keep typed values intact while fitting previews; never serialize domain
 * metadata into a raw JSON preview that the character could mistake for prose. */
export function boundCharacterFields(value:unknown,maximumBytes:number):unknown{
  const initial=JSON.stringify(value);
  if(initial===undefined||Buffer.byteLength(initial)<=maximumBytes)return value;
  const result:ObjectValue=Array.isArray(value)?{items:structuredClone(value),truncated:true}:{...record(structuredClone(value)),truncated:true};
  const textFields=new Set(['content','text','body','summary','description','identity','background','personality','values','desires','focus','location','intentions','requestText','deliveryText','reason','error']);
  for(let step=0;step<2000&&Buffer.byteLength(JSON.stringify(result))>maximumBytes;step++){
    const candidates:Array<{saving:number;apply:()=>void}>=[];
    const visit=(item:unknown,parent?:ObjectValue|any[],key?:string|number,field?:string):void=>{
      if(typeof item==='string'&&item.length>16&&parent&&key!==undefined&&textFields.has(field??String(key))){
        const shorter=item.slice(0,Math.max(8,Math.floor(item.length/2)));
        candidates.push({saving:Buffer.byteLength(JSON.stringify(item))-Buffer.byteLength(JSON.stringify(shorter)),apply:()=>{(parent as any)[key]=shorter;}});
      }else if(Array.isArray(item)){
        if(item.length>1)candidates.push({saving:Buffer.byteLength(JSON.stringify(item.at(-1)))+1,apply:()=>{item.pop();}});
        item.forEach((child,index)=>visit(child,item,index,field));
      }else if(item&&typeof item==='object')for(const [name,child] of Object.entries(item))visit(child,item,name,name);
    };
    visit(result);candidates.sort((a,b)=>b.saving-a.saving);
    if(!candidates.length)return {truncated:true,note:'这一部分尚未完整展开。'};
    candidates[0]!.apply();
  }
  return result;
}
function previewState(source:ObjectValue):ObjectValue{return source.truncated===true?{truncated:true,note:'只看到了这一部分，不能据此补全其余内容。'}:{};}
function localAt(at: unknown, timezone: string): string | undefined {
  if(typeof at!=='number'||!Number.isFinite(at)||Math.abs(at)>8.64e15)return;
  const p=Object.fromEntries(new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(at).map(part=>[part.type,part.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
function dateField(target: ObjectValue, name: string, source: ObjectValue, zone: string, original=name): void {
  const at=localAt(source[original],zone);if(at)target[name]=at;
}
/** Remove old generated references from prose without altering authentic user quotations. */
export function projectCharacterProse(value: unknown): string {
  if(typeof value!=='string')return '';
  return value
    .replace(/〔历史约定核对 [^：\n]*：/g,'〔旧约定：')
    .replace(/\b(?:message|event|entry|run|action|batch|revision|seq)(?:\s*(?:id|编号))?\s*[:#：]?\s*(?:[0-9a-f]{8}-[0-9a-f-]{27,}|\d+)\b/gi,'那条记录')
    .replace(/\b(?:event|intention|brief|message|action|run|memory|chapter):[A-Za-z0-9_.:-]+/g,'那段经历')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,'那段经历')
    .replace(/\[([^\]\n]+)\]\((?!(?:https?:|mailto:))[^)\n]+\)/g,'$1');
}
function proseFields(value:unknown,names:string[]):ObjectValue{
  const source=record(value),out:ObjectValue={};for(const name of names)if(typeof source[name]==='string'){
    const text=projectCharacterProse(source[name]);
    out[name]=['subject','relatedSubject'].includes(name)?visiblePersonReference(text):text;
  }return out;
}
function temporal(value:unknown):ObjectValue{
  const source=record(value),out=pick(source,['status','originalLocalTime','ageMinutes']);return out;
}
function timeProjection(value:unknown):ObjectValue{
  const source=record(value),out=pick(source,['requiresSceneRevalidation']);
  out.clock=pick(source.clock,['timezone','localDateTime','localDate','weekday','dayPeriod']);
  for(const field of ['lastScene','lastExternalScene','continuity'])if(source[field])out[field]=temporal(source[field]);
  if(source.mind)out.mind=Object.fromEntries(['focus','intentions','location'].map(name=>[name,temporal(source.mind[name])]));
  return out;
}
function restProjection(value:unknown,zone:string):ObjectValue|null{
  if(!value)return null;const source=record(value),out={...pick(source,['sleeping','stage','depth','inertia','sleepPressure']),...proseFields(source,['reason'])};
  for(const field of ['startedAt','plannedWakeAt','asleepAt'])dateField(out,field,source,zone);
  out.usualSleep=pick(source.usualSleep,['startHour','endHour']);
  out.factors=pick(source.factors,['arousal','tension','rumination','awakeHours','sleptLast24Hours','circadianSleepWindow']);
  return out;
}
function memoryTemporal(value:unknown):ObjectValue|undefined{
  if(!value)return;const source=record(value);
  return {...pick(source,['timezone','status']),...proseFields(source,['note']),sourceDates:strings(source.sourceDates),sourceTimes:strings(source.sourceTimes),
    references:array(source.references).map(item=>({...pick(item,['phrase','date']),sourceDates:strings(item.sourceDates)}))};
}
function memoryItem(value:unknown,zone:string):ObjectValue{
  const source=record(value),out={...pick(source,['kind','confidence','retention']),...proseFields(source,['content','topic','recallCue'])};
  dateField(out,'occurredAt',source,zone);dateField(out,'validUntil',source,zone);
  if(source.temporal)out.temporal=memoryTemporal(source.temporal);return out;
}
function environment(value:unknown):ObjectValue{return pick(value,['mode','placement']);}
function cognitionTitle(value:unknown):string{
  const source=record(value),title=String(source.title??'');
  // Learned legacy records used their storage key as a missing-title fallback.
  // Use the displayed semantic summary as their natural lookup address instead.
  if(title&&[source.id,source.memoryKey,source.path].includes(title)){
    const summary=projectCharacterProse(source.summary).trim();return summary?summary.slice(0,120):'一项尚未命名的认识';
  }
  return projectCharacterProse(title);
}
function cognitionSummary(value:unknown,refs:CharacterSurfaceReferences,includeBody=false):ObjectValue{
  const source=record(value),out:ObjectValue={title:cognitionTitle(source),...proseFields(source,['summary']),...pick(source,['kind'])};
  out.recallCues=strings(source.recallCues).map(projectCharacterProse);
  const match=refs.cognition.find(item=>item.id===source.id);if(match?.topic)out.topic=match.topic;
  if(includeBody&&typeof source.body==='string'){
    out.body=projectCharacterProse(source.body);
    Object.assign(out,pick(source,['bodyTruncated','bodyChars']));
  }
  return out;
}
function registerCognition(items:any[],refs:CharacterSurfaceReferences):void{
  for(const value of items){const item=record(value);if(typeof item.id!=='string'||typeof item.title!=='string')continue;
    const title=cognitionTitle(item),parent=items.find(candidate=>candidate?.id===item.parentId);
    const topic=parent?.kind==='topic'?cognitionTitle(parent):refs.cognition.find(candidate=>candidate.id===item.parentId)?.title;
    if(!refs.cognition.some(existing=>existing.id===item.id&&existing.title===title))refs.cognition.push({id:item.id,title,...(topic?{topic}:{})});
  }
}
function receivedMessages(values:unknown,zone:string):ObjectValue[]{
  return array(values).map(value=>{const item=record(value),out=pick(item,['text','sender']);if(typeof out.sender==='string')out.sender=visiblePersonReference(out.sender);dateField(out,'receivedAt',item,zone);dateField(out,'readAt',item,zone);return out;});
}
function toolArgs(tool:string,value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const args=record(value);
  switch(tool){
    case 'list_cognition':case 'search_cognition':case 'read_cognition':{
      const out=pick(args,['query','offset','limit']);
      const entry=refs.cognition.find(item=>item.id===args.id),topic=refs.cognition.find(item=>item.id===args.parentId);
      if(entry){out.title=entry.title;if(entry.topic)out.topic=entry.topic;}if(topic)out.topic=topic.title;return out;
    }
    case 'search_understandings':case 'read_understanding':{const out={...proseFields(args,['subject','aspect','passage']),...pick(args,['kind','query','offset','limit'])};if(args.at!==undefined)out.at=localAt(Number(args.at),refs.timezone);return out;}
    case 'recall_continuity':return {...(typeof args.query==='string'?{query:visiblePersonReference(args.query)}:{}),...pick(args,['kind','offset','limit','title','partOffset','partLimit']),...(args.startedAt?{startedAt:localAt(Number(args.startedAt),refs.timezone)}:{})};
    case 'recall_relationships':return {...proseFields(args,['subject','query','domain']),...pick(args,['aspect','mode','offset','limit'])};
    case 'search_experiences':{const out=pick(args,['query','limit']);for(const key of ['from','to'])if(args[key]!==undefined){const at=localAt(Number(args[key]),refs.timezone);if(at)out[key]=at;}return out;}
    case 'read_experience':{const out=pick(args,['offset','limit','before','after']),entry=refs.experiences.find(item=>item.id===args.id);if(entry){out.passage=entry.passage;if(entry.at)out.at=entry.at;}return out;}
    case 'write_note':return {...pick(args,['path','content']),...previewState(args)};case 'read_note':return {...pick(args,['path']),...previewState(args)};case 'fetch_page':return {...pick(args,['url']),...previewState(args)};
    case 'browse_topics':return pick(args,['source','query','limit']);case 'plan_browsing':return pick(args,['minutes']);
    case 'search_bilibili':return pick(args,['query','limit']);case 'read_bilibili':return pick(args,['url','commentLimit']);
    case 'search_media':case 'search_stickers':return pick(args,['query','limit']);case 'list_avatar_images':return {};case 'save_media':case 'send_media':case 'set_qq_avatar':return pick(args,['title','caption']);
    case 'read_messages':return pick(args,['limit']);case 'configure_notifications':return environment(args);default:return {};
  }
}
function passage(value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const entry=record(value),text=experiencePassageText(entry,refs),at=localAt(entry.at,refs.timezone);
  if(typeof entry.id==='string'&&text&&!refs.experiences.some(item=>item.id===entry.id&&item.passage===text))refs.experiences.push({id:entry.id,passage:text,...(at?{at}:{})});
  return {...pick(entry,['kind','truncated','originalChars','offset','nextOffset','excerpt','role']),text,...(at?{at}:{})};
}
function understandingPassage(value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const row=record(value),shownSubject=visiblePersonReference(projectCharacterProse(row.subject)),shownAt=localAt(row.at,refs.timezone);
  const out={...proseFields(row,['subject','aspect','text','passage','conclusion']),...pick(row,['kind','status','originalChars','truncated','offset','hasMore','nextOffset']),
    revisionNote:understandingHistoryNote(row),...(row.truncated?{note:'只想起了这段内容，还需要回想完整经过。'}:{}),...(shownAt?{at:shownAt}:{})};
  if(typeof row.subject==='string'&&typeof row.kind==='string'&&typeof row.at==='number'&&shownAt){
    for(const text of [row.passage,row.text])if(typeof text==='string'&&text.trim()){
      const reference={subject:row.subject,kind:row.kind,...(row.aspect?{aspect:row.aspect}:{}),at:row.at,passage:text,entryPassage:String(row.passage??row.text),shownSubject,shownPassage:projectCharacterProse(text),shownAt};
      if(!refs.understandings.some(item=>JSON.stringify(item)===JSON.stringify(reference)))refs.understandings.push(reference);
    }
  }
  return out;
}
function understandingHistoryNote(row:ObjectValue):string{
  return row.status==='reconsidered'?'这是我当时的想法，后来已经重新考虑过，不能直接当作现在的看法。'
    :'这是我当时的理解与感受，不等于别人真实的动机。';
}
function understandingEvidenceNote(raw:ObjectValue):string{
  // Notes in old receipts may contain migration/admin explanations. They are
  // not experiences: rebuild the uncertainty from bounded host state instead.
  if(raw.sourceEvidenceBasis==='unavailable')return '这段想法的缘由已不能完整回想起来，不能凭剩下的片段补全。';
  if(raw.sourceEvidenceBasis==='quoted')return array(raw.sourceEvidence).length
    ?'想起了当时与这个想法相连的几句话；还可以继续回想完整经过。自己的想法和梦不是别人真实的行动。'
    :'有些缘由暂时没能准确想起来，可以继续回想当时经过，不凭猜测补全。';
  return array(raw.sourceEvidence).length
    ?'此前没有记下究竟哪句话支持这个想法；现在想起了当时的一小段经过，还不能确定它是否就是理由。'
    :'此前没有记下究竟哪句话支持这个想法；需要时再回想当时经过，不把周围发生的所有事都当作理由。';
}
function relationshipPassage(value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const row=record(value),shownSubject=visiblePersonReference(projectCharacterProse(row.subject)),shownView=projectCharacterProse(row.view),shownReason=projectCharacterProse(row.reason);
  if(typeof row.subject==='string'&&row.aspect in RELATIONSHIP_ASPECT_LABELS&&typeof row.view==='string'&&typeof row.at==='number'){
    (refs.relationships??=[]).push({subject:row.subject,aspect:row.aspect,domain:row.domain,view:row.view,at:row.at,current:row.current===true,sourceIds:strings(row.sourceIds),shownSubject,shownView,shownReason});
  }
  return {...proseFields(row,['subject','domain','view','reason','expectation','limits']),aspect:RELATIONSHIP_ASPECT_LABELS[row.aspect as RelationshipAspect]??'其他方面',
    confidence:({tentative:'暂时的看法',supported:'已有经历支持',established:'较稳定的认识'} as Record<string,string>)[row.confidence]??'尚不确定',
    evidenceOverview:row.evidenceOverview?{supporting:array(row.evidenceOverview.supporting).map(e=>({...proseFields(e,['text']),...pick(e,['kind','excerpt']),at:localAt(e.at,refs.timezone)})),counterexamples:array(row.evidenceOverview.counterexamples).map(e=>({...proseFields(e,['text']),...pick(e,['kind','excerpt']),at:localAt(e.at,refs.timezone)})),...pick(row.evidenceOverview,['omitted'])}:undefined,
    judgmentStatus:row.current===true?'当前的看法':'过去的看法，不能当作现在仍然如此',at:localAt(row.at,refs.timezone),
    sourceEvidence:array(row.sourceEvidence).map(item=>passage(item,refs)),...pick(row,['sourceEvidenceOmitted'])};
}
function experiencePassageText(entry:ObjectValue,refs:CharacterSurfaceReferences):string{
  const raw=String(entry.text??'');
  // Host-validated literal quotations are already separated from receipt metadata.
  if(entry.understandingQuote===true)return entry.kind==='user_message'?raw:projectCharacterProse(raw);
  if(['tool_request','tool_result'].includes(entry.kind)){
    // Experience storage appends serialized receipts to prose. Re-project that
    // structure rather than leaking it back through the retrieval side door.
    // An excerpt can begin in the middle of JSON: only a complete known receipt
    // is trustworthy enough to expose; its address remains available to read it.
    let details:ObjectValue|undefined;
    for(const candidate of [raw,raw.slice(raw.lastIndexOf('\n')+1)])try{const parsed=JSON.parse(candidate);if(typeof parsed?.tool==='string')details=parsed;}catch{}
    if(!details)return '曾进行一次操作；这一段尚未完整回想起来，可以从开头继续回想。';
    if(entry.kind==='tool_request')return JSON.stringify({action:'准备进行一次操作',tool:details.tool,args:toolArgs(details.tool,details.args,refs)});
    return JSON.stringify(toolResult(details,refs));
  }
  if(entry.kind==='user_message'){
    // Legacy events wrap authentic user input in an object; don't rewrite the
    // actual text inside that wrapper, even if it discusses a technical topic.
    if(String(entry.id??'').startsWith('event:'))try{const parsed=JSON.parse(raw);if(typeof parsed?.text==='string')return parsed.text;}catch{}
    return raw;
  }
  const split=raw.lastIndexOf('\n');
  if(split>=0)try{
    const details=JSON.parse(raw.slice(split+1));
    if(details&&typeof details==='object'&&['sense','to','mode','disposition','operation'].some(key=>Object.hasOwn(details,key))){
      const text=projectCharacterProse(raw.slice(0,split));
      const actor=refs.actors.find(item=>item.id===(details.to??details.targetId));
      return actor?`${text}\n对象：${actor.name}`:text;
    }
  }catch{}
  // Older life/world records are serialized domain objects; retain only their
  // narrated content instead of spreading embedded provenance into recollection.
  if(['life','world','observation'].includes(entry.kind))try{
    const parsed=JSON.parse(raw);return Object.values(proseFields(parsed,['title','text','detail','summary','reason'])).join('\n')||'这段经历尚未完整回想起来。';
  }catch{}
  return projectCharacterProse(raw);
}
function safeFailureArgs(tool:string,value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const out=toolArgs(tool,value,refs);
  // Repeat only the caller's usable resource name, never a rejected absolute
  // host path or URL credentials from an invalid request.
  if(typeof out.path==='string'&&(out.path.startsWith('/')||out.path.includes('\\')||out.path.split('/').some((part:string)=>part==='..'||part.startsWith('.'))))delete out.path;
  if(typeof out.url==='string')try{const url=new URL(out.url);if(url.username||url.password||!['http:','https:'].includes(url.protocol))delete out.url;}catch{delete out.url;}
  return out;
}
function toolFailureNote(tool:string,source:ObjectValue,raw:ObjectValue):string{
  // Classify known host errors; the original error is never returned or spliced
  // into prose. Unknown failures must not be described as transient.
  const error=[raw.code,raw.error,source.error].filter(item=>typeof item==='string').map(item=>item.slice(0,8000)).join(' ');
  if(/工具授权已撤销|EACCES|EPERM/.test(error))return '目前无法进行这项操作，需要先确认是否能够访问。';
  if(['search_stickers','list_avatar_images','set_qq_avatar','search_media','save_media','send_media'].includes(tool)){
    if(/尚未醒来|状态已变化/.test(error))return '此刻状态已变化，这次图片操作没有提交。';
    if(/绑定不一致|连接尚未启用|未找到此角色唯一|尚未接入/.test(error))return '当前聊天连接不能使用，这次操作没有完成。';
    if(/尚未实际看到|未找到实际看过/.test(error))return '尚未找到实际看过的这张图片，请先查找并选择返回的完整名称。';
    if(/静态照片/.test(error))return '这张图片不能用作静态头像，请选一张静态照片。';
    if(/公开表情素材暂时不可用|图片暂时下载失败/.test(error))return '公开素材暂时没有取得可用图片，可以使用已知素材或稍后再试。';
  }
  if(['read_note','write_note'].includes(tool)){
    if(/ENOENT|ENOTDIR/.test(error))return '没有找到这份笔记，请先核对名称和所在位置。';
    if(/符号链接|路径无效|笔记仅可访问|工作目录必须|隐藏文件/.test(error))return '这处笔记位置不能访问，请选择可以访问的普通笔记文件。';
    if(/超过.*上限|小于 64 KB|超过 32 KB|文件大小不符/.test(error))return '这份笔记过大或不符合读取要求，需要先确认文件并缩短内容。';
    if(/不是普通文件|普通文件/.test(error))return '这不是可以读取的普通笔记文件，请核对所选内容。';
  }
  if(tool==='fetch_page'){
    if(/未授权|已授权.*主机|非公开网络/.test(error))return '目前不能打开这个网页，请选择其他可以访问的来源。';
    if(/超时|时限|ETIMEDOUT|ECONNRESET/.test(error))return '网页暂时没有响应，可以稍后再试。';
    if(/HTTP 404\b/.test(error))return '没有找到这个网页，请核对地址。';
    if(/HTTP (401|403)\b/.test(error))return '这个网页目前不允许访问，可以换一个来源。';
    if(/HTTP 5\d\d\b/.test(error))return '网页暂时无法提供内容，可以稍后再试。';
    if(/仅允许读取文本网页/.test(error))return '这页不是可以直接读取的文字内容。';
    if(/超过读取上限/.test(error))return '这页内容过多，未能完整读取，可以找更短的页面。';
  }
  const failures:Record<string,string>={read_experience:'这段回忆暂时无法展开，请重新搜索后再回想。',search_experiences:'这次回想没有完成，请重新搜索后再继续翻页。',
    read_understanding:'这段理解暂时无法准确定位，请重新查找，并使用返回的对象、片段原文和时间。',search_understandings:'这次理解回想没有完成，请重新查找后再继续翻页。',
    recall_relationships:'这次关系回想没有完成，请按对象和具体方面重新查找。',
    list_cognition:'这次没能展开自我认识，可以重新浏览。',search_cognition:'这次没能完成回想，可以重新搜索；不能据此认定没有相关认识。',read_cognition:'这项认识暂时无法展开，请重新浏览或搜索。',
    read_messages:'现在未能查看消息，尚未因此知道任何新内容。',check_notifications:'现在未能查看通知，尚未因此知道谁发来了消息。',configure_notifications:'通知设置没有完成，仍保留原来的设置。'};
  return failures[tool]??'这次操作没有完成，原因尚不能确认。';
}
function episodeSurface(receipt:EpisodeReceipt,refs:CharacterSurfaceReferences):ObjectValue{
  const entry=receipt.entry;
  (refs.episodes??=[]).push(receipt);
  const labels:Record<string,string>={observed:'当时实际感知',report:'当时听到或读到的说法',interpretation:'当时的理解',progress:'后来怎样继续',clarification:'后来获得的解释',outcome:'实际结果或当时确认的结果',meaning:'后来怎样理解这件事'};
  return {title:projectCharacterProse(entry.title),from:localAt(entry.startedAt,refs.timezone),through:localAt(entry.updatedAt,refs.timezone),
    text:entry.parts.map(part=>`${localAt(part.at,refs.timezone)} · ${labels[part.kind]??'过去的经过'}${part.nature==='subjective'?'（自己的判断）':''}${part.status==='historical'?'，这是当时的想法':''}\n${part.nature==='reported'?part.text:projectCharacterProse(part.text)}`).join('\n\n'),
    ...(entry.omittedParts?{note:'还有部分经过未展开；先回想完整经过，不能凭这一部分断定后来如何。'}:{})};
}
/** A strict per-tool content view; unknown outputs never get recursively copied. */
function toolResult(value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const source=record(value),tool=typeof source.tool==='string'?source.tool:'',raw=record(source.output),out:ObjectValue={tool};
  out.status=source.status==='succeeded'?'succeeded':source.status==='failed'?'failed':'unknown';
  if(out.status!=='succeeded'){
    const args=safeFailureArgs(tool,source.args,refs);
    return {...out,...(Object.keys(args).length?{args}:{}),note:out.status==='unknown'?'尚不能确认这次操作是否完成。':toolFailureNote(tool,source,raw)};
  }
  // Old ledger rows may contain only a generic serialized preview. Its text is
  // never safe to reintroduce; retain incompleteness instead of claiming empty content.
  if(raw.truncated===true&&typeof raw.preview==='string')return {...out,args:toolArgs(tool,source.args,refs),output:{truncated:true,note:'这次操作已经完成，但原文尚未完整展开；不要把未显示的内容当作空白。'}};
  switch(tool){
    case 'recall_continuity':{
      out.output={...pick(raw,['total','hasMore','nextOffset']),entries:array(raw.entries).map(receipt=>{
        if(receipt.group==='episodes')return episodeSurface(receipt.receipt,refs);
        if(receipt.group==='practices'){
          const reference=receipt.entry as BehaviorReference,item=record(reference.entry);
          const shown={...proseFields(item,['candidate','practice','topic','reason','revisitWhen']),status:reference.kind==='candidate'?'待自己考虑的经验候选':'自己已选择采用的做法',at:localAt(item.at,refs.timezone)};
          (refs.behaviors??=[]).push({reference,shown});return {...shown,sourceEvidence:array(receipt.sourceEvidence).map(entry=>passage(entry,refs))};
        }
        const item=record(receipt.entry),isThread=receipt.group==='threads';
        const shown={...proseFields(item,isThread?['topic','relatedSubject','currentChoice','nextCondition','why','lastOutcome']:['subject','topic','fact','reason']),
          ...(!isThread&&item.agreement?{agreement:item.agreement==='nickname'?'关于称呼的共同约定':'关于关系的共同约定'}:{}),
          status:isThread?THREAD_STATUS_LABELS[item.status as keyof typeof THREAD_STATUS_LABELS]:COMMON_GROUND_LABELS[item.status as keyof typeof COMMON_GROUND_LABELS],at:localAt(item.at,refs.timezone)};
        (refs.continuity??=[]).push({group:receipt.group,entry:item as ThreadView|CommonGroundView,shown});
        return {...shown,sourceEvidence:array(receipt.sourceEvidence).map(entry=>passage(entry,refs))};
      }),...pick(raw,['nextPartOffset']),note:'这些是已发生的相处和先前的选择；没有新反馈不代表问题已解决或对方已同意。回想不代表又经历一次。'};break;
    }
    case 'recall_relationships':{
      out.output={...pick(raw,['total','hasMore','nextOffset']),...previewState(raw),entries:array(raw.entries).map(item=>relationshipPassage(item,refs)),note:'这些是相处时的主观看法；旧看法保留当时理解，不代表现在仍这样认为。回想不是新的外部反馈。'};break;
    }
    case 'list_cognition':case 'search_cognition':case 'read_cognition':{
      registerCognition([...array(raw.parents),...array(raw.entries),...(raw.entry?[raw.entry]:[])],refs);
      out.output={...pick(raw,['hasMore','nextOffset','offset','originalChars','total']),...previewState(raw),...(Array.isArray(raw.entries)?{entries:raw.entries.map((item:any)=>cognitionSummary(item,refs))}:{}),
        ...(raw.entry?{entry:cognitionSummary(raw.entry,refs,true)}:{}),note:'这是我此前形成的自我认识；此刻只回想起这些内容。'};
      break;
    }
    case 'search_understandings':case 'read_understanding':{
      out.output={...pick(raw,['hasMore','nextOffset','offset','total','originalChars','sourceEvidenceOmitted']),...(Array.isArray(raw.entries)?{entries:raw.entries.map(item=>understandingPassage(item,refs))}:understandingPassage(raw,refs)),
        ...(Array.isArray(raw.sourceEvidence)?{sourceEvidence:raw.sourceEvidence.map(item=>passage(item,refs)),sourceEvidenceNote:understandingEvidenceNote(raw)}:{}),note:'这是我当时的理解与感受，不等于别人真实的动机。没想起具体缘由，不代表那件事没有发生；回想也不代表事情再次发生。'};
      if(tool==='search_understandings'&&raw.hasMore===true&&Number.isSafeInteger(raw.asOf)&&Number.isSafeInteger(raw.nextOffset)){
        refs.understandingSearches.push({...pick(source.args,['subject','kind','aspect','query','at']),asOf:raw.asOf,nextOffset:raw.nextOffset});out.output.canContinue=true;
      }break;
    }
    case 'search_experiences':case 'read_experience':{
      out.output={...pick(raw,['hasMore','nextOffset','offset','originalChars','total']),...previewState(raw),entries:array(raw.entries).map(item=>passage(item,refs)),note:'这是过去已知的经历，回想不代表它刚刚又发生了。'};
      if(tool==='search_experiences'&&typeof raw.nextCursor==='string'&&typeof source.args?.query==='string'){
        const args=source.args;refs.searches.push({query:args.query,...(typeof args.from==='string'?{from:args.from}:{}),...(typeof args.to==='string'?{to:args.to}:{}),cursor:raw.nextCursor});
        out.output.canContinue=true;
      }break;
    }
    case 'check_notifications':out.output={notifications:array(raw.notifications).map(item=>{const result=pick(item,['sender']);if(typeof result.sender==='string')result.sender=visiblePersonReference(result.sender);dateField(result,'receivedAt',record(item),refs.timezone);return result;}),...pick(raw,['unreadCount']),note:'只看到了通知列表，尚未打开消息正文。'};break;
    case 'read_messages':out.output={messages:receivedMessages(raw.messages,refs.timezone),...pick(raw,['remainingUnread']),note:'这是这次查看时的结果。正文已经由实际读到的对方原话呈现；不要把旧回执当作新消息再次回应，条数也不代表后来的状态。'};break;
    case 'configure_notifications':out.output={environment:environment(raw.environment)};break;
    case 'read_note':out.output={...pick(raw,['path','content']),...previewState(raw)};break;
    case 'write_note':out.output={...pick(raw,['path']),note:'内容已写入。'};break;
    case 'plan_browsing':out.output=pick(raw,['text']);break;
    case 'browse_topics':case 'fetch_page':case 'search_bilibili':case 'read_bilibili':out.output={...pick(raw,['url','text']),...previewState(raw)};dateField(out.output,'fetchedAt',raw,refs.timezone);break;
    case 'search_media':case 'search_stickers':case 'list_avatar_images':out.output={items:array(raw.items).map(item=>pick(item,['title','description','tags','favorite','understanding'])),...pick(raw,['note'])};break;
    case 'save_media':case 'send_media':case 'set_qq_avatar':out.output=pick(raw,['title','caption','description','favorite','note']);break;
    default:out.note='这次操作已完成。';
  }
  out.args=toolArgs(tool,source.args,refs);return out;
}
function safeMedia(value:unknown):unknown{
  if(Array.isArray(value))return value.map(safeMedia);if(typeof value==='string')return value;
  return pick(value,['type','mimeType','name','filename','url','caption','description','text','amount','currency']);
}
function reminder(value:unknown,zone:string):ObjectValue{
  const source=record(value),out={...pick(source,['status']),...proseFields(source,['requestText','deliveryText','reason'])};
  for(const key of ['createdAt','dueAt','expiresAt','deliveredAt'])dateField(out,key,source,zone);return out;
}
function triggerProjection(value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const source=record(value),body=record(source.body),out:ObjectValue={kind:source.kind,body:{}};
  dateField(out,'createdAt',source,refs.timezone);if(source.timing)out.timing=temporal(source.timing);
  switch(source.kind){
    case 'user_message':{
      out.body=pick(body,['text']);if(Array.isArray(body.receivedMessages))out.body.receivedMessages=receivedMessages(body.receivedMessages,refs.timezone);
      for(const key of ['attachments','media','platformEvent'])if(body[key]!==undefined)out.body[key]=safeMedia(body[key]);
      if(Array.isArray(body.reminderCancellationTargets))out.body.reminderCancellationTargets=body.reminderCancellationTargets.map((item:any)=>reminder(item,refs.timezone));
      else if(body.reminderCancellationTargets?.truncated)out.body.reminderCancellationTargets={truncated:true,items:array(body.reminderCancellationTargets.items).map((item:any)=>reminder(item,refs.timezone)),note:'只列出了一部分已选中的提醒，完整数量以汇总为准。'};
      if(body.reminderCancellationOverview){const overview=record(body.reminderCancellationOverview);out.body.reminderCancellationOverview={...pick(overview,['selectedCount']),statusCounts:pick(overview.statusCounts,['pending','delivered','cancelled','expired'])};}break;
    }
    case 'tool_result':out.body=toolResult(body,refs);break;
    case 'observation':out.body.observations=array(body.observations).map(item=>typeof item==='string'?{text:projectCharacterProse(item)}:{...proseFields(item,['text']),...pick(item,['sense'])});break;
    case 'notification':out.body={reason:'感到手机的提示音或震动；尚未查看发送者或消息正文。'};break;
    case 'dream':out.body={reason:'睡梦中的主观体验。'};break;
    case 'wake':{
      // A scheduler's "wake" is ordinarily an attention checkpoint, not a
      // biological awakening. Only the sleep runtime supplies this receipt.
      const fromRest=typeof body.restPeriodId==='string'&&typeof body.plannedWakeAt==='number'&&Number.isFinite(body.plannedWakeAt);
      // The runtime separately verifies the persisted opportunity and epoch.
      // Rebuild its motive here instead of exposing arbitrary host reason text.
      const browsing=typeof body.browsingReview==='number'&&Number.isFinite(body.browsingReview)&&body.browsingReview>0;
      out.body={reason:fromRest?'这次休息已结束；重新确认此刻的时间与环境，不补造睡眠期间经历。':browsing?BROWSING_OPPORTUNITY_REASON:'停下片刻，留意自己的想法与已经知道的事情。这是清醒时的自主思考，不表示刚睡醒。'};
      if(fromRest)dateField(out.body,'plannedWakeAt',body,refs.timezone);break;
    }
  }return out;
}
function experience(value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const source=record(value),details=record(source.details),out:ObjectValue={kind:source.kind};
  out.text=source.kind==='user_message'?String(source.text??''):projectCharacterProse(source.text);dateField(out,'at',source,refs.timezone);
  if(source.timing)out.timing=temporal(source.timing);
  const actor=refs.actors.find(item=>item.id===source.actorId);if(actor)out.actor=actor.name;
  switch(source.kind){
    case 'perception':out.details=pick(details,['sense']);for(const name of ['originalAt','receivedAt','readAt'])dateField(out.details,name,details,refs.timezone);break;
    case 'speech':{const target=details.to==='user'?'user':refs.actors.find(item=>item.id===details.to)?.name;if(target)out.to=target;if(target==='user')out.speechDelivered=details.disposition==='stored';break;}
    case 'tool_request':out.text='准备进行一次操作。';out.details={tool:details.tool,args:toolArgs(details.tool,details.args,refs)};break;
    case 'tool_result':out.text='一次操作的结果。';out.details=toolResult(details,refs);break;
    case 'embodied':out.details={...pick(details,['mode']),note:details.disposition==='attempt'?'开始尝试这件事，外界后果还须实际感知。':'自身动作的描述，不证明外界结果或别人如何反应。'};{const target=refs.actors.find(item=>item.id===details.targetId);if(target)out.details.target=target.name;}break;
    case 'user_message':for(const name of ['attachments','media','platformEvent'])if(details[name]!==undefined)out[name]=safeMedia(details[name]);break;
    case 'delivery':out.text='一条消息已发送。';break;
    case 'reminder':out.details=pick(details,['operation']);break;
  }return out;
}
export function projectCharacterConversation(value:unknown,timezone:string):ObjectValue{
  const source=record(value),episode=record(source.episode),out:ObjectValue={...pick(source,['preferredScope','newerInputCount'])};
  out.episode=source.episode?{...pick(episode,['status','reflectionScope','waitingFor']),...proseFields(episode,['focus','draft']),openPoints:strings(episode.openPoints).map(projectCharacterProse)}:null;
  out.newerInputs=array(source.newerInputs).map(item=>{const row=pick(item,['text']);dateField(row,'at',record(item),timezone);return row;});return out;
}
export function projectCharacterInput(data:Record<string,any>,timezone:string):{input:Record<string,any>;references:CharacterSurfaceReferences}{
  const references:CharacterSurfaceReferences={cognition:[],experiences:[],actors:[],intentions:[],sources:[],searches:[],understandings:[],understandingSearches:[],memoryTopics:[],timezone};
  const refs=references;
  for(const memory of [...array(data.memories),...['core','recent','long'].flatMap(key=>array(data.memoryContext?.[key]))]){
    if(typeof memory.key==='string'&&typeof memory.topic==='string'&&typeof memory.kind==='string')refs.memoryTopics.push({key:memory.key,topic:projectCharacterProse(memory.topic),kind:memory.kind});
  }
  const cast=array(data.cast).filter(item=>typeof item?.id==='string'&&typeof item?.name==='string');
  refs.actors=cast.map(item=>{const name=projectCharacterProse(item.name),description=projectCharacterProse(item.description).trim(),duplicate=cast.some(other=>other.id!==item.id&&projectCharacterProse(other.name)===name);
    const reserved=['user','character','用户',CONVERSATION_PERSON].includes(name);
    return{id:item.id,name:(duplicate||reserved)&&description?`${name}（${description}）`:reserved?`叫作「${name}」的人`:name};});
  registerCognition([...array(data.cognition?.resident),...array(data.cognition?.directory),...array(data.cognition?.relevant)],refs);
  // Gather only metadata actually returned by selected tool results, never unread bodies.
  const receipts=[...array(data.recentExperience).filter(item=>item.kind==='tool_result').map(item=>item.details),...(data.trigger?.kind==='tool_result'?[data.trigger.body]:[])];
  for(const receipt of receipts)if(receipt?.status==='succeeded'&&['list_cognition','search_cognition','read_cognition'].includes(receipt.tool))registerCognition([...array(receipt.output?.parents),...array(receipt.output?.entries),...(receipt.output?.entry?[receipt.output.entry]:[])],refs);
  const allowed=new Set(strings(data.intentionSourceIds));
  if(data.trigger?.kind==='user_message'&&allowed.has(`event:${data.trigger.id}`)&&array(data.trigger.body?.receivedMessages).length===0)refs.currentSingleInput=`event:${data.trigger.id}`;
  for(const entry of array(data.recentExperience))if(allowed.has(entry.id)&&['perception','user_message'].includes(entry.kind))refs.sources.push({id:entry.id,text:entry.kind==='user_message'?entry.text:projectCharacterProse(entry.text),at:localAt(entry.details?.receivedAt??entry.details?.originalAt??entry.at,timezone)});
  if(data.trigger?.kind==='user_message'&&allowed.has(`event:${data.trigger.id}`))refs.sources.push({id:`event:${data.trigger.id}`,text:String(data.trigger.body?.text??''),at:localAt(data.trigger.createdAt,timezone),trigger:true});
  for(const name of ['selfPlans','confirmedCommitments','unverifiedCommitments','closedIntentions'])for(const item of array(data.intentionContext?.[name]))if(typeof item.id==='string'&&typeof item.text==='string')refs.intentions.push({id:item.id,text:projectCharacterProse(item.text)});
  const input:ObjectValue={...pick(data,['localTime','sleeping']),time:timeProjection(data.time),rest:restProjection(data.rest,timezone),notificationEnvironment:environment(data.notificationEnvironment),
    persona:{...proseFields(data.persona,['name','identity','background']),...pick(data.persona,['timezone']),...previewState(record(data.persona))},state:{emotion:pick(data.state?.emotion,['valence','arousal','energy']),relationship:pick(data.state?.relationship,['trust','familiarity','affinity'])},
    mind:{...proseFields(data.mind,['focus','location']),intentions:strings(data.mind?.intentions).map(projectCharacterProse),drives:pick(data.mind?.drives,['curiosity','shareDesire','socialNeed']),...previewState(record(data.mind))},
    cast:cast.map(item=>({...proseFields(item,['description']),name:refs.actors.find(actor=>actor.id===item.id)!.name})),availableTools:strings(data.availableTools),
    recentExperience:array(data.recentExperience).map(item=>experience(item,refs)),recentMessages:array(data.recentMessages).map(item=>{const out=pick(item,['direction']);out.text=item.direction==='in'?String(item.text??''):projectCharacterProse(item.text);dateField(out,'at',item,timezone,'createdAt');if(item.timing)out.timing=temporal(item.timing);return out;}),
    memories:array(data.memories).map(item=>memoryItem(item,timezone)),reminders:array(data.reminders).map(item=>reminder(item,timezone))};
  if(data.connection)input.connection={...proseFields(data.connection,['wish','anticipation']),wantToKnow:strings(data.connection.wantToKnow).map(projectCharacterProse),wantToShare:strings(data.connection.wantToShare).map(projectCharacterProse)};
  if(data.counterpart){
    input.counterpart=projectCharacterProse(data.counterpart);
    for(const item of array(data.counterpartEvidence?.impressions)){
      const passage=item.latestPassage??item.latest;
      if(item.latestContent!=='not_loaded'&&typeof passage==='string'&&input.counterpart.includes(projectCharacterProse(passage)))understandingPassage({...item,text:passage,passage,at:item.latestAt},refs);
    }
  }
  if(data.relationshipStart)input.relationshipStart=proseFields(data.relationshipStart,['feeling','orientation','boundary']);
  if(typeof data.communicationStyle==='string')input.communicationStyle=projectCharacterProse(data.communicationStyle);
  if(data.intimacyStyle)input.intimacyStyle=proseFields(data.intimacyStyle,['approach','expression','uncertainty','conflict','repair']);
  for(const entry of input.recentExperience){
    if(['speech','user_message','perception'].includes(entry.kind)){
      const note=originalUtteranceDateNote(String(entry.text??''),entry.details?.receivedAt??entry.details?.originalAt??entry.at,input.time?.clock?.localDate);
      if(note)entry.temporalNote=note;
    }
  }
  for(const entry of input.recentMessages){const note=originalUtteranceDateNote(String(entry.text??''),entry.at,input.time?.clock?.localDate);if(note)entry.temporalNote=note;}
  for(const field of ['personality','values','desires'])if(Array.isArray(data.persona?.[field]))input.persona[field]=strings(data.persona[field]).map(projectCharacterProse);
  const affect=affectSurface(data.state?.affect,timezone);
  const cleanProse=(value:any):any=>typeof value==='string'?projectCharacterProse(value):Array.isArray(value)?value.map(cleanProse):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,cleanProse(v)])):value;
  if(affect){
    // A previous turn's speaking purpose is not a durable emotion or a standing
    // instruction. Keep it in the audit, not as this turn's default behavior.
    const {lastExpression:_previousExpression,...ongoingAffect}=affect;
    input.state.affect={...cleanProse(ongoingAffect),...pick(data.state?.affect,['omitted'])};
    for(const episode of array(input.state.affect.episodes))if(typeof episode.target==='string')episode.target=visiblePersonReference(episode.target);
  }
  if(data.pendingActions)input.pendingActions=array(data.pendingActions).map(item=>({...proseFields(item,['text','note']),startedAt:localAt(item.startedAt,timezone),
    ...(Array.isArray(item.feedback)?{feedback:item.feedback.map((entry:any)=>({...proseFields(entry,['text']),...pick(entry,['sense']),
      at:localAt(entry.at,timezone),acquiredAt:localAt(entry.acquiredAt,timezone)}))}:{}),
    ...(item.feedbackOmitted?{feedbackOmitted:true}:{})}));
  if(data.firstImpression)input.firstImpression=projectCharacterProse(data.firstImpression);
  if(data.attentionPlan)input.attentionPlan={...proseFields(data.attentionPlan,['activity']),
    backgroundConditions:strings(data.attentionPlan.backgroundConditions).map(projectCharacterProse),
    attendConditions:strings(data.attentionPlan.attendConditions).map(projectCharacterProse),...pick(data.attentionPlan,['reviewAfterMinutes'])};
  if(data.backgroundRecallNote)input.backgroundRecallNote=projectCharacterProse(data.backgroundRecallNote);
  if(data.workspaceBriefs)input.workspaceBriefs=array(data.workspaceBriefs).map(item=>({text:projectCharacterProse(item.text),from:localAt(item.fromAt,timezone),through:localAt(item.throughAt,timezone)}));
  if(data.episodeMemories)input.episodeMemories=array(data.episodeMemories).map(item=>episodeSurface(item.receipt,refs));
  if(data.cognitiveLoad)input.cognitiveLoad=projectCharacterProse(data.cognitiveLoad);
  if(array(data.understandingReview?.experiences).length)input.understandingReview={
    instruction:String(data.understandingReview.instruction??''),
    experiences:array(data.understandingReview.experiences).map(item=>pick(item,['text','at','source','excerpt','originalChars']))};
  if(data.understandings)input.understandings={subjects:array(data.understandings.subjects).map(item=>{
    if(item.latestPassage||!item.latestContent||item.latestContent==='complete')understandingPassage({...item,text:item.latestPassage??item.latest,passage:item.latestPassage??item.latest,at:item.latestAt},refs);
    return {...proseFields(item,['subject','aspect','latest']),...pick(item,['kind','latestContent']),
      ...(item.latestContent==='not_loaded'?{latestNote:'还没有把当时的想法完整回想起来，需要时再想想这个对象和那次经历，不凭零碎印象下结论。'}:item.latestContent==='conclusion'?{latestNote:'此刻先想起当时的这句结论；若要重新考虑，还可以回想当时的完整经过。'}:{}),
      latestAt:localAt(item.latestAt,timezone),recent:array(item.recent).map(entry=>{
      understandingPassage({...entry,subject:item.subject,kind:item.kind,aspect:item.aspect,passage:entry.text},refs);return{...proseFields(entry,['text','conclusion']),...pick(entry,['status']),revisionNote:understandingHistoryNote(entry),at:localAt(entry.at,timezone)};
    })};
  }),...pick(data.understandings,['omitted'])};
  if(data.relationships)input.relationships={entries:array(data.relationships.entries).map(item=>({...proseFields(item,['subject','domain','view','reason','expectation','limits']),aspect:RELATIONSHIP_ASPECT_LABELS[item.aspect as RelationshipAspect]??'其他方面',
    confidence:({tentative:'暂时的看法',supported:'已有经历支持',established:'较稳定的认识'} as Record<string,string>)[item.confidence]??'尚不确定',
    evidenceOverview:item.evidenceOverview?{supporting:array(item.evidenceOverview.supporting).map(e=>({...proseFields(e,['text']),...pick(e,['kind','excerpt']),at:localAt(e.at,timezone)})),counterexamples:array(item.evidenceOverview.counterexamples).map(e=>({...proseFields(e,['text']),...pick(e,['kind','excerpt']),at:localAt(e.at,timezone)})),...pick(item.evidenceOverview,['omitted'])}:undefined,
    basis:({experience:'新的经历',reflection:'重新理解旧事',correction:'纠正先前的看法'} as Record<string,string>)[item.basis]??'此前认识',at:localAt(item.at,timezone)})),...pick(data.relationships,['omitted'])};
  if(data.experienceThreads)input.experienceThreads={entries:array(data.experienceThreads.entries).map(item=>({
    ...proseFields(item,['topic','relatedSubject','currentChoice','nextCondition','why','lastOutcome']),
    kind:item.kind==='concern'?'还挂在心上的事':'自己在做的事',status:THREAD_STATUS_LABELS[item.status as keyof typeof THREAD_STATUS_LABELS]??'尚未确认',at:localAt(item.at,timezone)})),...pick(data.experienceThreads,['omitted'])};
  if(data.commonGround)input.commonGround={entries:array(data.commonGround.entries).map(item=>({...proseFields(item,['subject','topic','fact','reason']),...(item.agreement?{agreement:item.agreement==='nickname'?'关于称呼的共同约定':'关于关系的共同约定'}:{}),status:COMMON_GROUND_LABELS[item.status as keyof typeof COMMON_GROUND_LABELS]??'尚未确认',at:localAt(item.at,timezone)})),...pick(data.commonGround,['omitted'])};
  if(data.phoneAttention)input.phoneAttention={mode:data.phoneAttention.mode==='focused'?'正在专注于手头的事，尚未打开新消息':'可以留意交流',...proseFields(data.phoneAttention,['activity']),...pick(data.phoneAttention,['remainingMinutes']),until:localAt(data.phoneAttention.until,timezone),endedAt:localAt(data.phoneAttention.endedAt,timezone)};
  if(data.behaviorContinuity){const behavior=data.behaviorContinuity;
    const practice=(item:ObjectValue,kind:'candidate'|'practice')=>{
      const shown={...proseFields(item,kind==='candidate'?['candidate','topic','reason']:['practice','topic','reason','revisitWhen']),at:localAt(item.at,timezone)};
      const fields=kind==='candidate'?['candidate','topic','reason','at']:['practice','topic','reason','revisitWhen','at'];
      for(const reference of array(data.behaviorReferences) as BehaviorReference[])
        if(reference.kind===kind&&fields.every(key=>(reference.entry as ObjectValue)[key]===item[key]))(refs.behaviors??=[]).push({reference,shown});
      return shown;
    };
    input.behaviorContinuity={
    ...(behavior.choice?{choice:{...proseFields(behavior.choice,['chooses','revisitWhen']),wants:strings(behavior.choice.wants).map(projectCharacterProse),concerns:strings(behavior.choice.concerns).map(projectCharacterProse),at:localAt(behavior.choice.at,timezone)}}:{}),
    practiceCandidates:array(behavior.practiceCandidates).map(item=>practice(item,'candidate')),
    adoptedPractices:array(behavior.adoptedPractices).map(item=>practice(item,'practice'))};}
  // The old three scalars remain compatible historical data. Once a specific
  // judgment exists it is the role's reference; do not present two authorities.
  if(input.relationships?.entries.length)delete input.state.relationship;
  // Trigger comes after historical receipts so continuing a search resolves its latest visible page.
  input.trigger=triggerProjection(data.trigger,refs);
  if(data.cognition)input.cognition={...pick(data.cognition,['mode']),resident:array(data.cognition.resident).map(item=>cognitionSummary(item,refs)),directory:array(data.cognition.directory).map(item=>cognitionSummary(item,refs)),relevant:array(data.cognition.relevant).map(item=>cognitionSummary(item,refs,true))};
  if(data.memoryContext){const memory=data.memoryContext;input.memoryContext={};for(const key of ['core','recent','long','index'])input.memoryContext[key]=array(memory[key]).map(item=>memoryItem(item,timezone));input.memoryContext.topics=array(memory.topics).map(item=>({...proseFields(item,['topic']),recallCues:strings(item.recallCues).map(projectCharacterProse),temporalNotes:strings(item.temporalNotes).map(projectCharacterProse)}));}
  if(data.intentionContext){input.intentionContext={};for(const name of ['selfPlans','confirmedCommitments','unverifiedCommitments','closedIntentions'])input.intentionContext[name]=array(data.intentionContext[name]).map(item=>({text:projectCharacterProse(item.text),...pick(item,['kind','status','localDate','evidenceKind']),...proseFields(item,['note','lifecycleReason']),...(typeof item.lifecycleAt==='number'?{lifecycleAt:localAt(item.lifecycleAt,timezone)}:{}),sourceTimes:strings(item.sourceTimes),evidence:array(item.evidence).map(e=>({...pick(e,['kind']),text:projectCharacterProse(e.text)}))}));}
  if(data.reminderRequest){input.reminderRequest={...pick(data.reminderRequest,['kind','scope','delaySeconds']),...proseFields(data.reminderRequest,['requestText','deliveryText','reason'])};dateField(input.reminderRequest,'dueAt',data.reminderRequest,timezone);}
  if(data.reminderOverview)input.reminderOverview=pick(data.reminderOverview,['pendingCount']);
  if(data.contextWindow)input.contextWindow={note:'这里的回忆是有限的；未列出不证明事情发生过或没发生过。具体旧事只依据已展开或实际回想所得；这次脑中补出的画面不是旧记忆，缺细节时先回想或请对方补充。'};
  return {input,references};
}
function requiredText(value:unknown,label:string):string{if(typeof value!=='string'||!value.trim())throw new Error(`${label}需要提供已看到的名称或原文。`);return value.trim();}
function choose<T extends {id:string}>(items:T[],label:string):T{
  const unique=[...new Map(items.map(item=>[item.id,item])).values()];if(unique.length!==1)throw new Error(unique.length?`${label}存在重名或重复原文，请补充已知的主题或时间，不能猜测。`:`${label}不在本轮已经看到的内容中，请先查找。`);return unique[0];
}
function dateArgument(value:unknown,zone:string):string{
  const text=requiredText(value,'时间');if(/^\d{1,15}$/.test(text)&&Number.isSafeInteger(Number(text)))return text;
  const match=/^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d))?)?$/.exec(text);
  if(!match)throw new Error('时间请使用当地的 YYYY-MM-DD HH:mm:ss。');
  const canonical=`${match[1]}-${match[2]}-${match[3]} ${match[4]??'00'}:${match[5]??'00'}:${match[6]??'00'}`;
  let at=Date.parse(canonical.replace(' ','T')+'Z');
  for(let i=0;i<3;i++){const local=localAt(at,zone);if(!local)break;const correction=Date.parse(canonical.replace(' ','T')+'Z')-Date.parse(local.replace(' ','T')+'Z');at+=correction;if(!correction)break;}
  if(localAt(at,zone)!==canonical)throw new Error('该当地时间无效，请核对日期与时间。');return String(at);
}
function translateToolArgs(tool:string,value:unknown,refs:CharacterSurfaceReferences):ObjectValue{
  const args={...record(value)};
  if(['list_cognition','search_cognition','read_cognition'].includes(tool)){
    if('id'in args||'parentId'in args)throw new Error('回想自我认识请使用已看到的标题和主题。');
    if(tool==='read_cognition'){
      const title=requiredText(args.title,'认识标题'),topic=args.topic===undefined?undefined:requiredText(args.topic,'所属主题');
      args.id=choose(refs.cognition.filter(item=>item.title===title&&(!topic||item.topic===topic)),'认识标题').id;delete args.title;delete args.topic;
    }else if(args.topic!==undefined){args.parentId=choose(refs.cognition.filter(item=>item.title===requiredText(args.topic,'主题')),'主题').id;delete args.topic;}
  }else if(['search_understandings','read_understanding'].includes(tool)){
    if('asOf'in args)throw new Error('继续理解回想请使用 continue，而不是内部时间边界。');
    const requestedSubject=args.subject===undefined?undefined:requiredText(args.subject,'理解对象');
    const matching=refs.understandings.filter(item=>(requestedSubject===undefined||samePersonReference(item.shownSubject,requestedSubject))&&(!args.kind||item.kind===args.kind)&&(args.aspect===undefined||item.aspect===args.aspect)
      &&(args.at===undefined||item.shownAt===args.at||String(item.at)===args.at)
      &&(args.passage===undefined||item.shownPassage.trim()===requiredText(args.passage,'理解片段')));
    if(tool==='read_understanding'&&(args.at!==undefined||args.passage!==undefined)){
      const unique=[...new Map(matching.map(item=>[JSON.stringify([item.subject,item.kind,item.aspect,item.at,item.passage]),item])).values()];
      // Multiple aliases for the same unambiguous timestamp are equivalent only
      // when a passage was not requested. Distinct same-time passages stay ambiguous.
      const candidates=args.passage===undefined?[...new Map(unique.map(item=>[JSON.stringify([item.subject,item.kind,item.aspect,item.at,item.entryPassage]),item])).values()]:unique;
      if(candidates.length!==1)throw new Error(candidates.length?'这段理解存在重复，请补充已经看到的对象类型、时间和原文。':'这段理解不在本轮已看到的片段中，请先查找。');
      const target=candidates[0];args.subject=target.subject;args.kind=target.kind;if(target.aspect)args.aspect=target.aspect;args.at=String(target.at);args.passage=target.passage;
    }else if(args.at!==undefined){
      const times=[...new Set(matching.map(item=>item.at))];args.at=times.length===1?String(times[0]):dateArgument(args.at,refs.timezone);
    }
    if(tool==='search_understandings'&&(args.continue!==undefined||Number(args.offset)>0)){
      if(args.continue!==undefined&&args.continue!=='true')throw new Error('继续理解搜索时 continue 只能填写字符串 true。');
      const previous=refs.understandingSearches.findLast(item=>item.subject===(typeof args.subject==='string'?storedPersonReference(args.subject):args.subject)&&item.kind===args.kind&&item.aspect===args.aspect&&item.query===args.query&&item.at===args.at);
      if(!previous)throw new Error('没有看到这次理解搜索的下一页，请重新查找。');
      if(args.offset!==undefined&&Number(args.offset)!==previous.nextOffset)throw new Error('请从已经看到的下一页继续回想。');
      args.asOf=String(previous.asOf);args.offset=String(previous.nextOffset);delete args.continue;
    }else if('continue'in args)throw new Error('continue 仅用于继续理解搜索。');
  }else if(tool==='read_experience'){
    if('id'in args)throw new Error('回想经历请引用已看到的片段原文。');
    const quoted=requiredText(args.passage,'经历片段'),at=args.at===undefined?undefined:requiredText(args.at,'经历时间');
    args.id=choose(refs.experiences.filter(item=>item.passage.trim()===quoted&&(!at||item.at===at)),'经历片段').id;delete args.passage;delete args.at;
  }else if(tool==='search_experiences'){
    if('cursor'in args)throw new Error('继续回想请使用 continue，而不是内部游标。');
    for(const key of ['from','to'])if(args[key]!==undefined)args[key]=dateArgument(args[key],refs.timezone);
    if(args.continue!==undefined){if(args.continue!=='true')throw new Error('继续同一次搜索时 continue 只能填写字符串 true。');
      const match=refs.searches.findLast(item=>item.query===args.query&&item.from===args.from&&item.to===args.to);if(!match)throw new Error('没有看到该搜索的下一页，请重新查找。');args.cursor=match.cursor;delete args.continue;}
  }
  if(['search_understandings','read_understanding','recall_relationships'].includes(tool)&&typeof args.subject==='string')args.subject=storedPersonReference(args.subject);
  if(tool==='recall_continuity'){
    if(typeof args.query==='string')args.query=storedPersonReference(args.query);
    if(args.kind==='episodes'&&args.title!==undefined){
      const title=requiredText(args.title,'经历主题'),time=requiredText(args.startedAt,'经历起始时间');
      const matching=(refs.episodes??[]).filter(item=>projectCharacterProse(item.entry.title)===title&&(localAt(item.entry.startedAt,refs.timezone)===time||String(item.entry.startedAt)===time));
      const unique=[...new Map(matching.map(item=>[item.key,item])).values()];
      if(unique.length!==1)throw new Error(unique.length?'同一时刻有多段经历，请缩小主题或按具体原话回想。':'这段经历尚未在本轮找到，请先回想主题，再展开具体经过。');
      args.title=unique[0]!.entry.title;args.startedAt=String(unique[0]!.entry.startedAt);
    }
  }
  return args;
}
/** Decode natural references once, before the existing canonical validator. */
export function translateCharacterModelTurn(value:unknown,refs:CharacterSurfaceReferences):unknown{
  if(!value||typeof value!=='object'||Array.isArray(value))return value;
  const turn=structuredClone(value) as ObjectValue;
  for(const update of array(turn.psychology?.practiceUpdates)){
    const matches=(refs.behaviors??[]).filter(item=>item.reference.kind==='candidate'&&item.shown.candidate===update.candidate
      &&(update.topic===undefined||item.shown.topic===update.topic));
    const unique=[...new Map(matches.map(item=>[item.reference.version,item])).values()];
    if(unique.length!==1)throw new Error(unique.length?'这段经验候选对应多份原文，请先按具体主题回想，不能猜测。':'经验候选不在本轮完整展开的内容中，请先回想。');
    const reference=unique[0]!.reference as Extract<BehaviorReference,{kind:'candidate'}>;
    update.candidate=reference.entry.candidate;
    if(update.topic!==undefined)update.topic=reference.entry.topic;
  }
  for(const item of array(turn.speech)){
    if(item?.to===CONVERSATION_PERSON)item.to='user';
    // With no other known interlocutor, this natural shorthand is unambiguous.
    // Once anyone else is present, require the explicit phone recipient or a
    // shown actor name; never route an ambiguous in-person reply to the phone.
    else if(item?.to==='对方'&&refs.actors.length===0)item.to='user';
    else if(item?.to!=='user')item.to=choose(refs.actors.filter(actor=>actor.name===item?.to),'说话对象').id;
  }
  // Restore the established host subject without renaming historical archives.
  // Free text, quotations and names mentioned in a story remain untouched.
  for(const key of ['understandings','relationships','commonGround'])for(const item of array(turn.psychology?.[key]))if(typeof item.subject==='string')item.subject=storedPersonReference(item.subject);
  for(const item of array(turn.psychology?.threads))if(typeof item.relatedSubject==='string')item.relatedSubject=storedPersonReference(item.relatedSubject);
  for(const item of array(turn.psychology?.affect?.episodes)){
    if(typeof item.target==='string')item.target=storedPersonReference(item.target);
    if(typeof item.continues?.target==='string')item.continues.target=storedPersonReference(item.continues.target);
  }
  for(const action of array(turn.actions)){
    if(action?.kind==='embodied'){
      if(action.targetId!==undefined&&action.targetId!==null&&action.targetId!=='')throw new Error('互动对象请填写 target 中已见到的名字。');
      if(action.target!==undefined){action.targetId=choose(refs.actors.filter(actor=>actor.name===action.target),'互动对象').id;delete action.target;}
    }
    if(action?.kind==='tool')action.args=translateToolArgs(action.tool,action.args,refs);
    if(action?.kind==='reminder'&&typeof action.expiresAt==='string')action.expiresAt=Number(dateArgument(action.expiresAt,refs.timezone));
  }
  for(const link of array(turn.psychology?.intentionLinks)){
    if(link.continues!==undefined)link.continues=choose(refs.intentions.filter(item=>item.text===link.continues),'原有打算').id;
    if(link.sourceIds!==undefined)throw new Error('确认新的约定请在 sources 引用已见到的外部原文。');
    if(link.sources!==undefined){if(!Array.isArray(link.sources))throw new Error('sources需要原文数组。');
      link.sourceIds=link.sources.map((value:unknown)=>{
        const quote=typeof value==='string'?value:record(value).text,at=typeof value==='string'?undefined:record(value).at;
        let matches=refs.sources.filter(item=>item.text===quote&&(at===undefined||item.at===at));
        if(!matches.length&&at===undefined&&link.kind==='self_plan'&&['当前对方消息','这条对方消息','对方的消息原文','当前用户消息','这条用户消息','用户的消息原文'].includes(quote)&&refs.currentSingleInput)matches=refs.sources.filter(item=>item.id===refs.currentSingleInput);
        const trigger=matches.find(item=>item.trigger);if(trigger&&matches.every(item=>item.at===trigger.at))matches=[trigger];
        return choose(matches,'约定来源').id;
      });delete link.sources;
    }
  }
  for(const memory of array(turn.psychology?.memories)){
    if(memory.key!==undefined)throw new Error('近期记忆请用 topic 表达自然主题。');
    if(memory.topic!==undefined){
      const topic=requiredText(memory.topic,'记忆主题');
      if(topic.length>120)throw new Error('记忆主题请简要概括，不超过120字。');
      const matches=[...new Set(refs.memoryTopics.filter(item=>item.topic===topic&&item.kind===memory.kind).map(item=>item.key))];
      if(matches.length>1)throw new Error('该记忆主题对应多项认识，请用更具体的主题。');
      memory.key=matches[0]??`topic:${createHash('sha256').update(JSON.stringify([memory.kind,topic])).digest('hex').slice(0,32)}`;delete memory.topic;
    }
  }
  return turn;
}
