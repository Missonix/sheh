import { commitConnectionPlan } from './connection-plan.ts';
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider, NovelEntry } from './narrative-types.ts';
import type { Observation } from './types.ts';
import { effectiveSleeping, commitRestAction, canAttend, sleepSnapshot } from './sleep-state.ts';
import { attentionToken } from './message-awareness.ts';
import { updateNarrativeMind, NARRATION_MAX_AGE_MS } from './narrative-time.ts';
import { commitNarrativeIntentions } from './narrative-intentions.ts';
import { appendNovel, commitNarrator, commitPerception, narrativeMind, narratorContext, perceptionContext } from './narrative-store.ts';
import { validateNarratorDecision, validatePerceptionDecision } from './narrative.ts';
import { freshPerceptionSource, narrativeRetryDelay, perceptionHasExpired, recoverNarrativeStages, supersedePerception } from './narrative-recovery.ts';
import { saveSemanticCalls, markSemanticDirty } from './semantic-store.ts';
import { clearConversation } from './conversation.ts';
import { OpenClawError } from './providers/openclaw.ts';
import { modelCorrectionHint, modelRetryDelay } from './model-retry.ts';
import { isOutputLimitFailureMessage } from './providers/openclaw-diagnostics.ts';
import { withForegroundRouteAudit } from './providers/foreground.ts';
import { recordEmbodiedAttempt } from './action-outcomes.ts';

export const narrativeEnabled=(store:Store)=>store.config.lifeEnabled!==false&&store.config.lifeEngine==='narrative';
const errorText=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,800);

/** A display/context preview only. Authoritative actions and events retain the full receipt. */
export function boundedEvidence(value:unknown,maximumBytes=12_000):unknown {
  if(!Number.isSafeInteger(maximumBytes)||maximumBytes<128)throw new Error('Evidence preview budget must be at least 128 bytes');
  const serialized=JSON.stringify(value);
  if(serialized===undefined)return null;
  const originalBytes=Buffer.byteLength(serialized);
  if(originalBytes<=maximumBytes)return value;
  const preview=(length:number)=>({truncated:true,originalBytes,format:'json-prefix',preview:serialized.slice(0,length)});
  let low=0,high=Math.min(serialized.length,maximumBytes);
  while(low<high){const middle=Math.ceil((low+high)/2);if(Buffer.byteLength(JSON.stringify(preview(middle)))<=maximumBytes)low=middle;else high=middle-1;}
  return preview(low);
}

/** Historical records stay intact. Imported messages remain exact evidence, never freshly invented scenes. */
export function migrateNarrative(store:Store,now:number):void {
  if(!narrativeEnabled(store)||store.get('narrative_migration'))return;
  store.transaction(()=>{
    const messages=store.messages(0,100000);
    for(const message of messages)appendNovel(store,{id:`import-message:${message.id}`,at:message.createdAt,sourceEventId:message.sourceEventId,
      author:message.direction==='in'?'user':'runtime',kind:message.direction==='in'?'user_message':'delivery',text:message.text,
      actorId:message.direction==='in'?'user':'character',knownBy:['character','user'],sourceIds:[message.sourceEventId],details:{messageId:message.id,imported:true,disposition:message.direction==='in'?'received':'stored'}});
    const mind=narrativeMind(store,now);
    const life=store.get<any>('life');
    mind.intentions=[...store.state.goals.filter(goal=>goal.status==='active').map(goal=>goal.title),...(life?.planned??[]).map((plan:any)=>plan.title)].filter(Boolean).slice(0,12);
    mind.focus='根据已有经历和当前输入，自己决定接下来做什么。';
    store.set('narrative_mind',mind);
    // Old template prose is still inspectable, but is not fed back as new lived experience.
    const legacyWorld=(store.db.prepare('SELECT body FROM world_events ORDER BY occurred_at DESC,rowid DESC LIMIT 12').all() as any[]).reverse();
    for(const row of legacyWorld){const event=JSON.parse(row.body);appendNovel(store,{id:`import-world:${event.id}`,at:event.at,sourceEventId:event.id,author:'runtime',kind:'migration',
      text:`历史世界记录（旧引擎）：${event.title}。${event.detail}`,knownBy:[],sourceIds:[event.id],details:{imported:true,legacyWorld:true}});}
    store.db.prepare("UPDATE events SET status='superseded',error='已迁移到叙事引擎；旧生活调度保留为历史' WHERE kind IN ('world_generation','world','life','wake') AND status IN ('pending','running','failed')").run();
    store.db.prepare("UPDATE life_experiences SET share_status='dismissed' WHERE share_status='pending'").run();
    const migration={at:now,version:1,importedMessages:messages.length,importedWorldEvents:legacyWorld.length,note:'历史原表完整保留；小说接管生活推进，原始交流按原文导入。旧活动模板不再续写。'};
    appendNovel(store,{id:'narrative-migration:v1',at:now,sourceEventId:'migration',author:'runtime',kind:'migration',text:migration.note,knownBy:[],sourceIds:[],details:migration});
    store.set('narrative_migration',migration);store.set('next_narrative_at',now);store.set('next_wake_at',now);
    const state=store.state;state.version++;store.set('state',state);
  });
}

