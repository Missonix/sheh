import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { buildMemoryConsolidationContext, commitMemoryConsolidation, suppressMemory, recordMemoryContext, setMemoryAccess } from '../src/memory-store.ts';
import { ensureCognition, cognitionSnapshot, cognitionRevision, selectCognition, readCognition, searchCognition, listCognition, updateCognition } from '../src/cognition-store.ts';
import type { MemoryChange } from '../src/memory-types.ts';
import { commitUnderstandings } from '../src/understanding.ts';

const NOW=Date.parse('2026-09-21T04:00:00Z');
function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-cognition-')),store=new Store(join(root,'instance'));
  store.set('config',{id:'fixture',provider:'demo',clock:'test',testNow:NOW});
  store.set('persona',{id:'fixture',version:1,name:'测试角色',identity:'住在海边的插画作者',background:'曾经在山城生活。',personality:['谨慎','对陌生地方感到好奇'],values:['重视诚实与边界'],desires:['画完一部关于潮汐的书'],communicationStyle:'先听清楚，再简短回答。',timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:8},initialGoals:[],initialEmotion:{valence:.2,arousal:.3,energy:.7}});
  store.set('state',{version:1,updatedAt:NOW,emotion:{valence:.2,arousal:.3,energy:.7},relationship:{trust:.3,familiarity:.2,affinity:.2},goals:[]});
  // These tests exercise deployed v1 flat-tree compatibility, not fresh setup.
  // Seed the former file layout explicitly so bootstrap changes cannot silently
  // turn the legacy compatibility coverage into package-only coverage.
  for(const [path,id,body,summary,scope] of [
    ['身份/身份与经历.md','self.identity','测试角色\n\n住在海边的插画作者\n\n曾经在山城生活。','住在海边的插画作者','identity'],
    ['性格/性格倾向.md','self.personality','- 谨慎\n- 对陌生地方感到好奇','谨慎；对陌生地方感到好奇','personality'],
    ['价值与原则/价值取向.md','self.values','- 重视诚实与边界','重视诚实与边界','values'],
    ['愿望/个人愿望.md','self.desires','- 画完一部关于潮汐的书','画完一部关于潮汐的书','desires'],
    ['性格/交流风格.md','self.communication','先听清楚，再简短回答。','先听清楚，再简短回答。','personality'],
  ])writeDocument(join(store.dir,'cognition'),path,id,body,{summary,scope,resident:true,origin:'persona'});
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});return{store,root,cognition:join(store.dir,'cognition')};
}
function writeDocument(root:string,path:string,id:string,body:string,meta:Record<string,unknown>={}){
  const target=join(root,path);mkdirSync(join(target,'..'),{recursive:true});
  writeFileSync(target,`---\n${JSON.stringify({schemaVersion:1,id,title:id,summary:'测试摘要',scope:'other',resident:false,recallCues:[],origin:'authored',...meta},null,2)}\n---\n${body}`);
}
function experience(store:Store,id:string,text:string){return appendNovel(store,{id,at:NOW,sourceEventId:id,author:'character',kind:'psychology',text,knownBy:['character'],sourceIds:[]});}
function memory(store:Store,key:string,options:{reviewed?:boolean;change?:Partial<MemoryChange>;sourceId?:string}={}){
  const source=options.sourceId??`source-${key}`;if(!options.sourceId)experience(store,source,'回想多次创作时的选择，我意识到诚实地记录自己的感受对我很重要。');
  const context=buildMemoryConsolidationContext(store,NOW)!,id=`job-${key}`;
  assert.ok(context);
  store.db.prepare("INSERT INTO memory_jobs(id,status,started_at,from_seq,through_seq,revision,snapshot,due_at) VALUES (?,'running',?,?,?,?,?,?)").run(id,NOW,context.fromSeq,context.throughSeq,context.revision,JSON.stringify(context),NOW);
  if(options.reviewed)store.db.prepare("INSERT INTO memory_job_steps(id,job_id,run_id,kind,status,started_at,finished_at,input,output) VALUES (?,?,?,'review','completed',?,?,?,?)").run(`review-${key}`,id,`run-${key}`,NOW,NOW,'{}',JSON.stringify({summary:'已核对原始经历。',changedKeys:[key]}));
  commitMemoryConsolidation(store,context,{summary:'从多次经历确认稳定的自我认识。',changes:[{operation:'upsert',key,kind:'self_knowledge',layer:'long',retention:'stable',content:'我重视诚实地表达自己的感受。',reason:'跨经历形成的稳定认识。',sourceIds:[source],confidence:.85,...options.change}]},id,NOW);
  return{id,source};
}

