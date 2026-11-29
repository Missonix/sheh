import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import { commitPhoneAttention } from '../src/focus-state.ts';
import { executeInboxTool,messageIsRead } from '../src/message-awareness.ts';
import { commitExperienceThreads } from '../src/experience-threads.ts';
import { executeContinuityTool } from '../src/continuity-tools.ts';
import type { CharacterContext,CharacterTurn,NarrativeProvider } from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-23T02:00:00Z');
const quiet=():CharacterTurn=>({psychology:{text:'先把真正看到的事情想清楚。'},speech:[],actions:[],nextWakeMinutes:720,conversation:{next:'finish'}});
async function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-continuity-lifecycle-')),personaPath=join(dir,'persona.json');
  writeFileSync(personaPath,JSON.stringify({id:'test',name:'小桥',version:1,identity:'喜欢修东西',background:'独居',personality:['谨慎'],values:['诚实'],desires:['修好台灯'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:0,arousal:.4,energy:.8}}));
  let kernel=new Kernel(join(dir,'instances')),script:(context:CharacterContext)=>CharacterTurn=()=>quiet();
  const provider:NarrativeProvider={decideCharacter:async context=>validateCharacterTurn(script(context),context),
    narrate:async()=>({decision:{summary:'没有变化',paragraphs:[],cast:[],continuity:'环境平静',nextEventMinutes:1440}}),
    perceive:async()=>({decision:{summary:'无新感知',observations:[]}})};
  await kernel.init({id:'test',personaPath,provider:'demo',clock:'test'});
  const store=kernel.store('test');store.set('config',{...store.config,testNow:NOW});migrateNarrative(store,NOW);
  store.db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();store.set('next_wake_at',NOW+86400000);store.set('next_narrative_at',NOW+86400000);
  kernel.narrativeProviders.set('test',provider);
  t.after(()=>{kernel.close();rmSync(dir,{recursive:true,force:true});});
  return {get kernel(){return kernel;},get store(){return kernel.store('test');},script(value:typeof script){script=value;},
    async send(text:string){return await kernel.dispatch('send',{id:'test',text}) as {eventId:string};},
    restart(){kernel.close();kernel=new Kernel(join(dir,'instances'));kernel.narrativeProviders.set('test',provider);}};
}
function candidate(f:Awaited<ReturnType<typeof fixture>>){
  const store=f.store,eventId=store.enqueue('observation',{observations:[{text:'台灯检查之前先断电。'}]},'source',NOW).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  appendNovel(store,{id:'practice-source',sourceEventId:eventId,at:NOW,kind:'perception',author:'perception',text:'台灯检查之前先断电。',knownBy:['character'],sourceIds:[]});
  const memory={id:'practice-one',key:'practice.lamp',layer:'long',kind:'procedure',content:'检查台灯之前先断电。',reason:'此前检查台灯的经历',sourceIds:['practice-source'],confidence:.8,retention:'stable',validUntil:null,occurredAt:NOW,createdAt:NOW,updatedAt:NOW,revision:1,status:'active',ownerSet:false,core:true,topic:'台灯'};
  store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(memory.key,memory.id,'long','active',0,null,'stable',NOW,JSON.stringify(memory));return memory;
}

