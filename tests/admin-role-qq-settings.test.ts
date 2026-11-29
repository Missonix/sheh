import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHTML} from 'linkedom';
import {createChannelSettings} from '../public/admin/channel-settings.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const state=(id:string,name:string,binding?:any)=>({online:true,selectedId:id,detail:{config:{id,provider:'openclaw',clock:'real'},persona:{name},
  qqGroupCapability:{available:true,binding:binding?'groups_only':'unconnected',configuredGroupCount:binding?.groupIds.length??0},
  status:{paused:true},channel:binding?{binding}:null}});
const saved={id:'qq-role-b',instanceId:'b',botId:'222220',groupIds:['345678'],baseUrl:'http://127.0.0.1:3001',enabled:false};
async function setup(t:any,request:Function){
  const {document,window}=parseHTML('<html><body><main></main></body></html>');
  const old=Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{configurable:true,value:document});
  window.HTMLElement.prototype.scrollIntoView=()=>{};
  const previousOption=Object.getOwnPropertyDescriptor(globalThis,'Option');
  Object.defineProperty(globalThis,'Option',{configurable:true,value:function(text:string,value:string){
    const option=document.createElement('option');option.textContent=text;option.value=value;return option;
  }});
  const select=document.createElement('select');
  const selectProto=Object.getPrototypeOf(select);
  selectProto.add=function(option:any){this.append(option);};
  if(!Object.getOwnPropertyDescriptor(selectProto,'value')?.set){
    Object.defineProperty(selectProto,'value',{configurable:true,get(){return this.getAttribute('value')??'';},set(v){this.setAttribute('value',v);}});
  }
  t.after(()=>{if(previousOption)Object.defineProperty(globalThis,'Option',previousOption);else Reflect.deleteProperty(globalThis,'Option');});
  let runtime=state('a','同名角色');
  const root=createChannelSettings({getRuntime:()=>runtime,request});
  document.querySelector('main').append(root);
  const form=root.querySelector('form');
  form.reportValidity=()=>true;
  root.onShow();
  t.after(()=>{root.onHide();if(old)Object.defineProperty(globalThis,'document',old);else Reflect.deleteProperty(globalThis,'document');});
  await tick();
  return {root,form,switchTo:(next:ReturnType<typeof state>)=>{runtime=next;root.updateRuntime();},button:(text:string)=>[...root.querySelectorAll('button')].find(e=>e.textContent===text)};
}

test('unconnected formal role defaults to groups-only and posts only this role with an optional private peer',async t=>{
  const writes:any[]=[];
  const {root,form}=await setup(t,async(action:string,data?:unknown)=>{
    if(action==='channels')return {channels:[saved]};
    writes.push([action,data]);return {};
  });
  assert.equal(form.hidden,false);
  assert.doesNotMatch(root.textContent,/222220|345678/);
  assert.match(form.textContent,/同名角色（a）/);
  const get=(selector:string)=>form.querySelector(selector);
  const bot=get('[placeholder="检查登录后自动填写"]'),mode=get('[type="checkbox"]');
  assert.equal(mode.checked,false);bot.value='111110';
  form.onsubmit({preventDefault(){}});await tick();
  assert.equal(writes[0][0],'channels/configure');
  assert.equal(writes[0][1].instanceId,'a');assert(!('peerId' in writes[0][1]));
  mode.checked=true;mode.onchange();
  const peer=[...form.querySelectorAll('label')].find(l=>l.textContent==='私聊对象 QQ')!.querySelector('input');
  peer.value='333330';form.onsubmit({preventDefault(){}});await tick();
  assert.equal(writes[1][1].peerId,'333330');
  assert.equal(writes.length,2);
});

test('switching selected role discards credentials, ignores late probes and closes the previous group editor',async t=>{
  const pending=Promise.withResolvers<{botId:string;nickname:string}>(),writes:string[]=[];
  const {root,form,switchTo,button}=await setup(t,async(action:string)=>{
    if(action==='channels')return {channels:[saved]};
    if(action==='channels/probe')return pending.promise;
    writes.push(action);return {};
  });
  form.querySelector('[type=password]').value='fixture-token';
  button('检查 QQ 登录').click();
  switchTo(state('b','同名角色',saved));await tick();
  pending.resolve({botId:'111110',nickname:'上一角色的迟到结果'});await tick();
  assert.equal(form.hidden,true);assert.match(root.textContent,/角色 QQ 222220/);
  assert.equal(form.querySelector('[type=password]').value,'');
  assert.equal(form.querySelector('[placeholder="检查登录后自动填写"]').value,'');
  assert.doesNotMatch(root.textContent,/上一角色的迟到结果/);
  button('管理群聊').click();
  const editor=root.querySelector('.qq-group-editor');
  assert(editor.textContent.includes('345678'));
  const staleSave=[...editor.querySelectorAll('button')].find(e=>e.textContent==='保存群聊');
  switchTo(state('c','后来新建的角色'));await tick();
  staleSave.click();await tick();
  assert.equal(root.querySelector('.qq-group-editor'),null);
  assert.doesNotMatch(root.textContent,/222220|345678/);assert.match(root.textContent,/后来新建的角色/);
  assert.equal(form.hidden,false);assert.deepEqual(writes,[]);
});

test('channel settings updates profile decisions for the selected role and distinguishes pending receipts',async t=>{
  const ui=await setup(t,async()=>({channels:[saved]}));
  const next=state('b','蓝河',saved);
  Object.assign(next.detail.channel!,{profileReview:{status:'partial',fields:{
    nickname:{status:'changed',value:'海蓝',reason:'朋友平时这样叫我'},
    signature:{status:'kept',reason:'我爱安静，留白刚好'},
    avatar:{status:'unknown',reason:'我更喜欢相册里的相片',note:'等待 QQ 确认'},
  }}});
  ui.switchTo(next);await tick();
  assert.match(ui.root.textContent,/账号资料审视.*头像 · 结果待核对.*等待 QQ 确认/s);
  assert.match(ui.root.textContent,/昵称 · 已更换 · 海蓝/);
  assert.match(ui.root.textContent,/个性签名 · 保留/);
  ui.switchTo(state('a','另一个人'));await tick();
  assert.doesNotMatch(ui.root.textContent,/海蓝|留白刚好/);
});
