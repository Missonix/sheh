/** Read-only accounting of the exact character prompt retained for each request.
 * Provider input usage is authoritative only for its own request. Component
 * token counts are estimates, never a tokenizer measurement or hidden thought.
 */
import type { Store } from './store.ts';
import { CHARACTER_CONTEXT_SECTIONS, type CharacterPromptRange } from './character-context-render.ts';
import { estimateContextTokens } from './context-budget.ts';
import { configuredModelRoute } from './providers/model-route.ts';

export interface CharacterContextConfiguration {
  version:1; modelId:string|null; contextWindow:number|null; maxOutputTokens:number|null; sections?:CharacterPromptRange[];
}
export interface CharacterContextCall {
  runId:string; ordinal:number|null; mode:string; status:string; startedAt:number; finishedAt:number|null;
  source:'character_call'|'legacy_memory_context'; modelId:string|null; configurationSource:'snapshot'|'missing';
}
export interface ContextFragment { path:string; text:string; bytes:number; start:number; end:number }
export interface ContextSection {
  id:string; label:string; tokens:number; estimatedTokens:number; bytes:number;
  percentOfInput:number; percentOfCapacity:number|null; text?:string; fragments?:ContextFragment[];
}
export interface CharacterContextAccounting {
  inputTokens:number|null; inputBasis:'provider'|'estimated'|'unavailable';
  allocationBasis:'estimated_weighted'|'estimated'|'unavailable'; promptBytes:number;
  contextWindow:number|null; maxOutputTokens:number|null; usedPercent:number|null; reservedPercent:number|null;
  remainingTokens:number|null; outputTokens:number|null; reasoningTokens:number|null; cachedInputTokens:number|null;
}
export interface CharacterContextReport {
  available:boolean; selected:CharacterContextCall|null; calls:CharacterContextCall[]; sections:ContextSection[];
  accounting:CharacterContextAccounting; currentConfigurationReference:Omit<CharacterContextConfiguration,'version'>|null; notes:string[];
}
type Row={run_id:string;ordinal:number|null;mode:string;status:string;started_at:number;finished_at:number|null;
  prompt:string;usage:string|null;configuration:string|null;source:CharacterContextCall['source']};
type JsonNode={start:number;end:number;value:unknown;members?:Array<{key:string;start:number;node:JsonNode}>;items?:JsonNode[]};
const SECTIONS=CHARACTER_CONTEXT_SECTIONS;
type SectionId=typeof SECTIONS[number][0];
const count=(value:unknown):number|null=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
const positive=(value:unknown):number|null=>{const n=count(value);return n!==null&&n>0?n:null;};
function object(value:unknown):Record<string,any>{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:{};}
function json(value:string|null):Record<string,any>{try{return object(JSON.parse(value??'null'));}catch{return {};}}

/** A bounded, deterministic display estimate, not the model's tokenizer. */
export function estimateCharacterContextTokens(text:string):number {return estimateContextTokens(text);}

/** Parse offsets in the ORIGINAL JSON. Re-serializing would change escaping,
 * whitespace and key overhead, preventing byte-exact source accounting. */
