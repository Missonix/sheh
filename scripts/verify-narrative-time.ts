import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadPersona } from '../src/domain.ts';
import { OpenClawProvider, runOpenClawCommand, parseOpenClawEnvelope } from '../src/providers/openclaw.ts';
import { validateNarratorDecision } from '../src/narrative.ts';
import { narrativeClock } from '../src/narrative-time.ts';
import type { NarratorContext } from '../src/narrative-types.ts';

// Two bounded, isolated narrator calls. No live instance, messages, memories or
// credentials are persisted in the report. Failure evidence is retained too.
async function main(){
  if(existsSync('.env'))process.loadEnvFile('.env');
  const root=mkdtempSync('/private/tmp/ssai-narrative-time-model-'),persona=await loadPersona(resolve('characters/linche.json'));
  const now=Date.parse('2026-09-22T05:38:10Z');
  const context:NarratorContext={instanceId:'time-contract-probe',now,persona,sleeping:false,reason:'当前就在街边。只推进当前的一两个客观变化，不跨过当前时刻。',continuity:'小店门口有人经过，店主在柜台后。',cast:[{id:'npc_shop',name:'店主',description:'经营街边杂货店。'}],
    chapters:[],mind:{focus:'留意街边的动静',location:'小店门口',intentions:[],updatedAt:now,confirmedAt:{focus:now,location:now,intentions:now},drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}}};
  const cases=[{name:'current_scene',context},
    {name:'future_appointment',context:{...context,reason:'店主现在需要向门口的人说明明天15:00才开门的安排。生成这句NPC实际说出的安排及一个简短当下动作；未来开门尚未发生。'}}];
  const selected=process.argv.includes('--appointment-only')?cases.filter(c=>c.name==='future_appointment'):cases;
  const results=await Promise.all(selected.map(async(value,index)=>{
    let outputText:string|undefined;
    const provider=new OpenClawProvider({stateRoot:join(root,String(index)),timeoutMs:120_000,runCommand:async request=>{
      const result=await runOpenClawCommand(request);
      try{outputText=parseOpenClawEnvelope(result.stdout).text;}catch{}
      return result;
    }});
    const startedAt=Date.now();
    try{
      const result=await provider.narrate(value.context);validateNarratorDecision(result.decision,value.context);
      return {name:value.name,status:'passed',startedAt,finishedAt:Date.now(),durationMs:Date.now()-startedAt,sceneClock:narrativeClock(persona.timezone,now),decision:result.decision,usage:result.usage};
    }catch(error){return {name:value.name,status:'failed',startedAt,finishedAt:Date.now(),durationMs:Date.now()-startedAt,outputText,error:(error instanceof Error?error.message:String(error)).replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,1200)};}
  }));
  const report={verified:results.every(r=>r.status==='passed'),at:Date.now(),isolation:root,scope:'Two synthetic scene clocks via configured real narrator transport. Not a long-run quality evaluation.',results};
  const path=resolve(`outputs/narrative-time-real-model-${Date.now()}.json`);writeFileSync(path,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({verified:report.verified,path,results:results.map(({decision,usage,outputText,...rest}:any)=>rest)}));
  if(!report.verified)process.exitCode=1;
}
main().catch(error=>{console.error(error instanceof Error?error.message:'verification failed');process.exitCode=1;});
