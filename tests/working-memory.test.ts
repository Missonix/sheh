import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { acquireMessage } from '../src/message-awareness.ts';
import { resolveFullMemoryEvidence } from '../src/memory-evidence.ts';
import { syncWorkingMemory,workingMemoryOverview,projectWorkingMemory,updateWorkingMemorySupport,captureWorkingMemoryCompaction,commitWorkingMemoryCompaction,isWorkingMemoryCaptureCurrent,recordWorkingMemorySelection } from '../src/working-memory.ts';
import { currentContextBudget,snapshotWorkingMemoryBudget,estimateContextTokens,resolveContextBudget } from '../src/context-budget.ts';
import { renderWorkingEntry } from '../src/character-context-render.ts';
import type { NovelEntry } from '../src/narrative-types.ts';

const now=Date.UTC(2026,8,22,8);
function fixture(t:any,initialize=true){const dir=mkdtempSync(join(tmpdir(),'ssai-workspace-')),store=new Store(dir);store.set('config',{id:'fixture',provider:'demo',lifeEngine:'narrative',memoryConsolidation:{maxDailyCalls:12}});
  store.set('working_memory_budget_config',{modelId:'fixture',contextWindow:18000,maxOutputTokens:1000,protocolTokens:500,incomingReserveTokens:500,attentionTokens:16000});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});if(initialize)syncWorkingMemory(store,now);return store;}
function experience(store:Store,index:number,text='风吹过树梢。'.repeat(170),kind:NovelEntry['kind']='perception',at=now+index,extra:Partial<NovelEntry>={}){
  const id='source-'+index,event='event-'+index;
  store.db.prepare("INSERT INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES (?,?,'observation',?,?,?,'done')").run(event,event,JSON.stringify(kind==='perception'?{observations:[{text}]}:{}),at,at);
  return appendNovel(store,{id,sourceEventId:event,at,author:'character',kind,text,knownBy:['character'],sourceIds:[],...extra});
}
function fill(store:Store,count=24,start=1){for(let index=start;index<start+count;index++)experience(store,index);return syncWorkingMemory(store,now+start+count+100);}
function readMessage(store:Store,id:string,index:number,text:string,read:boolean){
  const at=now+index,event='input-'+id;
  store.db.prepare("INSERT INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES (?,?,'user_message',?,?,?,'unread')").run(event,event,JSON.stringify({text}),at,at);
  const message=Number(store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(event,text,at,event).lastInsertRowid);
  store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,'deep','not_perceived')").run(event,message,at);
  appendNovel(store,{id:'arrival-'+event,sourceEventId:event,at,author:'user',kind:'user_message',text,knownBy:['character','user'],sourceIds:[]});
  if(read)acquireMessage(store,event,at+1,'direct:'+event);
  return event;
}

test('migration seeds only a bounded recent tail, records its scope and does not refill old history',t=>{
  const store=fixture(t,false);for(let index=1;index<=45;index++)experience(store,index);
  const overview=syncWorkingMemory(store,now+100);assert.equal(overview.initialized,true);assert.ok(overview.usedBytes<=32000);assert.ok(overview.counts.raw<45);
  assert.ok(overview.migration!.skippedHistorical>0);assert.match(overview.migration!.note,/较早历史/);
  const ids=workingMemoryOverview(store,now+100,true).items!.map(item=>item.id);
  for(let i=0;i<3;i++)syncWorkingMemory(store,now+200+i);
  assert.deepEqual(workingMemoryOverview(store,now+300,true).items!.map(item=>item.id),ids);
  assert.ok(resolveFullMemoryEvidence(store,'source-1',now+300),'excluded migration history remains recallable');
});

