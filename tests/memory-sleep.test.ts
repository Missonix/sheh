import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { runMemoryMaintenance } from '../src/memory-runtime.ts';
import { buildMemoryConsolidationContext, commitMemoryConsolidation, listMemoryItems, selectMemories } from '../src/memory-store.ts';
import { memoryEvidence, readExperiencePage, syncMemoryEvidence } from '../src/memory-evidence.ts';
import { validateMemoryConsolidationDecision, buildMemoryConsolidationPrompt } from '../src/memory-consolidation.ts';
import type { MemoryConsolidationContext, MemoryConsolidationDecision, MemoryConsolidationResult } from '../src/memory-types.ts';
import { receiveMessage, acquireMessage, messageIsRead } from '../src/message-awareness.ts';
import { memoryCallsToday } from '../src/memory-research.ts';

const NOW=Date.parse('2026-09-21T02:00:00Z'),MINUTE=60_000;
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-sleep-memory-')),store=new Store(dir);
  store.set('config',{id:'sleep-memory',provider:'demo',paused:false,clock:'test',testNow:NOW,maxDailyCalls:80,memoryConsolidation:{maxDailyCalls:12}});
  store.set('persona',JSON.parse(readFileSync(new URL('../characters/linche.json',import.meta.url),'utf8')));
  store.set('state',{version:1,updatedAt:NOW,emotion:{valence:.1,arousal:.2,energy:.4},relationship:{trust:.3,familiarity:.2,affinity:.4},goals:[]});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return store;
}
function evidence(store:Store,id='known',at=NOW){appendNovel(store,{id,at,sourceEventId:id,author:'character',kind:'psychology',text:'这次散步时我发现自己更愿意耐心听人说完。',knownBy:['character'],sourceIds:[]});}
function proposal(context:MemoryConsolidationContext,layer:'recent'|'long'='recent'):MemoryConsolidationDecision{return{summary:'只整理已经知道的经历。',changes:[{operation:'upsert',key:'experience.walk',kind:'experience',layer,content:'这次散步中耐心听完了对方的话。',reason:'保留实际经历。',sourceIds:[context.evidence[0].id],confidence:.8,retention:layer==='long'?'stable':'dated',validUntil:null}]};}
function enterSleep(store:Store,start=NOW){
  commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'准备休息。'},'sleep-event',`sleep-${start}`,start);
  for(let minute=1;minute<180;minute++){const at=start+minute*MINUTE;if(sleepSnapshot(store,at).stage==='deep')return at;}
  throw new Error('Fixture did not reach deep sleep');
}

test('light cleanup has an independent cursor and cannot promote, edit or archive long-term memory',t=>{
  const store=fixture(t);evidence(store);
  const light=buildMemoryConsolidationContext(store,NOW,40,'light')!;
  assert.match(buildMemoryConsolidationPrompt(light),/不得修改已有 long/);
  assert.throws(()=>validateMemoryConsolidationDecision(proposal(light,'long'),light),/Light memory/);
  assert.throws(()=>commitMemoryConsolidation(store,light,proposal(light,'long'),'illegal',NOW),/Light memory/);
  commitMemoryConsolidation(store,light,proposal(light),'light',NOW);
  assert.equal(store.get('memory_cursor')??0,0);
  assert.equal(store.get('memory_light_cursor'),light.throughSeq);
  assert.equal(listMemoryItems(store)[0].layer,'recent');
  const deep=buildMemoryConsolidationContext(store,NOW,40,'deep')!;
  assert.deepEqual(deep.evidence.map(item=>item.id),['known'],'light cursor must not consume deep evidence');
  commitMemoryConsolidation(store,deep,proposal(deep,'long'),'deep',NOW);
  evidence(store,'next');
  const next=buildMemoryConsolidationContext(store,NOW,40,'light')!;
  assert.throws(()=>commitMemoryConsolidation(store,next,proposal(next),'edit-long',NOW),/Light memory/);
  assert.throws(()=>validateMemoryConsolidationDecision({summary:'归档',changes:[{operation:'archive',key:'experience.walk',reason:'归档',sourceIds:['next']}]},next),/Light memory/);
  assert.equal(listMemoryItems(store)[0].layer,'long');
});

