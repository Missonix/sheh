import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { initializeMemoryStorage, migrateMemories, memoryEvidence, searchExperiences, readExperiences, buildMemoryConsolidationContext, commitMemoryConsolidation, ingestMemoryCandidates, listMemoryItems, selectMemories, suppressMemory, listMemoryRevisions, restoreMemoryRevision, recordMemoryContext, readMemoryContext, memorySnapshot, memoryOverview, isMemoryConsolidationContextCurrent } from '../src/memory-store.ts';
import type { MemoryConsolidationDecision, MemoryConsolidationContext } from '../src/memory-types.ts';
const NOW=Date.parse('2026-09-20T03:00:00Z'),DAY=86400000;
const persona=await loadPersona(new URL('../characters/linche.json',import.meta.url).pathname);
async function fixture(){const dir=await mkdtemp(join(tmpdir(),'ssai-memory-'));const store=new Store(dir);initializeMemoryStorage(store);store.set('config',{id:'memory_test'});store.set('persona',persona);store.set('state',{version:7,emotion:{valence:.1}});return{store,cleanup:async()=>{store.close();await rm(dir,{recursive:true,force:true});}};}
function input(store:Store,text:string,status='done',at=NOW,id=`event-${Math.random()}`){const eventId=store.enqueue('user_message',{text},id,at).eventId;store.db.prepare('UPDATE events SET status=? WHERE id=?').run(status,eventId);store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(eventId,text,at,eventId);return{eventId,entry:appendNovel(store,{id:`input:${eventId}`,at,sourceEventId:eventId,author:'user',kind:'user_message',text,knownBy:['character','user'],sourceIds:[]})};}
function experience(store:Store,id:string,text:string,at=NOW){return appendNovel(store,{id,at,sourceEventId:id,author:'character',kind:'psychology',text,knownBy:['character'],sourceIds:[]});}
function save(store:Store,ctx:MemoryConsolidationContext,changes:MemoryConsolidationDecision['changes'],id=`job-${Math.random()}`){const decision={summary:'整理真实经历，保留依据。',changes};return commitMemoryConsolidation(store,ctx,decision,id,ctx.now);}

test('evidence retrieval never leaks raw world, NPC mind, queued/later input, future entries or upstream IDs',async()=>{const f=await fixture();try{
  const done=input(f.store,'用户说喜欢摄影');const current=input(f.store,'当前输入','running');const later=input(f.store,'未来队列输入','pending');
  appendNovel(f.store,{id:'world',at:NOW,sourceEventId:'world-event',author:'narrator',kind:'world',text:'隐秘世界事实',knownBy:['character'],sourceIds:[]});
  appendNovel(f.store,{id:'private',at:NOW,sourceEventId:'world-event',author:'narrator',kind:'npc_thought',actorId:'npc_a',text:'NPC私密心理',knownBy:['npc_a'],sourceIds:[]});
  appendNovel(f.store,{id:'perception',at:NOW,sourceEventId:'sense',author:'perception',kind:'perception',text:'听到有人打招呼',knownBy:['character'],sourceIds:['world','private']});
  experience(f.store,'future','未来经历',NOW+1);
  experience(f.store,'psych','我感到轻松');
  const all=memoryEvidence(f.store,NOW);assert.deepEqual(new Set(all.map(value=>value.id)),new Set([done.entry.id,'perception','psych']));assert.ok(!JSON.stringify(all).includes('private'));assert.ok(!JSON.stringify(all).includes('隐秘'));
  const foreground=memoryEvidence(f.store,NOW,{ids:[done.entry.id,current.entry.id,later.entry.id],currentUserEventId:current.eventId});assert.equal(foreground.length,1,'currentUserEventId cannot grant awareness to an unread input');
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(current.eventId);assert.ok(memoryEvidence(f.store,NOW).some(value=>value.id===current.entry.id));
  f.store.set('narrative_context_cutoff',done.entry.seq);assert.equal(readExperiences(f.store,[done.entry.id],NOW).length,0);
}finally{await f.cleanup();}});

test('incremental cursor advances across private tail; pending and future records enter a later batch',async()=>{const f=await fixture();try{
  const pending=input(f.store,'晚点才会处理的输入','pending');experience(f.store,'earlier','我正在准备印刷');
  appendNovel(f.store,{id:'hidden-tail',at:NOW,sourceEventId:'hidden',author:'narrator',kind:'world',text:'角色不知道的幕后事件',knownBy:[],sourceIds:[]});experience(f.store,'future','明天发生',NOW+100);
  const first=buildMemoryConsolidationContext(f.store,NOW)!;assert.equal(first.evidence.length,1);assert.ok(first.throughSeq>first.evidence[0].seq);save(f.store,first,[]);assert.equal(buildMemoryConsolidationContext(f.store,NOW),null);
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(pending.eventId);const next=buildMemoryConsolidationContext(f.store,NOW+100)!;assert.deepEqual(new Set(next.evidence.map(value=>value.id)),new Set([pending.entry.id,'future']));
}finally{await f.cleanup();}});