/** Timers only enqueue work. They cannot create prose, resolve intentions or confirm tool success. */
export function queueNarration(store:Store,now:number):void {
  if(store.config.paused)return;
  recoverNarrativeStages(store,now);
  const due=store.get<number>('next_narrative_at')??now;
  if(due>now||store.db.prepare("SELECT id FROM events WHERE kind='narration' AND status IN ('pending','running')").get())return;
  store.enqueue('narration',{reason:store.get<string>('narrative_next_reason')??'世界继续发生变化'},`narration:${randomUUID()}`,now);
}

export async function runNarrativeStage(store:Store,provider:NarrativeProvider,row:any,clock:()=>number,closed:()=>boolean=()=>false):Promise<void> {
  if(store.config.paused||closed())return;
  const now=clock(),version=store.state.version,runId=randomUUID(),purpose=row.kind==='narration'?'narrator':'perception',capturedAttention=attentionToken(store,clock());
  if(purpose==='perception'&&!canAttend(store,now))return;
  const current=store.db.prepare('SELECT * FROM events WHERE id=?').get(row.id) as any;
  if(!current||current.status!=='pending'||current.due_at>now)return;
  row=current;
  if(perceptionHasExpired(store,row,now)){
    store.transaction(()=>supersedePerception(store,row,now));return;
  }
  const claimed=store.transaction(()=>{
    const claim=store.db.prepare("UPDATE events SET status='running',attempts=attempts+1 WHERE id=? AND status='pending' AND due_at<=?").run(row.id,now);
    if(!claim.changes)return false;
    store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,?,?,'running',?)").run(runId,row.id,version,now,purpose);
    return true;
  });
  if(!claimed)return;
  let usage:unknown;
  try {
    const previousError=modelCorrectionHint(row.error);
    const context=purpose==='narrator'?narratorContext(store,now,JSON.parse(row.body).reason??'世界推进',previousError)
      :perceptionContext(store,now,JSON.parse(row.body).sourceIds??[],previousError);
    if ('chapters' in context && !row.error) {
      // A manual retry clears the event error. Only its immediate predecessor
      // can authorize truncation recovery, including after process restart.
      const last = store.db.prepare(`SELECT status,error FROM runs WHERE event_id=? AND purpose='narrator' AND id!=?
        ORDER BY rowid DESC LIMIT 1`).get(row.id,runId) as {status:string;error:string|null}|undefined;
      if (last?.status === 'failed' && isOutputLimitFailureMessage(last.error)) context.previousOutputTruncated = true;
    }
    const result=await withForegroundRouteAudit(store,runId,async()=>purpose==='narrator'?provider.narrate(context as any):provider.perceive(context as any));usage=result.usage;
    if(closed())return;
    if(result.inferenceSteps?.length){saveSemanticCalls(store,'perception',result.inferenceSteps,clock(),runId);store.db.prepare('UPDATE runs SET decision=? WHERE id=?').run(JSON.stringify({inferenceSteps:result.inferenceSteps}),runId);}
    const decision=purpose==='narrator'?validateNarratorDecision(result.decision,context as any):validatePerceptionDecision(result.decision,context as any);
    const at=clock();
    store.transaction(()=>{
      if(store.state.version!==version||store.config.paused||attentionToken(store,at)!==capturedAttention){
        store.db.prepare("UPDATE events SET status='pending',error='状态已变化，重新读取当前场景' WHERE id=? AND status='running'").run(row.id);
        store.db.prepare("UPDATE runs SET status='stale',finished_at=?,usage=?,error='状态已变化，内容未入账' WHERE id=?").run(at,JSON.stringify(usage??{}),runId);return;
      }
      if(purpose==='narrator'&&(at<context.now||at-context.now>NARRATION_MAX_AGE_MS)){
        store.db.prepare("UPDATE events SET status='superseded',error='生成期间场景已过期，重新确认当前世界' WHERE id=? AND status='running'").run(row.id);
        store.db.prepare("UPDATE runs SET status='stale',finished_at=?,usage=?,error='生成期间场景已过期；旧场景未入账' WHERE id=?").run(at,JSON.stringify(usage??{}),runId);
        store.set('next_narrative_at',at);store.set('narrative_next_reason','上轮生成时场景已过期。只确认眼前变化，不重放过去或补造离线经历。');return;
      }
      if(purpose==='perception'&&(perceptionHasExpired(store,row,at)||(decision as any).observations.some((item:any)=>item.sourceIds.some((id:string)=>!freshPerceptionSource(store,id,at))))){
        supersedePerception(store,row,at);
        store.db.prepare("UPDATE runs SET status='stale',finished_at=?,usage=?,error='模型返回时感知来源已过期；内容未入账，重新观察当前世界' WHERE id=?").run(at,JSON.stringify(usage??{}),runId);return;
      }
      if(purpose==='narrator'){
        const sourceIds=commitNarrator(store,decision as any,row.id,runId,at,context as any);
        if(sourceIds.length)store.enqueue('perception',{sourceIds},`perception:${runId}`,at);
      }else{
        const observations=commitPerception(store,decision as any,row.id,runId,at,context as any);
        if(observations.length)store.enqueue('observation',{observations:observations.map(item=>({id:item.id,text:item.text,sense:item.details?.sense}))},`observation:${runId}`,at);
      }
      store.set('narrative_error',null);store.set('last_error',null);
      store.db.prepare("UPDATE events SET status='done',error=NULL WHERE id=?").run(row.id);
      store.db.prepare("UPDATE runs SET status='completed',finished_at=?,decision=?,usage=? WHERE id=?").run(at,JSON.stringify({...decision,adjustments:result.adjustments??[],...(result.inferenceSteps?{inferenceSteps:result.inferenceSteps}:{})}),JSON.stringify(usage??{}),runId);
    });
  }catch(error){
    if(closed())return;
    const steps=(error as any)?.inferenceSteps;if(Array.isArray(steps)&&steps.length<=3){saveSemanticCalls(store,'perception',steps,clock(),runId);store.db.prepare('UPDATE runs SET decision=? WHERE id=?').run(JSON.stringify({inferenceSteps:steps}),runId);}
    const message=errorText(error),attempt=row.attempts+1,at=clock();
    store.transaction(()=>{
      store.db.prepare("UPDATE events SET status='pending',due_at=?,error=? WHERE id=? AND status='running'").run(at+modelRetryDelay(error,attempt,narrativeRetryDelay(attempt)),message,row.id);
      store.db.prepare("UPDATE runs SET status='failed',finished_at=?,usage=?,error=? WHERE id=?").run(at,JSON.stringify(error instanceof OpenClawError?{...error.usage,...(error.raw?{failure:error.raw}:{})}:usage??{}),message,runId);
      store.set('narrative_error',message);store.set('last_error',message);
    });
  }
}

