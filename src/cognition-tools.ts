import type { Store } from './store.ts';
import type { ToolResult } from './tools.ts';
import { cognitionParentTitles, listCognition, readCognition, searchCognition } from './cognition-store.ts';

export const COGNITION_TOOLS = ['list_cognition','search_cognition','read_cognition'] as const;
export function isCognitionTool(tool:string):boolean{return (COGNITION_TOOLS as readonly string[]).includes(tool);}

/** Read-only, bounded access to this character's own cognition. */
export function validateCognitionToolArgs(tool:string,args:Record<string,unknown>):Record<string,string>{
  if(!isCognitionTool(tool))throw new Error('Unknown cognition tool');
  if(!args||typeof args!=='object'||Array.isArray(args)||![Object.prototype,null].includes(Object.getPrototypeOf(args)))throw new Error('Cognition arguments must be a plain object');
  const required=tool==='search_cognition'?'query':tool==='read_cognition'?'id':undefined;
  const fields=tool==='read_cognition'?['id','offset','limit']:required?[required,'parentId','offset','limit']:['parentId','offset','limit'];
  if(Object.keys(args).some(key=>!fields.includes(key)))throw new Error('Unknown cognition tool argument');
  const result:Record<string,string>={};
  for(const [key,value] of Object.entries(args)){
    if(typeof value!=='string'||!value.trim()||value.length>(key==='query'?500:240)||/[\x00-\x1f\x7f]/.test(value))throw new Error('Cognition arguments must be bounded nonempty strings');
    result[key]=value.trim();
  }
  if(required&&!result[required])throw new Error(`Cognition tool requires ${required}`);
  if(result.parentId&&!/^[a-z][a-z0-9_.-]{0,119}$/.test(result.parentId))throw new Error('Cognition parentId must identify an existing topic, not a file path');
  for(const key of ['offset','limit'])if(result[key]!==undefined&&(!/^\d+$/.test(result[key])||!Number.isSafeInteger(Number(result[key]))))throw new Error(`Cognition ${key} requires a nonnegative integer string`);
  const maxLimit=tool==='read_cognition'?8000:tool==='search_cognition'?20:50;
  if(result.limit!==undefined&&(Number(result.limit)<1||Number(result.limit)>maxLimit))throw new Error(`Cognition limit must be 1–${maxLimit}`);
  return result;
}

export function executeCognitionTool(store:Store,tool:string,args:Record<string,unknown>,now:number,currentUserEventId?:string):ToolResult{
  try{
    const clean=validateCognitionToolArgs(tool,args),offset=Number(clean.offset??0);
    let limit=Number(clean.limit??(tool==='read_cognition'?4000:tool==='list_cognition'?16:8)),budgetLimited=false;
    while(true){
      const page=tool==='read_cognition'?readCognition(store,clean.id,now,offset,limit,currentUserEventId)
        :tool==='search_cognition'?searchCognition(store,clean.query,now,{offset,limit,parentId:clean.parentId,currentUserEventId})
        :listCognition(store,now,{offset,limit,parentId:clean.parentId,currentUserEventId});
      const entries='entries'in page?page.entries:page.entry?[page.entry]:[];
      const parentIds=[...new Set(entries.flatMap(entry=>entry.parentId?[entry.parentId]:[]))];
      const parents=cognitionParentTitles(store,parentIds,page.revision,now,currentUserEventId);
      const output={...page,...(parents.length?{parents}:{}),hasMore:page.nextOffset!==null,recalledAt:now,evidence:'这是已有的自我认识；本次回想不是新的经历，也不证明别人或外部世界刚发生了什么。目录和摘要不是完整理由；只有实际读到的内容才可作为本轮依据。',
        ...(budgetLimited?{budgetLimited:true,budgetNote:'本次返回页已按上下文预算缩小；使用 nextOffset 继续读取，不补写未返回的内容。'}:{})};
      if(Buffer.byteLength(JSON.stringify(output))<=30_000)return{status:'succeeded',output};
      if(limit===1)throw new Error('Cognition record metadata exceeds the tool context budget');
      budgetLimited=true;limit=Math.max(1,Math.floor(limit/2));
    }
  }catch(error){return{status:'failed',output:{error:error instanceof Error?error.message:'Cognition lookup failed'}};}
}
