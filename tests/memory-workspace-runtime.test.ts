import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { syncWorkingMemory, captureWorkingMemoryCompaction, isWorkingMemoryCaptureCurrent, workingMemoryOverview } from '../src/working-memory.ts';
import { runMemoryMaintenance } from '../src/memory-runtime.ts';
import { buildMemoryConsolidationContext, commitMemoryConsolidation, listMemoryItems } from '../src/memory-store.ts';
import { memoryCallsToday } from '../src/memory-research.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { DemoMemoryProvider } from '../src/providers/demo-memory.ts';
import type { MemoryConsolidationContext, MemoryConsolidationResult, MemoryProvider } from '../src/memory-types.ts';

const NOW=Date.parse('2026-09-22T06:00:00Z'),MINUTE=60000;
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-workspace-worker-'));let store=new Store(dir);
  store.set('config',{id:'workspace-worker',provider:'demo',paused:false,clock:'test',testNow:NOW,lifeEngine:'narrative',lifeEnabled:true,maxDailyCalls:80,
    memoryConsolidation:{maxDailyCalls:12,minEvents:12,maxWaitMinutes:30}});
  store.set('persona',JSON.parse(readFileSync(new URL('../characters/linche.json',import.meta.url),'utf8')));
  store.set('state',{version:7,updatedAt:NOW,emotion:{valence:.1,arousal:.2,energy:.7},relationship:{trust:.3,familiarity:.2,affinity:.4},goals:[]});
  store.set('working_memory_budget_config',{modelId:'fixture',contextWindow:18000,maxOutputTokens:1000,protocolTokens:500,incomingReserveTokens:500});
  syncWorkingMemory(store,NOW);
  t.after(()=>{try{store.close();}catch{}rmSync(dir,{recursive:true,force:true});});
  return{get store(){return store;},restart(){store.close();store=new Store(dir);store.recover(NOW+MINUTE);},dir};
}
function add(store:Store,id:string,at=NOW,text=`这是已经感知到的生活片段${id}。`+'风经过树梢，我继续沿路走。'.repeat(115)){
  const {eventId}=store.enqueue('observation',{text},id,at);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  appendNovel(store,{id:`novel-${id}`,at,sourceEventId:eventId,author:'character',kind:'psychology',text,knownBy:['character'],sourceIds:[]});
}
function fill(store:Store){for(let i=0;i<28;i++)add(store,`old-${i}`,NOW-100000+i);syncWorkingMemory(store,NOW);assert.ok(captureWorkingMemoryCompaction(store,NOW),'fixture crosses workspace high water');}
function result():MemoryConsolidationResult{return{decision:{summary:'合并已经感知的重复路边片段，保留当前未决情况。',changes:[],workspaceSummary:'早些时候沿路行走，注意到风和树影。没有新的外部承诺，尚未得到其他结果。'},usage:{inputTokens:200,outputTokens:50,model:'fixture-sonnet'}};}
function jobs(store:Store):any[]{return store.db.prepare('SELECT * FROM memory_jobs ORDER BY rowid').all() as any[];}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return{promise,resolve};}

test('awake high-water work compresses before normal memory, uses one existing allowance, and changes no character or durable-memory cursor',async t=>{
  const f=fixture(t);fill(f.store);const before=f.store.state;let calls=0,prepared=0,reviews=0;
  assert.equal(sleepSnapshot(f.store,NOW).stage,'awake');
  const provider:MemoryProvider={supportsMemoryResearch:true,consolidateMemory:async(context,research)=>{
    calls++;assert.equal(context.kind,'workspace');assert.equal(research,undefined,'no research calls outside the captured workspace');
    assert.equal(context.evidence.length,0);assert.equal(context.memories.length,0);return result();
  },reviewMemory:async()=>{reviews++;return result();}};
  await runMemoryMaintenance(f.store,provider,()=>NOW,()=>false,false,async()=>{prepared++;return[];});
  assert.equal(calls,1);assert.equal(prepared,0);assert.equal(reviews,0);assert.equal(memoryCallsToday(f.store,NOW),1);
  assert.equal(jobs(f.store)[0].status,'done');assert.equal(JSON.parse(jobs(f.store)[0].snapshot).kind,'workspace');
  const run=f.store.db.prepare("SELECT decision,status FROM runs WHERE purpose='memory'").get() as any;
  const receipt=JSON.parse(run.decision).workspaceReceipt;
  assert.equal(run.status,'completed');assert.ok(receipt.releasedBytes>0);assert.ok(receipt.afterBytes<receipt.beforeBytes);
  assert.deepEqual(f.store.state,before);assert.deepEqual(listMemoryItems(f.store),[]);
  assert.equal(f.store.get('memory_cursor'),undefined);assert.equal(f.store.get('memory_light_cursor'),undefined);
  assert.equal(sleepSnapshot(f.store,NOW).stage,'awake');
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM messages WHERE direction='out'").get()!.n,0);
});

test('new known experiences and candidate-memory revisions do not stale an in-flight workspace batch',async t=>{
  const f=fixture(t);fill(f.store);const begun=deferred<MemoryConsolidationContext>(),finish=deferred<MemoryConsolidationResult>();
  const work=runMemoryMaintenance(f.store,{consolidateMemory:async context=>{begun.resolve(context);return finish.promise;}},()=>NOW);
  const context=await begun.promise;
  add(f.store,'new-while-compressing',NOW,'这是压缩启动后才感知到的新情况，必须保留。');syncWorkingMemory(f.store,NOW);
  f.store.set('memory_revision',999);
  assert.equal(isWorkingMemoryCaptureCurrent(f.store,context.workspace!,NOW),true,'harmless appends are not global-revision conflicts');
  finish.resolve(result());await work;
  assert.equal(jobs(f.store)[0].status,'done');assert.equal(f.store.get('memory_revision'),999);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM narrative_entries WHERE id='novel-new-while-compressing'").get()!.n,1);
  assert.ok(workingMemoryOverview(f.store,NOW,true).items?.some(item=>item.text.includes('压缩启动后才感知到的新情况')),'newly acquired content remains active, not merely in the archive');
});

