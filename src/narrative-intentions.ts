import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import type { CharacterContext, CharacterTurn, NarrativeMind, NovelEntry } from './narrative-types.ts';
import type { MemoryEvidence, MemoryItem } from './memory-types.ts';
import { bounded, evidenceTerms, resolveMemoryEvidence, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { localMemoryTime, projectMemoryTime } from './memory-time.ts';
import { intentionSemanticObject, intentionStatements, readSemanticLinks, markSemanticDirty, semanticEnabled } from './semantic-store.ts';
import { prepareCharacterPrompt, type PreparedCharacterPrompt } from './character-narrative.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { unresolvedInterpretationRevisions } from './knowledge-revisions.ts';
import { validateNaturalEvidence, type NaturalEvidenceReference } from './subjective-evidence.ts';
import { bindSubjectiveEvidence, selectSubjectiveEvidence } from './character-evidence.ts';

export interface IntentionLink { text:string; continues?:string; sourceIds?:string[]; kind?:'self_plan'|'external_commitment' }
export type IntentionLifecycleAction='complete'|'cancel'|'supersede'|'reopen';
export interface IntentionChange { intention:string;action:IntentionLifecycleAction;reason:string;replacement?:string;evidence?:NaturalEvidenceReference[] }
export interface IntentionLifecycleEntry { action:IntentionLifecycleAction;reason:string;at:number;runId:string;sourceIds:string[];sourceVersions:Record<string,string>;replacementId?:string;replacementText?:string;selfInitiated?:boolean }
export interface IntentionSource { id:string;kind:'user_message'|'perception';at:number;text:string }
export interface IntentionView {
  id:string;text:string;kind:'self_plan'|'external_commitment';status:'self_plan'|'confirmed'|'past_due_unknown'|'needs_verification'|'completed'|'cancelled'|'superseded';
  originalAt:number;localDate:string|null;sourceIds:string[];sourceTimes:string[];
  evidenceKind:'external'|'self';evidence:Array<{id:string;kind:string;text:string}>;
  relativeDates:Record<string,string[]>;
  /** Topic hints only match an old reference; they never establish confirmation. */
  keywords:string[];note:string;
  lifecycleReason?:string;lifecycleAt?:number;replacementText?:string;
}
export interface NarrativeIntentionContext {
  selfPlans:IntentionView[];confirmedCommitments:IntentionView[];unverifiedCommitments:IntentionView[];
  entryReferences:Record<string,string[]>;omitted:{selfPlans:number;confirmedCommitments:number;unverifiedCommitments:number;entryReferences:number};
  semanticLinks?:Array<{text:string;targetId:string;relation:string;sourceIds:string[]}>;
  /** Closed items are explicitly historical; bounded separately from current plans. */
  closedIntentions?:IntentionView[];
  /** Host-only suppression of obsolete mind aliases; never a new role-visible fact. */
  retiredPlanTexts?:string[];
}
interface IntentionRecord { id:string;text:string;kind:'self_plan'|'external_commitment';sourceIds:string[];originalAt:number;createdAt:number;lastMentionedAt:number;aliases:string[];cutoff:number;runId?:string;parentId?:string;active?:boolean;lifecycleHistory?:IntentionLifecycleEntry[] }
const KEY='narrative_intention_records_v1';
const idFor=(value:string)=>`intention:${createHash('sha256').update(value).digest('hex').slice(0,20)}`;
const relative=/明天早上|明天上午|明天下午|明天晚上|明早|明晚|明天|今晚|今夜|今早|今天|后天/g;
const futureRelative=/明天|明早|明晚|后天/;
const absoluteDate=/\d{4}[-年/]\d{1,2}[-月/]\d{1,2}日?|\d{1,2}月\d{1,2}日/;
const datedClaim=(text:string)=>futureRelative.test(text)||absoluteDate.test(text);
const dependsOnExisting=/应付|攒精神|这次|原定|约好|还得|不能再拖|最后一步|按约|赴约/;
const reconsider=/核实|重新确认|问问|询问|联系|打电话|消息问|重新问|是否|还算|重约|重新约|先问/;
const hasExternalSchedule=(text:string)=>/约定|约好|约你|约明|约后|重新约|改约|邀|见面|等你|一起|这么定|方便[^。！？\n]{0,60}(?:过来|来|见|去)|有空[^。！？\n]{0,40}(?:过来|来|见)/.test(text)&&/明天|明早|明晚|今天|今晚|后天|\d{4}[-年/]|\d{1,2}月\d{1,2}日/.test(text);
const phraseKey=(phrase:string)=>/明/.test(phrase)?'next-day':/后天/.test(phrase)?'after-next-day':/今/.test(phrase)?'same-day':phrase;
const STOP=new Set(['明天','明早','早上','今天','今晚','晚上','现在','准备','打算','计划','事情','时候','一下','自己','继续','还是','再去','过去','可以','看看','需要','什么','用户','那边','这边','先把','过来','之后','之前','等到','对方']);
const tokens=(text:string)=>evidenceTerms(text.replace(relative,'').replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g,'')).filter(term=>!STOP.has(term)&&!/^\d|^[a-z_.-]+$/i.test(term));
const allViews=(context:NarrativeIntentionContext)=>[...context.unverifiedCommitments,...context.confirmedCommitments,...context.selfPlans];
const isClosed=(record:IntentionRecord)=>{const action=record.lifecycleHistory?.at(-1)?.action;return action!==undefined&&action!=='reopen';};
const sourceVersion=(item:MemoryEvidence)=>createHash('sha256').update(JSON.stringify([item.kind,item.at,item.text,item.sourceEventId,item.aliasOf??null])).digest('hex');
function matched(text:string,views:IntentionView[]):IntentionView|undefined {
  const terms=new Set(tokens(text));
  return views.map(view=>({view,hits:view.keywords.filter(term=>terms.has(term)||text.includes(term))})).filter(({hits})=>hits.length>=2||hits.some(term=>term.length>=4)||futureRelative.test(text)&&hits.length>=1).sort((a,b)=>b.hits.length-a.hits.length)[0]?.view;
}
function matchedInContext(text:string,context:NarrativeIntentionContext,views:IntentionView[]):IntentionView|undefined{
  const judgments=(context.semanticLinks??[]).filter(link=>link.text===text&&views.some(v=>v.id===link.targetId));
  const same=[...new Set(judgments.filter(link=>link.relation==='same').map(link=>link.targetId))];
  if(same.length===1)return views.find(v=>v.id===same[0]);
  if(same.length>1)return;
  const excluded=new Set(judgments.filter(link=>['different','reconsider'].includes(link.relation)).map(link=>link.targetId));
  return matched(text,views.filter(v=>!excluded.has(v.id)));
}
const day=(at:number,zone:string)=>localMemoryTime(at,zone).slice(0,10);
const tableExists=(store:Store,name:string)=>!!store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
function pseudo(text:string,at:number,sourceIds:string[]):MemoryItem{return{id:'time',key:'time',layer:'recent',kind:'experience',content:text,reason:'原始约定的时间核对',sourceIds,confidence:1,retention:'ongoing',validUntil:null,occurredAt:at,createdAt:at,updatedAt:at,revision:0,status:'active',ownerSet:!sourceIds.length};}
function source(store:Store,id:string,now:number,currentUserEventId?:string):MemoryEvidence|undefined{
  const value=resolveMemoryEvidence(store,id,now,currentUserEventId);if(!value||value.kind!=='perception')return value;
  const row=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(id) as {body:string}|undefined;
  const originalAt=row?JSON.parse(row.body).details?.originalAt:undefined;
  return Number.isSafeInteger(originalAt)&&originalAt>=0&&originalAt<=value.at?{...value,at:originalAt}:value;
}
function viewOf(store:Store,record:IntentionRecord,now:number,currentUserEventId?:string,includeClosed=false):IntentionView|undefined {
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  if(record.cutoff!==cutoff||record.originalAt>now||(!includeClosed&&isClosed(record))||(record.active===false&&!isClosed(record)))return;
  // Losing the evidence of a later closure must not revive its superseded plan.
  for(const change of record.lifecycleHistory??[]){
    if(change.at>now)return;
    if(change.sourceIds.some(id=>{const item=resolveFullMemoryEvidence(store,id,now,currentUserEventId);return !item||!sourceAllowsAutomaticRecall(store,id,now)||sourceVersion(item)!==change.sourceVersions[id];}))return;
  }
  if(record.sourceIds.some(id=>!sourceAllowsAutomaticRecall(store,id,now)))return;
  const originals=record.sourceIds.map(id=>source(store,id,now,currentUserEventId));
  if(originals.some(item=>!item))return;
  const visible=originals.filter((item):item is MemoryEvidence=>!!item);
  const external=visible.filter(item=>['perception','user_message'].includes(item.kind));
  const selected=record.kind==='external_commitment'?external:visible;
  if(record.kind==='external_commitment'&&!selected.length)return;
  const zone=store.persona.timezone;
  // The source's own words determine its date. A later paraphrase (including a
  // wrongly written absolute date in a summary) cannot supply a new deadline.
  const timeFragments=selected.flatMap(item=>{
    const renewed=item.text.split(/[，,。！？；\n]/).filter(part=>/重新约|重新安排|改约|新约定/.test(part)&&/明天|明早|明晚|今天|今晚|后天|\d{4}[-年/]/.test(part));
    return renewed.length?renewed.map(text=>({...item,text})): [item];
  });
  const timed=timeFragments.map(item=>projectMemoryTime(pseudo(item.text,item.at,[item.id]),[item],now,zone));
  const dates=[...new Set(timed.flatMap(item=>item.temporal?.references.flatMap(ref=>ref.date?[ref.date]:[])??[]))].sort();
  const localDate=dates.length===1?dates[0]:null;
  const isPast=dates.length>0&&dates.every(date=>date<day(now,zone));
  const supported=!!record.runId||selected.some(item=>hasExternalSchedule(item.text));
  // A correction of somebody's kindness is not a cancellation of every promise
  // mentioned in the same experience. Bind the superseded memory itself, or an
  // exact old judgment about this particular agreement; no topic similarity.
  const normalize=(text:string)=>text.normalize('NFKC').replace(/[\s\p{P}]/gu,'');
  const revised=record.kind==='external_commitment'&&unresolvedInterpretationRevisions(store,record.sourceIds,record.createdAt,now).some(change=>{
    if(change.kind==='memory'&&record.id===idFor(`memory:${change.subject}`))return true;
    const previous=normalize(change.previousText),claim=normalize(record.text);
    return previous.length>=8&&claim.length>=8&&(previous.includes(claim)||claim.includes(previous));
  });
  const status=record.kind==='self_plan'?'self_plan':revised||!supported?'needs_verification':isPast?'past_due_unknown':localDate?'confirmed':'needs_verification';
  const originalAt=selected.length?Math.max(...selected.map(item=>item.at)):record.originalAt;
  const relativeDates:Record<string,string[]>={};for(const item of timed)for(const ref of item.temporal?.references??[])if(ref.date&&/明|今|后天/.test(ref.phrase)){const key=phraseKey(ref.phrase);relativeDates[key]=[...new Set([...(relativeDates[key]??[]),ref.date])];}
  const text=record.kind==='external_commitment'&&timed.length?timed.at(-1)!.content:record.text;
  const combined=[record.text,...record.aliases,...selected.map(item=>item.text)];
  const counts=new Map<string,number>();for(const value of combined)for(const term of new Set(tokens(value)))counts.set(term,(counts.get(term)??0)+1);
  // A low-frequency short alias in the stored summary (e.g. “对色”) must not
  // disappear behind frequent filler words from several long source excerpts.
  const keywords=[...new Set([...tokens(record.text),...[...counts].sort((a,b)=>b[1]-a[1]||b[0].length-a[0].length).map(([term])=>term)])].slice(0,256);
  const lifecycle=record.lifecycleHistory?.at(-1),closed=isClosed(record);
  return{id:record.id,text:text.slice(0,800),kind:record.kind,status:closed?lifecycle!.action==='complete'?'completed':lifecycle!.action==='cancel'?'cancelled':'superseded':status,originalAt,localDate,sourceIds:[...new Set([...selected.map(item=>item.id),...(record.lifecycleHistory??[]).flatMap(item=>item.sourceIds)])],sourceTimes:[...new Set(selected.map(item=>localMemoryTime(item.at,zone)))].slice(0,6),evidenceKind:record.kind==='external_commitment'?'external':'self',evidence:selected.slice(0,3).map(item=>({id:item.id,kind:item.kind,text:item.text.slice(0,200)})),keywords,relativeDates,
    ...(lifecycle?{lifecycleReason:lifecycle.reason,lifecycleAt:lifecycle.at,...(lifecycle.replacementText?{replacementText:lifecycle.replacementText}:{})}:{}),
    note:closed?lifecycle!.selfInitiated&&record.kind==='external_commitment'?'这是我单方放下原打算，不表示已告知对方或对方同意；仍需自行决定如何解释与善后。':`这项${record.kind==='self_plan'?'打算':'约定'}已经${lifecycle!.action==='complete'?'完成':lifecycle!.action==='cancel'?'取消':'由另一项安排替代'}，只作为历史回顾，不再视为当前待办。`:revised?'关于这项约定，后来有了明确的更正；原先的日期和说法只用于回顾，是否仍然约好需要重新确认。':status==='past_due_unknown'?'原约定日期已过，结果未知；角色之后反复想起、转述或换措辞不表示对方重新约定。':status==='confirmed'?'日期来自实际收到的外部信息；角色复述不会刷新此日期。':record.kind==='self_plan'?'这是角色自己的选择，不代表用户或NPC已经答应。':'缺少可唯一确定的约定时间或当前确认，不能当作新约定。'};
}
function records(store:Store,now:number,currentUserEventId?:string):IntentionRecord[] {
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  const saved=(store.get<IntentionRecord[]>(KEY)??[]).filter(item=>item.cutoff===cutoff);
  const byId=new Map(saved.map(item=>[item.id,item]));
  if(tableExists(store,'memory_items'))for(const row of store.db.prepare("SELECT body FROM memory_items WHERE status='active' AND retention IN ('ongoing','dated')").all() as {body:string}[]){
    const memory=JSON.parse(row.body) as MemoryItem;
    if(memory.occurredAt>now)continue;
    if(memory.kind!=='experience')continue;
    if(memory.retention!=='ongoing'&&!/约|计划|安排|未完成|待核实|结果未知/.test(memory.content))continue;
    const cited=memory.sourceIds.map(id=>source(store,id,now,currentUserEventId));
    if(!cited.length||cited.some(item=>!item))continue;
    const external=cited.filter((item):item is MemoryEvidence=>!!item&&['perception','user_message'].includes(item.kind));
    if(!external.some(item=>hasExternalSchedule(item.text)))continue;
    const id=idFor(`memory:${memory.key}`);if(byId.has(id))continue;
    // Character paraphrases provide vocabulary such as a short nickname for an
    // appointment, but never its occurrence/confirmation time.
    byId.set(id,{id,text:memory.content,kind:'external_commitment',sourceIds:external.map(item=>item.id),originalAt:Math.max(...external.map(item=>item.at)),createdAt:memory.createdAt,lastMentionedAt:memory.updatedAt,aliases:[memory.content,...cited.filter(item=>item&&!['perception','user_message'].includes(item.kind)).map(item=>item!.text.slice(0,1200))].slice(0,8),cutoff});
  }
  return [...byId.values()];
}

