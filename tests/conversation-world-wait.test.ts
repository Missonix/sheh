import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { commitCharacterNovel, migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel, characterNarrativeContext } from '../src/narrative-store.ts';
import { commitConversation, currentConversation, prepareConversation, conversationWakeOrigin,
  dependentThoughtStatus, worldWaitProgress, interruptConversation, clearConversation } from '../src/conversation.ts';
import { projectCharacterConversation } from '../src/character-surface.ts';
import type { CharacterContext, CharacterTurn, NovelEntry } from '../src/narrative-types.ts';
import type { Observation } from '../src/types.ts';
import { commitPhoneAttention, queueFocusReview, focusReviewStatus } from '../src/focus-state.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { attentionToken, messageIsRead } from '../src/message-awareness.ts';

const quiet = ():CharacterTurn => ({psychology:{text:'先留意实际情况。'},speech:[],actions:[],nextWakeMinutes:1});
const attempt = ():CharacterTurn => ({...quiet(),actions:[{kind:'embodied',mode:'self',text:'敲了敲店门，留意里面接下来的动静。'}]});
async function fixture(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'ssai-world-wait-'));let kernel=new Kernel(dir),ordinal=0;
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  let at=kernel.now(kernel.store('fixture'));
  migrateNarrative(kernel.store('fixture'),at);
  kernel.store('fixture').db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(dir,{recursive:true,force:true});});
  const f={get store(){return kernel.store('fixture');},get now(){return at;},advance(ms=1){at+=ms;},
    restart(){kernel.close();kernel=new Kernel(dir);},
    event(kind:Observation['kind']='wake',body:Record<string,unknown>={}):Observation {
      const {eventId}=f.store.enqueue(kind,body,`event-${++ordinal}`,at);
      return{id:eventId,kind,body,createdAt:at};
    },
    context(trigger:Observation):CharacterContext {
      return{instanceId:'fixture',now:at,persona:f.store.persona,state:f.store.state,trigger,memories:[],recentMessages:[],availableTools:[],
        narrative:characterNarrativeContext(f.store,at),conversation:prepareConversation(f.store,trigger,at)};
    },
    commit(turn:CharacterTurn,trigger=f.event()):{runId:string;trigger:Observation} {
      const runId=`run-${++ordinal}`,context=f.context(trigger);
      f.store.transaction(()=>{
        commitCharacterNovel(f.store,turn,trigger,runId,at);
        commitConversation(f.store,context,turn,runId,at);
        f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(trigger.id);
      });return{runId,trigger};
    },
    feedback(anchors:string[],text='门里传来一声椅子挪动的声音。'):{trigger:Observation;perception:NovelEntry} {
      const n=++ordinal;
      const world=appendNovel(f.store,{id:`world-${n}`,at,sourceEventId:`world-event-${n}`,author:'narrator',kind:'world',text,knownBy:[],sourceIds:anchors});
      const perception=appendNovel(f.store,{id:`sense-${n}`,at,sourceEventId:`sense-event-${n}`,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[world.id],details:{sense:'hearing'}});
      const trigger=f.event('observation',{observations:[{id:perception.id,text:perception.text,sense:'hearing'}]});
      return{trigger,perception};
    }};
  return f;
}

test('actual attempts default to a persistent world wait; an explicit different choice is respected',async t=>{
  const f=await fixture(t),first=f.commit(attempt()),episode=currentConversation(f.store)!;
  assert.equal(episode.status,'wait_event');assert.equal(episode.waitingFor,'world');
  assert.equal(episode.worldWait?.sourceRunId,first.runId);assert.equal(episode.worldWait?.anchors.length,1);
  const origin=conversationWakeOrigin(f.store,first.runId),timer=f.event('wake',{wakeOrigin:origin});
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'waiting');
  assert.equal(prepareConversation(f.store,timer,f.now)?.episode?.id,episode.id,'ordinary timer cannot discard its own wait');
  f.restart();assert.equal(dependentThoughtStatus(f.store,timer,f.now),'waiting');
  f.advance(120_000);assert.equal(dependentThoughtStatus(f.store,timer,f.now),'waiting','elapsed time is not world feedback');
  const changed=f.commit({...attempt(),conversation:{next:'finish'}},f.event('user_message',{text:'先做其他事情吧。'}));
  assert.equal(currentConversation(f.store)?.status,'finish');
  assert.deepEqual(conversationWakeOrigin(f.store,changed.runId),{runId:changed.runId});
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'obsolete');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM embodied_action_outcomes WHERE status='pending'").get()!.n,2,'changing focus does not invent action results');
});