test('existing flat persona files are adopted unchanged and preserve deletions and manual edits',t=>{
  const {store,cognition}=fixture(t);ensureCognition(store,NOW);
  const initial=cognitionSnapshot(store,NOW);assert.equal(initial.entries.length,5);
  assert.ok(initial.entries.every(entry=>entry.origin==='persona'&&entry.resident));
  assert.ok(initial.entries.some(entry=>entry.body==='先听清楚，再简短回答。'));
  assert.ok(initial.entries.some(entry=>entry.body.includes('曾经在山城生活。')));
  assert.equal(initial.entries.filter(entry=>entry.scope==='preferences').length,0,'no invented preferences');
  const identity=initial.entries.find(entry=>entry.id==='self.identity')!;rmSync(join(cognition,identity.path));
  store.set('persona',{...store.persona,identity:'后来修改旧 persona 不应覆盖文件树'});ensureCognition(store,NOW+1);
  assert.equal(cognitionSnapshot(store,NOW+1).entries.length,4);assert.equal(existsSync(join(cognition,identity.path)),false);
  const other=new Store(store.dir);try{ensureCognition(other,NOW+2);assert.equal(cognitionSnapshot(other,NOW+2).entries.length,4);}finally{other.close();}
  rmSync(cognition,{recursive:true});assert.equal(cognitionSnapshot(store,NOW+3).entries.length,0,'deleting the tree must not restore legacy persona');
});

test('file edits invalidate revisions and stale writes, CAS edit/rename and new nodes remain authoritative',t=>{
  const {store,cognition}=fixture(t);const initial=cognitionSnapshot(store,NOW),id='self.values';
  const file=join(cognition,initial.entries.find(entry=>entry.id===id)!.path);
  writeFileSync(file,readFileSync(file,'utf8').replace('重视诚实与边界','重视坦诚与边界'));
  assert.notEqual(cognitionRevision(store,NOW),initial.revision);
  assert.throws(()=>updateCognition(store,{id,body:'旧版本覆盖',expectedRevision:initial.revision},NOW),{code:'COGNITION_CONFLICT'});
  const before=cognitionRevision(store,NOW);
  const updated=updateCognition(store,{id,path:'原则/坦诚.md',body:'重视坦诚，也尊重别人不回答的选择。',summary:'坦诚并尊重边界',resident:true,expectedRevision:before},NOW);
  assert.equal(existsSync(file),false);assert.equal(readCognition(store,id,NOW).entry!.body,'重视坦诚，也尊重别人不回答的选择。');
  const created=updateCognition(store,{id:'likes.quiet',path:'喜好/安静.md',title:'安静的阅读环境',summary:'阅读时偏爱安静',scope:'preferences',body:'读长篇时喜欢安静，聚会时不要求安静。',recallCues:['阅读','图书馆'],expectedRevision:updated.revision},NOW);
  assert.equal(created.entries.find(entry=>entry.id==='likes.quiet')?.origin,'authored');
  assert.deepEqual(searchCognition(store,'图书馆',NOW).entries.map(entry=>entry.id),['likes.quiet']);
  assert.equal(cognitionRevision(store,NOW+60_000),created.revision,'clock alone does not invalidate a stable tree');
});

