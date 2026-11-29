import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ChannelStore,createQqChannel,loadQqChannel,validateQqConfig,type QqChannelConfig} from '../src/channels/channel-store.ts';
import {QqBridge} from '../src/channels/qq.ts';
import {HttpOneBot,OneBotError,type OneBot} from '../src/channels/onebot.ts';
import {MediaLibrary} from '../src/media-library.ts';
import {normalizeQqMessage,type MediaPerceiver} from '../src/channels/media.ts';
const config:QqChannelConfig={version:1,id:'qq-new',instanceId:'new-role',botId:'11223344',peerId:'55667788',baseUrl:'http://127.0.0.1:3000',pollMs:2000};
const seconds=Math.floor(Date.now()/1000);
const msg=(id:string,text:string,sender=config.peerId)=>({message_id:id,user_id:sender,time:seconds,message:[{type:'text',data:{text}}]});
function fixture(t:Parameters<Parameters<typeof test>[1]>[0]){
  const dir=mkdtempSync(join(tmpdir(),'ssai-qq-'));let store=new ChannelStore(dir);const library=new MediaLibrary(dir);let media:MediaPerceiver|undefined;
  t.after(()=>{library.close();try{store.close();}catch{}rmSync(dir,{recursive:true,force:true});});
  let history:ReturnType<typeof msg>[]=[msg('1','绑定前旧消息')],messages:{id:number;direction:string;text:string;attachments?:{kind:'image';assetId:string}[]}[]=[{id:1,direction:'out',text:'绑定前角色消息'}];
  const calls:{method:string;params:Record<string,unknown>}[]=[];const sent:Record<string,unknown>[]=[];
  let ackFailure=false,receiveFailure=false,sendError:Error|undefined,login=config.botId;
  const rpc=async(method:string,params:Record<string,unknown>)=>{
    calls.push({method,params});
    if(method==='channel_bind')return {cursor:1};
    if(method==='inbox'){const rows=messages.filter(m=>m.id>Number(params.after));return {messages:rows,cursor:rows.at(-1)?.id??params.after};}
    if(method==='channel_receive'){if(receiveFailure)throw new Error('runtime disconnected');return {eventId:'event-'+params.key};}
    if(method==='channel_delivered'){if(ackFailure)throw new Error('ack disconnected');return {recorded:1};}
    throw new Error('unexpected RPC');
  };
  const onebot:OneBot={async call(action,params){if(action==='get_login_info')return {user_id:login};if(action==='get_friend_msg_history')return {messages:history};if(action==='send_private_msg'){sent.push(params);if(sendError)throw sendError;return {message_id:'-42'};}throw new Error('unexpected action');}};
  let bridge=new QqBridge(config,store,{rpc,onebot,library,media});
  return {get bridge(){return bridge;},get store(){return store;},calls,sent,library,setMedia(value:MediaPerceiver){media=value;bridge=new QqBridge(config,store,{rpc,onebot,library,media});},setHistory(v:typeof history){history=v;},setMessages(v:typeof messages){messages=v;},setAckFailure(v:boolean){ackFailure=v;},setReceiveFailure(v:boolean){receiveFailure=v;},setSendError(e?:Error){sendError=e;},setLogin(v:string){login=v;},restart(){store.close();store=new ChannelStore(dir);bridge=new QqBridge(config,store,{rpc,onebot,library,media});}};
}
test('first binding skips both existing histories; new input uses stable key, original time, and matching bot/peer',async t=>{
  const f=fixture(t);await f.bridge.tick();assert.equal(f.calls.filter(c=>c.method==='channel_receive').length,0);assert.equal(f.sent.length,0);
  f.setHistory([msg('1','绑定前旧消息'),msg('2','三分钟后提醒我')]);await f.bridge.tick();await f.bridge.tick();
  const received=f.calls.filter(c=>c.method==='channel_receive');assert.equal(received.length,1);assert.equal(received[0].params.sentAt,seconds*1000);assert.equal(received[0].params.botId,config.botId);assert.equal(received[0].params.peerId,config.peerId);assert.equal(received[0].params.text,'三分钟后提醒我');assert.match(String(received[0].params.key),/^qq:[a-f0-9]{64}$/);
  assert.deepEqual(f.calls.find(c=>c.method==='inbox')?.params,{id:config.instanceId,channel:'qq',botId:config.botId,peerId:config.peerId,after:1});
});
test('runtime outage retains input; restart retries identical payload once accepted',async t=>{
  const f=fixture(t);await f.bridge.tick();f.setHistory([msg('1','绑定前旧消息'),msg('2','你好')]);f.setReceiveFailure(true);await assert.rejects(f.bridge.tick());
  const first=f.calls.find(c=>c.method==='channel_receive')!.params;f.restart();f.setReceiveFailure(false);await f.bridge.tick();await f.bridge.tick();
  const r=f.calls.filter(c=>c.method==='channel_receive');assert.equal(r.length,2);assert.deepEqual(r[1].params,first);assert.equal(f.store.pendingInbound().length,0);
});
test('proactive outbox sends without new input and receipt retries never resend QQ',async t=>{
  const f=fixture(t);await f.bridge.tick();f.setMessages([{id:1,direction:'out',text:'old'},{id:2,direction:'out',text:'刚看到一件有趣的事'}]);f.setAckFailure(true);await assert.rejects(f.bridge.tick());assert.equal(f.sent.length,1);assert.equal(f.store.nextOutbound()?.status,'sent');
  f.restart();f.setAckFailure(false);await f.bridge.tick();assert.equal(f.sent.length,1);assert.equal(f.store.nextOutbound(),undefined);
  const ack=f.calls.find(c=>c.method==='channel_delivered')!;assert.equal(ack.params.externalId,'-42');assert.equal(ack.params.botId,config.botId);
});
test('ambiguous send outcome blocks retry and later outputs across restart',async t=>{
  const f=fixture(t);await f.bridge.tick();f.setMessages([{id:2,direction:'out',text:'one'},{id:3,direction:'out',text:'two'}]);f.setSendError(new OneBotError(false,'timeout'));await assert.rejects(f.bridge.tick());assert.equal(f.store.nextOutbound()?.status,'unknown');
  f.restart();f.setSendError();await assert.rejects(f.bridge.tick(),/unknown/);assert.equal(f.sent.length,1);
  f.store.resolveUnknown(2,{delivered:'77'});await f.bridge.tick();assert.equal(f.sent.length,2);assert.equal(f.store.nextOutbound(),undefined);
});
test('crash in sending is unknown, explicit platform rejection can retry',async t=>{
  const original=Date.now;let now=original();t.after(()=>{Date.now=original;});Date.now=()=>now;
  const f=fixture(t);await f.bridge.tick();f.store.putOutbound(2,'message');f.store.setOutbound(2,'sending');f.restart();assert.equal(f.store.nextOutbound()?.status,'unknown');
  f.store.resolveUnknown(2,{notSent:true});f.setSendError(new OneBotError(true,'rejected'));await assert.rejects(f.bridge.tick());assert.equal(f.store.nextOutbound()?.status,'queued');
  f.restart();f.setSendError();now+=2000;await f.bridge.tick();assert.equal(f.sent.length,1);assert.equal(f.store.nextOutbound()?.status,'queued');
  now+=28_000;await f.bridge.tick();assert.equal(f.store.nextOutbound(),undefined);
});
test('gateway status=failed after an NTQQ timeout never loops even when the queued send already appears in history',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const bot=new HttpOneBot(config);
  const send=()=>bot.call('send_private_msg',{user_id:config.peerId,message:[{type:'text',data:{text:'private'}}]});
  globalThis.fetch=async()=>Response.json({status:'failed',retcode:200,message:'NTEvent Timeout'});
  const failure=await send().catch(e=>e);
  assert.ok(failure instanceof OneBotError);assert.equal(failure.definite,false);
  const f=fixture(t);await f.bridge.tick();f.store.putOutbound(5,'pending');
  f.setSendError(failure);await assert.rejects(f.bridge.tick());assert.equal(f.store.nextOutbound()?.status,'unknown');
  f.setHistory([msg('1','old'),msg('8','pending',config.botId)]);
  f.restart();for(let i=0;i<4;i++)await assert.rejects(f.bridge.tick(),/unknown/);
  assert.equal(f.sent.length,1);
  globalThis.fetch=async()=>Response.json({status:'failed',retcode:1400,message:'private'});
  await assert.rejects(send(),(e:unknown)=>e instanceof OneBotError&&e.definite&&!e.message.includes('private'));
});
test('legacy generic rejection stays unresolved on upgrade, pending unsent rows stay queued',async t=>{
  const f=fixture(t);await f.bridge.tick();
  f.store.putOutbound(2,'old failure');f.store.setOutbound(2,'queued',undefined,'QQ 明确拒绝发送，将稍后重试');
  f.store.putOutbound(3,'never submitted');f.restart();await assert.rejects(f.bridge.tick(),/unknown/);
  assert.equal(f.sent.length,0);assert.equal(f.store.nextOutbound()?.status,'unknown');
  f.store.resolveUnknown(2,{delivered:'67'});await f.bridge.tick();assert.equal(f.sent.length,1);
});
test('missing history overlap does not skip cursor or invent complete recovery',async t=>{
  const f=fixture(t);await f.bridge.tick();f.setHistory([msg('44','missing segment')]);await assert.rejects(f.bridge.tick(),/history_gap/);assert.equal(f.store.get('historyAnchor'),'1');assert.equal(f.calls.filter(c=>c.method==='channel_receive').length,0);
});
test('logged in bot mismatch prevents all sends and receipts',async t=>{
  const f=fixture(t);f.setLogin('99999999');await assert.rejects(f.bridge.tick(),/登录账号/);assert.equal(f.calls.length,0);assert.equal(f.sent.length,0);
});
test('foreign sender cannot leak into bound character; own sent messages do not loop',async t=>{
  const f=fixture(t);await f.bridge.tick();f.setHistory([msg('1','绑定前旧消息'),msg('2','mine',config.botId)]);await f.bridge.tick();assert.equal(f.calls.filter(c=>c.method==='channel_receive').length,0);
  f.setHistory([msg('2','mine',config.botId),msg('3','private','99999999')]);await assert.rejects(f.bridge.tick(),/已绑定私聊/);
});
test('media fallback explicitly leaves unavailable contents unknown; successful perception retains text order',async()=>{
  const message={...msg('2',''),message:[{type:'text',data:{text:'看这个'}},{type:'image',data:{url:'https://example.com/a.png'}},{type:'record',data:{file:'voice'}}]};
  const unknown=await normalizeQqMessage(message);assert.match(unknown,/看这个/);assert.match(unknown,/图片，画面内容尚未读取/);assert.match(unknown,/语音，内容尚未读取/);assert.doesNotMatch(unknown,/example.com/);
  const known=await normalizeQqMessage(message,{async describe(s){return s.type==='record'?'（语音转写，可能有识别误差：你好）':'（图片可见内容：一只猫）';}});assert.equal(known,'看这个\n（图片可见内容：一只猫）\n（语音转写，可能有识别误差：你好）');
});
test('configuration is explicit, immutable, loopback only, and contains no secret value',t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-qq-config-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.deepEqual(createQqChannel(root,config),config);assert.deepEqual(loadQqChannel(root,config.id),config);assert.throws(()=>createQqChannel(root,config),/EEXIST/);
  assert.throws(()=>validateQqConfig({...config,baseUrl:'http://example.com:3000'}));assert.throws(()=>validateQqConfig({...config,token:'secret'}));assert.throws(()=>validateQqConfig({...config,botId:config.peerId}));
});