for(const changed of ['candidate revision','withdrawn source'] as const)test(`${changed} during inference rolls back as stale and retries immediately with fresh attention`,async t=>{
  const f=await fixture(t),memory=candidate(f);let calls=0;
  f.script(context=>{
    calls++;
    if(calls===1){
      assert.equal(context.behaviorContinuity?.practiceCandidates.length,1);
      if(changed==='candidate revision'){memory.revision++;f.store.db.prepare('UPDATE memory_items SET body=? WHERE key=?').run(JSON.stringify(memory),memory.key);}
      else f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('practice-source','撤回',NOW);
    }else if(changed==='withdrawn source')assert.equal(context.behaviorContinuity?.practiceCandidates.length,0);
    return {...quiet(),...(calls===1?{psychology:{text:'旧经验让我想到检查时要小心。',affect:{condition:{stress:.2,reason:'在意检查安全。',evidence:[{text:memory.content,source:'reflection' as const}]}}}}:{}),speech:[{to:'user',text:calls===1?'不应提交的旧回合回复。':'重新看过了，我们继续聊。'}]};
  });
  const input=await f.send('台灯的事怎么样了？');await f.kernel.tickInstance('test');
  const event=f.store.db.prepare('SELECT status,due_at,attempts,error FROM events WHERE id=?').get(input.eventId)!;
  assert.deepEqual({...event},{status:'pending',due_at:NOW,attempts:0,error:null});
  assert.equal(f.store.messages().filter(row=>row.direction==='out').length,0);
  assert.equal(f.store.db.prepare('SELECT status FROM runs').get()!.status,'stale');
  assert.equal(f.store.get('last_error')??null,null);
  await f.kernel.tickInstance('test');
  assert.equal(calls,2);assert.equal(f.store.db.prepare('SELECT status FROM events WHERE id=?').get(input.eventId)!.status,'done');
  assert.deepEqual(f.store.messages().filter(row=>row.direction==='out').map(row=>row.text),['重新看过了，我们继续聊。']);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM runs WHERE status='failed'").get()!.n,0);
});

test('a queued recall retains its actually read batch endpoint after restart and excludes later already-read messages',async t=>{
  const f=await fixture(t);commitPhoneAttention(f.store,{mode:'focused',activity:'修台灯',minutes:20},NOW,'focus');
  const first=await f.send('还有一件台灯的事情。'),second=await f.send('台灯的开关坏了，需要看看原因。');
  assert.equal(executeInboxTool(f.store,'read_messages',{},NOW,'read-original-batch').status,'succeeded');
  f.script(context=>context.trigger.kind==='user_message'?{...quiet(),psychology:{text:'开关的问题还没解决，先记着。',threads:[{kind:'concern',topic:'台灯开关故障',status:'active',why:'需要查明开关的问题',evidence:[{text:'台灯的开关坏了，需要看看原因。',source:'user'}]}]},actions:[{kind:'tool',tool:'recall_continuity',args:{query:'台灯'}}]}:quiet());
  await f.kernel.tickInstance('test');assert.equal(f.store.get('last_error')??null,null);
  const action=f.store.db.prepare("SELECT id,source_event_id FROM actions WHERE tool='recall_continuity'").get()!;
  assert.equal(action.source_event_id,first.eventId);
  f.restart();
  const later=await f.send('另外一盏台灯的电线也坏了。');
  assert.equal(executeInboxTool(f.store,'read_messages',{},NOW,'read-later-batch').status,'succeeded');
  assert.ok([first,second,later].every(item=>messageIsRead(f.store,item.eventId,NOW)));
  const runId='later-synthetic-role';
  f.store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,?,?,'running','character')").run(runId,later.eventId,f.store.state.version,NOW);
  f.store.transaction(()=>{
    commitExperienceThreads(f.store,[{kind:'concern',topic:'另一盏台灯的电线故障',status:'active',why:'需要查明电线问题'}],{runId,triggerEventId:later.eventId,currentUserEventId:later.eventId,sourcesByUpdate:[[`message-read:${later.eventId}`]]},NOW);
    f.store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(NOW,runId);
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(later.eventId);
    f.store.db.prepare('UPDATE message_awareness SET processed_event_id=? WHERE event_id=?').run(later.eventId,later.eventId);
  });
  assert.equal((executeContinuityTool(f.store,'recall_continuity',{query:'台灯'},NOW,later.eventId).output.entries as any[]).length,2);
  await f.kernel.processAction(f.store,NOW);
  const receipt=JSON.parse(String(f.store.db.prepare("SELECT body FROM events WHERE kind='tool_result' AND dedup=?").get(`tool:${action.id}`)!.body));
  assert.equal(receipt.status,'succeeded');
  assert.deepEqual(receipt.output.entries.map((item:any)=>item.entry.topic),['台灯开关故障']);
});
