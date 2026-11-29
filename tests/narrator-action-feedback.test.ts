import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel,novelEntries,narratorContext,commitNarrator,commitPerception,perceptionContext } from '../src/narrative-store.ts';
import { recordEmbodiedAttempt,embodiedActionRecord,characterPendingActions } from '../src/action-outcomes.ts';
import { prepareNarratorPrompt,preparePerceptionPrompt,validateNarratorDecision,NARRATIVE_PROMPT_MAX_BYTES } from '../src/narrative.ts';
import { DemoNarrativeProvider } from '../src/providers/demo-narrative.ts';
import type { NarratorContext,NarratorDecision } from '../src/narrative-types.ts';

async function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-narrator-feedback-')),kernel=new Kernel(dir);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),at=kernel.now(store);migrateNarrative(store,at);
  t.after(()=>{kernel.close();rmSync(dir,{recursive:true,force:true});});
  return {store,at,kernel};
}
function attempt(f:Awaited<ReturnType<typeof fixture>>,id='attempt',at=f.at){
  const entry=appendNovel(f.store,{id,at,sourceEventId:id,author:'character',kind:'embodied',text:'翻看便条，想寻找那家店的电话号码。',knownBy:['character'],sourceIds:[],details:{disposition:'attempt',attemptText:'翻看便条，想寻找那家店的电话号码。'}});
  recordEmbodiedAttempt(f.store,entry,entry.text);return entry;
}
const quiet=():NarratorDecision=>({summary:'目前没有新可观察反馈。',paragraphs:[],cast:[],continuity:'那次寻找尚未取得结果。',nextEventMinutes:15});
const waiting=(context:NarratorContext):NarratorDecision=>({...quiet(),actionOutcomes:(context.actionFocus??[]).map(attemptId=>({attemptId,status:'waiting',paragraphIndexes:[]}))});
const projection=(context:NarratorContext)=>JSON.parse(prepareNarratorPrompt(context).prompt.match(/<narrator_context>\n([\s\S]*)\n<\/narrator_context>/)![1]!);

test('quiet waiting is explicit, successful, persistent and supplies no sensory event or settlement',async t=>{
  const f=await fixture(t),entry=attempt(f),context=narratorContext(f.store,f.at,'当前行动'),before=characterPendingActions(f.store,f.at),count=novelEntries(f.store).length;
  assert.deepEqual(context.actionFocus,[entry.id]);
  assert.throws(()=>validateNarratorDecision({...quiet(),summary:'没有找到号码，结束这次查找。'},context),/actionFocus/,'a summary cannot stand in for a result');
  const decision=waiting(context),ids=f.store.transaction(()=>commitNarrator(f.store,decision,'world','waiting',f.at,context));
  assert.deepEqual(ids,[]);assert.equal(novelEntries(f.store).length,count);
  assert.equal(embodiedActionRecord(f.store,entry.id)!.status,'pending');assert.equal(embodiedActionRecord(f.store,entry.id)!.outcome,undefined);
  assert.equal(embodiedActionRecord(f.store,entry.id)!.reviewRevision,1);assert.deepEqual(characterPendingActions(f.store,f.at),before);
  assert.equal(f.store.get('next_narrative_at'),f.at+15*60_000,'valid waiting honors the normal schedule, without a repair retry');
  assert.deepEqual(commitNarrator(f.store,decision,'world','waiting',f.at,context),[]);
  assert.equal(embodiedActionRecord(f.store,entry.id)!.reviewRevision,1,'replay is idempotent');
});