/** Only actual input from this captured turn can establish a renewed agreement. */
export function allowedIntentionSources(context:CharacterContext,suppliedSourceIds:readonly string[]=prepareCharacterPrompt(context).sourceIds):Map<string,IntentionSource>{
  const sources=new Map<string,IntentionSource>();
  const supplied=new Set(suppliedSourceIds);
  for(const entry of context.narrative.recentExperience)if(supplied.has(entry.id)&&entry.at<=context.now&&entry.knownBy.includes('character')&&['user_message','perception'].includes(entry.kind))sources.set(entry.id,{id:entry.id,kind:entry.kind as IntentionSource['kind'],at:typeof entry.details?.receivedAt==='number'?entry.details.receivedAt:typeof entry.details?.originalAt==='number'?entry.details.originalAt:entry.at,text:entry.text});
  if(context.trigger.kind==='user_message'&&supplied.has(`event:${context.trigger.id}`))sources.set(`event:${context.trigger.id}`,{id:`event:${context.trigger.id}`,kind:'user_message',at:context.trigger.createdAt,text:String(context.trigger.body.text??'')});
  return sources;
}
export function validateIntentionLinks(psychology:CharacterTurn['psychology'],context:CharacterContext,prepared?:PreparedCharacterPrompt):IntentionLink[]|undefined{
  if(psychology.intentionLinks===undefined)return;
  if(!Array.isArray(psychology.intentionLinks)||psychology.intentionLinks.length>12)throw new Error('intentionLinks must contain at most 12 items');
  // The pure preparation path is shared by providers, kernel revalidation and
  // transactional commit. Records removed to fit the prompt are not evidence
  // this turn, even when their IDs remain in historical navigation elsewhere.
  const visible=prepared??prepareCharacterPrompt(context);
  const allowed=allowedIntentionSources(context,visible.sourceIds),known=new Set(visible.intentionIds),seen=new Set<string>();
  for(const link of psychology.intentionLinks){
    if(!link||typeof link!=='object'||Array.isArray(link)||Object.keys(link).some(key=>!['text','continues','sourceIds','kind'].includes(key))||typeof link.text!=='string'||!link.text.trim()||link.text.length>1000||seen.has(link.text)||!(psychology.intentions??[]).includes(link.text)&&psychology.focus!==link.text)throw new Error('intentionLinks.text must uniquely match a supplied intention or focus');
    seen.add(link.text);
    if(link.continues!==undefined&&(typeof link.continues!=='string'||!known.has(link.continues)))throw new Error('intentionLinks.continues must reference an existing supplied intention');
    if(link.continues&&(context.narrative.intentionContext?.closedIntentions??[]).some(item=>item.id===link.continues))throw new Error('已结束的事项不能通过延续悄悄恢复，请明确重新打开');
    if(link.kind!==undefined&&!['self_plan','external_commitment'].includes(link.kind))throw new Error('Invalid intentionLinks.kind');
    if(link.sourceIds!==undefined&&(!Array.isArray(link.sourceIds)||link.sourceIds.length>6||new Set(link.sourceIds).size!==link.sourceIds.length||link.sourceIds.some(id=>typeof id!=='string'||!allowed.has(id))))throw new Error('intentionLinks.sourceIds require currently supplied user or perception evidence, not character restatements');
    if(link.kind==='external_commitment'&&!link.continues&&!link.sourceIds?.length)throw new Error('A new external commitment requires actual external evidence');
  }
  return psychology.intentionLinks;
}

