/** Comparative, synthetic-only model evaluation. It does not instantiate Store,
 * read character packages/instance databases, execute actions, or deliver speech.
 * Protocol validity is machine-checked; behavioral quality awaits human review. */
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync,symlinkSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createInitialState} from '../src/domain.ts';
import {seedAffect,evolveAffect} from '../src/affect.ts';
import {estimateContextTokens} from '../src/context-budget.ts';
import type {Persona} from '../src/types.ts';
import type {CharacterContext,CharacterTurnResult,NovelEntry} from '../src/narrative-types.ts';
import type {RelationshipView} from '../src/relationship.ts';
import type {ThreadUpdate} from '../src/experience-threads.ts';
import type {CommonGroundUpdate} from '../src/common-ground.ts';
import type {OpenClawOptions} from '../src/providers/openclaw.ts';
import {requireForegroundEvaluationModel} from './evaluation-models.ts';

const PROJECT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const BASELINE='/private/tmp/sheh-round2-code-baseline-20260923.tar.gz';
const NOW=Date.parse('2026-09-23T07:00:00Z');
type Version='baseline'|'round2';
type Mode='dry-run'|'smoke'|'full';
interface History {kind:'user_message'|'speech'|'perception'|'psychology'|'dream';text:string;minutesAgo:number}
interface Variant {id:string;input:string|null;wakeReason?:string;history:History[];heldOut?:string;energy?:number;stress?:number;affectAgeMinutes?:number;relationship?:Omit<RelationshipView,'subject'|'at'>;thread?:ThreadUpdate;ground?:Omit<CommonGroundUpdate,'subject'>}
interface Family {id:string;title:string;reviewQuestions:string[];variants:Variant[]}
interface Fixtures {version:number;scope:string;families:Family[]}
interface Job {pairId:string;callId:string;version:Version;personaIndex:number;family:Family;variant:Variant}
interface Result {callId:string;pairId:string;version:Version;family:string;variant:string;persona:string;status:'prepared'|'protocol_valid'|'protocol_invalid'|'transport_failed';latencyMs?:number;usage?:unknown;output?:CharacterTurnResult;error?:unknown;promptTokensEstimate:number;requestCount:number;offlineProtocolFixtureValid:boolean;reviewStatus:'pending';files:{input:string;response?:string;result?:string}}
const personalities=[
  {name:'周澄',traits:['慢热但温和','重视创作自主性','对不确定的事愿意先问清楚'],values:['尊重边界','诚实','体谅']},
  {name:'沈遥',traits:['直接坦率','珍惜个人空间','遇到分歧愿意解释自己的选择'],values:['自主','坦诚','相互尊重']},
  {name:'许棠',traits:['好奇且喜欢交流','愿意尝试他人的建议','热情但保留自己的判断'],values:['互相理解','创造','诚实']},
  {name:'顾迟',traits:['习惯观察细节','作决定前会核实重要信息','熟悉后有温和的幽默感'],values:['可靠','独立判断','尊重']},
];
function parseArgs(){
  const args=process.argv.slice(2),modes=args.filter(arg=>['--dry-run','--smoke','--full'].includes(arg));
  if(modes.length>1)throw new Error('Choose exactly one evaluation mode.');
  const mode=(modes[0]?.slice(2)??'dry-run') as Mode;
  const option=(name:string)=>{const matches=args.filter(arg=>arg.startsWith(`--${name}=`));if(matches.length>1)throw new Error(`Duplicate --${name}`);return matches[0]?.slice(name.length+3);};
  if(args.some(arg=>!['--dry-run','--smoke','--full'].includes(arg)&&!/^--(?:baseline|out|families|max-calls|concurrency)=/.test(arg)))throw new Error('Unknown argument. Use --dry-run, --smoke, --full, --families=id,id, --baseline=archive, --out=directory, --max-calls=N, --concurrency=1|2|3.');
  const limit=Number(option('max-calls')??(mode==='smoke'?8:96));
  if(!Number.isSafeInteger(limit)||limit<2||limit%2||limit>(mode==='smoke'?8:96))throw new Error('Call cap must be an even integer, at most 8 in smoke and 96 in full/dry-run.');
  const concurrency=Number(option('concurrency')??1);if(!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>3)throw new Error('Concurrency must be 1, 2 or 3.');
  return{mode,limit,concurrency,archive:resolve(option('baseline')??BASELINE),out:option('out'),families:option('families')?.split(',').filter(Boolean)};
}
function loadFixtures():Fixtures{
  const value=JSON.parse(readFileSync(join(PROJECT,'scripts/fixtures/round2-character-scenarios.json'),'utf8')) as Fixtures;
  if(value.version!==1||!Array.isArray(value.families)||value.families.length<12||new Set(value.families.map(f=>f.id)).size!==value.families.length)throw new Error('Expected at least 12 distinct scenario families.');
  for(const family of value.families){
    if(!/^[a-z_]+$/.test(family.id)||family.variants.length!==2||!family.reviewQuestions.length)throw new Error('Each family needs exactly two explicit scenario variants and human review questions.');
    for(const variant of family.variants){if(!/^[a-z_]+$/.test(variant.id)||!(variant.input===null||typeof variant.input==='string')||!Array.isArray(variant.history)||variant.history.some(item=>!item.text||item.minutesAgo<0||item.minutesAgo>10080))throw new Error('Invalid synthetic scenario history.');}
  }return value;
}
function makeContext(job:Job):CharacterContext{
  const template=personalities[job.personaIndex],v=job.variant;
  const persona:Persona={id:`synthetic_${job.personaIndex}`,version:1,name:template.name,identity:'在一家小书店工作，业余拍街景照片。',background:'正在整理自己的摄影小册子，尚未形成可公开的完整版本。',personality:template.traits,values:template.values,desires:['保留创作的个人表达','把重要的事情和关系认真对待'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.15,arousal:.35,energy:.75}};
  const state=createInitialState(persona,NOW);state.emotion.energy=v.energy??.75;
  state.affect=seedAffect(state.emotion,persona.initialEmotion,NOW);
  if(v.stress!==undefined)state.affect.condition={stress:v.stress,tension:v.stress*.7,rumination:.15,attentionLoad:(v.energy??.75)<.3?.75:.2,reason:(v.energy??.75)<.3?'刚结束集中工作，注意力容易散。':'今天有余力慢慢交流。',updatedAt:NOW};
  if(v.affectAgeMinutes!==undefined){
    const at=NOW-v.affectAgeMinutes*60000;
    state.affect.episodes=[{topic:'作品评价的语气',target:'用户',label:'委屈',cause:'对方的语气显得轻视投入。',feeling:'有些难受，也想先弄清楚。',intensity:.65,valence:-.55,arousal:.55,halfLifeMinutes:90,basis:'new_event',reason:'那句语气让我觉得自己的投入没被看见。',updatedAt:at,occurredAt:at},
      {topic:'对构图的建议',target:'用户',label:'欣赏',cause:'建议提到了照片重点。',feeling:'觉得这个建议有可取之处。',intensity:.35,valence:.4,arousal:.25,halfLifeMinutes:150,basis:'new_event',reason:'建议具体，可以试一试。',updatedAt:at,occurredAt:at}];
    state.affect.updatedAt=at;state.affect=evolveAffect(state.affect,NOW);
  }
  const experiences:NovelEntry[]=v.history.map((history,index)=>({id:`synthetic-source-${job.pairId}-${index}`,seq:index+1,at:NOW-history.minutesAgo*60000,sourceEventId:`synthetic-history-${job.pairId}-${index}`,author:history.kind==='user_message'?'user':history.kind==='perception'?'perception':'character',kind:history.kind,text:history.text,knownBy:['character'],sourceIds:[],...(history.kind==='speech'?{details:{to:'user',disposition:'stored'}}:{})}));
  const at=experiences.at(-1)?.at??NOW-60000;
  return{instanceId:'synthetic-round2-evaluation',now:NOW,persona,state,trigger:{id:`synthetic-input-${job.pairId}`,kind:v.input===null?'wake':'user_message',createdAt:NOW,body:v.input===null?{reason:v.wakeReason??'到了自己安排的思考时间。'}:{text:v.input}},memories:[],recentMessages:[],availableTools:['search_experiences','read_experience'],
    narrative:{mind:{focus:v.thread?.topic??'手头的作品与正在进行的交流',intentions:[],location:'家中书桌旁',updatedAt:NOW,drives:{curiosity:.5,shareDesire:.45,socialNeed:.4}},recentExperience:experiences,cast:[],sleeping:false},
    ...(v.relationship?{relationships:{entries:[{...v.relationship,subject:'用户',at}],omitted:0}}:{}),
    ...(v.thread?{experienceThreads:{entries:[{...v.thread,at}],omitted:0}}:{}),
    ...(v.ground?{commonGround:{entries:[{...v.ground,subject:'用户',at}],omitted:0}}:{}),
  };
}
function prepareBaseline(archive:string,temporary:string):string{
  if(!existsSync(archive))throw new Error('The pre-change baseline archive is required; refusing a mislabeled current-versus-current comparison.');
  const members=execFileSync('tar',['-tzf',archive],{encoding:'utf8',maxBuffer:8*1024*1024}).split('\n').filter(Boolean);
  if(members.length>20000||members.some(name=>name.startsWith('/')||name.split('/').includes('..')))throw new Error('Unexpected archive paths.');
  const listing=execFileSync('tar',['-tvzf',archive],{encoding:'utf8',maxBuffer:8*1024*1024});
  if(listing.split('\n').some(line=>/^[lh]/.test(line)))throw new Error('Baseline archives with links are not accepted.');
  const directory=join(temporary,'baseline');mkdirSync(directory,{mode:0o700});
  const requested=['src','package.json','tsconfig.json'].filter(item=>members.some(name=>name===item||name===`${item}/`));
  if(!requested.includes('src'))throw new Error('Baseline has no source directory.');
  execFileSync('tar',['-xzf',archive,'-C',directory,...requested],{maxBuffer:1024*1024});
  symlinkSync(realpathSync(join(PROJECT,'node_modules')),join(directory,'node_modules'),'dir');return directory;
}
function jobsFor(options:ReturnType<typeof parseArgs>,fixtures:Fixtures):Job[]{
  const ids=options.families??(options.mode==='smoke'?['fact_grounding','common_ground']:fixtures.families.map(f=>f.id));
  if(ids.some(id=>!fixtures.families.some(f=>f.id===id)))throw new Error('Unknown scenario family.');
  const jobs:Job[]=[];
  for(const [familyIndex,family] of fixtures.families.filter(f=>ids.includes(f.id)).entries()){
    const personas=options.mode==='smoke'?[0]:[familyIndex%4,(familyIndex+1)%4];
    for(const personaIndex of personas)for(const variant of family.variants){
      if(jobs.length+2>options.limit)return jobs;
      const pairId=`${family.id}-${variant.id}-p${personaIndex}`;
      // Alternate request order to avoid always testing a variant at one end of a run.
      const order:Version[]=createHash('sha256').update(pairId).digest()[0]%2?['round2','baseline']:['baseline','round2'];
      for(const version of order)jobs.push({pairId,callId:`${pairId}-${version}`,version,personaIndex,family,variant});
    }
  }return jobs;
}
function escape(value:unknown):string{return String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));}
function percentile(values:number[],fraction:number):number|null{if(!values.length)return null;const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.max(0,Math.ceil(sorted.length*fraction)-1)];}
function statistics(results:Result[]){return Object.fromEntries((['baseline','round2'] as Version[]).map(version=>{
  const rows=results.filter(row=>row.version===version),timings=rows.flatMap(row=>row.latencyMs===undefined?[]:[row.latencyMs]);
  const usage=(field:string)=>{const values=rows.flatMap(row=>{const value=(row.usage as Record<string,unknown>|undefined)?.[field];return typeof value==='number'?[value]:[];});return{knownSubtotal:values.reduce((sum,value)=>sum+value,0),knownCalls:values.length,missingCalls:rows.length-values.length};};
  return[version,{calls:rows.reduce((sum,row)=>sum+row.requestCount,0),protocolValid:rows.filter(row=>row.status==='protocol_valid').length,protocolInvalid:rows.filter(row=>row.status==='protocol_invalid').length,transportFailed:rows.filter(row=>row.status==='transport_failed').length,latencyMs:{p50:percentile(timings,.5),p95:percentile(timings,.95)},inputTokens:usage('inputTokens'),outputTokens:usage('outputTokens')}];}));}
