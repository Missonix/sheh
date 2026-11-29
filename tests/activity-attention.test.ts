import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { assessActivityAttention, attentionBuffer, commitAttentionBuffer, commitAttentionPlan, commitBackgroundObservation,
  queueAttentionReview, validateAttentionPlan, type AttentionPlan } from '../src/activity-attention.ts';
import { JevError, jevConfig, type Judge, type JudgmentBatch, type JudgmentResult } from '../src/jev.ts';
import type { Observation } from '../src/types.ts';

const now=1_800_000_000_000,clock={now,boundary:'accepted-role-boundary',awake:true};
const plan:AttentionPlan={activity:'整理今天拍的照片',backgroundConditions:['普通的街声不需要停下'],attendConditions:['有人说话、作品有新的问题或小干扰逐渐累积'],reviewAfterMinutes:10};
const context={mind:{focus:'整理照片',location:'家中桌旁'},currentFeeling:'平静，注意在作品上'};
const config=jevConfig({SSAI_JEV_MODE:'prefer'});
const reply=(batch:JudgmentBatch,choice='continue',confidence=.99):JudgmentResult=>({provider:'jev',model:config.model,durationMs:1,
  answers:Object.fromEntries(Object.entries(batch.questions).map(([key,q])=>{const value=key==='continuation'?choice:'background';return[key,{type:'choice',choice:value,confidence,probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k===value?1:0]))}];}))});
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-attention-'));let store=new Store(dir),ordinal=0;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  commitAttentionPlan(store,plan,now,clock.boundary);
  return {get store(){return store;},restart(){store.close();store=new Store(dir);},
    observation(text='远处又经过一辆车，声音很快过去。',sense='hearing',actorIds:string[]=[]):Observation{
      const source=store.enqueue('perception',{},`perception:${++ordinal}`,now);
      store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(source.eventId);
      const entry=appendNovel(store,{id:`perception:${ordinal}`,at:now,sourceEventId:source.eventId,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[],details:{sense,actorIds}});
      const body={observations:[{id:entry.id,text:entry.text,sense}]};
      const event=store.enqueue('observation',body,`observation:${ordinal}`,now);
      return {id:event.eventId,kind:'observation',createdAt:now,body};
    }};
}
const status=(store:Store,event:Observation)=>((store.db.prepare('SELECT status FROM events WHERE id=?').get(event.id)) as any).status;
const judge:Judge={judge:async batch=>reply(batch)};
async function buffer(f:ReturnType<typeof fixture>,event:Observation){
  const result=await assessActivityAttention(f.store,event,context,clock,judge,config);
  assert.equal(result.route,'continue');assert.equal(commitBackgroundObservation(f.store,event,result,clock),true);return result;
}

test('character-authored activity contract is bounded and revocable',()=>{
  assert.deepEqual(validateAttentionPlan(plan),plan);assert.equal(validateAttentionPlan(null),null);
  for(const invalid of [{...plan,reviewAfterMinutes:0},{...plan,reviewAfterMinutes:31},{...plan,backgroundConditions:[]},{...plan,activity:''},{...plan,secret:'extra'}])assert.throws(()=>validateAttentionPlan(invalid));
});

test('one judgment continues an accepted activity without completing the observation or mutating character state',async t=>{
  const f=fixture(t),event=f.observation();f.store.set('state',{version:9,emotion:{valence:.2}});
  let calls=0;const outcome=await assessActivityAttention(f.store,event,context,clock,{judge:async batch=>{
    calls++;assert.deepEqual(Object.keys(batch.questions),['continuation','interruption']);
    assert.doesNotMatch(JSON.stringify(batch.state),new RegExp(`${event.id}|perception:1|accepted-role-boundary`));return reply(batch);
  }},config);
  assert.equal(calls,1);assert.equal(commitBackgroundObservation(f.store,event,outcome,clock),true);
  assert.equal(status(f.store,event),'attention_buffered');assert.equal(attentionBuffer(f.store,now).entries[0].text,'远处又经过一辆车，声音很快过去。');
  assert.deepEqual(f.store.get('state'),{version:9,emotion:{valence:.2}});
  assert.equal(commitBackgroundObservation(f.store,event,outcome,clock),false,'a retry cannot buffer twice');
});