function targetReference(text:string,prepared:PreparedCharacterPrompt):string {
  const matches=[...new Set(prepared.references.intentions.filter(item=>item.text===text).map(item=>item.id))];
  if(matches.length!==1)throw new Error('事项变化须逐字引用本轮已展开且唯一的打算，未展开或重名时不能猜测');
  return matches[0]!;
}
function contextViews(context:CharacterContext):IntentionView[]{const intentions=context.narrative.intentionContext;return intentions?[...allViews(intentions),...(intentions.closedIntentions??[])]:[];}
/** Model references remain natural text. Stable identities are resolved only on the host. */
export function validateIntentionChanges(value:unknown,context:CharacterContext,prepared?:PreparedCharacterPrompt):IntentionChange[]|undefined {
  if(value===undefined)return;
  if(!Array.isArray(value)||value.length>8)throw new Error('intentionChanges 最多包含8项真实变化');
  const visible=prepared??prepareCharacterPrompt(context),seen=new Set<string>();
  return value.map(raw=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(key=>!['intention','action','reason','replacement','evidence'].includes(key)))throw new Error('事项变化字段无效');
    const row=raw as Record<string,unknown>;
    for(const key of ['intention','reason'] as const)if(typeof row[key]!=='string'||!row[key].trim()||row[key].length>1200)throw new Error('事项变化需要原有打算与具体原因');
    if(!['complete','cancel','supersede','reopen'].includes(String(row.action)))throw new Error('事项变化只允许完成、取消、替代或重新打开');
    const id=targetReference(row.intention as string,visible),current=contextViews(context).find(item=>item.id===id);
    if(!current||seen.has(id))throw new Error('同一事项不能重复或跨越本轮可见范围修改');seen.add(id);
    const closed=['completed','cancelled','superseded'].includes(current.status);
    if(row.action==='reopen'?!closed:closed)throw new Error(row.action==='reopen'?'只能重新打开已结束的事项':'已结束事项须先明确重新打开，不能再次结束');
    if(row.action==='supersede'){
      if(typeof row.replacement!=='string'||!row.replacement.trim())throw new Error('替代须引用本轮已展开的另一项当前打算');
      const replacementId=targetReference(row.replacement,visible),replacement=contextViews(context).find(item=>item.id===replacementId);
      if(replacementId===id||!replacement||['completed','cancelled','superseded'].includes(replacement.status))throw new Error('替代对象须为另一项仍有效的打算');
      if(current.kind==='external_commitment'&&replacement.kind!=='external_commitment')throw new Error('自己的执行方案不能直接替代对人的约定；请分别处理计划与承诺');
    }else if(row.replacement!==undefined)throw new Error('只有替代事项时才填写 replacement');
    const evidence=validateNaturalEvidence(row.evidence,'事项变化依据');selectSubjectiveEvidence(visible.evidence,evidence);
    if((row.action==='complete'||row.action==='supersede'&&current.kind==='external_commitment')&&!evidence?.length)throw new Error('完成或变更外部约定须引用实际获得的结果或确认');
    return {intention:row.intention as string,action:row.action as IntentionLifecycleAction,reason:(row.reason as string).trim(),...(row.replacement?{replacement:row.replacement as string}:{}),...(evidence?{evidence}:{})};
  });
}

