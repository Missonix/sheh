import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Store} from '../src/store.ts';
import {createInitialState,loadPersona} from '../src/domain.ts';
import {appendNovel,novelEntries} from '../src/narrative-store.ts';
import {runNarrativeStage} from '../src/narrative-runtime.ts';
import {commitRestAction,sleepSnapshot} from '../src/sleep-state.ts';
import {perceiveWithJev} from '../src/jev-perception.ts';
import {jevConfig,type JudgmentBatch,type JudgmentResult} from '../src/jev.ts';
import type {NarrativeProvider} from '../src/narrative-types.ts';
import {PERCEPTION_MAX_AGE_MS} from '../src/narrative-time.ts';
import {foregroundCallCount} from '../src/model-usage.ts';

const NOW=Date.parse('2026-09-22T07:00:00Z'),MINUTE=60000,config=jevConfig({SSAI_JEV_MODE:'prefer'});
function accepted(batch:JudgmentBatch):JudgmentResult{return{provider:'jev',model:config.model,durationMs:10,
  answers:Object.fromEntries(Object.entries(batch.questions).map(([id,q])=>[id,{type:'choice',choice:'sight',confidence:1,probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k==='sight'?1:0]))}]))};}
async function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-jev-perception-boundary-')),store=new Store(dir),persona=await loadPersona(resolve('characters/linche.json'));
  store.set('persona',persona);store.set('state',createInitialState(persona,NOW));
  store.set('config',{id:'fixture',provider:'demo',clock:'test',testNow:NOW,paused:false,allowedHosts:[],allowedTools:[],maxDailyCalls:80,lifeEnabled:true,lifeEngine:'narrative'});
  const source=appendNovel(store,{id:'visible-source',at:NOW,sourceEventId:'world-fixture',author:'narrator',kind:'world',text:'眼前桌上有一本蓝色本子。',knownBy:[],sourceIds:[]});
  const event=store.enqueue('perception',{sourceIds:[source.id]},'one-perception',NOW);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return{store,event:()=>store.db.prepare('SELECT * FROM events WHERE id=?').get(event.eventId) as any};
}
function provider(judge:(batch:JudgmentBatch)=>Promise<JudgmentResult>):NarrativeProvider{return{
  narrate:async()=>{throw Error('no narrator');},decideCharacter:async()=>{throw Error('no character');},
  perceive:context=>perceiveWithJev(context,async()=>{throw Error('no perception LLM');},{judge},config),
};}
test('a direct Jev observation enters the normal persistent perception chain without an LLM',async t=>{
  const f=await fixture(t);let calls=0;
  await runNarrativeStage(f.store,provider(async batch=>{calls++;return accepted(batch);}),f.event(),()=>NOW);
  assert.equal(calls,1);assert.equal(f.event().status,'done');
  assert.equal(novelEntries(f.store).filter(e=>e.kind==='perception').length,1);
  assert.equal((f.store.db.prepare("SELECT count(*) n FROM events WHERE kind='observation'").get() as any).n,1);
  const diagnostic=JSON.parse((f.store.db.prepare("SELECT step FROM semantic_calls WHERE task='perception'").get() as any).step);
  assert.equal(diagnostic.provider,'jev');assert.equal(diagnostic.adopted,true);
  assert.equal(foregroundCallCount(f.store,NOW,NOW+1000),0,'a real recorded Jev replacement does not use the LLM call budget');
});
test('Jev completion after the source expires cannot commit or replay the old observation',async t=>{
  const f=await fixture(t);let now=NOW;
  await runNarrativeStage(f.store,provider(async batch=>{now+=PERCEPTION_MAX_AGE_MS+1;return accepted(batch);}),f.event(),()=>now);
  assert.equal(f.event().status,'superseded');
  assert.equal((f.store.db.prepare('SELECT status FROM runs').get() as any).status,'stale');
  assert.equal(novelEntries(f.store).some(e=>e.kind==='perception'),false);
});
test('entering sleep while Jev runs prevents the earlier sight judgment from becoming knowledge',async t=>{
  const f=await fixture(t);let now=NOW;
  const sleep=f.store.transaction(()=>commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'准备休息'},'rest','rest-run',NOW));
  now=sleep.asleepAt!-1;
  await runNarrativeStage(f.store,provider(async batch=>{now=sleep.asleepAt!+MINUTE;return accepted(batch);}),f.event(),()=>now);
  assert.equal(sleepSnapshot(f.store,now).sleeping,true);assert.equal(f.event().status,'pending');
  assert.equal((f.store.db.prepare('SELECT status FROM runs').get() as any).status,'stale');
  assert.equal(novelEntries(f.store).some(e=>e.kind==='perception'),false);
});
test('a source changed during Jev judgment cannot be committed under the old source identity',async t=>{
  const f=await fixture(t);
  await runNarrativeStage(f.store,provider(async batch=>{
    const row=f.store.db.prepare("SELECT body FROM narrative_entries WHERE id='visible-source'").get() as any;
    const body=JSON.parse(row.body);body.text='更正：本子在关闭的抽屉里，角色没有看到。';
    f.store.db.prepare("UPDATE narrative_entries SET body=? WHERE id='visible-source'").run(JSON.stringify(body));
    return accepted(batch);
  }),f.event(),()=>NOW);
  assert.equal(f.event().status,'pending');
  assert.equal((f.store.db.prepare('SELECT status FROM runs').get() as any).status,'failed');
  assert.equal(novelEntries(f.store).some(e=>e.kind==='perception'),false);
});
