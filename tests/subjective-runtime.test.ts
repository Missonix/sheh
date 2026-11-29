import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { Kernel } from '../src/kernel.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { acquireMessage } from '../src/message-awareness.ts';
import { applyAffectUpdate, evolveAffect } from '../src/affect.ts';
import { prepareCharacterPrompt, validateCharacterModelTurn } from '../src/character-narrative.ts';
import { bindAffectSources, claimCharacterLegacyDelta, commitSubjectiveJudgments, visibleAffect } from '../src/subjective-runtime.ts';
import { initializeRelationshipStorage, relationshipAudit, relationshipContext } from '../src/relationship.ts';
import { executeRelationshipTool } from '../src/relationship-tools.ts';
import { understandingContext } from '../src/understanding.ts';
import { resolveFullMemoryEvidence } from '../src/memory-evidence.ts';
import { jevConfig } from '../src/jev.ts';
import { reflectionConfig } from '../src/fast-reflection.ts';
import type { AffectEpisodeUpdate } from '../src/affect.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider, NovelEntry } from '../src/narrative-types.ts';
import type { Observation } from '../src/types.ts';
import type { RelationshipUpdate } from '../src/relationship.ts';

const NOW=Date.parse('2026-09-22T08:00:00Z'), MINUTE=60_000;
const persona=await loadPersona(resolve('characters/linche.json'));
const criticism='你拍的照片不怎么样，根本不值得花这么多时间。';
const clarification='我刚才说得太重了。我只是担心你今天太累，不是否定你的照片。';
const oldView='他可能不理解我为什么重视摄影，我先保留对他的摄影判断的信任。';
const correctedView='他澄清了关心的是我的精力，这次不该理解成对摄影价值的否定。';
const feeling=(extra:Partial<AffectEpisodeUpdate>={}):AffectEpisodeUpdate=>({topic:'摄影投入被轻率评价',target:'用户',label:'委屈',cause:criticism,
  feeling:'认真做的事情被轻率否定，让我有些受伤。',intensity:.8,valence:-.6,arousal:.6,halfLifeMinutes:60,basis:'new_event',reason:'刚才真正读到的评价让我觉得投入没有被认真对待。',
  evidence:[{text:criticism,source:'user'}],...extra});
const opinion=(extra:Partial<RelationshipUpdate>={}):RelationshipUpdate=>({subject:'用户',aspect:'competence',domain:'摄影',view:oldView,
  reason:'对方否定了投入，却没有说照片具体哪里不好。',confidence:'tentative',basis:'experience',stance:-.3,evidence:[{text:criticism,source:'user'}],...extra});
const response=(psychology:CharacterTurn['psychology']):CharacterTurn=>({psychology,speech:[],actions:[],nextWakeMinutes:120});

