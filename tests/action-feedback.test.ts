import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative,commitCharacterNovel } from '../src/narrative-runtime.ts';
import { appendNovel,characterNarrativeContext,commitNarrator,commitPerception,novelEntries } from '../src/narrative-store.ts';
import { characterPendingActions,capturePendingActionReceipts,assertPendingActionReceiptsCurrent,perceptionConnectsToSources,embodiedActionRecord } from '../src/action-outcomes.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { renderCharacterContext } from '../src/character-context-render.ts';
import { resolveContextBudget } from '../src/context-budget.ts';
import type { NovelEntry,CharacterContext } from '../src/narrative-types.ts';

async function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-action-feedback-'));let kernel=new Kernel(dir);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const now=kernel.now(kernel.store('fixture'));migrateNarrative(kernel.store('fixture'),now);
  t.after(()=>{kernel.close();rmSync(dir,{recursive:true,force:true});});
  return {now,get store(){return kernel.store('fixture');},restart(){kernel.close();kernel=new Kernel(dir);}};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
function attempt(f:Fixture,id='knock',text='敲一敲店铺的门，想问问是否营业。'){
  commitCharacterNovel(f.store,{psychology:{text:'先试试看。'},speech:[],actions:[{kind:'embodied',mode:'self',outcome:'attempt',text}],nextWakeMinutes:2},
    {id:`wake-${id}`,kind:'wake',body:{},createdAt:f.now},id,f.now);
  return characterPendingActions(f.store,f.now).at(-1)!;
}
function record(f:Fixture,id:string,kind:NovelEntry['kind'],text:string,sourceIds:string[],extra:Partial<NovelEntry>={}){
  return appendNovel(f.store,{id,kind,text,sourceIds,sourceEventId:`event-${id}`,author:kind==='perception'?'perception':'narrator',
    at:f.now+1000,knownBy:kind==='perception'?['character']:[],...extra});
}
function context(f:Fixture,now=f.now+2000):CharacterContext {
  return {instanceId:'fixture',persona:f.store.persona,state:f.store.state,now,trigger:{id:'own-thought',kind:'wake',body:{},createdAt:now},
    memories:[],recentMessages:[],availableTools:[],narrative:{...characterNarrativeContext(f.store,now),recentExperience:[]},pendingActions:characterPendingActions(f.store,now)};
}

test('clock movement and private settlement do not create sensed waiting or expose the result',async t=>{
  const f=await fixture(t),pending=attempt(f),before=characterPendingActions(f.store,f.now);
  assert.deepEqual(before[0]!.feedback,[]);
  assert.deepEqual(characterPendingActions(f.store,f.now+2*60_000),before);
  commitNarrator(f.store,{summary:'店内情况。',paragraphs:[{kind:'world',text:'店内一个人也没有。',sourceIds:[pending.id],knownBy:[]}],cast:[],continuity:'门关着。',nextEventMinutes:2,
    actionOutcomes:[{attemptId:pending.id,status:'failed',paragraphIndexes:[0]}]},'world','world',f.now+1000);
  assert.deepEqual(characterPendingActions(f.store,f.now+2*60_000),before);
  const material=renderCharacterContext(prepareCharacterPrompt(context(f,f.now+2*60_000)).input).text;
  assert.match(material,/结果尚未实际看清/);assert.doesNotMatch(material,/店内一个人也没有|等了两分钟|无人回应|resolved/);
});

test('related actual perception follows causal ancestry and keeps event and acquisition times',async t=>{
  const f=await fixture(t),pending=attempt(f),receipts=capturePendingActionReceipts([pending]);
  record(f,'world-knock','world','敲门声传入店内。',[pending.id]);
  record(f,'npc-voice','npc_action','里面传来一句稍等。',['world-knock']);
  const heard=record(f,'heard-voice','perception','听见门里有人说：“稍等一下。”',['npc-voice'],{at:f.now+2000,details:{sense:'hearing',originalAt:f.now+1000}});
  assert.equal(perceptionConnectsToSources(f.store,heard,[pending.id],f.now+2000),true);
  const item=characterPendingActions(f.store,f.now+2000)[0]!;
  assert.deepEqual(item.feedback,[{id:heard.id,sourceIds:[heard.id],text:heard.text,at:f.now+1000,acquiredAt:f.now+2000,sense:'hearing'}]);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'pending','a visible fragment never settles the action');
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.now+2000),/依据或可见性/);
  const prepared=prepareCharacterPrompt(context(f)),material=renderCharacterContext(prepared.input).text;
  assert.match(material,/与这次尝试有关、已经实际感知的后续/);assert.match(material,/才实际感知到/);
  assert.match(material,/除此之外的结果尚未实际看清/);
  assert.doesNotMatch(material,/world-knock|npc-voice|heard-voice|sourceIds|acquiredAt/);
  const cited=prepared.evidence.items.find(e=>e.text===heard.text)!;
  assert.deepEqual(cited.sourceIds,[heard.id]);assert.equal(cited.source,'perception');assert.notEqual(cited.current,true);
  const snapshot=capturePendingActionReceipts([item]);f.restart();
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,snapshot,f.now+2000));
});