test('workspace appends once, includes protected support, and read-only projection never rewrites it',t=>{
  const store=fixture(t);const filled=fill(store,18);assert.equal(filled.counts.raw,18,'observation aliases do not duplicate perception rows');
  updateWorkingMemorySupport(store,[{id:'core_cognition',label:'核心认知',text:'喜欢观察生活。'},{id:'long_term_memory',label:'长期记忆',text:'重要往事'.repeat(100)}],now+200);
  const overview=workingMemoryOverview(store,now+200),before=Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n);
  assert.equal(overview.usedBytes,overview.sections.reduce((sum,section)=>sum+section.bytes,0));assert.ok(overview.protectedBytes>0);
  assert.ok(overview.usedPercent>75);assert.equal(overview.pressure.level,'high');assert.equal(overview.maintenance.status,'high_load');
  assert.equal(overview.sections.some(section=>'text' in section),false);
  assert.equal(projectWorkingMemory(store,now+200).recentMessages.length,0);
  workingMemoryOverview(store,now+200,true);projectWorkingMemory(store,now+200);
  assert.equal(Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n),before);
  syncWorkingMemory(store,now+300);assert.equal(workingMemoryOverview(store,now+300).counts.raw,18);
  const steady=Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n);syncWorkingMemory(store,now+300);assert.equal(Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n),steady);
});

test('compaction releases real workspace space, protects tail, preserves append races and never replays covered sources',t=>{
  const store=fixture(t);fill(store);const snapshot=captureWorkingMemoryCompaction(store,now+200)!;assert.ok(snapshot);assert.ok(snapshot.items.length>=2);
  assert.ok(snapshot.items.every(item=>item.throughAt<now+17),'latest eight protected');assert.ok(Buffer.byteLength(JSON.stringify(snapshot))<=44000);
  const original=store.db.prepare('SELECT id,body FROM narrative_entries ORDER BY seq').all();
  experience(store,25,'整理过程中刚看到的新事情');syncWorkingMemory(store,now+300);assert.equal(isWorkingMemoryCaptureCurrent(store,snapshot,now+300),true);
  const before=workingMemoryOverview(store,now+300).usedBytes;
  const result=store.transaction(()=>commitWorkingMemoryCompaction(store,snapshot,'此前在散步时感到了风，留意到树梢的变化。',now+301));
  assert.equal(result.committed,true);assert.ok(result.releasedBytes>0);assert.equal(workingMemoryOverview(store,now+302).usedBytes,before-result.releasedBytes);
  assert.equal(workingMemoryOverview(store,now+302).counts.brief,1);
  for(let i=0;i<3;i++)syncWorkingMemory(store,now+303+i);
  const details=workingMemoryOverview(store,now+310,true),covered=new Set(snapshot.items.map(item=>item.id));
  assert.ok(details.items!.every(item=>!covered.has(item.id)));assert.ok(details.items!.some(item=>item.text==='整理过程中刚看到的新事情'));
  assert.deepEqual(store.db.prepare('SELECT id,body FROM narrative_entries WHERE id!=? ORDER BY seq').all('source-25'),original);
  assert.ok(resolveFullMemoryEvidence(store,snapshot.items[0]!.sourceIds[0]!,now+310));
  assert.deepEqual(commitWorkingMemoryCompaction(store,snapshot,'此前在散步时感到了风，留意到树梢的变化。',now+320),result);
  assert.equal(commitWorkingMemoryCompaction(store,snapshot,'不同的重放',now+320).reason,'conflicting_replay');
});

test('briefs can be compacted again without claiming summaries as original sources',t=>{
  const store=fixture(t);fill(store,30);let capture=captureWorkingMemoryCompaction(store,now+200)!;
  assert.equal(commitWorkingMemoryCompaction(store,capture,'这段散步里持续留意了周围的风和树影。',now+201).committed,true);
  const briefId=workingMemoryOverview(store,now+202,true).items!.find(item=>item.kind==='brief')!.id;
  capture=captureWorkingMemoryCompaction(store,now+203)!;
  assert.ok(capture.items.some(item=>item.id===briefId),'recursive brief can join an older batch');
  const result=commitWorkingMemoryCompaction(store,capture,'此前散步观察了周围，事情没有新的重大变化。',now+204);assert.equal(result.committed,true);
  const summary=workingMemoryOverview(store,now+205,true).items!.find(item=>item.id===result.briefId)!;
  assert.ok(summary.sourceIds.every(id=>id.startsWith('source-')));assert.equal(summary.fromAt,now+1);assert.ok(summary.throughAt>=now+2);
});

