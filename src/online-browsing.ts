import type {Store} from './store.ts';
import type {Observation} from './types.ts';
import type {ToolResult} from './tools.ts';
import {sleepSnapshot,canAttend} from './sleep-state.ts';
import {phoneAttentionContext} from './focus-state.ts';
import {validateSocialToolArgs} from './social-tools.ts';
import {sourceAllowsAutomaticRecall} from './memory-lifecycle.ts';
import {resolveFullMemoryEvidence} from './memory-evidence.ts';
import {topicOutput,type TopicItem} from './online-topics.ts';
import {BROWSING_OPPORTUNITY_REASON} from './browsing-intent.ts';
const KEY='online_browsing_v1',MINUTE=60000;
interface BrowsingState {epoch:number;intervalMinutes:number;enabled:boolean;nextAt:number;lastOpportunityAt?:number;lastAttemptAt?:number;lastSuccessAt?:number;lastError?:string|null;lastSource?:string;lastActionId?:string;boundary:string}
const boundary=(s:Store)=>JSON.stringify([s.get('context_cutoff')??0,s.get('narrative_context_cutoff')??0]);
export function ensureOnlineBrowsing(s:Store,at:number):void {
  if(s.config.clock!=='real'||s.config.provider!=='openclaw'||!s.config.allowedTools.includes('browse_topics'))return;
  const old=s.get<BrowsingState>(KEY);if(old?.boundary===boundary(s))return;
  s.set(KEY,{epoch:Math.max(at,(old?.epoch??0)+1),intervalMinutes:90,enabled:old?.enabled??true,nextAt:at+5*MINUTE,boundary:boundary(s)} satisfies BrowsingState);
}
export function onlineBrowsingAudit(s:Store){
  const p=s.get<BrowsingState>(KEY);if(!p)return null;
  // Inspect what was actually presented and accepted, not just the scheduler's
  // 'done' flag. A valid decision to do something else is not a network failure.
  const event=p.lastOpportunityAt===undefined?undefined:s.db.prepare("SELECT id,status,created_at FROM events WHERE kind='wake' AND created_at=? AND json_extract(body,'$.browsingReview') IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(p.lastOpportunityAt) as {id:string;status:string;created_at:number}|undefined;
  const run=event?s.db.prepare("SELECT r.status,r.decision,c.input FROM runs r LEFT JOIN memory_contexts c ON c.run_id=r.id WHERE r.event_id=? ORDER BY r.rowid DESC LIMIT 1").get(event.id) as {status:string;decision:string|null;input:string|null}|undefined:undefined;
  const input=run?.input?JSON.parse(run.input):null,decision=run?.status==='completed'&&run.decision?JSON.parse(run.decision):null;
  const reason=input?.trigger?.body?.reason;
  const opportunity=event?{at:event.created_at,status:event.status,runStatus:run?.status??null,
    motiveVisible:typeof reason==='string'?reason===BROWSING_OPPORTUNITY_REASON:null,
    thought:typeof decision?.turn?.psychology?.text==='string'?decision.turn.psychology.text:null,
    requestedTools:(decision?.turn?.actions??[]).filter((a:any)=>a.kind==='tool').map((a:any)=>a.tool) as string[]}:null;
  return {enabled:p.enabled&&s.config.allowedTools.includes('browse_topics'),intervalMinutes:p.intervalMinutes,nextAt:p.nextAt,lastOpportunityAt:p.lastOpportunityAt,lastAttemptAt:p.lastAttemptAt,lastSuccessAt:p.lastSuccessAt,lastError:p.lastError,lastSource:p.lastSource,opportunity};
}
function ready(s:Store,at:number){
  if(s.config.clock!=='real'||s.config.provider!=='openclaw'||s.config.paused||!s.config.allowedTools.includes('browse_topics')||sleepSnapshot(s,at).stage!=='awake'||!canAttend(s,at)||phoneAttentionContext(s,at).mode==='focused')return false;
  // Do not insert a browsing prompt in the middle of a fresh exchange. This
  // only postpones this optional opportunity; it never gates user messages.
  return !s.db.prepare("SELECT 1 FROM messages WHERE direction='in' AND created_at>? LIMIT 1").get(at-3*MINUTE);
}
export function queueOnlineBrowsing(s:Store,at:number):string|undefined {
  const p=s.get<BrowsingState>(KEY);if(!p||!p.enabled||p.boundary!==boundary(s)||p.nextAt>at||!ready(s,at))return;
  const pending=s.db.prepare("SELECT id FROM events WHERE kind='wake' AND status IN ('pending','running') AND json_extract(body,'$.browsingReview') IS NOT NULL LIMIT 1").get() as {id:string}|undefined;
  if(pending)return pending.id;
  return s.transaction(()=>{
    const dedup=`browsing:${p.epoch}:${p.nextAt}`;
    const event=s.enqueue('wake',{reason:BROWSING_OPPORTUNITY_REASON,browsingReview:p.epoch},dedup,at);
    s.set(KEY,{...p,nextAt:at+p.intervalMinutes*MINUTE,lastOpportunityAt:at});return event.eventId;
  });
}
export function browsingReviewStatus(s:Store,trigger:Observation,at:number):'none'|'ready'|'waiting'|'obsolete'{
  if(trigger.kind!=='wake'||!Object.hasOwn(trigger.body,'browsingReview'))return 'none';
  const p=s.get<BrowsingState>(KEY);
  if(!p||!p.enabled||p.epoch!==trigger.body.browsingReview||p.boundary!==boundary(s)||!s.config.allowedTools.includes('browse_topics'))return 'obsolete';
  const row=s.db.prepare('SELECT body,status FROM events WHERE id=?').get(trigger.id) as {body:string;status:string}|undefined;
  if(!row||!['pending','running'].includes(row.status)||JSON.parse(row.body).browsingReview!==p.epoch)return 'obsolete';
  return ready(s,at)?'ready':'waiting';
}
export function planBrowsing(s:Store,args:Record<string,string>,at:number,actionId:string):ToolResult{
  const receipt=s.get<ToolResult>(`browsing-plan:${actionId}`);if(receipt)return receipt;
  try{
    if(!s.config.allowedTools.includes('plan_browsing')||!s.config.allowedTools.includes('browse_topics')||s.config.paused||!canAttend(s,at))throw new Error('目前不能调整浏览节奏');
    const v=validateSocialToolArgs('plan_browsing',args);ensureOnlineBrowsing(s,at);const p=s.get<BrowsingState>(KEY)!;
    const paused=v.minutes==='pause',interval=paused?p.intervalMinutes:Number(v.minutes);
    const result:ToolResult={status:'succeeded',output:{text:paused?'已暂时放下定期浏览，想看时仍可自己打开。':`已把空闲时再想起浏览的间隔调为${interval}分钟；不要求到时一定浏览或发消息。`}};
    s.transaction(()=>{s.set(KEY,{...p,enabled:!paused,epoch:Math.max(at,p.epoch+1),intervalMinutes:interval,nextAt:at+interval*MINUTE});s.set(`browsing-plan:${actionId}`,result);});return result;
  }catch(e){return {status:'failed',output:{error:e instanceof Error?e.message:'未能调整浏览节奏'}};}
}
/** Only actual perceived prior receipts count as seen. No cached feed is
 * inserted into a sleeping character or promoted directly to long-term memory. */
export function annotateTopicRevisits(s:Store,result:ToolResult,at:number):ToolResult{
  if(result.status!=='succeeded'||!Array.isArray(result.output.items))return result;
  const seen=new Set<string>();
  const rows=s.db.prepare("SELECT id,body FROM events WHERE kind='tool_result' AND json_extract(body,'$.tool')='browse_topics' AND created_at<=? ORDER BY created_at DESC LIMIT 40").all(at) as {id:string;body:string}[];
  for(const row of rows){
    const acquired=s.db.prepare("SELECT n.id FROM narrative_entries n,json_each(n.body,'$.knownBy') k WHERE n.source_event_id=? AND n.kind='tool_result' AND k.value='character' AND n.seq>? AND n.occurred_at<=? LIMIT 1").get(row.id,s.get<number>('narrative_context_cutoff')??0,at) as {id:string}|undefined;
    if(!acquired||!resolveFullMemoryEvidence(s,acquired.id,at)||!sourceAllowsAutomaticRecall(s,acquired.id,at))continue;
    const b=JSON.parse(row.body);if(b.status==='succeeded')for(const item of b.output?.items??[])if(typeof item.url==='string')seen.add(item.url+'\n'+item.description);
  }
  const items=(result.output.items as TopicItem[]).map(i=>({...i,seenBefore:seen.has(i.url+'\n'+i.description)}));
  const source=result.output.source==='baidu'?'baidu':'bilibili';
  return {...result,output:topicOutput(source,items,String(result.output.query??''),Number(result.output.fetchedAt??at),Number(result.output.omittedItems??0))};
}
export function recordOnlineBrowse(s:Store,tool:string,result:ToolResult,at:number,actionId:string):void{
  if(!['browse_topics','search_bilibili','read_bilibili'].includes(tool))return;
  const p=s.get<BrowsingState>(KEY);if(!p||p.boundary!==boundary(s)||p.lastActionId===actionId)return;
  s.set(KEY,{...p,nextAt:at+p.intervalMinutes*MINUTE,lastAttemptAt:at,lastActionId:actionId,
    ...(result.status==='succeeded'?{lastSuccessAt:at,lastSource:result.output.source??'bilibili',lastError:null}:{lastError:String(result.output.error??'本次浏览未完成').slice(0,300)})});
}