test('only deep sleep starts heavy batches, an in-flight deep batch can commit after waking',async t=>{
  const store=fixture(t);evidence(store);const calls:string[]=[];
  await runMemoryMaintenance(store,{consolidateMemory:async context=>{calls.push(context.tier!);return{decision:proposal(context)};}},()=>NOW,()=>false,true);
  assert.deepEqual(calls,['light']);
  const deepAt=enterSleep(store,NOW+MINUTE);
  let returned!:(result:MemoryConsolidationResult)=>void,started!:(context:MemoryConsolidationContext)=>void;
  const begun=new Promise<MemoryConsolidationContext>(resolve=>{started=resolve;}),response=new Promise<MemoryConsolidationResult>(resolve=>{returned=resolve;});
  let clock=deepAt;
  const work=runMemoryMaintenance(store,{consolidateMemory:async context=>{calls.push(context.tier!);started(context);return response;}},()=>clock,()=>false,true);
  const context=await begun;
  clock+=MINUTE;
  commitRestAction(store,{kind:'rest',action:'wake',reason:'闹钟响了。'},'alarm','alarm-wake',clock);
  assert.equal(sleepSnapshot(store,clock).sleeping,false);
  returned({decision:proposal(context,'long')});await work;
  assert.deepEqual(calls,['light','deep']);assert.equal(listMemoryItems(store)[0].layer,'long');
  assert.equal(store.db.prepare('SELECT status FROM memory_jobs ORDER BY rowid DESC LIMIT 1').get()!.status,'done');
});

test('leaving deep sleep during semantic preparation defers the heavy call without blocking light work',async t=>{
  const store=fixture(t);evidence(store);let clock=enterSleep(store),heavy=0;
  await runMemoryMaintenance(store,{consolidateMemory:async context=>{heavy++;return{decision:proposal(context,'long')};}},()=>clock,()=>false,true,async()=>{
    clock+=MINUTE;commitRestAction(store,{kind:'rest',action:'wake',reason:'自然醒。'},'wake','prep-wake',clock);return[];
  });
  assert.equal(heavy,0);
  assert.equal(store.db.prepare('SELECT status FROM memory_jobs').get()!.status,'pending');
  assert.equal(memoryCallsToday(store,clock),0,'preparing a batch without making a model request must not consume call allowance');
  let tier='';await runMemoryMaintenance(store,{consolidateMemory:async context=>{tier=context.tier!;return{decision:proposal(context)};}},()=>clock,()=>false,true);
  assert.equal(tier,'light');assert.equal(listMemoryItems(store)[0].layer,'recent');
});

test('current input IDs and stale knownBy labels never turn unread messages or their derived memories into evidence',t=>{
  const store=fixture(t);const eventId=store.enqueue('user_message',{text:'未读秘密：我明天搬到青岛。'},'unread',NOW).eventId;
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run('unread','未读秘密：我明天搬到青岛。',NOW,eventId);
  appendNovel(store,{id:'raw-unread',at:NOW,sourceEventId:eventId,author:'user',kind:'user_message',text:'未读秘密：我明天搬到青岛。',knownBy:['character','user'],sourceIds:[]});
  appendNovel(store,{id:'bad-reaction',at:NOW,sourceEventId:eventId,author:'character',kind:'psychology',text:'错误地知道了未读秘密。',knownBy:['character'],sourceIds:[]});
  const memory={id:'bad',key:'user.secret',kind:'user_fact',layer:'long',status:'active',ownerSet:false,content:'用户准备搬到青岛。',reason:'旧错误派生',sourceIds:['raw-unread'],confidence:1,retention:'stable',validUntil:null,occurredAt:NOW,createdAt:NOW,updatedAt:NOW,revision:1};
  store.db.prepare("INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,'long','active',0,NULL,'stable',?,?)").run(memory.key,memory.id,NOW,JSON.stringify(memory));
  const options={currentUserEventId:eventId};
  assert.equal(readExperiencePage(store,'raw-unread',NOW,options).entries.length,0);
  assert.equal(readExperiencePage(store,`event:${eventId}`,NOW,options).entries.length,0);
  assert.equal(memoryEvidence(store,NOW,{...options,ids:['raw-unread','bad-reaction']}).length,0);
  assert.equal(selectMemories(store,'青岛',NOW,eventId).long.length,0);
  syncMemoryEvidence(store,NOW);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_evidence_index WHERE id IN ('raw-unread','bad-reaction')").get()!.n,0);
});

