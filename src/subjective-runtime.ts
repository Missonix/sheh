import { commitBehaviorContinuity, resolveBehaviorSources } from './behavior-continuity.ts';
import { samePersonReference } from './conversation-person.ts';
import { commitExperienceThreads, resolveExperienceThreadSources } from './experience-threads.ts';
import { commitCommonGround, resolveCommonGroundSources, type CommonGroundView } from './common-ground.ts';
import type { Store } from './store.ts';
import type { CharacterContext, CharacterTurn } from './narrative-types.ts';
import type { PreparedCharacterPrompt } from './character-narrative.ts';
import type { AffectState, AffectUpdate } from './affect.ts';
import { bindSubjectiveEvidence, selectSubjectiveEvidence, validateSubjectiveRevisions } from './character-evidence.ts';
import { commitUnderstandings } from './understanding.ts';
import { claimLegacyRelationshipDelta, commitRelationships } from './relationship.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { assertPendingActionReceiptsCurrent } from './action-outcomes.ts';

/** A valid inference lost its read snapshot while background work was running.
 * This is a re-read boundary, not a failed model request or a rejected decision. */
export class SubjectiveContextStaleError extends Error {
  constructor(cause:unknown){super(cause instanceof Error?cause.message:'本轮所依据的认识已经变化，需要重新查看',{cause});this.name='SubjectiveContextStaleError';}
}

/** Hide inaccessible autobiographical prose without erasing lived affect or
 * changing physical energy. The persisted state remains an administrator audit. */
export function visibleAffect(store:Store,state:AffectState|undefined,now:number,currentUserEventId?:string):AffectState|undefined {
  if(!state)return;
  const allowed=(sources:string[]|undefined)=>!sources?.length||sources.every(id=>resolveFullMemoryEvidence(store,id,now,currentUserEventId)&&sourceAllowsAutomaticRecall(store,id,now));
  const result=structuredClone(state);
  result.episodes=result.episodes.filter(item=>allowed(item.sourceIds));
  if(result.condition&&!allowed(result.condition.sourceIds)){
    result.condition={...result.condition,reason:'',focus:''};
  }
  if(result.expression&&!allowed(result.expression.sourceIds))delete result.expression;
  return result;
}

export function bindAffectSources(store:Store,update:AffectUpdate,prepared:PreparedCharacterPrompt,now:number,currentUserEventId?:string,internal?:{runId:string;dream:boolean}){
  const available=(ids:string[]|undefined)=>!ids?.length||ids.every(id=>resolveFullMemoryEvidence(store,id,now,currentUserEventId)&&sourceAllowsAutomaticRecall(store,id,now));
  const continuableEpisodes=(store.state.affect?.episodes??[]).filter(item=>available(item.sourceIds)).map(({topic,target,label})=>({topic,target,label}));
  const episodeSources=(update.episodes??[]).map(item=>{
    const bound=bindSubjectiveEvidence(store,prepared.evidence,item.evidence,now,{currentUserEventId,allowSingleCurrent:item.basis==='new_event',requireDirect:item.basis==='new_event'});
    if(bound.sourceIds.length)return bound;
    const prior=item.continues??item;
    const visible=(prepared.input.state?.affect?.episodes??[]).some((old:any)=>old.topic===prior.topic&&samePersonReference(old.target,prior.target)&&old.label===prior.label);
    if(item.basis==='new_event'){
      if(internal?.dream&&['自己','self','character'].includes(item.target))return {sourceIds:[`${internal.runId}:0`],occurredAt:now};
      throw new Error('新的感受需要明确的实际刺激；没有新输入时请重新理解或反刍，多个输入则引用对应原文。');
    }
    if(!visible){
      if(internal&&['自己','self','character'].includes(item.target))return {sourceIds:[`${internal.runId}:0`],occurredAt:now};
      throw new Error('这份感受的依据尚未展开，请引用已知经历，或延续本轮已看到的原有感受。');
    }
    return bound; // Same visible thread: engine inherits its last causal sources.
  });
  const condition=update.condition?bindSubjectiveEvidence(store,prepared.evidence,update.condition.evidence,now,{currentUserEventId,allowSingleCurrent:true}):undefined;
  const shown=prepared.input.state?.affect;
  const episodes=(store.state.affect?.episodes??[]).filter(item=>(shown?.episodes??[]).some((visible:any)=>visible.topic===item.topic&&samePersonReference(visible.target,item.target)&&visible.label===item.label));
  const priorCondition=store.state.affect?.condition;
  const conditionShown=shown?.condition?.reason&&shown.condition.reason===priorCondition?.reason;
  // A manner/disclosure decision can depend on what was just read even when no
  // feeling or pressure value changes. Keep those actually shown input receipts;
  // otherwise expression-only updates become source-less and survive forgetting.
  const currentExpressionSources=update.expression?prepared.evidence.items.filter(item=>item.current).flatMap(item=>
    bindSubjectiveEvidence(store,{items:[item]},[{text:item.text,...(item.at?{at:item.at}:{}),source:item.source}],now,{currentUserEventId}).sourceIds):[];
  const priorExpression=store.state.affect?.expression;
  const expressionShown=!!priorExpression&&!!shown?.lastExpression
    &&(['purpose','manner','disclosure','impulse'] as const).every(key=>shown.lastExpression[key]===priorExpression[key]);
  // Only the previous strategy that really reached attention can carry forward
  // its dependencies. A free-standing new intention must not inherit arbitrary
  // old conversation history, or an inaccessible, omitted strategy.
  const priorExpressionSources=update.expression&&expressionShown&&priorExpression?.sourceIds?.length
    ?bindSubjectiveEvidence(store,{items:[]},undefined,now,{currentUserEventId,fallback:priorExpression.sourceIds}).sourceIds:[];
  const expressionSources=[...new Set([...episodes.flatMap(item=>item.sourceIds??[]),...(conditionShown?priorCondition?.sourceIds??[]:[]),...episodeSources.flatMap(item=>item.sourceIds),...(condition?.sourceIds??[]),...currentExpressionSources,...priorExpressionSources])];
  return {episodeSources,conditionSources:condition?.sourceIds??[],expressionSources,continuableEpisodes,
    continuableCondition:available(store.state.affect?.condition?.sourceIds),continuableExpression:available(store.state.affect?.expression?.sourceIds)};
}

