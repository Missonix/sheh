/** Opt-in paid check on synthetic isolated instances. Uses the real commit,
 * scheduler and prompt path; never opens a live instance or executes tools. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { jevConfig } from '../src/jev.ts';
import { reflectionConfig } from '../src/fast-reflection.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel, commitPerception, narrativeMind } from '../src/narrative-store.ts';
import { currentConversation } from '../src/conversation.ts';
import { validateCharacterTurn, prepareCharacterPrompt } from '../src/character-narrative.ts';
import { prepareNarratorPrompt, preparePerceptionPrompt } from '../src/narrative.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import type { CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';
import { requireForegroundEvaluationModel } from './evaluation-models.ts';

if(!process.argv.includes('--live'))throw Error('Use --live [--feedback-only] [--one-correction]. Up to four calls, or five when explicitly enabling a single correction for both scenarios.');
if(existsSync('.env'))process.loadEnvFile('.env');
const modelId=requireForegroundEvaluationModel(process.env.SSAI_MODEL_ID);
const root=mkdtempSync(join(tmpdir(),'ssai-feedback-model-'));
const out=resolve('outputs/causal-feedback-evaluation',new Date().toISOString().replace(/[:.]/g,'-'));
mkdirSync(out,{recursive:true,mode:0o700});
const save=(name:string,value:unknown)=>writeFileSync(join(out,name),JSON.stringify(value,null,2)+'\n',{mode:0o600});
const feedbackOnly=process.argv.includes('--feedback-only'),repair=process.argv.includes('--one-correction'),cap=(feedbackOnly?3:4)+(repair?1:0);
const results:any[]=[],responses:number[]=[],roleAttempts=new Map<string,number>();let calls=0,label='',sequence=0,corrections=0;
const request:typeof fetch=async(url,init)=>{
  if(calls>=cap)throw Error('Request cap reached; no further calls.');calls++;
  const n=++sequence,body=JSON.parse(String(init?.body));save(`${n}-${label}.request.json`,body);
  const response=await fetch(url,init),json=await response.clone().json() as any;
  responses.push(response.status);
  save(`${n}-${label}.response.json`,{status:response.status,usage:json.usage,choices:json.choices?.map((c:any)=>({finish_reason:c.finish_reason,content:c.message?.content})),error:json.error});
  return response;
};
const model=new OpenClawProvider({stateRoot:join(root,'adapter'),modelId,maxTokens:4096,timeoutMs:90000,generationTransport:'direct',
  requestCharacter:request,requestCompletion:request,runCommand:async()=>{throw Error('Native tools prohibited in verification');}});
const kernel=new Kernel(join(root,'data'),{jevConfig:jevConfig({}),reflectionConfig:{...reflectionConfig({}),mode:'direct'}});
const personaPath=join(root,'persona.json');writeFileSync(personaPath,JSON.stringify({id:'synthetic',version:1,name:'周澄',identity:'住在海边的小城，做平面设计，业余摄影。',
  background:'有自己的设计工作和摄影兴趣，也愿意和认识的人慢慢交流。',personality:['慢热而温和','重要的事愿意问清楚'],values:['尊重边界','诚实','创作自主'],desires:['完成手边的设计'],
  timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.1,arousal:.2,energy:.8}}));
const quiet=():CharacterTurn=>({psychology:{text:'到了店门口，我想试着问问印刷事宜。'},speech:[],actions:[],nextWakeMinutes:1});
async function seed(id:string){
  await kernel.init({id,personaPath,provider:'demo',clock:'test'});const s=kernel.store(id);
  s.set('config',{...s.config,testNow:Date.parse('2026-09-24T10:45:00Z')});const at=kernel.now(s);migrateNarrative(s,at);
  s.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();s.set('next_wake_at',at+3600000);s.set('next_narrative_at',at+3600000);
  s.set('narrative_mind',{...narrativeMind(s,at),location:'青禾印务门口',focus:'确认店里是否营业',intentions:['询问印刷事宜'],updatedAt:at});
  const scene=appendNovel(s,{id:`${id}-scene`,sourceEventId:`${id}-world`,at:at-180000,author:'narrator',kind:'world',text:'门上方挂着“青禾印务”的招牌，门板挡着店内的视线。',knownBy:[],sourceIds:[]});
  commitPerception(s,{summary:'看到印务店招牌。',observations:[{text:scene.text,sense:'sight',sourceIds:[scene.id]}]},`${id}-sense`,`${id}-sense`,at-180000);
  kernel.narrativeProviders.set(id,{narrate:async()=>{throw Error('World generation held for boundary verification');},perceive:async()=>{throw Error('No synthetic perception');},
    decideCharacter:async c=>validateCharacterTurn({...quiet(),actions:[{kind:'embodied',mode:'self',text:'敲了敲门，留意里面接下来的动静。'}],conversation:{next:'wait_event',waitingFor:'world',openPoints:['留意门内的回应']}},c)});
  await kernel.dispatch('send',{id,text:'你去问问那家印务店吧。'});await kernel.tickInstance(id);
  assert.ok(currentConversation(s)?.worldWait?.anchors.length);s.set('next_narrative_at',at+3600000);
  return s;
}
function liveProvider(scenario:string):NarrativeProvider{
  const capture=async(role:string,context:any,invoke:()=>Promise<any>,prompt:string)=>{
    const key=`${scenario}-${role}`,attempt=(roleAttempts.get(key)??0)+1;roleAttempts.set(key,attempt);
    label=`${key}-attempt${attempt}`;save(`${label}.input.json`,{context,prompt});const began=Date.now();
    try{const result=await invoke();results.push({scenario,role,attempt,correctionContext:Boolean(context.previousError),status:'protocol_valid',durationMs:Date.now()-began,output:result});save(`${label}.output.json`,result);return result;}
    catch(error){results.push({scenario,role,attempt,correctionContext:Boolean(context.previousError),status:'failed',durationMs:Date.now()-began,message:error instanceof Error?error.message:String(error)});throw error;}
  };
  return {narrate:c=>capture('narrator',c,()=>model.narrate(c),prepareNarratorPrompt(c).prompt),
    perceive:c=>capture('perception',c,()=>model.perceive(c),preparePerceptionPrompt(c).prompt),
    decideCharacter:c=>capture('character',c,()=>model.decideCharacter(c),prepareCharacterPrompt(c).prompt),
    getCharacterContextConfiguration:()=>model.getCharacterContextConfiguration()};
}
try{
  if(!feedbackOnly){const a=await seed('unknown');a.set('config',{...a.config,testNow:kernel.now(a)+120000});
  kernel.narrativeProviders.set('unknown',liveProvider('unknown'));
  for(let i=0;i<3;i++)await kernel.tickInstance('unknown');assert.equal(calls,0,'clock alone cannot invoke the waiting character');
  await kernel.dispatch('send',{id:'unknown',text:'刚才敲门那边怎么样了？'});await kernel.tickInstance('unknown');
  save('unknown.commits.json',{runs:a.db.prepare('SELECT purpose,status,error FROM runs ORDER BY rowid').all(),outbox:a.messages().filter(m=>m.direction==='out'),attempts:a.db.prepare('SELECT status FROM embodied_action_outcomes').all()});
  }
  const b=await seed('feedback');b.set('next_narrative_at',kernel.now(b));kernel.narrativeProviders.set('feedback',liveProvider('feedback'));
  // One tick per stage, plus at most one explicitly enabled persisted format
  // correction. No repeated sampling of a valid semantic result.
  await kernel.tickInstance('feedback');
  const failed=b.db.prepare("SELECT e.id,e.due_at,e.status,r.status runStatus FROM events e JOIN runs r ON r.event_id=e.id WHERE r.purpose='narrator' ORDER BY r.rowid DESC LIMIT 1").get() as any;
  if(repair&&failed?.runStatus==='failed'&&failed.status==='pending'&&failed.due_at>=kernel.now(b)&&failed.due_at-kernel.now(b)<=6000){
    // Exercise the persisted, billed normal repair path once. Never resample a
    // protocol-valid semantic result, and never bypass long transport backoff.
    corrections++;b.set('config',{...b.config,testNow:failed.due_at});await kernel.tickInstance('feedback');
  }
  await kernel.tickInstance('feedback');await kernel.tickInstance('feedback');
  save('feedback.commits.json',{runs:b.db.prepare('SELECT purpose,status,error FROM runs ORDER BY rowid').all(),attempts:b.db.prepare('SELECT body FROM embodied_action_outcomes').all().map((r:any)=>JSON.parse(r.body)),
    entries:b.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all().map((r:any)=>JSON.parse(r.body))});
}finally{
  save('report.json',{calls,cap,httpResponses:responses,corrections,model:modelId,scope:'Synthetic Kernel commits and real generation pipeline. No live instance, no external tool execution, no real recipient. At most one explicitly enabled persisted short-delay narrator correction; no semantic resampling. Seed role attempt is authored, subsequent calls real.',results,semanticReview:'pending'});
  kernel.close();rmSync(root,{recursive:true,force:true});console.log(JSON.stringify({calls,report:join(out,'report.json')}));
}