test('legacy migration is conservative, idempotent, and preserves the old audit table',async()=>{const f=await fixture();try{
  const old=input(f.store,'排版文件写入完成', 'done',NOW-10*DAY);const recent=input(f.store,'最近开始准备摄影展','done',NOW-DAY);
  const insert=f.store.db.prepare('INSERT INTO memories(id,kind,key,content,confidence,source_event_id,created_at,owner_set) VALUES (?,?,?,?,?,?,?,?)');
  insert.run('a','experience','bytes','783字节',.9,old.eventId,NOW-10*DAY,0);insert.run('b','experience','recent','准备摄影展',.8,recent.eventId,NOW-DAY,0);insert.run('c','user_fact','owner','明确的边界',1,'owner',NOW,1);insert.run('d','impression','orphan','缺少证据的猜测',.8,'missing',NOW,0);
  migrateMemories(f.store,NOW);const initial=listMemoryItems(f.store);assert.equal(initial.find(value=>value.key==='bytes')?.layer,'archive');assert.equal(initial.find(value=>value.key==='recent')?.layer,'recent');assert.equal(initial.find(value=>value.key==='owner')?.layer,'long');assert.equal(initial.find(value=>value.key==='orphan')?.layer,'archive');
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM memories').get() as any).n,4);const before=listMemoryRevisions(f.store).length;migrateMemories(f.store,NOW+DAY);assert.equal(listMemoryRevisions(f.store).length,before);assert.equal(selectMemories(f.store,'完全无关的咖啡话题',NOW).long.length,1);
}finally{await f.cleanup();}});

test('consolidation is atomic, source-checked, idempotent and changes no character state',async()=>{const f=await fixture();try{
  const user=input(f.store,'我已经搬到杭州');experience(f.store,'observed','我今天在街边散步');const ctx=buildMemoryConsolidationContext(f.store,NOW)!;const state=f.store.state;
  const changes:MemoryConsolidationDecision['changes']=[{operation:'upsert',key:'city',content:'用户说自己现在住杭州。',kind:'user_fact',layer:'long',reason:'明确的当前生活事实',sourceIds:[user.entry.id],confidence:1,retention:'stable'}];const decision={summary:'保留用户明确自述。',changes};
  const first=commitMemoryConsolidation(f.store,ctx,decision,'same-job',NOW);assert.deepEqual(commitMemoryConsolidation(f.store,ctx,decision,'same-job',NOW+1),first);assert.equal(listMemoryRevisions(f.store).length,1);assert.deepEqual(f.store.state,state);
  assert.throws(()=>commitMemoryConsolidation(f.store,ctx,{...decision,changes:[]},'same-job',NOW),/different content/);
  experience(f.store,'next','今天继续散步');const newer=buildMemoryConsolidationContext(f.store,NOW)!;assert.throws(()=>save(f.store,newer,[{...changes[0],key:'valid-copy'},{...changes[0],key:'private-copy',sourceIds:['missing']}]),/source/);assert.equal(listMemoryItems(f.store).length,1);assert.equal(f.store.get('memory_cursor'),first.throughSeq);
  assert.throws(()=>save(f.store,newer,[{...changes[0],key:'bad-fact',sourceIds:['next']}]),/User facts/);
}finally{await f.cleanup();}});

test('owner correction and suppression invalidate captured work and prevent alias retrieval resurrection',async()=>{const f=await fixture();try{
  const user=input(f.store,'我在杭州');save(f.store,buildMemoryConsolidationContext(f.store,NOW)!,[{operation:'upsert',key:'city',content:'用户住杭州',kind:'user_fact',layer:'long',reason:'用户明确告知',sourceIds:[user.entry.id],confidence:1}]);
  experience(f.store,'new','新的生活');const stale=buildMemoryConsolidationContext(f.store,NOW)!;suppressMemory(f.store,'city','用户现在住上海',NOW+1);assert.equal(isMemoryConsolidationContextCurrent(f.store,stale),false);assert.throws(()=>save(f.store,stale,[]),/stale/);
  assert.equal(readExperiences(f.store,[user.entry.id,`event:${user.eventId}`],NOW+1).length,0);assert.equal(searchExperiences(f.store,'杭州',NOW+1).length,0);
  assert.equal(selectMemories(f.store,'杭州',NOW+1).long[0].content,'用户现在住上海');const current=buildMemoryConsolidationContext(f.store,NOW+1)!;assert.throws(()=>save(f.store,current,[{operation:'upsert',key:'city',content:'错误覆盖',reason:'有新想法',sourceIds:['new']}]),/Owner/);
  suppressMemory(f.store,'city',null,NOW+2);assert.equal(selectMemories(f.store,'上海',NOW+2).long.length,0);assert.throws(()=>restoreMemoryRevision(f.store,'city',1,NOW+3),/cannot be restored/);
}finally{await f.cleanup();}});