function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-subjective-runtime-')),store=new Store(dir);initializeRelationshipStorage(store);
  store.set('persona',persona);store.set('state',createInitialState(persona,NOW));
  store.set('config',{id:'role',provider:'demo',clock:'test',testNow:NOW});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;
}
function round(store:Store,key:string,at:number,body?:string,kind:Observation['kind']=body?'user_message':'wake',payloadOverride?:Record<string,unknown>){
  const payload=payloadOverride??(kind==='user_message'?{text:body!}:{reason:body??'到了自己安排的思考时刻。'});
  const eventId=store.enqueue(kind,payload,key,at).eventId;
  if(kind==='user_message'){
    const message=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(key,body!,at,eventId);
    store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(eventId,Number(message.lastInsertRowid),at,'awake','direct_read');
    acquireMessage(store,eventId,at,`read:${key}`);
  }
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const runId=`run:${key}`;store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  const entries=store.db.prepare('SELECT seq,body FROM narrative_entries ORDER BY seq').all() as {seq:number;body:string}[];
  const state=structuredClone(store.state);state.affect=visibleAffect(store,evolveAffect(state.affect,at),at,kind==='user_message'?eventId:undefined);
  const context:CharacterContext={instanceId:'role',persona,now:at,state,trigger:{id:eventId,kind,body:payload,createdAt:at},memories:[],recentMessages:[],availableTools:[],
    relationships:relationshipContext(store,'',at),understandings:understandingContext(store,'',at),narrative:{mind:{focus:'整理刚拍的照片',intentions:[],location:'家里',updatedAt:at,drives:{curiosity:.4,shareDesire:.5,socialNeed:.3}},
      recentExperience:entries.map(entry=>({...JSON.parse(entry.body),seq:entry.seq}) as NovelEntry),cast:[],sleeping:kind==='dream'}};
  const prepared=prepareCharacterPrompt(context);
  return {context,prepared,runId,eventId,commit(raw:CharacterTurn){
    const result=validateCharacterModelTurn(raw,context),turn=result.turn;
    store.transaction(()=>{
      const state=store.state;
      if(turn.psychology.affect)state.affect=applyAffectUpdate(state.affect,turn.psychology.affect,at,bindAffectSources(store,turn.psychology.affect,prepared,at,kind==='user_message'?eventId:undefined));
      if(result.decision.relationshipDelta){const delta=claimCharacterLegacyDelta(store,result.decision.relationshipDelta,prepared,runId,eventId,at,kind==='user_message'?eventId:undefined);if(delta)for(const name of ['trust','familiarity','affinity'] as const)state.relationship[name]=Math.min(1,Math.max(0,state.relationship[name]+delta[name]));}
      state.updatedAt=at;state.version++;store.set('state',state);
      appendNovel(store,{id:`${runId}:0`,at,sourceEventId:eventId,author:'character',kind:kind==='dream'?'dream':'psychology',text:turn.psychology.text,knownBy:['character'],sourceIds:[...new Set(prepared.evidence.items.flatMap(item=>item.sourceIds))]});
      commitSubjectiveJudgments(store,turn,context,prepared,runId,at,kind==='user_message'?eventId:undefined);
      store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,runId);store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
    });return result;
  }};
}

test('multiple current perceptions need a selected quotation and never acquire unrelated affect provenance',t=>{
  const store=fixture(t), observations=[{id:'actual-criticism',text:criticism,sense:'hearing'}, {id:'passing-rain',text:'窗外开始下雨。',sense:'sight'}];
  const eventId=store.enqueue('observation',{observations},'perception-group',NOW).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  for(const item of observations)appendNovel(store,{id:item.id,at:NOW,sourceEventId:eventId,author:'perception',kind:'perception',text:item.text,knownBy:['character'],sourceIds:[],details:{sense:item.sense}});
  const current=round(store,'perceived-group',NOW,undefined,'observation',{observations}),before=store.state;
  assert.throws(()=>current.commit(response({text:'被评价后有些委屈。',affect:{episodes:[feeling({evidence:undefined})]}})),/多个输入则引用对应原文/);
  assert.deepEqual(store.state,before,'rejected provenance cannot partly change feelings');
  current.commit(response({text:'评价让我委屈，雨并没有改变我的感受。',affect:{episodes:[feeling({evidence:[{text:criticism,source:'perception'}]})]}}));
  assert.deepEqual(store.state.affect?.episodes[0].sourceIds,['actual-criticism']);
});

