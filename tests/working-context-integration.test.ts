import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel,characterNarrativeContext } from '../src/narrative-store.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { applyWorkingContext,refreshWorkingContext,workingAttentionCue,recordPreparedWorkingContext } from '../src/working-context.ts';
import { syncWorkingMemory,workingMemoryOverview,captureWorkingMemoryCompaction,commitWorkingMemoryCompaction } from '../src/working-memory.ts';
import { snapshotWorkingMemoryBudget } from '../src/context-budget.ts';
import { selectMemories } from '../src/memory-store.ts';
import { readExperiencePage } from '../src/memory-evidence.ts';
import { commitRestAction,sleepSnapshot } from '../src/sleep-state.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-working-context-')),kernel=new Kernel(root);
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('alice'),now=kernel.now(store);migrateNarrative(store,now);
  store.db.prepare("UPDATE events SET status='done'").run();
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  syncWorkingMemory(store,now);
  const context=():CharacterContext=>({instanceId:'alice',now,persona:store.persona,state:store.state,
    trigger:{id:'test-wake',kind:'wake',body:{},createdAt:now},narrative:characterNarrativeContext(store,now),
    memories:[],memoryContext:selectMemories(store,'风',now),recentMessages:store.contextMessages(),availableTools:[]});
  return{store,kernel,now,context};
}

test('compaction releases persistent space and subsequent real prompt assembly never reloads covered history',async t=>{
  const {store,now,context}=await fixture(t);
  store.set('working_memory_budget_config',{modelId:'fixture',contextWindow:32768,maxOutputTokens:2048,protocolTokens:1000,incomingReserveTokens:1024,attentionTokens:4096});
  snapshotWorkingMemoryBudget(store,now);
  for(let i=0;i<35;i++)appendNovel(store,{id:`lived-${i}`,sourceEventId:`past-${i}`,at:now-120000+i,kind:'psychology',author:'character',knownBy:['character'],sourceIds:[],text:`旧片段${i}。`+'风吹过窗前，想起今天在路上的见闻。'.repeat(15)});
  refreshWorkingContext(store,now);
  const snapshot=JSON.stringify(store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all());
  const capture=captureWorkingMemoryCompaction(store,now)!;assert.ok(capture);
  const oldWindow=context().narrative.recentExperience;
  const overlapping=capture.items.flatMap(item=>item.entry?[item.entry]:[]).filter(entry=>oldWindow.some(loaded=>loaded.id===entry.id));
  assert.ok(overlapping.length>0,'fixture covers raw entries the old recent-history loader would reload');
  const before=workingMemoryOverview(store,now).usedBytes;
  const receipt=commitWorkingMemoryCompaction(store,capture,'此前留意过窗前的风，也回想了路上的见闻；尚未作出新的决定。',now);
  assert.equal(receipt.committed,true);assert.ok(workingMemoryOverview(store,now).usedBytes<before);
  for(let round=0;round<3;round++){
    const ctx=context();applyWorkingContext(store,ctx);
    const input=prepareCharacterPrompt(ctx).input;
    assert.ok(input.workspaceBriefs.some((entry:any)=>entry.text.includes('尚未作出新的决定')));
    assert.ok(!input.recentExperience.some((entry:any)=>entry.text.includes('旧片段0。')),'covered raw experience must not reappear from recent history');
    for(const old of overlapping)assert.ok(!ctx.narrative.recentExperience.some(entry=>entry.id===old.id),'recent-history loader cannot undo compaction');
    assert.doesNotMatch(JSON.stringify(input),/workspaceRevision|sourceDigests|capacityBytes|lived-0/);
    assert.deepEqual(ctx.recentMessages,[],'the message table must not reload the same raw dialogue');
  }
  assert.match(readExperiencePage(store,'lived-0',now,{}).entries[0].text,/旧片段0/,'archive remains actively recallable');
  assert.equal(JSON.stringify(store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all()),snapshot);
});

test('container updates outside model calls and read-only details never mutate state or consume calls',async t=>{
  const {store,kernel,now}=await fixture(t);refreshWorkingContext(store,now);
  const prior=workingMemoryOverview(store,now).usedBytes;
  appendNovel(store,{id:'noticed',sourceEventId:'notice-event',at:now,kind:'perception',author:'perception',text:'院子里一只猫正在树下歇脚。',knownBy:['character'],sourceIds:[]});
  syncWorkingMemory(store,now);
  assert.ok(workingMemoryOverview(store,now).usedBytes>prior);
  const before=store.db.prepare('SELECT total_changes() AS n').get()!.n;
  const report=await kernel.dispatch('working_memory',{id:'alice'}) as any;
  assert.equal(report.available,true);assert.ok(report.sections.some((s:any)=>s.text?.includes('一只猫')));
  assert.ok(report.sections.some((s:any)=>s.id==='self_state'));
  assert.equal(store.db.prepare('SELECT total_changes() AS n').get()!.n,before);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM character_calls').get()!.n,0);
});

