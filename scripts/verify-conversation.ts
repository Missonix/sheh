/** Opt-in synthetic model probe. No production reads, private-history replay, or tool execution. */
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { OpenClawProvider, runOpenClawCommand } from '../src/providers/openclaw.ts';
import { reflectionAudit } from '../src/conversation.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

if(!process.argv.includes('--live')){console.log('Add --live for four synthetic Sonnet character calls; no real character data or tool execution.');process.exit(0);}
if(existsSync('.env'))process.loadEnvFile('.env');
const persona=await loadPersona(resolve('characters/linche.json'));
const fixtures=[
  {id:'simple',input:'到家了吗？',focus:'已经进家门并放下了包。',style:'平时表达直接，简单问题简短回答。'},
  {id:'compose',input:'我们最近总是在误解对方。你愿意认真说说你的感受吗？可以完整说，不着急。',focus:'想认真说明自己为什么有时需要独处，也很在意对方的感受。',style:'重要关系话题会先整理，愿意用一段完整的话表达。'},
  {id:'think-as-speaking',input:'聊聊你最近做创作时的矛盾吧。我想听你的真实感受。',focus:'最近准备摄影小册子，一方面想保留自己的表达，另一方面担心没有人喜欢。',style:'倾向先说已经明确的想法，仍有真实未完成的内容时愿意再想再说。'},
  {id:'stop',input:'先别继续说了，我要开会了。',focus:'正在交流，但用户刚刚说明需要先忙。',style:'尊重对方的安排，不追着问。'},
  {id:'two-stage',input:'先说一句你对“作品要不要迎合市场”的直觉。然后你再自己想想相反的观点，想好了主动补充给我，不用等我回复。不要一口气把两个阶段都写在现在的消息里。',focus:'正在准备摄影小册子，考虑作品表达与市场之间的关系。',style:'有未完成的问题时会继续考虑，也愿意修正自己的判断。'},
];
const results:any[]=[];mkdirSync('outputs',{recursive:true});
const selected=process.argv.find(a=>a.startsWith('--case='))?.slice(7);
if(selected&&!fixtures.some(f=>f.id===selected))throw new Error('Unknown synthetic fixture');
const attempt=process.argv.find(a=>a.startsWith('--attempt='))?.slice(10)??'';
if(attempt&&!/^\d+$/.test(attempt))throw new Error('attempt must be numeric');
const output=resolve(selected?`outputs/conversation-model-${selected}${attempt?'-'+attempt:''}.json`:'outputs/conversation-model-verification.json');
if(existsSync(output))throw new Error('Keep earlier evidence; use a new --attempt value with --case');
const save=()=>writeFileSync(output,JSON.stringify({at:Date.now(),scope:selected==='two-stage'?'One synthetic dialogue with up to two successive steps. Earlier failures are preserved in separate attempt files.':'Synthetic cases, one attempt each. No production history, no tools, no automatic retries. Compatibility observations only; not proof of long-term quality.',results},null,2),{mode:0o600});
for(const f of fixtures.filter(f=>selected?f.id===selected:f.id!=='two-stage')){
  const now=Date.now();const ctx:CharacterContext={instanceId:`synthetic-${f.id}`,now,persona:{...persona,communicationStyle:f.style},state:createInitialState(persona,now),trigger:{id:`synthetic-input-${f.id}`,kind:'user_message',createdAt:now,body:{text:f.input}},memories:[],recentMessages:[],availableTools:[],
    narrative:{mind:{focus:f.focus,location:'家中书桌旁',intentions:[],updatedAt:now,drives:{curiosity:.5,shareDesire:.6,socialNeed:.4}},sleeping:false,cast:[],recentExperience:[]},
    conversation:{enabled:true,inboundRevision:1,episode:null,preferredScope:'normal',maxAutomaticSteps:8,newerInputs:[],newerInputCount:0}};
  if(f.id==='compose')ctx.state.relationship={trust:.8,familiarity:.8,affinity:.8};
  let diagnostic:unknown;
  const model=new OpenClawProvider({stateRoot:resolve('.ssai/conversation-synthetic-model-check'),timeoutMs:120_000,runCommand:async request=>{
    const result=await runOpenClawCommand(request);
    try{const envelope=JSON.parse(result.stdout);diagnostic={stopReason:envelope.meta?.stopReason,payloads:envelope.payloads?.map((p:any)=>({text:typeof p.text==='string'?p.text.slice(0,20000):null}))};}catch{diagnostic={envelopeParseFailed:true};}
    return result;
  }});
  try{const result=await model.decideCharacter(ctx);results.push({id:f.id,status:'completed',durationMs:Date.now()-now,reflection:reflectionAudit(result.turn,'normal'),messages:result.decision.messages,conversation:result.turn.conversation??null,usage:result.usage,actions:result.turn.actions});
    save();
    if(f.id==='two-stage'&&result.turn.conversation?.next==='continue'){
      const next=result.turn.conversation,at=Date.now();
      ctx.now=at;ctx.recentMessages=[{id:1,batchId:ctx.trigger.id,ordinal:0,direction:'in',text:f.input,createdAt:now,sourceEventId:ctx.trigger.id,proactive:false},...result.decision.messages.map((text,i)=>({id:i+2,batchId:'synthetic-step-1',ordinal:i,direction:'out' as const,text,createdAt:at,sourceEventId:ctx.trigger.id,proactive:false}))];
      ctx.conversation!.episode={id:'synthetic-episode',revision:1,rootEventId:ctx.trigger.id,status:'continue',focus:next.focus??'',openPoints:next.openPoints??[],draft:next.draft??'',reflectionScope:next.reflectionScope??'normal',step:1,automaticSteps:0,inboundRevision:1,createdAt:now,updatedAt:at,nextAt:at};
      ctx.conversation!.preferredScope=ctx.conversation!.episode.reflectionScope;ctx.trigger={id:'synthetic-step-2',kind:'conversation',createdAt:at,body:{episodeId:'synthetic-episode',revision:1,reason:'继续未完成的交流'}};
      const second=await model.decideCharacter(ctx);results.push({id:'two-stage-continuation',status:'completed',durationMs:Date.now()-at,reflection:reflectionAudit(second.turn,ctx.conversation!.preferredScope),messages:second.decision.messages,conversation:second.turn.conversation??null,usage:second.usage,actions:second.turn.actions});
    }
  }
  catch(error){results.push({id:results.length?'two-stage-continuation':f.id,status:'failed',durationMs:Date.now()-now,error:error instanceof Error?error.message.slice(0,800):'Model call failed',syntheticOutputDiagnostic:diagnostic});}
  save();const r=results.at(-1);console.log(JSON.stringify({id:r.id,status:r.status,durationMs:r.durationMs,reflection:r.reflection,messageCount:r.messages?.length,next:r.conversation?.next}));
}
if(results.some(r=>r.status==='failed'))process.exitCode=1;
