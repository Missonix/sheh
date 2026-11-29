/** Natural character-readable material. IDs and accounting offsets remain host-side.
 * Callers must pass the visibility-filtered projection, never an omniscient ledger. */
import type { NovelEntry, NarrativeNPC } from './narrative-types.ts';
import { projectCharacterInput, projectCharacterProse } from './character-surface.ts';
import { narrativeSceneAt } from './narrative-time.ts';
import { communicationSituationText, activitySituationText } from './current-situation.ts';

export const CHARACTER_CONTEXT_SECTIONS = [
  ['rules','表达规则与工具说明'],['core_cognition','核心认知'],['short_term_memory','短期记忆'],
  ['long_term_memory','长期记忆'],['memory_index','记忆目录与索引'],['recent_conversation','最近对话'],
  ['historical_psychology','历史心理'],['experiences','感知与动作经历'],['current_input','当前输入与工具结果'],
  ['self_state','自身状态与情绪'],['understandings','对人事物的认识'],['plans','计划与续想'],['other','其他结构与时间'],
] as const;
export type CharacterSectionId = typeof CHARACTER_CONTEXT_SECTIONS[number][0];
/** Offsets in the final prompt, never text to send to the character. */
export interface CharacterPromptRange {
  id:CharacterSectionId; path:string; start:number; end:number;
  /** Present only on host-selected persona material. Old snapshots have no such marker. */
  authority?:'persona';
}
export interface RenderedCharacterContext { text:string; sections:CharacterPromptRange[] }

/** Keep the audit text and the API messages in the same order. Authority is
 * attached by the renderer to specific authored fields, never inferred from prose. */
