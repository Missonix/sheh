/** Opt-in live acceptance of the complete browsing loop. Synthetic persona and
 * history, isolated SQLite, real model + public read-only tools. No QQ binding,
 * real inbox, background workers or administrator-generated role messages. */
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {Kernel} from '../src/kernel.ts';
import {OpenClawProvider} from '../src/providers/openclaw.ts';
import {fetchModelCompletion} from '../src/providers/model-fetch.ts';
import {reflectionConfig} from '../src/fast-reflection.ts';
import {jevConfig} from '../src/jev.ts';
import {migrateNarrative} from '../src/narrative-runtime.ts';
import {appendNovel} from '../src/narrative-store.ts';
import {ensureOnlineBrowsing,queueOnlineBrowsing,onlineBrowsingAudit} from '../src/online-browsing.ts';
import type {Persona} from '../src/types.ts';

async function main(){
 if(!process.argv.includes('--live')){console.log('Use --live for bounded real model calls and public browsing in an isolated synthetic instance.');return;}
 process.loadEnvFile('.env');
 const dir=resolve('outputs',`online-browsing-kernel-${new Date().toISOString().replaceAll(':','-')}`);
 mkdirSync(dir,{recursive:true,mode:0o700});
 const root=mkdtempSync(join(dir,'isolated-'));
 const kernel=new Kernel(root,{reflectionConfig:reflectionConfig({SSAI_REFLECTION_MODE:'direct'}),jevConfig:jevConfig({SSAI_JEV_MODE:'off'})});
 const persona:Persona={id:'reading-probe',version:1,name:'小宁',identity:'二十六岁，在书店做陈列',background:'喜欢科幻电影、手作、摄影和原创动画，讨厌哗众取宠的内容',
  personality:['慢热','有自己的喜恶'],values:['诚实','有自己的判断'],desires:['做好书店陈列','发现有趣的作品'],communicationStyle:'日常短句，偶尔幽默，不播报工序，不强行玩梗',timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.2,arousal:.3,energy:.8}};
 const personaPath=join(dir,'synthetic-persona.json');writeFileSync(personaPath,JSON.stringify(persona),{mode:0o600});
 let requestCount=0;
 try{
  await kernel.init({id:'probe',personaPath,provider:'openclaw',clock:'real'});
  const s=kernel.store('probe'),now=Date.now();
  // Only the fixed read-only content adapters can execute in this instance.
  s.set('config',{...s.config,allowedTools:['browse_topics','plan_browsing','search_bilibili','read_bilibili']});
  migrateNarrative(s,now);s.db.prepare("UPDATE events SET status='superseded' WHERE kind='arrival'").run();
  s.set('next_wake_at',now+86400000);s.set('next_narrative_at',now+86400000);
  const mind=s.get<any>('narrative_mind');
  s.set('narrative_mind',{...mind,focus:'晚饭后坐着歇一会儿',location:'家里',intentions:[],drives:{curiosity:.75,shareDesire:.65,socialNeed:.55},confirmedAt:{focus:now,location:now,intentions:now},updatedAt:now});
  appendNovel(s,{id:'synthetic-known-interest',at:now-3600000,sourceEventId:'synthetic-past-exchange',author:'runtime',kind:'perception',knownBy:['character'],text:'之前聊天时，对方说最近很喜欢找原创动画和有趣的手工作品看。',sourceIds:[]});
  kernel.narrativeProviders.set('probe',new OpenClawProvider({generationTransport:'direct',stateRoot:join(root,'provider'),timeoutMs:120000,requestCharacter:async(url,init)=>{
   if(++requestCount>8)throw Error('Isolated acceptance reached its explicit eight-request bound');
   const response=await fetchModelCompletion(url,init);
   if(response.ok){const body=await response.clone().json() as any;writeFileSync(join(dir,`model-${requestCount}.json`),JSON.stringify(body.choices?.[0]?.message??{},null,2),{mode:0o600});}
   return response;
  }}));
  // Seed an already due opportunity; all subsequent time is wall-clock time.
  ensureOnlineBrowsing(s,now-6*60000);const opportunity=queueOnlineBrowsing(s,now);
  const report=()=>{
   const calls=s.db.prepare('SELECT ordinal,mode,status,error FROM character_calls ORDER BY rowid').all();
   const runs=s.db.prepare("SELECT r.event_id,r.status,r.error,r.decision,e.kind,json_extract(e.body,'$.status') inputStatus FROM runs r JOIN events e ON e.id=r.event_id WHERE r.purpose='character' ORDER BY r.rowid").all().map((r:any)=>{const d=r.decision?JSON.parse(r.decision):null;return {eventId:r.event_id,status:r.status,error:r.error,inputKind:r.kind,inputStatus:r.inputStatus,turn:d?.turn??null,summary:d?.summary,affectAfter:d?.stateAfter?.affect};});
   const actions=s.db.prepare('SELECT tool,args,status,result FROM actions ORDER BY rowid').all().map((a:any)=>({...a,args:JSON.parse(a.args),result:a.result?JSON.parse(a.result):null}));
   const contexts=s.db.prepare('SELECT input FROM memory_contexts ORDER BY rowid').all().map((r:any)=>JSON.parse(r.input));
   const messages=s.messages().filter(m=>m.direction==='out').map(m=>({text:m.text,createdAt:m.createdAt}));
   const data={scope:'Synthetic isolated Kernel: real model decisions, executed public reads, accepted psychology and local outbox only; no production role or QQ delivery.',requestCount,opportunity,browsing:onlineBrowsingAudit(s),calls,runs,actions,visibleTriggers:contexts.map(c=>c.trigger),messages,
    verified:{motiveVisible:contexts.some(c=>c.trigger?.kind==='wake'&&/想到可以上网看看/.test(c.trigger.body?.reason)),readSucceeded:actions.some(a=>['browse_topics','read_bilibili','search_bilibili'].includes(a.tool)&&a.status==='succeeded'),readingConsidered:runs.some(r=>r.status==='completed'&&r.inputKind==='tool_result'&&r.inputStatus==='succeeded'&&r.turn?.psychology?.text),localSpeechAccepted:messages.length>0},integrity:s.db.prepare('PRAGMA integrity_check').get()};
   writeFileSync(join(dir,'results.json'),JSON.stringify(data,null,2),{mode:0o600});
   return data;
  };
  for(let step=0;step<6;step++){
   await kernel.tickInstance('probe');const data=report();
   console.log(JSON.stringify({step:step+1,report:join(dir,'results.json'),calls:data.calls.map(c=>({mode:c.mode,status:c.status,error:c.error})),actions:data.actions.map(a=>({tool:a.tool,status:a.status})),messages:data.messages,verified:data.verified}));
   // Do not force another wake or a share: finish this actual event/action chain.
   if(data.runs.some(r=>r.status==='failed')||data.messages.length)break;
   if(!s.db.prepare("SELECT 1 FROM events WHERE status='pending' AND due_at<=? LIMIT 1").get(Date.now())&&!s.db.prepare("SELECT 1 FROM actions WHERE status='requested' LIMIT 1").get())break;
  }
  const final=report();if(!final.verified.motiveVisible||!final.verified.readSucceeded||!final.verified.readingConsidered)process.exitCode=1;
 }finally{kernel.close();}
}
main().catch(e=>{console.error(String(e).replace(/Bearer\s+\S+|sk-[\w.-]+|apikey_[\w-]+/gi,'[redacted]').slice(0,600));process.exitCode=1;});
