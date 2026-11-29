import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel, characterNarrativeContext, narratorContext } from '../src/narrative-store.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { executeInboxTool, messageAwareness, messageIsRead } from '../src/message-awareness.ts';
import { memoryEvidence } from '../src/memory-evidence.ts';
import { listMemoryItems } from '../src/memory-store.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';

const MINUTE=60_000;
const quiet=():CharacterTurn=>({psychology:{text:'留意眼前实际感知到的情况。'},speech:[],actions:[],nextWakeMinutes:120,conversation:{next:'finish'}});
function provider(overrides:Partial<NarrativeProvider>={}):NarrativeProvider{return{
  narrate:async()=>({decision:{summary:'窗外世界继续。',paragraphs:[],cast:[],continuity:'环境平静。',nextEventMinutes:120}}),
  perceive:async()=>({decision:{summary:'没有新的感知。',observations:[]}}),
  decideCharacter:async context=>validateCharacterTurn(quiet(),context),...overrides,
};}
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-sleep-inbox-'));let kernel=new Kernel(root),p=provider();
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('alice'),now=kernel.now(store);migrateNarrative(store,now);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  store.set('next_wake_at',now+2*86_400_000);store.set('next_narrative_at',now+2*86_400_000);
  kernel.narrativeProviders.set('alice',p);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  return{root,get kernel(){return kernel;},get store(){return kernel.store('alice');},now:()=>kernel.now(kernel.store('alice')),
    at(at:number){const s=kernel.store('alice');s.set('config',{...s.config,testNow:at});},
    set(next:Partial<NarrativeProvider>){p=provider(next);kernel.narrativeProviders.set('alice',p);},
    async send(text:string,key?:string){return await kernel.dispatch('send',{id:'alice',text,...(key?{key}:{})}) as any;},
    async tick(count=1){for(let i=0;i<count;i++)await kernel.tickInstance('alice');},
    restart(){kernel.close();kernel=new Kernel(root);kernel.narrativeProviders.set('alice',p);},
    sleep(minutes=120){const s=kernel.store('alice');return s.transaction(()=>commitRestAction(s,{kind:'rest',action:'sleep',durationMinutes:minutes,reason:'准备睡一会儿。'},'sleep',`sleep-${kernel.now(s)}`,kernel.now(s)));},
  };
}
const count=(store:any,table:string,where='1=1')=>Number(store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n);

test('checking the notification list does not grant body access to subsequently arriving messages',async t=>{
  const f=await fixture(t);f.store.set('phone_attention_until',0);
  f.store.set('notification_environment',{mode:'silent',placement:'near',revision:1});
  const first=await f.send('第一条尚未打开的内容。');
  const checked=executeInboxTool(f.store,'check_notifications',{},f.now(),'notification-list') as any;
  assert.equal(checked.output.notifications.length,1);assert.ok(!JSON.stringify(checked).includes('第一条尚未打开的内容'));
  const second=await f.send('查看通知列表时到达的第二条正文。');
  assert.equal(messageIsRead(f.store,first.eventId),false);assert.equal(messageIsRead(f.store,second.eventId),false);
  const opened=executeInboxTool(f.store,'read_messages',{},f.now(),'open-conversation') as any;
  assert.equal(opened.output.messages.length,2);
  const third=await f.send('真正打开对话后才可以直接看到。');
  assert.equal(messageIsRead(f.store,third.eventId),true);
});

test('reading a bounded inbox batch preserves a chronological prefix instead of skipping larger messages',async t=>{
  const f=await fixture(t);f.store.set('phone_attention_until',0);
  f.store.set('notification_environment',{mode:'silent',placement:'near',revision:1});
  const first=await f.send('甲'.repeat(6500)),second=await f.send('乙'.repeat(6500)),third=await f.send('更正前面那件事。');
  const opened=executeInboxTool(f.store,'read_messages',{},f.now(),'bounded-first') as any;
  assert.deepEqual(opened.output.messages.map((message:any)=>message.eventId),[first.eventId]);
  assert.equal(messageIsRead(f.store,second.eventId),false);assert.equal(messageIsRead(f.store,third.eventId),false);
  const next=executeInboxTool(f.store,'read_messages',{},f.now(),'bounded-second') as any;
  assert.deepEqual(next.output.messages.map((message:any)=>message.eventId),[second.eventId,third.eventId]);
});