export function assembleCharacterPrompt(instructions:string, material:RenderedCharacterContext) {
  let prompt='';
  const sections:CharacterPromptRange[]=[];
  const append=(range:CharacterPromptRange,body:string)=>{
    const start=prompt.length;
    prompt+=body;
    sections.push({...range,start,end:prompt.length});
  };
  const appendMaterial=(range:CharacterPromptRange)=>append(range,material.text.slice(range.start,range.end));
  material.sections.filter(range=>range.authority==='persona').forEach(appendMaterial);
  append({id:'rules',path:'instructions',start:0,end:0},instructions);
  material.sections.filter(range=>range.authority!=='persona').forEach(appendMaterial);
  return {prompt,sections};
}
type Obj=Record<string,any>;
const obj=(value:unknown):Obj=>value&&typeof value==='object'&&!Array.isArray(value)?value as Obj:{};
const arr=(value:unknown):any[]=>Array.isArray(value)?value:[];
const str=(value:unknown):string=>typeof value==='string'?value:'';
const present=(value:unknown):boolean=>value!==null&&value!==undefined&&value!==''&&(!Array.isArray(value)||value.length>0);
const LABELS:Record<string,string>={
  wish:'想怎样相处',wantToKnow:'想慢慢了解',wantToShare:'愿意让对方了解的自己',anticipation:'此刻的期待与顾虑',
  approach:'靠近喜欢的人的方式',expression:'表露好感的方式',uncertainty:'面对不确定时',conflict:'遇到分歧时',repair:'重新靠近与修复时',orientation:'愿意怎样相处',boundary:'仍须分清',agreement:'共同约定的方面',
  choice:'先前的重要取舍',wants:'想要做的事',concerns:'仍有顾虑',chooses:'决定先怎么做',revisitWhen:'在什么情况下再考虑',practiceCandidates:'尚待自己考虑的做事经验',candidate:'可能有用的做法',adoptedPractices:'自己已经选择采用的做法',practice:'做法与适用范围',remainingMinutes:'原定还投入的分钟数',until:'原定截至',endedAt:'上一段专注结束于',
  temporalNote:'原话日期核对',
  lifecycleReason:'当时为什么结束或改变',lifecycleAt:'改变于',
  relatedSubject:'与谁有关',currentChoice:'此刻的选择',nextCondition:'有何变化再考虑',why:'这次缘由',lastOutcome:'实际进展',fact:'涉及的内容',limits:'仍不确定与适用范围',evidenceOverview:'原经历与反例',supporting:'已有支持',counterexamples:'不同的经历',their_words:'对方原话',observed:'实际感知',my_interpretation:'当时自己的理解',
  name:'名称',identity:'身份',background:'成长经历',personality:'性格',values:'看重的事',desires:'愿望',timezone:'当地时区',
  title:'主题',topic:'主题',summary:'概括',body:'已回想的内容',recallCues:'回想线索',bodyTruncated:'尚未读完',
  content:'记得的内容',recallCue:'回想线索',confidence:'确信程度',retention:'保留程度',occurredAt:'发生于',validUntil:'有效至',
  temporal:'当时的时间背景',sourceDates:'依据日期',sourceTimes:'依据时间',temporalNotes:'时间提醒',references:'时间含义',phrase:'当时的说法',date:'对应日期',note:'留意',
  emotion:'情绪与精力',relationship:'对正在通信的人的感情',affect:'细腻感受',valence:'积极或消极',arousal:'唤醒程度',energy:'精力',
  trust:'信任',familiarity:'熟悉',affinity:'亲近',episodes:'仍有影响的感受',target:'针对谁或什么',label:'感受',cause:'缘由',feeling:'具体感受',intensity:'强度',reason:'原因',
  condition:'身心负担',stress:'压力',tension:'紧张',rumination:'反复思虑',attentionLoad:'注意负担',lastExpression:'上一次表达方式',purpose:'意图',manner:'语气与方式',disclosure:'表达多少',impulse:'最初想做什么',timeContext:'这份感受的时间',
  focus:'仍在意的事',location:'上次确认的位置与姿态',intentions:'打算',drives:'此刻倾向',curiosity:'好奇',shareDesire:'分享欲',socialNeed:'社交需要',
  sleeping:'正在睡眠',stage:'睡眠阶段',depth:'睡眠深度',inertia:'醒后困意',sleepPressure:'困意',startedAt:'开始休息',asleepAt:'入睡于',plannedWakeAt:'原定醒来时间',usualSleep:'惯常作息',startHour:'通常入睡时刻',endHour:'通常醒来时刻',
  factors:'身体和心理影响',awakeHours:'连续清醒小时数',sleptLast24Hours:'过去一天实际睡眠小时数',circadianSleepWindow:'处于通常睡眠时段',mode:'方式',placement:'手机位置',
  status:'当前情况',kind:'性质',localDate:'有关日期',evidenceKind:'依据性质',evidence:'已经知道的依据',text:'原文',
  activity:'正在投入的事',backgroundConditions:'可以暂放背景的情况',attendConditions:'需要留意的变化',reviewAfterMinutes:'稍后重新留意的分钟数',
  subject:'对象',latest:'最近的理解',latestAt:'形成时间',recent:'此前的理解',description:'已知情况',latestContent:'已展开的内容',latestNote:'理解的阅读边界',conclusion:'现在的完整结论',revisionNote:'重新理解的情况',
  aspect:'具体方面',domain:'适用的事情',view:'看法',expectation:'下次想弄清或期待的事',basis:'此次变化来自',judgmentStatus:'这份看法的时间状态',
  reminderCancellationTargets:'此次选中的提醒',reminderCancellationOverview:'所选提醒的完整概况',items:'已展开的内容',requestText:'对方的原话',deliveryText:'已约定的提醒内容',dueAt:'约定提醒时间',expiresAt:'过期时间',deliveredAt:'已提醒于',delaySeconds:'约定等待秒数',scope:'范围',pendingCount:'待履行提醒数',
  createdAt:'登记时间',receivedAt:'发送时间',readAt:'实际查看时间',sender:'发件人',at:'时间',originalAt:'原发生时间',sense:'感官',to:'说给',actor:'说话者或行动者',
  attachments:'附件',media:'媒体',platformEvent:'实际收到的操作',type:'类型',mimeType:'媒体格式',filename:'文件名',url:'网址',caption:'说明',amount:'金额',currency:'币种',
  notifications:'看到的通知',messages:'实际读到的消息',unreadCount:'尚未查看的条数',remainingUnread:'尚未查看的条数',environment:'手机提示方式',
  entries:'已查到的内容',entry:'已查到的内容',parents:'所属主题',sourceEvidence:'当时真正知道的经历',sourceEvidenceOmitted:'还有依据尚未展开',
  hasMore:'还有后续内容',nextOffset:'下次继续的位置',nextPartOffset:'下次继续的经过位置',offset:'本段起点',limit:'本次最多读取',total:'找到的数量',originalChars:'原文长度',excerpt:'本段是节选',role:'说话者',canContinue:'可继续此次查询',
  from:'开始于',through:'截至',query:'查找内容',passage:'已经看到的片段',before:'此前相邻经历数量',after:'此后相邻经历数量',
  path:'笔记名称',fetchedAt:'实际查阅时间',operation:'操作',selectedCount:'选中的提醒数',statusCounts:'所选提醒的情况',pending:'待提醒',delivered:'已提醒',cancelled:'已取消',expired:'已过期',
  preferredScope:'这次倾向的思考深度',newerInputCount:'随后读到的消息数',reflectionScope:'先前思考深度',waitingFor:'尚在等待',draft:'尚未说出口的草稿',openPoints:'尚未解决的重点',
  targetChars:'表达习惯',short:'简短',normal:'一般',long:'较长',
};
const VALUES:Record<string,string>={
  interpretation_revision:'当时重新考虑后的理解',
  complete:'完整原文',conclusion:'完整结论；细节尚可回想',not_loaded:'正文未展开，请按对象和时间回想',reconsidered:'旧看法已有后续修订',
  schedule:'安排提醒',cancel:'取消提醒',decline:'这次无法安排',unsupported:'无法准确安排',only:'仅指定的提醒',all:'全部提醒',user:'正在通信的对方',character:'自己',in:'对方说',out:'自己说',psychology:'我当时的想法',dream:'我梦中的主观体验',
  perception:'亲自感知',speech:'当时说出的话',embodied:'当时的动作',user_message:'实际收到的消息',delivery:'消息实际发送',reminder:'已安排的提醒',tool_request:'准备操作',tool_result:'操作结果',
  current:'此刻',fresh:'刚发生',historical:'过去的情况，不能当作现在已确认',unknown:'尚未确认',self_plan:'自己的打算',external_commitment:'有外部依据的约定',confirmed:'已确认',past_due_unknown:'原定日期已过，结果未知',needs_verification:'仍待确认',anchored:'已按原经历日期核对',external:'外部信息',ongoing:'仍在持续',dated:'与具体日期有关',stable:'稳定认识',self_knowledge:'自我认识',procedure:'已经掌握的做法',target:'正在回想的片段',before:'此前的经历',after:'之后的经历',
  active:'仍在继续',unverified:'尚待核实',stale:'已经过时',completed:'已经完成',superseded:'已被后来的变化替代',cancelled:'已取消',expired:'已过期',pending:'待履行',delivered:'已履行',
  asleep:'已经睡着',awake:'清醒',settling:'准备入睡',light:'浅睡',deep:'深睡',rem:'梦境阶段',briefly_awake:'短暂醒来',
  silent:'静音',vibrate:'震动',sound:'响铃',near:'放在近处',far:'放在远处',sight:'看到',hearing:'听到',touch:'触觉',smell:'闻到',taste:'味觉',body:'身体感受',
  succeeded:'成功',failed:'没有成功',running:'尚未完成',queued:'尚未执行',deferred:'暂缓',interrupted:'已被打断',wait_user:'等待对方',wait_event:'等待新情况',finished:'已结束',
  brief:'简短',normal:'一般',extended:'认真展开',self:'自己',interaction:'与他人的互动尝试',user_fact:'对方明确告诉自己的事',impression:'自己的印象或推测',experience:'亲历的事',
  activity:'活动',thing:'事物',idea:'想法',world:'对环境或社会的认识',package:'整体认识',person:'人',event:'事情',object:'事物',topic:'主题',detail:'具体认识',entry:'具体认识',core:'重要认识',long_term:'长期记忆',short_term:'近期记忆',
};
const enumKeys=new Set(['status','kind','mode','stage','placement','sense','to','target','role','evidenceKind','reflectionScope','preferredScope','waitingFor','scope','retention','latestContent']);
function valueText(value:unknown,key=''):string {
  if(typeof value==='string')return enumKeys.has(key)?VALUES[value]??value:value;
  if(typeof value==='number'&&Number.isFinite(value))return String(value);
  if(typeof value==='boolean')return value?'是':'否';
  if(Array.isArray(value))return value.map(item=>valueText(item,key)).filter(Boolean).join('；');
  return fields(obj(value));
}
/** Whitelist labels. Unknown engineering keys are not turned into readable facts. */
function fields(value:Obj,excluded:string[]=[]):string {
  if(['tool_request','tool_result'].includes(value.kind)&&typeof value.text==='string')try{
    const receipt=JSON.parse(value.text);if(typeof receipt?.tool==='string')value={...value,text:toolResult(receipt)};
  }catch{/* Actual user text and prose are never parsed or rewritten. */}
  return Object.entries(value).flatMap(([key,item])=>{
    if(excluded.includes(key)||!present(item))return [];
    if(key==='truncated')return item===true?['只读到了这一部分，不能补全尚未看到的内容。']:[];
    if(key==='bodyTruncated')return item===true?['正文尚未读完，需要时继续回想。']:[];
    const label=LABELS[key];if(!label)return [];
    const text=valueText(item,key);return text?[`${label}：${text}`]:[];
  }).join('\n');
}
function timePair(at:unknown,readAt:unknown):string {
  const sent=str(at),read=str(readAt);return [sent,read&&read!==sent?`实际查看于 ${read}`:''].filter(Boolean).join('；');
}
function provenance(value:Obj):string {
  const timing=obj(value.timing),status=str(timing.status);
  return status==='historical'?'（过去的经历）':status==='unknown'?'（发生时间尚未确认）':'';
}
function toolResult(value:Obj):string {
  const result=[value.tool?`操作：${value.tool}`:'',value.status?`结果：${VALUES[value.status]??value.status}`:''];
  // Native tool names and usable arguments remain necessary protocol, not fictional memories.
  if(Object.keys(obj(value.args)).length)result.push(`使用的参数：${JSON.stringify(value.args)}`);
  if(value.output)result.push(fields(obj(value.output)));
  if(value.error)result.push(`操作未成功：${value.error}`);
  if(value.note)result.push(str(value.note).replace('sourceEvidence 是','这些依据是'));
  return result.filter(Boolean).join('\n');
}
function entryText(entry:Obj):string {
  const detail=obj(entry.details),kind=str(entry.kind);
  let actor=entry.actor?String(entry.actor):kind==='user_message'?'对方':kind==='speech'?'自己':undefined;
  const label=kind==='speech'?(entry.to==='user'&&entry.speechDelivered!==true?'当时拟对通信者说的话，尚未确认发出':`自己对${entry.to==='user'?'正在通信的对方':entry.to??'他人'}说`):kind==='user_message'?`${actor}说`:VALUES[kind]??'经历';
  const received=detail.receivedAt??detail.originalAt??entry.at,when=timePair(received,detail.readAt);
  const content=['tool_result','tool_request'].includes(kind)?toolResult(detail):str(entry.text);
  return [`${when?`${when} · `:''}${label}${provenance(entry)}${actor&&!['speech','user_message'].includes(kind)?` · ${actor}`:''}`,content,
    fields(entry,['kind','text','at','actor','to','timing','details','speechDelivered']),
    kind==='perception'&&detail.sense?`感知方式：${VALUES[detail.sense]??detail.sense}`:'',
    kind==='embodied'?fields(detail):''].filter(Boolean).join('\n');
}
/** Dates are shared per group; received/read differences remain explicit. */
function entriesText(entries:any[]):string {
  let day='';return entries.map(entry=>{
    let text=entryText(obj(entry));const match=/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/.exec(text);
    if(match){const heading=match[1]!==day?`${match[1]}\n`:'';day=match[1]!;text=heading+text.slice(11);}
    return text;
  }).join('\n\n');
}
function memoriesText(items:any[]):string {
  return items.map(item=>fields(obj(item))).filter(Boolean).join('\n\n');
}
function temporalText(time:Obj):string {
  const lines:string[]=[];
  if(time.requiresSceneRevalidation)lines.push('周围情景需要重新确认；旧地点、明暗与困意不代表此刻已经确认的情况。');
  for(const [key,label] of [['lastScene','上次情景'],['lastExternalScene','上次外部感知'],['continuity','此前连续活动']] as const){
    const part=obj(time[key]);if(part.status==='historical'||part.status==='unknown')lines.push(`${label}：${VALUES[part.status]}${part.originalLocalTime?`（${part.originalLocalTime}）`:''}`);
  }
  for(const [key,label] of [['focus','在意的事'],['intentions','打算'],['location','位置']] as const){
    const part=obj(time.mind?.[key]);if(part.status==='historical'||part.status==='unknown')lines.push(`上次确认${label}：${part.originalLocalTime??'时间不详'}，${VALUES[part.status]}`);
  }
  return lines.join('\n');
}
function triggerText(trigger:Obj):string {
  const body=obj(trigger.body);
  if(trigger.kind==='user_message'){
    const messages=arr(body.receivedMessages);
    // The synthetic combined body is not a second utterance. Each acquired original appears once.
    const content=messages.length?messages.map(message=>`${timePair(message.receivedAt,message.readAt)} · ${message.sender??'对方'}说\n${str(message.text)}`).join('\n\n'):
      `${timePair(trigger.createdAt,trigger.readAt)} · 对方说\n${str(body.text)}`;
    return [content,fields(body,['text','receivedMessages'])].filter(Boolean).join('\n');
  }
  if(trigger.kind==='tool_result')return toolResult(body);
  if(trigger.kind==='observation')return arr(body.observations).map(item=>`${item.sense?`${VALUES[item.sense]??item.sense}：`:''}${str(item.text)}`).join('\n');
  if(trigger.kind==='notification')return '感到手机提示音或震动，尚未查看是谁发来或具体说了什么。';
  if(trigger.kind==='dream')return '睡梦中的主观体验；未发生新的外部感知。';
  if(trigger.kind==='wake')return fields(body);
  return '此刻自主留意自己与已经知道的事情；没有新的外部输入。';
}

