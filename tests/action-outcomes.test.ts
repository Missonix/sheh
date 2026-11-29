import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative,commitCharacterNovel } from '../src/narrative-runtime.ts';
import { embodiedActionRecord,pendingEmbodiedActions,characterPendingActions,capturePendingActionReceipts,assertPendingActionReceiptsCurrent } from '../src/action-outcomes.ts';
import { appendNovel,novelEntries,narratorContext,commitNarrator,commitPerception,characterNarrativeContext,perceptionContext } from '../src/narrative-store.ts';
import { validateNarratorDecision,prepareNarratorPrompt } from '../src/narrative.ts';
import { validateCharacterTurn, prepareCharacterPrompt } from '../src/character-narrative.ts';
import { assertSubjectiveContextCurrent, SubjectiveContextStaleError } from '../src/subjective-runtime.ts';
import type { CharacterTurn,NarrativeProvider,NarratorDecision } from '../src/narrative-types.ts';

const quiet=():CharacterTurn=>({psychology:{text:'先继续眼前的事情。'},speech:[],actions:[],nextWakeMinutes:120});
const world=():NarratorDecision=>({summary:'眼前暂时没有新变化。',paragraphs:[],cast:[],continuity:'当前环境平静。',nextEventMinutes:120});
async function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-action-outcomes-'));let kernel=new Kernel(dir);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),at=kernel.now(store);migrateNarrative(store,at);
  store.db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();
  store.set('next_narrative_at',at+120*60_000);store.set('next_wake_at',at+120*60_000);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,at,get kernel(){return kernel;},get store(){return kernel.store('fixture');},restart(){kernel.close();kernel=new Kernel(dir);}};
}
function attempt(f:Awaited<ReturnType<typeof fixture>>,runId='attempt'){
  f.store.transaction(()=>commitCharacterNovel(f.store,{...quiet(),actions:[{kind:'embodied',mode:'self',text:'翻找旧便条，希望找到那家店的电话号码。'}]},
    {id:'wake-test',kind:'wake',text:'继续当前活动',at:f.at} as any,runId,f.at));
  return pendingEmbodiedActions(f.store,f.at).at(-1)!;
}
function failed(attemptId:string):NarratorDecision{return {...world(),paragraphs:[{kind:'world',text:'那一叠旧便条上只有采购清单，没有电话号码。',knownBy:[],sourceIds:[attemptId]}],actionOutcomes:[{attemptId,status:'failed',paragraphIndexes:[0]}]};}

test('unannotated result prose is an attempt; a direct bodily motion needs no world receipt',async t=>{
  const f=await fixture(t);
  f.store.transaction(()=>commitCharacterNovel(f.store,{...quiet(),actions:[{kind:'embodied',mode:'self',text:'找到了店铺电话号码。'},{kind:'embodied',mode:'self',text:'抬起手。',outcome:'direct'}]},
    {id:'wake-test',kind:'wake',text:'继续当前活动',at:f.at} as any,'mixed',f.at));
  const entries=novelEntries(f.store).filter(item=>item.kind==='embodied');
  assert.match(entries[0]!.text,/开始尝试：找到了店铺电话号码/);assert.match(entries[0]!.text,/尚未确认/);
  assert.equal(entries[1]!.text,'抬起手。');assert.equal(entries[1]!.details?.disposition,'direct');
  assert.equal(pendingEmbodiedActions(f.store,f.at).length,1);
  const prompt=prepareNarratorPrompt(narratorContext(f.store,f.at,'继续')).prompt;
  assert.match(prompt,/找到电话号码不证明号码存在/);assert.match(prompt,/角色开始尝试这件事/);
});

test('direct movement keeps the existing world schedule and does not require a separate model call',async t=>{
  const f=await fixture(t),scheduled=f.store.get('next_narrative_at');
  f.store.transaction(()=>commitCharacterNovel(f.store,{...quiet(),actions:[{kind:'embodied',mode:'self',text:'稍微转过头。',outcome:'direct'}]},
    {id:'wake-direct',kind:'wake',text:'继续当前活动',at:f.at} as any,'direct',f.at));
  assert.equal(f.store.get('next_narrative_at'),scheduled);assert.equal(pendingEmbodiedActions(f.store,f.at).length,0);
});