test('buffer survives restart, exposes original sources, and consumes only after successful transaction',async t=>{
  const f=fixture(t),first=f.observation();await buffer(f,first);f.restart();
  const snapshot=attentionBuffer(f.store,now);assert.equal(snapshot.events.length,1);assert.equal(status(f.store,first),'attention_buffered');
  assert.throws(()=>f.store.transaction(()=>{commitAttentionBuffer(f.store,snapshot,now);throw Error('turn failed');}));
  assert.equal(status(f.store,first),'attention_buffered');assert.equal(attentionBuffer(f.store,now).events.length,1);
  const later=f.observation('路上的车声又远了一些。');await buffer(f,later);
  f.store.transaction(()=>commitAttentionBuffer(f.store,snapshot,now));
  assert.equal(status(f.store,first),'done');assert.equal(status(f.store,later),'attention_buffered');
  assert.equal(attentionBuffer(f.store,now).events.length,1);
});

test('messages, reminders, tools, direct NPC speech and body sensations cannot be backgrounded',async t=>{
  const f=fixture(t),noJudge:Judge={judge:async()=>{throw Error('must not invoke');}};
  for(const kind of ['user_message','reminder','tool_result','notification','dream'] as const){
    const result=await assessActivityAttention(f.store,{id:kind,kind,body:{text:'plain'},createdAt:now},context,clock,noJudge,config);
    assert.equal(result.route,'attend');assert.equal(result.diagnostics.length,0);
  }
  for(const event of [f.observation('A nearby person says hello.','hearing'),f.observation('Bonjour, Lin.','hearing',['npc-a']),f.observation('肩膀被轻轻拍了拍。','touch'),f.observation('手指突然刺痛。','body')]){
    const result=await assessActivityAttention(f.store,event,context,clock,noJudge,config);
    assert.equal(result.reason,'direct_interaction_or_body');assert.equal(status(f.store,event),'pending');
  }
});

test('raw world paragraphs, mismatched observation text, and forgotten sources never reach Jev',async t=>{
  const f=fixture(t),event=f.observation();
  const noJudge:Judge={judge:async()=>{throw Error('must not invoke');}};
  const source=appendNovel(f.store,{id:'world-secret',at:now,sourceEventId:'world-secret-event',author:'narrator',kind:'world',text:'未被感知的秘密',knownBy:[],sourceIds:[]});
  for(const bad of [
    {...event,body:{observations:[{id:source.id,text:source.text,sense:'sight'}]}},
    {...event,body:{observations:[{id:'perception:1',text:'伪造的新内容',sense:'hearing'}]}},
  ])assert.equal((await assessActivityAttention(f.store,bad,context,clock,noJudge,config)).reason,'not_verified_observation');
  f.store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?,?,?)').run('perception:1','forgotten',now);
  assert.equal((await assessActivityAttention(f.store,event,context,clock,noJudge,config)).reason,'not_verified_observation');
});

test('low confidence, unknown or interpersonal significance keep the full character route',async t=>{
  const f=fixture(t),event=f.observation();
  for(const j of [
    {judge:async(batch:JudgmentBatch)=>reply(batch,'continue',.89)},
    {judge:async(batch:JudgmentBatch)=>reply(batch,'unknown')},
    {judge:async(batch:JudgmentBatch)=>{const r=reply(batch);r.answers.interruption={type:'choice',choice:'attend',confidence:.99,probabilities:{background:0,attend:1,unknown:0}};return r;}},
  ])assert.equal((await assessActivityAttention(f.store,event,context,clock,j,config)).route,'attend');
  assert.equal(status(f.store,event),'pending');
});

test('off makes no request, shadow never commits, and errors or custom hanging judges fall back',async t=>{
  const f=fixture(t),event=f.observation();let calls=0;
  const j:Judge={judge:async b=>{calls++;return reply(b);}};
  assert.equal((await assessActivityAttention(f.store,event,context,clock,j,{...config,mode:'off'})).reason,'disabled');assert.equal(calls,0);
  const shadow=await assessActivityAttention(f.store,event,context,clock,j,{...config,mode:'shadow'});
  assert.equal(shadow.reason,'shadow');assert.equal(commitBackgroundObservation(f.store,event,shadow,clock),false);
  assert.equal((await assessActivityAttention(f.store,event,context,clock,{judge:async()=>{throw new JevError('service');}},config)).reason,'service');
  assert.equal((await assessActivityAttention(f.store,event,context,clock,{judge:()=>new Promise(()=>{})},{...config,perceptionTimeoutMs:5})).reason,'timeout');
});

