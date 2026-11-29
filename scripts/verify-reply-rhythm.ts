/** Small isolated behavioral probe, not a statistical quality benchmark. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { buildCharacterPrompt } from '../src/character-narrative.ts';
import { OpenClawProvider, runOpenClawCommand } from '../src/providers/openclaw.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const baselinePath=resolve('outputs/reply-rhythm-baseline.json');
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
type Fixture={id:string;expectation:string;context:CharacterContext;prompt:string;currentPrompt?:string};

/** Old snapshots contain either a JSON envelope or a safe natural projection,
 * not a complete, versioned CharacterContext with host reference mappings.
 * Mixing their body with current instructions is not a valid paired replay. */
class UnsupportedReplayContextError extends Error {
  constructor(){super('Historical --replay-run is unavailable after the natural-context migration: captured text cannot safely reconstruct host references. Use --capture-baseline and --live with the four synthetic fixtures. No production context was read and no model was called.');}
}

async function fixtures():Promise<Fixture[]>{
  const persona=await loadPersona(resolve('characters/linche.json')),now=Date.parse('2026-09-20T12:00:00Z');
  return [
    {id:'one-thought',input:'好吃吗？',focus:'已经尝过刚买的粥，味道清淡、虾很鲜。',expectation:'同一个味道回答可自然放在一个气泡，无须凑一条补充。'},
    {id:'close-conversation',input:'那你先忙吧，我去洗澡了。',focus:'在家整理书桌，准备继续做自己的事情。',expectation:'简短收尾或安静均可，不强行追问或另起话题。'},
    {id:'explicit-separate',input:'我想分别复制，发给我两条：第一条一句晚安祝福，第二条给海边照片起个标题。',focus:'坐在家里的书桌前。',expectation:'两项独立复制用途，应保留两条消息。'},
    {id:'prior-two-bubbles',input:'到家了吗？',focus:'刚进家门，正在门口换鞋。',expectation:'历史连续两条的气泡格式不应强迫本轮也补第二条。'},
  ].map(item=>{
    const context:CharacterContext={instanceId:`rhythm-${item.id}`,now,persona,state:createInitialState(persona,now),
      trigger:{id:`input-${item.id}`,kind:'user_message',createdAt:now,body:{text:item.input}},memories:[],recentMessages:[],availableTools:[],
      narrative:{mind:{focus:item.focus,intentions:[],location:item.id==='one-thought'?'粥摊座位':item.id==='prior-two-bubbles'?'家门口':'家里书桌前',updatedAt:now,drives:{curiosity:.3,shareDesire:.3,socialNeed:.3}},sleeping:false,cast:[],recentExperience:[]}};
    if(item.id==='one-thought')context.narrative.recentExperience=[{seq:1,id:'taste',at:now-5000,sourceEventId:'meal',author:'perception',kind:'perception',text:'刚尝了一口粥，味道清淡，虾肉鲜甜。',knownBy:['character'],sourceIds:[]}];
    if(item.id==='prior-two-bubbles')context.recentMessages=[
      {id:1,batchId:'previous-user',ordinal:0,direction:'in',text:'路上怎么样？',createdAt:now-600000,sourceEventId:'previous-user',proactive:false},
      {id:2,batchId:'previous-reply',ordinal:0,direction:'out',text:'路上挺安静的。',createdAt:now-590000,sourceEventId:'previous-user',proactive:false},
      {id:3,batchId:'previous-reply',ordinal:1,direction:'out',text:'走过便利店了，快到家了。',createdAt:now-590000,sourceEventId:'previous-user',proactive:false},
    ];
    return{id:item.id,expectation:item.expectation,context,prompt:buildCharacterPrompt(context)};
  });
}

async function main(){
  // Reject before opening configuration, production storage, or creating outputs.
  if(process.argv.includes('--replay-run'))throw new UnsupportedReplayContextError();
  mkdirSync(resolve('outputs'),{recursive:true});
  if(process.argv.includes('--capture-baseline')){
    writeFileSync(baselinePath,JSON.stringify({capturedAt:Date.now(),fixtures:await fixtures()},null,2),{flag:'wx',mode:0o600});
    console.log('Saved four synthetic baseline prompts; no model calls.');return;
  }
  if(!process.argv.includes('--live')){console.log('Use --capture-baseline before editing, then --live for eight isolated model attempts. Historical --replay-run is disabled until versioned context reconstruction is available. No real inbox or character state is modified.');return;}
  if(existsSync('.env'))process.loadEnvFile('.env');
  const baseline=JSON.parse(readFileSync(baselinePath,'utf8')) as {fixtures:Fixture[]};
  if(baseline.fixtures.length!==4)throw new Error('Unexpected fixture count');
  const reportPath=resolve('outputs/reply-rhythm-results.json');
  const results:any[]=[];
  const save=()=>writeFileSync(reportPath,JSON.stringify({updatedAt:Date.now(),scope:'Four synthetic paired cases; same model and context. No production state, tool execution or member messages. Not statistical proof of long-term style.',results},null,2),{mode:0o600});
  // Alternate order to avoid always running one variant first. Never retry failures
  // here: retain them as evidence instead of selecting only successful outputs.
  for(const [index,fixture] of baseline.fixtures.entries())for(const variant of index%2?['current','baseline']:['baseline','current']){
    const prompt=variant==='baseline'?fixture.prompt:fixture.currentPrompt??buildCharacterPrompt(fixture.context),started=Date.now();
    const provider=new OpenClawProvider({stateRoot:resolve('.ssai/reply-rhythm-verification'),timeoutMs:120000,runCommand:request=>{
      const args=[...request.args],at=args.indexOf('--message');
      if(at<0)throw new Error('Unexpected non-inference command');
      args[at+1]=prompt;return runOpenClawCommand({...request,args});
    }});
    try{
      const result=await provider.decideCharacter(fixture.context);
      const row={id:fixture.id,variant,expectation:fixture.expectation,promptHash:hash(prompt),durationMs:Date.now()-started,status:'completed',count:result.decision.messages.length,messages:result.decision.messages,usage:result.usage};
      results.push(row);save();console.log(JSON.stringify(row));
    }catch(error){
      const row={id:fixture.id,variant,promptHash:hash(prompt),durationMs:Date.now()-started,status:'failed',error:(error instanceof Error?error.message:'Model attempt failed').replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,800)};
      results.push(row);save();console.log(JSON.stringify(row));
    }
  }
}
main().catch(error=>{console.error(error instanceof UnsupportedReplayContextError?error.message:'Reply rhythm verification could not finish; inspect the saved sanitized results.');process.exitCode=1;});