test('overlapping ticks cannot duplicate external sends',async t=>{
  const f=fixture(t);await f.bridge.tick();f.setMessages([{id:2,direction:'out',text:'only once'}]);await Promise.all([f.bridge.tick(),f.bridge.tick(),f.bridge.tick()]);assert.equal(f.sent.length,1);
});
test('stopping a bridge retains queued messages without starting another platform send',async t=>{
  const f=fixture(t);await f.bridge.tick();f.setMessages([{id:2,direction:'out',text:'pending'}]);
  const controller=new AbortController();controller.abort();await f.bridge.tick(controller.signal);
  assert.equal(f.sent.length,0);await f.bridge.tick();assert.equal(f.sent.length,1);
});
test('new channel config cannot retarget an existing persistent queue',t=>{
  const f=fixture(t);assert.throws(()=>new QqBridge({...config,peerId:'99887766'},f.store,{rpc:async()=>({}),onebot:{async call(){return {};}}}),/不能替换/);
});

test('image and caption travel as one platform message; receipt retry after restart never repeats the image',async t=>{
  const f=fixture(t),bytes=Buffer.from('GIF89a\x01\x02\x03'),asset=f.library.capture(bytes,{kind:'sticker'});await f.bridge.tick();
  f.setMessages([{id:2,direction:'out',text:'晚安',attachments:[{kind:'image',assetId:asset.id}]}]);f.setAckFailure(true);await assert.rejects(f.bridge.tick());
  assert.equal(f.sent.length,1);assert.deepEqual(f.sent[0].message,[{type:'text',data:{text:'晚安'}},{type:'image',data:{file:'base64://'+bytes.toString('base64')}}]);
  f.restart();f.setAckFailure(false);await f.bridge.tick();assert.equal(f.sent.length,1);assert.equal(f.store.nextOutbound(),undefined);
});
test('local missing/corrupt image is a queued failure before network send, not an ambiguous platform send',async t=>{
  const f=fixture(t),asset=f.library.capture(Buffer.from('GIF89a\x01\x02\x03'),{kind:'sticker'});await f.bridge.tick();
  writeFileSync(join(f.library.root,'assets',asset.id),Buffer.from('bad'));
  f.setMessages([{id:2,direction:'out',text:'',attachments:[{kind:'image',assetId:asset.id}]}]);await assert.rejects(f.bridge.tick(),/媒体文件无效/);
  assert.equal(f.sent.length,0);assert.equal(f.store.nextOutbound()?.status,'queued');assert.equal(f.calls.filter(c=>c.method==='channel_delivered').length,0);
});
test('captured incoming attachment and its source key survive RPC outage unchanged',async t=>{
  const f=fixture(t),bytes=Buffer.from('GIF89a\x01\x02\x03');let perceptions=0;
  f.setMedia({async describe(){throw new Error('not called');},async perceive(_segment,context){perceptions++;const asset=f.library.capture(bytes,{kind:'sticker',...context});return {text:`（${asset.title}；动态画面内容尚未读取。）`,attachment:{kind:'image',assetId:asset.id}};}});
  await f.bridge.tick();f.setHistory([msg('1','绑定前旧消息'),{...msg('2',''),message:[{type:'mface',data:{url:'https://gchat.qpic.cn/fixture.gif'}}]}] as ReturnType<typeof msg>[]);f.setReceiveFailure(true);await assert.rejects(f.bridge.tick());
  const first=f.calls.find(c=>c.method==='channel_receive')!.params,attachments=first.attachments as {assetId:string}[];assert.equal(attachments.length,1);assert.equal(f.library.capturedFor(attachments[0].assetId,String(first.key)),true);assert.equal(perceptions,1);
  f.restart();f.setReceiveFailure(false);await f.bridge.tick();assert.equal(perceptions,1);assert.deepEqual(f.calls.filter(c=>c.method==='channel_receive')[1].params,first);assert.deepEqual(f.library.list({canRead:()=>false}),[]);
});
test('reusing the same durable output ID with different attachments is rejected',t=>{
  const f=fixture(t),a='a'.repeat(64),b='b'.repeat(64);f.store.putOutbound(9,'',[{kind:'image',assetId:a}]);assert.throws(()=>f.store.putOutbound(9,'',[{kind:'image',assetId:b}]),/冲突/);
});