test('progress creates observable intermediate feedback but does not finish the attempt or grant private knowledge',async t=>{
  const f=await fixture(t),entry=attempt(f),context=narratorContext(f.store,f.at,'继续寻找');
  const decision:NarratorDecision={...quiet(),paragraphs:[{kind:'world',text:'摊开的便条正面写着采购清单，背面还没有翻开。',knownBy:[],sourceIds:[entry.id]}],actionOutcomes:[{attemptId:entry.id,status:'progress',paragraphIndexes:[0]}]};
  const ids=f.store.transaction(()=>commitNarrator(f.store,decision,'world','progress',f.at,context));
  assert.equal(embodiedActionRecord(f.store,entry.id)!.status,'pending');assert.equal(embodiedActionRecord(f.store,entry.id)!.outcome,undefined);
  assert.ok(!JSON.stringify(characterPendingActions(f.store,f.at)).includes('背面还没有翻开'));
  commitPerception(f.store,{summary:'看清便条正面。',observations:[{text:decision.paragraphs[0]!.text,sense:'sight',sourceIds:ids}]},'sense','sense',f.at,perceptionContext(f.store,f.at,ids));
  assert.equal(embodiedActionRecord(f.store,entry.id)!.status,'pending');
  assert.ok(novelEntries(f.store).some(item=>item.kind==='perception'&&item.sourceIds.includes(ids[0]!)));
});

test('feedback cannot be supplied solely through a private thought, empty result or waiting paragraph',async t=>{
  const f=await fixture(t),entry=attempt(f),context=narratorContext(f.store,f.at,'继续');
  assert.throws(()=>validateNarratorDecision({...waiting(context),actionOutcomes:[{attemptId:entry.id,status:'progress',paragraphIndexes:[]}]},context),/observable/);
  assert.throws(()=>validateNarratorDecision({...waiting(context),actionOutcomes:[{attemptId:entry.id,status:'failed',paragraphIndexes:[]}]},context),/observable/);
  assert.throws(()=>validateNarratorDecision({...waiting(context),actionOutcomes:[{attemptId:entry.id,status:'waiting',paragraphIndexes:[0]}]},context),/waiting/);
  assert.throws(()=>validateNarratorDecision({...waiting(context),paragraphs:[{kind:'world',text:'便条正面露出了采购清单。',sourceIds:[entry.id],knownBy:[]}]},context),/waiting cannot/);
  const npc={id:'npc_clerk',name:'店员',description:'独自考虑事情。'};
  const privateDecision:NarratorDecision={...waiting(context),cast:[npc],paragraphs:[{kind:'npc_thought',text:'店员私下考虑要不要找出那张便条。',actorId:npc.id,knownBy:[npc.id],sourceIds:[]}]};
  assert.doesNotThrow(()=>validateNarratorDecision(privateDecision,context),'private activity can coexist with no observable progress');
  const ids=commitNarrator(f.store,privateDecision,'world','private-wait',f.at,context);
  assert.deepEqual(ids,[]);assert.equal(embodiedActionRecord(f.store,entry.id)!.status,'pending');
});

test('current wait anchors and the newest attempt remain in focus while older work rotates without mass settlement',async t=>{
  const f=await fixture(t),entries=Array.from({length:32},(_,i)=>attempt(f,`attempt-${i}`,f.at+i*1000)),now=f.at+60_000;
  const wait={id:'episode',status:'wait_event',waitingFor:'world',worldWait:{sourceRunId:'role-run',startedAt:now,anchors:[entries[29]!.id],afterSeq:entries[29]!.seq}};
  f.store.db.prepare('INSERT INTO conversation_episodes VALUES (?,?,?,?,?)').run('episode','root','wait_event',now,JSON.stringify(wait));f.store.set('conversation_current_id','episode');
  const first=narratorContext(f.store,now,'等待反馈');
  assert.ok(first.actionFocus!.includes(entries[29]!.id));assert.ok(first.actionFocus!.includes(entries[31]!.id));assert.ok(first.actionFocus!.includes(entries[0]!.id));
  assert.ok(first.pendingActions!.length<=24);assert.ok(first.actionFocus!.length<=4);
  commitNarrator(f.store,waiting(first),'world-1','world-1',now,first);
  const second=narratorContext(f.store,now,'下一次等待');
  assert.ok(second.actionFocus!.includes(entries[29]!.id));assert.ok(second.actionFocus!.includes(entries[1]!.id));assert.ok(!second.actionFocus!.includes(entries[0]!.id));
  assert.equal(embodiedActionRecord(f.store,entries[0]!.id)!.status,'pending');assert.equal(embodiedActionRecord(f.store,entries[2]!.id)!.reviewRevision,undefined);
});

