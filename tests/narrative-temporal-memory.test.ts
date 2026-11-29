import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel, novelEntries } from '../src/narrative-store.ts';
import { resolveFullMemoryEvidence, searchExperiencesPage, readExperiencePage, syncMemoryEvidence } from '../src/memory-evidence.ts';
import { buildMemoryConsolidationContext, commitMemoryConsolidation, visibleMemoryItems, queryMemories, listMemoryItems } from '../src/memory-store.ts';
import { memorySemanticObject, readSemanticLinks, writeSemanticLink } from '../src/semantic-store.ts';
import { collectSemanticObjects } from '../src/semantic-runtime.ts';
import { executeMemoryTool } from '../src/memory-tools.ts';
import { commitUnderstandings } from '../src/understanding.ts';
import { executeUnderstandingTool } from '../src/understanding-tools.ts';
import { recallReceiptIsCurrent } from '../src/recall-visibility.ts';
import { memoryTimeReference, projectMemoryTime } from '../src/memory-time.ts';
import type { MemoryItem } from '../src/memory-types.ts';

const NOW=Date.parse('2026-09-22T05:38:42Z');
const persona=await loadPersona(new URL('../characters/linche.json',import.meta.url).pathname);
async function fixture(t:any){
  const dir=await mkdtemp(join(tmpdir(),'ssai-temporal-memory-')),store=new Store(dir);
  store.set('config',{id:'temporal_memory',provider:'demo'});store.set('persona',persona);
  store.set('state',{version:1,updatedAt:NOW,emotion:persona.initialEmotion,relationship:{trust:.3,familiarity:.2,affinity:.3},goals:[]});
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});return store;
}
function perception(store:Store,id:string,text='主街传来了轿车的声音。'){
  return appendNovel(store,{id,at:NOW,sourceEventId:`input:${id}`,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[],details:{sense:'hearing'}});
}
function correct(store:Store,id:string,status='dependent'){
  store.db.prepare('INSERT INTO narrative_temporal_corrections(entry_id,status,checked_at,reason,source_ids) VALUES (?,?,?,?,?)').run(id,status,NOW+1000,'该声音来自提前生成的世界段落。',JSON.stringify(['future-world']));
}
function memory(store:Store,key:string,source:string):MemoryItem{
  const item:MemoryItem={id:key,key,layer:'long',kind:'experience',content:`主街的声音 ${key}`,reason:'曾收到的环境信息',sourceIds:[source],confidence:.8,retention:'stable',validUntil:null,occurredAt:NOW,createdAt:NOW,updatedAt:NOW,revision:1,status:'active',ownerSet:false};
  store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(key,key,item.layer,item.status,0,null,item.retention,NOW,JSON.stringify(item));return item;
}

test('time-conflicted perceptions disappear from recall and legacy observation aliases without rewriting history',async t=>{
  const store=await fixture(t);perception(store,'heard-early');perception(store,'heard-valid','主街传来了自行车的声音。');
  const eventId=store.enqueue('observation',{observations:[{id:'heard-early',text:'主街传来了轿车的声音。',sense:'hearing'}]},'legacy-observation',NOW).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  appendNovel(store,{id:'actual-thought',at:NOW,sourceEventId:eventId,author:'character',kind:'psychology',text:'听见声音的时候有些烦躁。',knownBy:['character'],sourceIds:[]});
  const before=novelEntries(store),alias=`event:${eventId}`;
  assert.ok(resolveFullMemoryEvidence(store,alias,NOW));assert.equal(searchExperiencesPage(store,'主街',NOW).total,3);
  correct(store,'heard-early');
  assert.equal(resolveFullMemoryEvidence(store,'heard-early',NOW+1000),undefined);
  assert.equal(resolveFullMemoryEvidence(store,alias,NOW+1000),undefined);
  assert.deepEqual(readExperiencePage(store,'heard-early',NOW+1000).entries,[]);
  assert.deepEqual(searchExperiencesPage(store,'主街',NOW+1000).entries.map(e=>e.id),['heard-valid']);
  assert.ok(resolveFullMemoryEvidence(store,'actual-thought',NOW+1000),'actual subjective history remains available');
  assert.deepEqual(novelEntries(store),before,'the append-only historical ledger is untouched');
});

