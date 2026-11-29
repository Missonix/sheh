import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitUnderstandings } from '../src/understanding.ts';
import { interpretationRevisions,unresolvedInterpretationRevisions,captureKnowledgeRevisionSignature,assertKnowledgeRevisionSignatureCurrent,hasNewIndependentEvidence } from '../src/knowledge-revisions.ts';
import { buildMemoryConsolidationContext,commitMemoryConsolidation,listMemoryItems,queryMemories,selectMemories } from '../src/memory-store.ts';
import { syncWorkingMemory,captureWorkingMemoryCompaction,commitWorkingMemoryCompaction,projectWorkingMemory } from '../src/working-memory.ts';
import { resolveFullMemoryEvidence } from '../src/memory-evidence.ts';
import { behaviorContinuityContext,captureBehaviorReferences,commitBehaviorContinuity,queryPractices } from '../src/behavior-continuity.ts';
import { commitRelationships } from '../src/relationship.ts';
import { retireUnderstandingEntries } from '../src/understanding-curation.ts';
import { buildIntentionContext } from '../src/narrative-intentions.ts';
import type { UnderstandingUpdate } from '../src/understanding.ts';
import type { MemoryItem } from '../src/memory-types.ts';
const NOW=Date.parse('2026-09-23T08:00:00Z');
const persona=await loadPersona(new URL('../characters/linche.json',import.meta.url).pathname);
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-knowledge-revisions-')),store=new Store(dir);
  store.set('config',{id:'fixture',provider:'demo',lifeEngine:'narrative',memoryConsolidation:{maxDailyCalls:12}});store.set('persona',persona);store.set('state',{version:1});
  store.set('working_memory_budget_config',{modelId:'fixture',contextWindow:18000,maxOutputTokens:1000,protocolTokens:500,incomingReserveTokens:500,attentionTokens:16000});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