test('a valid message larger than the escaped batch budget remains readable and cannot starve forever',async t=>{
  const f=await fixture(t);f.store.set('phone_attention_until',0);
  f.store.set('notification_environment',{mode:'silent',placement:'near',revision:1});
  const text='正文'+String.fromCharCode(1).repeat(7900),first=await f.send(text),second=await f.send('后续内容。');
  const opened=executeInboxTool(f.store,'read_messages',{},f.now(),'escaped-first') as any;
  assert.deepEqual(opened.output.messages.map((message:any)=>message.eventId),[first.eventId]);
  assert.equal(opened.output.messages[0].text,text);assert.equal(messageIsRead(f.store,first.eventId),true);
  assert.equal(messageIsRead(f.store,second.eventId),false);
  const retried=executeInboxTool(f.store,'read_messages',{},f.now(),'escaped-first') as any;
  assert.deepEqual(retried,opened,'retry does not consume another message or silently return different text');
});

test('reading twenty messages does not leak the later batch through a duplicate tool receipt, including previewed receipts',async t=>{
  for(const padding of ['', '补充说明'.repeat(70)]){
    const f=await fixture(t);f.sleep();const turns:CharacterContext[]=[];
    const texts=Array.from({length:20},(_,i)=>`独立消息标记${String(i).padStart(2,'0')}。${padding}`);
    f.set({decideCharacter:async context=>{
      if(context.trigger.kind==='notification')return validateCharacterTurn({...quiet(),actions:[{kind:'tool',tool:'read_messages',args:{limit:'20'}}]},context);
      if(context.trigger.kind==='user_message'){turns.push(structuredClone(context));return validateCharacterTurn({...quiet(),speech:[{to:'user',text:`处理实际输入的第${turns.length}批。`}]},context);}
      return validateCharacterTurn(quiet(),context);
    }});
    for(const text of texts)await f.send(text);
    await f.tick(2);assert.equal(turns.length,1);
    const first=turns[0]!;assert.equal((first.trigger.body.receivedMessages as any[]).length,16);
    assert.equal(first.conversation?.newerInputs.length,4,'later inputs appear only as separately pending control notices');
    assert.ok(first.narrative.recentExperience.every(entry=>!(entry.kind==='tool_result'&&entry.details?.tool==='read_messages')),'raw reading receipts must not bypass per-input experience visibility');
    for(const text of texts.slice(16))assert.ok(!JSON.stringify(first.narrative.recentExperience).includes(text));
    const receipt=f.store.db.prepare("SELECT body FROM narrative_entries WHERE kind='tool_result' AND json_extract(body,'$.details.tool')='read_messages'").get() as any;
    assert.ok(receipt,'the full audit is still preserved');
    if(padding)assert.equal(JSON.parse(receipt.body).details.output.truncated,true);
    await f.tick(3);assert.equal(turns.length,2);assert.equal((turns[1]!.trigger.body.receivedMessages as any[]).length,4);
    assert.equal(count(f.store,'messages',"direction='out'"),2);assert.equal(count(f.store,'events',"kind='user_message' AND status='done'"),20);
  }
});

test('reading an empty inbox still delivers a normal empty tool result to the character',async t=>{
  const f=await fixture(t);let toolTurns=0;
  const source=f.store.enqueue('wake',{reason:'查看收件箱。'},'empty-inbox-source',f.now());
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(source.eventId);
  f.store.db.prepare('INSERT INTO actions(id,source_event_id,tool,args,created_at) VALUES (?,?,?,?,?)').run('empty-read',source.eventId,'read_messages','{}',f.now());
  f.set({decideCharacter:async context=>{
    if(context.trigger.kind==='tool_result'){toolTurns++;assert.deepEqual((context.trigger.body.output as any).messages,[]);}
    return validateCharacterTurn(quiet(),context);
  }});
  await f.tick(2);assert.equal(toolTurns,1);
  assert.ok(characterNarrativeContext(f.store,f.now()).recentExperience.some(entry=>entry.kind==='tool_result'&&entry.details?.tool==='read_messages'));
});

