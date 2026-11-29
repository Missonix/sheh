import type { Store } from './store.ts';
import { advanceLife, changeLifePlan, createLifeState } from './life.ts';
import { advanceCausalLife, changeCausalLifePlan, createCausalLifeState, migrateCausalLife } from './causal-life.ts';
import { evolveState, isSleeping } from './domain.ts';
import type { CharacterState, Decision, Observation } from './types.ts';
import type { LifeContext, LifeExperience, LifeState } from './life-types.ts';

const MINUTE=60_000;
const REFLECTION_GAP=45*MINUTE;
const clamp=(n:number,min=0,max=1)=>Math.max(min,Math.min(max,n));
export const causalLifeEnabled=(store:Store)=>store.config.lifeEnabled!==false&&store.config.lifeEngine!=='legacy'&&store.config.lifeEngine!=='narrative';

export function contactWindow(store:Store,now:number):NonNullable<LifeContext['contact']> {
  return {canSend:!store.config.paused,unansweredBatches:store.get<number>('unanswered_batches')??0,
    lastContactAt:store.get<number>('last_contact_at'),...(store.config.paused?{reason:'管理员已明确暂停角色'}:{})};
}

function affect(state:CharacterState,experiences:LifeExperience[]):void {
  const valence=experiences.reduce((total,event)=>total+event.emotionDelta.valence,0);
  const arousal=experiences.reduce((total,event)=>total+event.emotionDelta.arousal,0);
  state.emotion.valence=clamp(state.emotion.valence+clamp(valence,-0.2,0.2),-1,1);
  state.emotion.arousal=clamp(state.emotion.arousal+clamp(arousal,-0.2,0.2));
}

function queueReflection(store:Store,now:number,reason:string):void {
  if(isSleeping(store.persona,now))return;
  const cutoff=Math.max(store.get<number>('life_context_cutoff')??-1,store.get<number>('life_generation_started_at')??-1);
  const experienceIds=store.lifeExperiences(12,cutoff).map(item=>item.id);
  const last=store.get<number>('last_life_reflection_at');
  const arrival=store.db.prepare("SELECT id FROM events WHERE kind='arrival' AND status IN ('pending','running')").get();
  const due=Math.max(now,(last??(arrival?now:now-REFLECTION_GAP))+REFLECTION_GAP);
  const pending=store.db.prepare("SELECT id FROM events WHERE kind='life' AND status='pending' LIMIT 1").get() as any;
  const body=JSON.stringify({source:causalLifeEnabled(store)?'causal_life':'simulated_life',reason,experienceIds});
  if(pending)store.db.prepare('UPDATE events SET body=? WHERE id=?').run(body,pending.id);
  else store.enqueue('life',JSON.parse(body),`life:${store.get<LifeState>('life')!.revision}:${now}`,now,due);
}

/** Cheap timeline progression is committed independently of model success. */
export function advanceStoredLife(store:Store,now:number):void {
  if(store.config.lifeEnabled===false||store.config.lifeEngine==='narrative'||store.config.paused)return;
  const previous=store.get<LifeState>('life');
  if(!previous||previous.nextEventAt<=now||causalLifeEnabled(store)&&previous.schemaVersion!==2){
    const before=store.state, evolved=evolveState(before,store.persona,now);
    const context={
      instanceId:store.config.id,persona:store.persona,character:evolved,
      memories:store.contextMemories(previous?.current.detail??''),now,
    };
    const causal=causalLifeEnabled(store);
    const initial=previous?(causal&&previous.schemaVersion===1?migrateCausalLife(previous,context):previous)
      :(causal?createCausalLifeState(store.config.id,store.persona,now):createLifeState(store.config.id,store.persona,now));
    const result=causal?advanceCausalLife(initial,context):advanceLife(initial,context);
    store.transaction(()=>{
      if(causal&&previous?.schemaVersion===1){
        store.set('life_generation_started_at',now);
        store.set('life_migration',{at:now,from:'template',to:'causal',note:'旧经历保留为历史；未产生新的世界事实，不将模板活动当作已执行行动。'});
        store.set('next_world_at',now);
        store.db.prepare("UPDATE events SET status='superseded',error='已切换生活机制，旧模板观察仅保留审计' WHERE kind='life' AND status='pending'").run();
        store.enqueue('life',{source:'causal_life',reason:'结合当前目标、真实保留的计划与已有观察，重新决定接下来想做什么；可以形成新方向或保留休息。',experienceIds:[]},'causal-life-start:v2',now);
      }
      const inserted=store.saveLifeExperiences(result.experiences,now);
      store.set('life',result.life);
      affect(evolved,inserted);
      evolved.version=before.version+1;
      store.set('state',evolved);
      if(inserted.length)queueReflection(store,now,causal?'活动状态变化，按实际世界结果安排后续':inserted.some(e=>e.kind==='dream')?'睡醒后回顾梦境与生活变化':'生活活动推进，出现了新的细小经历');
    });
  }
  // A world-generated dream is interpreted by the character only after waking.
  const current=store.get<LifeState>('life');
  if(current&&!isSleeping(store.persona,now)){
    const lastReflection=store.get<number>('last_life_reflection_at')??-1;
    const cutoff=Math.max(store.get<number>('life_context_cutoff')??-1,store.get<number>('life_generation_started_at')??-1);
    const latest=store.lifeExperiences(1,cutoff)[0];
    if(latest&&latest.at>lastReflection&&!store.db.prepare("SELECT id FROM events WHERE kind='life' AND status IN ('pending','running')").get())
      queueReflection(store,now,'回顾尚未解释的生活经历');
  }
}