test('new accepted state, sleeping, pause, plan expiry or revocation invalidates an in-flight continuation',async t=>{
  for(const update of ['boundary','sleep','pause','expiry','revoke'] as const){
    const f=fixture(t),event=f.observation(),result=await assessActivityAttention(f.store,event,context,clock,judge,config);
    if(update==='revoke')commitAttentionPlan(f.store,null,now,clock.boundary);
    if(update==='pause')f.store.set('config',{paused:true});
    const changed={...clock,...(update==='boundary'?{boundary:'new-state'}:update==='sleep'?{awake:false}:update==='expiry'?{now:now+10*60_000}:{})};
    assert.equal(commitBackgroundObservation(f.store,event,result,changed),false);assert.equal(status(f.store,event),'pending');
  }
});

test('scheduled review is independent of next wake, becomes immediate on changed activity and preserves sleeping buffers',async t=>{
  const f=fixture(t),event=f.observation();f.store.set('next_wake_at',now+86_400_000);await buffer(f,event);
  const id=queueAttentionReview(f.store,now,clock.boundary,true)!;
  assert.equal((f.store.db.prepare('SELECT due_at FROM events WHERE id=?').get(id) as any).due_at,now+600_000);
  queueAttentionReview(f.store,now+1000,'changed-state',false);assert.equal(status(f.store,event),'attention_buffered');
  assert.equal(queueAttentionReview(f.store,now+1000,'changed-state',true),id);
  assert.equal((f.store.db.prepare('SELECT due_at FROM events WHERE id=?').get(id) as any).due_at,now+1000);
});

test('eight small inputs trigger review; accumulated content is supplied to later judgments',async t=>{
  const f=fixture(t);let seen=0;
  for(let i=0;i<8;i++){
    const event=f.observation(`第${i+1}阵普通街声。`);
    const result=await assessActivityAttention(f.store,event,context,clock,{judge:async batch=>{seen=(batch.state as any).alreadyNoticed.length;return reply(batch);}},config);
    assert.equal(seen,i);assert.equal(commitBackgroundObservation(f.store,event,result,clock),true);
  }
  const next=f.observation();assert.equal((await assessActivityAttention(f.store,next,context,clock,judge,config)).reason,'accumulated_observations');
  const id=queueAttentionReview(f.store,now,clock.boundary,true)!;
  assert.equal((f.store.db.prepare('SELECT due_at FROM events WHERE id=?').get(id) as any).due_at,now);
  assert.equal(attentionBuffer(f.store,now).events.length,8);
});

test('suppressed buffered perception is not replayed, and newer snapshots cannot be consumed accidentally',async t=>{
  const f=fixture(t),event=f.observation();await buffer(f,event);
  f.store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?,?,?)').run('perception:1','forgotten',now);
  const snapshot=attentionBuffer(f.store,now);assert.equal(snapshot.entries.length,0);assert.equal(snapshot.events.length,1);
  f.store.transaction(()=>commitAttentionBuffer(f.store,snapshot,now));assert.equal(status(f.store,event),'done');
});

test('a snapshot with omitted or shortened text cannot consume the undisplayed source',async t=>{
  const f=fixture(t),event=f.observation();await buffer(f,event);const snapshot=attentionBuffer(f.store,now);
  f.store.transaction(()=>commitAttentionBuffer(f.store,{...snapshot,entries:[]},now));
  assert.equal(status(f.store,event),'attention_buffered');
  f.store.transaction(()=>commitAttentionBuffer(f.store,{...snapshot,entries:snapshot.entries.map(entry=>({...entry,text:'远处'}))},now));
  assert.equal(status(f.store,event),'attention_buffered');
  f.store.transaction(()=>commitAttentionBuffer(f.store,snapshot,now));assert.equal(status(f.store,event),'done');
});

test('forgotten evidence invalidates an in-flight judgment and future input does not reach Jev',async t=>{
  const f=fixture(t),event=f.observation();
  const future=await assessActivityAttention(f.store,{...event,createdAt:now+1},context,clock,{judge:async()=>{throw Error('must not invoke');}},config);
  assert.equal(future.reason,'not_verified_observation');
  const result=await assessActivityAttention(f.store,event,context,clock,judge,config);
  f.store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?,?,?)').run('perception:1','forgotten',now);
  assert.equal(commitBackgroundObservation(f.store,event,result,clock),false);assert.equal(status(f.store,event),'pending');
});