// No network, live data, real provider or elapsed-time sleep is used by these tests.
test('deep-sleep messages create no character call or knowledge while narration and deep memory work continue',async t=>{
  const f=await fixture(t),rest=f.sleep(480);f.at(rest.asleepAt!+35*MINUTE);
  assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');
  let characters=0,worlds=0,memories=0;
  const secrets=['睡中秘密甲：明天我要搬家。','睡中秘密乙：你三分钟后提醒我下车。','睡中秘密丙：我改主意了。'];
  const assertPrivate=(value:unknown)=>{const text=JSON.stringify(value);for(const secret of secrets)assert.ok(!text.includes(secret),secret);};
  f.set({decideCharacter:async context=>{characters++;return validateCharacterTurn(quiet(),context);},narrate:async context=>{
    worlds++;assertPrivate(context);return{decision:{summary:'夜间仍有世界变化。',paragraphs:[],cast:[],continuity:'窗外安静。',nextEventMinutes:120}};
  }});
  f.store.set('config',{...f.store.config,memoryConsolidation:{minEvents:1,maxDailyCalls:12}});
  appendNovel(f.store,{id:'known-before-sleep',at:f.now()-60_000,sourceEventId:'old',author:'character',kind:'psychology',text:'今天已经经历的散步让我安静下来。',knownBy:['character'],sourceIds:[]});
  f.kernel.memoryProviders.set('alice',{consolidateMemory:async context=>{memories++;assert.equal(context.tier,'deep');assertPrivate(context);return{decision:{summary:'整理已知经历。',changes:[]}};}});
  const sent=[];for(const text of secrets)sent.push(await f.send(text));
  for(const input of sent){assert.equal(messageIsRead(f.store,input.eventId),false);assert.equal(messageAwareness(f.store,input.eventId)!.decision,'deep_sleep');}
  f.store.set('next_narrative_at',f.now());await f.tick(4);await f.kernel.tickMemoryMaintenance();
  assert.equal(characters,0);assert.equal(worlds,1);assert.equal(memories,1);
  assert.equal(count(f.store,'memory_contexts'),0,'there is no hidden character prompt');
  assert.equal(count(f.store,'reminders'),0,'an unread request cannot create a reminder');
  assert.equal(count(f.store,'messages',"direction='out'"),0);
  assertPrivate(characterNarrativeContext(f.store,f.now()));assertPrivate(narratorContext(f.store,f.now(),'检查'));assertPrivate(memoryEvidence(f.store,f.now()));
  assert.equal(count(f.store,'events',"kind='user_message' AND status='unread'"),3);
});

test('settling hears only a notification, then explicit reading acquires and processes one multi-message batch',async t=>{
  const f=await fixture(t);f.sleep();
  const texts=['一会儿想聊海边。','更正一下，是山里的照片。'];let calls=0,dialogue=0;
  f.set({decideCharacter:async context=>{
    calls++;
    if(context.trigger.kind==='notification'){
      assert.deepEqual(Object.keys(context.trigger.body),['reason']);
      for(const text of texts)assert.ok(!JSON.stringify(context).includes(text),'notification must not reveal a body');
      assert.match(String(context.trigger.body.reason),/不知道是谁或什么内容/);
      return validateCharacterTurn({...quiet(),actions:[{kind:'tool',tool:'read_messages',args:{limit:'8'}}]},context);
    }
    if(context.trigger.kind==='user_message'){
      dialogue++;assert.deepEqual((context.trigger.body.receivedMessages as any[]).map(item=>item.text),texts);
      assert.ok(texts.every(text=>context.recentMessages.some(message=>message.text===text)));
      return validateCharacterTurn({...quiet(),psychology:{text:'用户后来更正了想聊的话题。',memories:[{key:'user.photo',kind:'user_fact',content:'用户想聊山里的照片。',confidence:1}]},speech:[{to:'user',text:'那就聊山里的照片。'}]},context);
    }
    return validateCharacterTurn(quiet(),context);
  }});
  const sent=[];for(const text of texts)sent.push(await f.send(text));
  await f.tick();assert.equal(calls,1);assert.ok(sent.every(input=>!messageIsRead(f.store,input.eventId)));
  await f.tick();assert.equal(dialogue,1);assert.ok(sent.every(input=>messageIsRead(f.store,input.eventId)));
  assert.equal(count(f.store,'messages',"direction='out'"),1);
  assert.equal(count(f.store,'events',"kind='user_message' AND status='done'"),2);
  const acquired=memoryEvidence(f.store,f.now()).filter(item=>item.kind==='user_message');
  assert.equal(acquired.length,2);assert.ok(acquired.every(item=>item.id.startsWith('message-read:')));
  assert.deepEqual(new Set(listMemoryItems(f.store)[0].sourceIds),new Set(sent.map(input=>`message-read:${input.eventId}`)),'a fact from the second input must not be grounded only in the first input');
});