test('actual prompt evidence supports criticism, repeated reflection, specific clarification and idempotent replay across modules',t=>{
  const store=fixture(t),first=round(store,'criticism',NOW,criticism);
  first.commit(response({text:'先确认对方的意思。',affect:{episodes:[feeling()]},relationships:[opinion(),opinion({aspect:'benevolence',domain:'沟通',view:'我还不能判断他是不是有意挖苦。',reason:'这句话听起来不友善，但还没有澄清。',stance:-.1})]}));
  const origin=store.state.affect!.episodes[0].occurredAt;assert.equal(origin,NOW);assert.equal(relationshipAudit(store,{now:NOW}).length,2);
  const replay=round(store,'continued-thought',NOW+10*MINUTE);
  replay.commit(response({text:'我又想到了先前那句话，仍没有新证据。',affect:{episodes:[feeling({intensity:.99,basis:'reappraisal'})]},relationships:[opinion({view:'想了第二遍，觉得他更不懂摄影了。',stance:-.8})]}));
  assert.equal(store.state.affect!.episodes.length,1);assert.ok(store.state.affect!.episodes[0].intensity<.8,'unchanged interpretation must not refresh injury intensity');
  assert.equal(store.state.affect!.episodes[0].updatedAt,NOW);assert.equal(relationshipAudit(store,{now:NOW+10*MINUTE}).length,2,'old evidence cannot count as another criticism');
  const explained=round(store,'clarification',NOW+11*MINUTE,clarification);
  const eased=feeling({basis:'reappraisal',intensity:.15,valence:-.1,arousal:.2,reason:'对方明确澄清担心的是我的精力，我修正了先前的理解。',feeling:'知道他想表达关心，委屈缓和了。',evidence:[{text:clarification,source:'user'}]});
  const corrected=opinion({basis:'correction',revises:oldView,view:correctedView,reason:'这次明确读到了对原话的解释。',stance:.2,evidence:[{text:clarification,source:'user'}]});
  explained.commit(response({text:'原来关心的是我太累了。',affect:{episodes:[eased]},relationships:[corrected]}));
  assert.equal(store.state.affect!.episodes[0].intensity,.15);assert.equal(store.state.affect!.episodes[0].occurredAt,origin);
  const current=relationshipContext(store,'',NOW+11*MINUTE);assert.equal(current.entries.find(x=>x.aspect==='competence')?.view,correctedView);
  assert.equal(current.entries.find(x=>x.aspect==='benevolence')?.view,'我还不能判断他是不是有意挖苦。','correcting one aspect must not rewrite all other judgments');
  const repeat=round(store,'repeat-explanation',NOW+21*MINUTE);
  assert.throws(()=>validateCharacterModelTurn(response({text:'过期的旧结论不再是本轮修订目标。',relationships:[corrected]}),repeat.context),/尚未在本轮展开/);
  repeat.commit(response({text:'还是那段解释，没有第二次道歉发生。',affect:{episodes:[{...eased,intensity:.3}]},relationships:[{...corrected,revises:correctedView}]}));
  assert.equal(store.state.affect!.episodes[0].updatedAt,NOW+11*MINUTE);assert.ok(store.state.affect!.episodes[0].intensity<.15);
  assert.equal(relationshipAudit(store,{now:NOW+21*MINUTE}).length,3);
  const final=relationshipContext(store,'',NOW+21*MINUTE);assert.equal(final.entries.find(x=>x.aspect==='competence')?.stance,.2);
});