test('resident summaries, contextual excerpts and paged full text have separate bounded budgets',t=>{
  const {store,cognition}=fixture(t);ensureCognition(store,NOW);
  for(let i=0;i<35;i++)writeDocument(cognition,`偏好/${String(i).padStart(2,'0')}.md`,`preference.p${i}`,'喜欢安静。'.repeat(800),{title:`阅读环境${i}`,summary:'喜好安静的阅读环境',scope:'preferences',recallCues:['图书馆']});
  const context=selectCognition(store,'图书馆有什么喜好',NOW);
  assert.equal(context.resident.length,5);assert.ok(context.budget.residentBytes<=context.budget.residentMaxBytes);
  assert.ok(context.relevant.length>0&&context.relevant.length<=4);assert.ok(context.relevant.every(entry=>entry.bodyTruncated&&entry.bodyChars==='喜欢安静。'.repeat(800).length));
  assert.ok(Buffer.byteLength(JSON.stringify(context.relevant))<=context.budget.relevantMaxBytes+5);
  assert.ok(context.omitted.directory>0);assert.ok(context.directory.length<=24);
  const relevant=context.relevant[0];const first=readCognition(store,relevant.id,NOW,0,800),second=readCognition(store,relevant.id,NOW,first.nextOffset!,8000);
  assert.equal(first.hasMore,true);assert.equal(first.originalChars,'喜欢安静。'.repeat(800).length);assert.equal(first.entry!.body+second.entry!.body,'喜欢安静。'.repeat(800));
  let next:number|null=0;const ids:string[]=[];
  do{const page=listCognition(store,NOW,{offset:next,limit:50});ids.push(...page.entries.map(entry=>entry.id));next=page.nextOffset;}while(next!==null);
  assert.equal(ids.length,40);assert.equal(new Set(ids).size,40);
  assert.equal(selectCognition(store,'完全无关联的火箭轨道',NOW).relevant.length,0);
});

test('oversized resident configuration is rejected before write and external overflow is explicit',t=>{
  const {store,cognition}=fixture(t);const before=cognitionRevision(store,NOW);
  assert.throws(()=>updateCognition(store,{id:'too.large',body:'正文',summary:'常驻'.repeat(300),recallCues:Array(12).fill('线索'.repeat(80)),resident:true,expectedRevision:before},NOW),{code:'COGNITION_BUDGET'});
  assert.equal(cognitionRevision(store,NOW),before);assert.equal(existsSync(join(cognition,'too.large.md')),false);
  writeDocument(cognition,'oversized.md','too.large','正文',{summary:'常驻'.repeat(300),resident:true,recallCues:Array(12).fill('线索'.repeat(80))});
  assert.throws(()=>selectCognition(store,'常驻',NOW),{code:'COGNITION_BUDGET'});
  assert.ok(cognitionSnapshot(store,NOW).entries.some(entry=>entry.id==='too.large'),'local inspection can still locate the overflowing document');
});

test('unsafe paths, symlinks, duplicate ids and invalid files never enter cognition context',t=>{
  const {store,root,cognition}=fixture(t);ensureCognition(store,NOW);const outside=join(root,'outside.md');writeFileSync(outside,'PRIVATE OUTSIDE CONTENT');
  symlinkSync(outside,join(cognition,'leak.md'));symlinkSync(root,join(cognition,'linked-folder'));
  writeDocument(cognition,'a.md','duplicate.id','first copy');writeDocument(cognition,'b.md','duplicate.id','second copy');
  writeDocument(cognition,'forged.md','forged.learned','pretend reviewed',{origin:'learned'});writeFileSync(join(cognition,'broken.md'),'not frontmatter');
  const snapshot=cognitionSnapshot(store,NOW);
  assert.ok(snapshot.issues.some(issue=>issue.code==='duplicate_id'));assert.equal(snapshot.entries.some(entry=>entry.id==='duplicate.id'),false);
  assert.equal(JSON.stringify(snapshot).includes('PRIVATE OUTSIDE CONTENT'),false);assert.equal(JSON.stringify(selectCognition(store,'copy',NOW)).includes('first copy'),false);
  for(const path of ['../outside.md','/tmp/outside.md','linked-folder/new.md','leak.md','a\\b.md','.hidden/file.md'])assert.throws(()=>updateCognition(store,{id:'unsafe.path',path,body:'bad',expectedRevision:snapshot.revision},NOW));
  assert.equal(readFileSync(outside,'utf8'),'PRIVATE OUTSIDE CONTENT');
});

