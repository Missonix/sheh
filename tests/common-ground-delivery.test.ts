import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Kernel} from '../src/kernel.ts';

test('inbox reads never grant delivery; explicit terminal display is idempotent, isolated and survives restart',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-displayed-'));let kernel=new Kernel(root);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  for(const id of ['first','other']){await kernel.init({id,personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});const store=kernel.store(id);store.set('config',{...store.config,lifeEnabled:false});}
  await kernel.tickAll();
  const store=kernel.store('first'),inbox=await kernel.dispatch('inbox',{id:'first'}) as {messages:{id:number;direction:string}[]};
  const ids=inbox.messages.filter(message=>message.direction==='out').map(message=>message.id);assert.ok(ids.length>0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM common_ground_delivery').get()!.n,0);
  assert.deepEqual(await kernel.dispatch('displayed',{id:'first',messageIds:ids}),{recorded:ids.length});
  assert.deepEqual(await kernel.dispatch('displayed',{id:'first',messageIds:ids}),{recorded:0});
  assert.equal(kernel.store('other').db.prepare('SELECT count(*) AS n FROM common_ground_delivery').get()!.n,0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM common_ground_journal').get()!.n,0,'delivery does not invent semantic understanding');
  const input=await kernel.dispatch('send',{id:'first',text:'待处理的输入',key:'not-out'}) as {eventId:string};
  const inputId=Number(store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in'").get(input.eventId)!.id);
  await assert.rejects(()=>kernel.dispatch('displayed',{id:'first',messageIds:[inputId]}),/真实存在/);
  await assert.rejects(()=>kernel.dispatch('displayed',{id:'first',messageIds:ids,understood:true}),/参数无效/);
  kernel.close();kernel=new Kernel(root);
  assert.equal(kernel.store('first').db.prepare('SELECT count(*) AS n FROM common_ground_delivery').get()!.n,ids.length);
  assert.deepEqual(await kernel.dispatch('displayed',{id:'first',messageIds:ids}),{recorded:0});
});
