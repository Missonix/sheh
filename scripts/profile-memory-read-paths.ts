import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.ts';
import { collectSemanticObjects } from '../src/semantic-runtime.ts';
import { syncMemoryEvidence } from '../src/memory-evidence.ts';
import { buildMemoryConsolidationContext } from '../src/memory-store.ts';

// Safe offline profiler: only explicit backup files are copied. The live Store
// is never constructed, no provider exists, and each stage has a hard timeout.
const self=fileURLToPath(import.meta.url);
if(process.argv[2]==='--worker'){
  const dir=realpathSync(process.argv[3]),stage=process.argv[4];
  if(!dir.startsWith(realpathSync(tmpdir())+'/ssai-memory-profile-')||!['sync','collect','consolidation'].includes(stage))throw new Error('Worker requires an isolated profiler directory');
  const store=new Store(dir),db=store.db,now=Date.now();
  const stats=new Map<string,{calls:number;rows:number;ms:number}>();
  const instrumented=new Proxy(db,{get(target,key){
    if(key==='prepare')return (sql:string)=>{
      const normalized=sql.replace(/\s+/g,' ').trim(),entry=stats.get(normalized)??{calls:0,rows:0,ms:0};stats.set(normalized,entry);
      const statement=db.prepare(sql);
      return new Proxy(statement,{get(original,method){const value=Reflect.get(original,method,original);if(typeof value!=='function')return value;
        return (...args:unknown[])=>{const start=performance.now();const result=value.apply(original,args);entry.calls++;entry.ms+=performance.now()-start;
          if(method==='all')entry.rows+=result.length;else if(method==='get')entry.rows+=result===undefined?0:1;
          if(method==='iterate')return { [Symbol.iterator](){return this;},next(){const start=performance.now();const item=result.next();entry.ms+=performance.now()-start;if(!item.done)entry.rows++;return item;},return(){return result.return?.()??{done:true};} };
          return result;};}});
    };
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
  }});
  (store as any).db=instrumented;
  const start=performance.now();let counts:Record<string,number>|undefined;
  if(stage==='sync')syncMemoryEvidence(store,now);
  else if(stage==='collect'){const result=collectSemanticObjects(store,now);counts=Object.fromEntries(Object.entries(result).map(([key,value])=>[key,value.length]));}
  else {const result=buildMemoryConsolidationContext(store,now,40,'deep');counts={present:result?1:0,evidence:result?.evidence.length??0,bytes:result?Buffer.byteLength(JSON.stringify(result)):0};}
  const durationMs=Math.round(performance.now()-start);
  const queries=[...stats.entries()].map(([sql,value])=>({sql,...value,ms:Math.round(value.ms)})).sort((a,b)=>b.calls-a.calls);
  const evidenceScan=queries.find(item=>/^SELECT id FROM memory_evidence_index ORDER BY seq DESC/.test(item.sql));
  process.stdout.write(JSON.stringify({stage,durationMs,counts,evidenceScan,queryCalls:queries.reduce((n,x)=>n+x.calls,0),queries:queries.slice(0,16)})+'\n');store.close();
}else{
  const backup=resolve(process.argv[2]??'');
  if(!backup.startsWith(resolve('.ssai/backups')+'/')||!backup.endsWith('.sqlite'))throw new Error('Pass an existing .ssai/backups/.../*.sqlite file');
  const dir=mkdtempSync(join(tmpdir(),'ssai-memory-profile-'));
  try{
    cpSync(backup,join(dir,'state.sqlite'));
    const cognition=resolve('cognition',basename(backup,'.sqlite'));
    if(existsSync(cognition))cpSync(cognition,join(dir,'cognition'),{recursive:true});
    process.stdout.write(JSON.stringify({backup:basename(backup),offlineCopy:true,timeoutMs:30000})+'\n');
    for(const stage of ['sync','collect','collect','consolidation']){
      process.stdout.write(JSON.stringify({starting:stage})+'\n');
      const run=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',self,'--worker',dir,stage],{encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
      if(run.stdout)process.stdout.write(run.stdout);
      if(run.status!==0)process.stdout.write(JSON.stringify({stage,status:run.status,signal:run.signal,error:run.error?.message,stderr:run.stderr.slice(-1000)})+'\n');
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
}
