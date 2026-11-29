import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { buildMemoryConsolidationContext, commitMemoryConsolidation } from '../src/memory-store.ts';
import { cognitionDirectory, cognitionRevision, cognitionSnapshot, ensureCognition, listCognition, readCognition, searchCognition, selectCognition, updateCognition } from '../src/cognition-store.ts';

const NOW=Date.parse('2026-09-21T04:00:00Z');
function document(root:string,path:string,id:string,body:string,metadata:Record<string,unknown>={}){
  const target=join(root,path);mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,`---\n${JSON.stringify({schemaVersion:1,id,title:id,summary:'摘要',scope:'other',origin:'authored',resident:false,recallCues:[],...metadata},null,2)}\n---\n${body}`);
}
function fixture(t:any,{packageFiles=true}={}){
  const dir=mkdtempSync(join(tmpdir(),'ssai-cognition-package-')),store=new Store(join(dir,'instance'));
  store.set('config',{id:'fixture',provider:'demo',clock:'test',testNow:NOW});
  store.set('persona',{id:'fixture',version:1,name:'测试角色',identity:'画画的人',background:'旧自我介绍',personality:['谨慎'],values:['坦诚'],desires:['完成作品'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:8},initialGoals:[],initialEmotion:{valence:.2,arousal:.3,energy:.7}});
  store.set('state',{version:1,updatedAt:NOW,emotion:{valence:.2,arousal:.3,energy:.7},relationship:{trust:.3,familiarity:.2,affinity:.2},goals:[]});
  const root=cognitionDirectory(store);
  if(packageFiles){
    document(root,'CORE.md','self','ROOT-BODY-NOT-AUTO',{kind:'package',title:'自我认识',summary:'我重视坦诚和边界，对创作保持好奇，在独处和交流之间寻找合适的节奏。'});
    document(root,'偏好/TOPIC.md','self.preferences','TOPIC-BODY-NOT-AUTO',{kind:'topic',parentId:'self',title:'偏好与厌恶',summary:'在日常生活中留意舒适和不适',scope:'preferences',resident:true});
    document(root,'偏好/饮料.md','self.drinks','HIDDEN-COFFEE-BODY：下午会留意咖啡的影响。',{kind:'detail',parentId:'self.preferences',title:'饮料',summary:'怎样选择 coffee',recallCues:['espresso'],resident:true});
    document(root,'原则/TOPIC.md','self.values','VALUE-TOPIC-BODY',{kind:'topic',parentId:'self',title:'价值与原则',summary:'坦诚、尊重和个人边界',scope:'values'});
    document(root,'原则/边界.md','self.boundaries','BOUNDARIES-ONLY-DETAIL',{kind:'detail',parentId:'self.values',title:'边界',summary:'不愿越过的 boundaries',scope:'boundaries'});
  }
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return{store,root};
}

test('fresh instances bootstrap a progressive package from persona fields without inventing details or implicit hierarchy',t=>{
  const {store,root}=fixture(t,{packageFiles:false});ensureCognition(store,NOW);
  const initial=cognitionSnapshot(store,NOW),core=initial.entries.find(entry=>entry.kind==='package')!;
  assert.equal(initial.mode,'package');assert.equal(core.id,'self.core');assert.equal(core.path,'CORE.md');assert.equal(core.resident,true);
  assert.equal(core.summary,'测试角色；画画的人；谨慎；坦诚；完成作品。');assert.ok(core.summary.length<=300);assert.ok(!/[\r\n]/.test(core.summary));
  assert.equal(initial.entries.length,5);assert.ok(initial.entries.every(entry=>entry.origin==='persona'));
  const topics=initial.entries.filter(entry=>entry.kind==='topic');assert.equal(topics.length,4);assert.ok(topics.every(entry=>entry.parentId===core.id&&!entry.resident));
  assert.ok(topics.find(entry=>entry.id==='self.identity')?.body.includes('旧自我介绍'));assert.equal(initial.entries.some(entry=>entry.scope==='preferences'),false,'no invented preferences or biography');
  const context=selectCognition(store,'星际火箭',NOW);assert.deepEqual(context.resident.map(entry=>entry.id),['self.core']);assert.deepEqual(context.relevant,[]);assert.deepEqual(context.directory,[]);
  assert.throws(()=>updateCognition(store,{id:'new.untyped',body:'没有声明层级的文档',expectedRevision:initial.revision},NOW),{code:'COGNITION_INVALID'});
  assert.equal(cognitionRevision(store,NOW),initial.revision,'an untyped local write is not silently promoted into a topic');
  rmSync(join(root,'愿望/个人愿望.md'));store.set('persona',{...store.persona,desires:['后来的 persona 修改不覆盖文件']});
  const restarted=new Store(store.dir);try{ensureCognition(restarted,NOW+1);assert.equal(readCognition(restarted,'self.desires',NOW+1).entry,null);assert.equal(readCognition(restarted,'self.core',NOW+1).entry?.summary,core.summary);}finally{restarted.close();}
});