test('recent memory expires, unfinished topics persist, old relevant details are index-only, unrelated recall stays empty',async()=>{const f=await fixture();try{
  const a=experience(f.store,'print','印刷厂的纸张检查'),b=experience(f.store,'ongoing','还没有完成摄影展准备'),c=experience(f.store,'historic','那次市集备用方案的细节');
  save(f.store,buildMemoryConsolidationContext(f.store,NOW)!,[
    {operation:'upsert',key:'print',content:a.text,reason:'暂时使用',sourceIds:[a.id],layer:'recent',retention:'dated'},
    {operation:'upsert',key:'exhibition',content:b.text,reason:'还没有结束',sourceIds:[b.id],layer:'recent',retention:'ongoing'},
    {operation:'upsert',key:'market',content:c.text,reason:'细节保留备查',sourceIds:[c.id],layer:'archive',retention:'dated'},
  ]);
  const selected=selectMemories(f.store,'上次印刷厂检查纸张',NOW+8*DAY);assert.ok(!selected.recent.some(value=>value.key==='print'));assert.ok(selected.recent.some(value=>value.key==='exhibition'));assert.ok(selected.index.some(value=>value.key==='print'));assert.equal(selectMemories(f.store,'完全无关的咖啡天气',NOW+8*DAY).index.length,0);
  assert.equal((memoryOverview(f.store,NOW+8*DAY) as any).counts.archive,2);
}finally{await f.cleanup();}});

test('historical retrieval crosses pagination, filters time before ranking and respects instance isolation',async()=>{const f=await fixture(),other=await fixture();try{
  experience(f.store,'target','市集印刷延期后，联系另一家店做了样张。',NOW-20*DAY);for(let i=0;i<130;i++)experience(f.store,`new-${i}`,'市集印刷的其他近期进展',NOW-i);
  assert.equal(searchExperiences(f.store,'市集印刷',NOW,{to:NOW-DAY})[0].id,'target');assert.equal(readExperiences(f.store,['target'],NOW)[0].text,'市集印刷延期后，联系另一家店做了样张。');assert.equal(searchExperiences(other.store,'市集印刷',NOW).length,0);
}finally{await f.cleanup();await other.cleanup();}});

test('memory revisions permit individual restore without resetting history; prompt snapshots are actual immutable input',async()=>{const f=await fixture();try{
  experience(f.store,'one','准备摄影展');save(f.store,buildMemoryConsolidationContext(f.store,NOW)!,[{operation:'upsert',key:'exhibition',content:'准备摄影展',reason:'近期安排',sourceIds:['one'],layer:'recent'}]);const first=listMemoryItems(f.store)[0].revision;
  experience(f.store,'two','摄影展准备结束');save(f.store,buildMemoryConsolidationContext(f.store,NOW)!,[{operation:'upsert',key:'exhibition',content:'摄影展已经准备完毕',reason:'更新实际进展',sourceIds:['one','two'],layer:'long'}]);const state=f.store.state;const restored=restoreMemoryRevision(f.store,'exhibition',first,NOW+1);assert.equal(restored.content,'准备摄影展');assert.equal(listMemoryRevisions(f.store).length,3);assert.deepEqual(f.store.state,state);assert.equal(readExperiences(f.store,['two'],NOW+1).length,1);
  const selected=selectMemories(f.store,'摄影展',NOW+1);recordMemoryContext(f.store,'run-1',{memoryContext:selected},'真实发送给模型的完整提示',NOW+1);recordMemoryContext(f.store,'run-1',{memoryContext:{}},'不能改写以前发出的提示',NOW+2);
  const detail=readMemoryContext(f.store,'run-1') as any;assert.equal(detail.prompt,'真实发送给模型的完整提示');assert.deepEqual(detail.selection,selected);const snapshot=memorySnapshot(f.store,NOW+2) as any;assert.equal(snapshot.contexts[0].recentKeys[0],'exhibition');assert.ok(!JSON.stringify(snapshot).includes('真实发送给模型的完整提示'));
}finally{await f.cleanup();}});

