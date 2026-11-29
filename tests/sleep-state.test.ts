import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { createInitialState } from '../src/domain.ts';
import { brieflyAwaken, canAttend, commitRestAction, effectiveSleeping, evolveNarrativeState, initializeRestStorage,
  queueRestWake, sleepBoundaryToken, sleepDiagnostics, sleepSnapshot } from '../src/sleep-state.ts';
import type { SleepFactors } from '../src/sleep-state.ts';

const MINUTE=60_000,HOUR=60*MINUTE,AFTERNOON=Date.parse('2026-09-20T07:00:00Z');
function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-sleep-state-'));
  let store=new Store(root);
  store.set('persona',JSON.parse(readFileSync(resolve('characters/linche.json'),'utf8')));
  store.set('config',{id:'sleeper',paused:false,clock:'test',testNow:AFTERNOON});
  store.set('state',createInitialState(store.persona,AFTERNOON));
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return{get store(){return store;},restart(){store.close();store=new Store(root);}};
}
function nap(store:Store,minutes=480,at=AFTERNOON,runId='nap',sleepFactors?:SleepFactors){
  return store.transaction(()=>commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:minutes,reason:'自主选择有明确结束时间的休息。',sleepFactors},'event',runId,at));
}

test('usual bedtime increases circadian sleep propensity but never forces sleep or restores energy',t=>{
  const {store}=fixture(t),midnight=Date.parse('2026-09-20T16:00:00Z');
  const snapshot=sleepSnapshot(store,midnight);
  assert.equal(snapshot.stage,'awake');assert.equal(snapshot.sleeping,false);assert.equal(snapshot.factors.circadianSleepWindow,true);
  assert.equal(canAttend(store,midnight),true);
  const state={...store.state,updatedAt:midnight,emotion:{...store.state.emotion,energy:0.4}};
  assert.ok(Math.abs(evolveNarrativeState(store,state,midnight+HOUR).emotion.energy-0.375)<1e-9);
});

test('rest begins with gradual settling, then cycles through light, deep and REM sleep',t=>{
  const {store}=fixture(t),initial=nap(store);
  assert.equal(initial.stage,'settling');assert.equal(initial.sleeping,false);assert.equal(canAttend(store,AFTERNOON),true);
  assert.ok(initial.settlingMinutes>=5&&initial.settlingMinutes<=60);
  const onset=initial.asleepAt!;
  assert.equal(sleepSnapshot(store,onset-1).stage,'settling');
  assert.equal(sleepSnapshot(store,onset).stage,'light');
  assert.equal(sleepSnapshot(store,onset+35*MINUTE).stage,'deep');
  assert.equal(canAttend(store,onset+35*MINUTE),false);
  assert.equal(sleepSnapshot(store,onset+80*MINUTE).stage,'rem');
  assert.equal(sleepSnapshot(store,onset+90*MINUTE).stage,'light');
  assert.equal(sleepSnapshot(store,onset+90*MINUTE).cycle,2);
  assert.ok(sleepSnapshot(store,onset+35*MINUTE).depth>sleepSnapshot(store,onset+5*90*MINUTE+35*MINUTE).depth);
});

test('sleep depth is continuous across stage and cycle boundaries and permissions change discretely',t=>{
  const {store}=fixture(t),initial=nap(store),onset=initial.asleepAt!;
  for(let at=onset;at<onset+5*90*MINUTE;at+=MINUTE){
    assert.ok(Math.abs(sleepSnapshot(store,at-1).depth-sleepSnapshot(store,at+1).depth)<0.00001,`continuous at ${at}`);
  }
  const light=sleepSnapshot(store,onset+MINUTE);
  assert.equal(light.revision,sleepBoundaryToken(store,onset+2*MINUTE),'time alone does not invalidate in-flight work');
  assert.notEqual(light.revision,sleepBoundaryToken(store,light.nextTransitionAt));
  assert.equal(sleepSnapshot(store,light.nextTransitionAt-1).stage,'light');
  assert.equal(sleepSnapshot(store,light.nextTransitionAt).stage,'deep');
});