test('unread bodies and later pending inputs cannot enter projection or compaction',t=>{
  const store=fixture(t);fill(store,18);const first=readMessage(store,'first',100,'先看到的真实消息',true),later=readMessage(store,'later',110,'后看到但仍需单独处理的消息',true);
  const unread=readMessage(store,'unread',120,'深睡未读保密消息',false);syncWorkingMemory(store,now+300);
  const firstView=JSON.stringify(projectWorkingMemory(store,now+300,first));
  assert.match(firstView,/先看到的真实消息/);assert.doesNotMatch(firstView,/后看到但仍需单独处理的消息|深睡未读保密消息/);
  assert.doesNotMatch(JSON.stringify(workingMemoryOverview(store,now+300,true)),/深睡未读保密消息/);
  const capture=captureWorkingMemoryCompaction(store,now+300);assert.doesNotMatch(JSON.stringify(capture),/先看到的真实消息|后看到但仍需单独处理的消息|深睡未读保密消息/);
  store.db.prepare("UPDATE events SET status='done' WHERE id IN (?,?)").run(first,later);
  acquireMessage(store,unread,now+400,'direct:'+unread);syncWorkingMemory(store,now+500);
  assert.match(JSON.stringify(projectWorkingMemory(store,now+500,unread)),/深睡未读保密消息/);
  const items=workingMemoryOverview(store,now+500,true).items!;assert.equal(items.filter(item=>item.text==='先看到的真实消息').length,1);
});

test('missing delivery receipts never turn user-directed draft speech into actual conversation',t=>{
  const store=fixture(t);experience(store,1,'没有发送的草稿','speech',now+1,{details:{to:'user',disposition:'fictional'}});
  const entry=experience(store,2,'真正已经入箱的话','speech',now+2,{details:{to:'user',messageId:1,disposition:'stored'}});
  store.db.prepare("INSERT INTO messages(id,batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (1,'out',0,'out',?,?,?)").run(entry.text,entry.at,entry.sourceEventId);
  syncWorkingMemory(store,now+100);
  assert.doesNotMatch(JSON.stringify(projectWorkingMemory(store,now+100)),/没有发送的草稿/);assert.match(JSON.stringify(projectWorkingMemory(store,now+100)),/真正已经入箱的话/);
  assert.deepEqual(projectWorkingMemory(store,now+100).recentMessages.map(message=>message.text),['真正已经入箱的话']);
});

test('source retirement rejects in-flight captures and removes dependent briefs without erasing history',t=>{
  const store=fixture(t);fill(store);let captured=captureWorkingMemoryCompaction(store,now+100)!;
  const source=captured.items[0]!.sourceIds[0]!;
  store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?, ?, ?)').run(source,'test',now+101);
  assert.equal(isWorkingMemoryCaptureCurrent(store,captured,now+102),false);assert.equal(commitWorkingMemoryCompaction(store,captured,'不能提交',now+102).committed,false);
  syncWorkingMemory(store,now+103);captured=captureWorkingMemoryCompaction(store,now+104)!;
  const result=commitWorkingMemoryCompaction(store,captured,'已知的旧经历经过了精简整理。',now+105);assert.equal(result.committed,true);
  store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?, ?, ?)').run(captured.items[0]!.sourceIds[0]!,'test2',now+106);
  assert.ok(!workingMemoryOverview(store,now+107,true).items!.some(item=>item.id===result.briefId),'read projection already rechecks revoked sources');
  syncWorkingMemory(store,now+108);assert.ok(workingMemoryOverview(store,now+108).counts.retired>=2);
  const readable=captured.items.flatMap(item=>item.sourceIds).filter(id=>!!resolveFullMemoryEvidence(store,id,now+108));
  const active=workingMemoryOverview(store,now+108,true).items!.flatMap(item=>item.sourceIds);
  for(const id of readable)assert.ok(active.includes(id),'unaffected originals return after a mixed brief is withdrawn');
  assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM narrative_entries').get() as any).n),24);
});

