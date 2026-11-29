import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { initializeMemoryStorage, memoryCatalog, diagnoseMemory, selectMemories, queryMemories, buildMemoryConsolidationContext, commitMemoryConsolidation, ingestMemoryCandidates, listMemoryItems, memorySnapshot, recordMemoryContext, suppressMemory } from '../src/memory-store.ts';
import { resolveFullMemoryEvidence, readExperiencePage } from '../src/memory-evidence.ts';
import { buildMemoryConsolidationPrompt, validateMemoryConsolidationDecision } from '../src/memory-consolidation.ts';
import type { MemoryItem, MemoryChange, MemoryConsolidationContext } from '../src/memory-types.ts';
const NOW=Date.parse('2026-09-20T03:00:00Z'),DAY=86_400_000;
const persona=await loadPersona(new URL('../characters/linche.json',import.meta.url).pathname);
async function fixture(){const dir=await mkdtemp(join(tmpdir(),'ssai-memory-catalog-'));const store=new Store(dir);initializeMemoryStorage(store);store.set('config',{id:'catalog_test',provider:'demo'});store.set('persona',persona);store.set('state',{version:1});return{store,cleanup:async()=>{store.close();await rm(dir,{recursive:true,force:true});}};}
function evidence(store:Store,id:string,text='那次认真交谈对我很重要。',at=NOW){return appendNovel(store,{id,at,sourceEventId:id,author:'character',kind:'psychology',text,knownBy:['character'],sourceIds:[]});}
function seeded(store:Store,key:string,sourceId:string,patch:Partial<MemoryItem>={}):MemoryItem{
  const memory:MemoryItem={id:key,key,layer:'long',kind:'experience',content:`这件往事 ${key}`,reason:'实际经历留下的意义',sourceIds:[sourceId],confidence:.8,retention:'stable',validUntil:null,occurredAt:NOW,createdAt:NOW,updatedAt:NOW,revision:1,status:'active',ownerSet:false,...patch};
  store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(key,key,memory.layer,memory.status,memory.ownerSet?1:0,memory.validUntil,memory.retention,memory.updatedAt,JSON.stringify(memory));return memory;
}
function change(key:string,sourceIds:string[],patch:Partial<MemoryChange>={}):MemoryChange{return{operation:'upsert',key,layer:'long',kind:'experience',content:'那次和解让我一直记得被认真倾听。',reason:'角色明确表达过这次经历的长期意义',sourceIds,confidence:.8,retention:'stable',validUntil:null,...patch};}
function commit(store:Store,context:MemoryConsolidationContext,changes:MemoryChange[],id='catalog-job'){return commitMemoryConsolidation(store,context,{summary:'整理有根据的记忆与回想入口。',changes},id,context.now);}

test('old explicitly core experiences survive hundreds of newer unrelated rows and receive long-budget priority',async()=>{const f=await fixture();try{
  evidence(f.store,'original');seeded(f.store,'old-core','original',{core:true,topic:'第一次和解',recallCue:'谈到关系中的误解时',createdAt:NOW-30*DAY,updatedAt:NOW-30*DAY});
  for(let i=0;i<620;i++)seeded(f.store,`new-${String(i).padStart(3,'0')}`,'original',{content:'关于海边散步的另一条记录',core:false,updatedAt:NOW+i});
  const selected=selectMemories(f.store,'海边散步',NOW);assert.equal(selected.core?.[0].key,'old-core');assert.equal(selected.long[0].key,'old-core');assert.ok(selected.reasons?.some(item=>item.key==='old-core'&&item.reason==='core'));assert.ok(selected.omitted!.long>500);assert.equal(memoryCatalog(f.store,NOW).counts.visible,621);
}finally{await f.cleanup();}});

