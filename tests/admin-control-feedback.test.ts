import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script=readFileSync(new URL('../public/admin/app.js',import.meta.url),'utf8');
const start=script.indexOf('async function control(method,detail,targetId=');
const source=script.slice(start,script.indexOf("$('instance-select')",start));
function fixture(result:unknown){
  const calls:any[]=[],notices:string[]=[];
  const context:any={list:(v:unknown)=>Array.isArray(v)?v:[],view:{id:'fixture',busy:false,online:true,token:'local-token'},request:async(path:string,options:any)=>{calls.push({path,body:JSON.parse(options.body)});return result;},renderHeader:()=>{},renderPage:()=>{},refresh:async()=>{},refreshMemory:async()=>{},banner:(_id:string,text:string)=>notices.push(text)};
  vm.runInNewContext(source,context);
  return {context,calls,notices};
}

test('control feedback uses actual retry and cancellation receipts instead of claiming no-op actions succeeded',async()=>{
  const retry=fixture({retried:0});await retry.context.control('retry','continuation');
  assert.deepEqual(retry.calls,[{path:'/api/control',body:{id:'fixture',method:'retry',eventId:'continuation'}}]);
  assert.match(retry.notices[0],/当前没有需要重新排队/);assert.doesNotMatch(retry.notices[0],/已重新排队/);
  const changed=fixture({retried:3});await changed.context.control('retry');assert.match(changed.notices[0],/3 条事件已重新排队/);
  const unknown=fixture({});await unknown.context.control('retry');assert.doesNotMatch(unknown.notices[0],/已重新排队/);
  const cancelled=fixture({cancelled:false});await cancelled.context.control('reminder_cancel','reminder');assert.match(cancelled.notices[0],/未发生变更/);
  const done=fixture({cancelled:true});await done.context.control('reminder_cancel','reminder');assert.equal(done.notices[0],'提醒已取消。');
});

test('late control success cannot report its result under a different selected character',async()=>{
  const f=fixture({retried:1});let finish!:(value:unknown)=>void;
  f.context.request=()=>new Promise(resolve=>{finish=resolve;});
  const pending=f.context.control('retry','old-event');f.context.view.id='other-character';finish({retried:1});await pending;
  assert.deepEqual(f.notices,[]);assert.equal(f.context.view.busy,false);
});

test('role-list controls address the clicked role without changing the selected role',async()=>{
  const f=fixture({paused:true});f.context.view.page='roles';f.context.view.data={instances:[{id:'other',name:'另一位角色'}]};
  await f.context.control('pause',null,'other');
  assert.deepEqual(f.calls[0].body,{id:'other',method:'pause'});
  assert.equal(f.context.view.id,'fixture');assert.equal(f.context.view.roleAction,null);
  assert.match(f.notices[0],/^另一位角色：角色已暂停/);
  await f.context.control('resume',null,'other');assert.equal(f.calls[1].body.method,'resume');
  f.context.request=async()=>{throw new Error('连接失败');};await f.context.control('pause',null,'other');
  assert.equal(f.notices.at(-1),'另一位角色：连接失败');assert.equal(f.context.view.busy,false);
});
