import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel, commitPerception } from '../src/narrative-store.ts';
import { currentConversation } from '../src/conversation.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import type { CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';

const MINUTE=60_000;
const quiet=():CharacterTurn=>({psychology:{text:'先照顾眼前的事。'},speech:[],actions:[],nextWakeMinutes:1});
function provider(overrides:Partial<NarrativeProvider>={}):NarrativeProvider {return {
  narrate:async()=>({decision:{summary:'暂无新的动静。',paragraphs:[],cast:[],continuity:'环境暂时平静。',nextEventMinutes:120}}),
  perceive:async()=>({decision:{summary:'没有新的感知。',observations:[]}}),
  decideCharacter:async c=>validateCharacterTurn(quiet(),c),...overrides,
};}
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-causal-feedback-'));let kernel=new Kernel(root);
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const s=kernel.store('alice');migrateNarrative(s,kernel.now(s));s.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  s.set('next_wake_at',kernel.now(s)+120*MINUTE);s.set('next_narrative_at',kernel.now(s)+120*MINUTE);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  return {get k(){return kernel;},get s(){return kernel.store('alice');},
    now(){return kernel.now(kernel.store('alice'));},tick(){return kernel.tickInstance('alice');},
    advance(ms:number){const s=kernel.store('alice');s.set('config',{...s.config,testNow:kernel.now(s)+ms});},
    restart(p:NarrativeProvider){kernel.close();kernel=new Kernel(root);kernel.narrativeProviders.set('alice',p);},
    set(p:NarrativeProvider){kernel.narrativeProviders.set('alice',p);}};
}

test('queued perception runs before an expired inner timer, even immediately after narration',async t=>{
  const f=await fixture(t),seen:string[]=[];
  f.set(provider({narrate:async()=>{seen.push('world');return {decision:{summary:'门内有动静。',paragraphs:[{kind:'world',text:'门内传来脚步声。',knownBy:[],sourceIds:[]}],cast:[],continuity:'门内有脚步声。',nextEventMinutes:120}};},
    perceive:async c=>{seen.push('sense');return {decision:{summary:'听到脚步声。',observations:[{text:'门内传来脚步声。',sense:'hearing',sourceIds:[c.candidates[0]!.id]}]}};},
    decideCharacter:async c=>{seen.push('role');assert.equal(c.trigger.kind,'observation');assert.match(JSON.stringify(c.trigger.body),/脚步声/);return validateCharacterTurn(quiet(),c);}}));
  f.s.set('next_narrative_at',f.now());f.s.set('next_wake_at',f.now());
  await f.tick();await f.tick();await f.tick();
  assert.deepEqual(seen,['world','sense','role']);
});

test('failed world generation and restart cannot turn waiting into repeated inner calls; a new message can change plans',async t=>{
  const f=await fixture(t);let calls=0,worldCalls=0;
  const p=provider({narrate:async()=>{worldCalls++;throw new Error('synthetic world unavailable');},decideCharacter:async c=>{
    calls++;
    return validateCharacterTurn(calls===1?{...quiet(),actions:[{kind:'embodied',mode:'self',text:'敲门，留意里面接下来的动静。'}],conversation:{next:'wait_event',waitingFor:'world',openPoints:['看看门内有什么动静']}}:
      {...quiet(),conversation:{next:'finish'},speech:[{to:'user',text:'好，我先处理你说的事。'}]},c);
  }});
  f.set(p);await f.k.dispatch('send',{id:'alice',text:'到门口看看吧。'});await f.tick();
  assert.equal(calls,1);assert.equal(currentConversation(f.s)?.worldWait?.anchors.length,1);
  await f.tick();assert.equal(worldCalls,1);
  // Simulate an already queued legacy timer as well as the persisted next wake.
  f.s.enqueue('wake',{reason:'到了下次思考时间'},'legacy-clock',f.now());
  f.restart(p);f.advance(2*MINUTE);
  for(let i=0;i<4;i++)await f.tick();
  assert.equal(calls,1);assert.equal(currentConversation(f.s)?.status,'wait_event');
  assert.equal(f.s.db.prepare("SELECT status FROM events WHERE dedup='legacy-clock'").get()?.status,'superseded');
  assert.ok(Number(f.s.db.prepare("SELECT count(*) n FROM runs WHERE status='failed' AND purpose='narrator'").get()?.n)>=1,'failed world evidence retained');
  await f.k.dispatch('send',{id:'alice',text:'先别管门了，我有件事想问你。'});await f.tick();
  assert.equal(calls,2);assert.equal(currentConversation(f.s)?.status,'finish');
  assert.equal(f.s.db.prepare("SELECT count(*) n FROM embodied_action_outcomes WHERE status='pending'").get()?.n,1,'changing plans does not invent an old result');
});

