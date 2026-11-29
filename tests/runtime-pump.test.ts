import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { Kernel } from '../src/kernel.ts';
import { RuntimePump } from '../src/runtime-pump.ts';
import type { DecisionResult } from '../src/types.ts';

async function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-pump-'));
  const kernel = new Kernel(root);
  for (const id of ['alice', 'bob']) {
    await kernel.init({id, personaPath:resolve('characters/linche.json'), provider:'demo', clock:'test'});
    const store = kernel.store(id); store.set('config', {...store.config, lifeEnabled:false});
  }
  for (let i=0;i<4;i++) await kernel.tickAll();
  t.after(() => { kernel.close(); rmSync(root, {recursive:true,force:true}); });
  return kernel;
}
async function until(check: () => boolean) {
  for (let i=0;i<30;i++) { if(check())return; await turn(); }
  assert.ok(check(), 'work should progress without waiting for an unrelated model');
}

test('a slow character does not block another instance or duplicate its own in-flight call', async t => {
  const kernel = await fixture(t);
  let release!: (result:DecisionResult)=>void, calls=0;
  kernel.providers.set('alice', {decide:async()=>{calls++; return new Promise(resolve=>{release=resolve;});}});
  const errors:unknown[]=[];
  const pump = new RuntimePump(kernel, (_lane,error)=>errors.push(error));
  await kernel.dispatch('send',{id:'alice',text:'先等一下',key:'slow'});
  await kernel.dispatch('send',{id:'bob',text:'我叫小雨',key:'first'});
  pump.tick();
  await until(()=>!!release && kernel.store('bob').memories().some(m=>m.key==='user.name'));
  try {
    const second=await kernel.dispatch('send',{id:'bob',text:'我叫什么',key:'second'}) as {eventId:string};
    pump.tick();
    await until(()=> (kernel.store('bob').db.prepare('SELECT status FROM events WHERE id=?').get(second.eventId) as any)?.status==='done');
    assert.match(kernel.store('bob').messages().at(-1)!.text,/小雨/);
    assert.equal(calls,1);
    let stopped=false;
    const stopping=pump.stop().then(()=>{stopped=true;});
    await turn(); assert.equal(stopped,false);
    release({decision:{messages:['好了'],summary:'完成等待',nextWakeMinutes:30}});
    await stopping; assert.equal(stopped,true); assert.deepEqual(errors,[]);
    pump.tick(); await turn(); assert.equal(calls,1);
  } finally {
    release({decision:{messages:[],summary:'清理',nextWakeMinutes:30}});
    await pump.stop();
  }
});

test('one instance failing does not release shutdown while a sibling is still running', async t => {
  const kernel=await fixture(t);
  let release!:()=>void,completed=false;
  kernel.tickInstance=async id=>{if(id==='alice')throw new Error('fixture failure');await new Promise<void>(resolve=>{release=resolve;});completed=true;};
  const errors:unknown[]=[];
  const pump=new RuntimePump(kernel,(_lane,error)=>errors.push(error));
  pump.tick(); await until(()=>!!release);
  let stopped=false; const stopping=pump.stop().then(()=>{stopped=true;});
  await turn();
  const waited=!stopped;
  release(); await stopping;
  assert.equal(waited,true);assert.equal(completed,true);
  assert.equal(errors.length,1);assert.match(String(errors[0]),/fixture failure/);
});

test('slow memory work does not hold the memory timer; single semantic queue and stop stay bounded', async()=>{
  let release!:()=>void, memories=0, semantics=0;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const pump=new RuntimePump({tickAll:async()=>{},tickReminders:async()=>{},
    tickMemoryMaintenance:async()=>{if(++memories===1)await held;},
    tickSemanticMaintenance:async()=>{semantics++;await held;},
  },()=>assert.fail('unexpected error'));
  pump.tick();await turn();pump.tick();await turn();
  assert.equal(memories,2);assert.equal(semantics,1);
  release();await pump.stop();
  pump.tick();await turn();assert.equal(memories,2);
});