export function assertSubjectiveContextCurrent(store:Store,prepared:PreparedCharacterPrompt,now:number,currentUserEventId?:string):void {
  try{assertPendingActionReceiptsCurrent(store,prepared.pendingActionReceipts??[],now,currentUserEventId);}
  catch(error){throw new SubjectiveContextStaleError(error);}
  // Every material actually shown is a dependency, even if the model omits a
  // quotation in its response. The enclosing transaction rolls back all output.
  const checked=new Set<string>();
  for(const item of prepared.evidence.items){
    const reference=item.behavior??item.thread??item.commonGround;
    if(!reference)continue;const key=JSON.stringify(reference);if(checked.has(key))continue;checked.add(key);
    try{
      if(item.behavior)resolveBehaviorSources(store,item.behavior,now,{currentUserEventId});
      else if(item.thread)resolveExperienceThreadSources(store,item.thread,now,{currentUserEventId});
      else if(item.commonGround)resolveCommonGroundSources(store,item.commonGround,now,{currentUserEventId});
    }catch(error){throw new SubjectiveContextStaleError(error);}
  }
}

/** Reconsidering a saved view can recover its actual outside experience, but a
 * newly quoted thought/dream cannot promote itself to evidence about others.
 * Keep recovered origins as dependencies so later forgetting still applies. */
function groundedUnderstandingSources(store:Store,bound:string[],evidence:Parameters<typeof selectSubjectiveEvidence>[1],prepared:PreparedCharacterPrompt,now:number,currentUserEventId?:string):string[] {
  const external=new Set(['user_message','perception','observation','tool_result','world','life']);
  const resolved=bound.map(id=>resolveFullMemoryEvidence(store,id,now,currentUserEventId));
  if(resolved.some(entry=>entry&&external.has(entry.kind)))return bound;
  const savedView=selectSubjectiveEvidence(prepared.evidence,evidence).some(item=>!!item.understanding||!!item.relationship);
  if(!savedView)throw new Error('对人物、事件、事物或世界的理解须有实际外部经历依据；自己的心理、梦或说过的话不能证明外界。请回想实际经历，或将这份感受写成对自己的理解。');
  const pending=[...bound],visited=new Set<string>(),origins=new Set<string>();
  while(pending.length){
    let id=pending.pop()!;
    if(!id.startsWith('event:')&&store.db.prepare('SELECT 1 FROM events WHERE id=?').get(id))id='event:'+id;
    if(visited.has(id))continue;
    if(visited.size>=512)throw new Error('旧认识的来源关系过多，请先回想具体的实际经历。');
    visited.add(id);
    const entry=resolveFullMemoryEvidence(store,id,now,currentUserEventId);
    // A dream may borrow real events, but it cannot authenticate the dreamed
    // interpretation by crossing back to those events through a hidden link.
    if(!entry||entry.kind==='dream')continue;
    if(external.has(entry.kind)){origins.add(entry.aliasOf??entry.id);continue;}
    const row=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(entry.aliasOf??entry.id) as {body:string}|undefined;
    if(!row)continue;
    const value=JSON.parse(row.body);
    for(const source of Array.isArray(value.sourceIds)?value.sourceIds:[])if(typeof source==='string')pending.push(source);
    // Older subjective journals point only to the character account; its
    // actual incoming message/observation remains separately visibility checked.
    if(entry.sourceEventId)pending.push('event:'+entry.sourceEventId);
  }
  if(!origins.size)throw new Error('这段旧认识只有自己的心理或梦，尚无可回想的实际外部依据；不能据此确认外界的新认识。');
  return [...new Set([...bound,...origins])].sort();
}