test('natural waking opens accumulated messages, merges ordinary inputs and anchors an expired reminder to its original send time',async t=>{
  const f=await fixture(t),rest=f.sleep(120);f.at(rest.asleepAt!+35*MINUTE);
  const receivedAt=f.now(),texts=['醒来后聊照片吧。','先等等，我整理一下。','可以了，最后看第三张。'];
  const ordinary=[];for(const text of texts)ordinary.push(await f.send(text));
  const reminder=await f.send('3分钟后提醒我下车。');
  f.at(rest.plannedWakeAt!+MINUTE);let ordinaryTurns=0,expiredTurns=0,wakingTurns=0;
  f.set({decideCharacter:async context=>{
    if(context.trigger.kind==='wake'){
      wakingTurns++;for(const text of [...texts,'3分钟后提醒我下车。'])assert.ok(!JSON.stringify(context).includes(text));
      return validateCharacterTurn({...quiet(),actions:[{kind:'tool',tool:'read_messages',args:{limit:'8'}}]},context);
    }
    if(context.trigger.id===reminder.eventId){
      expiredTurns++;assert.equal(context.trigger.createdAt,receivedAt);
      assert.equal(context.reminderRequest?.kind,'schedule');assert.equal((context.reminderRequest as any).dueAt,receivedAt+3*MINUTE);
      assert.ok((context.reminderRequest as any).dueAt<context.now);
      return validateCharacterTurn({...quiet(),speech:[{to:'user',text:'刚看到，之前睡着了，已经错过你说的时间。'}],actions:[{kind:'reminder',action:'decline',reason:'实际读到时已经错过原定提醒时间。'}]},context);
    }
    if(context.trigger.kind==='user_message'){
      ordinaryTurns++;assert.deepEqual((context.trigger.body.receivedMessages as any[]).map(item=>item.text),texts);
      return validateCharacterTurn({...quiet(),speech:[{to:'user',text:'醒来了，那就看第三张。'}]},context);
    }
    return validateCharacterTurn(quiet(),context);
  }});
  await f.tick(4);
  assert.equal(wakingTurns,1);assert.equal(ordinaryTurns,1);assert.equal(expiredTurns,1);
  assert.equal(count(f.store,'reminders'),0);assert.equal(count(f.store,'messages',"direction='out'"),2);
  assert.ok([...ordinary,reminder].every(input=>messageIsRead(f.store,input.eventId)));
  assert.equal(count(f.store,'events',"kind='user_message' AND status='done'"),4);
});

test('an external agreement in the second opened message keeps its own visible source and original date',async t=>{
  const f=await fixture(t);f.sleep();const agreed='明天上午聊新的照片';
  f.set({decideCharacter:async context=>{
    if(context.trigger.kind==='notification')return validateCharacterTurn({...quiet(),actions:[{kind:'tool',tool:'read_messages',args:{}}]},context);
    if(context.trigger.kind==='user_message'){
      const messages=context.trigger.body.receivedMessages as any[];
      return validateCharacterTurn({...quiet(),psychology:{text:'用户第二条提出了具体约定。',intentions:[agreed],intentionLinks:[{text:agreed,kind:'external_commitment',sourceIds:[`message-read:${messages[1].eventId}`]}]},speech:[{to:'user',text:'好，明天上午聊。'}]},context);
    }
    return validateCharacterTurn(quiet(),context);
  }});
  await f.send('想到新的照片了。');const second=await f.send('明天上午我们聊新的照片。');await f.tick(2);
  const record=f.store.db.prepare('SELECT status,error FROM events WHERE id=?').get(second.eventId) as any;
  assert.equal(record.status,'done',record.error??'second message agreement was not committed');
  const commitments=characterNarrativeContext(f.store,f.now()).intentionContext!.confirmedCommitments;
  assert.equal(commitments.length,1);assert.ok(commitments[0].sourceIds.includes(`message-read:${second.eventId}`));
  assert.equal(commitments[0].originalAt,messageAwareness(f.store,second.eventId)!.receivedAt);
});

