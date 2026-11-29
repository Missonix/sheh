import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { cognitionDirectory, cognitionSnapshot, updateCognition } from '../src/cognition-store.ts';
import { buildCharacterPrompt, validateCharacterTurn } from '../src/character-narrative.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { characterNarrativeContext } from '../src/narrative-store.ts';
import { memoryEvidence } from '../src/memory-evidence.ts';
import { buildMemoryConsolidationContext, isMemoryConsolidationContextCurrent, commitMemoryConsolidation } from '../src/memory-store.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';

const quiet=():CharacterTurn=>({psychology:{text:'根据实际已知内容考虑这件事。'},speech:[],actions:[],nextWakeMinutes:120});
const provider=(decide:NarrativeProvider['decideCharacter']):NarrativeProvider=>({
  narrate:async()=>({decision:{summary:'没有新的外部变化。',paragraphs:[],cast:[],continuity:'环境平静。',nextEventMinutes:120}}),
  perceive:async()=>({decision:{summary:'没有新的感知。',observations:[]}}),decideCharacter:decide,
});
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-cognition-kernel-')),kernel=new Kernel(root);
  await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),now=kernel.now(store);migrateNarrative(store,now);
  // This suite also verifies deployed flat-tree compatibility. New instances
  // bootstrap packages; explicitly seed the legacy layout for these cases.
  const cognitionRoot=cognitionDirectory(store);mkdirSync(cognitionRoot,{recursive:true});
  for(const [id,path,body,scope] of [
    ['self.identity','identity.md',store.persona.identity,'identity'],
    ['self.personality','personality.md',store.persona.personality.join('；'),'personality'],
    ['self.values','values.md',store.persona.values.join('；'),'values'],
    ['self.desires','desires.md',store.persona.desires.join('；'),'desires'],
  ])writeFileSync(join(cognitionRoot,path),`---\n${JSON.stringify({schemaVersion:1,id,title:id,summary:body,scope,origin:'persona',resident:true,recallCues:[]})}\n---\n${body}`);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  store.set('next_wake_at',now+86_400_000);store.set('next_narrative_at',now+86_400_000);
  kernel.narrativeProviders.set('fixture',provider(async ctx=>validateCharacterTurn(quiet(),ctx)));
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  return{kernel,store,now,async send(text:string){return await kernel.dispatch('send',{id:'fixture',text}) as any;},tick:()=>kernel.tickInstance('fixture')};
}
async function addPreference(f:Awaited<ReturnType<typeof fixture>>,body='我喜欢苦味咖啡，但睡前会避开。'){
  const current=cognitionSnapshot(f.store,f.now);
  return updateCognition(f.store,{id:'self.coffee',path:'喜好/咖啡.md',title:'咖啡',summary:body,body,scope:'preferences',recallCues:['咖啡','饮料'],expectedRevision:current.revision},f.now);
}

test('cognition is in the actual captured prompt and replaces old persona prose',async t=>{
  const f=await fixture(t);await addPreference(f);let seen!:CharacterContext;
  f.kernel.narrativeProviders.set('fixture',provider(async ctx=>{seen=ctx;return validateCharacterTurn(quiet(),ctx);}));
  await f.send('你对咖啡有什么偏好？');await f.tick();
  assert.ok(seen.availableTools.includes('read_cognition'));
  assert.ok(seen.cognition?.relevant.some(entry=>entry.id==='self.coffee'));
  const record=f.store.db.prepare('SELECT input,prompt,audit FROM memory_contexts ORDER BY created_at DESC,rowid DESC LIMIT 1').get() as {input:string;prompt:string;audit:string};
  const actual=JSON.parse(record.input);assert.ok(actual.cognition.relevant.some((entry:any)=>entry.body.includes('苦味咖啡')));
  assert.equal(actual.persona.personality,undefined);assert.equal(actual.persona.values,undefined);
  assert.equal(record.prompt,buildCharacterPrompt(seen),'the audit preserves the full prompt for the context passed to the provider');
  assert.equal(actual.cognition.revision,undefined);assert.equal(actual.cognition.relevant[0].id,undefined);
  assert.doesNotMatch(record.prompt,/self\.coffee|喜好\/咖啡\.md/);
  const audit=JSON.parse(record.audit);
  assert.equal(audit.cognition.revision,cognitionSnapshot(f.store,f.now).revision);
  assert.ok(audit.cognition.relevant.some((entry:any)=>entry.id==='self.coffee'&&entry.path==='喜好/咖啡.md'));
  assert.ok(cognitionSnapshot(f.store,f.now).contexts.some((ctx:any)=>ctx.cognition?.revision===audit.cognition.revision||ctx.revision===audit.cognition.revision));
});

