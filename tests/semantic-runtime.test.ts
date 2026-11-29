import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Store} from '../src/store.ts';
import {loadPersona} from '../src/domain.ts';
import {appendNovel,narrativeMind} from '../src/narrative-store.ts';
import {selectMemories,queryMemories,suppressMemory,visibleMemoryItems,buildMemoryConsolidationContext,commitMemoryConsolidation} from '../src/memory-store.ts';
import {memorySemanticObject,readSemanticLinks,writeSemanticLink,markSemanticDirty,semanticDiagnostics,saveSemanticCalls} from '../src/semantic-store.ts';
import {collectSemanticObjects,queueSemanticJobs,SemanticWorker,prepareSemanticEvidence,semanticCandidates} from '../src/semantic-runtime.ts';
import {jevConfig,JevError,type JudgmentBatch,type JudgmentResult} from '../src/jev.ts';
import {buildIntentionContext,projectIntentionText} from '../src/narrative-intentions.ts';
import {Kernel} from '../src/kernel.ts';
import {migrateNarrative} from '../src/narrative-runtime.ts';
import {validateCharacterTurn} from '../src/character-narrative.ts';
import type {MemoryItem} from '../src/memory-types.ts';
const NOW=Date.parse('2026-09-20T10:00:00+08:00');
const config=jevConfig({SSAI_JEV_MODE:'prefer',SSAI_JEV_INTENTIONS:'off',SSAI_JEV_EVIDENCE:'off'});
const persona=await loadPersona(resolve('characters/linche.json'));
function result(batch:JudgmentBatch,choice='complementary',confidence=.99):JudgmentResult{return{provider:'jev',model:'jev-1.13.0',durationMs:5,answers:Object.fromEntries(Object.entries(batch.questions).map(([id,q])=>[id,{type:'choice',choice,confidence,probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k===choice?1:0]))}]))};}
async function fixture(t:any){const dir=await mkdtemp(join(tmpdir(),'ssai-semantic-'));let store=new Store(dir);store.set('config',{id:'fixture',provider:'demo'});store.set('persona',persona);store.set('state',{version:5,updatedAt:NOW,emotion:persona.initialEmotion,relationship:{trust:.3,familiarity:.2,affinity:.3},goals:[]});t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});return{dir,get store(){return store;},restart(){store.close();store=new Store(dir);}};}
function memory(store:Store,key:string,content:string,now=NOW,sourceText=content){
 const source=appendNovel(store,{id:`source:${key}`,sourceEventId:`e:${key}`,at:now,author:'character',kind:'psychology',knownBy:['character'],sourceIds:[],text:sourceText});
 const m:MemoryItem={id:key,key,content,sourceIds:[source.id],kind:'experience',layer:'long',reason:'隔离测试',confidence:.99,core:false,topic:key,retention:'stable',validUntil:null,occurredAt:now,createdAt:now,updatedAt:now,revision:1,status:'active',ownerSet:false};
 store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(key,key,m.layer,m.status,0,null,m.retention,now,JSON.stringify(m));return m;
}
function objects(store:Store,now=NOW){return visibleMemoryItems(store,now).map(m=>memorySemanticObject(m,store,now));}
function allowReads(t:any){const before=process.env.SSAI_JEV_MODE;process.env.SSAI_JEV_MODE='prefer';t.after(()=>{if(before===undefined)delete process.env.SSAI_JEV_MODE;else process.env.SSAI_JEV_MODE=before;});}
function defer<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>resolve=r);return{promise,resolve};}

