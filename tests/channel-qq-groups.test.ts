import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createQqChannel,loadQqChannel,setQqGroups,channelRoot,ChannelStore,inboundKey,roomKey} from '../src/channels/channel-store.ts';
import {QqBridge} from '../src/channels/qq.ts';
import {parseHistory,HttpOneBot,OneBotError} from '../src/channels/onebot.ts';
import {Kernel} from '../src/kernel.ts';
import {migrateNarrative} from '../src/narrative-runtime.ts';

const groupA='33333',groupB='44444',me='11111',peer='22222';
const now=Math.ceil(Date.now()/1000);
const room=(id:string)=>({kind:'group',id});
const text=(value:string)=>({type:'text',data:{text:value}});
const line=(group:string,id:string,who:string=peer,segments:object[]=[text('群消息')])=>({
  message_type:'group',self_id:me,group_id:group,message_id:id,user_id:who,sender:{user_id:who,nickname:'小白',card:'小白同学'},time:now,message:segments,
});
const base={version:1,id:'rooms',instanceId:'chat-role',botId:me,peerId:peer,baseUrl:'http://127.0.0.1:3000',pollMs:2000} as const;
function bridgeFixture(t:TestContext,options:{groupOnly?:boolean;groups?:string[]}={}){
  const root=mkdtempSync(join(tmpdir(),'ssai-qq-rooms-'));
  const groups=options.groups??[groupA,groupB];
  const config=createQqChannel(root,{...base,...(options.groupOnly?{peerId:undefined}:{}),groupIds:groups,groupReplyPolicies:groups.includes(groupB)?{[groupB]:'mentions'}:{}});
  const dir=channelRoot(root,config.id);let store=new ChannelStore(dir);
  const pages:Record<string,unknown[]>={'':[],[groupA]:[line(groupA,'50',me)],[groupB]:[line(groupB,'50',me)]};
  const out:Record<string,any[]>={'':[],[groupA]:[],[groupB]:[]},cursors:Record<string,number>={[groupA]:0,[groupB]:0};
  const calls:{action:string;params:any}[]=[],accepted:any[]=[],historical:any[]=[],sent:{action:string;params:any}[]=[],acks:any[]=[];
  const faults={receiveRoom:'',unknownRoom:'',ackRoom:''};
  const make=()=>new QqBridge(loadQqChannel(root,config.id),store,{
    loadConfig:()=>loadQqChannel(root,config.id),
    async rpc(action,params:any){
      calls.push({action,params});
      if(action==='channel_bind')return {cursor:0,groupCursors:cursors};
      const target=params.room?.id??'';
      if(action==='channel_receive'){(params.groupHistory?historical:accepted).push(params);if(target&&faults.receiveRoom===target)throw Error('simulated RPC outage');return {eventId:'accepted-'+params.key};}
      if(action==='inbox'){const messages=out[target].filter(m=>m.id>params.after);return {messages,cursor:messages.at(-1)?.id??params.after};}
      if(action==='channel_delivered'){acks.push(params);if(target&&faults.ackRoom===target)throw Error('simulated receipt outage');return {recorded:1};}
      throw Error('unexpected RPC '+action);
    },
    onebot:{async call(action,params:any){
      calls.push({action,params});
      if(action==='get_login_info')return {user_id:me};
      if(action==='get_friend_msg_history')return {messages:pages['']};
      if(action==='get_group_msg_history')return {messages:pages[params.group_id]};
      if(action==='send_group_msg'||action==='send_private_msg'){
        sent.push({action,params});if(params.group_id&&faults.unknownRoom===params.group_id)throw new OneBotError(false,'network lost');return {message_id:'-22'};
      }
      throw Error('unexpected OneBot call '+action);
    }},
    media:{async describe(){throw Error('group media must stay out of the private media library');}},
  });
  let bridge=make();
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return {root,config,pages,out,cursors,calls,accepted,historical,sent,acks,faults,get store(){return store;},tick:()=>bridge.tick(),
    restart(){store.close();store=new ChannelStore(dir);bridge=make();}};
}

