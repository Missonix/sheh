import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { activateRelationshipStart,relationshipStartContext,setRelationshipPremise } from '../src/relationship-start.ts';
import { ensureConnectionPlan,connectionPlanContext,commitConnectionPlan,queueConnectionReview,connectionReviewStatus,validateConnectionPlan } from '../src/connection-plan.ts';
import { dependentThoughtStatus } from '../src/conversation.ts';
import { commitPhoneAttention } from '../src/focus-state.ts';
import { commitRestAction } from '../src/sleep-state.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { prepareCharacterPrompt,validateCharacterTurn } from '../src/character-narrative.ts';
import { counterpartPortrait,counterpartContext,counterpartMaterials } from '../src/counterpart-portrait.ts';
import { ingestMemoryCandidates,setMemoryAccess,suppressMemory } from '../src/memory-store.ts';
import { applyAffectUpdate } from '../src/affect.ts';
import { reflectionInput } from '../src/reflection-runtime.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const MIN=60_000;
async function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-connection-'));let kernel=new Kernel(dir);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test',relationshipStart:{kind:'online_partner'}});
  const now=kernel.now(kernel.store('fixture'));
  migrateNarrative(kernel.store('fixture'),now);
  t.after(()=>{kernel.close();rmSync(dir,{recursive:true,force:true});});
  return {now,get store(){return kernel.store('fixture');},get kernel(){return kernel;},restart(){kernel.close();kernel=new Kernel(dir);},
    async read(text='你好，我喜欢看科幻电影'){const result=await kernel.dispatch('send',{id:'fixture',text}) as {eventId:string};activateRelationshipStart(kernel.store('fixture'),now);return result.eventId;}};
}

test('online partner is a premise, not familiarity, invented history or a change to the original start',async t=>{
  const f=await fixture(t),before=structuredClone(f.store.state);
  ensureConnectionPlan(f.store,f.now);assert.equal(connectionPlanContext(f.store,f.now),undefined);
  await f.read();ensureConnectionPlan(f.store,f.now);
  assert.match(relationshipStartContext(f.store,f.now)!.feeling,/网恋.*喜欢/);
  assert.deepEqual(f.store.state.relationship,before.relationship);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM common_ground_journal').get()!.n,0);
  const initial=f.store.get('relationship_start');setRelationshipPremise(f.store,{kind:'liking'},f.now+1);
  assert.deepEqual(f.store.get('relationship_start'),initial);assert.equal(f.store.state.version,before.version+1);
  setRelationshipPremise(f.store,{kind:'online_partner'},f.now+2);ensureConnectionPlan(f.store,f.now+2);
  f.restart();assert.match(relationshipStartContext(f.store,f.now+3)!.feeling,/网恋/);
  assert.ok(connectionPlanContext(f.store,f.now+3));
});

test('connection review is durable, idempotent and independent of physical world waits; it does not send messages',async t=>{
  const f=await fixture(t);await f.read();ensureConnectionPlan(f.store,f.now);
  const messages=f.store.messages().length;
  assert.equal(queueConnectionReview(f.store,f.now+29*MIN),undefined);
  const id=queueConnectionReview(f.store,f.now+30*MIN)!;assert.ok(id);
  assert.equal(queueConnectionReview(f.store,f.now+31*MIN),id);
  f.restart();assert.equal(queueConnectionReview(f.store,f.now+32*MIN),id);
  const row=f.store.db.prepare('SELECT * FROM events WHERE id=?').get(id) as any;
  const event={id,kind:'wake' as const,createdAt:row.created_at,body:JSON.parse(row.body)};
  assert.equal(dependentThoughtStatus(f.store,event,f.now+32*MIN),'independent');
  assert.equal(f.store.messages().length,messages);
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(id);
  assert.equal(queueConnectionReview(f.store,f.now+100*MIN),undefined,'no automatic recurring heartbeat or repeated unresponded messages');
});