function actualCompletion(store:Store,item:MemoryEvidence,kind:IntentionRecord['kind']):boolean {
  if(['perception','observation'].includes(item.kind))return true;
  if(item.kind==='user_message')return kind==='external_commitment';
  // Even explicitly "direct" free-form bodily prose is authored by the role;
  // it cannot certify environmental success or a completed external task.
  if(item.kind!=='tool_result')return false;
  const row=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(item.id) as {body:string}|undefined;
  const details=row?(JSON.parse(row.body) as NovelEntry).details:undefined;
  return ['succeeded','completed','success'].includes(String(details?.status));
}
function applyIntentionChanges(store:Store,changes:IntentionChange[],context:CharacterContext,prepared:PreparedCharacterPrompt,recordsById:Map<string,IntentionRecord>,runId:string,at:number):void {
  if(!changes.length)return;
  const run=store.db.prepare('SELECT event_id,state_version,status,purpose,started_at,finished_at FROM runs WHERE id=?').get(runId) as {event_id:string;state_version:number;status:string;purpose:string;started_at:number;finished_at:number|null}|undefined;
  if(!run||run.event_id!==context.trigger.id||run.state_version!==context.state.version||run.purpose!=='character'||!['running','completed'].includes(run.status)||run.started_at>at||(run.finished_at!==null&&run.finished_at>at))throw new Error('事项生命周期只能在原角色回合的有效提交中改变');
  const currentUserEventId=context.trigger.kind==='user_message'?((context.trigger.body.readBatchEventIds as string[]|undefined)?.at(-1)??context.trigger.id):undefined;
  const seenTargets=new Set(changes.map(change=>targetReference(change.intention,prepared)));
  for(const change of changes){
    const id=targetReference(change.intention,prepared),shown=contextViews(context).find(item=>item.id===id)!;
    let record=recordsById.get(id);
    if(!record&&shown.kind==='self_plan')record={id,text:shown.text,kind:'self_plan',sourceIds:[],originalAt:shown.originalAt,createdAt:shown.originalAt,lastMentionedAt:shown.originalAt,aliases:[],cutoff:store.get<number>('narrative_context_cutoff')??0};
    if(!record)throw new Error('原事项已不可用，请重新查看当前打算');
    const repeated=record.lifecycleHistory?.find(item=>item.runId===runId&&item.action===change.action&&item.reason===change.reason);
    if(repeated)continue;
    const current=viewOf(store,record,at,currentUserEventId,true);
    if(!current||current.status!==shown.status||current.lifecycleAt!==shown.lifecycleAt||record.lastMentionedAt>context.now)throw new Error('事项在思考期间已变化或不可回想，不能提交旧选择');
    const bound=change.evidence?.length?bindSubjectiveEvidence(store,prepared.evidence,change.evidence,at,{currentUserEventId}):{sourceIds:[]};
    const evidence=bound.sourceIds.map(sourceId=>resolveFullMemoryEvidence(store,sourceId,at,currentUserEventId));
    if(evidence.some(item=>!item))throw new Error('事项变化的依据已不可见');
    const latest=record.lifecycleHistory?.at(-1)?.at??record.createdAt;
    const knownOccurrences=new Set(record.sourceIds.map(sourceId=>resolveFullMemoryEvidence(store,sourceId,at,currentUserEventId)).filter(Boolean).map(item=>item!.sourceEventId||item!.id));
    if(change.action==='complete'&&!evidence.some(item=>item&&actualCompletion(store,item,record!.kind)&&(item.acquiredAt??item.at)>=latest&&!knownOccurrences.has(item.sourceEventId||item.id)))throw new Error('完成事项需要实际感知的新结果或成功回执；原约定、想法、尝试、梦与自己的声称不算完成');
    let replacementId:string|undefined;
    if(change.replacement){
      replacementId=targetReference(change.replacement,prepared);
      if(seenTargets.has(replacementId))throw new Error('同轮被关闭或重开的事项不能同时作为替代方案');
      const replacement=contextViews(context).find(item=>item.id===replacementId)!;
      const actual=recordsById.get(replacementId);
      const actualView=actual?viewOf(store,actual,at,currentUserEventId):undefined;
      if(actual&&(!actualView||actualView.status!==replacement.status||actualView.text!==replacement.text||actualView.lifecycleAt!==replacement.lifecycleAt||actual.lastMentionedAt>context.now))throw new Error('替代方案已变化或不可回想');
      if(record.kind==='external_commitment'&&!evidence.some(item=>item&&['user_message','perception'].includes(item.kind)&&(item.acquiredAt??item.at)>=latest))throw new Error('替代外部约定需要实际获得的新确认，不能把自己的想法当作对方同意');
      if(replacement.kind!==record.kind&&record.kind==='external_commitment')throw new Error('执行步骤不是对人的替代约定');
    }
    const entry:IntentionLifecycleEntry={action:change.action,reason:change.reason,at,runId,sourceIds:bound.sourceIds,sourceVersions:Object.fromEntries(evidence.map((item,index)=>[bound.sourceIds[index]!,sourceVersion(item!)])),...(replacementId?{replacementId,replacementText:change.replacement}:{}),...(change.action==='cancel'&&!evidence.some(item=>item&&['user_message','perception'].includes(item.kind))?{selfInitiated:true}:{})};
    recordsById.set(id,{...record,active:change.action==='reopen',lastMentionedAt:at,lifecycleHistory:[...(record.lifecycleHistory??[]),entry]});
  }
}