test('tension and rumination prolong settling while arousal and sleep pressure use known state only',t=>{
  const calm=fixture(t).store,tense=fixture(t).store,tired=fixture(t).store;
  tired.set('state',{...tired.state,emotion:{...tired.state.emotion,energy:0.1}});
  const a=nap(calm,480,AFTERNOON,'same'),b=nap(tense,480,AFTERNOON,'same',{tension:0.8,rumination:0.5}),c=nap(tired,480,AFTERNOON,'same');
  assert.ok(b.settlingMinutes>a.settlingMinutes);assert.ok(c.settlingMinutes<a.settlingMinutes);
  assert.equal(a.factors.awakeHours,0,'missing history is not fabricated');
  assert.equal(a.factors.sleptLast24Hours,0);
  assert.equal(b.factors.tension,0.8);assert.equal(b.factors.rumination,0.5);
  assert.throws(()=>nap(calm,480,AFTERNOON,'bad',{tension:NaN}),/finite/);
});

test('recorded sleep and wake time influence pressure and settling',t=>{
  const {store}=fixture(t),sleep=nap(store,60),wake=AFTERNOON+HOUR;
  const immediately=sleepSnapshot(store,wake),later=sleepSnapshot(store,wake+10*HOUR);
  assert.ok(immediately.factors.sleptLast24Hours>0);
  assert.ok(Math.abs(immediately.factors.sleptLast24Hours-(60-sleep.settlingMinutes)/60)<1e-6);
  assert.equal(later.factors.awakeHours,10);assert.ok(later.sleepPressure>immediately.sleepPressure);
  const muchLater=sleepSnapshot(store,wake+30*HOUR);
  assert.equal(muchLater.factors.awakeHours,24,'long waking intervals are bounded, not reset when sleep leaves the 24-hour window');
  assert.ok(muchLater.sleepPressure>later.sleepPressure);
});

test('an abandoned settling attempt cannot erase a known long waking interval',t=>{
  const {store}=fixture(t);nap(store,60);
  const actualWake=AFTERNOON+HOUR,attemptAt=actualWake+30*HOUR;
  assert.equal(sleepSnapshot(store,attemptAt).factors.awakeHours,24);
  const attempt=nap(store,1,attemptAt,'abandoned');
  assert.ok(attempt.asleepAt!>attempt.plannedWakeAt!,'this attempt ends before actual sleep begins');
  const later=sleepSnapshot(store,attemptAt+HOUR);
  assert.equal(later.factors.sleptLast24Hours,0);
  assert.equal(later.factors.awakeHours,24,'the last actual sleep still anchors wakefulness');
});

test('curve parameters, discrete boundary and config snapshot survive restart and config changes',t=>{
  const f=fixture(t),initial=nap(f.store),at=initial.asleepAt!+35*MINUTE,snapshot=sleepSnapshot(f.store,at);
  f.store.set('sleep_profile',{settlingMinutes:5,cycleMinutes:120,briefWakeMinutes:8});
  assert.deepEqual(sleepSnapshot(f.store,at),snapshot,'an existing episode keeps its frozen inputs');
  f.restart();assert.deepEqual(sleepSnapshot(f.store,at),snapshot);
  assert.equal(sleepDiagnostics(f.store,at).profile.cycleMinutes,120,'new episodes can use new settings');
});

test('a short wake preserves the episode and cycle and expires without a model call or replayed notification',t=>{
  const {store}=fixture(t),initial=nap(store),at=initial.asleepAt!+5*MINUTE;
  const before=sleepSnapshot(store,at),brief=brieflyAwaken(store,'notification-1',at);
  assert.equal(brief.stage,'briefly_awake');assert.equal(brief.periodId,initial.periodId);assert.equal(brief.sleeping,false);
  assert.ok(brief.inertia>0);assert.equal(brief.nextTransitionAt,at+3*MINUTE);assert.notEqual(brief.revision,before.revision);
  brieflyAwaken(store,'notification-1',at+2*MINUTE);
  assert.equal(sleepSnapshot(store,at+3*MINUTE).stage,'settling');
  assert.equal(sleepSnapshot(store,at+5*MINUTE).stage,'light');
  assert.equal(sleepSnapshot(store,at+3*MINUTE).periodId,initial.periodId);
  brieflyAwaken(store,'notification-1',at+4*MINUTE);
  assert.equal(sleepSnapshot(store,at+4*MINUTE).stage,'settling','idempotent stimulus cannot wake again');
  const continued=nap(store,60,at+4*MINUTE,'continue-return');
  assert.equal(continued.periodId,initial.periodId);assert.equal(continued.plannedWakeAt,initial.plannedWakeAt);
  assert.equal((store.db.prepare('SELECT count(*) n FROM character_rest_brief').get() as any).n,1);
});