test('sleep, focus, context reset and revocation cannot be bypassed by relational motives',async t=>{
  const f=await fixture(t);await f.read();ensureConnectionPlan(f.store,f.now);
  commitPhoneAttention(f.store,{mode:'focused',activity:'认真看书',minutes:60},f.now,'focus');
  assert.equal(queueConnectionReview(f.store,f.now+30*MIN),undefined);
  const id=queueConnectionReview(f.store,f.now+61*MIN)!;
  const row=f.store.db.prepare('SELECT * FROM events WHERE id=?').get(id) as any;
  const event={id,kind:'wake' as const,createdAt:row.created_at,body:JSON.parse(row.body)};
  commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:120,reason:'困了'},'rest','rest',f.now+62*MIN);
  assert.equal(queueConnectionReview(f.store,f.now+90*MIN),undefined);
  assert.equal(connectionReviewStatus(f.store,event,f.now+90*MIN),'obsolete','sleep retires queued ordinary thoughts');
  f.store.set('context_cutoff',100);
  assert.equal(connectionPlanContext(f.store,f.now+91*MIN),undefined);
  assert.equal(connectionReviewStatus(f.store,event,f.now+91*MIN),'obsolete');
  commitConnectionPlan(f.store,{wish:'新打算',wantToKnow:[],wantToShare:[],anticipation:'',nextReviewMinutes:null},f.now+92*MIN,'nonexistent-source');
  assert.equal(connectionPlanContext(f.store,f.now+93*MIN),undefined);
});

test('reported facts join a gradual portrait and respect recall-only, suppression and original source',async t=>{
  const f=await fixture(t),id=await f.read('我喜欢看科幻电影，平时周末会去电影院');
  const trigger={id,kind:'user_message' as const,createdAt:f.now,body:{text:'我喜欢看科幻电影，平时周末会去电影院'}};
  ingestMemoryCandidates(f.store,[{kind:'user_fact',key:'film',content:'对方说喜欢科幻电影，周末会去电影院',confidence:.8}],trigger,f.now+1);
  const p=counterpartPortrait(f.store,f.now+2);assert.equal(p.facts.length,1);assert.equal(p.facts[0].layer,'recent');
  assert.equal(p.facts[0].origin,'对方的自述');assert.ok(p.facts[0].sourceIds.length);
  assert.match(counterpartContext(f.store,f.now+2)!,/科幻电影/);
  const ctx:CharacterContext={instanceId:'fixture',persona:f.store.persona,now:f.now+2,state:f.store.state,memories:[],recentMessages:[],availableTools:[],
    ...counterpartMaterials(f.store,f.now+2),trigger:{id:'review',kind:'wake',createdAt:f.now+2,body:{}},
    narrative:{sleeping:false,cast:[],recentExperience:[],mind:{focus:'休息',location:'家里',intentions:[],updatedAt:f.now,drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}}}};
  const prepared=prepareCharacterPrompt(ctx);
  assert.ok(prepared.evidence.items.some(e=>e.text.includes('科幻电影')&&e.sourceIds.length>0&&e.derived===true));
  assert.ok(!prepared.prompt.includes(id),'portrait must not expose evidence IDs');

  setMemoryAccess(f.store,'film','recall_only',f.now+3);
  assert.equal(counterpartContext(f.store,f.now+4),undefined);assert.equal(counterpartPortrait(f.store,f.now+4).facts.length,1);
  suppressMemory(f.store,'film',null,f.now+5);assert.equal(counterpartPortrait(f.store,f.now+6).facts.length,0);
});

test('unread bodies cannot become portrait facts or activate the online-partner disposition',async t=>{
  const f=await fixture(t);commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:120,reason:'睡觉'},'rest','rest',f.now);
  f.store.set('config',{...f.store.config,testNow:f.now+40*MIN});
  const {eventId:id}=await f.kernel.dispatch('send',{id:'fixture',text:'秘密职业：火星司机'}) as {eventId:string};
  activateRelationshipStart(f.store,f.now+41*MIN);ensureConnectionPlan(f.store,f.now+41*MIN);
  assert.equal(relationshipStartContext(f.store,f.now+41*MIN),undefined);
  assert.equal(connectionPlanContext(f.store,f.now+41*MIN),undefined);
  assert.equal(counterpartPortrait(f.store,f.now+41*MIN).facts.length,0);
  assert.ok(!JSON.stringify(counterpartPortrait(f.store,f.now+41*MIN)).includes('火星司机'));
});