test('unrelated observations and subjective reinterpretation cannot stand in for a response',async t=>{
  const f=await fixture(t),pending=attempt(f),before=characterPendingActions(f.store,f.now);
  record(f,'unrelated-world','world','路人敲了另一家店的门，没有人回应。',[]);
  record(f,'unrelated-heard','perception','路人敲门，没有人回应。',['unrelated-world']);
  record(f,'private-thought','npc_thought','敲门的人真着急。',[pending.id],{actorId:'npc_clerk',knownBy:['npc_clerk']});
  record(f,'invalid-mind-reading','perception','里面的人觉得我着急。',['private-thought']);
  record(f,'own-reflection','psychology','看来是没人回应。',[pending.id],{author:'character',knownBy:['character']});
  record(f,'invalid-reflection','perception','没有回应。',['own-reflection']);
  assert.deepEqual(characterPendingActions(f.store,f.now+2000),before);
});

test('two attempts keep independent feedback and speech anchors use the same boundary',async t=>{
  const f=await fixture(t),door=attempt(f),paper=attempt(f,'paper','翻开旧便条。');
  const words=record(f,'character-question','speech','请问今天营业吗？',[],{author:'character',knownBy:['character']});
  record(f,'reply-world','npc_action','店内传来声音。',[door.id,words.id]);
  const response=record(f,'reply-heard','perception','有人说：“今天营业。”',['reply-world']);
  const items=characterPendingActions(f.store,f.now+2000);
  assert.equal(items.find(e=>e.id===door.id)!.feedback!.length,1);
  assert.equal(items.find(e=>e.id===paper.id)!.feedback!.length,0);
  assert.equal(perceptionConnectsToSources(f.store,response,[words.id],f.now+2000),true);
  assert.equal(perceptionConnectsToSources(f.store,{...response,sourceIds:[paper.id]},[paper.id],f.now+2000),false,'a caller cannot replace the persisted causal links');
});

test('partial perception shows only acquired paragraphs and never private unseen parts',async t=>{
  const f=await fixture(t),pending=attempt(f);
  const ids=commitNarrator(f.store,{summary:'店内正在处理敲门。',paragraphs:[
    {kind:'world',text:'门里传来一句稍等。',sourceIds:[pending.id],knownBy:[]},
    {kind:'world',text:'柜台抽屉里藏着一串钥匙。',sourceIds:[pending.id],knownBy:[]},
  ],cast:[],continuity:'有人在店里。',nextEventMinutes:2,
    actionOutcomes:[{attemptId:pending.id,status:'partial',paragraphIndexes:[0,1]}]},'world','world',f.now+1000);
  commitPerception(f.store,{summary:'听见里面的话。',observations:[{text:'门里有人说稍等。',sense:'hearing',sourceIds:[ids[0]!]}]},'sense','sense',f.now+2000);
  const items=characterPendingActions(f.store,f.now+2000);
  assert.equal(items.length,1);assert.equal(items[0]!.feedback!.length,1);assert.match(items[0]!.feedback![0]!.text,/稍等/);
  assert.doesNotMatch(JSON.stringify(items),/钥匙|抽屉|clerk|narrator:world/);
  assert.equal(embodiedActionRecord(f.store,pending.id)!.status,'resolved');
});

test('hidden, unread and future perceptions are excluded and do not invalidate the no-feedback snapshot',async t=>{
  const f=await fixture(t),pending=attempt(f),receipts=capturePendingActionReceipts([pending]);
  record(f,'linked-world','world','里面有人说稍等。',[pending.id]);
  record(f,'hidden','perception','藏起来的回应。',['linked-world'],{knownBy:[]});
  const unread=f.store.enqueue('user_message',{text:'尚未读到的话。'},'unread',f.now);
  record(f,'unread-perception','perception','尚未读到的话。',['linked-world'],{sourceEventId:unread.eventId});
  record(f,'future','perception','未来的回应。',['linked-world'],{at:f.now+10_000});
  record(f,'read-acquisition','perception','消息正文不当作外界行动结果。',['linked-world'],{details:{messageAcquisition:true}});
  assert.deepEqual(characterPendingActions(f.store,f.now+2000)[0]!.feedback,[]);
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.now+2000));
});

test('revocation, recall-only and reset remove feedback without rewriting its history',async t=>{
  const f=await fixture(t),pending=attempt(f);
  record(f,'linked-world','world','里面有人说稍等。',[pending.id]);
  const heard=record(f,'heard','perception','听见稍等。',['linked-world']);
  const before=characterPendingActions(f.store,f.now+2000),receipts=capturePendingActionReceipts(before);
  assert.equal(before[0]!.feedback!.length,1);
  f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('feedback','recall_only',JSON.stringify([heard.id]),'暂不自动回想',f.now,1);
  assert.deepEqual(characterPendingActions(f.store,f.now+2000)[0]!.feedback,[]);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,receipts,f.now+2000),/依据或可见性/);
  f.store.db.prepare('DELETE FROM memory_access WHERE key=?').run('feedback');
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('linked-world','revoked',f.now);
  assert.deepEqual(characterPendingActions(f.store,f.now+2000)[0]!.feedback,[],'a revoked ancestor cannot continue as a feedback source');
  assert.ok(novelEntries(f.store).some(e=>e.id===heard.id&&e.text===heard.text));
  f.store.set('narrative_context_cutoff',novelEntries(f.store).at(-1)!.seq);
  assert.deepEqual(characterPendingActions(f.store,f.now+2000),[]);
});

