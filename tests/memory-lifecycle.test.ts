import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { buildMemoryConsolidationContext, commitMemoryConsolidation, listMemoryItems, queryMemories, selectMemories, setMemoryAccess, suppressMemory, restoreMemoryRevision, isMemoryConsolidationContextCurrent, memorySnapshot } from '../src/memory-store.ts';
import { resolveFullMemoryEvidence, readExperiencePage } from '../src/memory-evidence.ts';
import { sourceAllowsAutomaticRecall, memorySourceIsRevoked } from '../src/memory-lifecycle.ts';
import { recallReceiptIsCurrent } from '../src/recall-visibility.ts';
import { evidenceSemanticObject, writeSemanticLink, readSemanticLinks } from '../src/semantic-store.ts';
import type { MemoryConsolidationDecision } from '../src/memory-types.ts';

const NOW=Date.parse('2026-09-22T04:00:00Z'),DAY=86_400_000;
const persona=await loadPersona(new URL('../characters/linche.json',import.meta.url).pathname);
async function fixture(){
  const dir=await mkdtemp(join(tmpdir(),'ssai-memory-lifecycle-'));
  const f={dir,store:new Store(dir),reopen(){f.store.close();f.store=new Store(dir);},async cleanup(){f.store.close();await rm(dir,{recursive:true,force:true});}};
  f.store.set('config',{id:'memory_lifecycle_test'});f.store.set('persona',persona);f.store.set('state',{version:3});return f;
}
function experience(store:Store,id:string,text:string,sourceIds:string[]=[],at=NOW){return appendNovel(store,{id,at,sourceEventId:`trigger-${id}`,author:'character',kind:'psychology',text,knownBy:['character'],sourceIds});}
function remember(store:Store,changes:MemoryConsolidationDecision['changes'],now=NOW){const context=buildMemoryConsolidationContext(store,now)!;assert.ok(context);return commitMemoryConsolidation(store,context,{summary:'保留具有明确来源的经历。',changes},`job-${Math.random()}`,now);}
const change=(key:string,sourceIds:string[],content:string)=>({operation:'upsert' as const,key,sourceIds,content,reason:'这一段经历暂时有用。',kind:'experience' as const,layer:'recent' as const,retention:'dated' as const});

test('recall-only leaves raw evidence intact, excludes automatic derivatives and survives restart without changing belief',async()=>{const f=await fixture();try{
  experience(f.store,'print','样张店里一张纸的颜色偏蓝。');experience(f.store,'derived','回头想起那张颜色偏蓝的样张。',['print']);
  remember(f.store,[change('paper',['print'],'样张纸的颜色偏蓝。'),change('paper-followup',['derived'],'对那张样张的颜色仍有印象。')]);
  const original=f.store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),before=listMemoryItems(f.store).find(m=>m.key==='paper')!;
  const result=setMemoryAccess(f.store,'paper','recall_only',NOW+1);assert.equal(result.mode,'recall_only');assert.equal(sourceAllowsAutomaticRecall(f.store,'derived',NOW+1),false);
  const selection=selectMemories(f.store,'样张颜色',NOW+1);assert.equal(selection.recent.length,0);assert.equal(selection.index.length,0);assert.equal(selection.topics?.length,0);
  assert.equal(queryMemories(f.store,NOW+1,{keys:['paper']}).items[0].content,before.content);assert.equal(readExperiencePage(f.store,'print',NOW+1).entries[0].text,'样张店里一张纸的颜色偏蓝。');
  const after=listMemoryItems(f.store).find(m=>m.key==='paper')!;assert.equal(after.confidence,before.confidence);assert.equal(after.occurredAt,before.occurredAt);assert.equal(after.updatedAt,before.updatedAt);assert.deepEqual(f.store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),original);
  assert.equal(setMemoryAccess(f.store,'paper','recall_only',NOW+2).revision,result.revision);f.reopen();assert.equal(sourceAllowsAutomaticRecall(f.store,'print',NOW+3),false);
  assert.equal((memorySnapshot(f.store,NOW+3) as any).items.find((m:any)=>m.key==='paper').accessMode,'recall_only');
  const restored=setMemoryAccess(f.store,'paper','automatic',NOW+4);assert.ok(restored.revision>result.revision);assert.equal(sourceAllowsAutomaticRecall(f.store,'derived',NOW+4),true);assert.ok(selectMemories(f.store,'样张颜色',NOW+4).recent.some(m=>m.key==='paper'));
}finally{await f.cleanup();}});

test('explicit access changes protect core, owner records, open commitments and their shared source',async()=>{const f=await fixture();try{
  experience(f.store,'shared','摄影展还有两件作品待装裱。');experience(f.store,'stable','摄影是长期认真投入的创作方式。');
  remember(f.store,[{...change('commitment',['shared'],'摄影展还有两件作品待装裱。'),retention:'ongoing'},change('detail',['shared'],'装裱的纸有一点粗糙。'),{...change('core',['stable'],'长期认真投入摄影创作。'),layer:'long',retention:'stable',core:true,topic:'创作',recallCue:'摄影的意义'}]);
  assert.throws(()=>setMemoryAccess(f.store,'commitment','recall_only',NOW),/ongoing/);assert.throws(()=>setMemoryAccess(f.store,'detail','recall_only',NOW),/protected memory shares/);assert.throws(()=>setMemoryAccess(f.store,'core','recall_only',NOW),/Core/);
  suppressMemory(f.store,'owner','尊重别人的明确边界。',NOW);assert.throws(()=>setMemoryAccess(f.store,'owner','recall_only',NOW),/owner/);
}finally{await f.cleanup();}});