function source(store:Store,id:string,text:string,at=NOW,kind:'perception'|'psychology'='perception'){
  const eventId=store.enqueue('observation',{observations:[{text}]},id,at).eventId;store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  appendNovel(store,{id,at,sourceEventId:eventId,author:kind==='psychology'?'character':'perception',kind,text,knownBy:['character'],sourceIds:[]});return eventId;
}
function run(store:Store,eventId:string,id:string,at:number,fn:(runId:string)=>void){const runId=`run:${id}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  fn(runId);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,runId);return runId;
}
function understanding(store:Store,id:string,update:UnderstandingUpdate,at:number){const event=source(store,id,update.text,at);run(store,event,id,at,runId=>commitUnderstandings(store,[update],{runId,triggerEventId:event,sourceIds:[id]},at));}
function seed(store:Store,key:string,sourceIds:string[],content:string,at=NOW,kind:MemoryItem['kind']='impression'){
  const item:MemoryItem={id:key,key,kind,layer:'long',content,reason:'已有具体经历支持。',sourceIds,confidence:.6,retention:'stable',validUntil:null,occurredAt:at,createdAt:at,updatedAt:at,revision:1,status:'active',ownerSet:false,topic:'约定'};
  store.db.prepare('INSERT OR REPLACE INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,0,?,?,?,?)').run(key,key,item.layer,item.status,null,item.retention,at,JSON.stringify(item));return item;
}
const old:UnderstandingUpdate={subject:'小岚',kind:'person',aspect:'赴约',text:'她没有按时到，我以为她不重视这次约定。',conclusion:'暂时觉得她不太重视约定。'};
const revised:UnderstandingUpdate={...old,text:'看到她提前改期的消息后，我明白是自己漏看了，不能说她失约。',conclusion:'这次是我漏看改期消息。',corrects:old.text};

test('explicit clarification withdraws old mixed briefs and memories without erasing evidence or unrelated same-topic memories',t=>{
  const store=fixture(t);syncWorkingMemory(store,NOW-1);understanding(store,'old',old,NOW);
  for(let i=0;i<24;i++)source(store,`filler:${i}`,'树影在地面上晃动。'.repeat(170),NOW+i+1);
  seed(store,'old-view',['old'],old.conclusion!);seed(store,'other-view',['filler:2'],'约定带上相机。');
  syncWorkingMemory(store,NOW+100);const capture=captureWorkingMemoryCompaction(store,NOW+101)!;assert.ok(capture.items.some(item=>item.sourceIds.includes('old')));
  const result=commitWorkingMemoryCompaction(store,capture,old.conclusion!,NOW+102);assert.ok(result.committed);
  const original=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get('old');
  understanding(store,'clarification',revised,NOW+200);
  assert.equal(projectWorkingMemory(store,NOW+201).briefs.length,0,'read projection excludes old interpretation before synchronization');
  const memories=selectMemories(store,'约定',NOW+201);assert.ok(![...memories.long,...memories.recent,...memories.core].some(item=>item.key==='old-view'));
  assert.ok(memories.long.some(item=>item.key==='other-view'),'same topic is not a dependency');
  const recalled=queryMemories(store,NOW+201,{keys:['old-view']}).items[0]!.content;
  assert.ok(recalled.endsWith(old.conclusion!));assert.match(recalled,/当时的理解/);
  syncWorkingMemory(store,NOW+202);
  assert.equal(store.db.prepare('SELECT status FROM working_memory_items WHERE id=?').get(result.briefId!)!.status,'inactive');
  assert.equal(store.db.prepare('SELECT reason FROM working_memory_lifecycle WHERE item_id=?').get(result.briefId!)!.reason,'interpretation_reconsidered');
  assert.ok(store.db.prepare("SELECT 1 FROM working_memory_sources s JOIN working_memory_items i ON s.item_id=i.id WHERE s.source_id='old' AND i.status='active' AND i.kind='raw'").get());
  assert.deepEqual(store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get('old'),original);assert.ok(resolveFullMemoryEvidence(store,'old',NOW+202));
  assert.equal(store.db.prepare('SELECT count(*) n FROM memory_suppressed_sources').get()!.n,0);
});

test('in-flight compression must see the correction; later processing of the old material alone cannot revive it',t=>{
  const store=fixture(t);syncWorkingMemory(store,NOW-1);understanding(store,'old',old,NOW);
  for(let i=0;i<24;i++)source(store,`filler:${i}`,'经过树梢的风声。'.repeat(180),NOW+i+1);
  syncWorkingMemory(store,NOW+100);const capture=captureWorkingMemoryCompaction(store,NOW+101)!;
  understanding(store,'clarification',revised,NOW+200);
  assert.equal(commitWorkingMemoryCompaction(store,capture,old.conclusion!,NOW+201).committed,false);
  assert.equal(unresolvedInterpretationRevisions(store,['old'],NOW+300,NOW+300).length,1);
  assert.equal(unresolvedInterpretationRevisions(store,['old','clarification'],NOW+300,NOW+300).length,0);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('clarification','test',NOW+301);
  assert.equal(unresolvedInterpretationRevisions(store,['old','clarification'],NOW+300,NOW+301).length,1,'a lost correction never restores the old belief');
});

test('a later unrelated statement about the same person is not a correction',t=>{
  const store=fixture(t);understanding(store,'old',old,NOW);
  understanding(store,'other',{subject:'小岚',kind:'person',aspect:'摄影',text:'她很了解相机。'},NOW+1);
  assert.deepEqual(interpretationRevisions(store,NOW+2),[]);
});

test('exact relationship correction creates a propagation edge; ordinary new experience does not',t=>{
  const store=fixture(t),base={subject:'小岚',aspect:'reliability' as const,domain:'赴约',view:'她这次没有按时到。',reason:'等候了一段时间。',confidence:'tentative' as const,basis:'experience' as const};
  const first=source(store,'first','过了约定时间，她没有出现。');run(store,first,'first',NOW,runId=>commitRelationships(store,[base],{runId,triggerEventId:first,sourcesByUpdate:[['first']],subjectBindings:{小岚:'lan'}},NOW));
  const second=source(store,'second','看到她提前发来的改期消息。',NOW+1);run(store,second,'second',NOW+1,runId=>commitRelationships(store,[{...base,basis:'correction',revises:base.view,view:'原来她提前改期了，是我漏看。'}],{runId,triggerEventId:second,sourcesByUpdate:[['second']],subjectBindings:{小岚:'lan'}},NOW+1));
  assert.equal(unresolvedInterpretationRevisions(store,['first'],NOW,NOW+2)[0]!.kind,'relationship');
});

test('an adopted procedure exits automatic activation after explicit supersession while its past choice remains recallable',t=>{
  const store=fixture(t),event=source(store,'basis','我先追问具体细节，再决定是否采纳评价。'),memory=seed(store,'ask-first',['basis'],'先问清楚评价的具体意思。',NOW,'procedure');
  const context=behaviorContinuityContext(store,'',NOW),refs=captureBehaviorReferences(store,context,NOW);
  run(store,event,'adopt',NOW,runId=>commitBehaviorContinuity(store,undefined,[{candidate:memory.content,action:'accept',reason:'我愿意这样尝试。'}],{runId,triggerEventId:event,sourcesByPracticeUpdate:[['basis']],shownCandidateReferences:refs},NOW));
  assert.equal(behaviorContinuityContext(store,'',NOW).adoptedPractices.length,1);
  const after={...memory,status:'superseded',updatedAt:NOW+1};store.db.prepare("UPDATE memory_items SET status='superseded',body=? WHERE key=?").run(JSON.stringify(after),memory.key);
  assert.equal(behaviorContinuityContext(store,'',NOW+1).adoptedPractices.length,0);
  const recalled=queryPractices(store,'',NOW+1).entries;assert.equal(recalled.length,1);assert.match((recalled[0]!.entry as {reason:string}).reason,/当时曾采用/);assert.ok(resolveFullMemoryEvidence(store,'basis',NOW+1));
});

test('repeated consolidation cannot increase confidence without a new independent observation',t=>{
  const store=fixture(t);source(store,'basis','朋友说她喜欢雨天。');
  const remember=(at:number,sourceIds:string[],confidence:number)=>{const context=buildMemoryConsolidationContext(store,at)!;assert.ok(context);commitMemoryConsolidation(store,context,{summary:'整理已有认识。',changes:[{operation:'upsert',key:'rain',kind:'impression',layer:'recent',content:'她似乎喜欢雨天。',reason:'依据实际听到的表达。',sourceIds,confidence,retention:'dated'}]},`job:${at}`,at);};
  remember(NOW,['basis'],.6);source(store,'rethought','又想起她喜欢雨天。',NOW+1,'psychology');remember(NOW+1,['basis','rethought'],.84);
  assert.equal(listMemoryItems(store)[0]!.confidence,.6);
  source(store,'fresh','她又明确说雨天让她很舒服。',NOW+2);remember(NOW+2,['basis','fresh'],.8);
  assert.equal(listMemoryItems(store)[0]!.confidence,.8);
});

test('explicit memory supersession invalidates separately stored copies with the same evidence while preserving original history',t=>{
  const store=fixture(t);source(store,'basis','她原来约我周五见面。');seed(store,'appointment',['basis'],'我们仍约在周五见面。');seed(store,'copy',['basis'],'记得周五赴约。');
  source(store,'changed','她告诉我周五的约定取消了。',NOW+1);
  const context=buildMemoryConsolidationContext(store,NOW+1)!;
  commitMemoryConsolidation(store,context,{summary:'她已经取消原约定。',changes:[{operation:'supersede',key:'appointment',reason:'实际收到取消通知。',sourceIds:['changed']}]},'cancel',NOW+1);
  const current=selectMemories(store,'周五赴约',NOW+2);assert.equal(current.long.length,0);assert.equal(current.index.length,0);
  assert.equal(unresolvedInterpretationRevisions(store,['basis'],NOW,NOW+2)[0]!.kind,'memory');
  assert.match(queryMemories(store,NOW+2,{keys:['copy']}).items[0]!.content,/后来有了新的澄清/);
  assert.equal(resolveFullMemoryEvidence(store,'basis',NOW+2)?.text,'她原来约我周五见面。');
});

test('a same-source reconsideration is real derived evidence that can repair summaries without inventing an outside event',t=>{
  const store=fixture(t);syncWorkingMemory(store,NOW-1);understanding(store,'old',old,NOW);
  const reflection:UnderstandingUpdate={...old,text:'我重新想了想，没按时出现并不等于她不重视这次约定；原因还不清楚。',conclusion:'还不能断定她不重视约定。',corrects:old.text};
  const event=store.enqueue('observation',{observations:[]},'reflection',NOW+1).eventId;
  run(store,event,'reflection',NOW+1,runId=>commitUnderstandings(store,[reflection],{runId,triggerEventId:event,sourceIds:['old']},NOW+1));
  const change=interpretationRevisions(store,NOW+2)[0]!;assert.ok(change.judgmentSource);
  const originalRows=store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all();
  const source=resolveFullMemoryEvidence(store,change.judgmentSource!,NOW+2)!;
  assert.equal(source.kind,'interpretation_revision');assert.match(source.text,/还不能断定/);
  assert.equal(unresolvedInterpretationRevisions(store,['old'],NOW+2,NOW+2).length,1);
  assert.equal(unresolvedInterpretationRevisions(store,['old',source.id],NOW+2,NOW+2).length,0);
  syncWorkingMemory(store,NOW+2);assert.ok(projectWorkingMemory(store,NOW+2).rawEntries.some(entry=>entry.id===source.id&&entry.kind==='psychology'));
  assert.deepEqual(store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),originalRows,'recall projections do not add new world events or psychology');
  const context=buildMemoryConsolidationContext(store,NOW+2)!;assert.ok(context.evidence.some(entry=>entry.id===source.id));
  commitMemoryConsolidation(store,context,{summary:'依据已有的重新理解修正摘要。',changes:[{operation:'upsert',key:'revised',kind:'impression',layer:'recent',content:reflection.conclusion,reason:'之前的判断被明确修正。',sourceIds:['old',source.id],confidence:.6,retention:'dated'}]},'reflective-repair',NOW+2);
  assert.ok(selectMemories(store,'约定',NOW+2).recent.some(memory=>memory.key==='revised'));
  appendNovel(store,{id:'dependent-thought',at:NOW+2,sourceEventId:'later-reflection',author:'character',kind:'psychology',text:'又回想到了先前的重新理解。',knownBy:['character'],sourceIds:[source.id]});
  assert.ok(resolveFullMemoryEvidence(store,'dependent-thought',NOW+2));
  retireUnderstandingEntries(store,{subject:reflection.subject,kind:reflection.kind,items:[{at:NOW+1,passage:reflection.text,reason:'隔离测试退出现有理解。',category:'not_understanding'}]},NOW+3);
  assert.equal(resolveFullMemoryEvidence(store,source.id,NOW+3),undefined);assert.equal(unresolvedInterpretationRevisions(store,['old',source.id],NOW+2,NOW+3).length,1);
  assert.equal(resolveFullMemoryEvidence(store,'dependent-thought',NOW+3),undefined);
  assert.ok(!selectMemories(store,'约定',NOW+3).recent.some(memory=>memory.key==='revised'));
});

test('successive same-source reflections can use the latest accepted judgment without reviving an older interpretation',t=>{
  const store=fixture(t);understanding(store,'old',old,NOW);
  const reflection={...old,text:'我还不知道她迟到的原因，先不要断定她不重视约定。',corrects:old.text};
  for(const [index,update] of [reflection,{...reflection,text:'等见面后再问具体情况，暂时保留判断。',corrects:reflection.text}].entries()){
    const at=NOW+index+1,event=store.enqueue('observation',{observations:[]},`reflection:${index}`,at).eventId;
    run(store,event,`reflection:${index}`,at,runId=>commitUnderstandings(store,[update],{runId,triggerEventId:event,sourceIds:['old']},at));
  }
  const changes=interpretationRevisions(store,NOW+3),first=changes[0]!.judgmentSource!,latest=changes[1]!.judgmentSource!;
  assert.equal(unresolvedInterpretationRevisions(store,['old',first],NOW+3,NOW+3).length,1);
  assert.equal(unresolvedInterpretationRevisions(store,['old',latest],NOW+3,NOW+3).length,0);
  assert.equal(hasNewIndependentEvidence(store,[first],['old',latest],NOW+3),false,'unwrapping the same original from a judgment is not new corroboration');
  appendNovel(store,{id:'restatement',at:NOW+3,sourceEventId:'restatement',author:'character',kind:'psychology',text:'换一种说法回想同一件事。',knownBy:['character'],sourceIds:['old']});
  assert.equal(hasNewIndependentEvidence(store,['restatement'],['old'],NOW+3),false);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('old','source-suppressed',NOW+4);
  assert.equal(resolveFullMemoryEvidence(store,latest,NOW+4),undefined,'derived judgment inherits the original evidence boundary');
});

test('knowledge signature rejects an accepted in-flight correction, but does not mistake a merely running judgment for one',t=>{
  const store=fixture(t);understanding(store,'old',old,NOW);const captured=captureKnowledgeRevisionSignature(store,NOW);
  const event=store.enqueue('observation',{observations:[]},'reflection',NOW+1).eventId,runId='run:pending';
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,event,NOW+1);
  commitUnderstandings(store,[revised],{runId,triggerEventId:event,sourceIds:['old']},NOW+1);
  assert.doesNotThrow(()=>assertKnowledgeRevisionSignatureCurrent(store,captured,NOW+1));
  store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(NOW+1,runId);
  assert.throws(()=>assertKnowledgeRevisionSignatureCurrent(store,captured,NOW+1),/explicitly revised/);
  const current=captureKnowledgeRevisionSignature(store,NOW+1);assert.doesNotThrow(()=>assertKnowledgeRevisionSignatureCurrent(store,current,NOW+2));
  store.set('narrative_context_cutoff',1);assert.throws(()=>assertKnowledgeRevisionSignatureCurrent(store,current,NOW+2),/explicitly revised/);
});

test('a corrected external agreement becomes unverified while a different plan and a kindness reflection stay independent',t=>{
  const store=fixture(t),promise='她约我明天早上一起去海边拍照。',other='她约我明天下午一起去咖啡馆看书。';
  const agreement:UnderstandingUpdate={subject:'海边约定',kind:'event',aspect:'见面时间',text:promise};understanding(store,'promise',agreement,NOW);source(store,'other',other,NOW);
  const make=(id:string,text:string,sourceIds:string[])=>({id,text,kind:'external_commitment',sourceIds,originalAt:NOW,createdAt:NOW,lastMentionedAt:NOW,aliases:[text],cutoff:0,runId:'accepted'});
  store.set('narrative_intention_records_v1',[make('beach',promise,['promise']),make('cafe',other,['other'])]);
  const mind={focus:'海边与咖啡馆的安排',intentions:['明天自己出去散步'],location:'家里',updatedAt:NOW,drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}};
  assert.equal(buildIntentionContext(store,NOW,mind,[]).confirmedCommitments.length,2);
  understanding(store,'changed',{...agreement,text:'她刚才说明明天海边的约定需要重新商量。',corrects:promise},NOW+1);
  const context=buildIntentionContext(store,NOW+2,mind,[]);assert.equal(context.confirmedCommitments.length,1);assert.equal(context.confirmedCommitments[0]!.id,'cafe');
  assert.equal(context.unverifiedCommitments[0]!.id,'beach');assert.equal(context.unverifiedCommitments[0]!.status,'needs_verification');assert.match(context.unverifiedCommitments[0]!.note,/明确的更正/);
  assert.ok(context.selfPlans.some(plan=>plan.text==='明天自己出去散步'));
  store.db.prepare('INSERT INTO memory_access VALUES (?,?,?,?,?,?)').run('cafe-detail','recall_only','["other"]','测试按需回想',NOW+3,1);
  assert.equal(buildIntentionContext(store,NOW+3,mind,[]).confirmedCommitments.length,0);
  assert.ok(resolveFullMemoryEvidence(store,'other',NOW+3));
});