test('only new related actual perception resumes the waiting episode, including partial feedback',async t=>{
  const f=await fixture(t),first=f.commit({...attempt(),conversation:{next:'wait_event',waitingFor:'world'}}),episode=currentConversation(f.store)!;
  const timer=f.event('wake',{wakeOrigin:conversationWakeOrigin(f.store,first.runId)}),anchor=episode.worldWait!.anchors[0]!;
  const unrelated=f.feedback([],'远处树叶轻轻摇动。');
  assert.equal(prepareConversation(f.store,unrelated.trigger,f.now)?.episode,null);
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'waiting');
  f.store.db.prepare("UPDATE embodied_action_outcomes SET status='resolved',body=json_set(body,'$.status','resolved') WHERE id=?").run(anchor);
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'waiting','private settlement is not perceived');
  const related=f.feedback([anchor]);
  assert.equal(prepareConversation(f.store,related.trigger,f.now)?.episode?.id,episode.id);
  const forged={...related.trigger,body:{observations:[{id:related.perception.id,text:'伪造的其他结果。',sense:'hearing'}]}};
  assert.equal(worldWaitProgress(f.store,episode,f.now,forged).changed,false,'a real source ID does not authenticate a changed trigger body');
  const forgedStored=f.event('observation',forged.body);
  assert.equal(worldWaitProgress(f.store,episode,f.now,forgedStored).changed,false,'even a persisted event must match the immutable perception text');
  assert.deepEqual(worldWaitProgress(f.store,episode,f.now).relatedPerceptionIds,[related.perception.id]);
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'ready');
  assert.equal(prepareConversation(f.store,unrelated.trigger,f.now)?.episode,null,'another queued observation cannot borrow the related receipt');
  const next=f.commit({...quiet(),conversation:{next:'wait_event',waitingFor:'world'}},related.trigger),rewait=currentConversation(f.store)!;
  assert.deepEqual(rewait.worldWait!.anchors,[anchor]);
  assert.equal(worldWaitProgress(f.store,rewait,f.now).changed,false,'same partial perception is not replayed as new feedback');
  const nextTimer=f.event('wake',{wakeOrigin:conversationWakeOrigin(f.store,next.runId)});
  assert.equal(dependentThoughtStatus(f.store,nextTimer,f.now),'waiting');
  f.restart();assert.equal(dependentThoughtStatus(f.store,nextTimer,f.now),'waiting');
  f.feedback([anchor],'有人从里面打开了门。');
  assert.equal(dependentThoughtStatus(f.store,nextTimer,f.now),'ready');
});

test('real external inputs, natural wake and an actual attention buffer can interrupt a world wait',async t=>{
  const f=await fixture(t),first=f.commit(attempt()),origin=conversationWakeOrigin(f.store,first.runId);
  for(const kind of ['user_message','notification','tool_result','arrival','observation'] as const)
    assert.equal(dependentThoughtStatus(f.store,f.event(kind,{wakeOrigin:origin}),f.now),'independent',kind);
  assert.equal(dependentThoughtStatus(f.store,f.event('wake',{restPeriodId:'real-sleep-period',wakeOrigin:origin}),f.now),'independent');
  assert.equal(dependentThoughtStatus(f.store,f.event('wake',{alarm:true,wakeOrigin:origin}),f.now),'independent');
  const attention=f.event('wake',{attentionReview:true,wakeOrigin:origin});
  assert.equal(dependentThoughtStatus(f.store,attention,f.now),'waiting','an empty review marker does not fabricate a stimulus');
  const sensed=f.feedback([]);
  f.store.db.prepare("UPDATE events SET status='attention_buffered' WHERE id=?").run(sensed.trigger.id);
  f.store.set('activity_attention_buffer',[{eventId:sensed.trigger.id,sourceIds:[sensed.perception.id],at:f.now}]);
  assert.equal(dependentThoughtStatus(f.store,attention,f.now),'independent');
  assert.equal(dependentThoughtStatus(f.store,f.event('wake',{wakeOrigin:{runId:'independent-new-activity'}}),f.now),'independent','unrelated owned activity does not inherit all pending waits');
});