test('learned cognition requires the current stable self-knowledge revision and an actual completed review',t=>{
  const {store,cognition}=fixture(t);const initial=cognitionRevision(store,NOW);
  memory(store,'unreviewed');assert.equal(cognitionRevision(store,NOW),initial);assert.equal(cognitionSnapshot(store,NOW).entries.some(entry=>entry.origin==='learned'),false);
  memory(store,'reviewed',{reviewed:true});const snapshot=cognitionSnapshot(store,NOW);
  const learned=snapshot.entries.filter(entry=>entry.origin==='learned');assert.equal(learned.length,1);assert.equal(learned[0].id,'memory:reviewed');assert.deepEqual(learned[0].sourceIds,['source-reviewed']);assert.equal(learned[0].resident,false);
  assert.equal(existsSync(join(cognition,'后天认识')),false,'learning is a read-only memory projection, never a second authoritative file');
  assert.throws(()=>updateCognition(store,{id:'memory:reviewed',body:'不能通过认知编辑覆盖',expectedRevision:snapshot.revision},NOW),{code:'COGNITION_READ_ONLY'});
  const row=store.db.prepare('SELECT body FROM memory_items WHERE key=?').get('reviewed')!;const body=JSON.parse(String(row.body));body.revision++;body.content='未经复核的新内容';store.db.prepare('UPDATE memory_items SET body=? WHERE key=?').run(JSON.stringify(body),'reviewed');
  assert.equal(readCognition(store,'memory:reviewed',NOW).entry,null);assert.notEqual(cognitionRevision(store,NOW),snapshot.revision);
});

test('reviewed recent records and non-self memories stay outside cognition, forgotten sources invalidate projection',t=>{
  const {store}=fixture(t);memory(store,'recent',{reviewed:true,change:{layer:'recent',retention:'dated'}});memory(store,'impression',{reviewed:true,change:{kind:'impression'}});memory(store,'self',{reviewed:true});
  assert.deepEqual(cognitionSnapshot(store,NOW).entries.filter(entry=>entry.origin==='learned').map(entry=>entry.memoryKey),['self']);
  const before=cognitionRevision(store,NOW);suppressMemory(store,'self',null,NOW);
  assert.notEqual(cognitionRevision(store,NOW),before);assert.equal(searchCognition(store,'诚实地表达',NOW).entries.some(entry=>entry.origin==='learned'),false);
});

test('recall-only learned cognition leaves automatic context while its reviewed explicit read stays available',t=>{
  const {store}=fixture(t);memory(store,'reviewed',{reviewed:true});
  const raw=store.db.prepare('SELECT body FROM memory_items WHERE key=?').get('reviewed');
  assert.ok(selectCognition(store,'诚实地表达',NOW).relevant.some(entry=>entry.id==='memory:reviewed'));
  setMemoryAccess(store,'reviewed','recall_only',NOW+1);
  const automatic=selectCognition(store,'诚实地表达',NOW+1);assert.ok(!automatic.relevant.some(entry=>entry.id==='memory:reviewed'));assert.ok(!automatic.directory.some(entry=>entry.id==='memory:reviewed'));
  assert.equal(store.db.prepare('SELECT body FROM memory_items WHERE key=?').get('reviewed')!.body,raw!.body);
  assert.equal(readCognition(store,'memory:reviewed',NOW+1).entry?.body,'我重视诚实地表达自己的感受。');
  assert.ok(searchCognition(store,'诚实地表达',NOW+1).entries.some(entry=>entry.id==='memory:reviewed'));
  setMemoryAccess(store,'reviewed','automatic',NOW+2);assert.ok(selectCognition(store,'诚实地表达',NOW+2).relevant.some(entry=>entry.id==='memory:reviewed'));
});

test('a reviewed self-belief corrected on its exact evidence leaves automatic cognition but stays explicitly historical',t=>{
  const {store}=fixture(t);memory(store,'reviewed',{reviewed:true});const before=cognitionRevision(store,NOW);
  const old='我重视诚实地表达自己的感受。';
  for(const [index,text] of [old,'我仍重视真实感受，也要考虑表达的时机，不能把坦率当作伤人的理由。'].entries()){
    const at=NOW+index,event=store.enqueue('observation',{observations:[]},`self:${index}`,at).eventId,run=`self-run:${index}`;
    store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(run,event,at);
    commitUnderstandings(store,[{subject:'自己',kind:'self',aspect:'坦率的边界',text,...(index?{corrects:old}:{})}],{runId:run,triggerEventId:event,sourceIds:['source-reviewed']},at);
    store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,run);
  }
  const selected=selectCognition(store,'诚实地表达',NOW+2);assert.ok(!selected.relevant.some(entry=>entry.id==='memory:reviewed'));assert.ok(!selected.directory.some(entry=>entry.id==='memory:reviewed'));
  assert.match(readCognition(store,'memory:reviewed',NOW+2).entry!.body,/当时对自己的理解/);
  assert.ok(readCognition(store,'memory:reviewed',NOW+2).entry!.body.endsWith(old));assert.notEqual(cognitionRevision(store,NOW+2),before);
});

