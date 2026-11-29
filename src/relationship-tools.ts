import type { Store } from './store.ts';
import type { ToolResult } from './tools.ts';
import { queryRelationships, RELATIONSHIP_ASPECTS, type RelationshipAspect, type RelationshipRecallEntry } from './relationship.ts';
import { readExperiencePage, resolveFullMemoryEvidence } from './memory-evidence.ts';
import type { MemoryEvidence } from './memory-types.ts';

export const RELATIONSHIP_TOOLS=['recall_relationships'] as const;
export const isRelationshipTool=(tool:string):boolean=>(RELATIONSHIP_TOOLS as readonly string[]).includes(tool);
export function validateRelationshipToolArgs(tool:string,args:Record<string,unknown>):Record<string,string>{
  if(!isRelationshipTool(tool)||!args||typeof args!=='object'||Array.isArray(args))throw new Error('关系回想参数无效');
  const clean:Record<string,string>={};
  for(const [key,value] of Object.entries(args)){
    const maximum=key==='subject'?100:key==='domain'?120:500;
    if(!['subject','query','aspect','domain','mode','offset','limit'].includes(key)||typeof value!=='string'||!value.trim()||value.length>maximum||/[\x00-\x1f\x7f]/.test(value))
      throw new Error('关系回想只接受有界的自然对象、查找内容、方面、领域与分页参数');
    clean[key]=value.trim();
  }
  if(!clean.subject&&!clean.query)throw new Error('请提供需要回想的对象名称或查找内容');
  if(clean.aspect!==undefined&&!RELATIONSHIP_ASPECTS.includes(clean.aspect as RelationshipAspect))throw new Error('关系方面无效');
  if(clean.mode!==undefined&&!['current','history'].includes(clean.mode))throw new Error('关系回想模式须为 current 或 history');
  for(const key of ['offset','limit'])if(clean[key]!==undefined&&(!/^\d+$/.test(clean[key])||!Number.isSafeInteger(Number(clean[key]))))throw new Error('关系回想分页须为非负整数字符串');
  if(clean.limit!==undefined&&(Number(clean.limit)<1||Number(clean.limit)>20))throw new Error('关系回想每页须为 1 至 20 条');
  return clean;
}

function excerpts(store:Store,ids:string[],now:number,currentUserEventId?:string):{sourceEvidence:MemoryEvidence[];sourceEvidenceOmitted:number}{
  const known=ids.map(id=>resolveFullMemoryEvidence(store,id,now,currentUserEventId));
  if(known.some(item=>!item))throw new Error('关系依据已不可回想，请重新查找');
  const canonical=[...new Map(known.filter((item):item is MemoryEvidence=>!!item).map(item=>[item.aliasOf??item.id,item])).values()]
    .sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id));
  const sourceEvidence:MemoryEvidence[]=[];let bytes=0;
  for(const source of canonical){
    if(sourceEvidence.length>=4)break;
    const entry=readExperiencePage(store,source.aliasOf??source.id,now,{limit:800,currentUserEventId}).entries.find(item=>item.role==='target');
    if(!entry)throw new Error('关系依据已不可回想，请重新查找');
    const size=Buffer.byteLength(JSON.stringify(entry));if(bytes+size>8000)break;
    bytes+=size;sourceEvidence.push(entry);
  }
  return {sourceEvidence,sourceEvidenceOmitted:canonical.length-sourceEvidence.length};
}

/** Complete judgments, bounded source excerpts, and an explicit historic/current
 * distinction. Source addresses in this host receipt must be projected away. */
export function executeRelationshipTool(store:Store,tool:string,args:Record<string,unknown>,now:number,currentUserEventId?:string):ToolResult{
  try{
    const clean=validateRelationshipToolArgs(tool,args),offset=Number(clean.offset??0);
    const page=queryRelationships(store,{...(clean.subject?{subject:clean.subject}:{}),...(clean.query?{query:clean.query}:{}),
      ...(clean.aspect?{aspect:clean.aspect as RelationshipAspect}:{}),...(clean.domain?{domain:clean.domain}:{}),mode:(clean.mode??'current') as 'current'|'history',offset,limit:Number(clean.limit??8)},now,{currentUserEventId});
    const note='这是我对人及相处经历的主观看法。标为旧看法的条目保留当时理解，不代表现在仍这样认为；回想不是对方又做了一次。';
    const entries:Array<RelationshipRecallEntry&ReturnType<typeof excerpts>>=[];
    for(const item of page.entries){
      const entry={...item,...excerpts(store,item.sourceIds,now,currentUserEventId)};
      if(Buffer.byteLength(JSON.stringify({entries:[...entries,entry],total:page.total,hasMore:true,nextOffset:offset+entries.length+1,note}))>64_000)break;
      entries.push(entry);
    }
    if(!entries.length&&page.entries.length)throw new Error('这一段关系判断超过可读取容量，请缩小查询范围');
    const next=offset+entries.length,hasMore=next<page.total;
    return {status:'succeeded',output:{entries,total:page.total,hasMore,...(hasMore?{nextOffset:next}:{}),note}};
  }catch(error){return {status:'failed',output:{error:error instanceof Error?error.message:'关系回想未完成'}};}
}
