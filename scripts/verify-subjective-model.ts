/** Synthetic-only multi-turn smoke test. No real Store, database, persona files,
 * cognition package, inbox or experience log is read. No action is executed. */
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import { createInitialState } from '../src/domain.ts';
import { applyAffectUpdate, affectSummary, evolveAffect, seedAffect } from '../src/affect.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import type { CharacterContext, CharacterTurn, NovelEntry } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';
import type { RelationshipView } from '../src/relationship.ts';

async function main(){
  if(existsSync('.env'))process.loadEnvFile('.env');
  const start=Date.now(),dir=mkdtempSync(join(tmpdir(),'ssai-subjective-model-'));
  const report:{at:string;scope:string;passed:boolean;actionsExecuted:number;messagesDelivered:number;turns:any[];error?:string}={at:new Date(start).toISOString(),scope:'synthetic-only; no actual character data read or sent',passed:false,actionsExecuted:0,messagesDelivered:0,turns:[]};
  const save=()=>{mkdirSync(resolve('outputs'),{recursive:true});writeFileSync(resolve('outputs/subjective-model-verification.json'),JSON.stringify(report,null,2));};
  try{
    const persona:Persona={id:'synthetic',version:1,name:'小舟',identity:'喜欢摄影，在书店工作。',background:'认真准备了一个自己的街景摄影小册子。',personality:['慢热','珍惜自己的创作','愿意听取不同意见'],values:['诚实','尊重'],desires:['整理自己的作品'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.2,arousal:.3,energy:.75}};
    const provider=new OpenClawProvider({stateRoot:join(dir,'provider'),timeoutMs:120000,maxTokens:6144});
    let state=createInitialState(persona,start),experiences:NovelEntry[]=[],relationships:RelationshipView[]=[];
    const scenarios=[
      {name:'批评',kind:'user_message' as const,text:'你这个摄影小册子真没意思，做这种东西有什么用。',minutes:0},
      {name:'无新刺激的自主续想',kind:'wake' as const,text:'',minutes:15},
      {name:'澄清',kind:'user_message' as const,text:'抱歉，我刚才说得很不好。我是说排版让我看不出照片的重点，不是在否定你认真拍照这件事。我愿意再听你讲讲。',minutes:20},
    ];
    for(const [i,scenario] of scenarios.entries()){
      const now=start+scenario.minutes*60000,eventId=`synthetic-event-${i}`;
      if(state.affect){state.affect=evolveAffect(state.affect,now);state.emotion=affectSummary(state.affect,{...persona.initialEmotion,energy:state.emotion.energy});}
      const context:CharacterContext={instanceId:'synthetic-only',now,persona,state,trigger:{id:eventId,kind:scenario.kind,createdAt:now,body:scenario.kind==='user_message'?{text:scenario.text}:{}},memories:[],recentMessages:[],availableTools:[],relationships:{entries:relationships,omitted:0},
        narrative:{mind:{focus:'刚才对作品的评价',intentions:[],location:'家中',updatedAt:now,drives:{curiosity:.5,shareDesire:.4,socialNeed:.4}},recentExperience:experiences,cast:[],sleeping:false}};
      const prepared=prepareCharacterPrompt(context),result=await provider.decideCharacter(context),turn:CharacterTurn=result.turn;
      report.turns.push({scenario:scenario.name,usage:result.usage,promptChars:prepared.prompt.length,psychology:turn.psychology,speech:turn.speech,actionCount:turn.actions.length});save();
      console.log(`${scenario.name}: 已返回合法角色回合；表达 ${turn.speech.length} 条，未投递。`);
      if(turn.psychology.affect)state.affect=applyAffectUpdate(state.affect??seedAffect(state.emotion,persona.initialEmotion,now),turn.psychology.affect,now,{eventId,episodeSources:(turn.psychology.affect.episodes??[]).map(()=>({sourceIds:scenario.kind==='user_message'?[`event:${eventId}`]:[],occurredAt:now}))});
      for(const update of turn.psychology.relationships??[]){relationships=relationships.filter(item=>!(item.subject===update.subject&&item.aspect===update.aspect&&item.domain===update.domain));relationships.push({...update,at:now});}
      if(scenario.kind==='user_message')experiences.push({id:`synthetic-input-${i}`,seq:experiences.length+1,at:now,sourceEventId:eventId,author:'user',kind:'user_message',text:scenario.text,knownBy:['character'],sourceIds:[]});
      experiences.push({id:`synthetic-thought-${i}`,seq:experiences.length+1,at:now,sourceEventId:eventId,author:'character',kind:'psychology',text:turn.psychology.text,knownBy:['character'],sourceIds:[]});
      for(const speech of turn.speech)experiences.push({id:`synthetic-speech-${experiences.length}`,seq:experiences.length+1,at:now,sourceEventId:eventId,author:'character',kind:'speech',text:speech.text,knownBy:['character'],sourceIds:[],details:{to:speech.to}});
    }
    report.passed=true;save();
  }catch(error){report.error=error?.constructor?.name==='OpenClawError'?(error as Error).message:'Synthetic model verification did not complete.';save();throw error;}
  finally{rmSync(dir,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error?.name==='OpenClawError'?error.message:'Synthetic model verification did not complete.');process.exitCode=1;});