test('topics are discoverable without keyword overlap and never expose suppressed or unavailable sources',async()=>{const f=await fixture();try{
  evidence(f.store,'known');seeded(f.store,'market','known',{layer:'archive',core:false,topic:'第一次市集',recallCue:'再次准备摆摊或聊第一次失败时'});seeded(f.store,'legacy','known',{layer:'archive',core:false});
  appendNovel(f.store,{id:'private',at:NOW,sourceEventId:'npc',author:'narrator',kind:'world',text:'用户从未知道的秘密',knownBy:[],sourceIds:[]});seeded(f.store,'invisible','private',{topic:'不应泄露的主题'});seeded(f.store,'suppressed','known',{topic:'已被屏蔽的主题',status:'suppressed'});
  const selected=selectMemories(f.store,'完全无关的早饭',NOW);assert.equal(selected.index.length,0);assert.ok(selected.topics?.some(topic=>topic.topic==='第一次市集'));assert.ok(selected.topics?.some(topic=>topic.topic==='亲历事件'));assert.ok(!JSON.stringify(selected).includes('不应泄露'));assert.ok(!JSON.stringify(selected).includes('已被屏蔽'));
}finally{await f.cleanup();}});

test('core metadata accepts meaningful one-time experience and uncertain relationship impression with evidence',async()=>{const f=await fixture();try{
  evidence(f.store,'reconciliation');const ctx=buildMemoryConsolidationContext(f.store,NOW)!;
  const decision={summary:'重要的一次交往值得长期保留。',changes:[change('event.reconciliation',['reconciliation'],{core:true,topic:'误解与和解',recallCue:'再次产生误会或谈到信任时'}),change('bond.listened',['reconciliation'],{kind:'impression',core:true,topic:'被倾听的感受',content:'那次交谈让我觉得他愿意听我说，但还不能据此判断所有时候。',confidence:.75})]};
  const valid=validateMemoryConsolidationDecision(decision,ctx);commitMemoryConsolidation(f.store,ctx,valid,'meaningful',NOW);assert.equal(memoryCatalog(f.store,NOW).core.length,2);assert.equal(listMemoryItems(f.store).find(item=>item.key==='bond.listened')?.confidence,.75);
  const prompt=buildMemoryConsolidationPrompt(ctx);assert.match(prompt,/重要的单次经历/);assert.match(prompt,/core:true/);assert.match(prompt,/topic/);
}finally{await f.cleanup();}});

test('core cannot be recent, ongoing, expired or resurrect an expired old plan without newer evidence',async()=>{const f=await fixture();try{
  evidence(f.store,'old','当时准备明天去印刷。',NOW-10*DAY);seeded(f.store,'plan','old',{layer:'archive',core:false,retention:'dated',validUntil:NOW-9*DAY,occurredAt:NOW-10*DAY});const ctx=buildMemoryConsolidationContext(f.store,NOW)!;
  for(const patch of [{layer:'recent' as const},{retention:'ongoing' as const},{validUntil:NOW-1}])assert.throws(()=>validateMemoryConsolidationDecision({summary:'错误晋升',changes:[change('new.core',['old'],{core:true,...patch})]},ctx),/Core memory/);
  assert.throws(()=>commit(f.store,ctx,[change('plan',['old'],{core:true})]),/Expired memory/);assert.equal(listMemoryItems(f.store)[0].core,false);
  evidence(f.store,'new','我明确意识到当时的失败是一次重要转折。',NOW);const current=buildMemoryConsolidationContext(f.store,NOW)!;assert.doesNotThrow(()=>commit(f.store,current,[change('plan',['old','new'],{core:true})]));
}finally{await f.cleanup();}});

test('metadata shape is validated and archiving explicitly releases core status while preserving topic navigation',async()=>{const f=await fixture();try{
  evidence(f.store,'source');const ctx=buildMemoryConsolidationContext(f.store,NOW)!;
  for(const patch of [{core:'yes' as any},{topic:'x'.repeat(61)},{recallCue:'x'.repeat(161)}])assert.throws(()=>validateMemoryConsolidationDecision({summary:'无效字段',changes:[change('core.item',['source'],patch)]},ctx));
  commit(f.store,ctx,[change('core.item',['source'],{core:true,topic:'共同经历',recallCue:'聊天遇到相似场景时'})]);evidence(f.store,'later');const next=buildMemoryConsolidationContext(f.store,NOW)!;
  commit(f.store,next,[{operation:'archive',key:'core.item',reason:'不再需要常驻，仍保留经过',sourceIds:['source','later']}],'archive');const item=listMemoryItems(f.store)[0];assert.equal(item.core,false);assert.equal(item.topic,'共同经历');assert.equal(memoryCatalog(f.store,NOW).core.length,0);assert.ok(memoryCatalog(f.store,NOW).topics.some(topic=>topic.topic==='共同经历'));
}finally{await f.cleanup();}});