test('deep-sleep unread text is absent from the persistent workspace and all projected role context',async t=>{
  const {store,kernel,now}=await fixture(t);
  commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'准备休息。'},'sleep','sleep',now);
  let deepAt=now;for(let i=1;i<180;i++){deepAt=now+i*60000;if(sleepSnapshot(store,deepAt).stage==='deep')break;}
  store.set('config',{...store.config,testNow:deepAt});
  const sent:any=await kernel.dispatch('send',{id:'alice',text:'从未读到的保密内容：橘色风筝'});
  refreshWorkingContext(store,deepAt);
  const report=await kernel.dispatch('working_memory',{id:'alice'});
  assert.doesNotMatch(JSON.stringify(report),/橘色风筝/);
  assert.equal(sent.receipt.awareness.readAt,null);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM character_calls').get()!.n,0);
});

test('load cue requires sustained pressure and never forces an emotion or sleep transition',()=>{
  const now=1000000;
  assert.equal(workingAttentionCue({pressure:{level:'high',since:now}} as any,now),undefined);
  assert.equal(workingAttentionCue({pressure:{level:'organizing',since:now-300000}} as any,now),undefined);
  assert.equal(workingAttentionCue({pressure:{level:'high',since:now-120000}},now),undefined);
  const cue=workingAttentionCue({load:.7,reasons:['事情还没想清楚']},now)!;
  assert.match(cue,/身体状态和当前交流/);assert.doesNotMatch(cue,/token|KB|85%|必须睡/);
});

test('attention receipt records final fitted material, and passive refresh never invents a new invocation',async t=>{
  const {store,now,context}=await fixture(t);
  for(let i=0;i<12;i++)appendNovel(store,{id:`attention-${i}`,sourceEventId:`attention-source-${i}`,at:now-1000+i,
    kind:'psychology',author:'character',knownBy:['character'],sourceIds:[],text:`以前想到的事情${i}：`+'路边的景色。'.repeat(25)});
  const ctx=context();applyWorkingContext(store,ctx);
  assert.ok(ctx.narrative.recentExperience.length>0);
  ctx.workingMemory!.budget={...ctx.workingMemory!.budget!,attentionTokens:256};
  const prepared=prepareCharacterPrompt(ctx);
  recordPreparedWorkingContext(store,ctx,prepared,now);
  const receipt=store.get<any>('working_memory_attention');
  const selectedIds=new Set([...prepared.materialSelection.experienceIds,...prepared.materialSelection.briefSourceIds,...prepared.sourceIds]);
  assert.ok(receipt.selection.every((item:any)=>item.sourceIds.some((id:string)=>selectedIds.has(id))));
  assert.ok(receipt.selection.length<ctx.narrative.recentExperience.length,'fitted-out memories are not highlighted');
  const saved=JSON.stringify(receipt);
  refreshWorkingContext(store,now+6000);
  assert.equal(JSON.stringify(store.get('working_memory_attention')),saved,'a passive refresh is not a new model invocation');
});

test('fulfilled reminder retains its actual delivered words without reloading message-table history',async t=>{
  const {store,now,context}=await fixture(t),sent='约定时间到了，记得留意下车。';
  const source=store.enqueue('wake',{},'reminder-fixture',now);store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(source.eventId);
  const message=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES ('reminder-fixture',0,'out',?,?,?)").run(sent,now,source.eventId);
  appendNovel(store,{id:'reminder-delivery-fixture',sourceEventId:source.eventId,at:now,author:'runtime',kind:'delivery',text:sent,knownBy:['character','user'],sourceIds:[],details:{messageId:Number(message.lastInsertRowid),disposition:'stored'}});
  const ctx=context();applyWorkingContext(store,ctx);const input=prepareCharacterPrompt(ctx).input;
  assert.ok(input.recentExperience.some((entry:any)=>entry.kind==='speech'&&entry.to==='user'&&entry.text===sent));
  assert.equal(input.recentMessages.length,0,'the same words occur once in projected input');
  assert.ok(ctx.recentMessages.some(message=>message.text===sent));
});
