import {existsSync,mkdtempSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {JevClient,jevConfig,judgmentError} from '../src/jev.ts';
import {perceiveWithJev} from '../src/jev-perception.ts';
import {OpenClawProvider} from '../src/providers/openclaw.ts';
import {perceptionScenes,sceneContext} from './fixtures/jev-perception-scenes.ts';
const root=fileURLToPath(new URL('../',import.meta.url));
/** Sequential real paired requests on synthetic fixtures only. Never opens a role database. */
async function main(){
 const args=process.argv.slice(2);if(args.some(a=>!['--live','--help'].includes(a)))throw Error('invalid_arguments');
 if(args.includes('--help')||!args.includes('--live')){console.log('npm run jev:verify -- --live\n在隔离目录顺序对照 22 组中文场景：原感知 LLM vs Jev 优先（含实际降级时间）。会消耗模型额度；不操作角色数据，不自动启用。输出需人工核对原文和感知结果。');return;}
 const envPath=join(root,'.env');if(existsSync(envPath))process.loadEnvFile(envPath);
 if(!process.env.TYPESAFE_API_KEY){console.log(JSON.stringify({verified:false,reason:'missing_local_jev_key',next:'npm run jev:configure'}));process.exitCode=2;return;}
 const dir=mkdtempSync(join(tmpdir(),'ssai-jev-live-')),client=new JevClient(),config={...jevConfig(),mode:'prefer' as const};
 const llm=new OpenClawProvider({stateRoot:join(dir,'openclaw'),timeoutMs:120000});
 const cases:any[]=[];const reportPath=join(root,'outputs/jev-perception-live.json');mkdirSync(join(root,'outputs'),{recursive:true});
 const persist=()=>{const completed=cases.filter(c=>!c.error);const average=(key:string)=>completed.reduce((sum,c)=>sum+c[key],0)/Math.max(1,completed.length);const baselineMs=average('baselineMs'),preferredMs=average('preferredMs');writeFileSync(reportPath,JSON.stringify({generatedAt:new Date().toISOString(),verified:false,qualityReviewRequired:true,scope:'synthetic paired perception only; no production state',cases,summary:{completed:completed.length,total:perceptionScenes.length,awake:completed.filter(c=>!c.sleeping).length,baselineMs,preferredMs,speedup:baselineMs?1-preferredMs/baselineMs:null,speedTargetMet:completed.length===perceptionScenes.length&&preferredMs<=baselineMs*.7},remaining:['manual semantic/privacy/negation/sleep/action review','background semantic and consolidation live quality measurement before respective feature enablement']},null,2)+'\n',{mode:0o600});};
 try{for(const scene of perceptionScenes){const c=sceneContext(scene),row:any={id:scene.id,sleeping:c.sleeping,source:scene.text,expectedLabels:scene.choices,expectedFallback:!!scene.fallback};try{
   const start=performance.now();row.baseline=(await llm.perceive(c)).decision;row.baselineMs=performance.now()-start;
   const next=performance.now();const enhanced=await perceiveWithJev(c,value=>llm.perceive(value),client,config);row.preferredMs=performance.now()-next;row.enhanced=enhanced.decision;row.steps=enhanced.inferenceSteps;
  }catch(error){row.error=judgmentError(error);}cases.push(row);persist();console.log(JSON.stringify({scene:row.id,baselineMs:row.baselineMs,preferredMs:row.preferredMs,error:row.error??null}));if(row.error)break;}
 }finally{client.close();persist();}
 console.log(JSON.stringify({report:reportPath,verified:false,reason:'manual_quality_review_required'}));
}
main().catch(()=>{console.error('隔离验证未完成。请检查本机模型配置；没有输出认证信息。');process.exitCode=1;});
