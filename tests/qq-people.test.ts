import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
import {qqGroupPersonContext,qqPeopleOverview,qqPersonKey,qqPrivateAccountKnown,recordQqGroupImpression,recordQqPersonMessage} from '../src/qq-people.ts';

const bot='100001',peer='200001',other='200002',room='300001',otherRoom='300002';
function fixture(t: {after:(fn:()=>void)=>void}){
  const root=mkdtempSync(join(tmpdir(),'qq-people-'));
  const store=new Store(root);
  store.set('channel_binding_v1',{channel:'qq',botId:bot,peerId:peer,boundAt:0,cursor:0});
  t.after(()=>{if(store.db.isOpen)store.close();rmSync(root,{recursive:true,force:true});});
  const add=(eventId:string,id:string,groupId:string|undefined,text:string,at:number,card?:string,nickname?:string)=>
    recordQqPersonMessage(store,{eventId,botId:bot,sender:{id,nickname,card},groupId,text,at});
  const context=(eventId:string,id:string,groupId=room)=>qqGroupPersonContext(store,{eventId,botId:bot,senderId:id,groupId});
  const impression=(eventId:string,text:string,at:number)=>recordQqGroupImpression(store,{eventId,impression:text,at});
  return {store,root,add,context,impression};
}

test('QQ identities survive renames and nick collisions without sharing private or other-group evidence',t=>{
  const {add,context,impression,store}=fixture(t);
  const known=add('direct',peer,undefined,'只在私聊提到的事情',1,undefined,'私聊昵称');
  assert.equal(add('elsewhere',peer,otherRoom,'另一群的秘密',2,'另一个名片','只在别处出现的昵称'),known);
  impression('elsewhere','另一群里的主观印象',3);
  assert.equal(add('old',peer,room,'周末想去爬山',4,'相同名字','原昵称'),known);
  assert.notEqual(add('another',other,room,'另一个人发的内容',5,'相同名字','原昵称'),known);
  recordQqGroupImpression(store,{eventId:'old',impression:'这次他说想爬山',quote:'想去爬山',at:6});
  assert.equal(add('current',peer,room,'出发之前碰面',7,'新名片','新昵称'),known);
  add('future',peer,room,'未来才说的话',9,'以后的名片');

  const view=context('current',peer);
  assert.equal(view.personKey,known);
  assert.equal(view.displayName,'新名片');
  assert.deepEqual(view.aliases,['新名片','新昵称','相同名字','原昵称']);
  assert.equal(view.familiarAccount,true);
  assert.deepEqual(view.recentMessages,[{eventId:'old',text:'周末想去爬山',at:4}]);
  assert.deepEqual(view.impressions,[{text:'这次他说想爬山',eventId:'old',at:6,quote:'想去爬山'}]);
  assert.doesNotMatch(JSON.stringify(view),/私聊|另一群|另一个人|只在别处|未来|以后的|200001/);
  const stranger=context('another',other);
  assert.equal(stranger.familiarAccount,false);
  assert.deepEqual(stranger.impressions,[]);assert.deepEqual(stranger.recentMessages,[]);
  assert.throws(()=>context('current',other));
  assert.throws(()=>context('current',peer,otherRoom));
  assert.equal(store.db.prepare("SELECT excerpt FROM qq_person_messages WHERE event_id='direct'").get()?.excerpt,null);
  assert.notEqual(known,qqPersonKey('100002',peer));
});

test('only committed, same-room, visible source events can contribute to a group impression',t=>{
  const {store,add,context,impression}=fixture(t);
  add('a',peer,room,'共同经历',1);
  add('a',peer,room,'共同经历',1);
  assert.throws(()=>add('a',other,room,'同一平台消息',1));
  add('private',peer,undefined,'仅私聊',2);
  assert.throws(()=>add('forged',other,undefined,'冒用私聊身份',2));
  assert.throws(()=>impression('private','不可改为群印象',3));
  assert.throws(()=>impression('missing','凭空捏造的证据',3));
  assert.throws(()=>impression('a','a'.repeat(301),3));
  assert.throws(()=>recordQqGroupImpression(store,{eventId:'a',impression:'这是别人的话',quote:'仅私聊',at:3}));
  impression('a','一次有来源的观察',3);
  impression('a','一次有来源的观察',4);
  assert.throws(()=>impression('a','复测改写了结论',4));
  assert.throws(()=>store.transaction(()=>{add('rolled-back',peer,room,'未提交的内容',5);throw new Error('中断');}));
  add('b',peer,room,'本次消息',6);
  assert.equal(context('b',peer).recentMessages.length,1);
  store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?,?,?)').run('a','撤回的来源',6);
  const view=context('b',peer);
  assert.deepEqual(view.recentMessages,[]);
  assert.deepEqual(view.impressions,[]);
});

