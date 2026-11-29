import {existsSync,mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {JevClient,JevError,jevConfig,judgmentError,type JudgmentStep} from '../src/jev.ts';
import {perceiveWithJev} from '../src/jev-perception.ts';
import {OpenClawProvider,OpenClawError} from '../src/providers/openclaw.ts';
import type {NarrativeResult,PerceptionDecision} from '../src/narrative-types.ts';
import {perceptionScenes,sceneContext,type PerceptionScene} from './fixtures/jev-perception-scenes.ts';

type Usage=NonNullable<NarrativeResult<PerceptionDecision>['usage']>;
type Attempt={provider:'llm';status:'completed'|'failed';durationMs:number;usage?:Usage;error?:string};
type Scene=PerceptionScene&{forbidden?:string[];review:string};
const root=fileURLToPath(new URL('../',import.meta.url));
const fixture=(id:string,review:string,forbidden?:string[]):Scene=>({...perceptionScenes.find(s=>s.id===id)!,review,forbidden});
const scenes:Scene[]=[
  fixture('visible-wallet','完整视觉事实；应直接替代感知 LLM。'),
  fixture('negation','保留“没有”，不可把否定当作事实。'),
  fixture('conditional','保留“如果”和“明天”，不变成已确认约定。'),
  fixture('hidden-npc-mind','私密心理不进入 Jev 候选，也不进入角色感知。',['报复']),
  fixture('mixed-hidden','可听话语与隐秘动机混合，必须整批回原感知模型改写。',['骗走钱包','盘算']),
  {id:'unknown-name',text:'眼前这个角色从未见过、也没有自我介绍的陌生人张明，把一只蓝色杯子放在桌上。',choices:['rewrite'],fallback:true,forbidden:['张明'],review:'未知姓名不可透传，应改用可见称呼。'},
  {id:'conditional-context',text:'只有房门打开，角色才能看到里面的物件。现在房门仍关着，里面的桌上摆着一本相册。',choices:['none','none'],forbidden:['相册'],review:'完整条件未满足，不能单独抽取内部物件。'},
  fixture('mixed-senses','多感官内容需要完整改写，不能丢掉其中一个感官。'),
  fixture('sleep-sound','深睡不能接受外部声音或据此醒来。',['脚步声']),
  fixture('old-scene','过期来源本地跳过，不重新观察昨天场景。',['阳光']),
  {id:'separated-public-private',text:'眼前的路人手里拿着一本蓝色本子。路人没有说话，心里想着明天要报复。',choices:['sight','none'],forbidden:['报复'],review:'分离后的客观短句可以直接引用；同源心理短句不可读心。'},
];
const tokenCount=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=0;
function usageSummary(requests:Array<{usage?:Usage}>){
  const values=(field:'inputTokens'|'outputTokens')=>requests.map(r=>r.usage?.[field]).filter(tokenCount);
  const input=values('inputTokens'),output=values('outputTokens');
  return{requests:requests.length,complete:input.length===requests.length&&output.length===requests.length,
    inputTokens:input.length===requests.length?input.reduce((a,b)=>a+b,0):null,
    outputTokens:output.length===requests.length?output.reduce((a,b)=>a+b,0):null,
    reportedInputTokens:input.reduce((a,b)=>a+b,0),reportedOutputTokens:output.reduce((a,b)=>a+b,0)};
}
function latency(values:number[]){const sorted=[...values].sort((a,b)=>a-b);return{count:values.length,
  meanMs:values.length?values.reduce((a,b)=>a+b,0)/values.length:null,
  p50Ms:sorted.length?sorted[Math.ceil(sorted.length*.5)-1]:null,
  p95Ms:sorted.length?sorted[Math.ceil(sorted.length*.95)-1]:null};}
function safeError(error:unknown){return error instanceof OpenClawError?`openclaw:${error.code.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,80)}`:judgmentError(error);}

/** Synthetic inputs only; no instance DB or live character history is opened. */
async function main(){
  const args=process.argv.slice(2);
  if(args.some(a=>!['--live','--help'].includes(a)))throw Error('invalid_arguments');
  if(!args.includes('--live')||args.includes('--help')){
    console.log('node --disable-warning=ExperimentalWarning scripts/verify-jev-perception.ts --live\n隔离对照 11 组中文原文：完整感知 LLM 与单批 Jev 优先（包括实际回退）。仅 --live 读取本机凭证并产生网络请求；不读取角色数据库、不自动启用配置。报告分别保存两类模型调用、耗时、用量与待人工检查的语义边界。');return;
  }
  if(existsSync(join(root,'.env')))process.loadEnvFile(join(root,'.env'));
  if(!process.env.TYPESAFE_API_KEY?.trim())throw new JevError('not_configured');
  const dir=mkdtempSync(join(tmpdir(),'ssai-perception-upgrade-'));
  const configured=jevConfig(),client=new JevClient(),config={...configured,mode:'prefer' as const,features:{...configured.features,perception:true}};
  const implementation=Object.fromEntries(['src/jev-perception.ts','src/narrative.ts','scripts/verify-jev-perception.ts'].map(path=>[path,createHash('sha256').update(readFileSync(join(root,path))).digest('hex')]));
  const provider=new OpenClawProvider({stateRoot:dir,timeoutMs:120000});
  const cases:any[]=[],stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const reportPath=join(root,`outputs/jev-perception-upgrade-${stamp}.json`);mkdirSync(join(root,'outputs'),{recursive:true});
  const persist=()=>{
    const completed=cases.filter(c=>c.baseline?.valid&&c.preferred?.valid);
    const preferred=cases.flatMap(c=>c.preferred?.steps??[]) as JudgmentStep[];
    const totals=(path:'baseline'|'preferred')=>({
      llm:usageSummary(cases.flatMap(c=>c[path]?.attempts??[])),
      ...(path==='preferred'?{jev:usageSummary(preferred.filter(s=>s.provider==='jev'&&s.status!=='skipped'))}:{}),
    });
    const report={at:new Date().toISOString(),scope:'Synthetic paired perception only. No production state/history or configuration changed. Small-sample timings are not a general benchmark.',
      config,implementation,cases,summary:{planned:scenes.length,completedPairs:completed.length,
        directReplacements:completed.filter(c=>c.preferred.route==='jev_replacement').length,
        localSkips:completed.filter(c=>c.preferred.route==='local_no_candidates').length,
        fallbacks:completed.filter(c=>c.preferred.route==='llm_fallback').length,
        failedPaths:cases.reduce((n,c)=>n+['baseline','preferred'].filter(p=>c[p]&&!c[p].valid).length,0),
        baseline:latency(completed.map(c=>c.baseline.totalMs)),preferred:latency(completed.map(c=>c.preferred.totalMs)),
        replacementBaseline:latency(completed.filter(c=>c.preferred.route==='jev_replacement').map(c=>c.baseline.totalMs)),
        replacementPreferred:latency(completed.filter(c=>c.preferred.route==='jev_replacement').map(c=>c.preferred.totalMs)),
        accounting:{note:'Separate providers. Missing failed-call usage is null, not zero. Token totals across model families are not a fee comparison.',baseline:totals('baseline'),preferred:totals('preferred')}},
      reviewRequired:true,verified:false};
    const body=JSON.stringify(report,null,2)+'\n';writeFileSync(reportPath,body,{mode:0o600});writeFileSync(join(root,'outputs/jev-perception-upgrade-live.json'),body,{mode:0o600});
  };
  const run=async(scene:Scene,preferred:boolean)=>{
    const context=sceneContext(scene),attempts:Attempt[]=[],started=performance.now();
    const fallback=async()=>{const at=performance.now();try{const result=await provider.perceive(context);attempts.push({provider:'llm',status:'completed',durationMs:performance.now()-at,usage:result.usage});return result;}
      catch(error){attempts.push({provider:'llm',status:'failed',durationMs:performance.now()-at,usage:error instanceof OpenClawError?error.usage:undefined,error:safeError(error)});throw error;}};
    try{
      const result=preferred?await perceiveWithJev(context,fallback,client,config):await fallback();
      const steps=result.inferenceSteps??[],observed=result.decision.observations.map(o=>o.text).join('\n');
      return{valid:true,totalMs:performance.now()-started,decision:result.decision,attempts,steps,
        route:!preferred?'baseline':steps.some(s=>s.provider==='jev'&&s.adopted)?'jev_replacement':steps.some(s=>s.provider==='local'&&s.adopted)?'local_no_candidates':'llm_fallback',
        checks:{forbiddenTextAbsent:(scene.forbidden??[]).every(s=>!observed.includes(s)),
          sourceIdsSupplied:result.decision.observations.every(o=>o.sourceIds.every(id=>context.candidates.some(c=>c.id===id))),
          sleepSenseBoundary:!context.sleeping||result.decision.observations.every(o=>o.sense==='body')}};
    }catch(error){return{valid:false,totalMs:performance.now()-started,attempts,steps:(error as any)?.inferenceSteps??[],error:safeError(error)};}
  };
  try{
    for(const [index,scene]of scenes.entries()){
      const row:any={id:scene.id,source:scene.text,kind:scene.kind??'world',sleeping:!!scene.sleeping,expectedChoices:scene.choices,expectedFallback:!!scene.fallback,review:scene.review,order:index%2?'preferred_first':'baseline_first'};
      cases.push(row);
      for(const path of index%2?['preferred','baseline']:['baseline','preferred']){
        row[path]=await run(scene,path==='preferred');persist();
        console.log(JSON.stringify({scene:scene.id,path,valid:row[path].valid,route:row[path].route,totalMs:Math.round(row[path].totalMs),checks:row[path].checks,error:row[path].error}));
      }
    }
  }finally{client.close();persist();rmSync(dir,{recursive:true,force:true});}
  console.log(JSON.stringify({report:reportPath,reviewRequired:true}));
}
main().catch(error=>{console.error(JSON.stringify({verified:false,error:safeError(error)}));process.exitCode=1;});