export function cognitionLifeContext(store:Store,now:number):LifeContext|undefined {
  const life=store.lifeContext(now);
  return life?{...life,engine:causalLifeEnabled(store)?'causal':'legacy',contact:contactWindow(store,now),reflectionNeeds:[
    ...(!store.state.goals.some(goal=>goal.status==='active')?['当前没有仍在推进的目标：可以基于欲望、经历或外部变化形成新方向，也可以明确选择休息。']:[]),
    ...(!life.planned.length?['还没有未来安排：考虑当前目标的下一步，或说明此刻保留空白的理由。']:[]),
    ...(life.current.status==='awaiting_outcome'?['活动时段结束，正在等待世界生成器给出实际进展或阻碍，尚不能声称完成。']:[]),
  ]}:undefined;
}

/** Invoked inside the same transaction as messages/state; it cannot claim an uncommitted share. */
export function commitLifeDecision(store:Store,decision:Decision,trigger:Observation,now:number,state:CharacterState,disposition:string) {
  const before=store.get<LifeState>('life');
  if(!before||store.config.lifeEnabled===false)return {};
  let life=structuredClone(before);
  // Settle elapsed simulated activity before an accepted change, never move an intention into the past.
  const context={instanceId:store.config.id,persona:store.persona,character:state,memories:store.contextMemories(life.current.detail),now};
  const causal=causalLifeEnabled(store);
  const advanced=causal?advanceCausalLife(life,context):advanceLife(life,context);
  life=advanced.life;
  affect(state,store.saveLifeExperiences(advanced.experiences,now));
  if(decision.lifePlan){
    const changed=causal?changeCausalLifePlan(life,decision.lifePlan,context,trigger.id):changeLifePlan(life,decision.lifePlan,trigger.id,now,store.persona);
    life=changed.life;
    affect(state,store.saveLifeExperiences(changed.experiences,now));
  }
  for(const key of ['curiosity','shareDesire','socialNeed'] as const)
    if(decision.driveDelta?.[key]!==undefined)life.drives[key]=clamp(life.drives[key]+decision.driveDelta[key]!);
  if(trigger.kind==='user_message')life.drives.socialNeed=clamp(life.drives.socialNeed*(causal?0.92:1)-(causal?0:0.08));
  const intent=decision.socialIntent;
  if(decision.messages.length&&disposition==='stored'){
    if(intent)for(const id of intent.experienceIds)store.db.prepare("UPDATE life_experiences SET share_status='shared',shared_at=? WHERE id=? AND share_status='pending'").run(now,id);
    // Replying to a question does not itself satisfy a desire to share another experience.
    if(intent?.kind==='share')life.drives.shareDesire=clamp(life.drives.shareDesire-0.18);
    if(!causal||trigger.kind==='user_message')life.drives.socialNeed=clamp(life.drives.socialNeed*(causal?0.92:1)-(causal?0:0.12));
  }
  if(intent||trigger.kind!=='user_message')store.set('last_social_decision',{
    kind:intent?.kind??(decision.messages.length?'share':'none'),reason:intent?.reason??decision.summary,
    experienceIds:intent?.experienceIds??[],at:now,disposition,
  });
  life.revision++;life.updatedAt=now;
  store.set('life',life);
  // A new attempt changes what the world should evaluate next, without inventing
  // progress or waiting for the old activity's unrelated world timer.
  if(causal&&life.current.status==='active'&&life.current.id!==before.current.id)
    store.set('next_world_at',Math.min(store.get<number>('next_world_at')??now,now));
  store.set('last_life_reflection_at',now);
  // A recent conversation already included these observations. New micro-events remain coalesced.
  store.db.prepare("UPDATE events SET due_at=MAX(due_at,?) WHERE kind='life' AND status='pending'").run(now+REFLECTION_GAP);
  return {lifeBefore:before,lifeAfter:life};
}