/** Host-only audit; original records and every explicit lifecycle choice are retained. */
export function intentionHistory(store:Store,now:number):Array<{id:string;text:string;kind:IntentionRecord['kind'];active:boolean;history:IntentionLifecycleEntry[]}> {
  return (store.get<IntentionRecord[]>(KEY)??[]).filter(item=>item.createdAt<=now).map(item=>({id:item.id,text:item.text,kind:item.kind,active:item.active!==false&&!isClosed(item),history:structuredClone((item.lifecycleHistory??[]).filter(change=>change.at<=now))}));
}

/** Persist only derived links inside the caller's character-turn transaction. */
export function commitNarrativeIntentions(store:Store,psychology:CharacterTurn['psychology'],context:CharacterContext,runId:string,at:number):void{
  const rawChanges=(psychology as CharacterTurn['psychology']&{intentionChanges?:IntentionChange[]}).intentionChanges;
  if(psychology.intentionLinks===undefined&&psychology.intentions===undefined&&rawChanges===undefined)return;
  const prepared=prepareCharacterPrompt(context);
  validateIntentionLinks(psychology,context,prepared);
  const changes=validateIntentionChanges(rawChanges,context,prepared)??[];
  if(!psychology.intentionLinks?.length&&psychology.intentions===undefined&&!changes.length)return;
  if(at<context.now)throw new Error('Intention links cannot commit before their context');
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  const existing=records(store,context.now,context.trigger.kind==='user_message'?((context.trigger.body.readBatchEventIds as string[]|undefined)?.at(-1)??context.trigger.id):undefined);
  const byId=new Map(existing.map(item=>[item.id,item])),allowed=allowedIntentionSources(context,prepared.sourceIds);
  const changedIds=new Set(changes.map(change=>targetReference(change.intention,prepared)));
  if((psychology.intentionLinks??[]).some(link=>link.continues&&changedIds.has(link.continues)))throw new Error('同一事项不能在同轮同时延续与改变生命周期');
  if(psychology.intentions!==undefined)for(const record of existing)if(record.kind==='self_plan'&&!changedIds.has(record.id)&&!psychology.intentions.includes(record.text)&&psychology.focus!==record.text)byId.set(record.id,{...record,active:false,lastMentionedAt:at});
  for(const link of psychology.intentionLinks??[]){
    const previous=link.continues?byId.get(link.continues):undefined;
    if(link.continues&&!previous){
      // A free self-plan supplied directly from mind has no durable record yet.
      const supplied=context.narrative.intentionContext&&allViews(context.narrative.intentionContext).find(item=>item.id===link.continues);
      if(!supplied||supplied.kind!=='self_plan')throw new Error('Intention source scope changed');
    }
    const fresh=(link.sourceIds??[]).map(id=>allowed.get(id)!).filter(item=>!previous||item.at>previous.originalAt);
    for(const freshSource of fresh){const original=source(store,freshSource.id,context.now,context.trigger.kind==='user_message'?((context.trigger.body.readBatchEventIds as string[]|undefined)?.at(-1)??context.trigger.id):undefined);if(!original||!['perception','user_message'].includes(original.kind)||original.at!==freshSource.at)throw new Error('Intention evidence is no longer visible or changed');}
    if(previous&&link.kind!=='self_plan'&&!fresh.length){byId.set(previous.id,{...previous,...(previous.kind==='self_plan'?{text:link.text,active:true}:{}),lastMentionedAt:at,aliases:[...new Set([...previous.aliases,link.text])].slice(-6)});continue;}
    const kind=link.kind??(fresh.length?'external_commitment':previous?.kind??'self_plan');
    const id=previous&&kind===previous.kind?previous.id:idFor(`${runId}:${link.text}`);
    byId.set(id,{...(previous&&id===previous.id?previous:{}),id,text:link.text,kind,sourceIds:kind==='external_commitment'?fresh.map(item=>item.id):[],originalAt:kind==='external_commitment'&&fresh.length?Math.max(...fresh.map(item=>item.at)):at,createdAt:previous?.createdAt??at,lastMentionedAt:at,aliases:[link.text],cutoff,runId,active:true,...(previous&&kind!==previous.kind?{parentId:previous.id}:{})});
  }
  applyIntentionChanges(store,changes,context,prepared,byId,runId,at);
  // Preserve previous scopes for audit; context resets only change visibility.
  const archived=(store.get<IntentionRecord[]>(KEY)??[]).filter(item=>item.cutoff!==cutoff);
  store.set(KEY,[...archived,...byId.values()]);
  markSemanticDirty(store,at);
}