test('attempt, world outcome and actual perception survive restart with distinct knowledge boundaries',async t=>{
  const f=await fixture(t),pending=attempt(f);f.restart();
  assert.equal(pendingEmbodiedActions(f.store,f.at)[0]!.id,pending.id);
  const context=narratorContext(f.store,f.at,'继续');assert.equal(context.pendingActions![0]!.text,pending.text);
  const ids=f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at,context));
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'resolved');
  assert.equal(pendingEmbodiedActions(f.store,f.at).length,0);
  assert.ok(!JSON.stringify(characterNarrativeContext(f.store,f.at)).includes('只有采购清单'));
  f.restart();assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'resolved');
  assert.deepEqual(commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at),ids);
  const receipt={summary:'实际翻看的纸张上没有找到号码。',observations:[{text:'便条只有采购清单，没有电话号码。',sourceIds:ids,sense:'sight' as const}]};
  const perceived=f.store.transaction(()=>commitPerception(f.store,receipt,'perception-event','perception-run',f.at));
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'perceived');
  assert.deepEqual(embodiedActionRecord(f.store,pending.id)!.perceptionIds,[perceived[0]!.id]);
  assert.ok(JSON.stringify(characterNarrativeContext(f.store,f.at)).includes('便条只有采购清单'));
  f.restart();assert.deepEqual(commitPerception(f.store,receipt,'perception-event','perception-run',f.at),perceived);
  assert.equal(novelEntries(f.store).filter(item=>item.id.startsWith('narrator:world-run')).length,1);
});

test('unknown, duplicate, private or detached result receipts cannot settle an attempt',async t=>{
  const f=await fixture(t),pending=attempt(f),context=narratorContext(f.store,f.at,'继续');
  assert.doesNotThrow(()=>validateNarratorDecision(failed(pending.id),context));
  assert.throws(()=>validateNarratorDecision(failed('not-supplied'),context),/supplied/);
  assert.throws(()=>validateNarratorDecision({...failed(pending.id),actionOutcomes:[...failed(pending.id).actionOutcomes!,...failed(pending.id).actionOutcomes!]},context),/exactly once/);
  assert.throws(()=>validateNarratorDecision({...failed(pending.id),paragraphs:[{kind:'world',text:'纸上没有电话号码。',knownBy:[],sourceIds:[]}]},context),/explicitly reference/);
  assert.throws(()=>validateNarratorDecision({...failed(pending.id),actionOutcomes:[{attemptId:pending.id,status:'failed',paragraphIndexes:[1]}]},context),/observable/);
  const npc={id:'npc_clerk',name:'店员',description:'作者角色'};
  assert.throws(()=>validateNarratorDecision({...failed(pending.id),cast:[npc],paragraphs:[{kind:'npc_thought',text:'他觉得便条里没有号码。',actorId:npc.id,knownBy:[npc.id],sourceIds:[]}]},context),/observable/);
});

test('restarting or replaying old narrator contexts cannot repeat settled effects',async t=>{
  const f=await fixture(t),pending=attempt(f),context=narratorContext(f.store,f.at,'继续');
  f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at,context));
  const before=novelEntries(f.store).length;
  assert.throws(()=>f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event-2','world-run-2',f.at,context)),/Pending action changed/);
  assert.equal(novelEntries(f.store).length,before);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.outcome,'failed');
});

test('world-result transaction failures leave attempts pending and preserve retry safety',async t=>{
  const f=await fixture(t),pending=attempt(f),before=novelEntries(f.store).length;
  f.store.db.exec("CREATE TRIGGER reject_outcome BEFORE UPDATE ON embodied_action_outcomes BEGIN SELECT RAISE(ABORT,'fixture settlement failure'); END;");
  assert.throws(()=>f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at)),/fixture settlement/);
  assert.equal(novelEntries(f.store).length,before);assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'pending');
  f.store.db.exec('DROP TRIGGER reject_outcome');
  f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at));
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'resolved');
});

test('pending actions survive the recent history window, but memory cutoff retires their future input',async t=>{
  const f=await fixture(t),pending=attempt(f);
  for(let index=0;index<310;index++)appendNovel(f.store,{id:`later-${index}`,at:f.at,sourceEventId:'later',author:'narrator',kind:'world',text:'桌边环境暂时没有变化。',knownBy:[],sourceIds:[]});
  const context=narratorContext(f.store,f.at,'继续');
  assert.ok(context.pendingActions!.some(item=>item.id===pending.id));
  assert.ok(context.chapters.some(item=>item.id===pending.id));
  f.store.set('narrative_context_cutoff',novelEntries(f.store).at(-1)!.seq);
  assert.deepEqual(pendingEmbodiedActions(f.store,f.at),[]);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'pending','history is preserved, not rewritten into imagined cancellation');
});

test('no observation and unrelated observation never imply that a result was noticed',async t=>{
  const f=await fixture(t),pending=attempt(f);
  const ids=f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at));
  commitPerception(f.store,{summary:'注意力不在便条上。',observations:[]},'sense-empty','sense-empty',f.at,perceptionContext(f.store,f.at,ids));
  const other=appendNovel(f.store,{id:'other-world',at:f.at,sourceEventId:'other',author:'narrator',kind:'world',text:'窗外有风。',knownBy:[],sourceIds:[]});
  commitPerception(f.store,{summary:'注意到风。',observations:[{text:'窗外有风。',sense:'hearing',sourceIds:[other.id]}]},'sense-other','sense-other',f.at);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'resolved');
});