/** Called in the SAME transaction, after the current psychology was recorded.
 * Only explicitly self-directed reflection can fall back to that thought. */
export function commitSubjectiveJudgments(store:Store,turn:CharacterTurn,context:CharacterContext,prepared:PreparedCharacterPrompt,runId:string,now:number,currentUserEventId?:string):void {
  validateSubjectiveRevisions(turn,prepared);
  assertSubjectiveContextCurrent(store,prepared,now,currentUserEventId);
  const sources=(evidence:Parameters<typeof bindSubjectiveEvidence>[2],allowSingleCurrent=true,requireDirect=false)=>bindSubjectiveEvidence(store,prepared.evidence,evidence,now,{currentUserEventId,allowSingleCurrent,requireDirect}).sourceIds;
  const subjectBindings=Object.fromEntries([['用户','user'],['自己','character'],...prepared.references.actors.map(item=>[item.name,item.id])]);
  if(turn.psychology.understandings?.length){
    const updates=turn.psychology.understandings;
    const sourcesByUpdate=updates.map(update=>{
      const bound=sources(update.evidence);
      if(bound.length)return update.kind==='self'?bound:groundedUnderstandingSources(store,bound,update.evidence,prepared,now,currentUserEventId);
      if(update.kind==='self')return [`${runId}:0`];
      throw new Error('对这个对象的新理解需要引用本轮已经看到的原文；没有新输入时，可以先回想对应经历。');
    });
    commitUnderstandings(store,updates,{runId,triggerEventId:context.trigger.id,sourceIds:[],sourcesByUpdate,currentUserEventId},now);
  }
  if(turn.psychology.relationships?.length){
    const updates=turn.psychology.relationships;
    const sourcesByUpdate=updates.map(update=>{
      const bound=sources(update.evidence,update.basis==='experience',update.basis==='experience');
      if(bound.length)return bound;
      if(update.revises&&update.basis!=='experience')return sources([{text:update.revises,source:'reflection'}],false);
      throw new Error('关系变化需要引用已知经历；重新理解旧事也请指出原有看法或其依据。');
    });
    commitRelationships(store,updates,{runId,triggerEventId:context.trigger.id,sourcesByUpdate,counterSourcesByUpdate:updates.map(update=>update.counterEvidence?sources(update.counterEvidence,false):[]),subjectBindings,currentUserEventId},now);
  }
  if(turn.psychology.threads?.length){
    const sourcesByUpdate=turn.psychology.threads.map(update=>{
      const bound=sources(update.evidence);
      // A self-authored plan/choice is real as a thought, never as an outcome.
      return bound.length?bound:[`${runId}:0`];
    });
    commitExperienceThreads(store,turn.psychology.threads,{runId,triggerEventId:context.trigger.id,sourcesByUpdate,subjectBindings,currentUserEventId},now);
  }
  if(turn.psychology.choice||turn.psychology.practiceUpdates?.length){
    const selfSources=(evidence:Parameters<typeof sources>[0])=>{const ids=sources(evidence);return ids.length?ids:[`${runId}:0`];};
    commitBehaviorContinuity(store,turn.psychology.choice,turn.psychology.practiceUpdates??[],{runId,triggerEventId:context.trigger.id,currentUserEventId,
      choiceSourceIds:turn.psychology.choice?selfSources(turn.psychology.choice.evidence):[],sourcesByPracticeUpdate:(turn.psychology.practiceUpdates??[]).map(item=>selfSources(item.evidence)),
      shownCandidateReferences:prepared.evidence.items.flatMap(item=>item.behavior?.kind==='candidate'&&item.completeCandidate?[item.behavior]:[]).filter((item,index,items)=>items.findIndex(other=>other.version===item.version&&other.entry.candidate===item.entry.candidate)===index)},now);
  }
  if(turn.psychology.commonGround?.length){
    const updates=turn.psychology.commonGround;
    const visibleRevisions:CommonGroundView[]=prepared.evidence.items.flatMap(item=>item.commonGround?[item.commonGround]:[]);
    commitCommonGround(store,updates,{runId,triggerEventId:context.trigger.id,sourcesByUpdate:updates.map(update=>sources(update.evidence)),subjectBindings,currentUserEventId,visibleRevisions,expectedStateVersion:context.state.version},now);
  }
}

export function claimCharacterLegacyDelta(store:Store,delta:{trust:number;familiarity:number;affinity:number},prepared:PreparedCharacterPrompt,runId:string,eventId:string,at:number,currentUserEventId?:string){
  const source=bindSubjectiveEvidence(store,prepared.evidence,undefined,at,{currentUserEventId,allowSingleCurrent:true});
  // Old numeric outputs cannot express which interpretation changed. With no
  // unambiguous new perception they have no authority to accumulate again.
  if(!source.sourceIds.length)return undefined;
  return claimLegacyRelationshipDelta(store,delta,{runId,triggerEventId:eventId,sourceIds:source.sourceIds,currentUserEventId},at);
}