/** Called inside the same transaction as state, reminders and the real message outbox. */
export function commitCharacterNovel(store:Store,turn:CharacterTurn,trigger:Observation,runId:string,at:number,reminderOperation?:unknown,capturedContext?:CharacterContext):void {
  if(!canAttend(store,at)&&!(trigger.kind==='dream'&&sleepSnapshot(store,at).stage==='rem'&&!turn.speech.length&&!turn.actions.length))throw new Error('睡眠中没有清醒交流资格；不能通过输出反向唤醒');
  if(capturedContext)commitNarrativeIntentions(store,turn.psychology,capturedContext,runId,at);
  let ordinal=0;
  const write=(kind:NovelEntry['kind'],text:string,knownBy:string[],details?:Record<string,unknown>)=>appendNovel(store,{id:`${runId}:${ordinal++}`,at,sourceEventId:trigger.id,author:'character',kind,text,actorId:'character',knownBy,sourceIds:[trigger.id],...(details?{details}:{})});
  write('psychology',turn.psychology.text,['character']);
  if(turn.psychology.connection)commitConnectionPlan(store,turn.psychology.connection,at,`${runId}:0`);
  if(turn.psychology.dream)write('dream',turn.psychology.dream,['character']);
  let userOrdinal=0,worldAffected=false;
  for(const speech of turn.speech){
    const message=speech.to==='user'?store.db.prepare("SELECT id FROM messages WHERE batch_id=? AND ordinal=?").get(runId,userOrdinal++) as {id:number}|undefined:undefined;
    write('speech',speech.text,['character',speech.to],{to:speech.to,...(message?{messageId:message.id,disposition:'stored'}:{disposition:'fictional'})});
    if(speech.to!=='user')worldAffected=true;
  }
  for(const action of turn.actions){
    if(action.kind==='embodied'){
      const attempt=action.outcome!=='direct'||action.mode==='interaction';
      const entry=write('embodied',attempt?`开始尝试：${action.text}\n这段记录描述尝试，外界结果尚未确认。`:action.text,['character',...(action.targetId?[action.targetId]:[])],
        {mode:action.mode,targetId:action.targetId??null,disposition:attempt?'attempt':'direct',outcome:attempt?'attempt':'direct',...(attempt?{attemptText:action.text}:{})});
      if(attempt)recordEmbodiedAttempt(store,entry,action.text,action.targetId);
      if(attempt)worldAffected=true;
    }else if(action.kind==='tool'){
      const saved=store.db.prepare('SELECT id FROM actions WHERE source_event_id=? ORDER BY rowid DESC LIMIT 1').get(trigger.id) as {id:string}|undefined;
      write('tool_request',`准备执行 ${action.tool}，等待实际执行回执。`,['character'],{tool:action.tool,args:boundedEvidence(action.args,8000),actionId:saved?.id,disposition:'requested'});
    }else if(action.kind==='rest'){
      const before=sleepSnapshot(store,at),rest=commitRestAction(store,action,trigger.id,runId,at);
      const continued=action.action==='sleep'&&before.periodId===rest.periodId;
      write('embodied',action.action==='sleep'?(continued?`继续原来的休息，保留原定醒来时间。${action.reason}`:`开始休息，计划睡 ${action.durationMinutes} 分钟。${action.reason}`):`结束休息，保持清醒。${action.reason}`,['character'],{mode:'self',disposition:'fictional',rest});worldAffected=true;
    }else write('reminder',action.reason,['character'],{operation:reminderOperation??null,action:action.action});
  }
  const psyche=turn.psychology,mind=updateNarrativeMind(narrativeMind(store,at),psyche,at);
  if(psyche.location!==undefined)worldAffected=true;
  if(psyche.driveDelta)for(const key of ['curiosity','shareDesire','socialNeed'] as const)mind.drives[key]=Math.min(1,Math.max(0,mind.drives[key]+(psyche.driveDelta[key]??0)));
  mind.updatedAt=at;store.set('narrative_mind',mind);
  if(worldAffected){store.set('next_narrative_at',at);store.set('narrative_next_reason','角色刚刚说话或采取了行动，世界与 NPC 根据各自所知作出回应。');}
}

export function resetNarrativeContext(store:Store,now:number):void {
  clearConversation(store,now,'记忆已调整，旧交流工作区不再用于输入');
  if(!narrativeEnabled(store))return;
  const seq=Number((store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM narrative_entries').get() as any).n);
  store.set('narrative_context_cutoff',seq);store.set('narrative_continuity','');store.set('narrative_continuity_scene_at',null);store.set('narrative_continuity_updated_at',null);store.set('narrative_cast',[]);
  const mind=narrativeMind(store,now);mind.focus='根据当前有效记忆，重新确认眼前的事情。';mind.intentions=[];mind.location='尚未确认';store.set('narrative_mind',mind);
  store.db.prepare("UPDATE events SET status='superseded',error='机主修改了记忆，旧场景不再用作输入' WHERE kind IN ('narration','perception','observation','wake') AND status IN ('pending','running')").run();
  store.set('next_narrative_at',now);store.set('next_wake_at',now);
  markSemanticDirty(store,now);
}