test('QQ group and private rooms with colliding IDs use separate histories, destinations, mentions, quotes and receipts',async t=>{
  const f=bridgeFixture(t);await f.tick();
  assert.equal(f.accepted.length,0);assert.equal(f.sent.length,0);
  assert.equal(f.historical.length,2);assert.ok(f.historical.every(m=>m.groupHistory&&m.groupHistoryEnd&&m.sender.id===me));
  f.pages[''].push({message_id:'51',user_id:peer,sender:{user_id:peer,nickname:'私聊昵称'},time:now,message:[text('私聊')]});
  f.pages[groupA].push(line(groupA,'51',peer,[{type:'reply',data:{id:'50'}},{type:'at',data:{qq:me}},text('群 A')]),line(groupA,'52',me));
  f.pages[groupB].push(line(groupB,'51',peer,[{type:'at',data:{qq:'all'}},{type:'image',data:{}},text('群 B')]));
  for(const group of ['',groupA,groupB])f.out[group].push({id:1,direction:'out',text:'只回原房间',...(group?{room:room(group),replyTo:{messageId:'51'}}:{})});
  await f.tick();await f.tick();
  assert.equal(f.accepted.length,3);assert.equal(new Set(f.accepted.map(v=>v.key)).size,3);
  const [dm,a,b]=f.accepted;
  assert.equal(dm.key,inboundKey(f.config,'51'));assert.deepEqual(dm.sender,{id:peer,nickname:'私聊昵称'});
  assert.deepEqual(a.sender,{id:peer,nickname:'小白',card:'小白同学'});assert.deepEqual(a.mentions,[me]);
  assert.deepEqual(a.replyTo,{messageId:'50',senderId:me});assert.equal(a.platformId,'51');assert.equal(a.room.id,groupA);
  assert.deepEqual(b.mentions,['all']);assert.equal(b.room.id,groupB);assert.deepEqual(b.attachments,[]);assert.match(b.text,/画面内容尚未读取/);
  assert.deepEqual(f.sent.map(v=>[v.action,v.params.user_id??v.params.group_id]),[['send_private_msg',peer],['send_group_msg',groupA],['send_group_msg',groupB]]);
  assert.deepEqual(f.sent[1].params.message[0],{type:'reply',data:{id:'51'}});assert.deepEqual(f.acks.map(v=>v.room?.id),[undefined,groupA,groupB]);
  assert.equal(f.calls.filter(x=>x.action.startsWith('set_group')||x.action.includes('add_request')).length,0);
});

test('a group-only QQ account can be saved with zero rooms, then enabled and restarted without private history, delivery, or receipts',async t=>{
  const f=bridgeFixture(t,{groupOnly:true,groups:[]});
  assert.equal(Object.hasOwn(loadQqChannel(f.root,f.config.id),'peerId'),false);
  f.store.putOutbound(1,'原角色本机的私聊输出',[]);
  f.store.putInbound({key:'old-private',platformId:'7',text:'私聊草稿',sentAt:now*1000,status:'pending'});
  await f.tick();
  assert.equal((f.store.status() as any).initialized,true);assert.ok((f.store.status() as any).lastPollAt);
  assert.equal(f.store.get('outboxCursor'),undefined);
  assert.deepEqual(f.calls.map(c=>c.action),['get_login_info','channel_bind']);
  assert.equal(Object.hasOwn(f.calls[1].params,'peerId'),false);
  setQqGroups(f.root,f.config.id,[groupA]);await f.tick();
  f.pages[groupA].push(line(groupA,'51'));
  f.out[groupA].push({id:1,room:room(groupA),direction:'out',text:'只回群内',replyTo:{messageId:'51'}});
  await f.tick();f.restart();await f.tick();
  assert.deepEqual(f.sent.map(s=>s.action),['send_group_msg']);
  assert.equal(f.store.nextOutbound()?.status,'queued');assert.equal(f.store.pendingInbound().length,1);
  assert.equal(f.calls.filter(c=>c.action==='get_friend_msg_history').length,0);
  const roomCalls=f.calls.filter(c=>['inbox','channel_receive','channel_delivered'].includes(c.action));
  assert.ok(roomCalls.length>0);assert.ok(roomCalls.every(c=>c.params.room.id===groupA&&!Object.hasOwn(c.params,'peerId')));
  assert.equal(Object.hasOwn(loadQqChannel(f.root,f.config.id),'peerId'),false);
  assert.throws(()=>new QqBridge({...f.config,peerId:peer},f.store,{rpc:async()=>({}),onebot:{call:async()=>({})}}),/不能替换/);
  const api=new HttpOneBot(f.config,{});
  await assert.rejects(api.call('get_friend_msg_history',{user_id:peer}),/私聊对象/);
  await assert.rejects(api.call('send_private_msg',{user_id:peer}),/私聊对象/);
  assert.throws(()=>parseHistory({messages:[]},f.config),/未启用私聊/);
});