test('consolidated memory and cached Jev links stop using corrected evidence even with captured objects',async t=>{
  const store=await fixture(t);perception(store,'heard-early');perception(store,'heard-valid','主街传来了自行车的声音。');
  const early=memory(store,'early','heard-early'),valid=memory(store,'valid','heard-valid');
  syncMemoryEvidence(store,NOW);
  const objects=[early,valid].map(m=>memorySemanticObject(m,store,NOW));
  writeSemanticLink(store,'memory_index',{subject:objects[0],target:objects[1]},{choice:'same_event',confidence:.99},'jev','test',NOW);
  assert.equal(readSemanticLinks(store,'memory_index',objects,{enabled:true,now:NOW}).length,1);
  const saved=listMemoryItems(store);correct(store,'heard-early');
  assert.deepEqual(visibleMemoryItems(store,NOW+1000).map(m=>m.key),['valid']);
  assert.deepEqual(queryMemories(store,NOW+1000,{query:'主街'}).items.map(m=>m.key),['valid']);
  assert.equal(readSemanticLinks(store,'memory_index',objects,{enabled:true,now:NOW+1000}).length,0,'a cached object cannot restore a corrected source');
  const semantic=collectSemanticObjects(store,NOW+1000);
  assert.ok(!JSON.stringify(semantic).includes('heard-early'));
  assert.deepEqual(listMemoryItems(store),saved,'stored memories remain auditable; visibility changes separately');
  const context=buildMemoryConsolidationContext(store,NOW+1000)!;
  assert.ok(context.evidence.length>0);
  assert.ok(!JSON.stringify(context).includes('heard-early'),'new consolidation batches omit corrected evidence and its projected memories');
});

test('consolidation captured before a temporal correction cannot publish its old evidence',async t=>{
  const store=await fixture(t);perception(store,'heard-early');
  const context=buildMemoryConsolidationContext(store,NOW)!;assert.ok(context.evidence.some(e=>e.id==='heard-early'));
  correct(store,'heard-early');
  assert.throws(()=>commitMemoryConsolidation(store,context,{summary:'整理旧声音。',changes:[{operation:'upsert',key:'heard.car',reason:'旧批次',layer:'recent',kind:'experience',content:'听到了主街轿车经过。',sourceIds:['heard-early'],confidence:.8,retention:'dated',validUntil:null}]},'late-memory',NOW+1000),/Memory source is private, forgotten, absent or outside/);
  assert.equal(listMemoryItems(store).length,0);
});

test('experience pagination rejects a cursor whose results changed after a temporal correction',async t=>{
  const store=await fixture(t);for(let i=0;i<3;i++)perception(store,`heard-${i}`);
  const first=searchExperiencesPage(store,'主街',NOW,{limit:1});assert.ok(first.nextCursor);
  correct(store,'heard-0');
  assert.throws(()=>searchExperiencesPage(store,'主街',NOW+1000,{limit:1,cursor:first.nextCursor}),/visibility or results changed/);
  assert.equal(searchExperiencesPage(store,'主街',NOW+1000).total,2);
});