test('forgetting captured sources while the model runs discards the workspace response without covering raw items',async t=>{
  const f=fixture(t);fill(f.store);const begun=deferred<MemoryConsolidationContext>(),finish=deferred<MemoryConsolidationResult>();
  const work=runMemoryMaintenance(f.store,{consolidateMemory:async context=>{begun.resolve(context);return finish.promise;}},()=>NOW);
  const context=await begun.promise;
  f.store.set('narrative_context_cutoff',10000);
  assert.equal(isWorkingMemoryCaptureCurrent(f.store,context.workspace!,NOW),false);
  finish.resolve(result());await work;
  assert.equal(jobs(f.store)[0].status,'stale');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM working_memory_compactions').get()!.n,0);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM working_memory_items WHERE status='covered'").get()!.n,0);
});

test('failure keeps originals and retries the same captured batch after backoff without blocking ordinary light work',async t=>{
  const f=fixture(t);fill(f.store);let first:MemoryConsolidationContext|undefined;
  await runMemoryMaintenance(f.store,{consolidateMemory:async context=>{first=context;throw new Error('Bearer must-not-be-persisted');}},()=>NOW);
  assert.equal(jobs(f.store)[0].status,'failed');assert.equal(isWorkingMemoryCaptureCurrent(f.store,first!.workspace!,NOW),true);
  assert.doesNotMatch(jobs(f.store)[0].error,/must-not-be-persisted/);
  let ordinary=0;
  await runMemoryMaintenance(f.store,{consolidateMemory:async context=>{ordinary++;assert.equal(context.kind,undefined);return{decision:{summary:'未新增记忆。',changes:[]}};}},()=>NOW+1,()=>false,true);
  assert.equal(ordinary,1,'workspace retry delay does not block light maintenance');
  await runMemoryMaintenance(f.store,{consolidateMemory:async context=>{assert.deepEqual(context.workspace,first!.workspace);return result();}},()=>NOW+MINUTE);
  assert.equal(jobs(f.store)[0].status,'done');assert.equal(jobs(f.store)[0].attempts,2);
});

test('workspace runs after retired light allowance and deep work remains independent',async t=>{
  const f=fixture(t);f.store.set('config',{...f.store.config,memoryConsolidation:{maxDailyCalls:2}});fill(f.store);
  await runMemoryMaintenance(f.store,{consolidateMemory:async context=>{assert.equal(context.kind,'workspace');return result();}},()=>NOW);
  let calls=0;await runMemoryMaintenance(f.store,{consolidateMemory:async()=>{calls++;return result();}},()=>NOW+1,()=>false,true);
  assert.equal(calls,1);assert.equal(memoryCallsToday(f.store,NOW),2);
  commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'角色自己选择休息。'},'sleep','sleep',NOW);
  let deepAt=NOW;for(let m=1;m<180;m++){deepAt=NOW+m*MINUTE;if(sleepSnapshot(f.store,deepAt).stage==='deep')break;}
  assert.equal(sleepSnapshot(f.store,deepAt).stage,'deep');
  await runMemoryMaintenance(f.store,{consolidateMemory:async context=>{calls++;assert.equal(context.kind,undefined);assert.equal(context.tier,'deep');return{decision:{summary:'深睡巩固没有新增长期记忆。',changes:[]}};}},()=>deepAt,()=>false,true);
  assert.equal(calls,2);assert.equal(memoryCallsToday(f.store,deepAt),3);
});

test('shutdown recovery resumes a captured workspace job and does not advance ordinary memory cursors',async t=>{
  const f=fixture(t);fill(f.store);const begun=deferred<MemoryConsolidationContext>(),finish=deferred<MemoryConsolidationResult>();let closed=false;
  const work=runMemoryMaintenance(f.store,{consolidateMemory:async context=>{begun.resolve(context);return finish.promise;}},()=>NOW,()=>closed);
  const before=await begun.promise;closed=true;finish.resolve(result());await work;
  assert.equal(jobs(f.store)[0].status,'running');f.restart();
  await runMemoryMaintenance(f.store,{consolidateMemory:async context=>{assert.deepEqual(context.workspace,before.workspace);return result();}},()=>NOW+MINUTE);
  assert.equal(jobs(f.store)[0].status,'done');assert.equal(jobs(f.store)[0].attempts,2);
  assert.equal(f.store.get('memory_cursor'),undefined);assert.equal(f.store.get('memory_light_cursor'),undefined);
});

test('workspace summaries are rejected at the ordinary memory commit boundary and offline fixtures decline lossy compression',async t=>{
  const f=fixture(t);fill(f.store);const context=buildMemoryConsolidationContext(f.store,NOW,40,'light')!;
  assert.throws(()=>commitMemoryConsolidation(f.store,context,result().decision,'wrong-route',NOW),/Workspace/);
  await runMemoryMaintenance(f.store,new DemoMemoryProvider(),()=>NOW,()=>false,true);
  assert.ok(jobs(f.store).every(job=>JSON.parse(job.snapshot).kind!=='workspace'));
  assert.ok(captureWorkingMemoryCompaction(f.store,NOW),'demo never manufactures a replacement summary');
});
