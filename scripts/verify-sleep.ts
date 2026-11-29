/** Two opt-in synthetic model calls. Never loads production instances or sends messages. */
import { mkdtempSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { characterNarrativeContext } from '../src/narrative-store.ts';
import { OpenClawProvider, runOpenClawCommand } from '../src/providers/openclaw.ts';
import type { CharacterContext } from '../src/narrative-types.ts';
import { INBOX_TOOLS } from '../src/message-awareness.ts';

if(!process.argv.includes('--live')){console.log('Use --live for two synthetic sleep protocol checks; no production history or tool execution.');process.exit(0);}
if(existsSync('.env'))process.loadEnvFile('.env');
const stamp=new Date().toISOString().replace(/[:.]/g,'-'),root=mkdtempSync(join(tmpdir(),'ssai-sleep-model-'));
const kernel=new Kernel(root),results:unknown[]=[];
try{
  const syntheticPersona={id:'synthetic',version:1,name:'测试角色',identity:'完全虚构的软件测试人物',background:'合成测试，无真实经历。',
    personality:['平静'],values:['诚实'],desires:['休息'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:8},
    initialGoals:[],initialEmotion:{valence:0,arousal:.35,energy:.5}};
  const personaPath=join(root,'synthetic-persona.json');writeFileSync(personaPath,JSON.stringify(syntheticPersona),{mode:0o600});
  await kernel.init({id:'probe',personaPath,provider:'demo',clock:'test'});
  const store=kernel.store('probe'),at=kernel.now(store);
  store.transaction(()=>commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'合成测试：准备休息。',sleepFactors:{tension:.2,rumination:.1}},'synthetic-rest','synthetic-rest',at));
  let diagnostic:unknown;
  const provider=new OpenClawProvider({stateRoot:join(root,'model'),timeoutMs:120_000,runCommand:async request=>{
    const result=await runOpenClawCommand(request);
    try{const envelope=JSON.parse(result.stdout);diagnostic=envelope.payloads?.map((p:any)=>({text:typeof p.text==='string'?p.text.slice(0,16000):null}));}catch{diagnostic={parseFailed:true};}
    return result;
  }});
  let remAt=at;
  for(let m=1;m<180;m++){if(sleepSnapshot(store,at+m*60_000).stage==='rem'){remAt=at+m*60_000;break;}}
  if(remAt===at)throw new Error('Synthetic REM stage missing');
  for(const fixture of [{id:'notification',now:at+60_000,kind:'notification' as const,reason:'察觉手机震动，还没有看屏幕，不知道是谁或什么内容。'},
    {id:'rem',now:remAt,kind:'dream' as const,reason:'本次REM的内部体验。只使用已有经历，不知道外部未读消息。'}]){
    const selected=process.argv.find(arg=>arg.startsWith('--case='))?.slice(7);if(selected&&fixture.id!==selected)continue;
    diagnostic=undefined;
    const context:CharacterContext={instanceId:'synthetic-sleep-probe',now:fixture.now,persona:store.persona,state:store.state,
      trigger:{id:`synthetic-${fixture.id}`,kind:fixture.kind,createdAt:fixture.now,body:{reason:fixture.reason}},recentMessages:[],memories:[],
      availableTools:fixture.kind==='dream'?[]:[...INBOX_TOOLS],narrative:characterNarrativeContext(store,fixture.now)};
    context.narrative.mind={focus:'休息',location:'家中床上',intentions:[],updatedAt:fixture.now,confirmedAt:{focus:fixture.now,location:fixture.now,intentions:fixture.now},drives:{curiosity:.3,shareDesire:.2,socialNeed:.2}};
    if(fixture.kind==='notification')context.conversation={enabled:true,inboundRevision:0,episode:null,preferredScope:'brief',maxAutomaticSteps:8,newerInputs:[],newerInputCount:0};
    const started=Date.now();
    try{
      const result=await provider.decideCharacter(context);
      results.push({id:fixture.id,status:'completed',durationMs:Date.now()-started,stage:context.narrative.rest?.stage,turn:result.turn,usage:result.usage});
      console.log(JSON.stringify({id:fixture.id,status:'completed',durationMs:Date.now()-started,messages:result.turn.speech.length,actions:result.turn.actions.map(a=>a.kind==='tool'?a.tool:a.kind)}));
    }catch(error){results.push({id:fixture.id,status:'failed',durationMs:Date.now()-started,error:error instanceof Error?error.message:'Model failed',syntheticOutput:diagnostic});process.exitCode=1;console.log(JSON.stringify({id:fixture.id,status:'failed'}));}
  }
}finally{
  kernel.close();mkdirSync('outputs',{recursive:true});
  const path=resolve(`outputs/sleep-model-${stamp}.json`);
  writeFileSync(path,JSON.stringify({scope:'Two synthetic inputs; production history never read, tools never executed, no real user messages sent.',results},null,2),{mode:0o600});
  console.log(path);
}