test('administrative projection identifies bound private peer, grouped aliases and attributed opinions',t=>{
  const {store,add,impression}=fixture(t);
  add('a',peer,room,'在群里发言',1,'同一个名片','群内昵称');
  add('b',other,room,'在群里发言',2,'同一个名片','群内昵称');
  add('p',peer,undefined,'私聊正文不属于群成员投影',3,undefined,'私聊昵称');
  add('c',peer,otherRoom,'另一个群',4,'别群名片');
  impression('a','来自当前群的一次观察',5);impression('c','另一群里的观察',6);
  const result=qqPeopleOverview(store);
  assert.equal(result.total,2);
  const person=result.people.find(p=>p.accountId===peer)!;
  assert.equal(person.personKey,qqPersonKey(bot,peer)); assert.equal(person.isPrivatePeer,true);
  assert.equal(result.people.find(p=>p.accountId===other)?.isPrivatePeer,false);
  assert.deepEqual(person.rooms.find(r=>r.groupId===room)?.impressions,[{text:'来自当前群的一次观察',eventId:'a',at:5}]);
  assert.equal(person.rooms.find(r=>r.kind==='private')?.messageCount,1);
  assert(person.aliases.some(a=>a.kind==='card'&&a.groupId===otherRoom&&a.name==='别群名片'));
  assert(person.aliases.some(a=>a.kind==='nickname'&&a.scope==='private'&&a.name==='私聊昵称'));
  assert.doesNotMatch(JSON.stringify(result),/私聊正文/);
});

test('migrates only historically verified QQ private messages into the bound identity and retains them on reopen',t=>{
  const {store,root}=fixture(t);
  store.db.exec('DROP TABLE qq_person_impressions; DROP TABLE qq_person_messages');
  const legacy=store.enqueue('user_message',{text:'角色处理过的消息',channel:'qq'},'verified',100);
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES ('legacy-read',?,0,105,120,'completed','character')").run(legacy.eventId);
  const unread=store.enqueue('user_message',{text:'睡眠中送达，尚未读',channel:'qq'},'unread',130);
  const message=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in','未读',130,?)")
    .run(unread.eventId,unread.eventId);
  store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,130,'deep','silent')").run(unread.eventId,message.lastInsertRowid);
  store.enqueue('user_message',{text:'既无已读回执也无完成的运行',channel:'qq'},'unknown',150);
  store.enqueue('user_message',{text:'终端输入'},'terminal',200);
  store.close();
  const fresh=new Store(root);
  try{
    const {people}=qqPeopleOverview(fresh);
    assert.equal(people.length,1);
    assert.equal(people[0].accountId,peer);
    assert.deepEqual(people[0].rooms,[{kind:'private',messageCount:1,lastAt:120,impressions:[]}]);
  }finally{fresh.close();}
});


test('a read private QQ message only receives a recognition flag from a prior visible same-account source',t=>{
  const {store,add}=fixture(t);
  add('group-friend',peer,room,'群内内容',1,'只在群里的名片');
  add('dm',peer,undefined,'私聊话题',2);
  assert.equal(qqPrivateAccountKnown(store,bot,peer,'dm'),true);
  assert.equal(qqPrivateAccountKnown(store,bot,peer,'group-friend'),false);
  assert.equal(qqPrivateAccountKnown(store,bot,other,'dm'),false);
  store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?,?,?)').run('group-friend','撤回',2);
  assert.equal(qqPrivateAccountKnown(store,bot,peer,'dm'),false);
  add('future-friend',peer,room,'未来才看见',3);
  assert.equal(qqPrivateAccountKnown(store,bot,peer,'dm'),false);
});
