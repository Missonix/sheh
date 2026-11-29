import {existsSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Kernel} from '../src/kernel.ts';
import {OpenClawProvider} from '../src/providers/openclaw.ts';
import {reflectionConfig} from '../src/fast-reflection.ts';
import {jevConfig} from '../src/jev.ts';
import {migrateNarrative} from '../src/narrative-runtime.ts';

/** Real requests, synthetic data, isolated SQLite. No access to the live instance. */
async function main(){
  if(!process.argv.includes('--live')){console.log('Pass --live to verify a direct shallow character turn in an isolated synthetic Kernel.');return;}
  if(existsSync('.env'))process.loadEnvFile('.env');
  const root=mkdtempSync(join(tmpdir(),'ssai-reflection-kernel-live-'));
  const kernel=new Kernel(root,{reflectionConfig:reflectionConfig({SSAI_REFLECTION_MODE:'direct'}),jevConfig:jevConfig({SSAI_JEV_MODE:'off'})});
  const started=performance.now();
  try{
    // Frozen noon, exactly one tick; only the explicitly injected character
    // provider uses a real model. No accelerated background or world generation.
    await kernel.init({id:'probe',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
    const store=kernel.store('probe'),now=kernel.now(store);
    migrateNarrative(store,now);
    store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
    store.set('next_wake_at',now+86400000);store.set('next_narrative_at',now+86400000);
    const mind=store.get<any>('narrative_mind');
    store.set('narrative_mind',{...mind,focus:'整理桌边的照片，轻松地与用户闲聊',location:'家里',intentions:[],
      confirmedAt:{focus:now,location:now,intentions:now},updatedAt:now});
    kernel.narrativeProviders.set('probe',new OpenClawProvider({stateRoot:join(root,'provider'),timeoutMs:120000}));
    const sent=await kernel.dispatch('send',{id:'probe',text:'我去倒杯水，过会儿回来。'}) as any;
    const before=store.state.version;
    await kernel.tickInstance('probe');
    const event=store.db.prepare('SELECT status,attempts FROM events WHERE id=?').get(sent.eventId);
    const run=store.db.prepare('SELECT id,status,decision,error FROM runs WHERE event_id=? ORDER BY started_at DESC LIMIT 1').get(sent.eventId) as any;
    const calls=store.db.prepare('SELECT ordinal,mode,status,error,usage,decision FROM character_calls WHERE run_id=? ORDER BY ordinal').all(run?.id??'').map((r:any)=>({...r,usage:r.usage?JSON.parse(r.usage):null,decision:r.decision?JSON.parse(r.decision):null}));
    const judgments=store.db.prepare("SELECT step FROM semantic_calls WHERE task='reflection' AND job_id=? ORDER BY rowid").all(run?.id??'').map((r:any)=>JSON.parse(r.step));
    const report={at:new Date().toISOString(),scope:'One real foreground turn, isolated synthetic Kernel, no production input or state.',
      verified:(event as any)?.status==='done'&&store.state.version===before+1&&calls.length===1&&calls[0].mode==='shallow'&&calls[0].status==='completed'&&judgments.length===0,
      totalMs:performance.now()-started,event,stateVersion:{before,after:store.state.version},run:run?{status:run.status,error:run.error,decision:run.decision?JSON.parse(run.decision):null}:null,
      calls,judgments,integrity:store.db.prepare('PRAGMA integrity_check').get()};
    mkdirSync('outputs',{recursive:true});
    const file=resolve(`outputs/jev-reflection-kernel-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);
    writeFileSync(file,JSON.stringify(report,null,2)+'\n',{mode:0o600});
    console.log(JSON.stringify({verified:report.verified,report:file,totalMs:report.totalMs,event,stateVersion:report.stateVersion,
      calls:calls.map((c:any)=>({mode:c.mode,status:c.status,error:c.error})),judgments:judgments.map((j:any)=>({status:j.status,phase:j.reason}))}));
    if(!report.verified)process.exitCode=1;
  }finally{kernel.close();rmSync(root,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error instanceof Error?error.message.replace(/Bearer\s+\S+|sk-[\w-]+|apikey_[\w-]+/gi,'[redacted]').slice(0,500):'verification failed');process.exitCode=1;});