test('a group RPC outage survives restart and an unknown group send leaves the other room available',async t=>{
  const f=bridgeFixture(t);await f.tick();
  f.pages[groupA].push(line(groupA,'60'));f.faults.receiveRoom=groupA;
  await assert.rejects(f.tick(),/RPC outage/);const first=f.accepted[0];
  f.restart();f.faults.receiveRoom='';f.faults.unknownRoom=groupA;
  for(const g of [groupA,groupB])f.out[g].push({id:1,direction:'out',text:g,room:room(g)});
  await assert.rejects(f.tick());assert.deepEqual(f.accepted.at(-1),first);
  f.restart();f.faults.unknownRoom='';await assert.rejects(f.tick(),/outbound_unknown/);
  assert.deepEqual(f.sent.map(v=>v.params.group_id),[groupA,groupB]);
  assert.throws(()=>f.store.resolveUnknown(1,{notSent:true}),/未知/);
  f.store.resolveUnknown(1,{delivered:'32'},groupA);await f.tick();
  assert.equal(f.acks.at(-1).room.id,groupA);assert.equal(f.sent.length,2);
});

test('wrong-room history, private media on group output, and a mismatching runtime destination fail closed per room',async t=>{
  const f=bridgeFixture(t);await f.tick();
  f.pages[groupA]=[line(groupB,'50')];f.out[groupB]=[{id:1,room:room(groupA),direction:'out',text:'错误目的地'}];
  f.out['']=[{id:1,direction:'out',text:'私聊继续'}];
  await assert.rejects(f.tick(),/启用的群聊/);
  assert.deepEqual(f.sent.map(s=>s.action),['send_private_msg']);
  f.pages[groupA]=[line(groupA,'50')];f.out[groupB]=[{id:1,room:room(groupB),direction:'out',text:'图片',attachments:[{kind:'image',assetId:'a'.repeat(64)}]}];
  await assert.rejects(f.tick(),/私聊媒体库/);
  assert.equal(f.sent.length,1);assert.equal(f.store.get(roomKey(groupB,'outboxCursor')),0);
  assert.throws(()=>parseHistory({messages:[{...line(groupA,'77'),sender:{user_id:'99999'}}]},f.config,groupA),/发送者/);
});

test('anonymous group lines advance both watermarks, never supply a person or inviter, and do not block the next real speaker',async t=>{
  const f=bridgeFixture(t);
  const anonymous=(id:string)=>({...line(groupA,id,peer,[text('匿名内容')]),anonymous:{name:'匿名代号',id:'77777'}});
  f.pages[groupA]=[{...line(groupA,'50','77777'),anonymous:null},anonymous('51')];
  await f.tick();
  const imported=f.historical.filter(m=>m.room.id===groupA);
  assert.deepEqual(imported.map(m=>m.platformId),['50']);assert.equal(imported[0].groupHistoryEnd,true);
  assert.equal(f.store.get(roomKey(groupA,'historyAnchor')),'51');
  f.pages[groupA]=[anonymous('51'),{...line(groupA,'52'),sub_type:'anonymous',user_id:null,sender:null,message:null}];
  await f.tick();f.restart();
  assert.equal(f.store.get(roomKey(groupA,'historyAnchor')),'52');assert.equal(f.accepted.length,0);
  f.pages[groupA]=[{...anonymous('52'),sub_type:'anonymous'},line(groupA,'53','88888',[{type:'reply',data:{id:'52'}},text('正常发言')])];
  await f.tick();
  assert.equal(f.accepted.length,1);assert.equal(f.accepted[0].sender.id,'88888');assert.deepEqual(f.accepted[0].replyTo,{messageId:'52'});
  assert.equal(f.store.get(roomKey(groupA,'historyAnchor')),'53');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM inbound WHERE platform_id IN ('51','52')").get()!.n,0);
  assert.ok(f.calls.filter(c=>c.action==='channel_bind').every(c=>!Object.keys(c.params.groupInviters??{}).length));
});

