import { relationshipStartContext } from './relationship-start.ts';
import { connectionPlanContext } from './connection-plan.ts';
import { counterpartMaterials } from './counterpart-portrait.ts';
import { phoneAttentionContext } from './focus-state.ts';
import { behaviorContinuityContext, captureBehaviorReferences } from './behavior-continuity.ts';
import { experienceThreadsContext } from './experience-threads.ts';
import { commonGroundContext } from './common-ground.ts';
import { queryEpisodeMemories, renderEpisodeMemory } from './episode-memory.ts';
import type { Store } from './store.ts';
import type { CharacterContext, NovelEntry } from './narrative-types.ts';
import { characterNarrativeContext } from './narrative-store.ts';
import { selectMemories } from './memory-store.ts';
import { selectCognition } from './cognition-store.ts';
import { understandingContext } from './understanding.ts';
import { relationshipContext } from './relationship.ts';
import { visibleAffect } from './subjective-runtime.ts';
import { evolveNarrativeState } from './sleep-state.ts';
import { listReminders } from './reminders.ts';
import { prepareCharacterPrompt, type PreparedCharacterPrompt } from './character-narrative.ts';
import { projectCharacterConversation } from './character-surface.ts';
import { currentConversation } from './conversation.ts';
import { boundedEvidence } from './narrative-runtime.ts';
import { readWorkingRecalls } from './working-recall.ts';
import { projectIntentionText } from './narrative-intentions.ts';
import { projectWorkingMemory, syncWorkingMemory, updateWorkingMemorySupport, recordWorkingMemorySelection } from './working-memory.ts';
import { currentContextBudget, snapshotWorkingMemoryBudget, estimateContextTokens, type ContextBudgetOverrides } from './context-budget.ts';
import { renderCharacterContext } from './character-context-render.ts';
import { attentionCue, attentionAllowance, refreshAttention, type AttentionState } from './attention-state.ts';
import type { WorkingMemoryProjection } from './working-memory-types.ts';
import { characterPendingActions } from './action-outcomes.ts';

const refreshed=new WeakMap<Store,{at:number;signature:string}>();
const assembled=new WeakMap<CharacterContext,WorkingMemoryProjection>();

/** These are already acquired tool receipts. A recall is temporary attention, not
 * a new durable experience; its original source remains independently readable. */
function temporaryRecall(store:Store,context:CharacterContext,currentUserEventId?:string):NovelEntry[]{
  return readWorkingRecalls(store,context.now,{currentUserEventId,cognitionRevision:context.cognition?.revision});
}

/** No numeric API capacity is presented as bodily energy or an emotion. */
export function workingAttentionCue(state:AttentionState|unknown,_now:number,deliberation=.5):string|undefined {
  // Legacy capacity ratios are intentionally not accepted as bodily evidence.
  if(!state||typeof state!=='object'||!('load' in state)||!('reasons' in state))return;
  return attentionCue(state as AttentionState,deliberation);
}

function naturalInput(context:CharacterContext):Record<string,any>{
  return prepareCharacterPrompt(context).input;
}