function parseNode(text:string,start:number,requireEnd=true):JsonNode {
  let position=start;
  const whitespace=()=>{while(/\s/.test(text[position]??'')&&position<text.length)position++;};
  const stringEnd=()=>{const beginning=position++;while(position<text.length){const char=text[position++];if(char==='\\')position++;else if(char==='"')return position;}throw new Error(`Unterminated JSON string at ${beginning}`);};
  const parse=(depth=0):JsonNode=>{
    if(depth>80)throw new Error('Context nesting exceeds accounting limit');
    whitespace();const beginning=position,char=text[position];
    if(char==='{'){
      position++;whitespace();const members:NonNullable<JsonNode['members']>=[];
      while(text[position]!=='}'){
        const memberStart=position;if(text[position]!=='"')throw new Error('Expected JSON member');
        const key=JSON.parse(text.slice(position,stringEnd()));whitespace();if(text[position++]!==':')throw new Error('Expected JSON colon');
        const node=parse(depth+1);members.push({key,start:memberStart,node});whitespace();
        if(text[position]===','){position++;whitespace();}else if(text[position]!=='}')throw new Error('Expected JSON separator');
      }
      position++;return{start:beginning,end:position,value:Object.fromEntries(members.map(member=>[member.key,member.node.value])),members};
    }
    if(char==='['){position++;whitespace();const items:JsonNode[]=[];while(text[position]!==']'){
      items.push(parse(depth+1));whitespace();if(text[position]===','){position++;whitespace();}else if(text[position]!==']')throw new Error('Expected JSON array separator');
    }position++;return{start:beginning,end:position,value:items.map(item=>item.value),items};}
    if(char==='"'){stringEnd();return{start:beginning,end:position,value:JSON.parse(text.slice(beginning,position))};}
    while(position<text.length&&!/[\s,}\]]/.test(text[position]!))position++;
    if(position===beginning)throw new Error('Invalid JSON value');
    return{start:beginning,end:position,value:JSON.parse(text.slice(beginning,position))};
  };
  const node=parse();whitespace();if(requireEnd&&position!==text.length)throw new Error('Trailing prompt data');
  // The offset parser is intentionally small; the platform JSON parser remains
  // the grammar authority (including rejection of trailing commas).
  JSON.parse(text.slice(start,requireEnd?undefined:node.end));return node;
}
function promptObject(prompt:string):JsonNode|null {
  const marker='角色收到的上下文：\n';let offset=prompt.indexOf(marker);
  while(offset>=0){try{const node=parseNode(prompt,offset+marker.length);if(node.members)return node;}catch{/* User content and old rule examples may contain the same marker. */}offset=prompt.indexOf(marker,offset+marker.length);}
  // Legacy buildPrompt ended with pretty JSON, without a marker. Only accept a
  // recognizable complete character input, never an arbitrary trailing example.
  const candidates=[...(prompt.startsWith('{')?[0]:[]),...Array.from(prompt.matchAll(/\n\n(?=\{)/g),match=>match.index!+2)];
  for(const start of candidates.reverse()){try{const node=parseNode(prompt,start),value=object(node.value);if(node.members&&value.trigger&&(value.persona||value.state))return node;}catch{/* Unknown prompt formats stay fully in Other. */}}
  return null;
}
function sectionFor(path:string[],value:unknown):SectionId|null {
  const top=path[0],field=path[1];
  if(top==='memoryContext'){
    if(!field)return null;
    if(field==='recent')return 'short_term_memory';
    if(field==='core'||field==='long')return 'long_term_memory';
    if(field==='topics'||field==='index')return 'memory_index';
    return 'other';
  }
  if(top==='recentExperience'){
    if(!field)return null;const kind=object(value).kind;
    if(['psychology','dream'].includes(kind))return 'historical_psychology';
    if(['speech','user_message'].includes(kind))return 'recent_conversation';
    return 'experiences';
  }
  if(top==='mind'){
    if(!field)return null;
    return ['focus','intentions','attention','concerns'].includes(field)?'plans':'self_state';
  }
  if(top==='conversation'){
    if(!field)return null;
    if(field==='newerInputs')return 'current_input';
    if(field==='reflectionTargets')return 'rules';
    if(field==='communicationStyle')return 'core_cognition';
    return 'plans';
  }
  if(['persona','cognition'].includes(top??''))return 'core_cognition';
  if(top==='memories')return 'long_term_memory';
  if(top==='recentMessages')return 'recent_conversation';
  if(top==='workspaceBriefs')return 'short_term_memory';
  if(['trigger','reminderRequest','previousError','firstImpression'].includes(top??''))return 'current_input';
  if(['state','rest','sleeping','notificationEnvironment','cognitiveLoad'].includes(top??''))return 'self_state';
  if(['understandings','cast'].includes(top??''))return 'understandings';
  if(['intentionContext','attentionPlan','conversation','cognitionControl','reminders','reminderOverview'].includes(top??''))return 'plans';
  if(top==='availableTools')return 'rules';
  return 'other';
}
/** New prompts carry host-generated offsets in the call snapshot. Never infer
 * boundaries from headings: user code or quotations may contain any heading. */
function validatedRanges(prompt:string,value:unknown):CharacterPromptRange[]|null {
  if(!Array.isArray(value)||!value.length||value.length>4096)return null;
  const ids=new Set<string>(SECTIONS.map(([id])=>id));let cursor=0;
  for(const range of value){
    if(!range||!ids.has(range.id)||typeof range.path!=='string'||range.path.length>240||!Number.isSafeInteger(range.start)||!Number.isSafeInteger(range.end)||range.start!==cursor||range.end<=range.start||range.end>prompt.length)return null;
    // UTF-16 offsets must not split an emoji/supplementary character.
    if(range.end<prompt.length&&/[\uD800-\uDBFF]/.test(prompt[range.end-1]??'')&&/[\uDC00-\uDFFF]/.test(prompt[range.end]??''))return null;
    cursor=range.end;
  }
  return cursor===prompt.length?value.map(range=>({id:range.id,path:range.path,start:range.start,end:range.end})):null;
}
export function partitionCharacterPrompt(prompt:string,sectionRanges?:unknown):{sections:Array<{id:SectionId;label:string;fragments:ContextFragment[];bytes:number;estimatedTokens:number}>;recognized:boolean} {
  const ranges:Array<{id:SectionId;path:string;start:number;end:number}>=[];
  const natural=validatedRanges(prompt,sectionRanges);
  // A modern snapshot with damaged offsets cannot be interpreted as a legacy
  // JSON prompt: the last thing in it may be literal JSON from the other person.
  const node=sectionRanges==null?promptObject(prompt):null;
  if(natural)ranges.push(...natural);
  const add=(id:SectionId,path:string,start:number,end:number)=>{if(end>start)ranges.push({id,path,start,end});};
  const visit=(current:JsonNode,path:string[],start=current.start):void=>{
    const id=sectionFor(path,current.value);
    if(id!==null){add(id,path.join('.'),start,current.end);return;}
    if(current.members)for(const member of current.members)visit(member.node,[...path,member.key],member.start);
    else if(current.items)current.items.forEach((item,index)=>visit(item,[...path,String(index)]));
    else add('other',path.join('.'),start,current.end);
  };
  if(node){
    // Conversation continuation data precedes the main JSON in the actual
    // prompt. Its drafts/new input are data, not part of the fixed rule budget.
    const marker='当前交流进展：',start=prompt.indexOf(marker);let control:JsonNode|undefined;
    if(start>=0&&start<node.start){try{
      const parsed=parseNode(prompt,start+marker.length,false),data=object(parsed.value);
      if(parsed.members&&parsed.end<node.start&&('episode' in data||'newerInputs' in data||'truncated' in data))control=parsed;
    }catch{/* Unrecognized historical preambles stay explicitly in rules. */}}
    if(control){add('rules','instructions',0,control.start);visit(control,['conversation']);add('rules','instructions',control.end,node.start);}
    else add('rules','instructions',0,node.start);
    for(const member of node.members!)visit(member.node,[member.key],member.start);
  }
  ranges.sort((a,b)=>a.start-b.start);const all:typeof ranges=[];let cursor=0;
  for(const range of ranges){if(range.start>cursor)all.push({id:'other',path:'structure',start:cursor,end:range.start});all.push(range);cursor=range.end;}
  if(cursor<prompt.length)all.push({id:'other',path:node?'structure':'unrecognized_prompt',start:cursor,end:prompt.length});
  const sections=SECTIONS.map(([id,label])=>{
    const fragments=all.filter(range=>range.id===id).map(range=>{const text=prompt.slice(range.start,range.end);return{path:range.path,text,bytes:Buffer.byteLength(text),start:range.start,end:range.end};});
    const text=fragments.map(fragment=>fragment.text).join('');
    return{id,label,fragments,bytes:Buffer.byteLength(text),estimatedTokens:estimateCharacterContextTokens(text)};
  });
  return{sections,recognized:natural!==null||node!==null};
}
function config(value:string|null):CharacterContextConfiguration|null {
  const data=json(value);if(data.version!==1)return null;
  return{version:1,modelId:typeof data.modelId==='string'?data.modelId:null,contextWindow:positive(data.contextWindow),maxOutputTokens:positive(data.maxOutputTokens),...(Array.isArray(data.sections)?{sections:data.sections}:{})};
}
function lastSentRoute(usage:Record<string,any>):Record<string,any>|undefined {
  return Array.isArray(usage.routeAttempts)
    ? usage.routeAttempts.findLast((attempt:unknown)=>['running','failed','completed'].includes(object(attempt).status))
    : undefined;
}
function summary(row:Row):CharacterContextCall {
  const snapshot=config(row.configuration),usage=json(row.usage);
  return{runId:row.run_id,ordinal:row.ordinal,mode:row.mode,status:row.status,startedAt:row.started_at,finishedAt:row.finished_at,
    source:row.source,modelId:lastSentRoute(usage)?.model??(typeof usage.model==='string'?usage.model:snapshot?.modelId??null),configurationSource:snapshot?'snapshot':'missing'};
}
function currentReference(store:Store):CharacterContextReport['currentConfigurationReference'] {
  if(store.config?.provider!=='openclaw')return null;
  const env=process.env,read=(name:string,fallback:number)=>{const raw=env[name]?.trim();return raw?(/^\d+$/.test(raw)?positive(Number(raw)):null):fallback;};
  return{modelId:configuredModelRoute(env),
    contextWindow:env.SSAI_MODEL_ID?.trim()?read('SSAI_MODEL_CONTEXT_WINDOW',32768):null,maxOutputTokens:read('SSAI_MODEL_MAX_OUTPUT_TOKENS',8192)};
}
function rows(store:Store):Row[] {
  // These SELECTs do not run migrations, prepare a new context, or contact models.
  const columns=store.db.prepare('PRAGMA table_info(character_calls)').all() as Array<{name:string}>;
  const configuration=columns.some(column=>column.name==='configuration')?'configuration':'NULL AS configuration';
  return store.db.prepare(`SELECT * FROM (
    SELECT run_id,ordinal,mode,status,started_at,finished_at,'' AS prompt,usage,${configuration},'character_call' AS source FROM character_calls
    UNION ALL
    SELECT m.run_id,NULL AS ordinal,'unknown' AS mode,r.status,m.created_at AS started_at,r.finished_at,'' AS prompt,NULL AS usage,NULL AS configuration,'legacy_memory_context' AS source
      FROM memory_contexts m JOIN runs r ON r.id=m.run_id WHERE r.purpose='character'
        AND NOT EXISTS (SELECT 1 FROM character_calls c WHERE c.run_id=m.run_id)
  ) ORDER BY started_at DESC,ordinal DESC,run_id DESC LIMIT 20`).all() as Row[];
}
function selectedRow(store:Store,runId?:string,ordinal?:number):Row|undefined {
  const columns=store.db.prepare('PRAGMA table_info(character_calls)').all() as Array<{name:string}>;
  const configuration=columns.some(column=>column.name==='configuration')?'configuration':'NULL AS configuration';
  const call=store.db.prepare(`SELECT run_id,ordinal,mode,status,started_at,finished_at,prompt,usage,${configuration},'character_call' AS source
    FROM character_calls ${runId===undefined?'':'WHERE run_id=?'} ${ordinal===undefined?'':'AND ordinal=?'} ORDER BY started_at DESC,ordinal DESC,run_id DESC LIMIT 1`).get(...(runId===undefined?[]:ordinal===undefined?[runId]:[runId,ordinal])) as Row|undefined;
  if(call)return call;
  if(ordinal!==undefined)return undefined;
  return store.db.prepare(`SELECT m.run_id,NULL AS ordinal,'unknown' AS mode,r.status,m.created_at AS started_at,r.finished_at,m.prompt,NULL AS usage,NULL AS configuration,'legacy_memory_context' AS source
    FROM memory_contexts m JOIN runs r ON r.id=m.run_id WHERE ${runId===undefined?'':'m.run_id=? AND '}r.purpose='character'
      AND NOT EXISTS (SELECT 1 FROM character_calls c WHERE c.run_id=m.run_id) ORDER BY m.created_at DESC,m.run_id DESC LIMIT 1`).get(...(runId===undefined?[]:[runId])) as Row|undefined;
}
function report(store:Store,details:boolean,runId?:string,ordinal?:number):CharacterContextReport {
  const recent=rows(store),row=selectedRow(store,runId,ordinal),calls=recent.map(summary);
  const accounting:CharacterContextAccounting={inputTokens:null,inputBasis:'unavailable',allocationBasis:'unavailable',promptBytes:0,
    contextWindow:null,maxOutputTokens:null,usedPercent:null,reservedPercent:null,remainingTokens:null,outputTokens:null,reasoningTokens:null,cachedInputTokens:null};
  const base={available:Boolean(row),selected:row?summary(row):null,calls,sections:[] as ContextSection[],accounting,currentConfigurationReference:currentReference(store),notes:[] as string[]};
  if(!row){base.notes.push(runId?'未找到这次角色调用的上下文快照。':'还没有记录角色模型调用；发起实际思考后才会生成快照。');return base;}
  if(!calls.some(call=>call.runId===row.run_id&&call.ordinal===row.ordinal))calls.unshift(summary(row));
  const snapshot=config(row.configuration),usage=json(row.usage),partition=partitionCharacterPrompt(row.prompt,snapshot?.sections);
  const route=lastSentRoute(usage), receipt=route??usage;
  const estimated=partition.sections.reduce((total,section)=>total+section.estimatedTokens,0),reported=count(receipt.inputTokens);
  const input=reported??estimated;
  Object.assign(accounting,{inputTokens:input,inputBasis:reported!==null?'provider':'estimated',allocationBasis:reported!==null?'estimated_weighted':'estimated',
    promptBytes:Buffer.byteLength(row.prompt),contextWindow:positive(route?.contextWindow)??snapshot?.contextWindow??null,maxOutputTokens:positive(route?.maxOutputTokens)??snapshot?.maxOutputTokens??null,
    outputTokens:count(receipt.outputTokens),reasoningTokens:count(receipt.reasoningTokens),cachedInputTokens:count(receipt.cachedInputTokens)});
  // Largest-remainder allocation preserves the provider's exact input total,
  // including a reported zero, without claiming exact per-field tokenization.
  const weights=partition.sections.map(section=>section.estimatedTokens),sum=weights.reduce((a,b)=>a+b,0);
  const quotas=weights.map(weight=>sum?input*weight/sum:0),allocations=quotas.map(Math.floor);
  if(sum){let remaining=input-allocations.reduce((a,b)=>a+b,0);const order=quotas.map((value,index)=>({index,fraction:value-allocations[index]!})).sort((a,b)=>b.fraction-a.fraction||a.index-b.index);for(let index=0;remaining>0;remaining--,index++)allocations[order[index%order.length]!.index]!++;}
  else allocations[allocations.length-1]=input;
  const capacity=accounting.contextWindow;
  if(capacity!==null){accounting.usedPercent=input/capacity*100;accounting.reservedPercent=accounting.maxOutputTokens===null?null:accounting.maxOutputTokens/capacity*100;accounting.remainingTokens=accounting.maxOutputTokens===null?null:Math.max(0,capacity-input-accounting.maxOutputTokens);}
  base.sections=partition.sections.map((section,index)=>({id:section.id,label:section.label,tokens:allocations[index]!,estimatedTokens:section.estimatedTokens,bytes:section.bytes,
    percentOfInput:input?allocations[index]!/input*100:0,percentOfCapacity:capacity===null?null:allocations[index]!/capacity*100,
    ...(details?{text:section.fragments.map(fragment=>fragment.text).join(''),fragments:section.fragments}:{})}));
  base.notes.push(reported!==null?'输入总量采用这一次调用的提供方回执；各来源按文本估算权重分摊，包含请求封装差额，不是逐项精确分词。':'这一次调用尚无输入用量回执；总量及各来源为文本估算（汉字等约 1 token，其余按 UTF-8 字节约 4:1），并非模型精确分词。');
  base.notes.push('输出预留独立显示，不计入已用输入；本次输出及推理用量不属于历史心理输入。容量是本次请求的项目配置，不代表自动核验过的厂商上限。');
  if(route && usage.routeAttempts.length>1)base.notes.push(`本次上下文按最后发出请求的模型 ${route.model} 展示。各次请求的用量见运行诊断的模型调用记录。`);
  if(!snapshot && !route)base.notes.push('这条旧记录没有保存模型容量和输出预算；当前配置仅供参考，不用于计算历史占比。');
  if(row.source==='legacy_memory_context')base.notes.push('旧记录仅保留整轮最后的输入快照，无法还原每次调用；未使用整轮累计用量代替单次用量。');
  if(!partition.recognized)base.notes.push('无法识别此旧版提示词的分区结构，原文完整归入“其他结构与时间”。');
  if(row.status==='running')base.notes.push('请求仍在进行中，展示已保存的本次输入；用量回执返回后才能核对总量。');
  if(capacity!==null&&input+(accounting.maxOutputTokens??0)>capacity)base.notes.push('本次输入与输出预留合计超过保存的配置容量，请结合实际调用结果检查配置。');
  return base;
}
export function characterContextOverview(store:Store):CharacterContextReport{return report(store,false);}
export function characterContextDetail(store:Store,runId?:string,ordinal?:number):CharacterContextReport{
  if(runId!==undefined&&(typeof runId!=='string'||!runId.trim()||runId.length>240))throw new Error('运行 ID 无效');
  if(ordinal!==undefined&&(!Number.isSafeInteger(ordinal)||ordinal<1||runId===undefined))throw new Error('调用序号必须是正整数并同时指定运行 ID');
  return report(store,true,runId,ordinal);
}