test('receipt decisions persist across restart and duplicate sends never replay a missed or already-noticed notification',async t=>{
  const f=await fixture(t),rest=f.sleep(480);f.at(rest.asleepAt!+35*MINUTE);
  const first=await f.send('睡眠中只投递一次。','same-key');const before=messageAwareness(f.store,first.eventId);
  f.restart();f.at(rest.asleepAt!+90*MINUTE+5*MINUTE);assert.equal(sleepSnapshot(f.store,f.now()).stage,'light');
  const duplicate=await f.send('睡眠中只投递一次。','same-key');assert.equal(duplicate.duplicate,true);assert.deepEqual(messageAwareness(f.store,first.eventId),before);
  await f.tick(2);assert.equal(count(f.store,'events',"kind='notification'"),0);assert.equal(count(f.store,'runs',"purpose='character'"),0);
  f.at(rest.plannedWakeAt!+MINUTE);f.sleep(120);
  const noticed=await f.send('这一次刚准备睡。','noticed-key');assert.equal(messageAwareness(f.store,noticed.eventId)!.decision,'noticed');
  const notificationCount=count(f.store,'events',"kind='notification'");f.restart();await f.send('这一次刚准备睡。','noticed-key');
  assert.equal(count(f.store,'events',"kind='notification'"),notificationCount);
  f.at(f.now()+6*MINUTE);await f.tick();
  assert.equal(count(f.store,'events',"kind='notification' AND status='pending'"),0,'old notification is expired, not replayed');
});

test('an already-started tool can finish during sleep without exposing its result until waking, including across restart',async t=>{
  const f=await fixture(t),secret='工具结果保密标记：昨夜新增的一份内容。';
  mkdirSync(join(f.store.dir,'workspace'),{recursive:true});writeFileSync(join(f.store.dir,'workspace','result.md'),secret);
  let characterCalls=0,resultCalls=0;
  f.set({decideCharacter:async context=>{
    characterCalls++;
    if(context.trigger.kind==='user_message')return validateCharacterTurn({...quiet(),actions:[{kind:'tool',tool:'read_note',args:{path:'result.md'}}]},context);
    if(context.trigger.kind==='tool_result'){resultCalls++;assert.match(JSON.stringify(context.trigger.body),/工具结果保密标记/);}
    return validateCharacterTurn(quiet(),context);
  }});
  await f.send('有空读取一下笔记。');await f.tick();assert.equal(characterCalls,1);
  const action=f.kernel.processAction(f.store,f.now());
  assert.equal(count(f.store,'actions',"status='running'"),1);
  const rest=f.sleep(480);f.at(rest.asleepAt!+35*MINUTE);await action;await f.tick();
  assert.equal(count(f.store,'actions',"status='succeeded'"),1);
  assert.equal(count(f.store,'events',"kind='tool_result' AND status='unperceived'"),1);
  assert.equal(characterCalls,1);assert.ok(!JSON.stringify(memoryEvidence(f.store,f.now())).includes(secret));
  assert.ok(!JSON.stringify(characterNarrativeContext(f.store,f.now())).includes(secret));
  f.restart();await f.tick();assert.equal(resultCalls,0);
  f.at(rest.plannedWakeAt!+MINUTE);await f.tick(2);
  assert.equal(resultCalls,1);assert.equal(count(f.store,'actions'),1);
  assert.equal(count(f.store,'narrative_entries',"id LIKE 'tool-perceived:%'"),1);
  assert.ok(JSON.stringify(memoryEvidence(f.store,f.now())).includes(secret));
});

test('a notification turn that finishes after entering deep sleep cannot submit a reply or wake itself retroactively',async t=>{
  const f=await fixture(t),rest=f.sleep(480);let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),finished=new Promise<void>(resolve=>{release=resolve;});
  f.set({decideCharacter:async context=>{entered();await finished;return validateCharacterTurn({...quiet(),speech:[{to:'user',text:'不应在深睡期间提交的回复。'}]},context);}});
  await f.send('刚准备睡时收到的提示。');const work=f.tick();await started;
  f.at(rest.asleepAt!+35*MINUTE);release();await work;
  assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');
  assert.equal(count(f.store,'messages',"direction='out'"),0);
  assert.equal(count(f.store,'runs',"purpose='character' AND status='stale'"),1);
  assert.equal(count(f.store,'character_rest',"mode='awake'"),0);
});