test('complete prompt fitting protects focus and checks permissions only against actually supplied records',async t=>{
  const f=await fixture(t),entry=attempt(f),context=narratorContext(f.store,f.at,'继续');
  context.chapters.push(...Array.from({length:40},(_,i)=>({...entry,id:`optional-${i}`,seq:entry.seq+i+1,text:'可观察的原始环境细节。'.repeat(800)})));
  const prepared=prepareNarratorPrompt(context),data=projection(context);
  assert.ok(Buffer.byteLength(prepared.prompt)<=NARRATIVE_PROMPT_MAX_BYTES);assert.ok(prepared.sourceIds.includes(entry.id));assert.deepEqual(data.actionFocus,[entry.id]);assert.ok(prepared.sourceIds.length<context.chapters.length);
  assert.doesNotThrow(()=>validateNarratorDecision(waiting(context),context,prepared.sourceIds));
  const omitted=context.chapters.find(item=>!prepared.sourceIds.includes(item.id))!;
  assert.throws(()=>validateNarratorDecision({...waiting(context),paragraphs:[{kind:'world',text:'这段话没有实际提供来源。',knownBy:[],sourceIds:[omitted.id]}]},context,prepared.sourceIds),/supplied/);
});

test('stale or no-longer-visible waiting reviews cannot commit and no history is auto-settled',async t=>{
  const f=await fixture(t),entry=attempt(f),context=narratorContext(f.store,f.at,'继续'),decision=waiting(context);
  commitNarrator(f.store,decision,'world-1','world-1',f.at,context);
  assert.throws(()=>commitNarrator(f.store,decision,'world-2','world-2',f.at,context),/Pending action changed/);
  const fresh=narratorContext(f.store,f.at,'刷新');f.store.set('narrative_context_cutoff',entry.seq);
  assert.throws(()=>commitNarrator(f.store,waiting(fresh),'world-3','world-3',f.at,fresh),/cutoff|visibility/);
  assert.equal(embodiedActionRecord(f.store,entry.id)!.status,'pending');assert.equal(embodiedActionRecord(f.store,entry.id)!.reviewRevision,1);
});

test('legacy contexts without focus stay compatible and the explicit demo supplies required waiting feedback',async t=>{
  const f=await fixture(t);attempt(f);const context=narratorContext(f.store,f.at,'继续');
  const legacy={...context};delete legacy.actionFocus;
  assert.doesNotThrow(()=>validateNarratorDecision(quiet(),legacy));
  const result=await new DemoNarrativeProvider().narrate(context);
  assert.deepEqual(result.decision.actionOutcomes,waiting(context).actionOutcomes);
});

test('subjective claims and fallible continuity are separated from source records without erasing history',async t=>{
  const f=await fixture(t);attempt(f);
  appendNovel(f.store,{id:'guess',at:f.at,sourceEventId:'guess',author:'character',kind:'psychology',text:'也许对方没有回应我。',knownBy:['character'],sourceIds:[]});
  f.store.set('narrative_continuity','派生摘要曾猜测对方没有回应。');
  const context=narratorContext(f.store,f.at,'继续'),data=projection(context);
  assert.equal(data.chapters.find((entry:any)=>entry.id==='guess').evidenceLayer,'subjective');
  assert.equal(data.continuity,context.continuity);assert.ok(data.continuityEvidenceStatus.includes('没有 sourceIds 引用权限'));
  assert.throws(()=>validateNarratorDecision({...waiting(context),paragraphs:[{kind:'world',text:'这次摘要说的都是真的。',knownBy:[],sourceIds:['narrative_continuity']}]},context),/supplied/);
});