test('empty/expanded summary and competing compression release nothing; overflow remains explicitly resident',t=>{
  const store=fixture(t);fill(store,24);const capture=captureWorkingMemoryCompaction(store,now+100)!;
  const before=workingMemoryOverview(store,now+100);assert.ok(before.overflowBytes>0);
  assert.equal(commitWorkingMemoryCompaction(store,capture,'',now+101).committed,false);
  assert.equal(commitWorkingMemoryCompaction(store,capture,'长'.repeat(Math.ceil(capture.beforeBytes/3)),now+101).committed,false);
  assert.equal(workingMemoryOverview(store,now+102).usedBytes,before.usedBytes);
  const projection=projectWorkingMemory(store,now+102);assert.ok(projection.omittedCount>0);assert.ok(projection.omittedBytes>0);
  assert.equal(workingMemoryOverview(store,now+102).counts.raw,24,'fitting never removes active sources');
  const competing={...capture,id:'different-capture'};
  assert.equal(commitWorkingMemoryCompaction(store,capture,'先提交的精简摘要',now+103).committed,true);
  assert.equal(commitWorkingMemoryCompaction(store,competing,'并发旧版本不能覆盖',now+104).committed,false);
});

test('pressure hysteresis, disabled maintenance, and real background error are independently reported',t=>{
  const store=fixture(t);updateWorkingMemorySupport(store,[{id:'state',label:'状态',text:'心'.repeat(14400)}],now+1);
  assert.equal(workingMemoryOverview(store,now+2).pressure.level,'high');
  updateWorkingMemorySupport(store,[{id:'state',label:'状态',text:'心'.repeat(10500)}],now+3);assert.equal(workingMemoryOverview(store,now+4).pressure.level,'high');
  updateWorkingMemorySupport(store,[{id:'state',label:'状态',text:'心'.repeat(7500)}],now+5);assert.equal(workingMemoryOverview(store,now+6).pressure.level,'normal');
  fill(store);store.set('config',{...store.config,memoryConsolidation:{enabled:false}});assert.equal(workingMemoryOverview(store,now+100).maintenance.status,'disabled');
  store.set('config',{...store.config,memoryConsolidation:{maxDailyCalls:12}});
  store.db.prepare("INSERT INTO memory_jobs(id,status,from_seq,through_seq,revision,snapshot,attempts,due_at,error) VALUES ('work','failed',0,0,0,?,1,?,'整理请求失败')").run(JSON.stringify({kind:'workspace',tier:'light'}),now+5000);
  const failed=workingMemoryOverview(store,now+100).maintenance;assert.equal(failed.status,'failed');assert.equal(failed.error,'整理请求失败');assert.equal(failed.nextAttemptAt,now+5000);assert.equal(failed.lastFreedBytes,0);
  for(let i=0;i<6;i++)store.db.prepare("INSERT INTO memory_job_steps(id,job_id,run_id,kind,status,started_at) VALUES (?, 'work',?,'consolidation','failed',?)").run('step'+i,'step'+i,now+i);
  const budget=workingMemoryOverview(store,now+100).maintenance;assert.equal(budget.status,'failed');assert.equal(budget.budget.lightUsed,6);assert.equal(budget.budget.lightLimit,null);assert.equal(budget.nextAttemptAt,now+5000);
});

test('tool results indexed during sleep enter only after perception, even when cursor already passed them',t=>{
  const store=fixture(t),event='sleeping-tool';
  store.db.prepare("INSERT INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES (?,?,'tool_result',?,?,?,'unperceived')").run(event,event,JSON.stringify({tool:'read_note',status:'succeeded',output:{content:'真实完成的结果'}}),now+1,now+1);
  appendNovel(store,{id:'tool-result',at:now+1,sourceEventId:event,author:'runtime',kind:'tool_result',text:'一次操作完成。',knownBy:['character'],sourceIds:[],details:{tool:'read_note',status:'succeeded',output:{content:'真实完成的结果'}}});
  syncWorkingMemory(store,now+2);assert.doesNotMatch(JSON.stringify(projectWorkingMemory(store,now+2)),/真实完成的结果/);
  assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM working_memory_deferred').get() as any).n),1);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(event);syncWorkingMemory(store,now+3);
  assert.match(JSON.stringify(projectWorkingMemory(store,now+3)),/真实完成的结果/);
  assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM working_memory_deferred').get() as any).n),0);
  syncWorkingMemory(store,now+4);assert.equal(workingMemoryOverview(store,now+4).counts.raw,1);
});