test('character pending context keeps settled-but-unperceived results unknown and retains only actual attempt evidence',async t=>{
  const f=await fixture(t),pending=attempt(f),before=characterPendingActions(f.store,f.at);
  assert.equal(before.length,1);assert.deepEqual(before[0]!.sourceIds,[pending.id]);assert.match(before[0]!.note,/结果尚未实际看清/);
  const ids=f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at));
  const resolved=characterPendingActions(f.store,f.at);
  assert.deepEqual(resolved,before,'the model cannot tell that an omniscient world result exists');
  assert.ok(!JSON.stringify(resolved).includes('只有采购清单'));
  commitPerception(f.store,{summary:'看清了结果',observations:[{text:'便条只有采购清单，没有电话号码。',sourceIds:ids,sense:'sight'}]},'seen','seen-run',f.at);
  assert.deepEqual(characterPendingActions(f.store,f.at),[]);
});

test('pending action projection excludes unavailable attempts, future attempts and reset scopes without altering their ledger',async t=>{
  const f=await fixture(t),pending=attempt(f);
  assert.deepEqual(characterPendingActions(f.store,f.at-1),[]);
  f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('attempt','recall_only',JSON.stringify([pending.id]),'暂不自动想起',f.at,1);
  assert.deepEqual(characterPendingActions(f.store,f.at),[]);
  f.store.db.prepare('DELETE FROM memory_access WHERE key=?').run('attempt');
  assert.equal(characterPendingActions(f.store,f.at).length,1);
  f.store.set('narrative_context_cutoff',novelEntries(f.store).at(-1)!.seq);
  assert.deepEqual(characterPendingActions(f.store,f.at),[]);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'pending');
});

test('in-flight pending receipts allow private world settlement but become stale after actual perception',async t=>{
  const f=await fixture(t),pending=attempt(f),receipts=capturePendingActionReceipts(characterPendingActions(f.store,f.at));
  const prepared=prepareCharacterPrompt({instanceId:'fixture',persona:f.store.persona,state:f.store.state,now:f.at,trigger:{id:'wake-test',kind:'wake',createdAt:f.at,body:{}},memories:[],recentMessages:[],availableTools:[],narrative:characterNarrativeContext(f.store,f.at),pendingActions:characterPendingActions(f.store,f.at)});
  assert.deepEqual(prepared.pendingActionReceipts,receipts);
  assert.doesNotThrow(()=>assertSubjectiveContextCurrent(f.store,prepared,f.at));
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at));
  const ids=f.store.transaction(()=>commitNarrator(f.store,failed(pending.id),'world-event','world-run',f.at));
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at));
  commitPerception(f.store,{summary:'看清了便条',observations:[{text:'便条只有采购清单，没有电话号码。',sourceIds:ids,sense:'sight'}]},'seen','seen-run',f.at);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at),/实际感知结果/);
  assert.throws(()=>assertSubjectiveContextCurrent(f.store,prepared,f.at),SubjectiveContextStaleError);
});

test('in-flight pending receipts require immutable content and reject suppressed or newly recall-only attempts',async t=>{
  const f=await fixture(t),pending=attempt(f),receipts=capturePendingActionReceipts(characterPendingActions(f.store,f.at));
  const row=f.store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(pending.id) as {body:string};
  const original=JSON.parse(row.body),changed={...original,text:'修改后的另一项尝试。',details:{...original.details,attemptText:'另一项尝试'}};
  assert.throws(()=>f.store.db.prepare('UPDATE narrative_entries SET body=? WHERE id=?').run(JSON.stringify(changed),pending.id),/append-only/);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,[{...receipts[0]!,text:'另一项尝试'}],f.at),/依据或可见性/);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,[{...receipts[0]!,sourceFingerprint:'0'.repeat(64)}],f.at),/依据或可见性/);
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at));
  f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('attempt','recall_only',JSON.stringify([pending.id]),'暂不自动想起',f.at,1);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at),/依据或可见性/);
  f.store.db.prepare('DELETE FROM memory_access WHERE key=?').run('attempt');
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(pending.id,'revoked',f.at);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at),/依据或可见性/);
});

