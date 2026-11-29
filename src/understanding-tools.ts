import type { Store } from './store.ts';
import type { ToolResult } from './tools.ts';
import { searchUnderstandings, readUnderstanding, resolveUnderstandingEvidenceRecord, type UnderstandingKind } from './understanding.ts';
import { projectUnderstandingEvidence } from './understanding-evidence.ts';

export const UNDERSTANDING_TOOLS = ['search_understandings','read_understanding'] as const;
export const isUnderstandingTool = (tool:string):boolean => (UNDERSTANDING_TOOLS as readonly string[]).includes(tool);
export function validateUnderstandingToolArgs(tool:string,args:Record<string,unknown>):Record<string,string>{
  if(!isUnderstandingTool(tool)||!args||typeof args!=='object'||Array.isArray(args))throw new Error('理解回想参数无效');
  const fields=tool==='read_understanding'?['subject','kind','aspect','passage','at','offset','limit']:['subject','kind','aspect','query','at','offset','limit','asOf'];
  const clean:Record<string,string>={};
  for(const [key,value] of Object.entries(args)){
    if(!fields.includes(key)||typeof value!=='string'||!value.trim()||value.length>(key==='passage'?4000:key==='subject'?100:key==='aspect'?80:500)||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))throw new Error('理解回想只接受有界的自然主题、原文和分页参数');
    clean[key]=value.trim();
  }
  if(tool==='read_understanding'&&!clean.subject)throw new Error('请提供需要回想的对象名称');
  if(tool==='search_understandings'&&!clean.subject&&!clean.query)throw new Error('请提供对象或搜索内容');
  if(clean.kind!==undefined&&!['person','self','activity','thing','idea','event','world'].includes(clean.kind))throw new Error('理解对象类型无效');
  for(const key of ['offset','limit','at','asOf'])if(clean[key]!==undefined&&(!/^\d+$/.test(clean[key])||!Number.isSafeInteger(Number(clean[key]))))throw new Error('分页与时间参数须为整数');
  if(clean.limit!==undefined&&(Number(clean.limit)<1||Number(clean.limit)>(tool==='read_understanding'?4000:20)))throw new Error('回想分页范围无效');
  return clean;
}
export function executeUnderstandingTool(store:Store,tool:string,args:Record<string,unknown>,now:number,currentUserEventId?:string):ToolResult{
  try{
    const clean=validateUnderstandingToolArgs(tool,args);
    const query={...(clean.subject?{subject:clean.subject}:{}),...(clean.query?{query:clean.query}:{}),...(clean.aspect?{aspect:clean.aspect}:{}),...(clean.kind?{kind:clean.kind as UnderstandingKind}:{}),...(clean.passage?{passage:clean.passage}:{}),...(clean.at?{at:Number(clean.at)}:{}),...(clean.asOf?{asOf:Number(clean.asOf)}:{}),offset:Number(clean.offset??0),limit:Number(clean.limit??(tool==='read_understanding'?4000:8))};
    const reference={...query,subject:clean.subject};
    const page=tool==='read_understanding'?readUnderstanding(store,reference,now,{currentUserEventId}):searchUnderstandings(store,query,now,{currentUserEventId});
    let output:unknown=page;
    if(tool==='read_understanding'){
      const {sourceEvidence,sourceEvidenceOmitted,sourceEvidenceNote,sourceEvidenceBasis}=projectUnderstandingEvidence(store,resolveUnderstandingEvidenceRecord(store,reference,now,{currentUserEventId}),now,{currentUserEventId});
      output={...page,sourceEvidence,sourceEvidenceOmitted,sourceEvidenceNote,sourceEvidenceBasis};
    }
    return {status:'succeeded',output:{...(output as Record<string,unknown>),note:'这是我当时的理解与感受，不代表事情又发生了一次，也不等于别人真实的动机。'}};
  }catch(error){return {status:'failed',output:{error:error instanceof Error?error.message:'理解回想未完成'}};}
}