test('ordinary notifications cannot wake deep sleep while an explicit alarm wake can',t=>{
  const {store}=fixture(t),initial=nap(store),at=initial.asleepAt!+35*MINUTE;
  const before=sleepSnapshot(store,at);
  for(let i=0;i<5;i++)assert.deepEqual(brieflyAwaken(store,`notification-${i}`,at),before);
  assert.equal((store.db.prepare('SELECT count(*) n FROM character_rest_brief').get() as any).n,0);
  const wake=commitRestAction(store,{kind:'rest',action:'wake',reason:'已登记的闹钟到期。'},'alarm','alarm-wake',at);
  assert.equal(wake.stage,'awake');assert.ok(wake.inertia>0.6);assert.equal(effectiveSleeping(store,at),false);
  assert.equal(sleepSnapshot(store,at+20*MINUTE).inertia,0);
  commitRestAction(store,{kind:'rest',action:'wake',reason:'已登记的闹钟到期。'},'alarm','alarm-wake',at);
  assert.equal((store.db.prepare('SELECT count(*) n FROM character_rest').get() as any).n,2);
});

test('planned wake is deduplicated across restart and does not fabricate sleep experiences',t=>{
  const f=fixture(t),initial=nap(f.store,60);
  queueRestWake(f.store,AFTERNOON+59*MINUTE);
  assert.equal((f.store.db.prepare("SELECT count(*) n FROM events WHERE kind='wake'").get() as any).n,0);
  queueRestWake(f.store,AFTERNOON+61*MINUTE);queueRestWake(f.store,AFTERNOON+62*MINUTE);
  f.restart();queueRestWake(f.store,AFTERNOON+63*MINUTE);
  const rows=f.store.db.prepare("SELECT body,created_at FROM events WHERE kind='wake'").all() as any[];
  assert.equal(rows.length,1);assert.equal(rows[0].created_at,AFTERNOON+61*MINUTE);
  assert.equal(JSON.parse(rows[0].body).plannedWakeAt,initial.plannedWakeAt);
  assert.equal(sleepSnapshot(f.store,AFTERNOON+63*MINUTE).stage,'awake');
  assert.equal((f.store.db.prepare('SELECT count(*) n FROM narrative_entries').get() as any).n,0);
});

test('energy integrates settling, actual sleep and brief awakening instead of time in bed',t=>{
  const {store}=fixture(t),initial=nap(store,120),onset=initial.asleepAt!;
  brieflyAwaken(store,'noticed',onset+5*MINUTE);
  const end=onset+30*MINUTE,sleepHours=25/60,awakeHours=(initial.settlingMinutes+5)/60;
  const expected=store.state.emotion.energy+sleepHours*0.08-awakeHours*0.025;
  assert.ok(Math.abs(evolveNarrativeState(store,store.state,end).emotion.energy-expected)<1e-8);
});

