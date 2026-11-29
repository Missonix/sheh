import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../src/kernel.ts';
import { createLifeState, advanceLife } from '../src/life.ts';
import { advanceStoredLife, cognitionLifeContext } from '../src/life-runtime.ts';
import type { LifeState } from '../src/life-types.ts';

test('upgrade retains history and inputs, retires template observations and starts one fresh reflection',async()=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-causal-upgrade-'));
  const kernel=new Kernel(root);
  try{
    await kernel.init({id:'alice',personaPath:fileURLToPath(new URL('../characters/linche.json',import.meta.url)),provider:'demo',clock:'test'});
    const store=kernel.store('alice'),at=kernel.now(store);
    store.set('config',{...store.config,lifeEngine:'causal'});
    const old=advanceLife(createLifeState('alice',store.persona,at),{instanceId:'alice',persona:store.persona,character:store.state,memories:[],now:at+30*60_000});
    store.set('life',old.life);store.saveLifeExperiences(old.experiences,at+30*60_000);
    const history=store.lifeExperiences(100),state=store.state;
    assert.ok(history.length>0);
    state.goals.forEach(goal=>{goal.status='completed';});store.set('state',state);
    const legacy=store.enqueue('life',{source:'simulated_life',experienceIds:history.map(item=>item.id)},'old-life',at+30*60_000);
    const input=await kernel.dispatch('send',{id:'alice',text:'这里是一条尚未处理的真实输入'}) as any;
    const now=at+31*60_000;
    advanceStoredLife(store,now);
    assert.equal(store.get<LifeState>('life')!.schemaVersion,2);
    assert.equal(store.get<LifeState>('life')!.current.status,'idle');
    assert.equal((store.db.prepare('SELECT status FROM events WHERE id=?').get(legacy.eventId) as any).status,'superseded');
    assert.equal((store.db.prepare("SELECT status FROM events WHERE kind='user_message'").get() as any).status,'pending');
    assert.equal((store.db.prepare("SELECT count(*) AS n FROM events WHERE dedup='causal-life-start:v2'").get() as any).n,1);
    assert.equal((store.db.prepare('SELECT count(*) AS n FROM world_events').get() as any).n,0);
    assert.ok(store.state.goals.every(goal=>goal.status==='completed'),'migration never invents a new goal');
    assert.deepEqual(store.lifeExperiences(100),history);
    assert.deepEqual(cognitionLifeContext(store,now)!.recentExperiences,[]);
    assert.deepEqual((store.inspect('life') as any).pendingShares,[],'admin candidates must use the same history cutoff as the character');
    assert.ok((store.inspect('life') as any).migration);
    const diagnostics=await kernel.dispatch('diagnostics',{id:'alice'}) as any;
    assert.deepEqual(diagnostics.detail.life.pendingShares,[],'live diagnostics must not bypass the migration cutoff');
    assert.ok(diagnostics.detail.life.migration);
    assert.ok(cognitionLifeContext(store,now)!.reflectionNeeds!.length>=2);
    advanceStoredLife(store,now+60_000);
    assert.equal((store.db.prepare("SELECT count(*) AS n FROM events WHERE dedup='causal-life-start:v2'").get() as any).n,1);
    assert.deepEqual(store.lifeExperiences(100),history);
  }finally{kernel.close();await rm(root,{recursive:true,force:true});}
});