test('dirty changes coalesce for 10s, cap at 32 changed objects, persist and avoid tick-by-tick rework',async t=>{
 const f=await fixture(t);for(let i=0;i<40;i++)memory(f.store,`m${i}`,`不同经历 ${i}`);
 queueSemanticJobs(f.store,config,NOW);queueSemanticJobs(f.store,config,NOW+9999);assert.equal(f.store.db.prepare('SELECT count(*) n FROM semantic_jobs').get()!.n,0);
 queueSemanticJobs(f.store,config,NOW+10000);assert.equal(f.store.db.prepare('SELECT count(*) n FROM semantic_jobs').get()!.n,32);
 queueSemanticJobs(f.store,config,NOW+10001);assert.equal(f.store.db.prepare('SELECT count(*) n FROM semantic_jobs').get()!.n,40);
 f.restart();queueSemanticJobs(f.store,config,NOW+20000);assert.equal(f.store.db.prepare('SELECT count(*) n FROM semantic_jobs').get()!.n,40);assert.ok(semanticCandidates(objects(f.store)[0],objects(f.store)).length<=6);
});
test('semantic object collection never creates evidence indexes; background scheduling owns index writes',async t=>{
 const f=await fixture(t);memory(f.store,'fresh','新的亲历事件');
 assert.equal(f.store.db.prepare('SELECT 1 FROM memory_evidence_index WHERE id=?').get('source:fresh'),undefined);
 const before=f.store.db.prepare('SELECT total_changes() n').get();
 collectSemanticObjects(f.store,NOW);semanticDiagnostics(f.store,NOW);
 assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
 queueSemanticJobs(f.store,config,NOW);queueSemanticJobs(f.store,config,NOW+10000);
 assert.ok(f.store.db.prepare('SELECT 1 FROM memory_evidence_index WHERE id=?').get('source:fresh'));
 assert.ok(collectSemanticObjects(f.store,NOW+10000).evidence.some(source=>source.id==='experience:source:fresh'));
});
test('worker persists judgments once, leaves role state and memory text unchanged, survives restart',async t=>{
 const f=await fixture(t);memory(f.store,'dinner','打算晚上选家餐厅');memory(f.store,'preference','用户不食荤腥');let calls=0,now=NOW;
 const judge={judge:async(b:JudgmentBatch)=>{calls++;return result(b,'constraint');}};const worker=new SemanticWorker(config,judge),state=f.store.state,bodies=f.store.db.prepare('SELECT body FROM memory_items').all();
 await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);now+=10000;await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);
 assert.equal(calls,1);assert.equal(readSemanticLinks(f.store,'memory_index',objects(f.store),{enabled:true,now}).length,2);assert.deepEqual(f.store.state,state);assert.deepEqual(f.store.db.prepare('SELECT body FROM memory_items').all(),bodies);
 f.restart();await new SemanticWorker(config,judge).tick(f.store,()=>now+10000,()=>undefined,()=>false,()=>false);assert.equal(calls,1);assert.equal(semanticDiagnostics(f.store,now).counts.find((c:any)=>c.provider==='jev').count,1);
});
test('local recall expands zero-overlap memory with constraints and conflicts, never reuses previous topic scores',async t=>{
 allowReads(t);const f=await fixture(t);memory(f.store,'dinner','晚餐选店');memory(f.store,'vegetarian','用户不食荤腥');memory(f.store,'secret','这件事只能我们知道');memory(f.store,'post','准备公开发帖');
 const m=objects(f.store);for(const [a,b,relation]of [[0,1,'constraint'],[2,3,'conflict']] as const){const byKey=(key:string)=>m.find(x=>x.id===`memory:${key}`)!;const pairs=a===0?['dinner','vegetarian']:['secret','post'];writeSemanticLink(f.store,'memory_index',{subject:byKey(pairs[0]),target:byKey(pairs[1])},{choice:relation,confidence:.99},'jev','jev-1.13.0',NOW);}
 assert.ok(selectMemories(f.store,'晚餐选店',NOW).long.some(m=>m.key==='vegetarian'));assert.ok(queryMemories(f.store,NOW,{query:'晚餐选店'}).items.some(m=>m.key==='vegetarian'));assert.equal(queryMemories(f.store,NOW,{query:'火星探测器'}).items.length,0);assert.ok(selectMemories(f.store,'公开发帖',NOW).long.some(m=>m.key==='secret'));
 assert.equal(selectMemories(f.store,'火星探测器',NOW).long.length,0);process.env.SSAI_JEV_MEMORY_INDEX='off';t.after(()=>delete process.env.SSAI_JEV_MEMORY_INDEX);assert.ok(!selectMemories(f.store,'晚餐选店',NOW).long.some(m=>m.key==='vegetarian'));
});
test('source changes, forgetting, owner corrections and cutoffs invalidate persisted associations immediately',async t=>{
 const f=await fixture(t);memory(f.store,'a','晚餐选店');memory(f.store,'b','不食荤腥');let [a,b]=objects(f.store);writeSemanticLink(f.store,'memory_index',{subject:a,target:b},{choice:'constraint',confidence:1},'jev','jev-1.13.0',NOW);
 f.store.db.exec('DROP TRIGGER novel_no_update'); /* isolated corruption fixture, production remains append-only */ const raw=JSON.parse(String(f.store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get('source:a')!.body));raw.text='原始来源已改';f.store.db.prepare('UPDATE narrative_entries SET body=? WHERE id=?').run(JSON.stringify(raw),'source:a');assert.equal(readSemanticLinks(f.store,'memory_index',objects(f.store),{enabled:true,now:NOW}).length,0);
 [a,b]=objects(f.store);writeSemanticLink(f.store,'memory_index',{subject:a,target:b},{choice:'constraint',confidence:1},'jev','jev-1.13.0',NOW);suppressMemory(f.store,'b',null,NOW+1);assert.equal(readSemanticLinks(f.store,'memory_index',objects(f.store,NOW+1),{enabled:true,now:NOW+1}).length,0);
 f.store.set('narrative_context_cutoff',1000);assert.equal(objects(f.store,NOW+1).length,0);
});
test('returning old work after a revision or pause cannot publish links',async t=>{
 for(const change of ['revision','pause','source']){const f=await fixture(t);memory(f.store,'a','甲');memory(f.store,'b','乙');let now=NOW;const pending=defer<JudgmentResult>(),entered=defer<JudgmentBatch>();const worker=new SemanticWorker(config,{judge:async b=>{entered.resolve(b);return pending.promise;}});
 await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);now+=10000;const running=worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);const batch=await entered.promise;
 if(change==='revision')suppressMemory(f.store,'b','修订后的内容',now);if(change==='pause')f.store.set('config',{...f.store.config,paused:true});if(change==='source'){f.store.db.exec('DROP TRIGGER novel_no_update');const raw=JSON.parse(String(f.store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get('source:b')!.body));raw.knownBy=[];f.store.db.prepare('UPDATE narrative_entries SET body=? WHERE id=?').run(JSON.stringify(raw),'source:b');}
 pending.resolve(result(batch));await running;assert.equal(f.store.db.prepare('SELECT count(*) n FROM semantic_links').get()!.n,0);assert.ok(f.store.db.prepare("SELECT 1 FROM semantic_jobs WHERE status=?").get(change==='pause'?'pending':'stale'));if(change==='pause'){f.store.set('config',{...f.store.config,paused:false});now+=10000;await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);assert.equal(f.store.db.prepare('SELECT count(*) n FROM semantic_links').get()!.n,2);}}
});
test('independent uncertain pairs retain confident links without purchasing an auxiliary LLM',async t=>{
 const f=await fixture(t);memory(f.store,'a','甲');memory(f.store,'b','乙');let now=NOW,jev=0,llm=0;
 const worker=new SemanticWorker(config,{judge:async batch=>{jev++;const value=result(batch);value.answers.pair_0={...value.answers.pair_0,confidence:.51};return value;}});
 const tick=()=>worker.tick(f.store,()=>now,()=>({judge:async b=>{llm++;return result(b);}}),()=>false,()=>false);
 await tick();now+=10000;await tick();assert.equal(jev,1);assert.equal(llm,0);
 const all=readSemanticLinks(f.store,'memory_index',objects(f.store),{enabled:true,now,includeUncertain:true});
 assert.equal(all.length,2);assert.equal(all.filter(l=>l.relation==='uncertain').length,1);assert.equal(readSemanticLinks(f.store,'memory_index',objects(f.store),{enabled:true,now}).length,1);
 markSemanticDirty(f.store,now);now+=10000;await tick();assert.equal(jev,1,'unchanged unknown evidence is not recharged');
 f.restart();await new SemanticWorker(config,{judge:async()=>{throw Error('must use cached results');}}).tick(f.store,()=>now+10000,()=>undefined,()=>false,()=>false);
 assert.equal(llm,0);
});
test('new candidates do not recharge resolved or uncertain pairs at unchanged source versions',async t=>{
 const f=await fixture(t);memory(f.store,'a','甲');memory(f.store,'b','乙');let now=NOW;
 const batches:JudgmentBatch[]=[];const worker=new SemanticWorker(config,{judge:async batch=>{batches.push(batch);return result(batch,'uncertain',.99);}});
 const tick=()=>worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);
 await tick();now+=10000;await tick();assert.equal(batches.length,1);
 memory(f.store,'c','丙',now+1);now+=10001;await tick();assert.equal(batches.length,2);
 const pairs=(batches[1].state as {pairs:Array<{subject:{id:string};target:{id:string}}>}).pairs;
 assert.equal(pairs.length,4);assert.ok(pairs.every(pair=>pair.subject.id==='memory:c'||pair.target.id==='memory:c'));
 suppressMemory(f.store,'a','甲的新理解',now+1);now+=10001;await tick();
 const refreshed=(batches[2].state as {pairs:Array<{subject:{id:string};target:{id:string}}>}).pairs;
 assert.ok(refreshed.length>0);assert.ok(refreshed.every(pair=>pair.subject.id==='memory:a'||pair.target.id==='memory:a'));
});
test('transport failures retain backoff; restart recovers running work and newest version replaces stale pending work',async t=>{
 const f=await fixture(t);memory(f.store,'a','甲');memory(f.store,'b','乙');let now=NOW,calls=0;
 const worker=new SemanticWorker(config,{judge:async()=>{calls++;throw new JevError('network');}}),fallback={judge:async()=>{throw Error('safe synthetic failure');}};
 await worker.tick(f.store,()=>now,()=>fallback,()=>false,()=>false);now+=10000;await worker.tick(f.store,()=>now,()=>fallback,()=>false,()=>false);const job=f.store.db.prepare('SELECT * FROM semantic_jobs LIMIT 1').get()!;assert.equal(job.status,'pending');assert.ok(Number(job.due_at)>now);
 await worker.tick(f.store,()=>now+1000,()=>fallback,()=>false,()=>false);assert.equal(calls,1);
 f.store.db.prepare("UPDATE semantic_jobs SET status='running'").run();f.restart();const recovered=new SemanticWorker(config,{judge:async b=>result(b)});await recovered.tick(f.store,()=>now+2000,()=>undefined,()=>false,()=>false);assert.equal(f.store.db.prepare("SELECT count(*) n FROM semantic_jobs WHERE status='running'").get()!.n,0);
 suppressMemory(f.store,'b','新的乙',now+3000);queueSemanticJobs(f.store,config,now+13000);assert.ok(f.store.db.prepare("SELECT count(*) n FROM semantic_jobs WHERE status='pending'").get()!.n);
});
test('restart and changing unrelated candidates cannot buy a fourth attempt for the same source pair',async t=>{
 const f=await fixture(t);memory(f.store,'a','甲');memory(f.store,'b','乙');let now=NOW,calls=0;
 queueSemanticJobs(f.store,config,now);now+=10000;queueSemanticJobs(f.store,config,now);
 f.store.db.prepare("UPDATE semantic_jobs SET status='running',attempts=3").run();f.restart();
 const batches:JudgmentBatch[]=[];
 const worker=new SemanticWorker(config,{judge:async batch=>{calls++;batches.push(batch);return result(batch);}});
 const tick=()=>worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);
 await tick();assert.equal(calls,0);assert.equal(f.store.db.prepare("SELECT count(*) n FROM semantic_jobs WHERE status='skipped'").get()!.n,2);
 memory(f.store,'c','丙',now+1);now+=10001;await tick();assert.equal(calls,1);
 const pairs=(batches[0].state as {pairs:Array<{subject:{id:string};target:{id:string}}>}).pairs;
 assert.equal(pairs.length,4);assert.ok(pairs.every(pair=>pair.subject.id==='memory:c'||pair.target.id==='memory:c'));
 suppressMemory(f.store,'a','新的甲',now+1);now+=10001;await tick();assert.equal(calls,2,'a genuinely new source version gets a new budget');
 const refreshed=(batches[1].state as {pairs:Array<{subject:{id:string};target:{id:string}}>}).pairs;
 assert.ok(refreshed.some(pair=>pair.subject.id==='memory:a'&&pair.target.id==='memory:b'));
});
for(const stage of ['jev'])test(`slow background ${stage} does not block chat, three-minute reminder or tool receipt`,async t=>{
 const root=await mkdtemp(join(tmpdir(),'ssai-jev-concurrency-')),kernel=new Kernel(root);t.after(async()=>{kernel.close();await rm(root,{recursive:true,force:true});});await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
 const store=kernel.store('alice');migrateNarrative(store,kernel.now(store));store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();let now=kernel.now(store);store.set('next_wake_at',now+7200000);store.set('next_narrative_at',now+7200000);memory(store,'a','甲',now);memory(store,'b','乙',now);
 const pending=defer<JudgmentResult>(),entered=defer<JudgmentBatch>(),waiting={judge:async (b:JudgmentBatch)=>{entered.resolve(b);return pending.promise;}},worker=new SemanticWorker(config,stage==='jev'?waiting:{judge:async()=>{throw new JevError('timeout');}});await worker.tick(store,()=>now,()=>stage==='llm'?waiting:undefined,()=>false,()=>false);now+=10000;const work=worker.tick(store,()=>now,()=>stage==='llm'?waiting:undefined,()=>false,()=>false);const batch=await entered.promise;
 let turns=0;kernel.narrativeProviders.set('alice',{narrate:async()=>({decision:{summary:'平静',paragraphs:[],cast:[],continuity:'家中',nextEventMinutes:120}}),perceive:async()=>({decision:{summary:'无',observations:[]}}),decideCharacter:async c=>validateCharacterTurn({psychology:{text:'记好提醒，记录笔记'},speech:[{to:'user',text:'好的，记下了。'}],actions:turns++===0?[{kind:'reminder',action:'schedule',reason:'用户要求',deliveryText:'三分钟到了。'},{kind:'tool',tool:'write_note',args:{path:'test.md',content:'测试笔记'}}]:[],nextWakeMinutes:120},c)});
 await kernel.dispatch('send',{id:'alice',text:'3分钟后提醒我，并写下笔记'});await kernel.tickInstance('alice');await kernel.tickInstance('alice');
 assert.ok(store.messages().some(m=>m.direction==='out'&&m.text.includes('记下')));assert.ok(store.db.prepare("SELECT 1 FROM actions WHERE status='succeeded'").get());
 await kernel.dispatch('advance',{id:'alice',minutes:3});await kernel.tickReminders();assert.equal(store.db.prepare('SELECT status FROM reminders LIMIT 1').get()!.status,'delivered');
 pending.resolve(result(batch));await work;
});
test('background worker global concurrency one includes evidence preparation',async t=>{
 const a=await fixture(t),b=await fixture(t);for(const f of [a,b]){memory(f.store,'a','甲');memory(f.store,'b','乙');}let now=NOW,calls=0;const pending=defer<JudgmentResult>(),entered=defer<JudgmentBatch>();const worker=new SemanticWorker(config,{judge:async batch=>{calls++;entered.resolve(batch);return pending.promise;}});
 await worker.tick(a.store,()=>now,()=>undefined,()=>false,()=>false);now+=10000;const task=worker.tick(a.store,()=>now,()=>undefined,()=>false,()=>false);const batch=await entered.promise;
 await worker.tick(b.store,()=>now,()=>undefined,()=>false,()=>false);const context=buildMemoryConsolidationContext(b.store,now)!;assert.deepEqual(await worker.prepareEvidence(b.store,context,()=>false),[]);assert.equal(calls,1);pending.resolve(result(batch));await task;
});
test('evidence preparation is cache-only, preserves the batch, and enriches after independent background work',async t=>{
 const f=await fixture(t),evidenceConfig={...config,features:{...config.features,evidence:true,memory_index:false}};memory(f.store,'old','饮食边界');
 const original=buildMemoryConsolidationContext(f.store,NOW)!;commitMemoryConsolidation(f.store,original,{summary:'保留既有记忆',changes:[]},'first',NOW);
 appendNovel(f.store,{id:'new',sourceEventId:'new',at:NOW+1,author:'character',kind:'psychology',text:'晚餐要选一家餐厅',knownBy:['character'],sourceIds:[]});
 const context=buildMemoryConsolidationContext(f.store,NOW+2)!,before=structuredClone(context);let calls=0;
 const judge={judge:async(b:JudgmentBatch)=>{calls++;return result(b,'constraint');}};
 assert.deepEqual(await prepareSemanticEvidence(f.store,context,judge,evidenceConfig,()=>false),[]);assert.equal(calls,0);assert.deepEqual(context,before);
 const worker=new SemanticWorker(evidenceConfig,judge);let now=NOW+2;await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);now+=10000;await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);assert.equal(calls,1);
 const enriched=buildMemoryConsolidationContext(f.store,now)!;enriched.memories=[];enriched.sourceEvidence=[];const evidence=structuredClone(enriched.evidence);
 await prepareSemanticEvidence(f.store,enriched,{judge:async()=>{throw Error('foreground cannot call Jev');}},evidenceConfig,()=>false);
 assert.deepEqual(enriched.evidence,evidence);assert.equal(enriched.semanticHints?.[0].memoryKey,'old');assert.ok(enriched.sourceEvidence?.some(e=>e.id==='source:old'));
 f.store.db.exec('DELETE FROM semantic_links');const missing=buildMemoryConsolidationContext(f.store,now)!,snapshot=structuredClone(missing);await worker.prepareEvidence(f.store,missing,()=>false);assert.deepEqual(missing,snapshot);assert.equal(calls,1);
});
test('semantic intention matches old paraphrase without renewing date; different plans and new text do not inherit it',async t=>{
 allowReads(t);const f=await fixture(t),old=NOW-7*86400000;
 appendNovel(f.store,{id:'appointment',sourceEventId:'appointment',at:old,author:'perception',kind:'perception',text:'店长说：明天上午我们一起核对印刷颜色。',knownBy:['character'],sourceIds:[]});
 f.store.set('narrative_intention_records_v1',[{id:'intention:old',text:'核对印刷颜色',kind:'external_commitment',sourceIds:['appointment'],originalAt:old,createdAt:old,lastMentionedAt:old,aliases:[],cutoff:0,runId:'captured'}]);
 const mind={...narrativeMind(f.store,NOW),focus:'明早去看看样张',intentions:['明早去看看样张'],updatedAt:NOW,confirmedAt:{focus:NOW,intentions:NOW,location:NOW}};f.store.set('narrative_mind',mind);
 const items=collectSemanticObjects(f.store,NOW),subject=items.statements.find(s=>s.id==='statement:focus')!,target=items.intentions.find(o=>o.id==='intention:old')!;
 writeSemanticLink(f.store,'intentions',{subject,target},{choice:'same',confidence:.99},'jev','jev-1.13.0',NOW);let ctx=buildIntentionContext(f.store,NOW,mind,[]);assert.equal(ctx.unverifiedCommitments[0].localDate,'2026-09-14');assert.match(projectIntentionText(mind.focus,ctx),/2026-09-14/);assert.equal(ctx.confirmedCommitments.length,0);
 writeSemanticLink(f.store,'intentions',{subject,target},{choice:'different',confidence:.99},'jev','jev-1.13.0',NOW);ctx=buildIntentionContext(f.store,NOW,mind,[]);assert.equal(projectIntentionText(mind.focus,ctx),mind.focus);
 const changed={...mind,focus:'后天去参观全新的样张展示',intentions:[]};assert.equal(buildIntentionContext(f.store,NOW,changed,[]).semanticLinks?.length,0);
});
test('malformed background responses are bounded retries and never create partial evidence links',async t=>{
 for(const malformed of ['unknown-choice','missing-answer']){
  const f=await fixture(t);memory(f.store,'old','饮食边界');memory(f.store,'new','晚餐要选一家餐厅');let now=NOW,calls=0;
  const evidenceConfig={...config,features:{...config.features,evidence:true,memory_index:false}};
  const worker=new SemanticWorker(evidenceConfig,{judge:async batch=>{
   calls++;const invalid=result(batch,'constraint');if(malformed==='unknown-choice')invalid.answers.pair_0.choice='invented_relation';else delete invalid.answers.pair_1;return invalid;
  }});
  await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);now+=10000;
  for(let i=0;i<4;i++){await worker.tick(f.store,()=>now,()=>undefined,()=>false,()=>false);now+=3600000;}
  assert.equal(calls,3,'transport/schema failures have a finite retry budget');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM semantic_links').get()!.n,0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM semantic_jobs WHERE status='pending'").get()!.n,0);
  const context=buildMemoryConsolidationContext(f.store,now)!,before=structuredClone(context);await worker.prepareEvidence(f.store,context,()=>false);assert.deepEqual(context,before);
 }
});
test('diagnostic counts exclude local decisions and skipped calls',async t=>{
 const f=await fixture(t);saveSemanticCalls(f.store,'perception',[{provider:'local',status:'completed',durationMs:0},{provider:'jev',status:'skipped',durationMs:0},{provider:'jev',status:'failed',durationMs:1},{provider:'llm',status:'completed',durationMs:2}],NOW);
 const counts=semanticDiagnostics(f.store,NOW).counts;assert.equal(counts.length,2);assert.ok(counts.every((c:any)=>c.count===1));
});
