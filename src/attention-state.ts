import type { Store } from './store.ts';
import type { CharacterContext } from './narrative-types.ts';

const MINUTE=60_000;
const clamp=(value:number)=>Math.min(1,Math.max(0,Number.isFinite(value)?value:0));
export interface AttentionState {
  version:1; updatedAt:number; load:number; engagement:number; lastStimulus:string|null;
  lastActiveAt:number|null; reasons:string[]; unresolvedCount:number;
}

/** A product model of attention strain, not a physiological measurement. No
 * token/byte count, model quota, or compaction receipt is an input to this law. */
export function evolveAttention(previous:AttentionState|undefined,context:CharacterContext,active=false):AttentionState {
  const now=context.now,prior=previous&&previous.updatedAt<=now?previous:undefined;
  const elapsed=prior?Math.min(24*60*MINUTE,Math.max(0,now-prior.updatedAt)):0;
  const stage=context.narrative.rest?.stage??'awake';
  const asleep=['light','deep','rem'].includes(stage);
  const condition=context.state.affect?.condition;
  const episode=context.conversation?.episode;
  const open=episode&&!['finish','cleared'].includes(episode.status)?new Set(episode.openPoints.filter(Boolean)).size:0;
  const persisted=(context.experienceThreads?.entries??[]).filter(item=>!['resolved','completed','abandoned','shelved'].includes(item.status));
  const unfinished=context.state.goals.filter(goal=>goal.status==='active').length+persisted.length;
  const unresolved=Math.min(12,open+unfinished);
  const fresh=active&&context.trigger.kind!=='dream'&&prior?.lastStimulus!==context.trigger.id;
  let engagement=(prior?.engagement??0)*Math.pow(.5,elapsed/((asleep?25:90)*MINUTE));
  if(fresh&&!asleep)engagement=clamp(engagement+.018);
  const semantic=clamp(clamp(condition?.attentionLoad??0)*.28+clamp(condition?.stress??0)*.18
    +clamp(condition?.rumination??0)*.18+Math.min(1,unresolved/6)*.16+engagement*.2);
  // Rest releases sustained effort, not unresolved facts or role-authored mood.
  const target=asleep?semantic*.2:semantic;
  const blend=prior?1-Math.pow(.5,elapsed/((asleep?20:12)*MINUTE)):0;
  const load=prior?clamp(prior.load+(target-prior.load)*blend):0;
  const reasons:string[]=[];
  if(open>1)reasons.push('这段交流还有几件事没有想清楚');
  if(unfinished>2)reasons.push('同时挂着几件尚未完成的事');
  if((condition?.stress??0)>.55)reasons.push('最近的压力仍在');
  if((condition?.rumination??0)>.55)reasons.push('有些事情反复萦绕心头');
  if((condition?.attentionLoad??0)>.55)reasons.push('自觉同时照顾多件事比较费力');
  if(engagement>.4)reasons.push('这段时间持续投入心力');
  return{version:1,updatedAt:now,load,engagement,lastStimulus:fresh?context.trigger.id:prior?.lastStimulus??null,
    lastActiveAt:fresh?now:prior?.lastActiveAt??null,reasons,unresolvedCount:unresolved};
}

export function refreshAttention(store:Store,context:CharacterContext,active=false):AttentionState {
  const previous=store.get<AttentionState>('character_attention_state');
  if(previous&&context.now<previous.updatedAt)return previous;
  const next=evolveAttention(previous,context,active);
  if(JSON.stringify(previous)!==JSON.stringify(next))store.set('character_attention_state',next);
  return next;
}

export function attentionCue(state:AttentionState,deliberation=.5):string|undefined {
  const parts:string[]=[];
  if(state.load>=.4&&state.reasons.length)parts.push(`${state.reasons.join('；')}。同时照顾多件事有些费力，可以先抓住眼前最重要的事，其余稍后理清。是否停一停或睡一会儿，仍结合自己的困意、身体状态和当前交流来决定。`);
  if(deliberation>=.75)parts.push('遇到重要而不确定的判断，倾向先核对相关经历和可能的反例，想不清楚时可以追问或继续回想。');
  return parts.length?parts.join('\n'):undefined;
}

export function attentionAllowance(base:number,state:AttentionState):number {
  return Math.max(Math.min(base,1024),Math.floor(base*(1-.4*clamp(state.load))));
}