test('coverage, original time range, pending pressure and idempotency survive process restart',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ssai-workspace-restart-'));let store=new Store(dir);
  store.set('config',{id:'fixture',provider:'demo'});syncWorkingMemory(store,now);fill(store,24);
  const capture=captureWorkingMemoryCompaction(store,now+200)!,receipt=commitWorkingMemoryCompaction(store,capture,'较早一段散步经历的摘要。',now+201);
  const before=workingMemoryOverview(store,now+202,true);store.close();store=new Store(dir);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  syncWorkingMemory(store,now+300);const after=workingMemoryOverview(store,now+300,true);
  assert.equal(after.usedBytes,before.usedBytes);assert.deepEqual(after.items!.map(item=>item.id),before.items!.map(item=>item.id));
  const brief=after.items!.find(item=>item.kind==='brief')!;assert.equal(brief.fromAt,Math.min(...capture.items.map(item=>item.fromAt)));assert.equal(brief.throughAt,Math.max(...capture.items.map(item=>item.throughAt)));
  assert.deepEqual(commitWorkingMemoryCompaction(store,capture,'较早一段散步经历的摘要。',now+301),receipt);
});

test('private NPC thought never enters a workspace and real observation aliases load once',t=>{
  const store=fixture(t);experience(store,1,'旁人的私密打算','npc_thought',now+1,{actorId:'npc',knownBy:['npc']});
  const perceived=experience(store,2,'实际听到了对方的话');
  store.db.prepare("INSERT INTO events(id,dedup,kind,body,created_at,due_at,status) VALUES ('observed','observed','observation',?,?,?,'done')").run(JSON.stringify({observations:[{id:perceived.id,text:perceived.text}]}),now+3,now+3);
  syncWorkingMemory(store,now+10);const items=workingMemoryOverview(store,now+10,true).items!;
  assert.doesNotMatch(JSON.stringify(items),/旁人的私密打算/);assert.equal(items.filter(item=>item.text===perceived.text).length,1);
});

test('one complete large old record can be compressed without truncating it or requiring a second record',t=>{
  const store=fixture(t),text='需要完整保留再归纳的大段内容。'.repeat(260);
  experience(store,1,text);
  for(let index=2;index<=9;index++)experience(store,index,'最新的交流尾部。'.repeat(80));
  syncWorkingMemory(store,now+100);updateWorkingMemorySupport(store,[{id:'core',label:'核心资料',text:'已有背景'.repeat(800)}],now+100);
  const capture=captureWorkingMemoryCompaction(store,now+101)!;assert.ok(capture);assert.equal(capture.items.length,1);assert.equal(capture.items[0]!.text,text);
  const result=commitWorkingMemoryCompaction(store,capture,'对此前完整经历作出的简短回顾，保留原本事实范围。',now+102);
  assert.equal(result.committed,true);assert.ok(result.releasedBytes>1000);
});

test('compaction requires fewer visible tokens rather than fewer UTF-8 bytes',t=>{
  const store=fixture(t);experience(store,1,'记'.repeat(2200));
  for(let index=2;index<=9;index++)experience(store,index,'最近'.repeat(100));
  syncWorkingMemory(store,now+100);updateWorkingMemorySupport(store,[{id:'state',label:'已有资料',text:'心'.repeat(11000)}],now+100);
  const capture=captureWorkingMemoryCompaction(store,now+101)!;assert.ok(capture);assert.equal(capture.items.length,1);
  const summary='A'.repeat(capture.beforeBytes+500);
  const result=commitWorkingMemoryCompaction(store,capture,summary,now+102);
  assert.equal(result.committed,true);assert.ok(result.releasedTokens!>0);
  assert.ok(result.afterBytes>result.beforeBytes);assert.equal(result.releasedBytes,result.beforeBytes-result.afterBytes);
});

test('background observations awaiting their first full attention are protected even outside the latest tail',t=>{
  const store=fixture(t);fill(store,28);store.db.prepare("UPDATE events SET status='attention_buffered' WHERE id='event-1'").run();
  const capture=captureWorkingMemoryCompaction(store,now+100)!;assert.ok(capture);
  assert.ok(capture.items.every(item=>!item.sourceIds.includes('source-1')));
  const result=commitWorkingMemoryCompaction(store,capture,'已经充分关注过的一段生活经过。',now+101);assert.equal(result.committed,true);
  assert.ok(workingMemoryOverview(store,now+102,true).items!.some(item=>item.sourceIds.includes('source-1')&&item.kind==='raw'));
});