test('package context keeps only its one-sentence identity resident and follows metadata without reading bodies',t=>{
  const {store}=fixture(t),idle=selectCognition(store,'星际火箭',NOW);
  assert.equal(idle.mode,'package');assert.deepEqual(idle.resident.map(entry=>entry.id),['self']);assert.deepEqual(idle.relevant,[]);assert.deepEqual(idle.directory,[]);
  assert.ok(Buffer.byteLength(JSON.stringify(idle))<2000);assert.ok(!JSON.stringify(idle).includes('ROOT-BODY-NOT-AUTO'));
  const coffee=selectCognition(store,'espresso',NOW);assert.deepEqual(coffee.directory.map(entry=>entry.id),['self.preferences']);
  assert.ok(coffee.directory.every(entry=>!('body' in entry)&&entry.kind==='topic'&&!entry.resident));
  assert.equal(JSON.stringify(coffee).includes('HIDDEN-COFFEE-BODY'),false);assert.equal(JSON.stringify(coffee).includes('TOPIC-BODY-NOT-AUTO'),false);
  assert.deepEqual(selectCognition(store,'HIDDEN-COFFEE-BODY',NOW).directory,[],'body-only terms cannot trigger automatic loading');
});

test('topic discovery is bounded; parents list children and scoped search only returns matching summaries',t=>{
  const {store,root}=fixture(t);
  assert.deepEqual(listCognition(store,NOW).entries.map(entry=>entry.id).sort(),['self.preferences','self.values']);
  assert.deepEqual(listCognition(store,NOW,{parentId:'self'}).entries.map(entry=>entry.id).sort(),['self.preferences','self.values']);
  assert.deepEqual(listCognition(store,NOW,{parentId:'self.preferences'}).entries.map(entry=>entry.id),['self.drinks']);
  assert.equal(listCognition(store,NOW,{parentId:'does.not.exist'}).total,0);
  assert.deepEqual(searchCognition(store,'HIDDEN-COFFEE-BODY',NOW,{parentId:'self'}).entries.map(entry=>entry.id),['self.drinks']);
  assert.deepEqual(searchCognition(store,'HIDDEN-COFFEE-BODY',NOW,{parentId:'self.values'}).entries,[]);
  assert.equal(searchCognition(store,'coffee',NOW,{parentId:'does.not.exist'}).total,0);
  assert.ok(searchCognition(store,'coffee',NOW,{parentId:'self.preferences'}).entries.every(entry=>!('body' in entry)));
  for(let i=0;i<10;i++)document(root,`扩展/${i}.md`,`topic.p${i}`,'DO-NOT-LOAD',{kind:'topic',parentId:'self',summary:'sharedquery'});
  const result=selectCognition(store,'sharedquery',NOW);assert.equal(result.directory.length,6);assert.equal(result.omitted.directory,4);
});

test('explicit reading returns one node at a time, with pagination but without recursive loading',t=>{
  const {store}=fixture(t),root=readCognition(store,'self',NOW),topic=readCognition(store,'self.preferences',NOW);
  assert.equal(root.entry?.body,'ROOT-BODY-NOT-AUTO');assert.equal(topic.entry?.body,'TOPIC-BODY-NOT-AUTO');assert.ok(!JSON.stringify(topic).includes('HIDDEN-COFFEE-BODY'));
  const part=readCognition(store,'self.drinks',NOW,0,12);assert.equal(part.hasMore,true);
  const rest=readCognition(store,'self.drinks',NOW,part.nextOffset!,8000);
  assert.equal(part.entry!.body+rest.entry!.body,'HIDDEN-COFFEE-BODY：下午会留意咖啡的影响。');
  assert.equal(readCognition(store,'does.not.exist',NOW).entry,null);
});