test('foreground candidates leave consolidated core untouched and queue their new original evidence for review',async()=>{const f=await fixture();try{
  evidence(f.store,'old');const original=seeded(f.store,'meaning','old',{core:true,topic:'创作的意义',recallCue:'再次对自己的作品失去信心时'});
  const wake=f.store.enqueue('wake',{},'wake',NOW).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(wake);appendNovel(f.store,{id:'new-thought',at:NOW,sourceEventId:wake,author:'character',kind:'psychology',text:'今天创作时又觉得踏实了一些。',knownBy:['character'],sourceIds:[]});
  ingestMemoryCandidates(f.store,[{key:'meaning',kind:'experience',content:'创作仍然给我一些踏实感',confidence:.8}],{id:wake,kind:'wake',body:{},createdAt:NOW},NOW);assert.deepEqual(listMemoryItems(f.store)[0],original);assert.ok(buildMemoryConsolidationContext(f.store,NOW)!.evidence.some(source=>source.id==='new-thought'));
}finally{await f.cleanup();}});

test('core budget omission and structural issues are explicit without claiming semantic conflict detection',async()=>{const f=await fixture();try{
  evidence(f.store,'known');for(let i=0;i<12;i++)seeded(f.store,`core-${i}`,'known',{core:true,topic:'关系经历'});
  seeded(f.store,'orphan','missing');seeded(f.store,'duplicate-one','known',{content:'相同的正文。',core:false});seeded(f.store,'duplicate-two','known',{content:'相同的正文',core:false});seeded(f.store,'old-ongoing','known',{layer:'recent',retention:'ongoing',validUntil:NOW-DAY});seeded(f.store,'invalid-core','known',{core:true,layer:'recent'});
  const catalog=memoryCatalog(f.store,NOW);assert.equal(catalog.core.length,6);assert.equal(catalog.omitted.core,6);const diagnostics=diagnoseMemory(f.store,NOW);assert.equal(diagnostics.scope,'structural');for(const code of ['core_budget','unavailable_source','duplicate_content','ongoing_past_deadline','invalid_core'])assert.ok(diagnostics.issues.some(issue=>issue.code===code));assert.ok(diagnostics.issues.every(issue=>!issue.message.includes('发现语义矛盾')));
}finally{await f.cleanup();}});

test('read-only memory queries paginate the full visible history and snapshots expose recorded catalog choices',async()=>{const f=await fixture();try{
  evidence(f.store,'known');for(let i=0;i<26;i++)seeded(f.store,`topic-${String(i).padStart(2,'0')}`,'known',{topic:'摄影市集',core:false});seeded(f.store,'hidden','missing',{topic:'摄影市集'});
  const one=queryMemories(f.store,NOW,{topic:'摄影市集',limit:10}),two=queryMemories(f.store,NOW,{topic:'摄影市集',limit:10,offset:one.nextOffset!});assert.equal(one.total,26);assert.equal(one.nextOffset,10);assert.equal(two.nextOffset,20);assert.equal(new Set([...one.items,...two.items].map(item=>item.key)).size,20);assert.throws(()=>queryMemories(f.store,NOW,{limit:100}));
  seeded(f.store,'expired-recent','known',{layer:'recent',retention:'dated',validUntil:NOW-1,core:false});assert.ok(queryMemories(f.store,NOW,{layer:'archive'}).items.some(item=>item.key==='expired-recent'));assert.ok(!queryMemories(f.store,NOW,{layer:'recent'}).items.some(item=>item.key==='expired-recent'));
  const selection=selectMemories(f.store,'摄影市集',NOW);recordMemoryContext(f.store,'run-catalog',{memoryContext:selection},'实际提示',NOW);const snapshot=memorySnapshot(f.store,NOW) as any;assert.equal(snapshot.catalog.counts.visible,27);assert.equal(snapshot.diagnostics.scope,'structural');assert.deepEqual(snapshot.contexts[0].omitted,selection.omitted);assert.deepEqual(snapshot.contexts[0].reasons,selection.reasons);assert.ok(!JSON.stringify(snapshot).includes('实际提示'));
}finally{await f.cleanup();}});