test('deterministic accessibility decay uses original experience time and retention, not repeated selection or confidence',async()=>{const f=await fixture();try{
  experience(f.store,'ordinary','打印店样张上的一处细小蓝斑。');experience(f.store,'unfinished','摄影展还没有完成。');experience(f.store,'stable','摄影是长久的爱好。');
  remember(f.store,[{...change('print',['ordinary'],'打印店样张上的细小蓝斑。'),recallCue:'打印店的样张'}, {...change('unfinished',['unfinished'],'摄影展还没有完成。'),retention:'ongoing'}, {...change('stable',['stable'],'摄影是长久的爱好。'),layer:'long',retention:'stable'}]);
  const before=listMemoryItems(f.store);f.store.set('persona',{...persona,cognitiveProfile:{memoryRetention:0}});
  const low=selectMemories(f.store,'打印店摄影',NOW+5*DAY);assert.ok(!low.recent.some(m=>m.key==='print'));assert.ok(low.recent.some(m=>m.key==='unfinished'));assert.ok(low.long.some(m=>m.key==='stable'));assert.equal(low.index.find(m=>m.key==='print')?.content,'打印店的样张');assert.ok(!JSON.stringify(low).includes('细小蓝斑'));
  assert.deepEqual(selectMemories(f.store,'打印店摄影',NOW+5*DAY),low);f.store.set('persona',{...persona,cognitiveProfile:{memoryRetention:1}});
  assert.ok(selectMemories(f.store,'打印店摄影',NOW+5*DAY).recent.some(m=>m.key==='print'));assert.equal(readExperiencePage(f.store,'ordinary',NOW+10*DAY).entries.length,1);assert.deepEqual(listMemoryItems(f.store),before);
}finally{await f.cleanup();}});

test('revocation covers prior versions, event aliases and mixed derivatives but leaves unrelated evidence and audit untouched',async()=>{const f=await fixture();try{
  experience(f.store,'old','旧地址是杭州。');experience(f.store,'independent','今天练了一首吉他曲。');
  remember(f.store,[change('address',['old'],'旧地址是杭州。'),change('music',['independent'],'练了一首吉他曲。')]);const first=listMemoryItems(f.store).find(m=>m.key==='address')!.revision;
  experience(f.store,'new','后来搬到上海。');experience(f.store,'mixed','想起杭州和那首吉他曲。',['old','independent']);
  remember(f.store,[change('address',['new'],'后来搬到上海。'),change('mixed',['mixed'],'杭州与那首曲子联系在一起。')]);
  experience(f.store,'work','等待后台整理的另一件事。');const inFlight=buildMemoryConsolidationContext(f.store,NOW)!;
  const receipt={tool:'read_experience',status:'succeeded',output:{entries:[resolveFullMemoryEvidence(f.store,'mixed',NOW)!]}};assert.equal(recallReceiptIsCurrent(f.store,receipt,NOW),true);
  const raw=f.store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all();suppressMemory(f.store,'address',null,NOW+1);
  for(const id of ['old','new','mixed','event:trigger-old','event:trigger-new'])assert.equal(memorySourceIsRevoked(f.store,id),true,id);
  assert.equal(resolveFullMemoryEvidence(f.store,'mixed',NOW+1),undefined);assert.equal(resolveFullMemoryEvidence(f.store,'independent',NOW+1)?.text,'今天练了一首吉他曲。');assert.equal(queryMemories(f.store,NOW+1,{keys:['mixed']}).items.length,0);assert.equal(queryMemories(f.store,NOW+1,{keys:['music']}).items.length,1);
  assert.equal(recallReceiptIsCurrent(f.store,receipt,NOW+1),false);assert.equal(isMemoryConsolidationContextCurrent(f.store,inFlight),false);assert.throws(()=>commitMemoryConsolidation(f.store,inFlight,{summary:'过期的整理',changes:[]},'stale',NOW+1),/stale/);assert.throws(()=>restoreMemoryRevision(f.store,'address',first,NOW+2),/cannot be restored/);
  assert.deepEqual(f.store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),raw);const revision=f.store.get('memory_revision');suppressMemory(f.store,'address',null,NOW+2);assert.equal(f.store.get('memory_revision'),revision);
  f.reopen();experience(f.store,'future-derived','一段晚到的旧地址摘要。',['mixed']);assert.equal(resolveFullMemoryEvidence(f.store,'future-derived',NOW+3),undefined);assert.equal(resolveFullMemoryEvidence(f.store,'independent',NOW+3)?.text,'今天练了一首吉他曲。');
}finally{await f.cleanup();}});

