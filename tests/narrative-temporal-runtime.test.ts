import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel, narratorContext, perceptionContext, characterNarrativeContext, commitNarrator, commitPerception, novelEntries } from '../src/narrative-store.ts';
import { auditNarrativeTemporalHistory, temporalCorrection } from '../src/narrative-temporal-store.ts';
import { freshPerceptionSource } from '../src/narrative-recovery.ts';
import { narrativeSceneAt, PERCEPTION_MAX_AGE_MS, NARRATION_MAX_AGE_MS } from '../src/narrative-time.ts';
import { runNarrativeStage } from '../src/narrative-runtime.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import type { NarratorDecision, NarrativeProvider } from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-22T05:38:10Z');
const persona=await loadPersona(resolve('characters/linche.json'));
const world=(text='街边响起一声车铃。'):NarratorDecision=>({summary:'当前街边有变化。',paragraphs:[{kind:'world',text,knownBy:[],sourceIds:[]}],cast:[],continuity:'街边响起车铃。',nextEventMinutes:20});
async function fixture(t:any){
  const dir=await mkdtemp(join(tmpdir(),'ssai-temporal-runtime-')),store=new Store(dir);
  store.set('config',{id:'fixture',paused:false,provider:'demo',lifeEngine:'narrative',clock:'test',testNow:NOW});store.set('persona',persona);
  store.set('state',{version:1,updatedAt:NOW,emotion:persona.initialEmotion,relationship:{trust:.1,familiarity:.1,affinity:.1},goals:[]});
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});return store;
}

test('narration and perception keep captured scene time independently of append order and scheduling',async t=>{
  const store=await fixture(t),ctx=narratorContext(store,NOW,'当前场景');
  const ids=commitNarrator(store,world(),'world','run',NOW+31_000,ctx);
  const entry=novelEntries(store)[0];assert.equal(entry.at,NOW+31_000);assert.equal(narrativeSceneAt(entry),NOW);
  assert.deepEqual(entry.details?.temporal,{version:1,sceneAt:NOW,recordedAt:NOW+31_000});
  assert.equal(store.get('next_narrative_at'),NOW+31_000+20*60_000,'nextEventMinutes schedules the next invocation only');
  const context=perceptionContext(store,NOW+40_000,ids);
  assert.equal(context.candidateTiming?.[ids[0]].originalAt,NOW);
  const sensed=commitPerception(store,{summary:'听到车铃',observations:[{text:'街边响起车铃。',sense:'hearing',sourceIds:ids}]},'sense','p',NOW+70_000,context);
  assert.equal(sensed[0].at,NOW+70_000);assert.equal(sensed[0].details?.originalAt,NOW);
  assert.equal(characterNarrativeContext(store,NOW+70_000).time?.lastExternalScene.originalAt,NOW);
  assert.equal(narratorContext(store,NOW+70_000,'next').time?.continuity?.originalAt,NOW);
  assert.deepEqual(commitNarrator(store,world(),'world','run',NOW+90_000,ctx),ids,'idempotent retries preserve original timestamps');
});

test('recent completion cannot extend an old source freshness window',async t=>{
  const store=await fixture(t),ids=commitNarrator(store,world(),'world','slow',NOW+20*60_000,narratorContext(store,NOW,'current'));
  const now=NOW+PERCEPTION_MAX_AGE_MS+1;
  assert.equal(freshPerceptionSource(store,ids[0],now),false);
  assert.deepEqual(perceptionContext(store,now,ids).candidates,[]);
  const captured=perceptionContext(store,NOW+20*60_000,ids);
  assert.throws(()=>commitPerception(store,{summary:'旧声音',observations:[{text:'听到车铃',sourceIds:ids,sense:'hearing'}]},'late','p',now,captured),/expired before commit/);
});