test('legacy rest intervals retain original plan and are explicitly marked estimated without writing invented events',t=>{
  const f=fixture(t);
  f.store.db.prepare(`INSERT INTO character_rest (id,mode,started_at,ends_at,planned_until,awake_until,reason,source_event_id,run_id)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('legacy','sleeping',AFTERNOON,AFTERNOON+8*HOUR,AFTERNOON+8*HOUR,AFTERNOON+24*HOUR,'旧休息','old-event','old-run');
  initializeRestStorage(f.store);
  const first=sleepSnapshot(f.store,AFTERNOON+HOUR);
  assert.equal(first.estimated,true);assert.equal(first.startedAt,AFTERNOON);assert.equal(first.plannedWakeAt,AFTERNOON+8*HOUR);
  f.restart();assert.deepEqual(sleepSnapshot(f.store,AFTERNOON+HOUR),first);
  assert.equal((f.store.db.prepare('SELECT count(*) n FROM events').get() as any).n,0);
  const diagnostics=sleepDiagnostics(f.store,AFTERNOON+HOUR);
  assert.ok(diagnostics.curve.some(point=>point.stage==='deep'));assert.ok(diagnostics.curve.some(point=>point.stage==='rem'));
});


test('choosing to continue sleep during a short awakening resumes the original cycle and wake plan',t=>{
  const {store}=fixture(t),initial=nap(store),at=initial.asleepAt!+5*MINUTE;
  brieflyAwaken(store,'notice',at);
  const resumed=nap(store,120,at+MINUTE,'resume');
  assert.equal(resumed.stage,'settling');assert.equal(resumed.periodId,initial.periodId);
  assert.equal(sleepSnapshot(store,at+3*MINUTE).stage,'light');
  assert.equal(resumed.startedAt,initial.startedAt);assert.equal(resumed.plannedWakeAt,initial.plannedWakeAt);
  nap(store,120,at+MINUTE,'resume');
  assert.equal((store.db.prepare('SELECT count(*) n FROM character_rest').get() as any).n,1);
  assert.equal((store.db.prepare('SELECT count(*) n FROM character_rest_resumes').get() as any).n,1);
});


test('return from a brief awakening ramps smoothly without teleporting to the old sleep depth',t=>{
  const {store}=fixture(t),initial=nap(store),at=initial.asleepAt!+8*MINUTE;
  brieflyAwaken(store,'noticed-ramp',at);
  const end=at+3*MINUTE,asleep=at+5*MINUTE,rejoined=at+8*MINUTE;
  assert.equal(sleepSnapshot(store,end).depth,0);
  assert.equal(sleepSnapshot(store,end).nextTransitionAt,asleep);
  for(const boundary of [end,asleep,rejoined])assert.ok(Math.abs(sleepSnapshot(store,boundary-1).depth-sleepSnapshot(store,boundary+1).depth)<0.00001);
  assert.ok(sleepSnapshot(store,asleep).depth>0);assert.ok(sleepSnapshot(store,asleep).depth<sleepSnapshot(store,rejoined).depth);
  assert.equal(sleepSnapshot(store,rejoined).periodId,initial.periodId);
  assert.equal(sleepSnapshot(store,rejoined).cycle,1);
  assert.notEqual(sleepBoundaryToken(store,at-1),sleepBoundaryToken(store,rejoined),'a completed awakening remains in the boundary version');
});


test('actual sleep and waking transitions clear phone attention while idempotent retries do not close a newly opened screen',t=>{
  const {store}=fixture(t);store.set('phone_attention_until',AFTERNOON+HOUR);
  const rest=nap(store);assert.equal(store.get('phone_attention_until'),0);
  const at=rest.asleepAt!+5*MINUTE;
  store.set('phone_attention_until',at+5*MINUTE);brieflyAwaken(store,'phone-notice',at);
  assert.equal(store.get('phone_attention_until'),0);
  store.set('phone_attention_until',at+5*MINUTE);nap(store,60,at+MINUTE,'resume-phone');
  assert.equal(store.get('phone_attention_until'),0);
  const wakeAt=at+10*MINUTE;
  store.set('phone_attention_until',wakeAt+5*MINUTE);
  commitRestAction(store,{kind:'rest',action:'wake',reason:'主动起来。'},'wake','phone-wake',wakeAt);
  assert.equal(store.get('phone_attention_until'),0);
  store.set('phone_attention_until',wakeAt+5*MINUTE);
  commitRestAction(store,{kind:'rest',action:'wake',reason:'主动起来。'},'wake','phone-wake',wakeAt);
  assert.equal(store.get('phone_attention_until'),wakeAt+5*MINUTE);
  const second=nap(store,30,wakeAt+10*MINUTE,'phone-second');
  store.set('phone_attention_until',second.plannedWakeAt!+5*MINUTE);queueRestWake(store,second.plannedWakeAt!);
  assert.equal(store.get('phone_attention_until'),0);
});