test('a new user decision retires the dependent timer while keeping the old wait auditable',async t=>{
  const f=await fixture(t),first=f.commit(attempt()),old=currentConversation(f.store)!;
  const timer=f.event('wake',{wakeOrigin:conversationWakeOrigin(f.store,first.runId)});
  interruptConversation(f.store,f.now);const incoming=f.event('user_message',{text:'先聊一会儿吧。'});
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'obsolete');
  const next=f.commit({...quiet(),conversation:{next:'finish'}},incoming);
  const preserved=JSON.parse((f.store.db.prepare('SELECT body FROM conversation_episodes WHERE id=?').get(old.id) as {body:string}).body);
  assert.deepEqual(preserved.worldWait,old.worldWait);
  assert.equal(dependentThoughtStatus(f.store,f.event('wake',{wakeOrigin:conversationWakeOrigin(f.store,next.runId)}),f.now),'independent');
  assert.equal(dependentThoughtStatus(f.store,{id:'old-continuation',kind:'conversation',createdAt:f.now,body:{episodeId:old.id,revision:old.revision}},f.now),'obsolete');
});

test('NPC speech binds only its committed utterance and host wait references never reach character prose',async t=>{
  const f=await fixture(t),first=f.commit({...quiet(),speech:[{to:'npc_clerk',text:'你好，现在方便问一下印刷吗？'}],conversation:{next:'wait_event',waitingFor:'world'}});
  const episode=currentConversation(f.store)!;assert.equal(episode.worldWait!.anchors.length,1);
  const unrelated=appendNovel(f.store,{id:'own-thought',at:f.now,sourceEventId:'thought',author:'character',kind:'psychology',text:'我猜他可能不想回答。',knownBy:['character'],sourceIds:episode.worldWait!.anchors});
  const falseFeedback=f.feedback([unrelated.id]);assert.equal(worldWaitProgress(f.store,episode,f.now,falseFeedback.trigger).changed,false,'a thought cannot bridge external causality');
  const actual=f.feedback(episode.worldWait!.anchors,'店员说：现在可以。');
  assert.equal(worldWaitProgress(f.store,episode,f.now,actual.trigger).changed,true);
  const projected=JSON.stringify(projectCharacterConversation(prepareConversation(f.store,actual.trigger,f.now),'Asia/Shanghai'));
  for(const id of [first.runId,episode.id,...episode.worldWait!.anchors])assert(!projected.includes(id));
  assert(!projected.includes('worldWait'));assert(!projected.includes('afterSeq'));
});

test('legacy waits do not invent anchors or success; cleared or revoked contexts do not remain locked',async t=>{
  const f=await fixture(t),first=f.commit(attempt()),episode=currentConversation(f.store)!;
  const origin=conversationWakeOrigin(f.store,first.runId),timer=f.event('wake',{wakeOrigin:origin});
  f.store.set('next_wake_origin',origin);
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(episode.worldWait!.anchors[0]!,'revoked',f.now);
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'obsolete');
  delete episode.worldWait;
  f.store.db.prepare('UPDATE conversation_episodes SET body=? WHERE id=?').run(JSON.stringify(episode),episode.id);
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'waiting');
  const unrelated=f.feedback([]);assert.equal(prepareConversation(f.store,unrelated.trigger,f.now)?.episode,null);
  assert.equal(worldWaitProgress(f.store,episode,f.now).changed,false);
  clearConversation(f.store,f.now,'fixture reset');assert.equal(dependentThoughtStatus(f.store,timer,f.now),'obsolete');
  assert.equal(f.store.get('next_wake_origin'),undefined);
  const independent=f.event('wake',{wakeOrigin:f.store.get('next_wake_origin')});
  assert.equal(dependentThoughtStatus(f.store,independent,f.now),'independent','a freshly reset context can think normally');
  f.restart();assert.equal(dependentThoughtStatus(f.store,independent,f.now),'independent');
});