test('model-window token accounting includes reserves, uses natural material and keeps immutable runtime snapshots',t=>{
  const store=fixture(t),entry=experience(store,1,'实际听到鸟鸣。','perception',now+1,{details:{sense:'hearing',internalEngineering:'unneeded-json-id-'.repeat(500)}});
  syncWorkingMemory(store,now+2);
  const first=snapshotWorkingMemoryBudget(store,now+3,{contextWindow:1_000_000,protocolTokens:1500,maxOutputTokens:8192,incomingReserveTokens:16000});
  const view=workingMemoryOverview(store,now+4,true),natural=renderWorkingEntry(entry,'UTC');
  assert.equal(view.windowTokens,1_000_000);assert.equal(view.capacityTokens,974308);
  assert.equal(view.usedTokens,estimateContextTokens(natural));assert.ok(view.usedBytes>5000);assert.ok(view.usedTokens<100);
  assert.equal(view.freeTokens+view.usedTokens+view.reservedTokens.total,view.windowTokens);
  assert.doesNotMatch(view.sections.map(section=>section.text??'').join(''),/unneeded-json-id/);
  assert.equal(view.budgetSnapshot.estimated,true);assert.equal(view.budgetSnapshot.verification,'configured_not_verified');
  const changed=snapshotWorkingMemoryBudget(store,now+5,{contextWindow:200000,protocolTokens:1000});
  assert.notEqual(changed.configurationId,first.configurationId);
  assert.equal(JSON.parse((store.db.prepare('SELECT body FROM working_memory_budget_snapshots WHERE id=?').get(first.configurationId) as any).body).windowTokens,1_000_000);
  const before=Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n);workingMemoryOverview(store,now+6);projectWorkingMemory(store,now+6);
  assert.equal(Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n),before);
});

test('workspace material counts learned NPC names without learning private cast names during a read',t=>{
  const store=fixture(t),known=experience(store,1,'谢谢你帮忙。','speech',now+1,{actorId:'character',details:{to:'npc_known'}});
  experience(store,2,'请稍等。','speech',now+2,{actorId:'character',details:{to:'npc_unknown'}});
  store.db.prepare('INSERT INTO narrative_known_cast(id,name,first_seen_seq,last_seen_seq) VALUES (?,?,?,?)').run('npc_known','小陈',1,1);
  syncWorkingMemory(store,now+3);
  const changes=Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n),view=workingMemoryOverview(store,now+4,true);
  const section=view.sections.find(section=>section.id==='conversation')!;
  assert.match(section.text!,/小陈/);assert.doesNotMatch(section.text!,/npc_known|npc_unknown/);
  assert.ok(section.text!.includes(renderWorkingEntry(known,'UTC',[{id:'npc_known',name:'小陈',description:''}])));
  assert.equal(Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n),changes);
});

test('unverified default and base attention remain explicit and never compound dynamic narrowing',t=>{
  const fallback=resolveContextBudget({},{});assert.equal(fallback.windowSource,'adapter_default_unverified');assert.equal(fallback.estimated,true);
  assert.equal(Object.isFrozen(fallback),true);
  const store=fixture(t);assert.equal(currentContextBudget(store).attentionTokens,16000);
  snapshotWorkingMemoryBudget(store,now+1,{attentionTokens:3000});assert.equal(currentContextBudget(store).attentionTokens,16000);
  assert.equal(resolveContextBudget({contextWindow:10000,protocolTokens:1000,maxOutputTokens:1000,incomingReserveTokens:500,attentionTokens:20000},{}).attentionTokens,7500);
  assert.throws(()=>resolveContextBudget({},{SSAI_MODEL_CONTEXT_WINDOW:'not-a-window'}),/Model context window/);
  assert.throws(()=>resolveContextBudget({contextWindow:10000,maxOutputTokens:10000},{}),/Output token reserve/);
});

