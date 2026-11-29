import { queryPractices, resolveBehaviorSources, type BehaviorReference } from './behavior-continuity.ts';
import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import type { ToolResult } from './tools.ts';
import { queryExperienceThreads, resolveExperienceThreadSources, type ThreadView } from './experience-threads.ts';
import { queryCommonGround, resolveCommonGroundSources, type CommonGroundView } from './common-ground.ts';
import { readExperiencePage, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { queryEpisodeMemories, readEpisodeMemory, episodeReceiptIsCurrent, type EpisodeReceipt } from './episode-memory.ts';

export const CONTINUITY_TOOLS=['recall_continuity'] as const;
export const isContinuityTool=(tool:string)=>tool==='recall_continuity';
export function validateContinuityArgs(_tool:string,args:Record<string,unknown>):Record<string,string>{
  if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('回想事项需要查找内容');
  const out:Record<string,string>={};
  for(const [key,value] of Object.entries(args)){
    if(!['query','kind','offset','limit','title','startedAt','partOffset','partLimit'].includes(key)||typeof value!=='string'||!value.trim()||value.length>500)throw new Error('回想事项参数无效');out[key]=value.trim();
  }
  if(!out.query)throw new Error('需要自然的主题或对象名称');
  if(out.kind&&!['threads','common_ground','practices','episodes'].includes(out.kind))throw new Error('选择 threads、common_ground、practices 或 episodes');
  if(out.kind!=='episodes'&&['title','startedAt','partOffset','partLimit'].some(key=>out[key]!==undefined))throw new Error('只有 episodes 可以展开事情经过');
  if(Boolean(out.title)!==Boolean(out.startedAt))throw new Error('展开经过需要主题和原发生时间');
  if(!out.title&&(out.partOffset||out.partLimit))throw new Error('先找到事情的主题与起始时间');
  for(const key of ['offset','limit','startedAt','partOffset','partLimit'])if(out[key]!==undefined&&(!/^\d+$/.test(out[key])||!Number.isSafeInteger(Number(out[key]))))throw new Error('分页须为非负整数');
  if(out.partLimit&&(Number(out.partLimit)<1||Number(out.partLimit)>48))throw new Error('每次最多展开48段经过');
  if(Number(out.offset??0)>1000000||out.limit!==undefined&&(Number(out.limit)<1||Number(out.limit)>20))throw new Error('每页最多20项');
  return out;
}
export interface ContinuityReceipt {group:'threads'|'common_ground'|'practices';entry:ThreadView|CommonGroundView|BehaviorReference;sourceIds:string[];versions:string[];sourceEvidence:unknown[]}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function versions(store:Store,ids:string[],at:number,currentUserEventId?:string):string[]{
  return ids.map(id=>{const source=resolveFullMemoryEvidence(store,id,at,currentUserEventId);if(!source)throw new Error('原经历已不可回想');return digest(source);});
}
export function executeContinuityTool(store:Store,tool:string,args:Record<string,unknown>,at:number,currentUserEventId?:string):ToolResult{
  try{
    const clean=validateContinuityArgs(tool,args),group=(clean.kind??'threads') as ContinuityReceipt['group'];
    const offset=Number(clean.offset??0),limit=Number(clean.limit??8);
    if(clean.kind==='episodes'){
      let output:Record<string,unknown>;
      const pack=(receipt:EpisodeReceipt)=>({group:'episodes',entry:receipt.entry,receipt:{...receipt,sourceEvidence:[]}});
      if(clean.title){
        let partLimit=Number(clean.partLimit??8);
        for(;;){
          const page=readEpisodeMemory(store,{title:clean.title,startedAt:Number(clean.startedAt),partOffset:Number(clean.partOffset??0),partLimit},at,{currentUserEventId});
          output={entries:[pack(page.receipt)],hasMore:page.hasMore,...(page.hasMore?{nextPartOffset:page.nextPartOffset}:{}),note:'按原经历的发展回想，尚未展开的后续不代表没有发生。'};
          if(Buffer.byteLength(JSON.stringify(output))<=28000)break;
          if(partLimit===1)throw new Error('这段经过过长，请用 search_experiences 按原话查找并分段读取');
          partLimit=Math.max(1,Math.floor(partLimit/2));
        }
      }else{
        const page=queryEpisodeMemories(store,clean.query,at,{offset,limit,maxBytes:12000,currentUserEventId});
        const entries:ReturnType<typeof pack>[]=[];
        for(const receipt of page.receipts){const item=pack(receipt);if(Buffer.byteLength(JSON.stringify([...entries,item]))>27000)break;entries.push(item);}
        if(page.entries.length&&!entries.length)throw new Error('这件事关联的经过较多，请用 search_experiences 缩小到具体原话');
        const hasMore=offset+entries.length<page.total;
        output={entries,total:page.total,hasMore,...(hasMore?{nextOffset:offset+entries.length}:{}),note:'回想过去的完整发展，不代表重新经历或获得新的外部反馈。'};
      }
      return {status:'succeeded',output};
    }
    const page=group==='practices'?queryPractices(store,clean.query,at,{offset,limit,currentUserEventId}):group==='threads'?queryExperienceThreads(store,clean.query,at,{offset,limit,automatic:false,includeClosed:true,currentUserEventId}):queryCommonGround(store,{query:clean.query,offset,limit,mode:'current'},at,{currentUserEventId});
    const entries:ContinuityReceipt[]=[];
    for(const entry of page.entries){
      const ids=group==='practices'?resolveBehaviorSources(store,entry as BehaviorReference,at,{currentUserEventId}):group==='threads'?resolveExperienceThreadSources(store,entry as ThreadView,at,{currentUserEventId}):resolveCommonGroundSources(store,entry as CommonGroundView,at,{currentUserEventId});
      const sourceEvidence=ids.slice(0,2).flatMap(id=>readExperiencePage(store,id,at,{limit:700,currentUserEventId}).entries.filter(row=>row.role==='target'));
      const receipt={group,entry,sourceIds:ids,versions:versions(store,ids,at,currentUserEventId),sourceEvidence};
      if(Buffer.byteLength(JSON.stringify([...entries,receipt]))>28000)break;entries.push(receipt);
    }
    if(page.entries.length&&!entries.length)throw new Error('内容较长，请缩小查找范围');
    const hasMore=offset+entries.length<page.total;
    return {status:'succeeded',output:{entries,total:page.total,hasMore,...(hasMore?{nextOffset:offset+entries.length}:{}),note:'这是先前已经知道的事项。重新回想不代表又发生一次；对方回应以原话为限。'}};
  }catch(error){return {status:'failed',output:{error:error instanceof Error?error.message:'这次回想未完成'}};}
}
/** Delayed receipts lose authority if either the selected version or its source changed. */
export function continuityReceiptIsCurrent(store:Store,output:any,at:number,currentUserEventId?:string):boolean{
  if(!Array.isArray(output?.entries)||output.entries.length>20)return false;
  try{return output.entries.every((item:ContinuityReceipt)=>{
    if((item as any).group==='episodes')return episodeReceiptIsCurrent(store,(item as any).receipt,at,{currentUserEventId});
    const ids=item.group==='practices'?resolveBehaviorSources(store,item.entry as BehaviorReference,at,{currentUserEventId}):item.group==='threads'?resolveExperienceThreadSources(store,item.entry as ThreadView,at,{currentUserEventId}):item.group==='common_ground'?resolveCommonGroundSources(store,item.entry as CommonGroundView,at,{currentUserEventId}):[];
    return ids.length>0&&JSON.stringify(ids)===JSON.stringify(item.sourceIds)&&JSON.stringify(versions(store,ids,at,currentUserEventId))===JSON.stringify(item.versions);
  });}catch{return false;}
}
