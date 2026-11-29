/** Synthetic-only model smoke test. No Store, database, actual persona, cognition
 * directory, inbox, or experience log is read. Returned actions are not executed. */
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import { createInitialState } from '../src/domain.ts';
import type { CharacterContext } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';

async function main(){
  if(existsSync('.env'))process.loadEnvFile('.env');
  const now=Date.now(),dir=mkdtempSync(join(tmpdir(),'ssai-synthetic-model-'));
  try{
    const persona:Persona={id:'synthetic',version:1,name:'小舟',identity:'住在海边的小城，喜欢散步和摄影。',background:'平时在书店工作。',
      personality:['温和','愿意倾听'],values:['真诚'],desires:['多了解身边的人'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},
      initialGoals:[],initialEmotion:{valence:.2,arousal:.3,energy:.7}};
    const context:CharacterContext={instanceId:'synthetic-only',now,persona,state:createInitialState(persona,now),
      trigger:{id:'synthetic-input',kind:'user_message',createdAt:now,body:{text:'今天有点累，想找个人随便聊聊。'}},
      memories:[],recentMessages:[],availableTools:[],narrative:{mind:{focus:'听听对方今天的心情',intentions:[],location:'家中',updatedAt:now,
        drives:{curiosity:.5,shareDesire:.3,socialNeed:.4}},recentExperience:[],cast:[],sleeping:false}};
    const provider=new OpenClawProvider({stateRoot:join(dir,'provider'),timeoutMs:120000,maxTokens:4096});
    const result=await provider.decideCharacter(context);
    const report={at:new Date(now).toISOString(),passed:true,scope:'synthetic-only; no actual character data read or sent',usage:result.usage,
      speechCount:result.turn.speech.length,actionCount:result.turn.actions.length,actionsExecuted:0,messagesDelivered:0,
      note:'验证新输入格式的真实推理及输出校验；不代表长期人物表现已完成评测。'};
    mkdirSync(resolve('outputs'),{recursive:true});writeFileSync(resolve('outputs/context-v2-model-verification.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));
  }finally{rmSync(dir,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error?.name==='OpenClawError'?error.message:'Synthetic model verification did not complete.');process.exitCode=1;});