test('consolidation validates researched text slices against full original records and rejects forged offsets or new sources',async()=>{const f=await fixture();try{
  evidence(f.store,'long-source','早期记录。'.repeat(1900)+'最后一段重要认识。');const ctx=buildMemoryConsolidationContext(f.store,NOW)!;const full=resolveFullMemoryEvidence(f.store,'long-source',NOW)!;const offset=full.text.indexOf('最后一段');const fragment=readExperiencePage(f.store,'long-source',NOW,{offset,limit:100}).entries[0];ctx.sourceEvidence=[fragment];
  assert.doesNotThrow(()=>commit(f.store,ctx,[change('late.insight',['long-source'],{content:'角色在记录最后形成了重要认识',core:true})]));
  evidence(f.store,'trigger');const next=buildMemoryConsolidationContext(f.store,NOW)!;next.sourceEvidence=[{...fragment,offset:offset-1}];assert.throws(()=>commit(f.store,next,[change('forged',['long-source'])],'forged'),/fragment/);
  const ceiling=next.evidenceCeiling!;evidence(f.store,'after-snapshot');const newest=resolveFullMemoryEvidence(f.store,'after-snapshot',NOW)!;buildMemoryConsolidationContext(f.store,NOW);next.sourceEvidence=[resolveFullMemoryEvidence(f.store,'after-snapshot',NOW)!];assert.ok(next.sourceEvidence[0].seq>ceiling);assert.throws(()=>commit(f.store,next,[change('newer',['after-snapshot'])],'newer'),/captured context/);
}finally{await f.cleanup();}});

test('all noncontiguous captured fragments and the initial preview survive provenance verification',async()=>{const f=await fixture();try{
  evidence(f.store,'multi-part','开头。'.repeat(1200)+'第一段认识。'+'经过。'.repeat(1200)+'第二段认识。');
  const ctx=buildMemoryConsolidationContext(f.store,NOW)!;
  const full=resolveFullMemoryEvidence(f.store,'multi-part',NOW)!;
  const first=readExperiencePage(f.store,'multi-part',NOW,{offset:full.text.indexOf('第一段'),limit:6}).entries[0];
  const second=readExperiencePage(f.store,'multi-part',NOW,{offset:full.text.indexOf('第二段'),limit:6}).entries[0];
  ctx.sourceEvidence=[first,second];
  const decision={summary:'依据实际读取的两段原文。',changes:[change('fragment.insight',['multi-part'])]};
  assert.doesNotThrow(()=>validateMemoryConsolidationDecision(decision,ctx));
  const captured=JSON.stringify(ctx);
  commitMemoryConsolidation(f.store,ctx,decision,'valid-fragments',NOW);
  assert.equal(JSON.stringify(ctx),captured,'verification does not expand read fragments into unseen full text');
  evidence(f.store,'next','新的当时感受。');
  const next=buildMemoryConsolidationContext(f.store,NOW)!;
  const originalRevision=f.store.get('memory_revision'),originalCursor=f.store.get('memory_cursor');
  const originalItems=listMemoryItems(f.store);
  const changes=[change('earlier.valid',['next']),change('later.fragment',['multi-part'])];
  for(const corruptedIndex of [0,1]){
    next.sourceEvidence=[first,second].map((source,index)=>index===corruptedIndex?{...source,text:'篡改过的片段'}:source);
    assert.throws(()=>commit(f.store,next,changes,`tampered-${corruptedIndex}`),/fragment/);
    assert.deepEqual(listMemoryItems(f.store),originalItems);
    assert.equal(f.store.get('memory_revision'),originalRevision);assert.equal(f.store.get('memory_cursor'),originalCursor);
  }
  // A valid researched fragment must not hide a forged initial batch preview.
  const forgedPreview={...next,evidence:next.evidence.map(source=>({...source,text:'伪造的批次预览'})),sourceEvidence:[...next.evidence,first,second]};
  assert.throws(()=>commit(f.store,forgedPreview,changes,'tampered-preview'),/captured text|fragment/);
  next.sourceEvidence=[first,{...second,kind:'user_message'}];
  assert.throws(()=>validateMemoryConsolidationDecision({summary:'不可偷换来源类型',changes},next),/provenance/);
}finally{await f.cleanup();}});