test('natural counterpart identity preserves historical judgments and feelings through corrections without acquiring unread information',t=>{
  const store=fixture(t),counterpart='正在通信的对方';
  const earlierUnderstanding='那句话让我有些受伤。我还不知道对方是否理解摄影对我的意义。';
  const clarifiedUnderstanding='对方澄清在意的是我的疲惫。我现在更愿意先问清楚措辞，而不是立刻认定他否定摄影。';
  round(store,'legacy-person',NOW,criticism).commit(response({text:'先留下这次实际相处带来的感受。',
    affect:{episodes:[feeling()]},relationships:[opinion()],
    understandings:[{subject:'用户',kind:'person',text:earlierUnderstanding,evidence:[{text:criticism}]}]}));
  const episodeIdentity=store.state.affect!.episodes[0].identity;

  const next=round(store,'natural-person',NOW+MINUTE,clarification);
  assert.equal(next.prepared.input.relationships.entries[0].subject,counterpart);
  assert.equal(next.prepared.input.understandings.subjects[0].subject,counterpart);
  assert.equal(next.prepared.input.state.affect.episodes[0].target,counterpart);
  const shownFeeling=next.prepared.input.state.affect.episodes[0];
  const shownView=next.prepared.input.relationships.entries[0].view;
  const shownUnderstanding=next.prepared.input.understandings.subjects[0].latest;
  const corrected=next.commit(response({text:'听到解释以后，我修正先前的判断，委屈也缓和了。',
    affect:{episodes:[feeling({target:counterpart,continues:{topic:shownFeeling.topic,target:shownFeeling.target,label:shownFeeling.label},
      basis:'reappraisal',intensity:.2,reason:'对方解释担心的是我太累，原先的理解有所偏差。',evidence:[{text:clarification}]})]},
    relationships:[opinion({subject:counterpart,basis:'correction',revises:shownView,view:correctedView,
      reason:'对方已经明确澄清。',evidence:[{text:clarification}]})],
    understandings:[{subject:counterpart,kind:'person',text:clarifiedUnderstanding,corrects:shownUnderstanding,
      conclusion:clarifiedUnderstanding,evidence:[{text:clarification}]}]}));
  assert.equal(corrected.turn.psychology.relationships![0].subject,'用户');
  assert.equal(corrected.turn.psychology.understandings![0].subject,'用户');
  assert.equal(corrected.turn.psychology.affect!.episodes![0].target,'用户');
  assert.equal(store.state.affect!.episodes.length,1);
  assert.equal(store.state.affect!.episodes[0].identity,episodeIdentity);
  const identities=store.db.prepare('SELECT DISTINCT subject_id,subject FROM relationship_journal').all();
  assert.deepEqual(identities.map(row=>({...row})),[{subject_id:'user',subject:'用户'}]);
  const subjects=store.db.prepare('SELECT DISTINCT subject,subject_key FROM understanding_journal').all();
  assert.equal(subjects.length,1);assert.equal(subjects[0].subject,'用户','a new display label must not create another person file');

  const secret='我刚刚拿到了一个未公开的摄影奖，请不要告诉别人。';
  const unreadAt=NOW+2*MINUTE,unreadId=store.enqueue('user_message',{text:secret},'unread-person-update',unreadAt).eventId;
  const unreadMessage=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run('unread-person-update',secret,unreadAt,unreadId);
  store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(unreadId,Number(unreadMessage.lastInsertRowid),unreadAt,'deep','unnoticed');
  store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(unreadId);
  appendNovel(store,{id:`unread:${unreadId}`,at:unreadAt,sourceEventId:unreadId,author:'user',kind:'user_message',text:secret,actorId:'user',knownBy:['user'],sourceIds:[unreadId]});
  const reflection=round(store,'natural-person-reflection',NOW+3*MINUTE);
  assert.equal(reflection.prepared.prompt.includes(secret),false,'display alias mapping must not acquire another inbox message');
  assert.equal(reflection.prepared.input.relationships.entries[0].subject,counterpart);
  assert.equal(reflection.prepared.input.understandings.subjects[0].latest,clarifiedUnderstanding);
  const before=store.state;
  assert.throws(()=>reflection.commit(response({text:'不能凭一个自然称呼获得尚未看到的消息。',
    relationships:[opinion({subject:counterpart,aspect:'appreciation',view:'我很欣赏对方刚获得的摄影奖。',evidence:[{text:secret}]})]})),/依据|实际看到|原文|可见|展开/);
  assert.deepEqual(store.state,before);
  const reflectedFeeling=reflection.prepared.input.state.affect.episodes[0];
  reflection.commit(response({text:'没有新的外部反馈，只是重新想清楚相处时可以怎样开口。',
    affect:{episodes:[feeling({target:counterpart,continues:{topic:reflectedFeeling.topic,target:counterpart,label:reflectedFeeling.label},
      basis:'settling',intensity:.1,reason:'重新想起已经读到的澄清，愿意先询问具体意思。',evidence:[{text:clarification}]})]},
    relationships:[opinion({subject:counterpart,basis:'reflection',revises:correctedView,view:'我可以先询问对方对照片的具体看法，仍不凭这一次澄清判断摄影能力。',
      reason:'关心精力和摄影鉴赏是两个不同方面。',evidence:[{text:correctedView,source:'reflection'}]})],
    understandings:[{subject:counterpart,kind:'person',text:'我愿意先问清楚意思，同时保留对摄影判断能力的未知。',corrects:clarifiedUnderstanding,
      evidence:[{text:clarifiedUnderstanding,source:'memory'}]}]}));
  assert.equal(store.state.affect!.episodes.length,1);assert.equal(store.state.affect!.episodes[0].identity,episodeIdentity);
  assert.equal(Number(store.db.prepare('SELECT count(DISTINCT subject_id) AS n FROM relationship_journal').get()!.n),1);
  assert.equal(Number(store.db.prepare('SELECT count(DISTINCT subject_key) AS n FROM understanding_journal').get()!.n),1);
  assert.equal(store.db.prepare('SELECT read_at FROM message_awareness WHERE event_id=?').get(unreadId)!.read_at,null);
  assert.ok(relationshipAudit(store,{now:NOW+3*MINUTE}).every(row=>row.sourceIds.every(id=>!id.includes(unreadId))));
});