test('context and quick routing retain partner premise, known interests and own motives without numeric shortcut',async t=>{
  const f=await fixture(t);await f.read();ensureConnectionPlan(f.store,f.now);
  const context:CharacterContext={instanceId:'fixture',persona:f.store.persona,now:f.now,state:f.store.state,memories:[],recentMessages:[],availableTools:[],
    relationshipStart:relationshipStartContext(f.store,f.now),connection:connectionPlanContext(f.store,f.now),counterpart:'对方说喜欢科幻电影',
    trigger:{id:'fixture-trigger',kind:'wake',createdAt:f.now,body:{reason:'想起对方'}},
    narrative:{sleeping:false,cast:[],recentExperience:[],mind:{focus:'读书',location:'家里',intentions:[],updatedAt:f.now,drives:{curiosity:.5,shareDesire:.6,socialNeed:.6}}}};
  context.state.affect=applyAffectUpdate(context.state.affect,{expression:{purpose:'反复播报工序专用旧目的',manner:'旧的表达选择',disclosure:'少量'}},f.now);
  const prepared=prepareCharacterPrompt(context);
  assert.ok(!prepared.prompt.includes('反复播报工序专用旧目的'));
  assert.equal(context.state.affect.expression?.purpose,'反复播报工序专用旧目的','audit history remains intact');
  assert.match(prepared.prompt,/网恋/);assert.match(prepared.prompt,/科幻电影/);assert.match(prepared.prompt,/想更了解/);
  assert.ok(!prepared.prompt.includes('一开始的单方好感'));
  const routing=reflectionInput(context,{relationshipStart:context.relationshipStart,connection:context.connection,counterpart:context.counterpart});
  assert.match(JSON.stringify(routing),/网恋/);assert.match(JSON.stringify(routing),/科幻/);
  const plan=validateConnectionPlan({wish:'慢慢认识',wantToKnow:['喜欢哪类电影'],wantToShare:['我的摄影兴趣'],anticipation:'期待',nextReviewMinutes:null});
  const valid=validateCharacterTurn({psychology:{text:'想和对方聊聊喜欢的电影',connection:plan},speech:[],actions:[],nextWakeMinutes:60},context);
  assert.deepEqual(valid.turn.psychology.connection,plan);
  assert.throws(()=>validateConnectionPlan({...plan,nextReviewMinutes:0}));
});

test('an accepted character turn carries the motive into context and persists the next review through restart',async t=>{
  const f=await fixture(t);await f.read();ensureConnectionPlan(f.store,f.now);
  f.store.db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();
  f.store.set('next_narrative_at',f.now+240*MIN);f.store.set('next_wake_at',f.now+240*MIN);
  f.store.set('config',{...f.store.config,testNow:f.now+31*MIN});
  let calls=0;
  f.kernel.narrativeProviders.set('fixture',{
    narrate:async()=>{throw new Error('not a narration turn');},perceive:async()=>{throw new Error('not an external input');},
    decideCharacter:async context=>{calls++;assert.match(context.relationshipStart!.feeling,/网恋/);assert.match(context.connection!.wish,/了解/);
      return validateCharacterTurn({psychology:{text:'想聊聊喜欢的电影，也有点想分享自己的书店',connection:{wish:'慢慢了解彼此',wantToKnow:['对方喜欢的电影'],wantToShare:['自己的书店兴趣'],anticipation:'有点期待',nextReviewMinutes:50}},speech:[],actions:[],nextWakeMinutes:120},context);},
  });
  await f.kernel.tickInstance('fixture');
  assert.equal(calls,1);assert.equal(connectionPlanContext(f.store,f.now+32*MIN)?.wish,'慢慢了解彼此');
  f.restart();assert.equal(connectionPlanContext(f.store,f.now+33*MIN)?.wish,'慢慢了解彼此');
  assert.equal(queueConnectionReview(f.store,f.now+80*MIN),undefined);
  assert.ok(queueConnectionReview(f.store,f.now+82*MIN));
});