test('a packaged turn and background consolidation share only overview and related topic summaries',async t=>{
  const f=await fixture(t),root=cognitionDirectory(f.store);rmSync(root,{recursive:true});mkdirSync(root,{recursive:true});
  const write=(path:string,meta:Record<string,unknown>,body:string)=>writeFileSync(join(root,path),`---\n${JSON.stringify({schemaVersion:1,title:'诚实',summary:'诚实与承诺',scope:'values',origin:'authored',resident:false,recallCues:['诚实','承诺'],...meta})}\n---\n${body}`);
  write('CORE.md',{id:'self.core',kind:'package',summary:'我在意坦诚和独立思考。'},'UNREAD_PACKAGE_BODY');
  write('values.md',{id:'self.values',kind:'topic',parentId:'self.core'},'UNREAD_TOPIC_BODY');
  write('detail.md',{id:'self.values.promise',kind:'detail',parentId:'self.values'},'ONLY_EXPLICIT_READ_REVEALS_THIS');
  let seen!:CharacterContext;
  f.kernel.narrativeProviders.set('fixture',provider(async ctx=>{seen=ctx;return validateCharacterTurn({...quiet(),actions:[{kind:'tool',tool:'list_cognition',args:{parentId:'self.values'}}]},ctx);}));
  await f.send('你对诚实的承诺怎么看？');await f.tick();
  assert.equal(seen.cognition!.mode,'package');assert.deepEqual(seen.cognition!.resident.map(e=>e.id),['self.core']);
  assert.deepEqual(seen.cognition!.relevant,[]);assert.ok(seen.cognition!.directory.some(e=>e.id==='self.values'));
  await f.kernel.processAction(f.store,f.now);
  const receipt=JSON.parse(String(f.store.db.prepare("SELECT body FROM events WHERE kind='tool_result' ORDER BY rowid DESC LIMIT 1").get()!.body));
  assert.equal(receipt.status,'succeeded');assert.deepEqual(receipt.output.entries.map((e:any)=>e.id),['self.values.promise']);
  assert.doesNotMatch(JSON.stringify(receipt.output),/ONLY_EXPLICIT_READ_REVEALS_THIS/);
  const memory=buildMemoryConsolidationContext(f.store,f.now)!;assert.ok(memory);
  assert.deepEqual(memory.cognition!.resident.map(e=>e.id),['self.core']);assert.ok(memory.cognition!.related.some(e=>e.id==='self.values'));
  assert.doesNotMatch(JSON.stringify(memory),/UNREAD_PACKAGE_BODY|UNREAD_TOPIC_BODY|ONLY_EXPLICIT_READ_REVEALS_THIS/);
});

test('editing a file during inference rejects all old speech and actions without losing the input',async t=>{
  const f=await fixture(t);await addPreference(f);
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>entered=r),finish=new Promise<void>(r=>release=r);
  f.kernel.narrativeProviders.set('fixture',provider(async ctx=>{entered();await finish;return validateCharacterTurn({...quiet(),speech:[{to:'user',text:'这条旧回复不应发出。'}],actions:[{kind:'tool',tool:'write_note',args:{path:'old.md',content:'旧决定'}}]},ctx);}));
  const input=await f.send('聊聊咖啡。'),running=f.tick();await started;
  const file=join(cognitionDirectory(f.store),'喜好/咖啡.md');writeFileSync(file,readFileSync(file,'utf8').replaceAll('苦味咖啡','清淡茶饮'));
  release();await running;
  assert.equal(f.store.messages().filter(m=>m.direction==='out').length,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM actions').get()!.n,0);
  assert.equal(f.store.db.prepare('SELECT status FROM events WHERE id=?').get(input.eventId)!.status,'pending');
  assert.equal(f.store.db.prepare('SELECT status FROM runs ORDER BY rowid DESC LIMIT 1').get()!.status,'stale');
});

test('local file writes change cognition without discarding conversation history; stale edits are rejected',async t=>{
  const f=await fixture(t),before=await addPreference(f);await f.send('保留这条用户历史');await f.tick();
  const count=f.store.messages().length;
  const newer=updateCognition(f.store,{id:'self.coffee',body:'修改后的认识。',summary:'修改后的认识。',expectedRevision:before.revision},f.now);
  assert.notEqual(newer.revision,before.revision);assert.equal(f.store.messages().length,count);
  assert.throws(()=>updateCognition(f.store,{id:'self.coffee',body:'覆盖别人的修改。',expectedRevision:before.revision},f.now),{code:'COGNITION_CONFLICT'});
});