test('legacy numeric relationships do not accumulate on self-scheduled thought or repeated clarification',t=>{
  const store=fixture(t),start=store.state.relationship.trust;
  const first=round(store,'criticism',NOW,criticism);first.commit(response({text:'先确认一下。',relationshipDelta:{trust:-.03,familiarity:0,affinity:0}}));
  assert.equal(store.state.relationship.trust,start-.03);
  round(store,'thinking',NOW+MINUTE).commit(response({text:'我又想起同一句话。',relationshipDelta:{trust:-.03,familiarity:0,affinity:0}}));
  assert.equal(store.state.relationship.trust,start-.03);
  round(store,'clarification',NOW+2*MINUTE,clarification).commit(response({text:'原来是我理解错了。',relationshipDelta:{trust:.03,familiarity:0,affinity:0}}));
  assert.equal(store.state.relationship.trust,start);
  round(store,'same-clarification',NOW+3*MINUTE).commit(response({text:'想起那次澄清。',relationshipDelta:{trust:.03,familiarity:0,affinity:0}}));
  assert.equal(store.state.relationship.trust,start);assert.equal(Number(store.db.prepare('SELECT count(*) AS n FROM relationship_legacy_receipts').get()!.n),2);
});

test('a generated thought cannot masquerade as a fresh copy of the external criticism',t=>{
  const store=fixture(t);round(store,'criticism',NOW,criticism).commit(response({text:'先确认对方的意思。',affect:{episodes:[feeling()]}}));
  const next=round(store,'thinking',NOW+MINUTE),before=store.state;
  assert.throws(()=>next.commit(response({text:'把自己的旧想法当成第二次受辱是不成立的。',affect:{episodes:[feeling({
    intensity:.99,basis:'new_event',reason:'因为我刚刚又说自己受委屈了，所以算作又被批评了一次。',
    evidence:[{text:'先确认对方的意思。',source:'reflection'}],
  })]}})),/新发生|重新理解|依据|外部|心理/);
  assert.deepEqual(store.state,before);
});

test('a wake with no new perception cannot silently refresh an external injury by omitting evidence',t=>{
  const store=fixture(t);round(store,'criticism',NOW,criticism).commit(response({text:'先确认对方的意思。',affect:{episodes:[feeling()]}}));
  const next=round(store,'thinking',NOW+MINUTE),before=store.state;
  assert.throws(()=>next.commit(response({text:'仍是先前那次批评，没有新事情发生。',affect:{episodes:[feeling({intensity:.99,basis:'new_event',evidence:undefined})]}})),/新发生|重新理解|依据|外部|感知/);
  assert.deepEqual(store.state,before);
});

test('autonomous reinterpretation may cite the unique displayed fragment of the current view without a new message',t=>{
  const store=fixture(t);round(store,'criticism',NOW,criticism).commit(response({text:'还需要了解对方的意思。',relationships:[opinion()]}));
  const next=round(store,'reconsider',NOW+MINUTE);
  next.commit(response({text:'没有新消息，但我意识到也许是自己误解了重点。',relationships:[opinion({basis:'reflection',revises:'他可能不理解我为什么重视摄影',view:'那句话也可能是在担心我花的精力，暂时不把它理解为摄影判断。',reason:'重新想了一遍，对方说的时间投入也可能是在表达关心。',evidence:undefined})]}));
  assert.equal(relationshipAudit(store,{now:NOW+MINUTE}).length,2);assert.equal(relationshipContext(store,'',NOW+MINUTE).entries[0].basis,'reflection');
  assert.deepEqual(relationshipAudit(store,{now:NOW+MINUTE})[0].sourceIds,relationshipAudit(store,{now:NOW+MINUTE})[1].sourceIds);
});

test('revoked or recall-only sources are absent from the next real prompt while administrator history remains',t=>{
  const store=fixture(t),first=round(store,'criticism',NOW,criticism);first.commit(response({text:'我还需要了解。',affect:{episodes:[feeling()]},relationships:[opinion()]}));
  const sourceId=relationshipAudit(store,{now:NOW})[0].sourceIds[0];
  store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('private','recall_only',JSON.stringify([sourceId]),'暂不自动带入',NOW+1,1);
  assert.equal(relationshipContext(store,'',NOW+1).entries.length,0);assert.equal(visibleAffect(store,store.state.affect,NOW+1)?.episodes.length,0);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(sourceId,'removed',NOW+2);
  const next=round(store,'after-forget',NOW+MINUTE);next.context.narrative.recentExperience=[];
  const prepared=prepareCharacterPrompt(next.context);assert.equal(JSON.stringify(prepared.input).includes(oldView),false);assert.equal(JSON.stringify(prepared.input).includes(feeling().feeling),false);
  assert.equal(relationshipAudit(store,{now:NOW+MINUTE}).length,1);assert.equal(relationshipAudit(store,{now:NOW+MINUTE})[0].available,false);
  const before=store.state;
  assert.throws(()=>next.commit(response({text:'不能使用已撤销的依据。',relationships:[opinion()]})),/不可见|实际看到|依据|已遗忘/);
  assert.deepEqual(store.state,before,'rejected provenance rolls back any partial state write');
});