test('new NPCs can first witness a fresh external action with explicit bounded sensory evidence',async t=>{
  const f=await fixture(t),entry=appendNovel(f.store,{id:'knock',at:f.at,sourceEventId:'knock',author:'character',kind:'embodied',text:'抬手敲了敲门，希望店员在里面。',knownBy:['character'],sourceIds:[],details:{mode:'self',disposition:'attempt',attemptText:'抬手敲了敲门，希望店员在里面。'}});
  recordEmbodiedAttempt(f.store,entry,entry.text);
  const context=narratorContext(f.store,f.at,'敲门后的现场'),npc={id:'npc_clerk',name:'店员',description:'在店里整理东西。'};
  const decision:NarratorDecision={...quiet(),cast:[npc],paragraphs:[{kind:'npc_action',actorId:npc.id,text:'门内响起脚步声，随后门被拉开一条缝，一个男人问：“谁啊？”',knownBy:[npc.id],sourceIds:[entry.id],witnessed:[{sourceId:entry.id,sense:'hearing',quote:'抬手敲了敲门',observation:'店员在门内听到了敲门声。'}]}],actionOutcomes:[{attemptId:entry.id,status:'progress',paragraphIndexes:[0]}]};
  assert.doesNotThrow(()=>validateNarratorDecision(decision,context));
  const withoutWitness=structuredClone(decision);delete withoutWitness.paragraphs[0]!.witnessed;
  assert.throws(()=>validateNarratorDecision(withoutWitness,context),/private or unobserved/);
  const ids=commitNarrator(f.store,decision,'world','first-witness',f.at,context);
  assert.equal(embodiedActionRecord(f.store,entry.id)!.status,'pending');
  const original=novelEntries(f.store).find(item=>item.id===entry.id)!;assert.deepEqual(original.knownBy,['character'],'first observation does not rewrite the old knowledge boundary');
  const result=novelEntries(f.store).find(item=>item.id===ids[0])!;assert.deepEqual(result.details?.witnessed,decision.paragraphs[0]!.witnessed);
  const sensePrompt=preparePerceptionPrompt(perceptionContext(f.store,f.at,ids)).prompt;assert.ok(!sensePrompt.includes('店员在门内听到了敲门声'),'NPC-specific awareness rationale is not character sensory evidence');
  const next=narratorContext(f.store,f.at,'回应');
  assert.doesNotThrow(()=>validateNarratorDecision({...waiting(next),paragraphs:[{kind:'npc_action',actorId:npc.id,text:'男人扶着门框等候。',knownBy:[npc.id],sourceIds:[result.id]}]},next),'later NPC continuity uses the committed first-observation source');
});

test('first-observation grants cannot authorize private thoughts, dreams, private speech, tool output or memories',async t=>{
  const f=await fixture(t),npc={id:'npc_clerk',name:'店员',description:'在店里。'};
  for(const kind of ['psychology','dream','speech','user_message','tool_request','tool_result','perception'] as const){
    const source=appendNovel(f.store,{id:`private-${kind}`,at:f.at,sourceEventId:`private-${kind}`,author:kind==='user_message'?'user':kind==='perception'?'perception':'character',kind,text:'只有角色知道的隐私内容。',knownBy:['character'],sourceIds:[],details:{to:'user',mode:'self',disposition:'attempt'}});
    const context=narratorContext(f.store,f.at,'隐私不能被旁知');
    const value:NarratorDecision={...quiet(),cast:[npc],paragraphs:[{kind:'npc_action',actorId:npc.id,text:'店员据此采取行动。',knownBy:[npc.id],sourceIds:[source.id],witnessed:[{sourceId:source.id,sense:'sight',quote:source.text,observation:'声称看到了这段信息。'}]}]};
    assert.throws(()=>validateNarratorDecision(value,context),/witnessed cannot authorize/);
  }
});