test('slow narration is discarded and rescheduled without publishing a stale scene',async t=>{
  const store=await fixture(t);let now=NOW;
  const id=store.enqueue('narration',{},'slow',now).eventId;
  const provider={narrate:async()=>{now+=NARRATION_MAX_AGE_MS+1;return {decision:world()};}} as NarrativeProvider;
  await runNarrativeStage(store,provider,store.db.prepare('SELECT * FROM events WHERE id=?').get(id),()=>now);
  assert.equal(store.db.prepare('SELECT status FROM runs').get()?.status,'stale');
  assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get(id)?.status,'superseded');
  assert.equal(novelEntries(store).length,0);assert.equal(store.get('next_narrative_at'),now);
  assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE kind='perception'").get()?.n,0);
});

test('future authored events cannot enter the ledger or sensory queue, and the original failed request remains audited',async t=>{
  const store=await fixture(t),id=store.enqueue('narration',{},'future',NOW).eventId;
  const provider={narrate:async()=>({decision:world('约13:52时一辆轿车驶过，此后恢复安静。')})} as NarrativeProvider;
  await runNarrativeStage(store,provider,store.db.prepare('SELECT * FROM events WHERE id=?').get(id),()=>NOW);
  assert.equal(novelEntries(store).length,0);assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE kind='perception'").get()?.n,0);
  assert.equal(store.db.prepare('SELECT status FROM runs').get()?.status,'failed');
  assert.match(String(store.db.prepare('SELECT error FROM runs').get()?.error),/Narrative time conflict/);
  assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get(id)?.status,'pending');
});

test('historical repair is append-only, transitive, idempotent and evaluated against original generation time',async t=>{
  const store=await fixture(t),event=store.enqueue('narration',{},'old',NOW).eventId;
  const broken={...world('约13:52轿车驶过。'),continuity:'2026-09-22 14:00下午，轿车已经驶过。'};
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose,decision) VALUES ('old-run',?,1,?,?,'completed','narrator',?)").run(event,NOW,NOW+32_000,JSON.stringify(broken));
  const original=appendNovel(store,{id:'narrator:old-run:0',at:NOW+32_000,sourceEventId:event,author:'narrator',kind:'world',text:broken.paragraphs[0].text,knownBy:[],sourceIds:[]});
  const sense=appendNovel(store,{id:'old-sense',at:NOW+99_000,sourceEventId:'sense',author:'perception',kind:'perception',text:'听到了轿车驶过的声音。',knownBy:['character'],sourceIds:[original.id]});
  appendNovel(store,{id:'derived-world',at:NOW+110_000,sourceEventId:'next',author:'narrator',kind:'world',text:'车辆过去后又安静下来。',knownBy:[],sourceIds:[sense.id]});
  appendNovel(store,{id:'said',at:NOW+111_000,sourceEventId:'actual',author:'character',kind:'speech',text:'刚才有点吵。',knownBy:['character','user'],sourceIds:[sense.id]});
  appendNovel(store,{id:'plan',at:NOW+32_000,sourceEventId:event,author:'narrator',kind:'npc_action',actorId:'npc_shop',text:'店主说：“下午15:00开门。”',knownBy:['npc_shop'],sourceIds:[]});
  const queued=store.enqueue('observation',{observations:[{id:sense.id,text:sense.text}]},'pending-sense',NOW+99_000).eventId;
  appendNovel(store,{id:'old-recall',at:NOW+112_000,sourceEventId:'recall',author:'runtime',kind:'tool_result',text:'检索经历成功',knownBy:['character'],sourceIds:[],details:{tool:'read_experience',output:{entries:[sense]}}});
  store.set('narrative_continuity',broken.continuity);store.set('narrative_continuity_updated_at',NOW+32_000);
  const before=novelEntries(store);
  auditNarrativeTemporalHistory(store,NOW+24*60*60_000);
  assert.deepEqual(novelEntries(store),before);assert.equal(temporalCorrection(store,original.id)?.status,'conflict');
  assert.equal(temporalCorrection(store,sense.id)?.status,'dependent');assert.equal(temporalCorrection(store,'derived-world')?.status,'dependent');
  assert.equal(temporalCorrection(store,'said'),undefined);assert.equal(temporalCorrection(store,'plan'),undefined);
  assert.equal(store.get('narrative_continuity'),'');assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get(queued)?.status,'superseded');
  const ctx=narratorContext(store,NOW+24*60*60_000,'next');
  assert.ok(!ctx.chapters.some(e=>[original.id,sense.id,'derived-world'].includes(e.id)));
  assert.ok(!characterNarrativeContext(store,NOW+24*60*60_000).recentExperience.some(e=>e.id==='old-recall'),'old recall receipts cannot smuggle corrected excerpts into the next role context');
  assert.ok(characterNarrativeContext(store,NOW+24*60*60_000).recentExperience.some(e=>e.id==='said'));
  const changes=store.db.prepare('SELECT total_changes() n').get()?.n;auditNarrativeTemporalHistory(store,NOW+2*24*60*60_000);
  assert.equal(store.db.prepare('SELECT total_changes() n').get()?.n,changes,'restarts do not repeat corrections or rewrite summaries');
  assert.throws(()=>store.db.prepare('DELETE FROM narrative_temporal_corrections').run(),/append-only/);
});

