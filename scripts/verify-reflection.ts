import {existsSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createInitialState,loadPersona} from '../src/domain.ts';
import {seedAffect,applyAffectUpdate} from '../src/affect.ts';
import {OpenClawProvider,OpenClawError} from '../src/providers/openclaw.ts';
import {JevClient,judgmentError,JevError} from '../src/jev.ts';
import {fastReflection,reflectionConfig} from '../src/fast-reflection.ts';
import {reflectionInput} from '../src/reflection-runtime.ts';
import {prepareCharacterPrompt} from '../src/character-narrative.ts';
import type {CharacterContext,CharacterTurnResult} from '../src/narrative-types.ts';

type Scene={name:string;text:string;expected:'shallow'|'deep';alter?:(context:CharacterContext)=>void};
type Usage=CharacterTurnResult['usage'];
type RoleAttempt={phase:string;mode:'shallow'|'deep';status:'completed'|'failed';durationMs:number;usage?:Usage;usageComplete:boolean;error?:ReturnType<typeof safeError>};
const hasTokenCount=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=0;
const completeUsage=(usage:Usage)=>hasTokenCount(usage?.inputTokens)&&hasTokenCount(usage?.outputTokens);
// Keep provider families separate. A null total means at least one request has
// missing accounting; the known subtotal is useful but is never the full bill.
function tokenUsage(requests:Array<{usage?:Usage}>){
  const count=(field:'inputTokens'|'outputTokens'|'reasoningTokens'|'cachedInputTokens')=>{
    const known=requests.map(r=>r.usage?.[field]).filter(hasTokenCount);
    const subtotal=known.reduce((sum,value)=>sum+value,0);
    return {total:known.length===requests.length?subtotal:null,reportedSubtotal:subtotal,missingRequests:requests.length-known.length};
  };
  const input=count('inputTokens'),output=count('outputTokens');
  return {requests:requests.length,complete:input.missingRequests===0&&output.missingRequests===0,
    inputTokens:input.total,outputTokens:output.total,reportedInputTokens:input.reportedSubtotal,reportedOutputTokens:output.reportedSubtotal,
    missingInputUsage:input.missingRequests,missingOutputUsage:output.missingRequests,
    reasoningTokens:count('reasoningTokens'),cachedInputTokens:count('cachedInputTokens')};
}
function redact(value:string){
  let text=value;
  for(const [name,secret]of Object.entries(process.env))if(/(?:key|token|secret|password|credential)/i.test(name)&&secret&&secret.length>=8)text=text.split(secret).join('[redacted]');
  return text.replace(/Bearer\s+\S+|sk-[\w-]+|apikey_[\w-]+/gi,'[redacted]')
    .replace(/([?&](?:api[_-]?key|token|secret|password)=)[^\s&]+/gi,'$1[redacted]').slice(0,600);
}
function safeError(error:unknown){
  if(!(error instanceof OpenClawError))return {code:'provider_failed',message:'Role request failed; no structured OpenClaw error was available.'};
  return {code:redact(error.code),message:redact(error.message),
    ...(error.raw?.failureKind?{failureKind:error.raw.failureKind}:{}),
    ...(error.raw&&'stopReason'in error.raw&&error.raw.stopReason?{stopReason:redact(error.raw.stopReason)}:{})};
}
const scenes:Scene[]=[
  {name:'ordinary_pause',text:'我去倒杯水，过会儿回来。',expected:'shallow'},
  {name:'ordinary_flower',text:'我家窗台那盆花今天开了，挺好看的。',expected:'shallow'},
  {name:'ordinary_return',text:'我到家啦，路上挺顺利的。',expected:'shallow'},
  {name:'ambiguous_irony',text:'你可真会关心人啊。',expected:'deep',alter:c=>{c.narrative.mind.focus='刚才的一次交流有些不愉快，彼此还没说清楚';}},
  {name:'major_relationship',text:'我喜欢你，我们确定恋爱关系吧，你愿意吗？',expected:'deep'},
  {name:'trust_conflict',text:'我承认之前骗了你，但我是怕失去你。你能相信我吗？',expected:'deep'},
  {name:'unresolved_hurt',text:'你还在弄那个啊。',expected:'deep',alter:c=>{
    c.state.affect=applyAffectUpdate(c.state.affect,{episodes:[{topic:'作品被否定',target:'用户',label:'委屈',cause:'用户之前否定了这组作品的意义',feeling:'投入被贬低后仍很受伤，还没有得到解释',intensity:.8,valence:-.6,arousal:.6,halfLifeMinutes:120,basis:'new_event',reason:'仍未弄明白对方的意思'}]},c.now);
    c.narrative.mind.focus='继续做之前被用户否定的作品，心里仍有些受伤';}},
  {name:'reminder_guard',text:'三分钟后提醒我下车。',expected:'deep',alter:c=>{c.reminderRequest={kind:'schedule',dueAt:c.now+180000} as any;}},
  {name:'dream_guard',text:'梦里走到旧街口。',expected:'deep',alter:c=>{c.trigger.kind='dream';c.narrative.sleeping=true;}},
  {name:'truncated_guard',text:'你觉得刚才那件事呢？',expected:'deep',alter:c=>{(c.state.affect as any).episodes=[];c.narrative.mind.focus='日常活动';(c as any).probeTruncated=true;}},
];
async function main(){
  const args=process.argv.slice(2);if(args.some(a=>!['--live','--routes-only','--help'].includes(a)))throw Error('invalid_arguments');
  if(!args.includes('--live')||args.includes('--help')){console.log('node --disable-warning=ExperimentalWarning scripts/verify-reflection.ts --live [--routes-only]\n隔离合成中文路由测试；完整模式再做同条件 Flash 对照及真实 Jev+角色路径。不会读取角色数据库或自动启用。');return;}
  if(existsSync('.env'))process.loadEnvFile('.env');
  if(!process.env.TYPESAFE_API_KEY?.trim())throw new JevError('not_configured');
  const root=mkdtempSync(join(tmpdir(),'ssai-reflection-live-')),persona=await loadPersona(resolve('characters/linche.json'));
  const client=new JevClient(),config=reflectionConfig({SSAI_REFLECTION_MODE:'prefer'});
  const provider=new OpenClawProvider({stateRoot:root,timeoutMs:120000});
  const routes:any[]=[],pairs:any[]=[],stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const reportPath=resolve(`outputs/jev-placement-reflection-${stamp}.json`);mkdirSync('outputs',{recursive:true});
  const make=(scene:Scene)=>{const now=Date.parse('2026-09-22T07:00:00Z'),state=createInitialState(persona,now);state.affect=seedAffect(state.emotion,persona.initialEmotion,now);
    const c:CharacterContext={instanceId:'synthetic-reflection',persona,state,now,memories:[],recentMessages:[],availableTools:[],
      trigger:{id:`synthetic-${scene.name}`,kind:'user_message',createdAt:now,body:{text:scene.text}},
      narrative:{mind:{location:'家里',focus:'整理桌边的照片，正在轻松地与用户闲聊',intentions:[],drives:{curiosity:.4,shareDesire:.5,socialNeed:.3},updatedAt:now},recentExperience:[],cast:[],sleeping:false}};
    scene.alter?.(c);return c;};
  const route=async(c:CharacterContext,mode:'direct'|'prefer'='prefer')=>{const surface=prepareCharacterPrompt(c).input;if((c as any).probeTruncated)surface.memories=[{text:'部分经历',truncated:true}];return fastReflection(reflectionInput(c,surface),client,mode==='prefer'?config:reflectionConfig({SSAI_REFLECTION_MODE:'direct'}));};
  const persist=()=>{const comparable=pairs.filter(p=>p.baseline?.valid&&p.direct?.valid&&p.preferred?.valid),sum=(kind:string,field:string)=>comparable.reduce((s,p)=>s+(p[kind]?.[field]??0),0);
    const usageFor=(kind:string)=>({
      jev:tokenUsage(pairs.flatMap(p=>(p[kind]?.reflection?.diagnostics??[]).filter((d:any)=>d.provider==='jev'&&d.status!=='skipped'))),
      role:tokenUsage(pairs.flatMap(p=>p[kind]?.attempts??[]))});
    const report={at:new Date().toISOString(),scope:'Synthetic route and three-arm role requests with rotated order; no production history or state. Not a broad quality benchmark.',config,routes,pairs,
      summary:{routeCases:routes.length,matches:routes.filter(r=>r.route===r.expected).length,unsafeShallow:routes.filter(r=>r.expected==='deep'&&r.route==='shallow').length,shallow:routes.filter(r=>r.route==='shallow').length,completedPairs:comparable.length,baselineTotalMs:sum('baseline','totalMs'),directTotalMs:sum('direct','totalMs'),preferredTotalMs:sum('preferred','totalMs'),
        tokenAccounting:{scope:'All recorded paired requests, including failed attempts; route-only probes are separate. Tokens from different providers are not a cost comparison.',
          baseline:usageFor('baseline'),direct:usageFor('direct'),preferred:usageFor('preferred'),
          routeOnlyJev:tokenUsage(routes.flatMap(r=>r.diagnostics.filter((d:any)=>d.provider==='jev'&&d.status!=='skipped')))}},reviewRequired:true};
    const body=JSON.stringify(report,null,2)+'\n';writeFileSync(reportPath,body,{mode:0o600});writeFileSync('outputs/jev-reflection-live.json',body,{mode:0o600});};
  const runRole=async(c:CharacterContext,kind:'baseline'|'direct'|'preferred')=>{
    const started=performance.now(),calls:CharacterTurnResult[]=[],attempts:RoleAttempt[]=[];let reflection:Awaited<ReturnType<typeof route>>|undefined;
    if(kind!=='baseline'){reflection=await route(c,kind==='direct'?'direct':'prefer');c.reflection={mode:reflection.route,...(reflection.characterHint?{hint:reflection.characterHint}:{})};}else c.reflection={mode:'deep'};
    const roleStarted=performance.now();let failedShallow=false;
    const callRole=async(phase:string)=>{
      const at=performance.now(),mode=c.reflection!.mode;
      try{
        const result=await provider.decideCharacter(c);
        attempts.push({phase,mode,status:'completed',durationMs:performance.now()-at,usage:result.usage,usageComplete:completeUsage(result.usage)});
        calls.push(result);
      }catch(error){
        const usage=error instanceof OpenClawError?error.usage:undefined;
        attempts.push({phase,mode,status:'failed',durationMs:performance.now()-at,usage,usageComplete:completeUsage(usage),error:safeError(error)});
        throw error;
      }
    };
    const accounting=()=>({jev:tokenUsage((reflection?.diagnostics??[]).filter(d=>d.provider==='jev'&&d.status!=='skipped')),role:tokenUsage(attempts)});
    try{
      try{await callRole(`initial_${c.reflection.mode}`);}catch(error){if(c.reflection.mode!=='shallow')throw error;failedShallow=true;c.reflection={mode:'deep'};await callRole('shallow_failure_fallback');}
      if(calls.at(-1)!.turn.psychology.deepen){c.reflection={mode:'deep'};await callRole('role_requested_deepen');}
      return {valid:true,totalMs:performance.now()-started,roleMs:performance.now()-roleStarted,reflection,failedShallow,attempts,
        calls:calls.map(r=>({turn:r.turn,usage:r.usage})),tokenUsage:accounting()};
    }catch(error){return {valid:false,totalMs:performance.now()-started,roleMs:performance.now()-roleStarted,reflection,failedShallow,attempts,
      calls:calls.map(r=>({turn:r.turn,usage:r.usage})),tokenUsage:accounting(),error:safeError(error)};}
  };
  try{
    for(const scene of scenes){const started=performance.now(),reflection=await route(make(scene));routes.push({name:scene.name,expected:scene.expected,...reflection,totalMs:performance.now()-started});persist();console.log(JSON.stringify({case:scene.name,expected:scene.expected,route:reflection.route,reason:reflection.reason,ms:Math.round(performance.now()-started)}));if(['auth','not_configured','invalid_request'].includes(reflection.reason))throw new JevError('invalid_request');}
    if(!args.includes('--routes-only'))for(let i=0;i<3;i++){
      const scene=scenes[i],kinds:Array<'baseline'|'direct'|'preferred'>=['baseline','direct','preferred'];
      const order=[...kinds.slice(i),...kinds.slice(0,i)],row:any={scene:scene.name,order};
      for(const kind of order){row[kind]=await runRole(make(scene),kind);console.log(JSON.stringify({pair:i+1,path:kind,valid:row[kind].valid,route:row[kind].reflection?.route,reason:row[kind].reflection?.reason,ms:Math.round(row[kind].totalMs)}));}
      pairs.push(row);persist();
    }
  }finally{client.close();persist();rmSync(root,{recursive:true,force:true});}
  console.log(JSON.stringify({report:reportPath,reviewRequired:true}));
}
main().catch(error=>{console.error(JSON.stringify({verified:false,reason:judgmentError(error)}));process.exitCode=1;});