test('revocation follows declared private upstream provenance without making private facts readable',async()=>{const f=await fixture();try{
  appendNovel(f.store,{id:'private',at:NOW,sourceEventId:'scene',author:'narrator',kind:'npc_thought',actorId:'npc',text:'不应该被角色读取的想法。',knownBy:['npc'],sourceIds:[]});
  appendNovel(f.store,{id:'perceived',at:NOW,sourceEventId:'sense',author:'perception',kind:'perception',text:'那个人向我笑了一下。',knownBy:['character'],sourceIds:['private']});
  assert.equal(resolveFullMemoryEvidence(f.store,'private',NOW),undefined);assert.equal(resolveFullMemoryEvidence(f.store,'perceived',NOW)?.text,'那个人向我笑了一下。');
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('private','correction',NOW);
  assert.equal(resolveFullMemoryEvidence(f.store,'perceived',NOW),undefined);
}finally{await f.cleanup();}});

test('source revocation invalidates in-flight evidence and saved semantic links even without a revision change',async()=>{const f=await fixture();try{
  experience(f.store,'root','街角的旧书店已经关门。');experience(f.store,'derived','我因那家书店关门而感到惋惜。',['root']);experience(f.store,'other','另一家书店仍开着。');
  const context=buildMemoryConsolidationContext(f.store,NOW)!;
  const subject=evidenceSemanticObject(resolveFullMemoryEvidence(f.store,'derived',NOW)!),target=evidenceSemanticObject(resolveFullMemoryEvidence(f.store,'other',NOW)!);
  writeSemanticLink(f.store,'memory_index',{subject,target},{choice:'related',confidence:.9},'fixture','fixture',NOW);
  assert.equal(readSemanticLinks(f.store,'memory_index',[subject,target],{enabled:true,now:NOW}).length,1);
  const revision=f.store.get('memory_revision');f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('root','deleted',NOW+1);assert.equal(f.store.get('memory_revision'),revision);
  assert.equal(readSemanticLinks(f.store,'memory_index',[subject,target],{enabled:true,now:NOW+1}).length,0);
  assert.throws(()=>commitMemoryConsolidation(f.store,context,{summary:'晚到的旧摘要',changes:[change('revived',['derived'],'旧书店已经关门。')]},'late',NOW+1),/source/);
  assert.equal(listMemoryItems(f.store).length,0);
}finally{await f.cleanup();}});

test('revocation can capture original aliases after the global context cutoff and handles cyclic perception aliases',async()=>{const f=await fixture();try{
  const trigger=f.store.enqueue('observation',{observations:[{id:'perception',text:'看见街角的花店。',sourceIds:['world']} ]},'observe',NOW).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(trigger);
  appendNovel(f.store,{id:'perception',at:NOW,sourceEventId:trigger,author:'perception',kind:'perception',text:'看见街角的花店。',knownBy:['character'],sourceIds:['world']});
  remember(f.store,[change('florist',['perception'],'街角有一家花店。')]);assert.ok(resolveFullMemoryEvidence(f.store,'perception',NOW));
  f.store.set('narrative_context_cutoff',10000);suppressMemory(f.store,'florist',null,NOW+1);
  assert.ok(f.store.db.prepare('SELECT 1 FROM memory_suppressed_sources WHERE source_id=?').get(`event:${trigger}`));
  f.store.set('narrative_context_cutoff',0);f.reopen();assert.equal(resolveFullMemoryEvidence(f.store,'perception',NOW+2),undefined);assert.equal(resolveFullMemoryEvidence(f.store,`event:${trigger}`,NOW+2),undefined);
}finally{await f.cleanup();}});

test('pending accepted reminders require explicit cancellation and are not silently forgotten',async()=>{const f=await fixture();try{
  const origin=f.store.enqueue('user_message',{text:'三分钟后提醒我。'},'reminder-input',NOW).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(origin);
  f.store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(origin,'三分钟后提醒我。',NOW,origin);
  appendNovel(f.store,{id:'request',at:NOW,sourceEventId:origin,author:'user',kind:'user_message',text:'三分钟后提醒我。',knownBy:['character','user'],sourceIds:[]});remember(f.store,[change('reminder-request',['request'],'三分钟后要提醒对方。')]);
  f.store.db.prepare("INSERT INTO reminders(id,source_event_id,request_text,delivery_text,created_at,due_at,status,origin,updated_at) VALUES (?,?,?,?,?,?,'pending','user',?)").run('alarm',origin,'三分钟后提醒我。','到时间了。',NOW,NOW+180000,NOW);
  const revision=f.store.get('memory_revision');assert.throws(()=>setMemoryAccess(f.store,'reminder-request','recall_only',NOW+1),/commitments/);assert.throws(()=>suppressMemory(f.store,'reminder-request',null,NOW+1),/Cancel the pending reminder/);assert.equal(f.store.get('memory_revision'),revision);
  assert.equal((f.store.db.prepare('SELECT status FROM reminders WHERE id=?').get('alarm') as any).status,'pending');assert.ok(resolveFullMemoryEvidence(f.store,'request',NOW+1));
}finally{await f.cleanup();}});