test('an actual focus deadline gives one independent choice without claiming world feedback or reading messages',async t=>{
  const f=await fixture(t),first=f.commit(attempt()),episode=currentConversation(f.store)!;
  const origin=conversationWakeOrigin(f.store,first.runId),timer=f.event('wake',{wakeOrigin:origin});
  const focus=commitPhoneAttention(f.store,{mode:'focused',activity:'翻看自己的速写本',minutes:2},f.now,'focus-one');
  assert.equal(queueFocusReview(f.store,f.now),undefined);
  f.advance(2*60_000);const id=queueFocusReview(f.store,f.now)!;assert.ok(id);
  const body=JSON.parse((f.store.db.prepare('SELECT body FROM events WHERE id=?').get(id) as {body:string}).body);
  const review:Observation={id,kind:'wake',body,createdAt:f.now};
  assert.equal(dependentThoughtStatus(f.store,review,f.now),'independent');
  assert.equal(prepareConversation(f.store,review,f.now)?.episode,null);
  assert.equal(dependentThoughtStatus(f.store,timer,f.now),'waiting');
  assert.equal(worldWaitProgress(f.store,episode,f.now).changed,false);
  assert.equal(queueFocusReview(f.store,f.now),id);f.restart();assert.equal(queueFocusReview(f.store,f.now),id);
  assert.equal(focusReviewStatus(f.store,{...review,id:'invented'},f.now),'obsolete');
  assert.equal(focusReviewStatus(f.store,{...review,body:{...body,focusReview:{...body.focusReview,token:'invented'}}},f.now),'obsolete');
  const unread=f.event('user_message',{text:'还未打开的信息。'});f.store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(unread.id);
  assert.equal(messageIsRead(f.store,unread.id),false);assert.equal(queueFocusReview(f.store,f.now),id);assert.equal(messageIsRead(f.store,unread.id),false);
  assert.equal(f.store.db.prepare('SELECT status FROM embodied_action_outcomes WHERE id=?').get(episode.worldWait!.anchors[0]!)!.status,'pending');
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(id);
  assert.equal(queueFocusReview(f.store,f.now),undefined);f.restart();assert.equal(queueFocusReview(f.store,f.now),undefined);
  assert.equal(focus.until,f.now);
});

test('focus review respects real sleep and is invalidated by changed choices or context reset',async t=>{
  const f=await fixture(t);f.commit(attempt());
  commitPhoneAttention(f.store,{mode:'focused',activity:'整理思路',minutes:1},f.now,'focus-before-sleep');
  const rest=commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:180,reason:'需要休息。'},'sleep','sleep-run',f.now);
  f.advance(rest.asleepAt!-f.now+35*60_000);assert.equal(sleepSnapshot(f.store,f.now).stage,'deep');
  assert.equal(queueFocusReview(f.store,f.now),undefined,'focus expiry never wakes deep sleep');
  f.advance(rest.plannedWakeAt!-f.now);const id=queueFocusReview(f.store,f.now)!;assert.ok(id);
  const body=JSON.parse((f.store.db.prepare('SELECT body FROM events WHERE id=?').get(id) as {body:string}).body);
  const old:Observation={id,kind:'wake',body,createdAt:f.now};assert.equal(focusReviewStatus(f.store,old,f.now),'ready');
  commitPhoneAttention(f.store,{mode:'conversation'},f.now,'new-user-choice');
  assert.equal(dependentThoughtStatus(f.store,old,f.now),'obsolete');assert.equal(queueFocusReview(f.store,f.now),undefined);
  commitPhoneAttention(f.store,{mode:'focused',activity:'重新整理桌面',minutes:1},f.now,'focus-after-wake');
  f.advance(60_000);const nextId=queueFocusReview(f.store,f.now)!;assert.ok(nextId);
  const nextBody=JSON.parse((f.store.db.prepare('SELECT body FROM events WHERE id=?').get(nextId) as {body:string}).body);
  const next:Observation={id:nextId,kind:'wake',body:nextBody,createdAt:f.now},boundary=attentionToken(f.store,f.now);
  clearConversation(f.store,f.now,'reset');assert.notEqual(attentionToken(f.store,f.now),boundary,'an in-flight review loses its attention authority');
  assert.equal(dependentThoughtStatus(f.store,next,f.now),'obsolete');assert.equal(queueFocusReview(f.store,f.now),undefined);
  f.restart();assert.equal(queueFocusReview(f.store,f.now),undefined);
});

test('a completed post-focus turn or queued natural wake can absorb the focus deadline without replay',async t=>{
  const f=await fixture(t);commitPhoneAttention(f.store,{mode:'focused',activity:'读一会儿书',minutes:1},f.now,'legacy-focus');
  f.advance(60_000);const wake=f.event('wake',{restPeriodId:'ended-sleep',plannedWakeAt:f.now});
  assert.equal(queueFocusReview(f.store,f.now),undefined,'natural wake already gives an independent choice');
  f.store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES ('awake-review',?,0,?,?,'completed','character')").run(wake.id,f.now,f.now);
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(wake.id);
  assert.equal(queueFocusReview(f.store,f.now),undefined);f.restart();assert.equal(queueFocusReview(f.store,f.now),undefined);
  commitPhoneAttention(f.store,{mode:'focused',activity:'稍后再读一页',minutes:1},f.now,'new-focus');
  f.advance(60_000);assert.ok(queueFocusReview(f.store,f.now),'a new independent choice gets its own deadline');
});