test('late message acquisition gets one new evidence sequence and preserves the sender time independently of reading',t=>{
  const store=fixture(t),deepAt=enterSleep(store,NOW),text='明天上午去青岛。';
  const eventId=store.enqueue('user_message',{text},'delayed',deepAt).eventId;
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run('delayed',text,deepAt,eventId);
  appendNovel(store,{id:'raw-delayed',at:deepAt,sourceEventId:eventId,author:'user',kind:'user_message',text,knownBy:['user'],sourceIds:[]});
  receiveMessage(store,eventId,deepAt);
  assert.equal(messageIsRead(store,eventId,deepAt),false);
  // Simulate an index pointer left by an older release. It can be skipped now
  // without being replayed as a second experience after the real acquisition.
  store.db.prepare('INSERT INTO memory_evidence_index(id,source_type,source_id,occurred_at) VALUES (?,?,?,?)').run(`event:${eventId}`,'event',eventId,deepAt);
  evidence(store,'known-before-reading',deepAt);
  const before=buildMemoryConsolidationContext(store,deepAt,40,'deep')!;
  assert.ok(!JSON.stringify(before).includes(text));
  commitMemoryConsolidation(store,before,{summary:'保留历史进度。',changes:[]},'before-read',deepAt);
  const readAt=deepAt+90*MINUTE;
  store.transaction(()=>acquireMessage(store,eventId,readAt,'read-batch'));
  store.transaction(()=>acquireMessage(store,eventId,readAt+1,'same-message-retry'));
  assert.equal(memoryEvidence(store,readAt-1,{ids:[`message-read:${eventId}`]}).length,0);
  const next=buildMemoryConsolidationContext(store,readAt,40,'deep')!;
  const messages=next.evidence.filter(item=>item.kind==='user_message');
  assert.equal(messages.length,1);
  assert.equal(messages[0].id,`message-read:${eventId}`);
  assert.ok(messages[0].seq>before.throughSeq);
  assert.equal(messages[0].at,deepAt,'relative dates are anchored to sending time');
  assert.equal(messages[0].acquiredAt,readAt,'knowing the information starts only at actual reading');
  const alias=readExperiencePage(store,`event:${eventId}`,readAt).entries[0];
  assert.equal(alias.aliasOf,`message-read:${eventId}`,'legacy intention source ID resolves through actual acquisition');
  assert.equal(alias.at,deepAt);assert.equal(alias.acquiredAt,readAt);
  assert.equal(readExperiencePage(store,'raw-delayed',readAt).entries.length,0);
  commitMemoryConsolidation(store,next,{summary:'处理真正获得的信息。',changes:[]},'after-read',readAt);
  assert.equal(buildMemoryConsolidationContext(store,readAt+1,40,'deep'),null);
});

test('an unperceived asynchronous tool result stays outside recall until a new perception record arrives',t=>{
  const store=fixture(t),eventId=store.enqueue('tool_result',{tool:'read_file',output:'尚未感知的工具结果。'},'tool-result',NOW).eventId;
  store.db.prepare("UPDATE events SET status='unperceived' WHERE id=?").run(eventId);
  appendNovel(store,{id:'raw-tool',at:NOW,sourceEventId:eventId,author:'runtime',kind:'tool_result',text:'工具执行完成。',knownBy:[],sourceIds:[],details:{tool:'read_file',output:'尚未感知的工具结果。'}});
  evidence(store);const initial=buildMemoryConsolidationContext(store,NOW)!;
  assert.equal(readExperiencePage(store,`event:${eventId}`,NOW,{currentUserEventId:eventId}).entries.length,0);
  assert.ok(!JSON.stringify(initial).includes('尚未感知'));
  commitMemoryConsolidation(store,initial,{summary:'记录当前进度。',changes:[]},'tool-before',NOW);
  store.db.prepare("UPDATE events SET status='pending' WHERE id=?").run(eventId);
  appendNovel(store,{id:'tool-perceived:action',at:NOW+MINUTE,sourceEventId:eventId,author:'runtime',kind:'tool_result',text:'看到了工具返回的内容。',knownBy:['character'],sourceIds:[],details:{tool:'read_file',output:'尚未感知的工具结果。'}});
  const next=buildMemoryConsolidationContext(store,NOW+MINUTE)!;
  assert.deepEqual(next.evidence.map(item=>item.id),['tool-perceived:action']);
  assert.equal(readExperiencePage(store,'raw-tool',NOW+MINUTE).entries.length,0);
});

test('light research follow-ups and deep consolidation run without a daily allowance split',async t=>{
  const store=fixture(t);store.set('config',{...store.config,memoryConsolidation:{maxDailyCalls:4}});evidence(store);
  let calls=0;
  await runMemoryMaintenance(store,{supportsMemoryResearch:true,consolidateMemory:async(context,research)=>{
    for(let i=0;i<3;i++)await research!.call('consolidation',async()=>{calls++;return{};});
    return{decision:proposal(context)};
  }},()=>NOW,()=>false,true);
  assert.equal(calls,3,'all required research follow-ups execute without a daily cap');
  const deepAt=enterSleep(store,NOW+MINUTE);let heavy=0;
  await runMemoryMaintenance(store,{consolidateMemory:async context=>{heavy++;return{decision:proposal(context,'long')};}},()=>deepAt,()=>false,true);
  assert.equal(heavy,1,'completed light work must not block deep consolidation');
  assert.equal(listMemoryItems(store)[0].layer,'long');
});