test('initial context bounds CJK evidence and persona while advancing past every large source',async()=>{const f=await fixture();try{
  f.store.set('persona',{...persona,name:'角'.repeat(500),personality:Array.from({length:30},()=> '诚实。'.repeat(100)),values:Array.from({length:30},()=> '尊重。'.repeat(100)),desires:Array.from({length:30},()=> '创作。'.repeat(100))});
  for(let i=0;i<7;i++)evidence(f.store,`large-${i}`,'这是一条超过两万字节的中文原始记录。'.repeat(600));
  for(let i=0;i<20;i++)seeded(f.store,`bounded-${i}`,'large-0',{content:'重要但应按需检索的往事。'.repeat(170),core:false});
  const initial=buildMemoryConsolidationContext(f.store,NOW)!;
  assert.ok(Buffer.byteLength(JSON.stringify(initial))<=48_000);
  assert.ok(initial.throughSeq>initial.fromSeq);
  assert.equal(initial.evidence[0].offset,0);assert.equal(initial.evidence[0].nextOffset,3000);
  assert.equal(initial.evidence[0].truncated,true);assert.ok(initial.evidence[0].originalChars!>8000);
  assert.ok(initial.budget!.omitted.batchEvidence>0);assert.ok(initial.budget!.omitted.memories>0);assert.ok(initial.budget!.omitted.personaEntries>0);assert.equal(initial.budget!.personaNameTruncated,true);
  assert.ok(Buffer.byteLength(buildMemoryConsolidationPrompt(initial))<64_000);
  const seen=new Set<string>();let count=0;
  for(let ctx:MemoryConsolidationContext|null=initial;ctx;ctx=buildMemoryConsolidationContext(f.store,NOW)){
    assert.ok(count<10,'large records must not stall the cursor');assert.ok(ctx.throughSeq>ctx.fromSeq);
    ctx.evidence.forEach(source=>seen.add(source.id));commit(f.store,ctx,[],`bounded-${count++}`);
  }
  assert.equal(seen.size,7);
}finally{await f.cleanup();}});

test('the same 40000-byte decision limit is enforced by validation and atomic persistence',async()=>{const f=await fixture();try{
  evidence(f.store,'source');const ctx=buildMemoryConsolidationContext(f.store,NOW)!;
  const changes=Array.from({length:8},(_,index)=>change(`large.decision-${index}`,['source'],{content:'字'.repeat(2200)}));
  const decision={summary:'内容必须受总字节容量约束。',changes};
  assert.ok(Buffer.byteLength(JSON.stringify(decision))>40_000);
  assert.throws(()=>validateMemoryConsolidationDecision(decision,ctx),/40000 bytes/);
  assert.throws(()=>commitMemoryConsolidation(f.store,ctx,decision,'too-large',NOW),/40000 bytes/);
  assert.equal(listMemoryItems(f.store).length,0);assert.equal(f.store.get('memory_cursor'),undefined);
}finally{await f.cleanup();}});

test('suppression removes core and topic metadata from character discovery while retaining admin audit',async()=>{const f=await fixture();try{
  evidence(f.store,'source');seeded(f.store,'private-topic','source',{core:true,topic:'需要忘记的往事',recallCue:'不再提供这个线索'});suppressMemory(f.store,'private-topic',null,NOW);
  assert.equal(memoryCatalog(f.store,NOW).core.length,0);assert.equal(memoryCatalog(f.store,NOW).topics.length,0);assert.equal(queryMemories(f.store,NOW,{topic:'需要忘记的往事'}).total,0);assert.equal(listMemoryItems(f.store)[0].status,'suppressed');
}finally{await f.cleanup();}});