test('expression-only updates preserve provenance for an explicitly visible legacy strategy',t=>{
  const store=fixture(t),secret='那段婚姻经历我不想让别人知道。';
  const first=round(store,'private-message',NOW,secret);
  first.commit(response({text:'先听她说，不追问这件事。',affect:{expression:{purpose:'不主动提及她刚说的婚姻经历。',manner:'平静',disclosure:'克制'}}}));
  const sourceId=`message-read:${first.eventId}`;
  assert.deepEqual(store.state.affect?.expression?.sourceIds,[sourceId],'expression has provenance even without an episode or condition update');
  const continued=round(store,'quiet-followup',NOW+MINUTE);
  assert.equal(continued.prepared.input.state.affect.lastExpression,undefined,'current prompts no longer replay speaking purposes');
  // A turn prepared by the older projection can still be in flight during an
  // upgrade. Keep its source-binding checks without restoring prompt replay.
  const {purpose,manner,disclosure}=store.state.affect!.expression!;
  continued.prepared.input.state.affect.lastExpression={purpose,manner,disclosure};
  continued.commit(response({text:'仍然留一些空间。',affect:{expression:{purpose:'继续不追问那段婚姻经历，等她愿意说。',manner:'放缓',disclosure:'克制'}}}));
  assert.deepEqual(store.state.affect?.expression?.sourceIds,[sourceId],'no new input does not erase a shown earlier strategy\'s dependencies');
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(sourceId,'forgotten',NOW+MINUTE+1);
  assert.equal(visibleAffect(store,store.state.affect,NOW+MINUTE+1)?.expression,undefined);
});

test('a new standalone expression does not inherit unrelated history or a source-hidden previous strategy',t=>{
  const store=fixture(t),first=round(store,'ordinary-message',NOW,'今天外面下了一阵雨。');
  first.commit(response({text:'记得刚才的天气话题。'}));
  const self=round(store,'own-intention',NOW+MINUTE);
  assert.ok(self.prepared.evidence.items.length,'old history is available but is not current input');
  self.commit(response({text:'整理自己的语言，接下来想说得简洁一点。',affect:{expression:{purpose:'把自己的意思说清楚。',manner:'简洁',disclosure:'自然'}}}));
  assert.deepEqual(store.state.affect?.expression?.sourceIds,[],'a free-standing expression is not tied to every old visible memory');
  const secret=round(store,'private-message',NOW+2*MINUTE,'那段婚姻经历我不想让别人知道。');
  secret.commit(response({text:'不追问那件事。',affect:{expression:{purpose:'不提她的婚姻经历。',manner:'平静',disclosure:'克制'}}}));
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(`message-read:${secret.eventId}`,'forgotten',NOW+2*MINUTE+1);
  const later=round(store,'new-intention',NOW+3*MINUTE);
  assert.equal(later.prepared.input.state.affect.lastExpression,undefined);
  later.commit(response({text:'我打算整理自己的话。',affect:{expression:{purpose:'有话慢慢说清楚。',manner:'简洁',disclosure:'自然'}}}));
  assert.deepEqual(store.state.affect?.expression?.sourceIds,[],'the inaccessible previous strategy is not inherited');
  assert.equal(visibleAffect(store,store.state.affect,NOW+3*MINUTE)?.expression?.purpose,'有话慢慢说清楚。');
});

