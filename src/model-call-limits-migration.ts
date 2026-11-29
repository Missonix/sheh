import type { Store } from './store.ts';

const MIGRATION='model_call_limits_removed_v2';
/** Match only errors emitted by the retired local quota checks, never provider 429s. */
export function retiredCallLimitError(value:unknown):boolean{
  return typeof value==='string'&&/^(当日模型调用预算已用完|后台记忆模型调用预算已用完)/.test(value);
}
export function removeLegacyModelCallLimits(store:Store,at?:number):void{
  if(store.get(MIGRATION))return;
  const config=store.get<Record<string,any>>('config');if(!config)return;
  const now=at??(config.clock==='test'&&Number.isSafeInteger(config.testNow)?config.testNow:Date.now());
  store.transaction(()=>{
    delete config.maxDailyCalls;
    if(config.memoryConsolidation){delete config.memoryConsolidation.maxDailyCalls;}
    store.set('config',config);
    let events=0,memoryJobs=0;
    for(const row of store.db.prepare("SELECT id,error FROM events WHERE status IN ('pending','failed') AND error IS NOT NULL").all() as {id:string;error:string}[]){
      if(!retiredCallLimitError(row.error))continue;
      events+=Number(store.db.prepare("UPDATE events SET status='pending',due_at=min(due_at,?),error=NULL WHERE id=?").run(now,row.id).changes);
    }
    for(const row of store.db.prepare("SELECT id,error FROM memory_jobs WHERE status IN ('pending','failed') AND error IS NOT NULL").all() as {id:string;error:string}[]){
      if(!retiredCallLimitError(row.error))continue;
      memoryJobs+=Number(store.db.prepare("UPDATE memory_jobs SET status='pending',due_at=min(due_at,?),error=NULL WHERE id=?").run(now,row.id).changes);
    }
    const memoryError=store.get('memory_error'),nextMemory=store.get<number>('memory_next_at');
    // The old preflight quota check set only a midnight hint, without creating
    // a failed job. Clear that hint but retain real jobs' persisted backoff.
    // The previous default policy also imposed a quota when no explicit limit
    // appeared in config. Genuine failure backoff has an error or a job receipt.
    const realRetry=store.db.prepare("SELECT error FROM memory_jobs WHERE status IN ('pending','failed') AND error IS NOT NULL").all()
      .some(row=>!retiredCallLimitError(row.error));
    if(retiredCallLimitError(memoryError)||memoryJobs>0||nextMemory!=null&&nextMemory%86400000===0&&!memoryError&&!realRetry)store.set('memory_next_at',null);
    for(const key of ['last_error','narrative_error','world_error','memory_error'])if(retiredCallLimitError(store.get(key)))store.set(key,null);
    // Original runs, calls, messages, proposals and narrative records remain intact.
    store.set(MIGRATION,{at:now,releasedEvents:events,releasedMemoryJobs:memoryJobs});
  });
}