test('queued experience receipts revalidate original sources while unrelated tools and valid retrieval remain deliverable',async t=>{
  const store=await fixture(t);perception(store,'heard-early');perception(store,'heard-valid','自行车经过。');
  const early={tool:'read_experience',...executeMemoryTool(store,'read_experience',{id:'heard-early'},NOW)};
  const valid={tool:'read_experience',...executeMemoryTool(store,'read_experience',{id:'heard-valid'},NOW)};
  const search={tool:'search_experiences',...executeMemoryTool(store,'search_experiences',{query:'主街'},NOW)};
  for(const receipt of [early,valid,search])assert.ok(recallReceiptIsCurrent(store,receipt,NOW));
  correct(store,'heard-early');
  assert.equal(recallReceiptIsCurrent(store,early,NOW+1000),false);
  assert.equal(recallReceiptIsCurrent(store,search,NOW+1000),false);
  assert.equal(recallReceiptIsCurrent(store,valid,NOW+1000),true);
  assert.equal(recallReceiptIsCurrent(store,{tool:'write_note',status:'succeeded',output:{text:'备份仍保留旧记录。'}},NOW+1000),true);
  assert.equal(recallReceiptIsCurrent(store,{tool:'read_experience',status:'failed',output:{error:'未找到经历。'}},NOW+1000),true);
  const fresh={tool:'read_experience',...executeMemoryTool(store,'read_experience',{id:'heard-early'},NOW+1000)};
  assert.equal(recallReceiptIsCurrent(store,fresh,NOW+1000),true,'an empty refreshed lookup is an accurate result');
});

test('queued natural-language understanding receipts revalidate exact journal sources without exposing identifiers',async t=>{
  const store=await fixture(t);perception(store,'heard-early');
  const eventId=store.enqueue('observation',{observations:[{id:'heard-early',text:'主街传来了轿车的声音。'}]},'journal-origin',NOW).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES ('journal-run',?,1,?,?,'completed','character')").run(eventId,NOW,NOW);
  commitUnderstandings(store,[{subject:'主街',kind:'thing',text:'这一带偶尔会传来轿车的声音，让我觉得有些热闹。'}],{runId:'journal-run',triggerEventId:eventId,sourceIds:['heard-early']},NOW);
  const search={tool:'search_understandings',...executeUnderstandingTool(store,'search_understandings',{subject:'主街'},NOW)};
  const read={tool:'read_understanding',...executeUnderstandingTool(store,'read_understanding',{subject:'主街'},NOW)};
  assert.equal(search.status,'succeeded');assert.equal(read.status,'succeeded');
  assert.ok(recallReceiptIsCurrent(store,search,NOW));assert.ok(recallReceiptIsCurrent(store,read,NOW));
  correct(store,'heard-early');
  assert.equal(recallReceiptIsCurrent(store,search,NOW+1000),false,'search excerpts have no IDs but still recheck journal provenance');
  assert.equal(recallReceiptIsCurrent(store,read,NOW+1000),false);
});

test('perception recall and consolidation keep the source date when inference crosses midnight',async t=>{
  const store=await fixture(t),sceneAt=Date.parse('2026-09-22T15:59:40Z'),readAt=Date.parse('2026-09-22T16:01:00Z');
  appendNovel(store,{id:'late-meeting',at:readAt,sourceEventId:'meeting',author:'perception',kind:'perception',text:'邻居说：“约好明天上午见面。”',knownBy:['character'],sourceIds:[],details:{sense:'hearing',originalAt:sceneAt,temporal:{version:1,sceneAt,recordedAt:readAt}}});
  assert.equal(resolveFullMemoryEvidence(store,'late-meeting',sceneAt),undefined,'scene time alone does not grant awareness before acquisition');
  const source=resolveFullMemoryEvidence(store,'late-meeting',readAt)!;
  assert.equal(source.at,sceneAt);assert.equal(source.acquiredAt,readAt);
  const context=buildMemoryConsolidationContext(store,readAt)!;
  assert.equal(memoryTimeReference(context).sourceTimes['late-meeting'],'2026-09-22 23:59:40');
  const item={...memory(store,'meeting','late-meeting'),content:'约好明天上午见面。',occurredAt:sceneAt,updatedAt:readAt};
  const projected=projectMemoryTime(item,[source],readAt,persona.timezone);
  assert.ok(projected.temporal?.references.some(ref=>ref.phrase==='明天上午'&&ref.date==='2026-09-23'));
  assert.ok(!projected.temporal?.references.some(ref=>ref.date==='2026-09-24'));
});
