import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Kernel} from '../src/kernel.ts';
import {recordQqPersonMessage,qqPeopleOverview,qqGroupPersonContext} from '../src/qq-people.ts';
import {acquireMessage} from '../src/message-awareness.ts';
import {qqPrivateIntroductionContext,recordQqPrivateIntroduction} from '../src/qq-introductions.ts';
import {counterpartMaterials,counterpartPortrait} from '../src/counterpart-portrait.ts';
import {ingestMemoryCandidates,buildMemoryConsolidationContext,commitMemoryConsolidation} from '../src/memory-store.ts';

const bot='100001',inviter='200001',subject='200002',group='300001';
async function fixture(t:{after:(fn:()=>void)=>void}){
  const root=mkdtempSync(join(tmpdir(),'qq-private-intros-')),kernel=new Kernel(root);
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:'probe',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('probe'),now=store.config.testNow;
  const binding={channel:'qq',botId:bot,peerId:inviter,groupIds:[group],groupInviters:{[group]:inviter}};
  store.set('channel_binding_v1',binding);
  let n=0;
  function observed(id=subject,card='小舟',room=group){
    const eventId='seen-group-'+(++n);
    recordQqPersonMessage(store,{eventId,sender:{id,card},botId:bot,groupId:room,at:now+n,text:'群内公开发言'});
    return eventId;
  }
  function dm(text:string,read=true){
    const at=now+(++n),body={channel:'qq',text,sender:{id:inviter,nickname:'邀请人'}};
    const {eventId}=store.enqueue('user_message',body,'dm-'+n,at);
    const message=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)")
      .run(eventId,text,at,eventId);
    store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,'awake','incoming')").run(eventId,message.lastInsertRowid,at);
    if(read)store.transaction(()=>acquireMessage(store,eventId,at,'fixture'));
    return {eventId,at,body};
  }
  return {store,now,binding,observed,dm};
}

test('actual private reading attaches a quoted introduction to its subject and keeps it out of group and inviter facts',async t=>{
  const {store,observed,dm}=await fixture(t);observed();
  const quote='群里的小舟是我的大学同学。';
  const {eventId,at,body}=dm(quote,false);
  recordQqPrivateIntroduction(store,eventId);
  assert.equal(qqPeopleOverview(store).people[0].privateIntroductions,undefined);
  store.transaction(()=>acquireMessage(store,eventId,at,'read'));
  recordQqPrivateIntroduction(store,eventId);
  const people=qqPeopleOverview(store).people;
  const note=people.find(p=>p.accountId===subject)!.privateIntroductions!;
  assert.equal(note.length,1);
  assert.deepEqual(note[0],{subjectName:'小舟',groupId:group,reporterId:inviter,sourceEventId:eventId,quote,at});
  assert.equal(people.find(p=>p.accountId===inviter)!.privateIntroductions,undefined);
  ingestMemoryCandidates(store,[{key:'bad-owner-fact',kind:'user_fact',content:'正在通信的人是大学同学',confidence:.8}],{id:eventId,createdAt:at,kind:'user_message',body},at);
  assert.equal(store.db.prepare("SELECT 1 FROM memory_items WHERE key='bad-owner-fact'").get(),undefined);
  assert.equal(counterpartPortrait(store,at).facts.some(f=>f.content.includes('大学同学')),false);
  const batch=buildMemoryConsolidationContext(store,at+1,40,'deep')!;
  const source=batch.evidence.find(entry=>entry.sourceEventId===eventId)!;
  assert(source);
  assert.throws(()=>commitMemoryConsolidation(store,batch,{summary:'误记为对方属性',changes:[{
    key:'bad-owner-fact',kind:'user_fact',operation:'upsert',content:'对方是我的大学同学',layer:'recent',
    reason:'测试来源',sourceIds:[source.id],confidence:.75
  }]},'fixture-job',at+1),/第三方转述/);

  const follow=dm('小舟最近怎么样？');
  assert.deepEqual(qqPrivateIntroductionContext(store,follow.eventId),[{subject:'小舟',quote}]);
  const material=counterpartMaterials(store,follow.at,follow.eventId);
  assert.match(material.qqPrivateIntroductions!,/转述/);assert.doesNotMatch(material.counterpart??'',/大学同学/);
  assert.deepEqual(qqPrivateIntroductionContext(store,dm('今天吃什么？').eventId),[]);
  const groupEvent=observed();
  assert.doesNotMatch(JSON.stringify(qqGroupPersonContext(store,{botId:bot,groupId:group,senderId:subject,eventId:groupEvent})),/大学同学/);
  assert.deepEqual(qqPrivateIntroductionContext(store,groupEvent),[]);
  store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?,?,?)').run(eventId,'撤回私聊来源',follow.at);
  assert.deepEqual(qqPrivateIntroductionContext(store,follow.eventId),[]);
  assert.equal(qqPeopleOverview(store).people.find(p=>p.accountId===subject)?.privateIntroductions,undefined);
});

test('ambiguous, hypothetical, plural and unconfirmed introductions do not attach a statement to anyone',async t=>{
  const {store,binding,observed,dm}=await fixture(t);
  const none=()=>assert.equal(store.db.prepare('SELECT count(*) n FROM qq_private_introductions').get()?.n,0);
  dm('小舟喜欢摄影。');none();
  observed();
  for(const phrase of ['他喜欢摄影。','小舟喜欢摄影吗？','如果小舟喜欢摄影。','小舟是我的同学，另外一个人喜欢摄影。','小舟喜欢摄影的话就拉他一起。']){
    dm(phrase);none();
  }
  store.set('channel_binding_v1',{...binding,groupInviters:{[group]:'200009'}});
  dm('小舟是我的同事。');none();store.set('channel_binding_v1',binding);
  observed('200003','小舟');const ambiguous=dm('小舟擅长做饭。');none();
  ingestMemoryCandidates(store,[{key:'bad-name-collision',kind:'user_fact',content:'邀请人擅长做饭',confidence:.8}],
    {id:ambiguous.eventId,createdAt:ambiguous.at,kind:'user_message',body:ambiguous.body},ambiguous.at);
  assert.equal(store.db.prepare("SELECT 1 FROM memory_items WHERE key='bad-name-collision'").get(),undefined);
});
