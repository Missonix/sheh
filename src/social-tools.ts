import type { ToolName } from './types.ts';

export const CONTENT_TOOLS:ToolName[]=['search_bilibili','read_bilibili','browse_topics','plan_browsing'];
export const MEDIA_TOOLS:ToolName[]=['search_media','save_media','send_media','search_stickers','list_avatar_images','set_qq_avatar'];
export function isExtendedMediaTool(tool:string):boolean{return ['search_stickers','list_avatar_images','set_qq_avatar'].includes(tool);}
export function isContentTool(tool:string):boolean{return CONTENT_TOOLS.includes(tool as ToolName);}
export function isMediaTool(tool:string):boolean{return MEDIA_TOOLS.includes(tool as ToolName);}
/** All references are ordinary titles and URLs; host storage IDs remain private. */
export function validateSocialToolArgs(tool:string,args:Record<string,unknown>):Record<string,string>{
  const spec:Record<string,{required:string[];optional:string[]}>= {
    browse_topics:{required:[],optional:['source','query','limit']},plan_browsing:{required:['minutes'],optional:[]},
    search_bilibili:{required:['query'],optional:['limit']},read_bilibili:{required:['url'],optional:['commentLimit']},
    search_media:{required:['query'],optional:[]},save_media:{required:['title'],optional:[]},send_media:{required:['title'],optional:['caption']},
    search_stickers:{required:['query'],optional:['limit']},list_avatar_images:{required:[],optional:[]},set_qq_avatar:{required:['title'],optional:[]},
  };
  const fields=spec[tool];if(!fields)throw new Error('不支持此社交工具');
  if(Object.keys(args).some(key=>![...fields.required,...fields.optional].includes(key)))throw new Error('社交工具参数无效');
  const out:Record<string,string>={};
  for(const key of [...fields.required,...fields.optional]){
    if(args[key]===undefined&&!fields.required.includes(key))continue;
    // Models naturally use JSON numbers for bounded quantities. Canonicalize
    // only integer quantity fields, then retain the same range/permission checks.
    const raw=args[key],value=['limit','commentLimit','minutes'].includes(key)&&typeof raw==='number'&&Number.isSafeInteger(raw)?String(raw):raw;
    const max=key==='caption'?1200:key==='url'?2000:key==='title'?160:300;
    if(typeof value!=='string'||value.length>max||value.includes('\0')||(!value.trim()&&key!=='query'&&key!=='caption'))throw new Error('社交工具参数内容无效');
    if(key==='query'&&tool==='search_bilibili'&&!value.trim())throw new Error('请输入检索主题');
    if((key==='limit'&&!/^(?:[1-9]|10)$/.test(value))||(key==='commentLimit'&&!/^(?:[0-9]|10)$/.test(value)))throw new Error('读取数量超出范围');
    if(tool==='search_stickers'&&key==='limit'&&Number(value)>5)throw new Error('一次最多查找5张表情');
    if(key==='source'&&!['bilibili','baidu'].includes(value))throw new Error('热点来源请选择bilibili或baidu');
    if(tool==='browse_topics'&&key==='query'&&value.length>120)throw new Error('热点筛选主题请控制在120字以内');
    if(key==='minutes'&&value!=='pause'&&(!/^\d+$/.test(value)||Number(value)<15||Number(value)>1440))throw new Error('浏览间隔为15至1440分钟，或pause');
    out[key]=value.trim();
  }
  return out;
}