function supportSections(store:Store,context:CharacterContext,recalls:NovelEntry[],finalInput?:Record<string,any>){
  // Use exactly the same first-person projection and bounded memory selection as
  // the role. Host IDs, paths, credentials and the omniscient novel are excluded.
  const input=finalInput??naturalInput(context),memory=input.memoryContext??{};
  const sections:Array<{id:string;label:string;text:string}>=[];
  const add=(id:string,label:string,value:unknown)=>{
    if(value==null)return;
    if(Array.isArray(value)&&!value.length){sections.push({id,label,text:''});return;}
    const fields:Record<string,string>={core_cognition:input.cognition?'cognition':'persona',short_term_memory:'memoryContext',long_term_memory:'memoryContext',memory_index:'memoryContext',self_state:'state',understandings:'understandings',plans:'intentionContext',current_thought:'conversation',retrieved:'recentExperience',episode_recall:'episodeMemories'};
    let data:Record<string,unknown>;
    if(id==='short_term_memory')data={memoryContext:{recent:value}};
    else if(id==='long_term_memory')data={memoryContext:{long:value}};
    else if(id==='memory_index')data={memoryContext:value};
    else if(['self_state','understandings','plans'].includes(id))data=value as Record<string,unknown>;
    else data={[fields[id]??id]:value};
    const text=renderCharacterContext(data).text;if(!text.trim())return;sections.push({id,label,text});
  };
  add('core_cognition','核心认知',input.cognition??input.persona);
  add('short_term_memory','短期记忆',memory.recent);
  add('long_term_memory','长期记忆',[...(memory.core??[]),...(memory.long??[])]);
  add('memory_index','回想线索',{topics:memory.topics??[],index:memory.index??[]});
  add('episode_recall','回想事情的经过',input.episodeMemories);
  add('self_state','身心状态',{state:input.state,relationshipStart:input.relationshipStart,mind:input.mind,rest:input.rest,notificationEnvironment:input.notificationEnvironment,phoneAttention:input.phoneAttention});
  add('understandings','对人与事的认识',{understandings:input.understandings,understandingReview:input.understandingReview,relationships:input.relationships,counterpart:input.counterpart,commonGround:input.commonGround,cast:input.cast});
  add('plans','当前打算与约定',{connection:input.connection,intentionContext:input.intentionContext,experienceThreads:input.experienceThreads,behaviorContinuity:input.behaviorContinuity,reminders:input.reminders});
  const episode=currentConversation(store);
  if(episode&&!['finish','cleared'].includes(episode.status))add('current_thought','待续思路',input.conversation??boundedEvidence(projectCharacterConversation({episode},context.persona.timezone),12_000));
  if(recalls.length){
    const recallOnly=naturalInput({...context,narrative:{...context.narrative,recentExperience:recalls},backgroundPerceptions:[]});
    add('retrieved','临时回想',recallOnly.recentExperience);
  }
  return sections;
}

/** Runtime-only refresh. Admin GET handlers read the persisted workspace instead.
 * The mutable container is the same one subsequently projected into role input. */
export function applyWorkingContext(store:Store,context:CharacterContext,currentUserEventId?:string,configuration:ContextBudgetOverrides={}):void{
  context.pendingActions=characterPendingActions(store,context.now,{currentUserEventId});
  syncWorkingMemory(store,context.now);
  context.activationPrevious=store.get<NonNullable<CharacterContext['activationPrevious']>>('context_activation_committed')??[];
  const active=context.trigger.id!=='workspace-projection';
  const attention=refreshAttention(store,context,active),base=currentContextBudget(store,configuration);
  const attentionTokens=attentionAllowance(base.attentionTokens,attention);
  if(active)snapshotWorkingMemoryBudget(store,context.now,{...configuration,attentionTokens});
  const query=[typeof context.trigger.body.text==='string'?context.trigger.body.text:'',context.narrative.mind.focus,
    ...(context.conversation?.episode?.openPoints??[]),...(context.connection?.wantToKnow??[]),...(context.connection?.wantToShare??[])].join('\n');
  const recalls=temporaryRecall(store,context,currentUserEventId);
  if(context.behaviorContinuity&&!context.behaviorReferences)context.behaviorReferences=captureBehaviorReferences(store,context.behaviorContinuity,context.now,{currentUserEventId});
  const apply=()=>{
    const workspace=projectWorkingMemory(store,context.now,currentUserEventId,{query,attentionTokens});
    const intentions=context.narrative.intentionContext;
    const raw=workspace.rawEntries.map(entry=>entry.author==='character'&&intentions?{...entry,text:projectIntentionText(entry.text,intentions)}:entry);
    context.narrative.recentExperience=[...raw,...recalls].sort((a,b)=>a.at-b.at||a.seq-b.seq);
    context.recentMessages=workspace.recentMessages;
    context.workingMemory={revision:workspace.revision,briefs:workspace.briefs,budget:{...workspace.budgetSnapshot,attentionTokens},
      requiredSourceIds:[...new Set(workspace.selection.filter(item=>['current','required'].includes(item.reason)).flatMap(item=>item.sourceIds))]};
    const cue=workingAttentionCue(attention,context.now,store.persona.cognitiveProfile?.deliberation??.5);
    if(cue&&context.trigger.kind!=='dream')context.workingMemory.attentionCue=cue;
    return workspace;
  };
  const initial=apply();
  const episodes=queryEpisodeMemories(store,query.slice(0,2000),context.now,{automatic:true,currentUserEventId,limit:3,maxBytes:8000,excludeSourceIds:initial.rawEntries.map(entry=>entry.id)});
  context.episodeMemories=episodes.receipts.map(receipt=>({key:receipt.key,text:renderEpisodeMemory(receipt.entry,context.persona.timezone),receipt}));
  updateWorkingMemorySupport(store,supportSections(store,context,recalls),context.now);
  if(active){
    const prepared=prepareCharacterPrompt(context);
    const protocol=prepared.sections.filter(section=>section.id==='rules').map(section=>prepared.prompt.slice(section.start,section.end)).join('');
    snapshotWorkingMemoryBudget(store,context.now,{...configuration,protocolTokens:estimateContextTokens(protocol),attentionTokens});
  }
  const selected=apply();
  assembled.set(context,selected);
}