test('later continuity is rebuilt even when an early observation now appears to be in the past',async t=>{
  const store=await fixture(t);
  appendNovel(store,{id:'future',at:NOW,sourceEventId:'original',author:'narrator',kind:'world',text:'约13:52轿车经过。',knownBy:[],sourceIds:[]});
  store.set('narrative_continuity','13:52轿车已经经过，之后恢复安静。');store.set('narrative_continuity_updated_at',NOW+60*60_000);
  auditNarrativeTemporalHistory(store,NOW+60*60_000);
  assert.equal(store.get('narrative_continuity'),'');
  const audit=JSON.parse(String(store.db.prepare('SELECT body FROM narrative_temporal_audits').get()?.body));
  assert.equal(audit.previousContinuity,'13:52轿车已经经过，之后恢复安静。');
});

test('opening an existing kernel instance migrates before any model or memory context is collected',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-temporal-open-'));let kernel=new Kernel(root);
  t.after(async()=>{kernel.close();await rm(root,{recursive:true,force:true});});
  await kernel.init({id:'test',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('test');store.set('config',{...store.config,testNow:NOW});
  // Simulate the pre-migration database, before temporal auditing existed.
  store.db.prepare('DELETE FROM narrative_temporal_audits').run();
  appendNovel(store,{id:'legacy-future',at:NOW,sourceEventId:'fixture',author:'narrator',kind:'world',text:'截至13:55街边始终安静。',sourceIds:[],knownBy:[]});
  kernel.close();kernel=new Kernel(root);
  const reopened=kernel.store('test');assert.equal(temporalCorrection(reopened,'legacy-future')?.status,'conflict');
  assert.ok(!narratorContext(reopened,NOW,'next').chapters.some(e=>e.id==='legacy-future'));
});

test('repair rebuilds NPC knowledge without retaining names learned solely through early perceptions',async t=>{
  const store=await fixture(t);
  store.set('narrative_cast',[{id:'npc_wrong',name:'张先生',description:'私人设定'},{id:'npc_valid',name:'李先生',description:'私人设定'}]);
  appendNovel(store,{id:'early-world',at:NOW,sourceEventId:'w',author:'narrator',kind:'world',text:'约13:52传来一句自我介绍。',knownBy:[],sourceIds:[]});
  for(const [id,name,sources] of [['npc_wrong','张先生',['early-world']],['npc_valid','李先生',[]]] as const){
    appendNovel(store,{id:`heard-${id}`,at:NOW,sourceEventId:'p',author:'perception',kind:'perception',text:`来人说：“我姓${name}。”`,knownBy:['character'],sourceIds:[...sources],details:{actorIds:[id]}});
  }
  assert.deepEqual(characterNarrativeContext(store,NOW).cast.map(n=>n.name).sort(),['张先生','李先生'].sort());
  auditNarrativeTemporalHistory(store,NOW);
  assert.deepEqual(characterNarrativeContext(store,NOW).cast.map(n=>n.name),['李先生']);
});

test('pending, sleeping and in-flight retrieval receipts cannot restore corrected perception content',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-temporal-receipt-')),kernel=new Kernel(root);
  t.after(async()=>{kernel.close();await rm(root,{recursive:true,force:true});});
  await kernel.init({id:'test',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('test');store.set('config',{...store.config,testNow:NOW});
  store.set('narrative_migration',{version:1});store.set('next_narrative_at',NOW+86_400_000);store.set('next_wake_at',NOW+86_400_000);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  let calls=0;
  const correct=(id:string)=>store.db.prepare('INSERT INTO narrative_temporal_corrections VALUES (?,?,?,?,?)').run(id,'dependent',NOW,'旧来源待确认','[]');
  const receipt=(id:string)=>{
    const entry=appendNovel(store,{id,at:NOW,sourceEventId:`source:${id}`,author:'perception',kind:'perception',text:'街边有车声。',knownBy:['character'],sourceIds:[]});
    return store.enqueue('tool_result',{tool:'read_experience',status:'succeeded',output:{entries:[entry]}},`receipt:${id}`,NOW).eventId;
  };
  kernel.narrativeProviders.set('test',{
    narrate:async()=>({decision:world()}),perceive:async()=>({decision:{summary:'无新变化',observations:[]}}),
    decideCharacter:async context=>{calls++;correct('inflight');return validateCharacterTurn({psychology:{text:'正打算回应刚才的回想。'},speech:[{to:'user',text:'刚刚听见车声了。'}],actions:[],nextWakeMinutes:60},context);},
  });
  const pending=receipt('pending');correct('pending');await kernel.tickInstance('test');
  assert.equal(calls,0);assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get(pending)?.status,'superseded');
  const asleep=receipt('asleep');store.db.prepare("UPDATE events SET status='unperceived' WHERE id=?").run(asleep);correct('asleep');
  kernel.releaseToolReceipts(store,NOW);
  assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get(asleep)?.status,'superseded');
  const inflight=receipt('inflight');await kernel.tickInstance('test');
  assert.equal(calls,1);assert.equal(store.messages().filter(m=>m.direction==='out').length,0);
  assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get(inflight)?.status,'superseded');
  assert.equal(store.db.prepare('SELECT status FROM runs WHERE event_id=?').get(inflight)?.status,'stale');
});