test('feedback bounds keep complete passages, mark omissions and never masquerade as absent results',async t=>{
  const f=await fixture(t),pending=attempt(f);
  record(f,'linked-world','world','正在逐渐确认情况。',[pending.id]);
  for(let i=0;i<4;i++)record(f,`heard-${i}`,'perception',`第${i}段实际动静。`,['linked-world'],{at:f.now+i+1000});
  let item=characterPendingActions(f.store,f.now+2000)[0]!;
  assert.equal(item.feedback!.length,3);assert.equal(item.feedbackOmitted,true);
  assert.deepEqual(item.feedback!.map(e=>e.id),['heard-1','heard-2','heard-3']);
  assert.match(item.note,/未在这里展开/);
  const long='完整而不能截断的感知。'.repeat(400);
  record(f,'too-large','perception',long,['linked-world'],{at:f.now+1500});
  item=characterPendingActions(f.store,f.now+2000)[0]!;
  assert.deepEqual(item.feedback,[]);assert.equal(item.feedbackOmitted,true);
  assert.doesNotMatch(item.note,/没有关于后续动静的实际感知/);
  const rendered=renderCharacterContext(prepareCharacterPrompt(context(f)).input).text;
  assert.match(rendered,/未展开的部分不能当作没有发生/);
  assert.doesNotMatch(rendered,/完整而不能截断的感知/);
});

test('a recent unrelated stream cannot displace older action-specific feedback',async t=>{
  const f=await fixture(t),pending=attempt(f);
  record(f,'linked-world','world','敲门的声音传了进去。',[pending.id]);
  const related=record(f,'related','perception','门里有人应了一声。',['linked-world']);
  record(f,'ambient-world','world','路边不断有人经过。',[]);
  for(let i=0;i<320;i++)record(f,`ambient-${i}`,'perception','路边有人经过。',['ambient-world'],{at:f.now+1001+i});
  const item=characterPendingActions(f.store,f.now+2000)[0]!;
  assert.deepEqual(item.feedback!.map(e=>e.id),[related.id]);assert.equal(item.feedbackOmitted,undefined);
});

test('time-corrected and future intermediates cannot certify a feedback path',async t=>{
  const f=await fixture(t),pending=attempt(f);
  record(f,'future-world','world','未来的店内回应。',[pending.id],{at:f.now+10_000});
  const impossible=record(f,'impossible','perception','店内回应了。',['future-world']);
  assert.equal(perceptionConnectsToSources(f.store,impossible,[pending.id],f.now+2000),false);
  record(f,'corrected-world','world','原先时间错误的回应。',[pending.id]);
  const corrected=record(f,'corrected','perception','听见一句回应。',['corrected-world']);
  const before=capturePendingActionReceipts(characterPendingActions(f.store,f.now+2000));
  f.store.db.prepare('INSERT INTO narrative_temporal_corrections VALUES (?,?,?,?,?)').run('corrected-world','conflict',f.now,'时间不可信','[]');
  assert.equal(perceptionConnectsToSources(f.store,corrected,[pending.id],f.now+2000),false);
  assert.deepEqual(characterPendingActions(f.store,f.now+2000)[0]!.feedback,[]);
  assert.throws(()=>assertPendingActionReceiptsCurrent(f.store,before,f.now+2000),/依据或可见性/);
});

test('soft-budget fitting keeps feedback whole and final receipts describe exactly the shown snapshot',async t=>{
  const f=await fixture(t),pending=attempt(f);
  record(f,'linked-world','world','店里的人走到了门边。',[pending.id]);
  const text='听见脚步逐渐靠近，又听见门把手轻响。'.repeat(90);
  const heard=record(f,'heard','perception',text,['linked-world']);
  const ctx=context(f);ctx.workingMemory={revision:0,briefs:[],budget:resolveContextBudget({attentionTokens:256,contextWindow:64000})};
  const prepared=prepareCharacterPrompt(ctx),material=renderCharacterContext(prepared.input).text;
  assert.ok(material.includes(text));assert.ok(prepared.activation!.softOverflowTokens>0);
  assert.deepEqual(prepared.pendingActionReceipts,capturePendingActionReceipts(ctx.pendingActions!));
  assert.ok(prepared.evidence.items.some(e=>e.text===text&&e.sourceIds.includes(heard.id)&&e.current!==true));
  assert.doesNotThrow(()=>assertPendingActionReceiptsCurrent(f.store,prepared.pendingActionReceipts!,f.now+2000));
});