test('a visible legacy strategy revoked during its pending turn cannot become source-less',t=>{
  const store=fixture(t),first=round(store,'private-message',NOW,'那段婚姻经历我不想让别人知道。');
  first.commit(response({text:'不要追问。',affect:{expression:{purpose:'不提她的婚姻经历。',manner:'平静',disclosure:'克制'}}}));
  const pending=round(store,'pending-followup',NOW+MINUTE);
  assert.equal(pending.prepared.input.state.affect.lastExpression,undefined);
  const {purpose,manner,disclosure}=store.state.affect!.expression!;
  pending.prepared.input.state.affect.lastExpression={purpose,manner,disclosure};
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(`message-read:${first.eventId}`,'forgotten',NOW+MINUTE);
  const before=store.state;
  assert.throws(()=>pending.commit(response({text:'继续那个策略。',affect:{expression:{purpose:'仍不提她的婚姻经历。',manner:'平静',disclosure:'克制'}}})),/不可见/);
  assert.deepEqual(store.state,before,'stale expression evidence rejects the whole state update');
});

test('dreams cannot be committed as new judgments about another person or later recycled as fresh feedback',t=>{
  const store=fixture(t),first=round(store,'criticism',NOW,criticism);first.commit(response({text:'我还需要了解。',relationships:[opinion()]}));
  const dream=round(store,'dream',NOW+MINUTE,'梦到对方又批评自己。','dream');
  assert.throws(()=>dream.commit(response({text:'梦到用户在挖苦我。',dream:'梦里用户嘲笑我的照片。',relationships:[opinion()]})),/梦境/);
  dream.commit(response({text:'梦到用户在挖苦我。',dream:'梦里用户嘲笑我的照片。'}));
  const waking=round(store,'woke-up',NOW+2*MINUTE);
  const before=store.state;
  assert.throws(()=>waking.commit(response({text:'不能把梦当现实。',relationships:[opinion({basis:'experience',view:'梦里他又嘲笑我，所以他一定不友善。',evidence:[{text:'梦到用户在挖苦我。',source:'reflection'}]})]})),/不能伪装|依据|原文|新发生|重新理解/);
  assert.deepEqual(store.state,before);assert.equal(relationshipAudit(store,{now:NOW+2*MINUTE}).length,1);
});

test('an omitted relationship is recalled through a real tool receipt, revised by a natural fragment, and old history stays historical',t=>{
  const store=fixture(t),old='在摄影主题0上，我还需要更多了解对方。';
  round(store,'initial-views',NOW,criticism).commit(response({text:'不同方面分别保留判断。',relationships:Array.from({length:6},(_,index)=>opinion({domain:`摄影主题${index}`,view:`在摄影主题${index}上，我还需要更多了解对方。`}))}));
  round(store,'seventh-view',NOW+MINUTE).commit(response({text:'想到了另外一个具体方面。',relationships:[opinion({domain:'摄影主题6',view:'关于摄影主题6，也还需要多了解。'})]}));
  const beforeRecall=round(store,'need-recall',NOW+2*MINUTE);
  assert.equal(beforeRecall.context.relationships?.entries.length,6);assert.equal(beforeRecall.context.relationships?.entries.some(item=>item.domain==='摄影主题0'),false);
  beforeRecall.context.availableTools=['recall_relationships','read_experience'];
  const args={subject:'用户',aspect:'competence',domain:'摄影主题0',mode:'current'};
  const request=validateCharacterModelTurn({...response({text:'回想一下先前关于这个方面的看法。'}),actions:[{kind:'tool',tool:'recall_relationships',args}]},beforeRecall.context);
  assert.equal(request.decision.action?.tool,'recall_relationships');
  const result=executeRelationshipTool(store,'recall_relationships',args,NOW+2*MINUTE);assert.equal(result.status,'succeeded');
  const toolBody={tool:'recall_relationships',args,status:result.status,output:result.output};
  const returned=round(store,'recall-result',NOW+2*MINUTE+1,undefined,'tool_result',toolBody);
  assert.ok(returned.prepared.prompt.includes(old));
  const raw=(result.output as any).entries[0];assert.equal(raw.current,true);assert.ok(raw.sourceIds.length);assert.ok(raw.sourceEvidence.length);
  for(const hidden of [returned.eventId,returned.runId,...raw.sourceIds,...raw.sourceEvidence.map((item:any)=>item.sourceEventId)])assert.equal(returned.prepared.prompt.includes(hidden),false,`host address leaked: ${hidden}`);
  for(const key of ['sourceIds','sourceEventId','run_id','replaces_seq'])assert.equal(JSON.stringify(returned.prepared.input).includes(key),false,`host key leaked: ${key}`);
  assert.equal(resolveFullMemoryEvidence(store,`event:${returned.eventId}`,NOW+2*MINUTE+1),undefined,'a recall result is not a newly perceived external occurrence');
  const revised=opinion({domain:'摄影主题0',basis:'reflection',view:'我愿意问清楚对方在这一类照片中注意到了什么，再作判断。',reason:'只是简短评价，不足以说明全部理解。',revises:'在摄影主题0上，我还需要更多了解',evidence:undefined});
  returned.commit(response({text:'回想后，觉得还是先了解具体看法。',relationships:[revised]}));
  const current=relationshipContext(store,'摄影主题0',NOW+2*MINUTE+1);assert.equal(current.entries.find(item=>item.domain==='摄影主题0')?.view,revised.view);
  const historyArgs={...args,mode:'history'},history=executeRelationshipTool(store,'recall_relationships',historyArgs,NOW+3*MINUTE);assert.equal(history.status,'succeeded');
  const historyRows=(history.output as any).entries;assert.equal(historyRows.find((item:any)=>item.view===old)?.current,false);
  const historyRound=round(store,'history-result',NOW+3*MINUTE,undefined,'tool_result',{tool:'recall_relationships',args:historyArgs,status:'succeeded',output:history.output});
  assert.ok(historyRound.prepared.prompt.includes(old),'historical interpretation is available as dated recall');
  assert.throws(()=>validateCharacterModelTurn(response({text:'旧记录不能当当前待修订观点。',relationships:[{...revised,revises:old,view:'不应由旧判断直接覆盖当前看法。'}]}),historyRound.context),/尚未在本轮展开/);
  assert.equal(relationshipAudit(store,{now:NOW+3*MINUTE}).length,8);
});