test('orphan, cyclic, duplicate and untyped descendants cannot become available via any model-facing path',t=>{
  const {store,root}=fixture(t);
  document(root,'坏资料/无父级.md','bad.orphan','SECRET-ORPHAN',{kind:'detail',parentId:'missing',summary:'SECRET-ORPHAN'});
  document(root,'坏资料/循环一.md','bad.cycle.a','SECRET-CYCLE',{kind:'topic',parentId:'bad.cycle.b',summary:'SECRET-CYCLE'});
  document(root,'坏资料/循环二.md','bad.cycle.b','SECRET-CYCLE',{kind:'topic',parentId:'bad.cycle.a',summary:'SECRET-CYCLE'});
  document(root,'坏资料/旧格式.md','bad.legacy','SECRET-LEGACY',{summary:'SECRET-LEGACY',resident:true});
  document(root,'坏资料/重复一.md','bad.duplicate','SECRET-DUPLICATE',{kind:'topic',parentId:'self',summary:'SECRET-DUPLICATE'});
  document(root,'坏资料/重复二.md','bad.duplicate','SECRET-DUPLICATE',{kind:'topic',parentId:'self',summary:'SECRET-DUPLICATE'});
  document(root,'坏资料/失效父级.md','bad.child','SECRET-CHILD',{kind:'detail',parentId:'bad.duplicate',summary:'SECRET-CHILD'});
  const current=cognitionSnapshot(store,NOW);assert.ok(current.issues.some(issue=>issue.code==='invalid_parent'));assert.ok(current.issues.some(issue=>issue.code==='duplicate_id'));
  assert.equal(current.entries.filter(entry=>entry.id.startsWith('bad.')).length,0);
  assert.equal(searchCognition(store,'SECRET',NOW).total,0);assert.equal(readCognition(store,'bad.legacy',NOW).entry,null);
  assert.deepEqual(selectCognition(store,'SECRET',NOW).directory,[]);assert.equal(listCognition(store,NOW,{parentId:'bad.duplicate'}).total,0);
});

test('missing or malformed root remains package mode across restarts and never falls back to legacy residents',t=>{
  const {store,root}=fixture(t);const initial=cognitionRevision(store,NOW);
  rmSync(join(root,'CORE.md'));
  document(root,'偏好/TOPIC.md','self.preferences','SECRET-LEGACY',{summary:'SECRET-LEGACY',resident:true});
  document(root,'原则/TOPIC.md','self.values','SECRET-LEGACY',{summary:'SECRET-LEGACY',resident:true});
  const reopened=new Store(store.dir);
  try{
    const missing=cognitionSnapshot(reopened,NOW+1);assert.equal(missing.mode,'package');assert.equal(missing.entries.length,0);assert.notEqual(missing.revision,initial);
    assert.throws(()=>selectCognition(reopened,'SECRET',NOW+1),{code:'COGNITION_INVALID'});
    assert.equal(searchCognition(reopened,'SECRET',NOW+1).total,0);assert.equal(readCognition(reopened,'self.preferences',NOW+1).entry,null);
    writeFileSync(join(root,'CORE.md'),'broken root');assert.equal(cognitionSnapshot(reopened,NOW+2).entries.length,0);
    rmSync(root,{recursive:true});ensureCognition(reopened,NOW+3);assert.equal(cognitionSnapshot(reopened,NOW+3).entries.length,0,'root deletion cannot reseed legacy persona');
  }finally{reopened.close();}
});

test('malformed package on first access is adopted as invalid without silently bootstrapping legacy files',t=>{
  const {store,root}=fixture(t,{packageFiles:false});mkdirSync(root,{recursive:true});writeFileSync(join(root,'CORE.md'),'not frontmatter');
  document(root,'legacy.md','old.identity','SECRET-LEGACY',{resident:true,summary:'SECRET-LEGACY'});
  ensureCognition(store,NOW);assert.equal(cognitionSnapshot(store,NOW).mode,'package');assert.equal(cognitionSnapshot(store,NOW).entries.length,0);
  assert.throws(()=>selectCognition(store,'SECRET',NOW),{code:'COGNITION_INVALID'});assert.equal(store.get('cognition_package_v1')!==null,true);
});

test('package root must be unique, at CORE.md, parentless, and have a short single-paragraph summary',t=>{
  const {store,root}=fixture(t);
  document(root,'额外包.md','second.root','OTHER-PACKAGE',{kind:'package',summary:'另一段摘要'});
  assert.equal(cognitionSnapshot(store,NOW).entries.length,0);
  rmSync(join(root,'额外包.md'));
  for(const metadata of [{summary:''},{summary:'长'.repeat(301)},{summary:'第一段\n第二段'},{parentId:'self.values'},{kind:'topic',parentId:'self.values'}]){
    document(root,'CORE.md','self','ROOT',{kind:'package',summary:'有效摘要',...metadata});
    assert.equal(cognitionSnapshot(store,NOW).entries.length,0);assert.throws(()=>selectCognition(store,'摘要',NOW),{code:'COGNITION_INVALID'});
  }
  rmSync(join(root,'CORE.md'));document(root,'另一个位置.md','self','ROOT',{kind:'package',summary:'有效摘要'});
  assert.equal(cognitionSnapshot(store,NOW).entries.length,0);
});

