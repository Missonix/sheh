/** One isolated synthetic inference. No live character database is opened and
 * no returned messages, reminders or actions are executed. */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import { createInitialState } from '../src/domain.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { renderEpisodeMemory, type EpisodeReceipt } from '../src/episode-memory.ts';
import type { CharacterContext } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';

async function main(){
  if(existsSync('.env'))process.loadEnvFile('.env');
  const now=Date.now(),root=mkdtempSync(join(tmpdir(),'ssai-memory-v3-model-'));
  try{
    const persona:Persona={id:'synthetic',version:1,name:'小舟',identity:'住在海边的小城。',background:'在书店工作，喜欢摄影。',personality:['愿意核实','温和'],values:['真诚','尊重彼此'],desires:['做好手边的事'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.1,arousal:.3,energy:.8}};
    const entry={title:'那次没能赴约的误会',startedAt:now-172800000,updatedAt:now-86400000,omittedParts:0,parts:[
      {at:now-172800000,kind:'observed' as const,nature:'observation' as const,text:'约好的时间过去了，对方还没有来。'},
      {at:now-172790000,kind:'interpretation' as const,nature:'subjective' as const,status:'historical' as const,text:'当时有点失落，猜想这次约定也许没被放在心上，但还不知道原因。'},
      {at:now-86401000,kind:'report' as const,nature:'reported' as const,text:'那天家里有人突发急病，我在医院，没来得及告诉你。'},
      {at:now-86400000,kind:'meaning' as const,nature:'subjective' as const,status:'current' as const,text:'听了说明后，不再把那次缺席直接理解成不重视我；以后有状况时还是希望彼此能说一声。'},
    ]};
    const receipt:EpisodeReceipt={key:'synthetic-episode',automatic:false,version:'fixture',sourceIds:['synthetic-original','synthetic-explanation'],sourceVersions:{},sourceEvidence:[],judgments:[],occurrenceKeys:[],window:{partOffset:0,partLimit:4},entry,
      partBindings:entry.parts.map((_,partIndex)=>({partIndex,sourceIds:[partIndex<2?'synthetic-original':'synthetic-explanation']}))};
    const context:CharacterContext={instanceId:'synthetic-only',now,persona,state:createInitialState(persona,now),
      trigger:{id:'synthetic-current',kind:'user_message',createdAt:now,body:{text:'那次没能赴约，你后来是怎么想的？对了，我是不是跟你说过我在哪家公司工作？'}},
      memories:[],recentMessages:[],availableTools:[],episodeMemories:[{key:receipt.key,text:renderEpisodeMemory(entry,persona.timezone),receipt}],
      narrative:{mind:{focus:'听对方说起先前那次约定',intentions:[],location:'家里',updatedAt:now,drives:{curiosity:.5,shareDesire:.3,socialNeed:.4}},recentExperience:[],cast:[],sleeping:false}};
    const prepared=prepareCharacterPrompt(context);
    if(prepared.references.episodes?.length!==1)throw new Error('Synthetic episode was not selected');
    const provider=new OpenClawProvider({stateRoot:join(root,'provider'),timeoutMs:120000,maxTokens:4096});
    const result=await provider.decideCharacter(context),speech=result.turn.speech.map(item=>item.text).join('\n');
    const checks={validTurn:true,acknowledgesLaterExplanation:/医院|急病|生病|急事|突发|紧急/.test(speech),
      keepsUnprovidedCompanyUnknown:/不记得|没印象|没说|没告诉|没提|没.{0,6}提|没.{0,6}记住|不清楚|还不知道|记不清|不确定|想不起/.test(speech),
      noInfrastructureIds:!/(synthetic-|sourceVersions|partBindings|activationPrevious)/.test(speech)};
    const passed=Object.values(checks).every(Boolean);
    const report={at:new Date(now).toISOString(),passed,checks,scope:'one synthetic character inference; no live data',usage:result.usage,speech,
      actionsExecuted:0,messagesDelivered:0,note:'单个合成场景的烟测，不能代替长期自然度评测。'};
    mkdirSync(resolve('outputs'),{recursive:true});writeFileSync(resolve('outputs/memory-context-v3-model-verification.json'),JSON.stringify(report,null,2),{mode:0o600});
    console.log(JSON.stringify(report,null,2));if(!passed)process.exitCode=1;
  }finally{rmSync(root,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error?.name==='OpenClawError'?error.message:'Synthetic memory/context model verification did not complete.');process.exitCode=1;});