export function buildIntentionContext(store:Store,now:number,mind:NarrativeMind,entries:NovelEntry[],currentUserEventId?:string):NarrativeIntentionContext{
  const saved=records(store,now,currentUserEventId);
  const views=saved.map(record=>viewOf(store,record,now,currentUserEventId)).filter((value):value is IntentionView=>!!value);
  const context:NarrativeIntentionContext={selfPlans:[],confirmedCommitments:[],unverifiedCommitments:[],entryReferences:{},omitted:{selfPlans:0,confirmedCommitments:0,unverifiedCommitments:0,entryReferences:0}};
  const retired=saved.filter(record=>isClosed(record));
  const closed=retired.map(record=>viewOf(store,record,now,currentUserEventId,true)).filter((value):value is IntentionView=>!!value).sort((a,b)=>(b.lifecycleAt??0)-(a.lifecycleAt??0));
  if(closed.length)context.closedIntentions=bounded(closed,4000,6);
  if(retired.length)context.retiredPlanTexts=[...new Set(retired.flatMap(record=>[record.text,...record.aliases]))];
  for(const view of views)context[view.kind==='self_plan'?'selfPlans':view.status==='confirmed'?'confirmedCommitments':'unverifiedCommitments'].push(view);
  for(const text of mind.intentions){if(context.retiredPlanTexts?.includes(text)||views.some(view=>view.kind==='self_plan'&&view.text===text))continue;const record:IntentionRecord={id:idFor(`self:${text}`),text,kind:'self_plan',sourceIds:[],originalAt:mind.confirmedAt?.intentions??mind.updatedAt,createdAt:mind.updatedAt,lastMentionedAt:mind.updatedAt,aliases:[],cutoff:store.get<number>('narrative_context_cutoff')??0};const view=viewOf(store,record,now,currentUserEventId);if(view)context.selfPlans.push(view);}
  const statements=intentionStatements(mind,entries),byStatement=new Map(statements.map(s=>[s.id,s]));
  const semantic=semanticEnabled('intentions')?readSemanticLinks(store,'intentions',[...statements,...allViews(context).map(v=>intentionSemanticObject(v,store,now))],{now}):[];
  context.semanticLinks=bounded(semantic.map(link=>({text:byStatement.get(link.subjectId)!.text,targetId:link.targetId,relation:link.relation,sourceIds:link.sourceIds})),4000,16);
  // A keyword miss created these provisional self-plan views. A reviewed semantic
  // link can associate them with an old commitment, but never reclassifies an
  // explicitly persisted self-plan chosen by the character.
  context.selfPlans=context.selfPlans.filter(view=>view.id!==idFor(`self:${view.text}`)||reconsider.test(view.text)||!matchedInContext(view.text,context,views));
  // Only active focus/history is selected. The whole durable memory table is
  // inspected so an old anchor cannot disappear behind a last-500-row limit.
  const query=[mind.focus,...mind.intentions,...entries.slice(-12).map(entry=>entry.text)].join('\n');
  for(const group of ['unverifiedCommitments','confirmedCommitments','selfPlans'] as const){const original=context[group];original.sort((a,b)=>Number(!!matched(query,[b]))-Number(!!matched(query,[a]))||b.originalAt-a.originalAt);context[group]=bounded(original,group==='unverifiedCommitments'?6000:3500,12);context.omitted[group]=original.length-context[group].length;}
  let bytes=0;
  for(const entry of [...entries].reverse())if(entry.author==='character'){
    const view=matchedInContext(entry.text,context,allViews(context));if(!view||view.kind!=='external_commitment')continue;
    const size=Buffer.byteLength(JSON.stringify([entry.id,view.id]));if(bytes+size>3000){context.omitted.entryReferences++;continue;}bytes+=size;context.entryReferences[entry.id]=[view.id];
  }
  return context;
}