test('noticing only part of a multi-paragraph result cannot acknowledge the whole outcome',async t=>{
  const f=await fixture(t),pending=attempt(f),receipts=capturePendingActionReceipts(characterPendingActions(f.store,f.at));
  const decision:NarratorDecision={...world(),paragraphs:[
    {kind:'world',text:'便条的正面写着一家店的名字。',knownBy:[],sourceIds:[pending.id]},
    {kind:'world',text:'便条背面是采购清单，没有电话号码。',knownBy:[],sourceIds:[pending.id]},
  ],actionOutcomes:[{attemptId:pending.id,status:'failed',paragraphIndexes:[0,1]}]};
  const ids=f.store.transaction(()=>commitNarrator(f.store,decision,'world-event','world-run',f.at));
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at));
  commitPerception(f.store,{summary:'只看了正面',observations:[{text:'正面是一家店的名字。',sense:'sight',sourceIds:[ids[0]!]}]},'sense-front','sense-front',f.at);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'resolved');assert.deepEqual(embodiedActionRecord(f.store,pending.id)!.perceivedReceiptIds,[ids[0]]);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.at),/依据或可见性/,'even a partial actual observation invalidates the old no-feedback snapshot');
  const updated=capturePendingActionReceipts(characterPendingActions(f.store,f.at));
  assert.equal(updated.length,1,'the unperceived remainder still awaits a result');
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,updated,f.at));
  f.restart();assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,updated,f.at));
  commitPerception(f.store,{summary:'再看背面',observations:[{text:'背面没有电话号码。',sense:'sight',sourceIds:[ids[1]!]}]},'sense-back','sense-back',f.at);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'perceived');assert.equal(embodiedActionRecord(f.store,pending.id)!.perceptionIds.length,2);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,updated,f.at),/实际感知结果/);
});

test('attempt references removed by final prompt fitting cannot authorize outcomes',async t=>{
  const f=await fixture(t),pending=attempt(f),context=narratorContext(f.store,f.at,'继续');
  context.actionFocus=[]; // Optional historical work may be omitted; current focus is protected separately.
  const base=context.chapters.at(-1)!;
  context.chapters.push(...Array.from({length:30},(_,index)=>({...base,id:`large-${index}`,seq:base.seq+index+1,text:'客观可见的一整段原始内容。'.repeat(500)})));
  const prepared=prepareNarratorPrompt(context);
  assert.ok(!prepared.sourceIds.includes(pending.id));
  const projected=JSON.parse(prepared.prompt.match(/<narrator_context>\n([\s\S]*)\n<\/narrator_context>/)![1]!);
  assert.deepEqual(projected.pendingActions,[]);
  assert.throws(()=>validateNarratorDecision(failed(pending.id),context,prepared.sourceIds),/supplied/);
});

test('real isolated kernel processes a failed phone-number lookup through narrator and perception once',async t=>{
  const f=await fixture(t);let characterCalls=0,worldCalls=0,perceptionCalls=0;
  const provider:NarrativeProvider={
    decideCharacter:async context=>{characterCalls++;return validateCharacterTurn(characterCalls===1?{...quiet(),psychology:{text:'我可以翻翻便条，但有没有号码还不知道。'},
      actions:[{kind:'embodied',mode:'self',outcome:'attempt',text:'翻看桌边的旧便条，找那家店留下的电话号码。'}]}:{...quiet(),psychology:{text:'实际只看到了采购清单，没有找到号码。不能把想找到当成已经找到。'}},context);},
    narrate:async context=>{worldCalls++;assert.equal(context.pendingActions!.length,1);return {decision:failed(context.pendingActions![0]!.id)};},
    perceive:async context=>{perceptionCalls++;return {decision:{summary:'便条就在眼前，可以看清内容。',observations:[{text:'便条上只有采购清单，没有电话号码。',sense:'sight',sourceIds:[context.candidates[0]!.id]}]}};},
  };
  f.kernel.narrativeProviders.set('fixture',provider);
  f.store.enqueue('wake',{reason:'继续自己的活动'},'wake-lookup',f.at);
  await f.kernel.tickInstance('fixture');
  assert.equal(characterCalls,1);assert.equal(pendingEmbodiedActions(f.store,f.at).length,1);
  f.restart();f.kernel.narrativeProviders.set('fixture',provider);
  for(let i=0;i<5;i++)await f.kernel.tickInstance('fixture');
  assert.equal(worldCalls,1);assert.equal(perceptionCalls,1);assert.equal(characterCalls,2);
  const records=f.store.db.prepare('SELECT body FROM embodied_action_outcomes').all() as {body:string}[];
  assert.equal(records.length,1);assert.equal(JSON.parse(records[0]!.body).status,'perceived');assert.equal(JSON.parse(records[0]!.body).outcome,'failed');
  assert.equal(f.store.messages().filter(message=>message.direction==='out').length,0,'no real/user messages are emitted by the fixture');
});
