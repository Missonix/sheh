import {existsSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createInitialState,loadPersona} from '../src/domain.ts';
import {seedAffect,applyAffectUpdate,affectSummary} from '../src/affect.ts';
import {OpenClawProvider} from '../src/providers/openclaw.ts';
import type {CharacterContext} from '../src/narrative-types.ts';

/** Explicit synthetic fixtures only. No runtime database, user chat or Jev key. */
async function main(){
  if(existsSync('.env'))process.loadEnvFile('.env');
  const root=mkdtempSync(join(tmpdir(),'ssai-affect-live-'));
  const persona=await loadPersona(resolve('characters/linche.json'));
  const now=Date.parse('2026-09-22T07:00:00Z');
  const state=createInitialState(persona,now);state.affect=seedAffect(state.emotion,persona.initialEmotion,now);
  const context:CharacterContext={instanceId:'synthetic-affect',persona,state,now,memories:[],recentMessages:[],availableTools:[],
    trigger:{id:'synthetic-input',kind:'user_message',createdAt:now,body:{text:''}},
    narrative:{mind:{location:'家里',focus:'整理花瓶旁的照片',intentions:[],drives:{curiosity:.4,shareDesire:.5,socialNeed:.3},updatedAt:now},recentExperience:[],cast:[],sleeping:false}};
  const requests:Array<{model:string;shallowToggle:boolean}>=[],results:unknown[]=[];
  let lastSyntheticOutput:unknown;
  const provider=new OpenClawProvider({stateRoot:root,timeoutMs:120_000,requestCharacter:async (url,options)=>{
    const body=JSON.parse(String(options?.body));requests.push({model:body.model,shallowToggle:body.thinking?.type==='disabled'});
    const response=await fetch(url,options);
    try{lastSyntheticOutput=(await response.clone().json() as any)?.choices?.[0]?.message?.content;}catch{lastSyntheticOutput=undefined;}
    return response;
  }});
  const report=()=>{mkdirSync('outputs',{recursive:true});writeFileSync('outputs/affect-live-validation.json',JSON.stringify({
    at:new Date().toISOString(),fixture:'Synthetic ordinary greeting, criticism and clarification; isolated direct character calls. No Jev request or real-instance mutation.',
    limit:'Compatibility and example continuity only; not an end-to-end latency or character-quality benchmark.',requests,results,
  },null,2)+'\n',{mode:0o600});};
  try{
    for(const [index,fixture] of [
      {mode:'shallow',text:'我家窗台那盆花今天开了，挺好看的。',hint:'可能有一点愉快和好奇，倾向自然地接住这句话；这只是待核对的第一反应。'},
      {mode:'deep',text:'你准备了两天的那组照片也太普通了吧，不值得花这么多时间。'},
      {mode:'deep',text:'刚才那句话说得太重了，对不起。我只是担心你熬夜，并不是想否定你的作品。'},
    ].entries()){
      context.now=now+index*120_000;context.trigger={id:`synthetic-input-${index}`,kind:'user_message',createdAt:context.now,body:{text:fixture.text}};
      context.reflection={mode:fixture.mode as 'shallow'|'deep',...('hint' in fixture?{hint:fixture.hint}:{})};
      context.narrative.mind.focus=index===0?'整理花瓶旁的照片':'刚完成花了两天准备的一组照片，想分享创作中的发现。';
      const started=Date.now();
      try{
        const result=await provider.decideCharacter(context);
        results.push({mode:fixture.mode,input:fixture.text,durationMs:Date.now()-started,usage:result.usage,turn:result.turn,valid:true});
        if(result.turn.psychology.affect){context.state.affect=applyAffectUpdate(context.state.affect,result.turn.psychology.affect,context.now);context.state.emotion=affectSummary(context.state.affect!,{...persona.initialEmotion,energy:context.state.emotion.energy});}
        context.recentMessages.push({id:context.recentMessages.length+1,batchId:'synthetic',ordinal:0,direction:'in',text:fixture.text,createdAt:context.now,sourceEventId:context.trigger.id,proactive:false});
        for(const speech of result.turn.speech??[])if(speech.to==='user')context.recentMessages.push({id:context.recentMessages.length+1,batchId:'synthetic',ordinal:0,direction:'out',text:speech.text,createdAt:context.now,sourceEventId:context.trigger.id,proactive:false});
        report();console.log(JSON.stringify({case:index+1,mode:fixture.mode,valid:true,elapsedMs:Date.now()-started,affect:Boolean(result.turn.psychology.affect),deepened:Boolean(result.turn.psychology.deepen)}));
      }catch(error){results.push({mode:fixture.mode,valid:false,syntheticOutput:lastSyntheticOutput,error:(error instanceof Error?error.message:String(error)).replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,800)});report();throw error;}
    }
  }finally{rmSync(root,{recursive:true,force:true});}
}
main().catch(()=>{console.error('Synthetic affect verification failed; see outputs/affect-live-validation.json.');process.exitCode=1;});