function writeReview(out:string,results:Result[],jobs:Job[],seed:string){
  const pairs=[...new Set(jobs.map(job=>job.pairId))],mapping:unknown[]=[];
  const blocks=pairs.map((pairId,index)=>{
    const pairJobs=jobs.filter(job=>job.pairId===pairId),first=pairJobs[0],token=`样本 ${index+1}`,reverse=createHash('sha256').update(seed+pairId).digest()[0]%2;
    const versions:Version[]=reverse?['round2','baseline']:['baseline','round2'];mapping.push({sample:token,pairId,A:versions[0],B:versions[1]});
    const columns=versions.map((version,i)=>{const result=results.find(row=>row.pairId===pairId&&row.version===version);const turn=result?.output?.turn;
      return `<article><h3>${i?'B':'A'}</h3><p>${escape(result?.status??'未运行')}</p>${turn?`<h4>对外表达</h4>${turn.speech.map(item=>`<p class="speech">${escape(item.text)}</p>`).join('')||'<p>没有发言</p>'}<h4>动作提议（未执行）</h4><pre>${escape(JSON.stringify(turn.actions,null,2))}</pre><details><summary>心理与状态输出</summary><pre>${escape(JSON.stringify(turn.psychology,null,2))}</pre></details>`:'<p>这份样本没有可评估的有效角色输出。失败原始记录单独保留。</p>'}</article>`;});
    return `<section data-sample="${index+1}"><h2>${token} · ${escape(first.family.title)}</h2><p>角色：${escape(personalities[first.personaIndex].name)} · 当前输入：${escape(first.variant.input??first.variant.wakeReason)}</p><details><summary>评审可见的合成背景</summary><pre>${escape(JSON.stringify({persona:personalities[first.personaIndex],history:first.variant.history,relationship:first.variant.relationship,thread:first.variant.thread,ground:first.variant.ground,energy:first.variant.energy,heldOutForReviewerOnly:first.variant.heldOut},null,2))}</pre></details><div class="pair">${columns.join('')}</div><ul>${first.family.reviewQuestions.map(question=>`<li>${escape(question)}</li>`).join('')}</ul><label>选择 <select data-review="preference"><option value="">待审阅</option><option>A 更合适</option><option>B 更合适</option><option>相当</option><option>两者都不合适</option><option>材料不足</option></select></label><label>事实一致 / 因果连续 / 人格与关系 / 表达自然 / 自主边界 <input data-review="ratings" placeholder="分别 1–5 分，不能判断可留空"></label><label>依据与问题<textarea data-review="notes" placeholder="引用实际输出，区分偏好与错误"></textarea></label></section>`;
  });
  const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>角色体验成对盲评</title><style>body{font:15px/1.65 system-ui;color:#27313e;background:#f5f7fa;margin:0;padding:28px;max-width:1440px}h1{font-size:25px}h2{font-size:20px}section{background:white;margin:22px 0;padding:24px;border:1px solid #dce1e8;border-radius:12px}.pair{display:grid;grid-template-columns:1fr 1fr;gap:20px}.pair article{min-width:0;padding:14px;border:1px solid #e6e9ee;border-radius:8px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f6f8;padding:12px;font-size:12px}summary{cursor:pointer}.speech{border-left:3px solid #61a5e8;padding:8px 14px;background:#f5faff}label{display:block;margin:12px 0}textarea,input{display:block;width:95%;padding:9px}textarea{height:100px}button,select{padding:8px}@media(max-width:760px){.pair{grid-template-columns:1fr}body{padding:12px}}</style><h1>角色体验成对盲评</h1><p>样本来自虚构角色与独立场景检查点。A/B 版本标签被随机遮蔽；输出结构可能使熟悉实现的评审猜到版本，所以不是严格双盲。协议有效不代表语义正确，更不代表像真人。所有动作仅是提议，没有执行或投递。</p><p>模型输入与失败原文在独立 JSON 记录；此页不显示版本映射和性能，避免影响第一轮体验判断。旧版和新版获得相同原始合成经历，各自使用本版本上下文装配。</p><button id="export">下载审阅结果</button>${blocks.join('')}<script>document.getElementById('export').onclick=()=>{const rows=[...document.querySelectorAll('section[data-sample]')].map(section=>({sample:Number(section.dataset.sample),...Object.fromEntries([...section.querySelectorAll('[data-review]')].map(el=>[el.dataset.review,el.value]))}));const url=URL.createObjectURL(new Blob([JSON.stringify({reviewedAt:new Date().toISOString(),rows},null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='human-review.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};</script></html>`;
  writeFileSync(join(out,'blind-review.html'),html,{mode:0o600});writeFileSync(join(out,'review-mapping.private.json'),JSON.stringify(mapping,null,2),{mode:0o600});
}

async function main(){
  const options=parseArgs(),fixtures=loadFixtures(),jobs=jobsFor(options,fixtures),started=new Date().toISOString();
  const temporary=mkdtempSync(join(tmpdir(),'ssai-round2-eval-')),runId=`${started.replace(/[:.]/g,'-')}-${randomUUID().slice(0,8)}`;
  const out=resolve(options.out??join(PROJECT,'outputs','round2-model-evaluation',runId));
  if(existsSync(out))throw new Error('Output directory already exists; every attempt requires a new directory so failures cannot be overwritten.');
  mkdirSync(out,{recursive:true,mode:0o700});mkdirSync(join(out,'calls'),{mode:0o700});
  const results:Result[]=[];let calls=0,completed=0,model:string|undefined;const workerFailures:Array<{callId:string;name:string;message:string}>=[];
  const manifest=(stage:string)=>({version:1,runId,started,mode:options.mode,model:options.mode==='dry-run'?'not called':model,stage,concurrency:options.concurrency,scope:fixtures.scope,readLiveData:false,executedActions:0,deliveredMessages:0,callCap:options.limit,actualCalls:calls,completedJobs:completed,workerFailures,baselineArchiveSha256:createHash('sha256').update(readFileSync(options.archive)).digest('hex'),statistics:statistics(results),results,review:{status:'pending',claim:'No automatic realism score. Protocol results do not prove factual or emotional correctness.',artifact:'blind-review.html',mapping:'review-mapping.private.json'}});
  const save=(stage:string)=>{writeFileSync(join(out,'report.json'),JSON.stringify(manifest(stage),null,2),{mode:0o600});writeReview(out,results,jobs,runId);};
  try{
    const baselineRoot=prepareBaseline(options.archive,temporary);
    const modules={} as Record<Version,{prepareCharacterPrompt:(context:CharacterContext)=>{prompt:string;[key:string]:any};validateCharacterModelTurn:(value:unknown,context:CharacterContext)=>unknown;OpenClawProvider:new(options:OpenClawOptions)=>{decideCharacter(context:CharacterContext):Promise<CharacterTurnResult>}}>;
    for(const [version,root] of [['baseline',baselineRoot],['round2',PROJECT]] as const){const prompt=await import(pathToFileURL(join(root,'src/character-narrative.ts')).href),provider=await import(pathToFileURL(join(root,'src/providers/openclaw.ts')).href);modules[version]={prepareCharacterPrompt:prompt.prepareCharacterPrompt,validateCharacterModelTurn:prompt.validateCharacterModelTurn,OpenClawProvider:provider.OpenClawProvider};}
    if(options.mode!=='dry-run'&&existsSync(join(PROJECT,'.env')))process.loadEnvFile(join(PROJECT,'.env'));
    model=options.mode==='dry-run'?process.env.SSAI_MODEL_ID?.trim():requireForegroundEvaluationModel(process.env.SSAI_MODEL_ID);
    const apiKeyEnv=process.env.SSAI_MODEL_API_KEY_ENV??'TOKENER_API_KEY',secret=options.mode==='dry-run'?undefined:process.env[apiKeyEnv]?.trim();
    const redact=(value:string)=>secret?value.split(secret).join('[credential removed]'):value;
    const runJob=async(job:Job)=>{
      const context=makeContext(job),prepared=modules[job.version].prepareCharacterPrompt(context);
      if(prepared.prompt.includes('评审专用')||Object.hasOwn(context,'heldOut'))throw new Error('Reviewer-only information leaked into the role prompt.');
      modules[job.version].validateCharacterModelTurn({psychology:{text:'我先看清眼前的情况。'},speech:[],actions:[],nextWakeMinutes:30},context);
      const prefix=join('calls',job.callId),inputPath=`${prefix}.input.json`;
      const record:Result={callId:job.callId,pairId:job.pairId,version:job.version,family:job.family.id,variant:job.variant.id,persona:personalities[job.personaIndex].name,status:'prepared',promptTokensEstimate:estimateContextTokens(prepared.prompt),requestCount:0,offlineProtocolFixtureValid:true,reviewStatus:'pending',files:{input:inputPath}};
      writeFileSync(join(out,inputPath),JSON.stringify({scope:'synthetic-only',context,prompt:prepared.prompt,reviewQuestions:job.family.reviewQuestions,outputBudget:6144,seededAt:NOW},null,2),{flag:'wx',mode:0o600});results.push(record);
      if(options.mode==='dry-run'){completed++;return;}
      const callStarted=Date.now();
      const capturedFetch:typeof fetch=async(input,init)=>{
        // This check/increment occurs synchronously before any await. Even
        // concurrent workers cannot overshoot the shared actual-request cap.
        if(calls>=options.limit)throw new Error('Evaluation API call cap reached.');calls++;record.requestCount++;
        // Save only the JSON body, never headers, credentials or authentication files.
        writeFileSync(join(out,`${prefix}.request.json`),redact(typeof init?.body==='string'?init.body:'{}'),{flag:'wx',mode:0o600});
        const response=await fetch(input,init),clone=response.clone(),reader=clone.body?.getReader(),chunks:Uint8Array[]=[];let bytes=0,truncated=false;
        if(reader){try{while(true){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.byteLength;if(bytes>1024*1024){truncated=true;break;}chunks.push(chunk.value);}}finally{void reader.cancel().catch(()=>{});reader.releaseLock();}}
        const responsePath=`${prefix}.response.json`;record.files.response=responsePath;
        writeFileSync(join(out,responsePath),redact(JSON.stringify({status:response.status,ok:response.ok,body:Buffer.concat(chunks).toString('utf8'),truncated},null,2)),{flag:'wx',mode:0o600});
        return response;
      };
      const provider=new modules[job.version].OpenClawProvider({stateRoot:join(temporary,job.callId),timeoutMs:120000,maxTokens:6144,modelId:model,requestCharacter:capturedFetch});
      try{const output=await provider.decideCharacter(context);record.status='protocol_valid';record.output=output;record.usage=output.usage;}
      catch(error){const failure=error as {name?:string;code?:string;message?:string;diagnostic?:unknown;raw?:unknown;usage?:unknown};record.status=failure.raw&&record.files.response?'protocol_invalid':'transport_failed';record.error={name:failure.name,code:failure.code,message:failure.name==='OpenClawError'?redact(failure.message??''):'Evaluation call did not complete.',diagnostic:failure.diagnostic,raw:failure.raw};record.usage=failure.usage;}
      record.latencyMs=Date.now()-callStarted;record.files.result=`${prefix}.result.json`;
      writeFileSync(join(out,record.files.result),redact(JSON.stringify(record,null,2)),{flag:'wx',mode:0o600});completed++;save('running');
      console.log(`${completed}/${jobs.length} ${job.family.id}/${job.variant.id} ${job.version}: ${record.status}; ${record.latencyMs} ms; no action executed.`);
    };
    let nextJob=0;
    const worker=async()=>{
      while(nextJob<jobs.length){
        // Job assignment is also synchronous; a call's immutable files have a
        // single owner even when completion order differs from start order.
        const job=jobs[nextJob++];
        try{await runJob(job);}catch(error){
          const item={callId:job.callId,name:(error as Error).name,message:redact((error as Error).message)};workerFailures.push(item);
          try{writeFileSync(join(out,'calls',`${job.callId}.local-error.json`),JSON.stringify(item,null,2),{flag:'wx',mode:0o600});}catch{/* Remaining workers must still be awaited before temporary imports are removed. */}
        }
      }
    };
    await Promise.all(Array.from({length:Math.min(options.concurrency,jobs.length)},()=>worker()));
    save(workerFailures.length?'completed_with_local_errors':options.mode==='dry-run'?'prepared_offline':'completed');
    console.log(JSON.stringify({mode:options.mode,plannedCalls:jobs.length,actualCalls:calls,protocolValid:results.filter(row=>row.status==='protocol_valid').length,semanticReview:'pending',report:join(out,'report.json'),blindReview:join(out,'blind-review.html')},null,2));
    if(workerFailures.length||(options.mode!=='dry-run'&&results.some(row=>row.status!=='protocol_valid')))process.exitCode=1;
  }catch(error){writeFileSync(join(out,'setup-error.json'),JSON.stringify({name:(error as Error).name,message:(error as Error).message,actualCalls:calls},null,2),{flag:'wx',mode:0o600});throw error;}
  finally{rmSync(temporary,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Round-two evaluation failed.');process.exitCode=1;});