test('real kernel transaction uses exact model-shown sources and carries one relationship opinion into the next turn',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-subjective-kernel-'));let now=NOW;
  const kernel=new Kernel(root,{jevConfig:jevConfig({SSAI_JEV_MODE:'off'}),reflectionConfig:reflectionConfig({SSAI_REFLECTION_MODE:'off'}),jev:{judge:async()=>{throw new Error('No network allowed');}}});
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:'role',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});kernel.now=()=>now;
  const store=kernel.store('role');initializeRelationshipStorage(store);store.set('state',createInitialState(store.persona,now));migrateNarrative(store,now);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();store.set('next_wake_at',now+86400000);store.set('next_narrative_at',now+86400000);
  const seen:CharacterContext[]=[];
  const provider:NarrativeProvider={narrate:async()=>{throw new Error('No world request expected');},perceive:async()=>{throw new Error('No perception request expected');},decideCharacter:async context=>{
    seen.push(structuredClone(context));
    return validateCharacterModelTurn({...response(seen.length===1?{text:'有些委屈，先保留判断。',affect:{episodes:[feeling()]},relationships:[opinion()]}:{text:'看到了澄清，修改具体看法。',relationships:[opinion({basis:'correction',revises:oldView,view:correctedView,reason:'读到了明确澄清。',evidence:[{text:clarification,source:'user'}]})]}),conversation:{next:'finish'}},context);
  }};
  kernel.narrativeProviders.set('role',provider);
  for(const content of [criticism,clarification]){
    const sent=await kernel.dispatch('send',{id:'role',text:content}) as {eventId:string};await kernel.tickInstance('role');
    const event=store.db.prepare('SELECT status,error FROM events WHERE id=?').get(sent.eventId) as {status:string;error:string|null};assert.equal(event.status,'done',event.error??'');now+=MINUTE;
  }
  assert.equal(seen.length,2);assert.equal(seen[1].relationships?.entries[0]?.view,oldView);
  assert.equal(relationshipContext(store,'',now).entries[0]?.view,correctedView);
  const audit=relationshipAudit(store,{now});assert.equal(audit.length,2);assert.equal(audit[0].sourceIds.length,2);assert.equal(audit[1].sourceIds.length,1);
  assert.ok(audit.every(row=>row.sourceIds.every(id=>id.startsWith('message-read:'))),'precise perceived messages, not all memory or new psychology, back each judgment');
});
