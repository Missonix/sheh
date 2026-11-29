import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHTML} from 'linkedom';
import {createGroupEditor} from '../public/admin/qq-groups.js';

test('a slow group save locks its editor and cannot dismiss a newer draft',async t=>{
  const {document}=parseHTML('<html><body><main></main></body></html>');
  const old=Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{configurable:true,value:document});
  t.after(()=>{if(old)Object.defineProperty(globalThis,'document',old);else Reflect.deleteProperty(globalThis,'document');});
  const host=document.querySelector('main')!,first=Promise.withResolvers<void>(),saves:unknown[]=[];
  const previous=createGroupEditor({id:'old'},async(_route:string,payload:unknown)=>{
    saves.push(payload);await first.promise;
  },()=>host.replaceChildren(),()=>host.replaceChildren());
  host.append(previous);
  const save=[...previous.querySelectorAll('button')].find(e=>e.textContent==='保存群聊')!;
  save.click();
  assert.equal(previous.querySelector('fieldset').disabled,true);
  assert.deepEqual(saves,[{id:'old',groupIds:[],groupReplyPolicies:{},groupInviters:{}}]);
  const current=createGroupEditor({id:'new'},async()=>{throw new Error('模拟保存失败');},()=>host.replaceChildren(),()=>host.replaceChildren());
  host.replaceChildren(current);
  const draft=current.querySelector('input');draft.value='93001';
  first.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(host.firstChild,current);assert.equal(draft.value,'93001');
  [...current.querySelectorAll('button')].find(e=>e.textContent==='保存群聊')!.click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(current.querySelector('[role=status]').textContent,'模拟保存失败');assert.equal(current.querySelector('fieldset').disabled,false);
});