test('unsafe numeric OneBot IDs cannot impersonate the exact decimal string from any room',async t=>{
  const unsafe=JSON.parse('9007199254740993'),rounded='9007199254740992',exact='9007199254740993';
  const c={...base,peerId:rounded,groupIds:[rounded,groupA]};
  assert.throws(()=>parseHistory({messages:[{...line(rounded,'23'),group_id:unsafe}]},c,rounded),/已启用的群聊/);
  assert.throws(()=>parseHistory({messages:[{message_id:1,time:now,user_id:unsafe,message:[text('x')]}]},c),/已绑定私聊/);
  const member={...line(groupA,'30'),user_id:unsafe,sender:{user_id:unsafe}};
  const named=line(groupA,'31',exact,[{type:'reply',data:{id:'30'}},{type:'at',data:{qq:unsafe}},{type:'at',data:{qq:exact}},text('正常')]);
  const parsed=parseHistory({messages:[member,named]},c,groupA);
  assert.equal(parsed[0].skipIdentity,true);assert.equal(parsed[0].group,undefined);
  assert.equal(parsed[1].group!.sender.id,exact);assert.deepEqual(parsed[1].group!.mentions,[exact]);assert.deepEqual(parsed[1].group!.replyTo,{messageId:'30'});
  const fake=t.mock.method(globalThis,'fetch',async()=>Response.json({status:'ok',retcode:0,data:{user_id:unsafe}}));
  const api=new HttpOneBot(c,{});
  await assert.rejects(api.call('get_login_info',{}),/精确验证/);
  await assert.rejects(api.call('send_private_msg',{user_id:unsafe}),/私聊对象/);
  await assert.rejects(api.call('send_group_msg',{group_id:unsafe}),/尚未启用/);
  assert.equal(fake.mock.callCount(),1);
});

test('disable and reenable even between polls discard unsent work and establish fresh group baselines',async t=>{
  const f=bridgeFixture(t);await f.tick();
  f.store.putOutbound(1,'停用前排队',[],groupA);
  setQqGroups(f.root,f.config.id,[groupB]);setQqGroups(f.root,f.config.id,[groupA,groupB]);
  f.pages[groupA].push(line(groupA,'61'));f.cursors[groupA]=1;
  f.out[groupA]=[{id:1,direction:'out',text:'停用前产生',room:room(groupA)}];
  f.restart();await f.tick();
  assert.equal(f.sent.length,0);assert.equal(f.accepted.length,0);
  assert.equal(f.historical.length,2);
  const binds=f.calls.filter(x=>x.action==='channel_bind');
  assert.deepEqual(binds.at(-2)?.params.groupIds,[groupB]);assert.deepEqual(binds.at(-1)?.params.groupIds,[groupA,groupB]);
  f.pages[groupA].push(line(groupA,'62'));
  f.out[groupA].push({id:2,direction:'out',text:'启用后',room:room(groupA)});
  await f.tick();assert.equal(f.accepted.length,1);assert.equal(f.sent.length,1);
  assert.deepEqual(loadQqChannel(f.root,f.config.id).groupReplyPolicies,{[groupB]:'mentions'});
});

test('first group history has a capped, durable ordered batch with original timestamps and a single end marker',async t=>{
  const f=bridgeFixture(t),prior=now-86400;
  f.pages[groupA]=Array.from({length:40},(_,i)=>({...line(groupA,String(100+i),i===11?me:peer,[{type:'at',data:{qq:me}},text('旧消息')]),time:prior+i}));
  f.pages[groupB]=[];
  f.faults.receiveRoom=groupA;
  await assert.rejects(f.tick(),/RPC outage/);
  assert.equal(f.accepted.length,0);assert.equal(f.sent.length,0);assert.equal(f.historical.length,1);assert.equal(f.historical[0].groupHistoryEnd,undefined);
  f.restart();f.faults.receiveRoom='';await f.tick();await f.tick();
  const batch=f.historical.slice(1);
  assert.equal(batch.length,30);assert.deepEqual(f.historical[0],batch[0]);assert.ok(batch.every(m=>m.groupHistory===true&&m.room.id===groupA));
  assert.deepEqual(batch.map(m=>m.platformId),Array.from({length:30},(_,i)=>String(110+i)));
  assert.equal(batch[0].sentAt,(prior+10)*1000);assert.equal(batch[1].sender.id,me);assert.deepEqual(batch[1].mentions,[me]);
  assert.equal(batch.filter(m=>m.groupHistoryEnd).length,1);assert.equal(batch.at(-1).groupHistoryEnd,true);
  assert.equal(f.calls.find(c=>c.action==='get_group_msg_history')?.params.count,30);
  assert.equal(f.accepted.length,0);assert.equal(f.sent.length,0);
  setQqGroups(f.root,f.config.id,[groupB],{},{});setQqGroups(f.root,f.config.id,[groupA,groupB],{}, {[groupA]:peer});
  f.pages[groupA].push(line(groupA,'500'));await f.tick();
  assert.equal(f.historical.length,31);assert.equal(f.accepted.length,0);
  assert.equal(f.calls.filter(c=>c.action==='channel_bind').at(-1)?.params.groupInviters[groupA],peer);
  assert.throws(()=>setQqGroups(f.root,f.config.id,[groupA],{}, {[groupA]:me}),/邀请人/);
});

