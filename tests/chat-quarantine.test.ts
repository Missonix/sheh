import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona,createInitialState } from '../src/domain.ts';
import { appendNovel,characterNarrativeContext,narratorContext } from '../src/narrative-store.ts';
import { acquireMessage } from '../src/message-awareness.ts';
import { quarantineChatMessages,buildMemoryConsolidationContext,commitMemoryConsolidation,queryMemories } from '../src/memory-store.ts';
import { resolveFullMemoryEvidence } from '../src/memory-evidence.ts';
import { syncWorkingMemory,projectWorkingMemory } from '../src/working-memory.ts';

const now=Date.parse('2026-10-31T05:00:00Z');
const persona=await loadPersona(new URL('../characters/linche.json',import.meta.url).pathname);
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-chat-quarantine-')),store=new Store(dir);
  store.set('config',{id:'fixture',provider:'demo',lifeEngine:'narrative',lifeEnabled:true});
  store.set('persona',persona);store.set('state',createInitialState(persona,now));
  store.set('working_memory_budget_config',{modelId:'fixture',contextWindow:18000,maxOutputTokens:1000,protocolTokens:500,incomingReserveTokens:500,attentionTokens:16000});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const event=store.enqueue('user_message',{text:'我在等车'},'input',now).eventId;
  const input=Number(store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(event,'我在等车',now,event).lastInsertRowid);
  store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,'awake','direct')").run(event,input,now);
  acquireMessage(store,event,now+1,'direct:'+event);
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(event);
  const send=(ordinal:number,text:string)=>Number(store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES ('batch',?,'out',?,?,?)").run(ordinal,text,now+2,event).lastInsertRowid);
  const bad=send(0,'喷嘴盖又转动了一点，水垢薄了一层'),good=send(1,'路上小心');
  const add=(id:string,kind:any,text:string,sourceIds:string[],details?:Record<string,unknown>)=>appendNovel(store,{id,at:now+2,sourceEventId:event,author:'character',kind,text,knownBy:['character','user'],sourceIds,details});
  add('batch:0','psychology','把操作进度再说给对方。',[event]);
  add('batch:1','speech','喷嘴盖又转动了一点，水垢薄了一层',[event],{to:'user',messageId:bad,disposition:'stored'});
  add('batch:2','speech','路上小心',[event],{to:'user',messageId:good,disposition:'stored'});
  add('derived','psychology','刚才说了喷嘴的变化。',['batch:1']);
  store.set('narrative_continuity','以前的异常聊天摘要');
  return {store,event,input,bad,good};
}

test('selective quarantine preserves incoming text and sibling reply, blocks all role/narrator/recall paths, survives reopen',t=>{
  const {store,event,input,bad,good}=fixture(t);
  const originalMessages=store.messages(),originalNovel=store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all();
  syncWorkingMemory(store,now+10);
  const result=quarantineChatMessages(store,[bad],now+20);
  assert.deepEqual(result.messageIds,[bad]);
  for(const id of ['batch:0','batch:1','derived'])assert.equal(resolveFullMemoryEvidence(store,id,now+30),undefined);
  assert.ok(resolveFullMemoryEvidence(store,`message-read:${event}`,now+30));
  assert.ok(resolveFullMemoryEvidence(store,'batch:2',now+30));
  assert.deepEqual(store.contextMessages().map(m=>m.id),[input,good]);
  assert.ok(!characterNarrativeContext(store,now+30).recentExperience.some(e=>['batch:0','batch:1','derived'].includes(e.id)));
  const narration=narratorContext(store,now+30,'推进生活');
  assert.ok(!narration.chapters.some(e=>['batch:0','batch:1','derived'].includes(e.id)));
  assert.equal(narration.continuity,'');
  syncWorkingMemory(store,now+30);
  assert.ok(!projectWorkingMemory(store,now+30).sourceIds.includes('batch:1'));
  assert.deepEqual(store.messages(),originalMessages);
  assert.deepEqual(store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),originalNovel);
  assert.deepEqual(quarantineChatMessages(store,[bad],now+40),{messageIds:[],sourceIds:[],retiredMemories:[]});
  const reopened=new Store(store.dir);try{assert.deepEqual(reopened.contextMessages().map(m=>m.id),[input,good]);assert.equal(resolveFullMemoryEvidence(reopened,'derived',now+50),undefined);}finally{reopened.close();}
});

test('mixed derived memory is retired without revoking user evidence; a captured consolidation cannot resurrect it',t=>{
  const {store,event,bad}=fixture(t),context=buildMemoryConsolidationContext(store,now+10)!;
  const changes=[{operation:'upsert' as const,key:'chat',kind:'experience' as const,layer:'recent' as const,retention:'dated' as const,sourceIds:[`message-read:${event}`,'batch:1'],content:'对方等车时，我报告了喷嘴变化。',reason:'交流回顾'}];
  commitMemoryConsolidation(store,context,{summary:'近期交流',changes},'job',now+10);
  const pending=buildMemoryConsolidationContext(store,now+11)!;
  const result=quarantineChatMessages(store,[bad],now+20);
  assert.ok(result.retiredMemories.includes('chat'));
  assert.equal(queryMemories(store,now+30,{query:'喷嘴'}).items.length,0);
  assert.ok(resolveFullMemoryEvidence(store,`message-read:${event}`,now+30));
  assert.throws(()=>commitMemoryConsolidation(store,pending??context,{summary:'近期交流',changes},'stale-job',now+30));
});

test('invalid selection is atomic and cannot delete incoming messages or missing IDs',t=>{
  const {store,input,bad}=fixture(t);
  assert.throws(()=>quarantineChatMessages(store,[bad,input],now+20),/Only outbound/);
  assert.throws(()=>quarantineChatMessages(store,[bad,99999],now+20),/Only outbound/);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM memory_suppressed_sources').get()!.n,0);
  assert.ok(resolveFullMemoryEvidence(store,'batch:1',now+30));
});