test('file and local helper edits retain package metadata and invalidate stale versions without expanding context',t=>{
  const {store,root}=fixture(t),initial=cognitionRevision(store,NOW);
  const changed=updateCognition(store,{id:'self.drinks',body:'修订后的 coffee 内容。',expectedRevision:initial},NOW+1);
  const detail=changed.entries.find(entry=>entry.id==='self.drinks')!;assert.equal(detail.kind,'detail');assert.equal(detail.parentId,'self.preferences');assert.equal(detail.resident,false);
  assert.notEqual(changed.revision,initial);assert.throws(()=>updateCognition(store,{id:'self.drinks',body:'旧写入',expectedRevision:initial},NOW+2),{code:'COGNITION_CONFLICT'});
  const added=updateCognition(store,{id:'self.music',path:'偏好/音乐.md',kind:'detail',parentId:'self.preferences',body:'听音乐时会留意配器。',summary:'music',expectedRevision:changed.revision},NOW+2);
  assert.equal(added.entries.find(entry=>entry.id==='self.music')?.kind,'detail');assert.deepEqual(selectCognition(store,'music',NOW+2).directory.map(entry=>entry.id),['self.preferences']);
  const previous=added.revision;assert.throws(()=>updateCognition(store,{id:'bad.parent',kind:'detail',parentId:'missing',body:'无效',expectedRevision:previous},NOW+3),{code:'COGNITION_INVALID'});assert.equal(cognitionRevision(store,NOW+3),previous);
  const path=join(root,'偏好/音乐.md');writeFileSync(path,readFileSync(path,'utf8').replace('配器','节奏'));assert.notEqual(cognitionRevision(store,NOW+4),previous);
  const restarted=new Store(store.dir);try{assert.equal(selectCognition(restarted,'星际火箭',NOW+5).mode,'package');assert.equal(selectCognition(restarted,'星际火箭',NOW+5).resident.length,1);}finally{restarted.close();}
});

test('reviewed learned cognition remains discoverable without becoming constant context or bypassing parent scope',t=>{
  const {store}=fixture(t);const source='source-self';appendNovel(store,{id:source,at:NOW,sourceEventId:source,author:'character',kind:'psychology',text:'多次创作的取舍让我确认，我在表达真实感受时更踏实。',knownBy:['character'],sourceIds:[]});
  const context=buildMemoryConsolidationContext(store,NOW)!,job='reviewed-self';assert.ok(context);
  store.db.prepare("INSERT INTO memory_jobs(id,status,started_at,from_seq,through_seq,revision,snapshot,due_at) VALUES (?,'running',?,?,?,?,?,?)").run(job,NOW,context.fromSeq,context.throughSeq,context.revision,JSON.stringify(context),NOW);
  store.db.prepare("INSERT INTO memory_job_steps(id,job_id,run_id,kind,status,started_at,finished_at,input,output) VALUES (?,?,?,'review','completed',?,?,?,?)").run('review-self',job,'run-self',NOW,NOW,'{}',JSON.stringify({summary:'跨经历核对',changedKeys:['genuine']}));
  commitMemoryConsolidation(store,context,{summary:'稳定的自我认识',changes:[{operation:'upsert',key:'genuine',kind:'self_knowledge',layer:'long',retention:'stable',content:'genuine-self：表达真实感受让我更踏实。',reason:'长期选择形成的认识',sourceIds:[source],confidence:.9}]},job,NOW);
  assert.ok(listCognition(store,NOW).entries.some(entry=>entry.id==='memory:genuine'));assert.equal(searchCognition(store,'genuine-self',NOW).entries[0]?.id,'memory:genuine');
  assert.ok(readCognition(store,'memory:genuine',NOW).entry?.body.includes('genuine-self'));
  assert.deepEqual(searchCognition(store,'genuine-self',NOW,{parentId:'self.preferences'}).entries,[]);
  assert.ok(!JSON.stringify(selectCognition(store,'genuine-self',NOW)).includes('genuine-self'));
});
