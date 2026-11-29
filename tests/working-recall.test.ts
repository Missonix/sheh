import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Kernel } from '../src/kernel.ts';
import { appendNovel,characterNarrativeContext } from '../src/narrative-store.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { readWorkingRecalls } from '../src/working-recall.ts';
import { cognitionRevision,listCognition } from '../src/cognition-store.ts';
import { applyWorkingContext } from '../src/working-context.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import type { Store } from '../src/store.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const MINUTE=60000;
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-working-recall-')),kernel=new Kernel(root);
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('alice'),now=kernel.now(store);migrateNarrative(store,now);
  store.db.prepare("UPDATE events SET status='done'").run();
  const original=store.enqueue('observation',{observations:[]},'original',now-1000).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(original);
  appendNovel(store,{id:'known-bookshop',sourceEventId:original,at:now-1000,kind:'perception',author:'perception',text:'老书店的木门今天已经修好，这是亲眼看到的。',knownBy:['character'],sourceIds:[]});
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  return{store,kernel,now,original};
}
async function receipt(kernel:Kernel,store:Store,now:number,origin:string,tool='search_experiences',args:Record<string,string>={query:'老书店'}){
  const id=randomUUID();store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,status,created_at) VALUES (?,?,?,?,'requested',?)").run(id,origin,tool,JSON.stringify(args),now);
  await kernel.processAction(store,now);
  const event=store.db.prepare('SELECT id FROM events WHERE dedup=?').get(`tool:${id}`) as {id:string};
  return{id,eventId:event.id,consume(){store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(event.id);}};
}

test('real acquired recall receipt survives the next context assembly for fifteen minutes, without entering ordinary history',async t=>{
  const {store,kernel,now,original}=await fixture(t),call=await receipt(kernel,store,now,original);
  assert.deepEqual(readWorkingRecalls(store,now+1),[],'a queued receipt has not yet entered a completed role turn');
  call.consume();
  assert.equal(characterNarrativeContext(store,now+1).recentExperience.some(entry=>entry.kind==='tool_result'),false,'ordinary history intentionally excludes recall');
  const changeCount=store.db.prepare('SELECT total_changes() AS n').get()!.n;
  const read=readWorkingRecalls(store,now+MINUTE);
  assert.equal(read.length,1);assert.match(JSON.stringify(read[0].details),/老书店/);
  assert.equal(store.db.prepare('SELECT total_changes() AS n').get()!.n,changeCount,'temporary reader is SELECT-only');
  const context:CharacterContext={instanceId:'alice',now:now+MINUTE,persona:store.persona,state:store.state,trigger:{id:'later',kind:'wake',body:{},createdAt:now+MINUTE},
    narrative:characterNarrativeContext(store,now+MINUTE),memories:[],recentMessages:[],availableTools:[]};
  // The actual next-turn integration must include the retained receipt, while
  // first-person source projection continues to remove private engineering IDs.
  applyWorkingContext(store,context);
  assert.ok(context.narrative.recentExperience.some(entry=>entry.sourceEventId===call.eventId));
  assert.match(prepareCharacterPrompt(context).prompt,/老书店/);
  assert.equal(readWorkingRecalls(store,now+15*MINUTE).length,0);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM narrative_entries WHERE id=?").get(`tool-result:${call.id}`)!.n,1,'expiry never deletes audit');
});

test('suppressed sources and mismatched captured text invalidate a retained passage rather than replaying stale content',async t=>{
  const {store,kernel,now,original}=await fixture(t),call=await receipt(kernel,store,now,original);call.consume();
  assert.equal(readWorkingRecalls(store,now+1).length,1);
  const row=store.db.prepare('SELECT body FROM events WHERE id=?').get(call.eventId) as {body:string},body=JSON.parse(row.body);
  const changed=structuredClone(body);changed.output.entries[0].text='这段文字和原始来源已经不一致。';
  store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify(changed),call.eventId);
  store.db.prepare('UPDATE actions SET result=? WHERE id=?').run(JSON.stringify(changed.output),call.id);
  assert.equal(readWorkingRecalls(store,now+1).length,0,'ID existence alone is not proof the inspected text is still valid');
  store.db.prepare('UPDATE events SET body=? WHERE id=?').run(row.body,call.eventId);
  store.db.prepare('UPDATE actions SET result=? WHERE id=?').run(JSON.stringify(body.output),call.id);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('known-bookshop','test-forget',now);
  assert.equal(readWorkingRecalls(store,now+1).length,0);
});

test('later read messages cannot leak through a chain of tool receipts into an earlier input',async t=>{
  const {store,kernel,now}=await fixture(t);
  const first:any=await kernel.dispatch('send',{id:'alice',text:'较早的问题。'});
  const later:any=await kernel.dispatch('send',{id:'alice',text:'后来才提到老书店的消息。'});
  store.db.prepare("UPDATE events SET status='done' WHERE id IN (?,?)").run(first.eventId,later.eventId);
  const one=await receipt(kernel,store,now,later.eventId);one.consume();
  const two=await receipt(kernel,store,now,one.eventId);two.consume();
  assert.equal(readWorkingRecalls(store,now+1).length,2);
  assert.equal(readWorkingRecalls(store,now+1,{currentUserEventId:first.eventId}).length,0);
  store.set('context_cutoff',Number(store.db.prepare("SELECT max(id) AS n FROM messages WHERE direction='in'").get()!.n));
  assert.equal(readWorkingRecalls(store,now+1).length,0,'cleared user ancestry invalidates both receipts');
});

test('cognition recalls need the current cognition revision and every historical result needs a real matching action',async t=>{
  const {store,kernel,now,original}=await fixture(t);
  const entries=listCognition(store,now).entries;assert.ok(entries.length);
  const call=await receipt(kernel,store,now,original,'read_cognition',{id:entries[0]!.id});call.consume();
  const revision=cognitionRevision(store,now);
  assert.equal(readWorkingRecalls(store,now+1).length,0,'missing validation context does not replay a stale identity file');
  assert.equal(readWorkingRecalls(store,now+1,{cognitionRevision:revision}).length,1);
  assert.equal(readWorkingRecalls(store,now+1,{cognitionRevision:'changed-revision'}).length,0);
  store.db.prepare("UPDATE actions SET result='{}' WHERE id=?").run(call.id);
  assert.equal(readWorkingRecalls(store,now+1,{cognitionRevision:revision}).length,0,'a display record cannot manufacture a successful receipt');
});

test('unperceived and cutoff receipts remain audit-only even if an old knownBy label is present',async t=>{
  const {store,kernel,now,original}=await fixture(t),call=await receipt(kernel,store,now,original);call.consume();
  store.db.prepare("UPDATE events SET status='unperceived' WHERE id=?").run(call.eventId);
  assert.equal(readWorkingRecalls(store,now+1).length,0);
  call.consume();store.set('narrative_context_cutoff',Number(store.db.prepare('SELECT max(seq) AS n FROM narrative_entries').get()!.n));
  assert.equal(readWorkingRecalls(store,now+1).length,0);
});