test('changing a reviewed source invalidates its learned projection even when the memory itself did not change',t=>{
  const {store}=fixture(t),event=store.enqueue('user_message',{text:'这是用于核对认识来源的已知旧输入。'},'raw-source',NOW);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(event.eventId);
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run('raw-source','这是用于核对认识来源的已知旧输入。',NOW,event.eventId);
  memory(store,'source-edited',{reviewed:true,sourceId:`event:${event.eventId}`});const before=cognitionRevision(store,NOW);
  // Legacy raw events are mutable transport records; the novel itself stays append-only.
  store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify({text:'来源原文已改变，不能继续使用旧复核。'}),event.eventId);
  assert.notEqual(cognitionRevision(store,NOW),before);assert.equal(readCognition(store,'memory:source-edited',NOW).entry,null);
});

test('learned records follow source visibility and current input scope; knownBy cannot grant awareness',t=>{
  const {store}=fixture(t);
  const user=(id:string,content:string,status:string)=>{const eventId=store.enqueue('user_message',{text:content},id,NOW).eventId;store.db.prepare('UPDATE events SET status=? WHERE id=?').run(status,eventId);store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(id,content,NOW,eventId);const entry=appendNovel(store,{id,at:NOW,sourceEventId:eventId,author:'user',kind:'user_message',text:content,knownBy:['character','user'],sourceIds:[]});return{eventId,entry};};
  const first=user('first-input','先前真实获知的内容','done');const later=user('later-input','后面才出现的认识材料','done');
  memory(store,'later-source',{reviewed:true,sourceId:later.entry.id});
  assert.ok(readCognition(store,'memory:later-source',NOW).entry);
  assert.equal(readCognition(store,'memory:later-source',NOW,0,4000,first.eventId).entry,null);
  assert.equal(selectCognition(store,'认识材料',NOW,first.eventId).directory.some(entry=>entry.id==='memory:later-source'),false);
  const before=cognitionRevision(store,NOW);store.db.prepare("UPDATE events SET status='superseded' WHERE id=?").run(later.eventId);
  assert.equal(readCognition(store,'memory:later-source',NOW).entry,null);assert.notEqual(cognitionRevision(store,NOW),before);
  const unseen=user('unseen','未读私密内容','unread');assert.throws(()=>memory(store,'unread-source',{reviewed:true,sourceId:unseen.entry.id}));
});

test('saved contexts report immutable actual model inputs rather than reconstructing from edited files',t=>{
  const {store}=fixture(t);const cognition=selectCognition(store,'诚实',NOW);recordMemoryContext(store,'sent-run',{cognition},'actual prompt',NOW);
  const old=cognition.revision;updateCognition(store,{id:'self.values',body:'修改后的原则',summary:'修改后的原则',expectedRevision:old},NOW+1);
  const current=cognitionSnapshot(store,NOW+1);assert.notEqual(current.revision,old);assert.equal(current.contexts.length,1);assert.deepEqual(current.contexts[0].cognition,cognition);assert.equal(current.contexts[0].runId,'sent-run');
});

test('version audit retains before and after without overriding files or inventing external edit timestamps',t=>{
  const {store,cognition}=fixture(t);const initial=cognitionSnapshot(store,NOW);
  const id='self.values',entry=initial.entries.find(entry=>entry.id===id)!;
  const saved=updateCognition(store,{id,body:'不同的原则',summary:'新的原则',expectedRevision:initial.revision},NOW+10);
  assert.equal(saved.entries.find(entry=>entry.id===id)?.origin,'authored');
  const record=saved.history.find(row=>row.entryId===id)!;assert.equal(record.source,'file_write');assert.equal(record.before.body,entry.body);assert.equal(record.after.body,'不同的原则');
  writeFileSync(join(cognition,entry.path),readFileSync(join(cognition,entry.path),'utf8').replace('不同的原则','另一个原则'));
  const observed=cognitionSnapshot(store,NOW+20).history[0];assert.equal(observed.source,'file_observed');assert.equal(observed.at,NOW+20);assert.equal(observed.after.body,'另一个原则');
  const n=cognitionSnapshot(store,NOW+20).history.length;assert.equal(cognitionSnapshot(store,NOW+30).history.length,n,'polling does not generate duplicate versions');
});
