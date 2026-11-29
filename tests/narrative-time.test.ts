import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel, narrativeMind, narratorContext, perceptionContext, characterNarrativeContext, commitNarrator, commitPerception, novelEntries } from '../src/narrative-store.ts';
import { buildNarratorPrompt, buildPerceptionPrompt, validatePerceptionDecision } from '../src/narrative.ts';
import { narrativeClock, temporalReference, updateNarrativeMind, isFreshPerceptionSource, PERCEPTION_MAX_AGE_MS } from '../src/narrative-time.ts';
import type { NarratorDecision, NarrativeMind, NovelDraft } from '../src/narrative-types.ts';

const NIGHT=Date.parse('2026-09-18T19:46:00Z'); // 9/19 03:46 Shanghai
const AFTERNOON=Date.parse('2026-09-20T07:29:00Z'); // 9/20 15:29
const persona=await loadPersona(fileURLToPath(new URL('../characters/linche.json',import.meta.url)));
const oldMind=():NarrativeMind=>({focus:'半夜醒来',intentions:['天亮再处理'],location:'家中床上，房间黑着',updatedAt:NIGHT,drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}});
const draft=(id:string,at=NIGHT,extra:Partial<NovelDraft>={}):NovelDraft=>({id,at,sourceEventId:'fixture',author:'narrator',kind:'world',text:'窗外很黑，远处传来关门声。',knownBy:[],sourceIds:[],...extra});
const quiet=():NarratorDecision=>({summary:'眼前没有可确认的新变化。',paragraphs:[],cast:[],continuity:'上次场景发生于2026-09-19凌晨，当前尚未确认。',nextEventMinutes:10});
async function fixture(t:any){
  const root=await mkdtemp(join(tmpdir(),'ssai-narrative-time-'));
  const store=new Store(root);store.set('config',{id:'fixture',paused:false});store.set('persona',persona);
  store.set('state',{version:1,updatedAt:NIGHT,emotion:persona.initialEmotion,relationship:{trust:.1,familiarity:.1,affinity:.1},goals:[]});
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  return store;
}
function completedTurn(store:Store,id:string,at:number,psychology:Record<string,unknown>,status='completed'){
  const eventId=store.enqueue('wake',{},id,at).eventId;
  store.db.prepare('INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose,decision) VALUES (?,?,1,?,?,?,\'character\',?)')
    .run(id,eventId,at,at,status,JSON.stringify({turn:{psychology:{text:'一段心理记录',...psychology},speech:[],actions:[],nextWakeMinutes:10}}));
}

test('shared local clock identifies afternoon, weekday, midnight and timezone boundaries',()=>{
  assert.deepEqual(narrativeClock('Asia/Shanghai',AFTERNOON),{now:AFTERNOON,timezone:'Asia/Shanghai',localDateTime:'2026-09-20 15:29:00',localDate:'2026-09-20',weekday:'星期日',dayPeriod:'下午'});
  assert.equal(narrativeClock('Asia/Shanghai',NIGHT).dayPeriod,'凌晨');
  const midnight=narrativeClock('Asia/Shanghai',Date.parse('2026-09-19T16:00:00Z'));
  assert.equal(midnight.localDateTime,'2026-09-20 00:00:00');
  assert.equal(narrativeClock('America/New_York',Date.parse('2026-09-20T03:59:00Z')).localDate,'2026-09-19');
  assert.equal(temporalReference(Date.parse('2026-09-20T11:59:00Z'),Date.parse('2026-09-20T12:01:00Z'),'Asia/Shanghai').status,'historical','crossing into night requires transient scene confirmation');
});

test('a new thought does not renew unchanged location, focus or intentions',()=>{
  const mind={...oldMind(),confirmedAt:{focus:NIGHT,intentions:NIGHT,location:NIGHT}};
  const repeated=updateNarrativeMind(mind,{text:'新的思考',focus:mind.focus,location:mind.location,intentions:[...mind.intentions]},AFTERNOON);
  assert.equal(repeated.updatedAt,AFTERNOON);
  assert.deepEqual(repeated.confirmedAt,mind.confirmedAt);
  const changed=updateNarrativeMind(repeated,{text:'重新考虑',focus:'先处理现在的消息'},AFTERNOON+1000);
  assert.equal(changed.confirmedAt?.focus,AFTERNOON+1000);
  assert.equal(changed.confirmedAt?.location,NIGHT);
  assert.equal(changed.confirmedAt?.intentions,NIGHT);
  assert.equal(mind.updatedAt,NIGHT,'helper does not mutate captured model context');
  const reconfirmed=updateNarrativeMind(repeated,{text:'看看周围，确认仍在原处',location:mind.location,confirmFields:['location']},AFTERNOON+2000);
  assert.equal(reconfirmed.confirmedAt?.location,AFTERNOON+2000);
  assert.equal(reconfirmed.confirmedAt?.focus,NIGHT);
});

test('legacy field timestamps recover actual completed changes instead of latest thought time',async t=>{
  const store=await fixture(t),mind={...oldMind(),updatedAt:AFTERNOON};
  store.set('narrative_mind',mind);
  completedTurn(store,'initial',NIGHT,{focus:mind.focus,location:mind.location,intentions:mind.intentions});
  completedTurn(store,'repeat',NIGHT+3600000,{location:mind.location});
  completedTurn(store,'unrelated',AFTERNOON,{text:'只是在回复用户'});
  completedTurn(store,'failed',AFTERNOON,{location:mind.location},'failed');
  const recovered=narrativeMind(store,AFTERNOON);
  assert.deepEqual(recovered.confirmedAt,{focus:NIGHT,intentions:NIGHT,location:NIGHT});
  completedTurn(store,'confirmed',AFTERNOON,{location:mind.location,confirmFields:['location']});
  assert.equal(narrativeMind(store,AFTERNOON).confirmedAt?.location,AFTERNOON);
  store.set('narrative_mind',{...mind,location:'不在任何成功回合中的位置'});
  assert.equal(narrativeMind(store,AFTERNOON).confirmedAt?.location,null);
  assert.equal(narrativeMind(store,AFTERNOON).updatedAt,AFTERNOON);
});