/** Read-only interpretation. No speech, tool, rest choice, or ledger is blocked. */
export function projectIntentionText(text:string,context:NarrativeIntentionContext):string{
  if(text.includes('〔历史约定核对 '))return text;
  const views=[...context.unverifiedCommitments,...context.confirmedCommitments];
  if(context.selfPlans.some(item=>item.text===text))return text;
  const used=new Map<string,IntentionView>();
  const rendered=text.split(/(?<=[，,。！？；\n])/).map(part=>{
    if(reconsider.test(part))return part;
    const view=context.semanticLinks?.some(link=>link.text===text)?matchedInContext(text,context,views):matchedInContext(part,context,views);if(!view)return part;
    if(!datedClaim(part)&&!dependsOnExisting.test(part)||view.status==='needs_verification')return part;
    used.set(view.id,view);
    return part.replace(relative,phrase=>{if(!futureRelative.test(phrase))return phrase;const dates=view.relativeDates[phraseKey(phrase)]??[];return dates.length===1?`${dates[0]}${/早/.test(phrase)?'早上':/晚/.test(phrase)?'晚上':''}`:phrase;});
  }).join('');
  if(!used.size)return rendered;
  // One interpretation note per record prevents a long repeated paragraph from
  // expanding into dozens of copies of the same provenance instruction.
  return `${rendered}〔历史约定核对 ${[...used.keys()].slice(0,3).join('、')}：${[...used.values()].some(view=>view.status==='past_due_unknown')?'原日期已过，结果未知；这段角色复述中的新日期未获外部重新确认，不是新约定':'复述沿用原外部日期，不按本次思考时间顺延'}〕`;
}
export function projectIntentionMind(mind:NarrativeMind,context:NarrativeIntentionContext):NarrativeMind{
  const next=structuredClone(mind);
  next.focus=context.retiredPlanTexts?.includes(next.focus)?'':projectIntentionText(next.focus,context);
  next.intentions=next.intentions.filter(text=>{if(context.retiredPlanTexts?.includes(text))return false;if(reconsider.test(text)||(context.semanticLinks??[]).some(link=>link.text===text&&link.relation==='reconsider')||context.selfPlans.some(item=>item.text===text))return true;const view=matchedInContext(text,context,context.unverifiedCommitments);return !view||view.status!=='past_due_unknown'||!datedClaim(text)&&!dependsOnExisting.test(text);}).map(text=>projectIntentionText(text,context));
  return next;
}