test('character candidate writes stay recent and work within the caller transaction',async()=>{const f=await fixture();try{
  const user=input(f.store,'我最近开始练吉他');const trigger={id:user.eventId,kind:'user_message' as const,body:{text:'我最近开始练吉他'},createdAt:NOW};f.store.transaction(()=>ingestMemoryCandidates(f.store,[{key:'guitar',kind:'user_fact',content:'用户最近练吉他',confidence:.9}],trigger,NOW));assert.equal(listMemoryItems(f.store)[0].layer,'recent');assert.equal(listMemoryItems(f.store)[0].sourceIds[0],`event:${user.eventId}`);
  const r=listMemoryRevisions(f.store).length;ingestMemoryCandidates(f.store,[{key:'guitar',kind:'user_fact',content:'用户最近练吉他',confidence:.9}],trigger,NOW);assert.equal(listMemoryRevisions(f.store).length,r);
  const wake=f.store.enqueue('wake',{reason:'醒后想起自己的创作'},'wake',NOW).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(wake);
  appendNovel(f.store,{id:'wake-psychology',at:NOW,sourceEventId:wake,author:'character',kind:'psychology',text:'这次创作让我重新觉得踏实。',knownBy:['character'],sourceIds:[wake]});
  ingestMemoryCandidates(f.store,[{key:'creation',kind:'impression',content:'创作时感觉踏实',confidence:.7}],{id:wake,kind:'wake',body:{},createdAt:NOW},NOW);assert.deepEqual(listMemoryItems(f.store).find(value=>value.key==='creation')?.sourceIds,['wake-psychology']);
}finally{await f.cleanup();}});

test('a delayed earlier user turn cannot recall memories from later already-processed input',async()=>{const f=await fixture();try{
  const earlier=input(f.store,'之前聊音乐','running');const later=input(f.store,'我已经搬家到上海','done');
  ingestMemoryCandidates(f.store,[{key:'city',kind:'user_fact',content:'用户搬到了上海',confidence:1}],{id:later.eventId,kind:'user_message',body:{text:'我已经搬家到上海'},createdAt:NOW},NOW);
  assert.equal(selectMemories(f.store,'上海',NOW).recent.length,1);assert.equal(selectMemories(f.store,'上海',NOW,earlier.eventId).recent.length,0);
}finally{await f.cleanup();}});

test('recall tool receipts remain auditable but are not re-ingested as new life evidence; oversized sources mark previews',async()=>{const f=await fixture();try{
  const origin=experience(f.store,'origin','真实的一次老经历');
  const tool=f.store.enqueue('tool_result',{tool:'search_experiences',status:'completed',output:'过去的同一件事情'},'recall-result',NOW).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(tool);
  for(const kind of ['tool_request','tool_result'] as const)appendNovel(f.store,{id:`recall-${kind}`,at:NOW,sourceEventId:tool,author:'runtime',kind,text:'从档案找回旧事',knownBy:['character'],sourceIds:[origin.id],details:{tool:'read_experience',output:'过去的同一件事情'}});
  experience(f.store,'large','漫长的真实经历。'.repeat(2000));const evidence=memoryEvidence(f.store,NOW);assert.ok(!evidence.some(value=>value.kind.startsWith('tool_')));assert.equal(readExperiences(f.store,[`event:${tool}`],NOW).length,0);
  const large=readExperiences(f.store,['large'],NOW)[0];assert.equal(large.truncated,true);assert.ok(large.originalChars!>large.text.length);const ctx=buildMemoryConsolidationContext(f.store,NOW)!;assert.ok(ctx.evidence.some(value=>value.id==='large'));assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM narrative_entries').get() as any).n,4);
}finally{await f.cleanup();}});

test('dreams cannot become user facts and captured sources become unusable after a cutoff',async()=>{const f=await fixture();try{
  appendNovel(f.store,{id:'dream',at:NOW,sourceEventId:'sleep',author:'character',kind:'dream',text:'梦见用户说他搬家了',knownBy:['character'],sourceIds:[]});const ctx=buildMemoryConsolidationContext(f.store,NOW)!;
  assert.throws(()=>save(f.store,ctx,[{operation:'upsert',key:'dream-house',content:'用户已经搬家',kind:'user_fact',reason:'梦中的对话',sourceIds:['dream']}]),/User facts/);
  assert.throws(()=>save(f.store,ctx,[{operation:'upsert',key:'dream-house',content:'我和用户见面了',kind:'experience',reason:'睡眠片段',sourceIds:['dream']}]),/Dream/);
  save(f.store,ctx,[{operation:'upsert',key:'dream-house',content:'我梦见用户搬家',kind:'experience',reason:'有印象的梦境',sourceIds:['dream']}]);experience(f.store,'later','醒来后的真实事情');const captured=buildMemoryConsolidationContext(f.store,NOW)!;f.store.set('narrative_context_cutoff',2);assert.throws(()=>save(f.store,captured,[]),/stale/);assert.equal(readExperiences(f.store,['dream','later'],NOW).length,0);
}finally{await f.cleanup();}});