test('nearly 36 hours of scene silence remain explicit history in all model contexts',async t=>{
  const store=await fixture(t),mind=oldMind();store.set('narrative_mind',{...mind,updatedAt:AFTERNOON});
  completedTurn(store,'night',NIGHT,{focus:mind.focus,location:mind.location,intentions:mind.intentions});
  appendNovel(store,draft('old-world'));
  appendNovel(store,draft('old-perception',NIGHT,{author:'perception',kind:'perception',knownBy:['character']}));
  appendNovel(store,draft('new-thought',AFTERNOON,{author:'character',kind:'psychology',knownBy:['character'],text:'刚刚回复过用户。'}));
  const role=characterNarrativeContext(store,AFTERNOON);
  assert.equal(role.time?.clock.dayPeriod,'下午');
  assert.equal(role.time?.lastScene.originalAt,NIGHT);
  assert.equal(role.time?.lastScene.ageMinutes,2143);
  assert.equal(role.time?.mind.location.status,'historical');
  assert.equal(role.time?.requiresSceneRevalidation,true);
  assert.equal(role.mind.location,mind.location,'old prose remains inspectable instead of fabricated movement');
  const narration=narratorContext(store,AFTERNOON,'重建当前场景');
  assert.equal(narration.time?.lastExternalScene.originalAt,NIGHT);
  assert.match(buildNarratorPrompt(narration),/2026-09-20 15:29:00/);
  assert.match(buildNarratorPrompt(narration),/2026-09-19 03:46:00/);
  assert.match(buildNarratorPrompt(narration),/不得补写空白期间/);
});

test('continuity has its own timestamp, even when a narration emits no paragraphs',async t=>{
  const store=await fixture(t);
  commitNarrator(store,quiet(),'world','quiet-run',NIGHT);
  assert.equal(store.get('narrative_continuity_updated_at'),NIGHT);
  assert.equal(narratorContext(store,AFTERNOON,'continue').time?.continuity?.originalAt,NIGHT);
  assert.equal(narratorContext(store,AFTERNOON,'continue').time?.continuity?.status,'historical');
  const event=store.enqueue('narration',{},'old-narration',NIGHT).eventId;
  store.db.prepare('INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose,decision) VALUES (?,?,1,?,?,\'completed\',\'narrator\',?)').run('legacy-narrator',event,NIGHT,NIGHT,JSON.stringify(quiet()));
  store.db.prepare('DELETE FROM meta WHERE key=?').run('narrative_continuity_updated_at');
  assert.equal(narratorContext(store,AFTERNOON,'legacy').time?.continuity?.originalAt,NIGHT);
});

test('expired world sources stay historical without producing fresh senses or losing the ledger',async t=>{
  const store=await fixture(t);
  appendNovel(store,draft('expired'));
  const fresh=appendNovel(store,draft('fresh',AFTERNOON-1000,{text:'窗外传来一声鸟鸣。'}));
  const scene=perceptionContext(store,AFTERNOON,['expired','fresh']);
  assert.deepEqual(scene.candidates.map(entry=>entry.id),['fresh']);
  assert.equal(scene.expiredCandidates?.[0].timing.originalAt,NIGHT);
  assert.equal(scene.expiredCandidates?.[0].timing.status,'historical');
  assert.equal(scene.candidateTiming?.fresh.ageMinutes,0);
  const empty=perceptionContext(store,AFTERNOON,['expired']);
  assert.deepEqual(empty.candidates,[]);
  assert.doesNotThrow(()=>validatePerceptionDecision({summary:'候选已经过期，不重播旧声音。',observations:[]},empty));
  assert.match(buildPerceptionPrompt(empty),/candidates=\[\] 就返回 observations:\[\]/);
  assert.equal(novelEntries(store).length,2);
  assert.throws(()=>validatePerceptionDecision({summary:'伪造新感知',observations:[{text:'现在听到旧声音',sense:'hearing',sourceIds:['expired']}]},{...empty,candidates:[{...fresh,id:'expired',at:NIGHT}]}),/supplied in this context/);
  assert.equal(isFreshPerceptionSource(AFTERNOON-PERCEPTION_MAX_AGE_MS,AFTERNOON),true);
  assert.equal(isFreshPerceptionSource(AFTERNOON-PERCEPTION_MAX_AGE_MS-1,AFTERNOON),false);
});

test('perception cannot become current when its provider response arrives after expiry',async t=>{
  const store=await fixture(t);appendNovel(store,draft('sound',AFTERNOON));
  const context=perceptionContext(store,AFTERNOON,['sound']);
  const response={summary:'听到门响',observations:[{text:'传来一声关门声。',sense:'hearing' as const,sourceIds:['sound']}]};
  assert.throws(()=>commitPerception(store,response,'sense','late',AFTERNOON+PERCEPTION_MAX_AGE_MS+1,context),/expired before commit/);
  const accepted=commitPerception(store,response,'sense','timely',AFTERNOON+1000,context);
  assert.equal(accepted[0].details?.originalAt,AFTERNOON);
  assert.equal(novelEntries(store).filter(entry=>entry.kind==='perception').length,1);
});