test('partial related perception resumes the waiting thread without completing its attempt',async t=>{
  const f=await fixture(t);let calls=0;let waitingId='';
  f.set(provider({decideCharacter:async c=>{calls++;
    if(calls===1)return validateCharacterTurn({...quiet(),actions:[{kind:'embodied',mode:'self',text:'敲门，等里面的动静。'}]},c);
    assert.equal(c.conversation?.episode?.id,waitingId);assert.equal(c.trigger.kind,'observation');
    return validateCharacterTurn({...quiet(),conversation:{next:'finish'}},c);
  }}));
  await f.k.dispatch('send',{id:'alice',text:'试试敲门吧。'});await f.tick();
  const e=currentConversation(f.s)!;waitingId=e.id;assert.equal(e.status,'wait_event','omitted conversation follows the actual attempt');
  const attemptId=e.worldWait!.anchors[0]!;f.s.set('next_narrative_at',f.now()+120*MINUTE);f.advance(2*MINUTE);
  const world=appendNovel(f.s,{id:'world-progress',at:f.now(),sourceEventId:'world-event',kind:'world',author:'narrator',text:'门内传来几步脚步声。',knownBy:[],sourceIds:[attemptId]});
  const observations=commitPerception(f.s,{summary:'听到门内动静。',observations:[{text:world.text,sense:'hearing',sourceIds:[world.id]}]},'sense-event','sense-run',f.now());
  f.s.enqueue('observation',{observations:observations.map(o=>({id:o.id,text:o.text,sense:'hearing'}))},'related-feedback',f.now());
  await f.tick();assert.equal(calls,2);assert.equal(f.s.db.prepare("SELECT status FROM embodied_action_outcomes WHERE id=?").get(attemptId)?.status,'pending');
});

test('world waiting does not preempt a real user input with queued perception',async t=>{
  const f=await fixture(t),seen:string[]=[];
  f.set(provider({perceive:async()=>{seen.push('sense');return {decision:{summary:'没有新感知。',observations:[]}};},decideCharacter:async c=>{seen.push('role');assert.equal(c.trigger.kind,'user_message');return validateCharacterTurn(quiet(),c);}}));
  const world=appendNovel(f.s,{id:'fresh-world',at:f.now(),sourceEventId:'world-event',kind:'world',author:'narrator',text:'窗外吹来一阵风。',knownBy:[],sourceIds:[]});
  f.s.enqueue('perception',{sourceIds:[world.id]},'pending-perception',f.now());
  await f.k.dispatch('send',{id:'alice',text:'等一下。'});await f.tick();assert.deepEqual(seen,['role']);
});

test('a real independent focus period can end during a world wait and is reconsidered only once',async t=>{
  const f=await fixture(t);let calls=0;
  f.set(provider({decideCharacter:async c=>{
    calls++;
    if(calls===1)return validateCharacterTurn({...quiet(),psychology:{text:'等门内后续的同时，先整理一下手边的照片。',phoneAttention:{mode:'focused',activity:'整理手边的照片',minutes:2}},
      actions:[{kind:'embodied',mode:'self',text:'敲门，留意后续动静。'}],conversation:{next:'wait_event',waitingFor:'world'}},c);
    assert.equal(c.trigger.kind,'wake');assert.ok(c.trigger.body.focusReview);
    assert.equal(c.pendingActions?.length,1);assert.equal(c.pendingActions?.[0]?.feedback?.length,0);
    return validateCharacterTurn({...quiet(),conversation:{next:'finish'},nextWakeMinutes:120},c);
  }}));
  await f.k.dispatch('send',{id:'alice',text:'去敲门问一下吧。'});await f.tick();
  f.s.set('next_narrative_at',f.now()+120*MINUTE);
  f.advance(MINUTE);await f.tick();assert.equal(calls,1,'dependent thinking still waits before independent focus ends');
  f.advance(MINUTE);await f.tick();assert.equal(calls,2);
  await f.tick();await f.tick();assert.equal(calls,2,'focus review is not a recurring artificial stimulus');
  assert.equal(f.s.db.prepare("SELECT status FROM embodied_action_outcomes LIMIT 1").get()?.status,'pending');
});