/** Called at the actual invocation boundary, after the final prompt fit. */
export function recordPreparedWorkingContext(store:Store,context:CharacterContext,prepared:PreparedCharacterPrompt,now:number):void {
  if(prepared.activation)store.set('context_activation_last',{at:now,eventId:context.trigger.id,...prepared.activation});
  const projection=assembled.get(context);if(!projection)return;
  const included=new Set([...prepared.materialSelection.experienceIds,...prepared.materialSelection.briefSourceIds,...prepared.sourceIds]);
  const selection=projection.selection.filter(item=>item.sourceIds.some(id=>included.has(id)));
  const recalls=temporaryRecall(store,context,context.trigger.kind==='user_message'?context.trigger.id:undefined)
    .filter(entry=>prepared.materialSelection.experienceIds.includes(entry.id));
  recordWorkingMemorySelection(store,{...projection,selection},now,{supports:supportSections(store,context,recalls,prepared.input)});
}

/** Refresh between events without an LLM call, and without inventing an input.
 * The synthetic envelope is used only to reuse the ordinary source projection;
 * it is never enqueued, logged as a lived event, or sent to a model. */
export function refreshWorkingContext(store:Store,now:number):void{
  // Runtime has independent foreground/background pumps. Coalesce their passive
  // refreshes, while any newly lived event, state update or memory commit refreshes
  // immediately. Actual foreground assembly always bypasses this cache.
  const signature=JSON.stringify([
    store.db.prepare('SELECT max(seq) AS n FROM narrative_entries').get()!.n,
    store.db.prepare('SELECT max(id) AS n FROM messages').get()!.n,
    store.db.prepare('SELECT max(rowid) AS n FROM working_memory_compactions').get()!.n,
    store.state.version,store.get('memory_revision'),store.get('conversation_inbound_revision'),currentConversation(store)?.updatedAt,
    store.get('context_cutoff'),store.get('narrative_context_cutoff'),store.get('life_context_cutoff'),
  ]);
  const previous=refreshed.get(store);
  if(previous&&previous.signature===signature&&now>=previous.at&&now-previous.at<5_000)return;
  const narrative=characterNarrativeContext(store,now);
  const query=JSON.stringify({focus:narrative.mind.focus,intentions:narrative.mind.intentions,location:narrative.mind.location});
  let cognition:ReturnType<typeof selectCognition>;
  try{cognition=selectCognition(store,query,now);}catch(error){
    // The foreground's existing configuration check owns the pending input and
    // diagnostic. A passive workspace refresh must not bypass that recovery path.
    if(String((error as {code?:string}).code??'').startsWith('COGNITION_'))return;
    throw error;
  }
  const reminders=listReminders(store,1000);
  const episode=currentConversation(store);
  const context:CharacterContext={instanceId:store.config.id,now,persona:store.persona,state:evolveNarrativeState(store,store.state,now),
    trigger:{id:'workspace-projection',kind:'wake',body:{},createdAt:now},narrative,memories:[],recentMessages:[],availableTools:[],
    conversation:{enabled:true,inboundRevision:store.get<number>('conversation_inbound_revision')??0,episode:episode??null,
      preferredScope:episode?.reflectionScope??'normal',maxAutomaticSteps:8,newerInputs:[],newerInputCount:0},
    relationshipStart:relationshipStartContext(store,now),connection:connectionPlanContext(store,now),...counterpartMaterials(store,now),
    memoryContext:selectMemories(store,query,now),cognition,understandings:understandingContext(store,query,now),relationships:relationshipContext(store,query,now),experienceThreads:experienceThreadsContext(store,query,now),commonGround:commonGroundContext(store,query,now),behaviorContinuity:behaviorContinuityContext(store,query,now),phoneAttention:phoneAttentionContext(store,now),
    reminders:[...reminders.filter(item=>item.status==='pending'),...reminders.filter(item=>item.status!=='pending').slice(0,8)]};
  context.state.affect=visibleAffect(store,context.state.affect,now);
  applyWorkingContext(store,context);
  refreshed.set(store,{at:now,signature});
}