test('private output and its unknown delivery state survive the one-room SQLite schema migration',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ssai-qq-migrate-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const old=new DatabaseSync(join(dir,'channel.sqlite'));
  old.exec("CREATE TABLE outbound(message_id INTEGER PRIMARY KEY,text TEXT NOT NULL,status TEXT NOT NULL,platform_id TEXT,error TEXT);INSERT INTO outbound VALUES(5,'已保存','sending',NULL,NULL)");old.close();
  const store=new ChannelStore(dir);t.after(()=>store.close());store.recover();store.putOutbound(5,'在群中',[],groupA);
  assert.equal(store.nextOutbound()?.status,'unknown');assert.equal(store.nextOutbound(groupA)?.status,'queued');
});

for(const groupOnly of [true,false])test(`a simulated OneBot room drives the real Kernel with ${groupOnly?'an existing character and no private peer':'a fresh private binding'}`,async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-qq-room-kernel-')),kernel=new Kernel(root);
  const config=createQqChannel(root,{...base,...(groupOnly?{peerId:undefined}:{}),groupIds:[groupA],groupInviters:{[groupA]:peer}});
  const bridgeStore=new ChannelStore(channelRoot(root,config.id));
  t.after(()=>{kernel.close();bridgeStore.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:config.instanceId,provider:'demo',clock:'real',personaPath:resolve('characters/linche.json')});
  if(groupOnly)await kernel.dispatch('send',{id:config.instanceId,key:'previous-local-turn',text:'LOCAL-ONLY-HISTORY'});
  const clock=Math.floor(Date.now()/86400000)*86400000-86400000+4*3600000;
  const history=[{...line(groupA,'40',peer,[{type:'at',data:{qq:me}},text('过去的招呼')]),time:clock/1000-60}];
  const sends:{action:string;params:any}[]=[],bridge=new QqBridge(config,bridgeStore,{
    rpc:(method,params)=>kernel.dispatch(method,params),
    onebot:{async call(action,params){
      if(action==='get_login_info')return {user_id:me};
      if(action==='get_friend_msg_history'){assert.equal(groupOnly,false);return {messages:[]};}
      if(action==='get_group_msg_history')return {messages:history};
      if(action.startsWith('send_')){sends.push({action,params});return {message_id:'888'};}
      throw Error('unexpected action');
    }},
  });
  await bridge.tick();
  const store=kernel.store(config.instanceId);
  store.set('config',{...store.config,clock:'test',testNow:clock});migrateNarrative(store,clock);
  store.db.prepare("UPDATE events SET status='done' WHERE status='pending' AND kind!='qq_group_message'").run();
  store.db.prepare("UPDATE events SET due_at=? WHERE kind='qq_group_message'").run(clock);
  store.set('next_narrative_at',clock+86400000);store.set('next_wake_at',clock+86400000);
  const provider=kernel.narrativeProvider(config.instanceId,store);let observations=0,decisions=0;
  kernel.narrativeProviders.set(config.instanceId,{
    narrate:c=>provider.narrate(c),perceive:c=>provider.perceive(c),decideCharacter:c=>provider.decideCharacter(c),
    observeGroupHistory:async c=>{observations++;assert.match(c.lines[0].text,/过去的招呼/);assert.ok(c.inviter);assert.doesNotMatch(JSON.stringify(c),/LOCAL-ONLY-HISTORY/);return {decision:{impressions:[]}};},
    decideGroup:async c=>{decisions++;assert.match(c.current.text,/现在询问/);assert.doesNotMatch(JSON.stringify(c),/LOCAL-ONLY-HISTORY/);return {decision:{messages:['听到了。']}};},
  });
  await kernel.tickInstance(config.instanceId);await bridge.tick();
  assert.equal(observations,1);assert.equal(decisions,0);assert.deepEqual(sends,[]);
  history.push({...line(groupA,'41',peer,[{type:'at',data:{qq:me}},text('现在询问')]),time:clock/1000});
  await bridge.tick();await kernel.tickInstance(config.instanceId);await bridge.tick();
  assert.equal(decisions,1);assert.equal(sends.length,1);assert.equal(sends[0].action,'send_group_msg');assert.equal(sends[0].params.group_id,groupA);
  assert.deepEqual(sends[0].params.message[0],{type:'reply',data:{id:'41'}});
  assert.equal(bridgeStore.nextOutbound(groupA),undefined);
});