test('a scoped follow-up audit corrects a newly discovered clock form without rejudging uncertain old history',async t=>{
  const store=await fixture(t);
  const old=appendNovel(store,{id:'old-past',at:NOW,sourceEventId:'old',author:'narrator',kind:'world',text:'12:55机器停下了。',knownBy:[],sourceIds:[]});
  auditNarrativeTemporalHistory(store,NOW);
  const later=NOW+63*60_000;
  appendNovel(store,{id:'missed-past',at:later,sourceEventId:'new',author:'narrator',kind:'world',text:'大约午后两点半前后，机器重新启动。',knownBy:[],sourceIds:[],details:{temporal:{version:1,sceneAt:later,recordedAt:later}}});
  auditNarrativeTemporalHistory(store,later,{version:2,afterSeq:old.seq,checkRetrospective:true});
  assert.equal(temporalCorrection(store,'old-past'),undefined);
  assert.equal(temporalCorrection(store,'missed-past')?.status,'conflict');
  assert.match(temporalCorrection(store,'missed-past')!.reason,/具体过去时间/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM narrative_temporal_audits').get()?.n,2);
  const changes=store.db.prepare('SELECT total_changes() n').get()?.n;
  auditNarrativeTemporalHistory(store,later);auditNarrativeTemporalHistory(store,later,{version:2,afterSeq:old.seq,checkRetrospective:true});
  assert.equal(store.db.prepare('SELECT total_changes() n').get()?.n,changes);
});
