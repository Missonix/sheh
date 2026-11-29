import type { Store } from './store.ts';
import type { CharacterState, Persona } from './types.ts';
import { evolveState, isSleeping } from './domain.ts';

const MINUTE=60_000, HOUR=60*MINUTE;
const RETURN_TO_SLEEP=5*MINUTE, RETURN_SETTLING=2*MINUTE;
const clamp=(value:number,min=0,max=1)=>Math.max(min,Math.min(max,value));
export type SleepStage='awake'|'settling'|'light'|'deep'|'rem'|'briefly_awake';
export interface SleepFactors {tension?:number;rumination?:number}
export type RestAction = {kind:'rest';action:'sleep';durationMinutes:number;reason:string;sleepFactors?:SleepFactors}
  | {kind:'rest';action:'wake';reason:string};
export interface SleepProfile {settlingMinutes:number;cycleMinutes:number;briefWakeMinutes:number}
interface CurveFactors {arousal:number;tension:number;rumination:number;awakeHours:number;sleptLast24Hours:number;circadianSleepWindow:boolean}
interface CurveProfile extends SleepProfile {version:1;seed:number;pressure:number;factors:CurveFactors}
interface RestPeriod {id:string;mode:'sleeping'|'awake';started_at:number;ends_at:number;planned_until:number;awake_until:number;reason:string;source_event_id:string;run_id:string;curve_json:string|null;estimated:number}
interface BriefWake {id:string;period_id:string;started_at:number;ends_at:number;source_event_id:string}
export interface CharacterRestSnapshot {
  sleeping:boolean;source:'schedule'|'character'|'planned_wake';
  startedAt:number|null;plannedWakeAt:number|null;nextTransitionAt:number;
  reason:string;periodId?:string;usualSleep:{startHour:number;endHour:number};
  stage:SleepStage;depth:number;cycle:number;inertia:number;sleepPressure:number;factors:CurveFactors;
  revision:string;estimated:boolean;asleepAt:number|null;settlingMinutes:number;cycleMinutes:number;
}

function hash(text:string):number {let result=2166136261;for(const letter of text)result=Math.imul(result^letter.codePointAt(0)!,16777619);return result>>>0;}
function profile(store:Store):SleepProfile {
  const value=store.get<Partial<SleepProfile>>('sleep_profile')??{};
  const number=(input:unknown,fallback:number,min:number,max:number)=>typeof input==='number'&&Number.isFinite(input)?clamp(input,min,max):fallback;
  return{settlingMinutes:number(value.settlingMinutes,20,5,60),cycleMinutes:number(value.cycleMinutes,90,60,120),briefWakeMinutes:number(value.briefWakeMinutes,3,1,10)};
}
function neutralFactors():CurveFactors {return{arousal:0.35,tension:0,rumination:0,awakeHours:0,sleptLast24Hours:0,circadianSleepWindow:false};}
function decode(period:RestPeriod):CurveProfile {
  if(period.curve_json)return JSON.parse(period.curve_json) as CurveProfile;
  // Defensive fallback for read-only inspection of pre-migration records.
  return{version:1,seed:hash(period.id),settlingMinutes:20,cycleMinutes:90,briefWakeMinutes:3,pressure:0.5,factors:neutralFactors()};
}