/** Safe structured projection -> natural sections + host-only exact source ranges. */
export function renderCharacterContext(input:Record<string,any>,residentOrigins:readonly {origin?:string}[]=[]):RenderedCharacterContext {
  let text='';const sections:CharacterPromptRange[]=[];
  const add=(id:CharacterSectionId,path:string,title:string,body:string,authority?:'persona')=>{
    if(!body.trim())return;const start=text.length;text+=`【${title}】\n${body}\n\n`;sections.push({id,path,start,end:text.length,...(authority?{authority}:{})});
  };
  add('other','time','此刻',[[str(input.time?.clock?.localDateTime)||str(input.localTime),str(input.time?.clock?.weekday),str(input.time?.clock?.dayPeriod)].filter(Boolean).join(' '),temporalText(obj(input.time))].filter(Boolean).join('\n'));
  const persona=obj(input.persona);
  add('core_cognition','persona','你的身份',[persona.name?`你是${persona.name}。`:'',fields(persona,['name','timezone','background'])].filter(Boolean).join('\n'),'persona');
  add('core_cognition','persona.background','我记得的成长经历',str(persona.background));
  const cognition=obj(input.cognition);
  arr(cognition.resident).forEach((entry,index)=>{
    const trusted=['authored','persona'].includes(residentOrigins[index]?.origin??'');
    add('core_cognition',`cognition.resident.${index}`,'我对自己的认识',str(entry.summary),trusted?'persona':undefined);
  });
  add('core_cognition','communicationStyle','你的惯常表达方式',str(input.communicationStyle),'persona');
  add('core_cognition','intimacyStyle','你和别人亲近时的习惯',fields(obj(input.intimacyStyle)),'persona');
  add('plans','connection','对这段相处的期待与打算',fields(obj(input.connection)));
  add('understandings','counterpart','我对正在通信的人的认识',str(input.counterpart));
  add('understandings','qqPrivateIntroductions','邀请人关于这位群友的私聊转述',str(input.qqPrivateIntroductions));
  add('self_state','relationshipStart','当前相处的前提与最初感受',fields(obj(input.relationshipStart)));
  add('core_cognition','cognition.directory','可以继续回想的自我认识主题',memoriesText(arr(cognition.directory)));
  add('core_cognition','cognition.relevant','这次已经回想的自我认识',memoriesText(arr(cognition.relevant)));
  add('self_state','state','我此刻的身心与感情',[fields(obj(input.state)),fields(obj(input.rest)),!input.rest&&typeof input.sleeping==='boolean'?`身体状态：${input.sleeping?'正在睡眠':'醒着'}`:'',fields(obj(input.notificationEnvironment)),str(input.cognitiveLoad)].filter(Boolean).join('\n'));
  add('self_state','mind.location','位置与自身姿态',str(input.mind?.location));
  add('plans','mind','我还在意的事与打算',fields(obj(input.mind),['location']));
  add('plans','attentionPlan','当前投入',fields(obj(input.attentionPlan)));
  for(const [key,title] of [['selfPlans','自己的打算'],['confirmedCommitments','已经确认的约定'],['unverifiedCommitments','仍待核实的旧约定'],['closedIntentions','已经结束或改变的事项']] as const)add('plans',`intentionContext.${key}`,title,memoriesText(arr(input.intentionContext?.[key])));
  add('plans','reminders','已登记的提醒',memoriesText(arr(input.reminders)));
  if(arr(input.cast).length)add('understandings','cast','实际接触过的其他人',[
    '手机里的通信者称作“正在通信的对方”；下面是其他人，不是这位通信者。可以向手机对方发消息，也可以对已接触的人说话，先分清正在对谁说。',
    '下面的见闻保留当时的时间，不表示所有人此刻都在身边。尚不知道姓名时，仍可用这里展示的称呼指向对应的人；无法分辨时不猜。',
    ...arr(input.cast).map(item=>[`交谈时使用的称呼：${str(item.name)}`,item.description?`当时的见闻：${str(item.description)}`:'尚无其他可识别的见闻。'].join('\n')),
  ].join('\n\n'));
  add('understandings','understandings','我对人事物的理解与感受',arr(input.understandings?.subjects).map(item=>fields(obj(item))).join('\n\n'));
  if(arr(input.understandingReview?.experiences).length)add('understandings','understandingReview','值得重新想一想的已知经历',[
    str(input.understandingReview.instruction),
    ...arr(input.understandingReview.experiences).map(item=>`${item.at} · ${{user:'当时读到的对方原话',perception:'当时实际感知',action:'当时操作的实际结果'}[item.source as 'user'|'perception'|'action']??'当时的经历'}${item.excerpt?'（节选，完整经过可继续回想）':''}\n${str(item.text)}`),
  ].join('\n\n'));
  add('self_state','phoneAttention','此刻对手机与活动的留意',fields(obj(input.phoneAttention)));
  add('plans','behaviorContinuity','先前的取舍与从经历中学到的做法',fields(obj(input.behaviorContinuity)));
  add('plans','experienceThreads','仍牵挂的事与正在进行的生活',arr(input.experienceThreads?.entries).map(item=>fields(obj(item))).join('\n\n'));
  add('understandings','commonGround','与对方谈到哪里、哪些仍未确认',arr(input.commonGround?.entries).map(item=>fields(obj(item))).join('\n\n'));
  add('understandings','relationships','和不同的人相处时的认识',arr(input.relationships?.entries).map(item=>fields(obj(item))).join('\n\n'));
  add('short_term_memory','workspaceBriefs','整理过的经历大意',arr(input.workspaceBriefs).map(item=>`${[item.from,item.through!==item.from?item.through:''].filter(Boolean).join(' 至 ')}\n${item.text}`).join('\n\n'));
  add('experiences','episodeMemories','这件事从当时到后来',arr(input.episodeMemories).map(item=>fields(obj(item))).join('\n\n'));
  add('short_term_memory','memoryContext.recent','有关的近期记忆',memoriesText(arr(input.memoryContext?.recent)));
  add('long_term_memory','memoryContext.core','重要的长期认识',memoriesText(arr(input.memoryContext?.core)));
  add('long_term_memory','memoryContext.long','有关的长期记忆',memoriesText([...arr(input.memoryContext?.long),...arr(input.memories)]));
  add('memory_index','memoryContext.index','可继续回想的线索',memoriesText([...arr(input.memoryContext?.index),...arr(input.memoryContext?.topics)]));
  add('plans','activitySituation','自己的活动与已知结果',activitySituationText(input));
  const experiences=[...arr(input.recentExperience).map(entry=>({entry,path:'recentExperience'})),...arr(input.recentMessages).map(entry=>({entry:{...entry,kind:entry.direction==='in'?'user_message':'speech',to:'user',speechDelivered:entry.direction==='out'},path:'recentMessages'}))]
    .sort((a,b)=>str(a.entry.acquiredAt??a.entry.details?.readAt??a.entry.at).localeCompare(str(b.entry.acquiredAt??b.entry.details?.readAt??b.entry.at)));
  if(experiences.length){
    const start=text.length;text+='【近期经历，按实际获知的先后】\n';sections.push({id:'experiences',path:'recentExperience.order',start,end:text.length});
    let day='';
    for(const {entry,path} of experiences){
      let body=entryText(entry);const match=/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/.exec(body);
      if(match){const heading=match[1]!==day?`${match[1]}\n`:'';day=match[1]!;body=heading+body.slice(11);}
      const id:CharacterSectionId=['psychology','dream'].includes(entry.kind)?'historical_psychology':['speech','user_message'].includes(entry.kind)?'recent_conversation':'experiences';
      const start=text.length;text+=body+'\n\n';sections.push({id,path,start,end:text.length});
    }
  }
  add('experiences','backgroundRecallNote','此前暂放在背景的感知',str(input.backgroundRecallNote));
  if(input.trigger && input.trigger.kind!=='user_message')add('current_input','trigger','刚刚获得的信息',triggerText(obj(input.trigger)));
  add('current_input','reminderRequest','这次明确的提醒请求',fields(obj(input.reminderRequest)));
  add('current_input','firstImpression','最初的留意',str(input.firstImpression));
  add('current_input','previousError','上一步尚未完成',str(input.previousError));
  const conversation=obj(input.conversation);
  if(!input.communicationStyle)add('core_cognition','conversation.communicationStyle','惯常表达方式',str(conversation.communicationStyle));
  add('plans','conversation.episode','尚未结束的交流',fields(obj(conversation.episode)));
  add('recent_conversation','communicationSituation','与对方最近的交流情况',communicationSituationText(input));
  add('rules','availableTools','此刻可用的操作',arr(input.availableTools).join('、'));
  add('other','contextWindow','回忆边界',str(input.contextWindow?.note));
  if(input.trigger?.kind==='user_message')add('current_input','trigger','刚读到的对方原话',triggerText(obj(input.trigger)));
  add('current_input','conversation.newerInputs','随后真正读到的消息',arr(conversation.newerInputs).map(item=>`${item.at??''} · 对方说\n${str(item.text)}`).join('\n\n'));
  if(typeof conversation.newerInputCount==='number'&&conversation.newerInputCount>arr(conversation.newerInputs).length)add('current_input','conversation.newerInputCount','还有新消息','还有已读消息未在这里展开，先不要照发旧草稿。');
  return {text,sections};
}