test('attention selects related older material deterministically instead of blindly truncating to a tail',t=>{
  const store=fixture(t);experience(store,1,'火车车票改签的约定：对方周五坐火车去上海，需要确认车次。'.repeat(5));
  for(let index=2;index<=30;index++)experience(store,index,'街边的树叶随风晃动，周围没有特殊变化。'.repeat(8));
  syncWorkingMemory(store,now+100);
  const one=projectWorkingMemory(store,now+100,undefined,{query:'上海的火车车票改签',attentionTokens:400});
  const two=projectWorkingMemory(store,now+100,undefined,{query:'上海的火车车票改签',attentionTokens:400});
  assert.ok(one.sourceIds.includes('source-1'));assert.deepEqual(two,one);assert.ok(one.omittedCount>0);assert.ok(one.selectedTokens<=400);
  assert.equal(one.selection.find(item=>item.sourceIds.includes('source-1'))!.reason,'relevant');
  recordWorkingMemorySelection(store,one,now+101);const selected=workingMemoryOverview(store,now+101).selectedTokens;
  projectWorkingMemory(store,now+102,undefined,{query:'街边树叶',attentionTokens:2000});
  assert.equal(workingMemoryOverview(store,now+102).selectedTokens,selected,'passive projection cannot replace the last real attention receipt');
  assert.equal(workingMemoryOverview(store,now+102).attention.selectedAt,now+101);
});

test('required current input survives narrow attention and support is charged before optional history',t=>{
  const store=fixture(t);fill(store,10);const input=readMessage(store,'protected',30,'这是需要完整理解的当前问题。'.repeat(35),true);
  syncWorkingMemory(store,now+100);updateWorkingMemorySupport(store,[{id:'self_state',label:'当前状态',text:'仍然在意的事。'.repeat(25)}],now+101);
  const result=projectWorkingMemory(store,now+102,input,{attentionTokens:256});
  assert.ok(result.rawEntries.some(entry=>entry.sourceEventId===input));assert.ok(result.requiredOverflowTokens>0);
  assert.ok(result.selection.every(item=>item.reason==='current'||item.reason==='required'),'optional history must not amplify required overflow');
  assert.ok(result.selectedTokens>=workingMemoryOverview(store,now+102).protectedTokens);
  const dedup=projectWorkingMemory(store,now+102,input,{attentionTokens:256,excludeSourceIds:result.sourceIds});
  assert.equal(dedup.rawEntries.length,0,'current trigger can carry its one original outside the history projection');
});