test('first observations reject mismatched quotes, stale, omitted and unrelated sources',async t=>{
  const f=await fixture(t),entry=appendNovel(f.store,{id:'external',at:f.at,sourceEventId:'external',author:'narrator',kind:'world',text:'门板传来两声敲击。',knownBy:[],sourceIds:[]}),npc={id:'npc_clerk',name:'店员',description:'在店里。'};
  const make=():NarratorDecision=>({...quiet(),cast:[npc],paragraphs:[{kind:'npc_action',actorId:npc.id,text:'店员抬头看向门口。',knownBy:[npc.id],sourceIds:[entry.id],witnessed:[{sourceId:entry.id,sense:'hearing',quote:'两声敲击',observation:'从门内听见门板敲击。'}]}]});
  const context=narratorContext(f.store,f.at,'听到敲门');assert.doesNotThrow(()=>validateNarratorDecision(make(),context));
  const mismatched=make();mismatched.paragraphs[0]!.witnessed![0]!.quote='说出了秘密电话号码';assert.throws(()=>validateNarratorDecision(mismatched,context),/verbatim/);
  assert.throws(()=>validateNarratorDecision(make(),context,[]),/supplied/);
  const detached=make();detached.paragraphs[0]!.sourceIds=[];assert.throws(()=>validateNarratorDecision(detached,context),/supplied paragraph/);
  assert.throws(()=>validateNarratorDecision(make(),narratorContext(f.store,f.at+31*60_000,'不能重播旧敲门')),/too old/);
  const unknownObserver=make();unknownObserver.paragraphs[0]!.knownBy=[];assert.throws(()=>validateNarratorDecision(unknownObserver,context),/observer/);
});

test('every final narrator JSON example satisfies the real schema and focus requirements',async t=>{
  const f=await fixture(t),entry=appendNovel(f.store,{id:'example_attempt',at:f.at,sourceEventId:'example-action',author:'character',kind:'embodied',text:'抬手敲了敲门，希望有人回应。',knownBy:['character'],sourceIds:[],details:{mode:'self',disposition:'attempt',attemptText:'抬手敲了敲门，希望有人回应。'}});
  recordEmbodiedAttempt(f.store,entry,entry.text);
  const context=narratorContext(f.store,f.at,'检查完整协议'),prompt=prepareNarratorPrompt(context).prompt;
  const examples=prompt.split('\n').filter(line=>line.startsWith('{"summary":')).map(line=>JSON.parse(line));
  assert.equal(examples.length,3);assert.ok(examples.every(example=>Array.isArray(example.actionOutcomes)));
  assert.doesNotThrow(()=>validateNarratorDecision(examples[0],{...context,actionFocus:[]}));
  assert.throws(()=>validateNarratorDecision(examples[0],context),/actionFocus/);
  assert.doesNotThrow(()=>validateNarratorDecision(examples[1],context));
  assert.doesNotThrow(()=>validateNarratorDecision(examples[2],context));
  assert.equal(examples[2].paragraphs[0].witnessed[0].sourceId,entry.id);
});

test('unknown-source errors identify the missing authority and offer witnessing only for eligible fresh external sources',async t=>{
  const f=await fixture(t),npc={id:'npc_new',name:'门内的人',description:'在门内。'};
  const knock=appendNovel(f.store,{id:'fresh-knock',at:f.at,sourceEventId:'fresh-knock',author:'character',kind:'embodied',text:'敲了敲门。',knownBy:['character'],sourceIds:[],details:{mode:'self',disposition:'attempt'}});
  const thought=appendNovel(f.store,{id:'private-thought',at:f.at,sourceEventId:'private-thought',author:'character',kind:'psychology',text:'我在心里考虑私人的事情。',knownBy:['character'],sourceIds:[]});
  const context=narratorContext(f.store,f.at,'首轮格式修正');
  const make=(id:string):NarratorDecision=>({...quiet(),cast:[npc],paragraphs:[{kind:'npc_action',actorId:npc.id,text:'门内的人询问来意。',knownBy:[npc.id],sourceIds:[id]}]});
  assert.throws(()=>validateNarratorDecision(make(knock.id),context),(error:any)=>error.message.includes('fresh-knock')&&error.message.includes('npc_new')&&error.message.includes('add witnessed:')&&error.message.includes('actually senses'));
  assert.throws(()=>validateNarratorDecision(make(thought.id),context),(error:any)=>error.message.includes('private-thought')&&error.message.includes('cannot be granted through witnessed')&&!error.message.includes('add witnessed:'));
  assert.throws(()=>validateNarratorDecision(make(knock.id),{...context,now:f.at+31*60_000}),(error:any)=>error.message.includes('cannot be granted through witnessed'));
});