/** Extend the strict surface projection with causal presentation. A host-created
 * acquisition is an authentic message, not generated sensory prose to sanitize. */
export function projectNaturalCharacterInput(data:Record<string,any>,timezone:string):ReturnType<typeof projectCharacterInput> {
  const raw=arr(data.recentExperience);
  const entries=raw.map(entry=>entry.kind==='perception'&&entry.details?.messageAcquisition!==true?{...entry,at:narrativeSceneAt(entry),details:{...entry.details,originalAt:narrativeSceneAt(entry)}}:entry);
  const projected=projectCharacterInput({...data,recentExperience:entries},timezone);
  raw.forEach((entry,index)=>{
    // Sorting follows acquisition; the printed date remains the original scene
    // time. Neither timestamp grants knowledge before the ordinary visibility gate.
    projected.input.recentExperience[index].acquiredAt=new Date(entry.at).toLocaleString('sv-SE',{timeZone:timezone,hour12:false});
    if(entry.kind==='perception'&&entry.details?.messageAcquisition===true){
      const shown=projected.input.recentExperience[index];shown.kind='user_message';shown.text=String(entry.text??'');delete shown.actor;
      for(const source of projected.references.sources)if(source.id===entry.id)source.text=shown.text;
    }
  });
  return projected;
}

export function renderWorkingEntry(entry:NovelEntry,timezone:string,knownCast:readonly NarrativeNPC[]=[]):string {
  if(!entry.knownBy.includes('character')||['world','npc_action','npc_thought','migration'].includes(entry.kind))return '';
  const {input}=projectNaturalCharacterInput({recentExperience:[entry],cast:[...knownCast],trigger:{kind:'tick',body:{}},persona:{},mind:{},state:{}},timezone);
  return entriesText(input.recentExperience);
}
export function renderWorkingBrief(text:string,fromAt:number,throughAt:number,timezone:string):string {
  const {input}=projectCharacterInput({workspaceBriefs:[{text,fromAt,throughAt}],trigger:{kind:'tick',body:{}},persona:{},mind:{},state:{}},timezone);
  const brief=input.workspaceBriefs[0];return [brief.from===brief.through?brief.from:`${brief.from} 至 ${brief.through}`,projectCharacterProse(brief.text)].filter(Boolean).join('\n');
}
