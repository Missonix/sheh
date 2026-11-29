import { randomUUID } from 'node:crypto';
import { withForegroundRouteAudit } from './providers/foreground.ts';
import { OpenClawError } from './providers/openclaw.ts';
import type { Store } from './store.ts';
import type { LifeExperience, LifeState } from './life-types.ts';
import type { WorldContext, WorldGenerationResult, WorldProvider } from './world-types.ts';
import { commitWorldDecision, worldSnapshot } from './world.ts';
import { advanceStoredLife, cognitionLifeContext } from './life-runtime.ts';
import { advanceCausalLife, resolveCausalActivity } from './causal-life.ts';

const MINUTE=60_000;

/** Enqueue a durable world turn, without inventing an incident on the clock path. */
export function queueWorldGeneration(store:Store,now:number):void {
  if(store.config.paused||store.config.lifeEnabled===false||store.config.lifeEngine==='legacy')return;
  const life=store.get<LifeState>('life');
  if(!life)return;
  const activityDue=life.current.status==='awaiting_outcome'?life.current.endsAt:Infinity;
  const due=Math.min(store.get<number>('next_world_at')??now,activityDue);
  if(due>now||store.db.prepare("SELECT id FROM events WHERE kind='world_generation' AND status IN ('pending','running','failed')").get())return;
  store.enqueue('world_generation',{reason:activityDue<=now?'活动时段结束，需要判定实际进展和后果':'独立世界推进到期'},`world-generation:${store.get<number>('world_revision')??0}:${due}`,now);
}

/** One model call, one transaction; world output never impersonates a character decision. */
export async function runWorldTurn(store:Store,provider:WorldProvider,row:any,now:()=>number):Promise<void> {
  const at=now(),version=store.state.version,runId=randomUUID();
  const previousError=row.error??(store.db.prepare("SELECT error FROM runs WHERE event_id=? AND status='failed' ORDER BY rowid DESC LIMIT 1").get(row.id) as {error:string}|undefined)?.error;
  const context:WorldContext={instanceId:store.config.id,persona:store.persona,now:at,world:worldSnapshot(store),
    life:cognitionLifeContext(store,at)!,goals:store.state.goals,memories:store.contextMemories('当前世界与目标'),
    recentMessages:store.contextMessages(),...(previousError?{previousError}:{})};
  let attempts=0;
  const claimed=store.transaction(()=>{
    const claim=store.db.prepare("UPDATE events SET status='running',attempts=attempts+1 WHERE id=? AND kind='world_generation' AND status='pending' AND due_at<=?").run(row.id,at);
    if(!claim.changes)return false;
    attempts=(store.db.prepare('SELECT attempts FROM events WHERE id=?').get(row.id) as {attempts:number}).attempts;
    store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,?,?,'running','world')").run(runId,row.id,version,at);
    return true;
  });
  if(!claimed)return;
  let usage:WorldGenerationResult['usage'];
  const stale=(committedAt:number,reason:string)=>store.transaction(()=>{
    store.db.prepare("UPDATE events SET status='pending',due_at=?,error=? WHERE id=? AND status='running'").run(committedAt,reason,row.id);
    store.db.prepare("UPDATE runs SET status='stale',finished_at=?,error=?,usage=? WHERE id=?").run(committedAt,reason,JSON.stringify(usage??{}),runId);
  });
  try {
    const result=await withForegroundRouteAudit(store,runId,()=>provider.generateWorld(context));
    usage=result.usage;
    const returnedAt=now();
    if(store.state.version!==version||store.config.paused){
      stale(returnedAt,'状态已变化，世界决定未提交');
      return;
    }
    const before=store.get<LifeState>('life')!;
    const advanced=advanceCausalLife(before,{instanceId:store.config.id,persona:store.persona,character:store.state,memories:context.memories,now:returnedAt});
    const phaseChanged=context.life.current.id!==advanced.life.current.id||context.life.current.status!==advanced.life.current.status
      ||context.life.current.kind!==advanced.life.current.kind;
    if(phaseChanged){
      // Calendar progression is real scheduler state, while the in-flight fictional
      // result belongs to an activity/sleep phase that can no longer receive it.
      advanceStoredLife(store,returnedAt);
      stale(returnedAt,'活动或睡眠时段已变化，旧世界结果未提交；请根据当前活动重新判定');
      return;
    }
    store.transaction(()=>{
      const committedAt=returnedAt;
      if(store.state.version!==version||store.config.paused){
        store.db.prepare("UPDATE events SET status='pending',due_at=? WHERE id=? AND status='running'").run(committedAt,row.id);
        store.db.prepare("UPDATE runs SET status='stale',finished_at=?,error='状态已变化，世界决定未提交',usage=? WHERE id=?").run(committedAt,JSON.stringify(usage??{}),runId);
        return;
      }
      const worldEvent=commitWorldDecision(store,result.decision,context,runId,committedAt);
      if(worldEvent){
        const life=store.get<LifeState>('life')!;
        if(worldEvent.kind==='activity_outcome'){
          const resolved=resolveCausalActivity(life,worldEvent,{instanceId:store.config.id,persona:store.persona,character:store.state,memories:context.memories,now:committedAt});
          store.set('life',resolved.life);store.saveLifeExperiences(resolved.experiences,committedAt);
        }else{
          const experience:LifeExperience={id:worldEvent.id,at:worldEvent.at,activityId:worldEvent.activityId??life.current.id,
            activityKind:life.current.kind,kind:worldEvent.kind==='activity_progress'?'small_event':worldEvent.kind,
            source:worldEvent.kind==='dream'?'dream':'world_generation',title:worldEvent.title,detail:worldEvent.detail,
            causes:worldEvent.causes,goalIds:life.current.goalIds,emotionDelta:{valence:0,arousal:0},salience:0.55};
          store.saveLifeExperiences([experience],committedAt);
        }
      }
      store.db.prepare("UPDATE events SET status='done',error=NULL WHERE id=?").run(row.id);
      store.db.prepare("UPDATE runs SET status='completed',finished_at=?,decision=?,usage=? WHERE id=?").run(committedAt,
        JSON.stringify({...result.decision,worldEventId:worldEvent?.id??null,adjustments:result.adjustments??[],messageDisposition:'world_observation'}),JSON.stringify(result.usage??{}),runId);
      store.set('world_error',null);
    });
  }catch(error){
    if(error instanceof OpenClawError && error.usage)usage=error.usage;
    const message=(error instanceof Error?error.message:'世界生成失败').replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,800);
    store.transaction(()=>{
      store.db.prepare("UPDATE events SET status=?,due_at=?,error=? WHERE id=? AND status='running'").run(attempts>=5?'failed':'pending',now()+Math.min(60,2**attempts)*MINUTE,message,row.id);
      store.db.prepare("UPDATE runs SET status='failed',finished_at=?,error=?,usage=? WHERE id=?").run(now(),message,JSON.stringify(usage??{}),runId);
      store.set('world_error',message);
    });
  }
}
