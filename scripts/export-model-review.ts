// Offline operator export. Open the instance in a single read transaction so
// calls, decisions and later channel acknowledgements share one snapshot.
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { characterCompletionMessages } from '../src/providers/openclaw.ts';
import { CHARACTER_CONTEXT_SECTIONS, type CharacterPromptRange } from '../src/character-context-render.ts';

type Row = Record<string, SQLOutputValue>;
type Meta = Record<string, unknown>;
const [instance, destination] = process.argv.slice(2);
if (!instance || !/^[a-z][a-z0-9_-]{0,47}$/.test(instance) || !destination)
  throw new Error('用法：node scripts/export-model-review.ts <实例 ID> <本地报告目录>');
const dir = resolve(destination);
const db = new DatabaseSync(resolve('.ssai', 'instances', instance, 'state.sqlite'), {readOnly:true});
const parse = (value:unknown):unknown => typeof value === 'string' ? JSON.parse(value) : null;
const obj = (value:unknown):Meta => value && typeof value === 'object' && !Array.isArray(value) ? value as Meta : {};
const iso = (value:unknown) => typeof value === 'number' ? new Date(value).toISOString() : null;
const checksum = (value:string) => createHash('sha256').update(value).digest('hex');
const rows = (sql:string) => db.prepare(sql).all() as Row[];
function group<T>(items:T[], key:(item:T)=>string) {
  const groups=new Map<string,T[]>();
  for(const item of items){const id=key(item);const list=groups.get(id);if(list)list.push(item);else groups.set(id,[item]);}
  return groups;
}
function decoded(row:Row, keys:string[]):Meta {
  return Object.fromEntries(Object.entries(row).map(([key,value])=>[key,keys.includes(key)?parse(value):value]));
}
function snapshot() {
  const person=String(obj(parse(db.prepare("SELECT value FROM meta WHERE key='persona'").get()?.value)).name??instance);
  const asOf=new Date().toISOString();
  const runs=rows('SELECT r.*,e.kind AS trigger FROM runs r LEFT JOIN events e ON e.id=r.event_id ORDER BY started_at,r.id');
  const byId=new Map(runs.map(row=>[row.id,row]));
  const saved=rows('SELECT * FROM character_calls ORDER BY started_at,run_id,ordinal');
  const legacy=rows(`SELECT m.run_id,NULL AS ordinal,'unknown' AS mode,r.started_at,r.finished_at,r.status,
      m.prompt,NULL AS decision,NULL AS usage,NULL AS error,NULL AS configuration
    FROM memory_contexts m JOIN runs r ON r.id=m.run_id WHERE r.purpose='character'
    AND NOT EXISTS(SELECT 1 FROM character_calls c WHERE c.run_id=r.id)`);
  const attempts=[...saved,...legacy].sort((a,b)=>Number(a.started_at)-Number(b.started_at)||String(a.run_id).localeCompare(String(b.run_id))||Number(a.ordinal)-Number(b.ordinal));
  const finalAttempt=new Map(attempts.map(row=>[row.run_id,row]));
  const chat=rows(`SELECT m.id,m.batch_id,m.ordinal,m.direction,m.text,m.created_at,m.source_event_id,m.proactive,
    cr.delivered_at FROM messages m LEFT JOIN channel_delivery_receipts cr ON cr.message_id=m.id ORDER BY m.id`).map(row=>({
    id:row.id,batchId:row.batch_id,ordinal:row.ordinal,direction:row.direction,text:row.text,at:iso(row.created_at),
    eventId:row.source_event_id,proactive:!!row.proactive,acknowledged:row.delivered_at!=null,acknowledgedAt:iso(row.delivered_at)
  }));
  const incoming=group(chat.filter(m=>m.direction==='in'),m=>String(m.eventId));
  const outgoing=group(chat.filter(m=>m.direction==='out'),m=>String(m.batchId));
  const hasExchanges=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='model_exchanges'").get();
  const exchanges=hasExchanges?rows('SELECT * FROM model_exchanges ORDER BY started_at,rowid').map(row=>decoded(row,['request_json','response_json'])):[];
  const runExchanges=group(exchanges,x=>String(x.run_id));
  const calls=attempts.map((row,i)=>{
    const run=byId.get(row.run_id);
    const prompt=typeof row.prompt==='string'?row.prompt:null;
    const config=obj(parse(row.configuration));
    const sections=Array.isArray(config.sections)?config.sections as CharacterPromptRange[]:[];
    const localExchanges=(runExchanges.get(String(row.run_id))??[]).filter(x=>x.call_ordinal===row.ordinal);
    const captured=localExchanges.findLast(x=>Array.isArray(obj(x.request_json).messages));
    const reconstructed=prompt!==null&&sections.length?characterCompletionMessages({prompt,sections}):null;
    const messages=captured?obj(captured.request_json).messages:reconstructed;
    const usage=obj(parse(row.usage));
    const routes=Array.isArray(usage.routeAttempts)?usage.routeAttempts:[];
    const choices=obj(localExchanges.at(-1)?.response_json).choices;
    const visible=Array.isArray(choices)?choices.map(choice=>obj(obj(choice).message))
      .filter(message=>message.content!=null||message.refusal!=null||message.tool_calls!=null||message.function_call!=null):[];
    const response=visible.length?visible:null;
    const committed=!!run&&run.status==='completed'&&row.status==='completed'&&finalAttempt.get(row.run_id)===row;
    return {
      n:i+1,runId:row.run_id,eventId:run?.event_id??null,ordinal:row.ordinal,at:iso(row.started_at),endedAt:iso(row.finished_at),
      mode:row.mode,status:row.status,runStatus:run?.status??null,trigger:run?.trigger??null,
      error:row.error,runError:run?.error??null,model:usage.model??config.modelId??null,
      prompt,promptSha256:prompt===null?null:checksum(prompt),sections,configuration:config,
      messages,messageSource:captured?'实际请求体':reconstructed?'按当时保存的完整提示词和权限分段还原':'仅存组装文本，消息边界缺失',
      usage,routes,exchanges:localExchanges,rawOutput:response,decision:parse(row.decision),
      committed,committedDecision:committed&&run?parse(run.decision):null,
      inbound:incoming.get(String(run?.event_id))??[],chat:committed?(outgoing.get(String(row.run_id))??[]):[]
    };
  });
  const steps=group(rows('SELECT * FROM memory_job_steps ORDER BY started_at,id').map(r=>decoded(r,['input','output','usage'])),s=>String(s.run_id));
  const aux:Meta[]=runs.filter(r=>r.purpose!=='character'||!finalAttempt.has(r.id)).map(r=>({
    runId:r.id,at:iso(r.started_at),endedAt:iso(r.finished_at),purpose:r.purpose,status:r.status,trigger:r.trigger,
    eventId:r.event_id,decision:parse(r.decision),usage:parse(r.usage),error:r.error,steps:steps.get(String(r.id))??[],
    exchanges:runExchanges.get(String(r.id))??[]
  }));
  const standaloneExchanges=exchanges.filter(x=>!byId.has(String(x.run_id)));
  for(const x of standaloneExchanges){
    aux.push({standalone:true,runId:x.run_id??null,exchangeId:x.id,at:iso(x.started_at),endedAt:iso(x.finished_at),
      purpose:x.purpose,status:x.status,model:x.model,steps:[],decision:null,error:x.error_code,usage:null,exchanges:[x]});
  }
  aux.sort((a,b)=>String(a.at).localeCompare(String(b.at)));
  const associated={
    memoryJobs:rows('SELECT * FROM memory_jobs ORDER BY started_at,id').map(r=>decoded(r,['snapshot','usage','proposal'])),
    semanticSteps:rows('SELECT * FROM semantic_calls ORDER BY created_at,id').map(r=>decoded(r,['step'])),
    profileReviews:rows("SELECT key,value FROM meta WHERE key='qq_profile_review_v1' OR key LIKE 'qq_profile_review_archive:%' ORDER BY key")
      .map(row=>({key:row.key,review:parse(row.value)})),
    // These are job/semantic snapshots, not historical HTTP payloads.
    historicalMessageReceipts:chat,
    standaloneExchanges
  };
  const findings: {title:string;body:string;callNumbers:number[]}[]=[];
  const caseNotes=join(dir,'案例.json');
  if(existsSync(caseNotes)){
    const notes:unknown=JSON.parse(readFileSync(caseNotes,'utf8'));
    if(!Array.isArray(notes))throw new Error('案例文件应为数组');
    for(const note of notes){
      const {runId,title,body}=obj(note);
      if(typeof runId!=='string'||typeof title!=='string'||typeof body!=='string')throw new Error('案例缺少回合 ID、标题或说明');
      const selected=calls.filter(c=>c.runId===runId);
      if(selected.length)findings.push({title,body,callNumbers:selected.map(c=>c.n)});
    }
  }
  const summary={runs:runs.filter(r=>r.purpose==='character').length,calls:calls.length,routes:calls.reduce((n,c)=>n+c.routes.length,0),
    success:saved.filter(c=>c.status==='completed').length,failed:saved.filter(c=>c.status==='failed').length,
    bubbles:chat.filter(c=>c.direction==='out').length,receipts:chat.filter(c=>c.direction==='out'&&c.acknowledged).length};
  return {person,asOf,summary,calls,aux,findings,associated,sectionLabels:Object.fromEntries(CHARACTER_CONTEXT_SECTIONS)};
}
db.exec('PRAGMA query_only=ON; BEGIN');
let data:ReturnType<typeof snapshot>;
try{data=snapshot();db.exec('COMMIT');}finally{db.close();}
const {associated,...pageData}=data;
const layout=readFileSync(new URL('./fixtures/model-review.html',import.meta.url),'utf8');
if(layout.split('__REVIEW_DATA__').length!==2)throw new Error('阅读器数据占位符错误');
const json=JSON.stringify(pageData).replaceAll('<','\\u003c').replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
mkdirSync(dir,{recursive:true,mode:0o700});
function write(name:string,content:string) {
  const temp=join(dir,'.'+randomUUID()+'.tmp');
  writeFileSync(temp,content,{flag:'wx',mode:0o600});chmodSync(temp,0o600);renameSync(temp,join(dir,name));
}
const jsonl=(records:unknown[])=>records.map(r=>JSON.stringify(r)+'\n').join('');
write('角色模型调用.jsonl',jsonl(data.calls));
write('关联模型运行.jsonl',jsonl(data.aux));
write('辅助证据.json',JSON.stringify({asOf:data.asOf,...associated},null,2));
write('review.html',layout.replace('__REVIEW_DATA__',()=>json));
console.log(JSON.stringify({asOf:data.asOf,...data.summary,aux:data.aux.length,directory:dir}));
