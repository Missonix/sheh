import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { createInitialState } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { prepareCharacterPrompt, validateCharacterModelTurn } from '../src/character-narrative.ts';
import { commitSubjectiveJudgments } from '../src/subjective-runtime.ts';
import { experienceThreadsContext, experienceThreadsAudit } from '../src/experience-threads.ts';
import { commonGroundContext } from '../src/common-ground.ts';
import { behaviorContinuityContext, captureBehaviorReferences } from '../src/behavior-continuity.ts';
import { executeContinuityTool } from '../src/continuity-tools.ts';
import { recallReceiptIsCurrent } from '../src/recall-visibility.ts';
import type { CharacterContext, CharacterTurn, NovelEntry } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';
const NOW=Date.parse('2026-09-20T08:00:00Z');
const persona:Persona={id:'test',version:1,name:'小桥',identity:'喜欢修东西',background:'独居',personality:['谨慎'],values:['诚实'],desires:['修好台灯'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:0,arousal:.4,energy:.8}};
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'continuity-runtime-')),store=new Store(dir);store.set('persona',persona);store.set('config',{id:'test',clock:'test',provider:'demo'});store.set('state',createInitialState(persona,NOW));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
function step(store:Store,key:string,now:number,observation?:string){
  const eventId=store.enqueue(observation?'observation':'wake',{},key,now).eventId,runId=`run-${key}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,?,?,'running','character')").run(runId,eventId,store.state.version,now);
  if(observation)appendNovel(store,{id:`perceived-${key}`,at:now,sourceEventId:eventId,author:'perception',kind:'perception',text:observation,knownBy:['character'],sourceIds:[],details:{sense:'sight'}});
  const history=(store.db.prepare('SELECT seq,body FROM narrative_entries ORDER BY seq').all() as any[]).map(row=>({...JSON.parse(row.body),seq:row.seq}) as NovelEntry);
  const context:CharacterContext={instanceId:'test',now,persona,state:store.state,trigger:{id:eventId,kind:observation?'observation':'wake',createdAt:now,body:observation?{observations:[{id:`perceived-${key}`,text:observation}]}:{}},availableTools:['recall_continuity'],memories:[],recentMessages:[],experienceThreads:experienceThreadsContext(store,'台灯',now),commonGround:commonGroundContext(store,'台灯',now),behaviorContinuity:behaviorContinuityContext(store,'台灯',now),
    narrative:{mind:{focus:'台灯',intentions:[],location:'家里',updatedAt:now,drives:{curiosity:.5,shareDesire:.3,socialNeed:.4}},recentExperience:history,cast:[],sleeping:false}};
  context.behaviorReferences=captureBehaviorReferences(store,context.behaviorContinuity!,now);
  const prepared=prepareCharacterPrompt(context);
  return{context,prepared,eventId,commit(psychology:CharacterTurn['psychology']){const turn:CharacterTurn={psychology,speech:[],actions:[],nextWakeMinutes:60};const validated=validateCharacterModelTurn(turn,context);
    store.transaction(()=>{appendNovel(store,{id:`${runId}:0`,at:now,sourceEventId:eventId,author:'character',kind:'psychology',text:psychology.text,knownBy:['character'],sourceIds:[]});commitSubjectiveJudgments(store,validated.turn,context,prepared,runId,now);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(now,runId);store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);});}};
}

test('central commit carries unresolved concerns and a real choice across days, rendered without host metadata',t=>{
  const store=fixture(t),first=step(store,'start',NOW);
  first.commit({text:'我想修台灯，但先弄清楚故障。',threads:[{kind:'concern',topic:'台灯为什么不亮',status:'active',why:'还不知道原因',currentChoice:'先检查开关',nextCondition:'看见检查结果后再决定'}],choice:{wants:['修好台灯'],concerns:['不确定故障位置'],chooses:'先检查开关'}});
  const next=step(store,'nextday',NOW+86400000);
  assert.equal(next.context.experienceThreads?.entries.length,1);assert.equal(next.context.behaviorContinuity?.choice?.chooses,'先检查开关');
  assert.match(next.prepared.prompt,/台灯为什么不亮/);assert.match(next.prepared.prompt,/先检查开关/);assert.doesNotMatch(next.prepared.prompt,/run-start|source_versions|thread_key/);
  next.commit({text:'没有新的结果，先不着急宣布修好了。'});assert.equal(experienceThreadsAudit(store,{now:NOW+86400000}).length,1);
});

test('central outcome commit rejects self-declared completion but accepts acquired result; failed transaction leaves no false milestone',t=>{
  const store=fixture(t);step(store,'plan',NOW).commit({text:'想修台灯。',threads:[{kind:'activity',topic:'修台灯',status:'planned',why:'以后使用更方便'}]});
  const failed=step(store,'invented',NOW+1);
  assert.throws(()=>failed.commit({text:'我就当已经修好了。',threads:[{kind:'activity',topic:'修台灯',status:'completed',why:'猜测完成',lastOutcome:'亮了'}]}),/实际|来源|结果|完成/);
  assert.equal(experienceThreadsContext(store,'台灯',NOW+1).entries[0].status,'planned');
  const observed=step(store,'actual',NOW+2,'按下开关后，台灯持续亮起，线路没有再闪断。');
  observed.commit({text:'现在看见亮起来了，可以记下结果。',threads:[{kind:'activity',topic:'修台灯',status:'completed',why:'实际检查通过',lastOutcome:'台灯持续亮起',evidence:[{text:'按下开关后，台灯持续亮起，线路没有再闪断。',source:'perception'}]}]});
  assert.equal(experienceThreadsContext(store,'台灯',NOW+2,{includeClosed:true}).entries[0].status,'completed');
});

test('deliberate continuity recall exposes complete natural passages and invalidates stale judgment after revision',t=>{
  const store=fixture(t);step(store,'plan',NOW).commit({text:'我暂时还想修台灯。',threads:[{kind:'concern',topic:'台灯修理',status:'active',why:'还没决定做法'}]});
  const recall=executeContinuityTool(store,'recall_continuity',{query:'台灯',limit:'1'},NOW+1);assert.equal(recall.status,'succeeded');
  const body={tool:'recall_continuity',status:recall.status,output:recall.output};assert.equal(recallReceiptIsCurrent(store,body,NOW+1),true);
  const next=step(store,'retrieve',NOW+2);next.context.trigger={...next.context.trigger,kind:'tool_result',body};
  const prompt=prepareCharacterPrompt(next.context);assert.match(prompt.prompt,/还没决定做法/);assert.doesNotMatch(prompt.prompt,/sourceIds|versions|run-plan/);
  assert.ok(prompt.evidence.items.some(item=>item.thread?.topic==='台灯修理'));
  step(store,'change',NOW+3).commit({text:'想暂时放一放。',threads:[{kind:'concern',topic:'台灯修理',status:'shelved',why:'先完成其它工作'}]});
  assert.equal(recallReceiptIsCurrent(store,body,NOW+3),false);
});

test('counterevidence and new optional records must quote actual final attention; dream cannot install choices or phone focus',t=>{
  const store=fixture(t),current=step(store,'check',NOW);
  const turn=(psychology:any)=>({psychology,speech:[],actions:[],nextWakeMinutes:60});
  assert.throws(()=>validateCharacterModelTurn(turn({text:'记一下',threads:[{kind:'concern',topic:'台灯',status:'active',why:'还没处理',evidence:[{text:'从来没有看到这句话'}]}]}),current.context),/原文|看到/);
  current.context.narrative.sleeping=true;
  assert.throws(()=>validateCharacterModelTurn(turn({text:'做梦',dream:'修好了',choice:{wants:['修好'],chooses:'已经决定'},phoneAttention:{mode:'focused',activity:'修台灯',minutes:20}}),current.context),/梦境/);
});

function procedure(store:Store){
  const original=step(store,'practice-origin',NOW);original.commit({text:'台灯的开关有些松动，以后先断电再检查。'});
  const candidate='检查台灯之前先断电，避免一边通电一边拆开。';
  const memory={id:'practice-a',key:'practice.lamp',layer:'long',kind:'procedure',content:candidate,reason:'来自之前实际的检查经历',sourceIds:['run-practice-origin:0'],confidence:.8,retention:'stable',validUntil:null,occurredAt:NOW,createdAt:NOW,updatedAt:NOW,revision:1,status:'active',ownerSet:false,core:true,topic:'台灯检查'};
  store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(memory.key,memory.id,memory.layer,memory.status,0,null,'stable',NOW,JSON.stringify(memory));return {candidate,memory};
}
test('actual fitted candidate snapshots permit own adoption and prevent same-text background source replacement',t=>{
  const store=fixture(t),{candidate,memory}=procedure(store),current=step(store,'adopt',NOW+1);
  assert.ok(current.prepared.evidence.items.some(item=>item.behavior?.kind==='candidate'&&item.text===candidate));
  const changed={...memory,revision:2,updatedAt:NOW+1};store.db.prepare('UPDATE memory_items SET body=?,updated_at=? WHERE key=?').run(JSON.stringify(changed),NOW+1,memory.key);
  assert.throws(()=>current.commit({text:'就采用这个办法。',practiceUpdates:[{candidate,action:'accept',reason:'先断电更合适'}]}),/变化|版本|快照/);
  assert.equal(behaviorContinuityContext(store,'台灯',NOW+1).adoptedPractices.length,0);
  step(store,'fresh-adopt',NOW+2).commit({text:'重新看过仍然决定采用。',practiceUpdates:[{candidate,action:'accept',reason:'先断电更合适'}]});
  assert.equal(behaviorContinuityContext(store,'台灯',NOW+2).adoptedPractices[0].practice,candidate);
});
test('shown behavioral source withdrawal invalidates an unquoted choice instead of leaking it through new psychology',t=>{
  const store=fixture(t);procedure(store);const current=step(store,'during-call',NOW+1);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('run-practice-origin:0','撤回',NOW+1);
  assert.throws(()=>current.commit({text:'不引用旧句子，但仍按旧内容作决定。',choice:{wants:['修理台灯'],chooses:'按那条经验继续'}}),/变化|来源|可回想/);
  assert.equal(behaviorContinuityContext(store,'台灯',NOW+1).choice,undefined);
});
test('an explicitly retrieved deferred practice supplies a real final-context snapshot for later adoption',t=>{
  const store=fixture(t),{candidate}=procedure(store);
  step(store,'defer',NOW+1).commit({text:'稍后再认真考虑。',practiceUpdates:[{candidate,action:'defer',reason:'先处理其它事情'}]});
  assert.equal(behaviorContinuityContext(store,'台灯',NOW+2).practiceCandidates.length,0);
  const result=executeContinuityTool(store,'recall_continuity',{query:'台灯',kind:'practices'},NOW+2);assert.equal(result.status,'succeeded');
  const current=step(store,'explicit',NOW+3);current.context.trigger={...current.context.trigger,kind:'tool_result',body:{tool:'recall_continuity',status:result.status,output:result.output}};
  const prepared=prepareCharacterPrompt(current.context);
  assert.match(prepared.prompt,/待自己考虑的经验候选/);assert.doesNotMatch(prepared.prompt,/practice\.lamp|sourceVersions|run-practice-origin/);
  assert.ok(prepared.evidence.items.some(item=>item.behavior?.kind==='candidate'&&item.text===candidate));
  assert.equal(recallReceiptIsCurrent(store,{tool:'recall_continuity',status:result.status,output:result.output},NOW+3),true);
});

test('legacy engineering prose uses its complete natural projection for candidate adoption and explicit recall',t=>{
  const store=fixture(t),{memory}=procedure(store),original='参考 message 90 的经验，检查台灯之前先断电。',shown='参考 那条记录 的经验，检查台灯之前先断电。';
  memory.content=original;store.db.prepare('UPDATE memory_items SET body=? WHERE key=?').run(JSON.stringify(memory),memory.key);
  const current=step(store,'natural-candidate',NOW+1);
  assert.match(current.prepared.prompt,/参考 那条记录 的经验/);assert.doesNotMatch(current.prepared.prompt,/message 90/);
  assert.ok(current.prepared.evidence.items.some(item=>item.text===shown&&item.completeCandidate&&item.behavior?.entry.candidate===original));
  const result=executeContinuityTool(store,'recall_continuity',{query:'台灯',kind:'practices'},NOW+1);
  const recallContext={...current.context,trigger:{...current.context.trigger,kind:'tool_result' as const,body:{tool:'recall_continuity',status:result.status,output:result.output}}};
  const action={text:'我选择采用这条实际经验。',practiceUpdates:[{candidate:shown,action:'accept' as const,reason:'检查前断电更合适。'}]};
  assert.equal(validateCharacterModelTurn({psychology:action,speech:[],actions:[],nextWakeMinutes:60},recallContext).turn.psychology.practiceUpdates![0]!.candidate,original);
  current.commit(action);assert.equal(behaviorContinuityContext(store,'台灯',NOW+1).adoptedPractices[0]!.practice,original);
});

test('different raw candidates that collide after natural projection cannot select an arbitrary host reference',t=>{
  const store=fixture(t),{memory}=procedure(store);
  memory.content='参考 message 90 的经验，检查台灯之前先断电。';
  store.db.prepare('UPDATE memory_items SET body=? WHERE key=?').run(JSON.stringify(memory),memory.key);
  const other={...memory,id:'other-practice',key:'other.practice',content:'参考 message 91 的经验，检查台灯之前先断电。'};
  store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(other.key,other.id,other.layer,other.status,0,null,'stable',NOW,JSON.stringify(other));
  const current=step(store,'ambiguous-projection',NOW+1);
  assert.equal(current.prepared.input.behaviorContinuity.practiceCandidates.length,2);
  assert.throws(()=>current.commit({text:'不能随便选。',practiceUpdates:[{candidate:'参考 那条记录 的经验，检查台灯之前先断电。',topic:memory.topic,action:'accept',reason:'先断电'}]}),/多份原文|不能猜测/);
  assert.equal(behaviorContinuityContext(store,'台灯',NOW+1).adoptedPractices.length,0);
});

test('a host candidate snapshot omitted from actual attention gives no adoption authority',t=>{
  const store=fixture(t),{candidate}=procedure(store),current=step(store,'omitted-candidate',NOW+1);
  assert.ok(current.context.behaviorReferences!.length);
  current.context.behaviorContinuity!.practiceCandidates=[];
  const prepared=prepareCharacterPrompt(current.context);
  assert.equal(prepared.evidence.items.some(item=>item.completeCandidate),false);
  assert.throws(()=>validateCharacterModelTurn({psychology:{text:'想直接采用。',practiceUpdates:[{candidate,action:'accept',reason:'随意'}]},speech:[],actions:[],nextWakeMinutes:60},current.context),/完整展开|先回想/);
});
