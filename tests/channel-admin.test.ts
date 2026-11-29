import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,statSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {ChannelAdmin,channelEnvironment} from '../src/channel-admin.ts';
import {startAdmin} from '../src/admin.ts';
import {socketPath} from '../src/client.ts';

async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-channel-admin-'));let login='12345678',sendCount=0;const actions:string[]=[];
  const api=http.createServer(async(req,res)=>{for await(const _ of req){};actions.push(req.url!);res.setHeader('Content-Type','application/json');
    const data=req.url==='/get_login_info'?{user_id:login,nickname:'Fixture QQ'}:req.url==='/get_group_list'?[{group_id:901234,group_name:'周末摄影'}]:req.url==='/get_friend_msg_history'?{messages:[]}:{message_id:String(++sendCount)};
    res.end(JSON.stringify({status:'ok',retcode:0,data}));
  });await new Promise<void>(r=>api.listen(0,'127.0.0.1',r));
  const rpcCalls:string[]=[];
  const runtime=net.createServer(s=>{s.once('data',bytes=>{const p=JSON.parse(bytes.toString());rpcCalls.push(p.method);s.end(JSON.stringify({id:p.id,ok:true,result:p.method==='channel_bind'?{cursor:0}:p.method==='inbox'?{cursor:0,messages:[]}:{}})+'\n');});});
  await new Promise<void>(r=>runtime.listen(socketPath(root),r));
  function role(id:string,{clock='real',messages=0,bound=false}={}){
    const dir=join(root,'instances',id);mkdirSync(dir,{recursive:true});const db=new DatabaseSync(join(dir,'state.sqlite'));
    db.exec('CREATE TABLE messages(id INTEGER);CREATE TABLE meta(key TEXT,value TEXT)');db.prepare('INSERT INTO meta VALUES (?,?)').run('config',JSON.stringify({clock}));
    if(messages)db.exec('INSERT INTO messages VALUES (1)');if(bound)db.prepare('INSERT INTO meta VALUES (?,?)').run('channel_binding_v1','{}');db.close();
  }
  role('new-role');role('second-role');const manager=new ChannelAdmin(root);
  t.after(async()=>{await manager.close();await new Promise<void>(r=>api.close(()=>r()));await new Promise<void>(r=>runtime.close(()=>r()));rmSync(root,{recursive:true,force:true});});
  const baseUrl=`http://127.0.0.1:${(api.address() as net.AddressInfo).port}`;
  const payload={instanceId:'new-role',botId:login,peerId:'87654321',baseUrl,accessToken:'private-fixture-token'};
  return {root,manager,role,payload,baseUrl,actions,rpcCalls,login:(value:string)=>login=value};
}
async function until(fn:()=>boolean){const start=Date.now();while(!fn()){if(Date.now()-start>3000)throw new Error('condition timeout');await new Promise(r=>setTimeout(r,10));}}
test('QQ admin saves secrets privately, rejects replacing account or role, and never sends on configure',async t=>{
  const f=await fixture(t);const {id}=await f.manager.configure(f.payload);
  assert.equal(f.actions.filter(a=>a==='/send_private_msg').length,0);assert.deepEqual(f.rpcCalls,[]);
  assert.equal((f.manager.list() as any[])[0].enabled,false);
  assert.doesNotMatch(JSON.stringify(f.manager.list()),/private-fixture-token/);
  const file=join(f.root,'channels',id,'credentials.json');assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(channelEnvironment(f.root,id).SSAI_CHANNEL_ACCESS_TOKEN,'private-fixture-token');
  assert.doesNotMatch(readFileSync(join(f.root,'channels',id,'config.json'),'utf8'),/private-fixture-token/);
  await assert.rejects(f.manager.configure(f.payload),/已有 QQ/);
  await assert.rejects(f.manager.configure({...f.payload,instanceId:'second-role'}),/其他角色/);
});
test('fresh real-clock roles and actual account matching are required before saving',async t=>{
  const f=await fixture(t);f.login('22222222');await assert.rejects(f.manager.configure(f.payload),/不一致/);assert.equal(existsSync(join(f.root,'channels')),false);
  f.login(f.payload.botId);f.role('old-role',{messages:1});await assert.rejects(f.manager.configure({...f.payload,instanceId:'old-role'}),/尚未开始聊天/);
  f.role('test-role',{clock:'test'});await assert.rejects(f.manager.configure({...f.payload,instanceId:'test-role'}),/真实时间/);
  f.role('bound-role',{bound:true});await assert.rejects(f.manager.configure({...f.payload,instanceId:'bound-role'}),/已有渠道绑定/);
  await assert.rejects(f.manager.probe({baseUrl:'https://example.com',accessToken:'private-fixture-token'}));
});
test('an existing real role with conversations can configure its own QQ for groups without a private recipient',async t=>{
  const f=await fixture(t);
  f.role('lived-in',{messages:8});
  const {peerId,...channel}=f.payload;
  const {id}=await f.manager.configure({...channel,instanceId:'lived-in'});
  const config=(f.manager.list() as any[]).find(item=>item.id===id);
  assert.equal(config.instanceId,'lived-in');
  assert.equal(config.peerId,undefined);
  assert.deepEqual(config.groupIds??[],[]);
  const updated=await f.manager.updateGroups(id,['901234'],{'901234':'natural'});
  assert.deepEqual((updated as any).groupIds,['901234']);
  assert.ok(!f.actions.includes('/get_friend_msg_history'));
  assert.equal(config.enabled,false);
  assert.deepEqual(f.rpcCalls,[]);
});
test('enabled bridge runs, survives service restart, and explicit stop persists without resuming character',async t=>{
  const f=await fixture(t),{id}=await f.manager.configure(f.payload);await f.manager.start(id);
  await until(()=>(f.manager.list() as any[])[0].initialized===true);assert.ok(f.rpcCalls.includes('channel_bind'));assert.ok(!f.rpcCalls.includes('resume'));
  await f.manager.close();const next=new ChannelAdmin(f.root);t.after(()=>next.close());next.restore();
  assert.equal((next.list() as any[])[0].running,true);await next.stop(id);assert.equal((next.list() as any[])[0].enabled,false);
  const stopped=new ChannelAdmin(f.root);t.after(()=>stopped.close());stopped.restore();assert.equal((stopped.list() as any[])[0].running,false);
});
test('channel API requires same-origin CSRF and never echoes submitted credentials',async t=>{
  const f=await fixture(t),admin=await startAdmin(f.root,0);t.after(()=>admin.close());
  const token=(await(await fetch(admin.url+'/api/session')).json()).csrfToken;
  const post=(headers:Record<string,string>,body:object)=>fetch(admin.url+'/api/channels/probe',{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const payload={baseUrl:f.baseUrl,accessToken:'private-fixture-token'};
  assert.equal((await post({},payload)).status,403);
  assert.equal((await post({Origin:'https://example.com','X-CSRF-Token':token},payload)).status,403);
  const good=await post({Origin:admin.url,'X-CSRF-Token':token},payload);assert.equal(good.status,200);assert.doesNotMatch(await good.text(),/private-fixture-token/);
  const bad=await post({Origin:admin.url,'X-CSRF-Token':token},{...payload,baseUrl:'https://private-fixture-token.example'});assert.equal(bad.status,400);assert.doesNotMatch(await bad.text(),/private-fixture-token/);
});

test('admin selects joined groups with independent reply and invitation settings',async t=>{
  const f=await fixture(t),{id}=await f.manager.configure(f.payload);
  const admin=await startAdmin(f.root,0);t.after(()=>admin.close());
  const {csrfToken}=await(await fetch(admin.url+'/api/session')).json();
  const post=(route:string,body:object,csrf=true)=>fetch(admin.url+'/api/channels/'+route,{method:'POST',
    headers:{'Content-Type':'application/json',Origin:admin.url,...(csrf?{'X-CSRF-Token':csrfToken}:{})},body:JSON.stringify(body)});
  const pick=await post('joined-groups',{id});assert.equal(pick.status,200);
  assert.deepEqual(await pick.json(),{groups:[{groupId:'901234',name:'周末摄影'}]});
  const edit={id,groupIds:['901234'],groupReplyPolicies:{'901234':'mentions'},groupInviters:{'901234':f.payload.peerId}};
  assert.equal((await post('groups',edit,false)).status,403);
  assert.equal((await post('groups',edit)).status,200);
  assert.equal((await post('groups',{...edit,groupInviters:{'901234':f.payload.botId}})).status,400);
  const channels=await(await fetch(admin.url+'/api/channels')).json();
  assert.equal(channels.channels[0].enabled,false);assert.deepEqual(channels.channels[0].groupInviters,edit.groupInviters);
  assert.equal(channels.channels[0].groupReplyPolicies['901234'],'mentions');
  f.login('100007');assert.equal((await post('joined-groups',{id})).status,400);
  assert.equal((await post('groups',{id,groupIds:[],groupInviters:{},groupReplyPolicies:{}})).status,200);
  assert.ok(!f.actions.some(a=>a.includes('send_')));
});