export function initializeRestStorage(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS character_rest (
    id TEXT PRIMARY KEY,mode TEXT NOT NULL,started_at INTEGER NOT NULL,ends_at INTEGER NOT NULL,
    planned_until INTEGER NOT NULL,awake_until INTEGER NOT NULL,reason TEXT NOT NULL,
    source_event_id TEXT NOT NULL,run_id TEXT NOT NULL,curve_json TEXT,estimated INTEGER NOT NULL DEFAULT 0
  ); CREATE INDEX IF NOT EXISTS rest_time ON character_rest(started_at);
  CREATE TABLE IF NOT EXISTS character_rest_brief (
    id TEXT PRIMARY KEY,period_id TEXT NOT NULL,started_at INTEGER NOT NULL,ends_at INTEGER NOT NULL,source_event_id TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS rest_brief_time ON character_rest_brief(period_id,started_at);
  CREATE TABLE IF NOT EXISTS character_rest_resumes (id TEXT PRIMARY KEY,period_id TEXT NOT NULL,at INTEGER NOT NULL,source_event_id TEXT NOT NULL,reason TEXT NOT NULL);`);
  const columns=store.db.prepare('PRAGMA table_info(character_rest)').all() as {name:string}[];
  if(!columns.some(column=>column.name==='curve_json'))store.db.exec('ALTER TABLE character_rest ADD COLUMN curve_json TEXT');
  if(!columns.some(column=>column.name==='estimated'))store.db.exec('ALTER TABLE character_rest ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0');
  // Keep old intervals intact. The curve is an estimate, never evidence of past stages or dreams.
  const old=store.db.prepare("SELECT * FROM character_rest WHERE mode='sleeping' AND curve_json IS NULL").all() as unknown as RestPeriod[];
  const write=store.db.prepare('UPDATE character_rest SET curve_json=?,estimated=1 WHERE id=? AND curve_json IS NULL');
  for(const period of old)write.run(JSON.stringify(decode(period)),period.id);
}

/** Usual bedtime is a circadian input, never an automatic decision to sleep. */
export function nextScheduledSleepAt(persona:Persona,now:number):number {
  let previous=now,wasSleeping=isSleeping(persona,now);
  for(let at=now+30*MINUTE;at<=now+49*HOUR;at+=30*MINUTE){
    const sleeping=isSleeping(persona,at);
    if(!wasSleeping&&sleeping){
      for(let minute=Math.floor(previous/MINUTE)*MINUTE+MINUTE;minute<=at;minute+=MINUTE)if(isSleeping(persona,minute))return minute;
    }
    previous=at;wasSleeping=sleeping;
  }
  throw new Error('Could not determine the next scheduled bedtime');
}
function latestPeriod(store:Store,at:number):RestPeriod|undefined {
  return store.db.prepare('SELECT * FROM character_rest WHERE started_at<=? ORDER BY started_at DESC,rowid DESC LIMIT 1').get(at) as unknown as RestPeriod|undefined;
}
function briefPeriods(store:Store,period:RestPeriod):BriefWake[] {
  return store.db.prepare('SELECT * FROM character_rest_brief WHERE period_id=? ORDER BY started_at').all(period.id) as unknown as BriefWake[];
}
function curveAt(period:RestPeriod,at:number):{stage:SleepStage;depth:number;cycle:number} {
  if(period.mode!=='sleeping'||at<period.started_at||at>=period.ends_at)return{stage:'awake',depth:0,cycle:0};
  const curve=decode(period),elapsed=at-period.started_at,latency=Math.round(curve.settlingMinutes*MINUTE);
  if(elapsed<latency)return{stage:'settling',depth:0.24*clamp(elapsed/latency),cycle:0};
  const elapsedSleep=elapsed-latency,cycle=Math.floor(elapsedSleep/(curve.cycleMinutes*MINUTE));
  const phase=elapsedSleep/(curve.cycleMinutes*MINUTE)-cycle;
  const peak=clamp(0.88+0.08*(curve.pressure-0.5)-0.075*cycle,0.46,0.94);
  const knots=[[0,0.24],[0.14,0.42],[0.30,peak],[0.50,peak],[0.68,0.30],[0.80,0.18],[1,0.24]];
  let depth=0.24;
  for(let i=1;i<knots.length;i++)if(phase<=knots[i][0]){
    const left=knots[i-1],right=knots[i],x=clamp((phase-left[0])/(right[0]-left[0]));
    depth=left[1]+(right[1]-left[1])*x*x*(3-2*x);break;
  }
  const remStart=Math.max(0.68,0.86-cycle*0.025);
  return{stage:phase>=remStart&&phase<0.98?'rem':depth>=0.62?'deep':'light',depth,cycle:cycle+1};
}
function currentPoint(period:RestPeriod,at:number,briefs:BriefWake[]):{stage:SleepStage;depth:number;cycle:number;brief?:BriefWake;returningFrom?:BriefWake} {
  const point=curveAt(period,at);
  if(point.stage==='awake')return point;
  const latest=briefs.findLast(item=>item.started_at<=at);
  if(latest&&at<latest.ends_at)return{...point,stage:'briefly_awake',depth:0,brief:latest};
  if(latest&&at<latest.ends_at+RETURN_TO_SLEEP){
    // Rejoin the existing cycle smoothly: briefly waking does not restart the night.
    const elapsed=at-latest.ends_at,progress=clamp(elapsed/RETURN_TO_SLEEP);
    const depth=point.depth*progress*progress*(3-2*progress);
    const stage:SleepStage=elapsed<RETURN_SETTLING?'settling':depth>=0.62?'deep':'light';
    return{...point,stage,depth,returningFrom:latest};
  }
  return point;
}
function sleepingPoint(stage:SleepStage):boolean {return stage==='light'||stage==='deep'||stage==='rem';}
function nextBoundary(period:RestPeriod,at:number,briefs:BriefWake[]):number {
  const initial=currentPoint(period,at,briefs);
  if(initial.brief)return Math.min(initial.brief.ends_at,period.ends_at);
  if(initial.stage==='settling')return Math.min(initial.returningFrom?initial.returningFrom.ends_at+RETURN_SETTLING:period.started_at+Math.round(decode(period).settlingMinutes*MINUTE),period.ends_at);
  const nextBrief=briefs.find(item=>item.started_at>at)?.started_at??Infinity;
  const end=Math.min(period.ends_at,nextBrief);
  for(let check=at+MINUTE;check<=end+MINUTE;check+=MINUTE){
    const right=Math.min(check,end),point=currentPoint(period,right,briefs);
    if(point.stage!==initial.stage||point.cycle!==initial.cycle||right===end){
      let low=Math.floor(Math.max(at,right-MINUTE)),high=Math.ceil(right);
      while(high-low>1){const mid=Math.floor((low+high)/2),candidate=currentPoint(period,mid,briefs);if(candidate.stage===initial.stage&&candidate.cycle===initial.cycle)low=mid;else high=mid;}
      return Math.ceil(high);
    }
  }
  return end;
}
function recordedSleep(store:Store,from:number,to:number):{milliseconds:number;lastWake:number|null} {
  const rows=store.db.prepare("SELECT * FROM character_rest WHERE mode='sleeping' AND started_at<? AND ends_at>? ORDER BY started_at").all(to,from) as unknown as RestPeriod[];
  let milliseconds=0,lastWake:number|null=null;
  for(const period of rows){
    const start=Math.max(from,period.started_at+Math.round(decode(period).settlingMinutes*MINUTE)),end=Math.min(to,period.ends_at);
    if(end<=start)continue;
    let duration=end-start;
    for(const brief of briefPeriods(store,period))duration-=Math.max(0,Math.min(end,brief.ends_at+RETURN_SETTLING)-Math.max(start,brief.started_at));
    milliseconds+=Math.max(0,duration);
    lastWake=Math.max(lastWake??0,end);
  }
  return{milliseconds,lastWake};
}
function observedFactors(store:Store,at:number,factors:SleepFactors={}):{factors:CurveFactors;pressure:number} {
  const state=store.state,evolved=state?evolveNarrativeState(store,state,at):undefined;
  const slept=recordedSleep(store,at-24*HOUR,at),arousal=clamp(evolved?.emotion.arousal??0.35);
  let lastWake=slept.lastWake;
  if(lastWake===null){
    // An abandoned attempt to fall asleep is not a new waking time. Keep
    // looking through older episodes instead of erasing known wakefulness.
    const earlier=store.db.prepare("SELECT * FROM character_rest WHERE mode='sleeping' AND ends_at<=? ORDER BY ends_at DESC");
    for(const row of earlier.iterate(at)){
      const period=row as unknown as RestPeriod;
      if(period.started_at+Math.round(decode(period).settlingMinutes*MINUTE)<period.ends_at){lastWake=period.ends_at;break;}
    }
  }
  const awakeHours=lastWake===null?0:clamp((at-lastWake)/HOUR,0,24);
  // With no recorded history, do not invent a previous night of either sleep or wakefulness.
  const energy=clamp(evolved?.emotion.energy??0.5),pressure=clamp((1-energy)*0.65+awakeHours/16*0.35);
  return{pressure,factors:{arousal,tension:clamp(factors.tension??evolved?.affect?.condition?.tension??0),rumination:clamp(factors.rumination??evolved?.affect?.condition?.rumination??0),awakeHours,
    sleptLast24Hours:slept.milliseconds/HOUR,circadianSleepWindow:isSleeping(store.persona,at)}};
}
function createCurve(store:Store,id:string,at:number,factors:SleepFactors={}):CurveProfile {
  for(const value of Object.values(factors))if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>1)throw new Error('Sleep factors must be finite values between 0 and 1');
  const input=observedFactors(store,at,factors),settings=profile(store),seed=hash(id),variation=(seed/0xffffffff-0.5)*2;
  const settlingMinutes=clamp(settings.settlingMinutes+15*(input.factors.arousal-0.35)+20*input.factors.tension+15*input.factors.rumination
    -18*(input.pressure-0.5)-(input.factors.circadianSleepWindow?3:0)+variation,5,60);
  return{version:1,seed,...settings,settlingMinutes,...input};
}

export function sleepSnapshot(store:Store,now:number):CharacterRestSnapshot {
  const period=latestPeriod(store,now),active=period?.mode==='sleeping'&&now<period.ends_at;
  const curve=period?.mode==='sleeping'?decode(period):null;
  const input=active&&curve?{factors:curve.factors,pressure:curve.pressure}:observedFactors(store,now);
  const briefs=period?briefPeriods(store,period):[],point=period?currentPoint(period,now,briefs):{stage:'awake' as const,depth:0,cycle:0};
  const source=active?'character':period?.mode==='sleeping'?'planned_wake':period?'character':'schedule';
  let inertia=0;
  const awakening='brief' in point&&point.brief?point.brief:'returningFrom' in point?point.returningFrom:undefined;
  if(awakening){const prior=currentPoint(period!,awakening.started_at-1,briefs);inertia=clamp(prior.depth*(1-(now-awakening.started_at)/(20*MINUTE)));}
  else if(!active){
    const last=store.db.prepare("SELECT * FROM character_rest WHERE mode='sleeping' AND ends_at<=? ORDER BY ends_at DESC LIMIT 1").get(now) as unknown as RestPeriod|undefined;
    if(last&&now-last.ends_at<20*MINUTE)inertia=curveAt(last,last.ends_at-1).depth*(1-(now-last.ends_at)/(20*MINUTE));
  }
  const revision=`${period?.id??'no-rest'}:${point.stage}:${point.cycle}:${briefs.findLast(item=>item.started_at<=now)?.id??''}`;
  return{sleeping:sleepingPoint(point.stage),source,startedAt:period?.started_at??null,plannedWakeAt:active?period.planned_until:null,
    nextTransitionAt:active?nextBoundary(period,now,briefs):nextScheduledSleepAt(store.persona,now),
    reason:active?period.reason:source==='planned_wake'?'已到自己安排的醒来时间。':period?.reason??'常规作息只影响困意；是否休息由角色选择。',
    ...(period?{periodId:period.id}:{}),usualSleep:{...store.persona.sleep},stage:point.stage,depth:point.depth,cycle:point.cycle,
    inertia,sleepPressure:input.pressure,factors:input.factors,revision,estimated:Boolean(period?.estimated),
    asleepAt:curve&&period?period.started_at+Math.round(curve.settlingMinutes*MINUTE):null,
    settlingMinutes:curve?.settlingMinutes??profile(store).settlingMinutes,cycleMinutes:curve?.cycleMinutes??profile(store).cycleMinutes};
}
export function effectiveSleeping(store:Store,now:number):boolean {return sleepSnapshot(store,now).sleeping;}
export function canAttend(store:Store,now:number):boolean {return !effectiveSleeping(store,now);}
export function sleepBoundaryToken(store:Store,now:number):string {return sleepSnapshot(store,now).revision;}

/** Ordinary notifications can briefly wake light/REM sleep, never deep sleep. The caller decides if a stimulus was noticed. */
export function brieflyAwaken(store:Store,sourceEventId:string,at:number):CharacterRestSnapshot {
  const id=`brief:${sourceEventId}`;
  if(store.db.prepare('SELECT id FROM character_rest_brief WHERE id=?').get(id))return sleepSnapshot(store,at);
  const snapshot=sleepSnapshot(store,at),period=latestPeriod(store,at);
  if(!period||snapshot.stage==='deep'||snapshot.stage==='awake'||snapshot.stage==='briefly_awake'||snapshot.stage==='settling')return snapshot;
  const until=Math.min(period.ends_at,at+decode(period).briefWakeMinutes*MINUTE);
  store.db.prepare('INSERT OR IGNORE INTO character_rest_brief VALUES (?,?,?,?,?)').run(id,period.id,at,until,sourceEventId);
  store.set('rest_last_transition',at);store.set('phone_attention_until',0);
  return sleepSnapshot(store,at);
}

/** Called in the character commit transaction; retries use the same run ID. */
export function commitRestAction(store:Store,action:RestAction,sourceEventId:string,runId:string,at:number):CharacterRestSnapshot {
  const id=`${runId}:rest`;
  if(store.db.prepare('SELECT id FROM character_rest WHERE id=?').get(id)||store.db.prepare('SELECT id FROM character_rest_resumes WHERE id=?').get(id))return sleepSnapshot(store,at);
  if(!action.reason?.trim()||action.reason.length>1000)throw new Error('Rest needs a reason');
  if(action.action==='sleep'&&(!Number.isFinite(action.durationMinutes)||action.durationMinutes<1/60||action.durationMinutes>1440))throw new Error('Sleep duration must be between one second and 1440 minutes');
  const previous=sleepSnapshot(store,at);
  if(action.action==='sleep'&&(previous.stage==='briefly_awake'||(previous.stage==='settling'&&previous.cycle>0))&&previous.periodId){
    store.db.prepare('UPDATE character_rest_brief SET ends_at=? WHERE period_id=? AND started_at<=? AND ends_at>?').run(at,previous.periodId,at,at);
    store.db.prepare('INSERT INTO character_rest_resumes VALUES (?,?,?,?,?)').run(id,previous.periodId,at,sourceEventId,action.reason);
    store.set('rest_last_transition',at);store.set('phone_attention_until',0);
    return sleepSnapshot(store,at);
  }
  const end=action.action==='sleep'?at+Math.round(action.durationMinutes*MINUTE):nextScheduledSleepAt(store.persona,at);
  const awakeUntil=action.action==='sleep'?nextScheduledSleepAt(store.persona,end):end;
  const curve=action.action==='sleep'?createCurve(store,id,at,action.sleepFactors):null;
  store.db.prepare('UPDATE character_rest SET ends_at=? WHERE started_at<=? AND ends_at>?').run(at,at,at);
  store.db.prepare('UPDATE character_rest_brief SET ends_at=? WHERE started_at<=? AND ends_at>?').run(at,at,at);
  store.db.prepare(`INSERT INTO character_rest (id,mode,started_at,ends_at,planned_until,awake_until,reason,source_event_id,run_id,curve_json,estimated)
    VALUES (?,?,?,?,?,?,?,?,?,?,0)`).run(id,action.action==='sleep'?'sleeping':'awake',at,end,end,awakeUntil,action.reason,sourceEventId,runId,curve?JSON.stringify(curve):null);
  if(action.action==='sleep')store.db.prepare("UPDATE events SET status='superseded',error='角色选择休息；旧独立思考由本次休息结束后的回合接续。' WHERE kind='wake' AND status='pending'").run();
  store.set('rest_last_transition',at);store.set('phone_attention_until',0);
  return sleepSnapshot(store,at);
}

/** Use actual recorded sleep, not the clock's usual bedtime, to restore energy. */
export function evolveNarrativeState(store:Store,state:CharacterState,now:number):CharacterState {
  const next=evolveState(state,store.persona,now);
  if(now<=state.updatedAt)return next;
  const from=Math.max(state.updatedAt,now-7*24*HOUR);
  const periods=store.db.prepare(`SELECT * FROM character_rest WHERE started_at<? AND
    (started_at>=? OR id=(SELECT id FROM character_rest WHERE started_at<? ORDER BY started_at DESC,rowid DESC LIMIT 1))
    ORDER BY started_at,rowid`).all(now,from,from) as unknown as RestPeriod[];
  const briefMap=new Map(periods.map(period=>[period.id,briefPeriods(store,period)]));
  const boundaries=new Set<number>([from,now]);
  for(let at=(Math.floor(from/(15*MINUTE))+1)*15*MINUTE;at<now;at+=15*MINUTE)boundaries.add(at);
  for(const period of periods){
    const asleep=period.started_at+Math.round(decode(period).settlingMinutes*MINUTE);
    for(const at of [period.started_at,period.ends_at,asleep,...briefMap.get(period.id)!.flatMap(item=>[item.started_at,item.ends_at,item.ends_at+RETURN_SETTLING,item.ends_at+RETURN_TO_SLEEP])])if(at>from&&at<now)boundaries.add(at);
  }
  const points=[...boundaries].sort((a,b)=>a-b);let energy=state.emotion.energy;
  for(let i=1;i<points.length;i++){
    const left=points[i-1],right=points[i],mid=(left+right)/2,period=periods.findLast(item=>item.started_at<=mid);
    const sleeping=period?sleepingPoint(currentPoint(period,mid,briefMap.get(period.id)!).stage):false;
    energy=clamp(energy+(sleeping?0.08:-0.025)*(right-left)/HOUR);
  }
  next.emotion.energy=energy;return next;
}

/** Brief wakes expire by their recorded interval; natural wakes are enqueued once, never replayed as missed life. */
export function queueRestWake(store:Store,now:number):void {
  if(store.config.paused)return;
  const period=latestPeriod(store,now);
  if(!period||period.mode!=='sleeping'||period.ends_at!==period.planned_until||now<period.ends_at)return;
  const key=`rest-wake:${period.id}`;
  if(store.db.prepare('SELECT id FROM events WHERE dedup=?').get(key))return;
  store.transaction(()=>{
    store.db.prepare("UPDATE events SET status='superseded',error='合并到本次休息结束后的独立思考。' WHERE kind='wake' AND status='pending'").run();
    store.enqueue('wake',{reason:'已到自己安排的醒来时间；重新确认现在的时间和环境，不补造睡眠期间经历。',restPeriodId:period.id,plannedWakeAt:period.ends_at},key,now);
    store.set('rest_last_transition',period.ends_at);store.set('phone_attention_until',0);
  });
}
export function sleepDiagnostics(store:Store,now:number) {
  const snapshot=sleepSnapshot(store,now),period=latestPeriod(store,now),briefs=period?briefPeriods(store,period):[];
  const from=period?.mode==='sleeping'?period.started_at:now-30*MINUTE,to=period?.mode==='sleeping'?period.planned_until:now+30*MINUTE;
  const count=Math.min(240,Math.max(2,Math.ceil((to-from)/(5*MINUTE)))),curve:Array<{at:number;depth:number;stage:SleepStage}>=[];
  for(let i=0;i<=count;i++){const at=Math.round(from+(to-from)*i/count),point=period?currentPoint(period,at,briefs):{stage:'awake' as const,depth:0};curve.push({at,depth:point.depth,stage:point.stage});}
  return{...snapshot,curve,profile:profile(store)};
}