test('latest actually known exchange survives support pressure and stays out of compaction',t=>{
  const store=fixture(t),incoming=readMessage(store,'last-known',1,'今天忙了一整天。',true);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(incoming);
  const sentText='先歇一会儿吧。';
  const outgoing=Number(store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES ('reply',0,'out',?,?,?)").run(sentText,now+3,incoming).lastInsertRowid);
  appendNovel(store,{id:'last-sent',sourceEventId:incoming,at:now+3,author:'character',kind:'speech',text:sentText,knownBy:['character','user'],sourceIds:[],details:{to:'user',disposition:'stored',messageId:outgoing}});
  for(let i=10;i<35;i++)experience(store,i);
  syncWorkingMemory(store,now+100);
  updateWorkingMemorySupport(store,[{id:'core_cognition',label:'已知认识',text:'最近正在投入的活动。'.repeat(100)}],now+100);
  const projection=projectWorkingMemory(store,now+100,undefined,{attentionTokens:256});
  assert.ok(projection.rawEntries.some(entry=>entry.sourceEventId===incoming&&entry.kind==='user_message'&&entry.text==='今天忙了一整天。'));
  assert.ok(projection.rawEntries.some(entry=>entry.id==='last-sent'));
  assert.ok(projection.requiredOverflowTokens>0);
  const capture=captureWorkingMemoryCompaction(store,now+100);
  assert.ok(capture?.items.length);
  assert.ok(capture!.items.every(item=>!item.sourceIds.includes('last-sent')&&item.entry?.sourceEventId!==incoming));
  readMessage(store,'new-unread',101,'这是还没打开的新消息。',false);
  syncWorkingMemory(store,now+200);
  assert.ok(projectWorkingMemory(store,now+200,undefined,{attentionTokens:256}).rawEntries.every(entry=>entry.sourceEventId!=='input-new-unread'));
});

test('age can request compaction far below model capacity and wait_user does not protect all later experiences',t=>{
  const store=fixture(t);snapshotWorkingMemoryBudget(store,now,{contextWindow:1_000_000});
  for(let index=1;index<=24;index++)experience(store,index,'先前在街上留意了一段普通变化。'.repeat(30),'perception',now-40*60_000+index);
  store.set('conversation_current_id','conversation-fixture');
  store.db.prepare('INSERT INTO conversation_episodes(id,root_event_id,status,updated_at,body) VALUES (?,?,?,?,?)')
    .run('conversation-fixture','event-1','wait_user',now,JSON.stringify({id:'conversation-fixture',rootEventId:'event-1',status:'wait_user',createdAt:now-60*60_000,updatedAt:now,openPoints:[],draft:''}));
  syncWorkingMemory(store,now);const overview=workingMemoryOverview(store,now);
  assert.ok(overview.materialUsedPercent<5);assert.equal(overview.compaction.requested,true);assert.ok(overview.compaction.reasons.includes('aged_material'));
  const capture=captureWorkingMemoryCompaction(store,now)!;assert.ok(capture);assert.ok(capture.items.some(item=>item.sourceIds.includes('source-1')));
});

test('leaving old active attention preserves evidence and coverage without resurrection on sync',t=>{
  const store=fixture(t);experience(store,1,'三天前一阵普通的风。','perception',now-3*86_400_000);
  for(let index=2;index<=12;index++)experience(store,index,'今天实际感知到的事情。');
  syncWorkingMemory(store,now+100);assert.ok(resolveFullMemoryEvidence(store,'source-1',now+100));
  assert.equal(workingMemoryOverview(store,now+100).counts.inactive,1);assert.ok(!projectWorkingMemory(store,now+100).sourceIds.includes('source-1'));
  syncWorkingMemory(store,now+200);assert.equal(workingMemoryOverview(store,now+200).counts.inactive,1);
  assert.equal((store.db.prepare("SELECT reason FROM working_memory_lifecycle WHERE reason='left_active_attention'").get() as any).reason,'left_active_attention');
});

test('recall-only access retires automatic workspace summaries while explicit source retrieval stays available',t=>{
  const store=fixture(t);fill(store);const captured=captureWorkingMemoryCompaction(store,now+100)!;
  const outcome=commitWorkingMemoryCompaction(store,captured,'已经归纳的旧经历。',now+101);assert.equal(outcome.committed,true);
  store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)')
    .run('quiet','recall_only',JSON.stringify([captured.items[0]!.sourceIds[0]]),'暂时不自动想起',now+102,1);
  assert.ok(!workingMemoryOverview(store,now+103,true).items!.some(item=>item.id===outcome.briefId));
  syncWorkingMemory(store,now+104);assert.ok(workingMemoryOverview(store,now+104).counts.inactive>=1);
  assert.ok(resolveFullMemoryEvidence(store,captured.items[0]!.sourceIds[0]!,now+104));
});

test('attention highlighting records only final fitted supports and expires when current material changes',t=>{
  const store=fixture(t);experience(store,1,'这次真正关注的原话。');syncWorkingMemory(store,now+1);
  updateWorkingMemorySupport(store,[{id:'long_term_memory',label:'长期记忆',text:'完整资料'.repeat(100)}],now+2);
  const projection=projectWorkingMemory(store,now+3);
  recordWorkingMemorySelection(store,{...projection,selection:[]},now+4,{supports:[{id:'long_term_memory',text:'完整资料'}]});
  let overview=workingMemoryOverview(store,now+4);assert.equal(overview.selectedTokens,4);assert.equal(overview.attention.selectedAt,now+4);
  recordWorkingMemorySelection(store,{...projection,selection:[]},now+5,{supports:[{id:'long_term_memory',text:'完整资料'}]});
  assert.equal(workingMemoryOverview(store,now+5).attention.selectedAt,now+5);
  updateWorkingMemorySupport(store,[{id:'long_term_memory',label:'长期记忆',text:'已经更正的另一段资料。'}],now+6);
  overview=workingMemoryOverview(store,now+6);assert.equal(overview.selectedTokens,0);assert.equal(overview.attention.selectedAt,now+5);
});