test('input arriving during slow initial binding is not lost by a later history start timestamp',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ssai-qq-bind-')),store=new ChannelStore(dir),original=Date.now;let now=seconds*1000,history=[msg('1','old')];const received:Record<string,unknown>[]=[];
  t.after(()=>{Date.now=original;store.close();rmSync(dir,{recursive:true,force:true});});Date.now=()=>now;
  const bridge=new QqBridge(config,store,{onebot:{async call(action){return action==='get_login_info'?{user_id:config.botId}:{messages:history};}},rpc:async(method,params)=>{
    if(method==='channel_bind'){now+=3000;return {cursor:0};}if(method==='inbox')return {messages:[],cursor:0};if(method==='channel_receive'){received.push(params);return {eventId:'event-two'};}throw new Error('unexpected');
  }});
  await bridge.tick();history=[msg('1','old'),{...msg('2','binding in progress'),time:seconds+1}];await bridge.tick();assert.equal(received.length,1);assert.equal(received[0].sentAt,(seconds+1)*1000);
});

test('binding starts before a friend exists; the first later greeting survives a day and a bridge restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ssai-qq-await-friend-'));
  let store=new ChannelStore(dir),now=seconds*1000,unavailable=true,binds=0;
  const originalNow=Date.now;
  Date.now=()=>now;
  t.after(()=>{Date.now=originalNow;store.close();rmSync(dir,{recursive:true,force:true});});
  const boundAt=now,received:string[]=[];
  const deps={
    onebot:{async call(action:string){
      if(action==='get_login_info')return {user_id:config.botId};
      if(action==='get_friend_msg_history'){
        if(unavailable)throw new Error('尚未成为好友');
        return {messages:[msg('1','绑定前或同秒'),{...msg('2','刚加上好友'),time:seconds+86400}]};
      }
      throw new Error('unexpected '+action);
    }},
    async rpc(method:string,params:Record<string,unknown>){
      if(method==='channel_bind'){binds++;return {boundAt,cursor:0};}
      if(method==='channel_receive'){received.push(String(params.text));return {eventId:'received'};}
      if(method==='inbox')return {messages:[],cursor:0};
      throw new Error('unexpected '+method);
    },
  };
  let bridge=new QqBridge(config,store,deps);
  await assert.rejects(bridge.tick(),/尚未成为好友/);
  await assert.rejects(bridge.tick(),/尚未成为好友/);
  assert.equal(binds,1);
  assert.equal(store.get('accountInitialized'),true);
  assert.notEqual(store.get('initialized'),true);
  store.close();store=new ChannelStore(dir);bridge=new QqBridge(config,store,deps);
  now+=86400000;unavailable=false;
  await bridge.tick();await bridge.tick();
  assert.equal(store.get('initialized'),true);
  assert.deepEqual(received,['刚加上好友']);
});