test('real cognition tools have receipts, never create new experience evidence, and revoked receipts leave active context',async t=>{
  const f=await fixture(t);await addPreference(f);let calls=0;
  f.kernel.narrativeProviders.set('fixture',provider(async ctx=>{calls++;return validateCharacterTurn({...quiet(),actions:ctx.trigger.kind==='user_message'?[{kind:'tool',tool:'read_cognition',args:{id:'self.coffee'}}]:[]},ctx);}));
  await f.send('仔细回想一下咖啡。');await f.tick();await f.kernel.processAction(f.store,f.now);
  const receipt=f.store.db.prepare("SELECT id,body FROM events WHERE kind='tool_result' ORDER BY rowid DESC LIMIT 1").get() as {id:string;body:string};
  const body=JSON.parse(receipt.body);assert.equal(body.status,'succeeded');assert.match(body.output.entry.body,/苦味咖啡/);
  assert.ok(memoryEvidence(f.store,f.now).every(entry=>!entry.id.includes(body.actionId)&&entry.sourceEventId!==receipt.id));
  await addPreference(f,'我最近改喝茶。');await f.tick();
  assert.equal(f.store.db.prepare('SELECT status FROM events WHERE id=?').get(receipt.id)!.status,'superseded');
  assert.equal(calls,1);
  const context=characterNarrativeContext(f.store,f.now);
  assert.ok(!context.recentExperience.some(entry=>entry.kind==='tool_result'&&entry.details?.tool==='read_cognition'));
});

test('deep sleep leaves queued cognition reads unexecuted',async t=>{
  const f=await fixture(t);await addPreference(f);
  f.kernel.narrativeProviders.set('fixture',provider(async ctx=>validateCharacterTurn({...quiet(),actions:[{kind:'tool',tool:'read_cognition',args:{id:'self.coffee'}}]},ctx)));
  await f.send('想想咖啡。');await f.tick();
  commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'睡眠测试'},'sleep-test','sleep-run',f.now-60*60_000);
  assert.equal(sleepSnapshot(f.store,f.now).stage,'deep');
  await f.kernel.processAction(f.store,f.now);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM events WHERE kind='tool_result'").get()!.n,0);
  assert.equal(f.store.db.prepare('SELECT status FROM actions ORDER BY rowid DESC LIMIT 1').get()!.status,'requested');
});

test('invalid external resident configuration preserves pending input without billing phantom model attempts',async t=>{
  const f=await fixture(t);const current=await addPreference(f),entry=current.entries.find(e=>e.id==='self.coffee')!;
  const path=join(cognitionDirectory(f.store),entry.path),raw=readFileSync(path,'utf8'),match=/^---\n([\s\S]*?)\n---\n/.exec(raw)!;
  const meta={...JSON.parse(match[1]),resident:true,summary:'常驻'.repeat(300),recallCues:Array(12).fill('长线索'.repeat(50))};
  writeFileSync(path,`---\n${JSON.stringify(meta)}\n---\n正文`);
  const sent=await f.send('不要丢掉这条消息。');await f.tick();
  const event=f.store.db.prepare('SELECT status,attempts,error FROM events WHERE id=?').get(sent.eventId)!;
  assert.equal(event.status,'pending');assert.equal(event.attempts,0);assert.match(String(event.error),/5000/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM runs').get()!.n,0);
});

test('consolidation uses current cognition and cannot commit after its authored source changes',async t=>{
  const f=await fixture(t);await addPreference(f);await f.send('这是提供整理证据的实际对话。');await f.tick();
  const original=cognitionSnapshot(f.store,f.now),value=original.entries.find(e=>e.id==='self.values')!;
  updateCognition(f.store,{id:value.id,body:'测试的新原则，不再使用旧 persona。',summary:'测试的新原则',expectedRevision:original.revision},f.now);
  const ctx=buildMemoryConsolidationContext(f.store,f.now)!;assert.ok(ctx);
  assert.ok(ctx.cognition?.resident.some(entry=>entry.summary==='测试的新原则'));assert.deepEqual(ctx.persona.values,[]);
  const before=cognitionSnapshot(f.store,f.now);
  updateCognition(f.store,{id:value.id,body:'再次改变的原则。',summary:'更新原则',expectedRevision:before.revision},f.now);
  assert.equal(isMemoryConsolidationContextCurrent(f.store,ctx),false);
  assert.throws(()=>commitMemoryConsolidation(f.store,ctx,{summary:'旧整理不应生效',changes:[]},'stale-cognition-job',f.now),/stale/);
});
