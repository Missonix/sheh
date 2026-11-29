import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import { advanceStoredLife } from '../src/life-runtime.ts';
import { worldSnapshot } from '../src/world.ts';
import type { LifeState } from '../src/life-types.ts';

// An isolated real-clock probe. Its completed initial goal is a declared fixture,
// not a claim about a tool action. It never inserts test messages in linche.
async function main():Promise<void>{
  if(existsSync('.env'))process.loadEnvFile('.env');
  const previous=process.argv.includes('--retry')?JSON.parse(readFileSync(resolve('docs/causal-real-verification.json'),'utf8')):undefined;
  const root=previous?.root??mkdtempSync('/private/tmp/ssai-causal-real-');
  const kernel=new Kernel(root),id='causal-real-probe',startedAt=previous?.startedAt??Date.now();
  try{
    if(!previous)await kernel.init({id,personaPath:resolve('characters/linche.json'),provider:'openclaw',clock:'real'});
    const store=kernel.store(id),state=store.state;
    if(!previous){
    state.goals=state.goals.map(goal=>({...goal,status:'completed' as const,note:'测试夹具：初始目标已结束，验证能否自行形成后续方向。'}));
    store.set('state',state);store.set('config',{...store.config,lifeEngine:'causal',allowedTools:[]});
    store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
    advanceStoredLife(store,Date.now());
    const life=store.get<LifeState>('life')!;life.drives.socialNeed=0.008;store.set('life',life);
    store.enqueue('life',{reason:'观察自己的现状：先前目标已结束、没有后续计划，根据自己的欲望与此刻已知情况决定下一步。'},'probe-reflection',Date.now());
    }else{
      await kernel.dispatch('retry',{id});
      // Explicitly request a new observation in this isolated probe after a
      // previously accepted plan; do not fast-forward or invent an event.
      store.set('next_world_at',Date.now());
    }
    const provider=new OpenClawProvider({stateRoot:join(store.dir,'openclaw'),timeoutMs:90_000});
    kernel.providers.set(id,provider);kernel.worldProviders.set(id,provider);
    const steps:unknown[]=[...(previous?.steps??[])];
    for(let step=0;step<6;step++){
      await kernel.tickInstance(id);
      const run=store.db.prepare('SELECT id,purpose,status,decision,usage,error,started_at,finished_at FROM runs ORDER BY rowid DESC LIMIT 1').get() as any;
      if(run&&steps.some((item:any)=>item.id===run.id))break;
      if(run){steps.push({...run,decision:run.decision?JSON.parse(run.decision):null,usage:run.usage?JSON.parse(run.usage):null});
        console.log(JSON.stringify({step:step+1,purpose:run.purpose,status:run.status,error:run.error,goals:store.state.goals.map(goal=>({id:goal.id,status:goal.status,origin:goal.origin}))}));}
      if(run?.status==='failed')break;
      const current=store.get<LifeState>('life')!;
      if(store.db.prepare("SELECT id FROM events WHERE kind='world' AND status='done'").get()&&worldSnapshot(store).recentEvents.length&&store.state.goals.some(goal=>goal.origin==='self_generated')&&(current.current.goalIds?.length||current.planned.some(plan=>plan.goalIds?.length)))break;
    }
    const finalLife=store.get<LifeState>('life')!,world=worldSnapshot(store);
    const checks={worldEventPersisted:world.recentEvents.length>0,worldInterpreted:!!store.db.prepare("SELECT id FROM events WHERE kind='world' AND status='done'").get(),newGoal:store.state.goals.some(goal=>goal.origin==='self_generated'),linkedActivity:Boolean(finalLife.current.goalIds?.length||finalLife.planned.some(plan=>plan.goalIds?.length))};
    const verified=Object.values(checks).every(Boolean);
    const runs=(store.db.prepare('SELECT id,purpose,status,decision,usage,error,started_at,finished_at FROM runs ORDER BY rowid').all() as any[]).map(run=>({...run,decision:run.decision?JSON.parse(run.decision):null,usage:run.usage?JSON.parse(run.usage):null}));
    const evidence={verified,startedAt,finishedAt:Date.now(),through:'Installed OpenClaw + configured Tokener model, separate world and character turns',instanceId:id,root,toolsExposed:0,
      fixture:'Isolated instance, initial persona goal marked completed for this probe; no synthetic messages or history inserted into the real linche instance.',
      scope:'Verifies real self-created goals and linked plans, independently generated world facts, and character interpretation. Does not claim elapsed activity outcome or long-term narrative quality.',checks,steps:runs,world,goals:store.state.goals,life:finalLife};
    mkdirSync(resolve('docs'),{recursive:true});writeFileSync(resolve('docs/causal-real-verification.json'),JSON.stringify(evidence,null,2)+'\n');
    console.log(JSON.stringify({verified,evidence:'docs/causal-real-verification.json'}));
    if(!verified)process.exitCode=1;
  }finally{kernel.close();}
}
main().catch(error=>{console.error(JSON.stringify({verified:false,error:(error instanceof Error?error.message:String(error)).replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,600)}));process.exitCode=1;});
