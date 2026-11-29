import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { renderCharacterContext, renderWorkingMemory, renderWorkingMemoryDialog, workingMemoryViewState } from '../public/admin/context-view.js';

class Element {
  tag:string;className:string;text:string;dataset:Record<string,string>={};style:any={setProperty(key:string,value:string){this[key]=value;}};attributes:Record<string,string>={};children:Element[]=[];listeners:Record<string,Function>={};open=false;value='';selected=false;
  constructor(tag:string,cls='',text:unknown=''){this.tag=tag;this.className=cls;this.text=String(text??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  addEventListener(key:string,callback:Function){this.listeners[key]=callback;}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
function flatten(element:Element):Element[]{return [element,...element.children.flatMap(flatten)];}
function ui(){
  const clicks:any[]=[],node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);
  const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};
  return {node,add,clicks,button:(label:string,key:string,callback:Function,cls='')=>{const el=node('button',`button ${cls}`,label);el.dataset.focusKey=key;el.addEventListener('click',callback);return el;},badge:(label:string)=>node('span','',label),time:(at:unknown)=>String(at??'—'),openWorkingMemory:(id:string)=>clicks.push(id),closeWorkingMemory:()=>clicks.push('close'),refreshWorkingMemory:()=>clicks.push('refresh')};
}
function workspace(version=1){return {available:true,version,updatedAt:100+version,budgetBytes:48000,usedBytes:12000,remainingBytes:36000,usedPercent:25,estimatedTokens:4200,sections:[{id:'conversation',label:'近期对话',bytes:9000,estimatedTokens:3000,percentOfUsed:75,text:`当前对话内容 ${version}`},{id:'brief',label:'整理后的想法',bytes:3000,estimatedTokens:1200,percentOfUsed:25,text:'仍在惦记的事情'}],maintenance:{status:'requested',lastFreedBytes:3000,lastFinishedAt:90},pressure:{level:'normal'},modelContextWindow:1000000};}

test('token capacity shows one configured window with actual reserve bands and selected material highlight',()=>{
  const data={...workspace(),accountingVersion:2,windowTokens:1000000,capacityTokens:950000,usedTokens:10000,freeTokens:940000,
    selectedTokens:4000,attention:{selectedAt:100},reservedTokens:{protocol:10000,output:8000,safety:32000,total:50000},
    sections:[{id:'conversation',label:'近期对话',bytes:9000,tokens:6000,selectedTokens:4000,text:'自然的交流记录'},
      {id:'brief',label:'经历大意',bytes:3000,tokens:4000,selectedTokens:0,text:'自然的回忆'}]};
  const h=ui(),output=renderWorkingMemory({workingMemory:data},h),elements=flatten(output);
  assert.match(output.textContent,/1,000,000 tokens/);assert.match(output.textContent,/940,000 tokens/);
  assert.doesNotMatch(output.textContent,/48,000|12,000|字节/);
  assert.match(output.textContent,/未实测上限/);assert.match(output.textContent,/分项为 token 估算/);
  assert.match(output.textContent,/4,000 tokens/);
  const track=elements.find(el=>el.className==='working-memory-capacity-bar')!;
  assert.equal(track.children.reduce((sum,el)=>sum+Number.parseFloat(el.style.width),0),100);
  const conversation=elements.find(el=>el.dataset.focusKey==='working-memory-segment-conversation')!;
  assert.equal(conversation.dataset.attention,'selected');assert.equal(Number.parseFloat(conversation.style.width),.6);
  const modal=renderWorkingMemoryDialog({workingMemory:data},h,{...workingMemoryViewState(),open:true,sectionId:'conversation',data});
  assert.match(modal.textContent,/6,000 tokens/);assert.doesNotMatch(modal.textContent,/9,000 字节/);
  const initial=renderWorkingMemory({workingMemory:{...data,attention:{selectedAt:null},selectedTokens:0}},h);
  assert.match(initial.textContent,/下一轮思考后/);assert.doesNotMatch(initial.textContent,/0 tokens 曾被最近一轮选用/);
});

test('character context contains only the persistent workspace without a second model context container',()=>{
  const h=ui(),data=workspace(),result=renderCharacterContext({workingMemory:data},h,workingMemoryViewState());
  const first=flatten(result).find(element=>element.attributes['aria-label']==='角色当前上下文')!;
  for(const text of ['角色当前上下文','12,000','48,000','36,000','近期对话','整理后的想法'])assert.ok(first.textContent.includes(text),text);
  assert.doesNotMatch(first.textContent,/本次输入|本次调用|当前对话内容/);
  assert.equal(flatten(result).some(element=>element.className==='context-call-disclosure'),false);
  assert.doesNotMatch(result.textContent,/角色模型上下文|展开下方/);
  const source=flatten(first).find(el=>el.dataset.focusKey==='working-memory-source-conversation')!;source.listeners.click();assert.deepEqual(h.clicks,['conversation']);
});

test('working section dialog tracks current contents without inserting details into the capacity card',()=>{
  const previous=workspace(1),next=workspace(2),state={...workingMemoryViewState(),open:true,sectionId:'conversation',data:previous};
  const card=renderWorkingMemory({workingMemory:previous},ui(),state);
  assert.doesNotMatch(card.textContent,/当前对话内容 1/);assert.equal(flatten(card).some(el=>el.className.includes('working-memory-content')),false);
  const initial=renderWorkingMemoryDialog({workingMemory:previous},ui(),state);
  assert.equal(initial.tag,'div','the application owns the stable native dialog host');
  const initialContent=flatten(initial).find(el=>el.className==='context-content working-memory-content')!;
  assert.match(initialContent.textContent,/当前对话内容 1/);
  state.data=next;
  const updated=renderWorkingMemoryDialog({workingMemory:next},ui(),state),updatedContent=flatten(updated).find(el=>el.className==='context-content working-memory-content')!;
  assert.match(updatedContent.textContent,/当前对话内容 2/);assert.equal(initialContent.dataset.scrollKey,updatedContent.dataset.scrollKey);
  assert.equal(state.sectionId,'conversation');
});

test('one capacity bar uses total budget as its denominator and makes free capacity noninteractive',()=>{
  const h=ui(),data=workspace(),card=renderWorkingMemory({workingMemory:data},h),elements=flatten(card);
  const bars=elements.filter(el=>el.className==='working-memory-capacity-bar');assert.equal(bars.length,1);
  const segments=flatten(bars[0]).filter(el=>el.dataset.focusKey?.startsWith('working-memory-segment-'));
  assert.deepEqual(segments.map(el=>Number.parseFloat(el.style.width)),[18.75,6.25]);
  const free=flatten(bars[0]).find(el=>el.className==='working-memory-free')!;
  assert.equal(Number.parseFloat(free.style.width),75);assert.notEqual(free.tag,'button');assert.equal(free.listeners.click,undefined);
  assert.equal(segments.reduce((sum,el)=>sum+Number.parseFloat(el.style.width),0)+Number.parseFloat(free.style.width),100);
  const conversation=elements.find(el=>el.dataset.focusKey==='working-memory-source-conversation')!;
  assert.match(conversation.attributes['aria-label'],/容量/);assert.match(conversation.attributes['aria-label'],/18\.8%/);
  segments[0].listeners.click();assert.deepEqual(h.clicks,['conversation']);
});

test('zero-byte sections stay inspectable in the legend but create no invisible bar targets',()=>{
  const h=ui(),data=workspace();data.sections.push({id:'empty',label:'尚未形成的长期线索',bytes:0,estimatedTokens:0,percentOfUsed:0,text:''});
  const elements=flatten(renderWorkingMemory({workingMemory:data},h));
  assert.equal(elements.some(el=>el.dataset.focusKey==='working-memory-segment-empty'),false);
  const zero=elements.find(el=>el.dataset.focusKey==='working-memory-source-empty')!;assert.ok(zero);assert.match(zero.attributes['aria-label'],/0 字节/);
  zero.listeners.click();assert.deepEqual(h.clicks,['empty']);
  const empty=renderWorkingMemoryDialog({workingMemory:data},h,{...workingMemoryViewState(),open:true,sectionId:'empty',data});
  assert.match(empty.textContent,/当前为空/);assert.doesNotMatch(empty.textContent,/当前对话内容/);
});

test('high load suggests automatic organization and autonomous rest, without inventing a forced sleep transition',()=>{
  const data=workspace();data.pressure.level='high';data.maintenance.status='high_load';
  const text=renderWorkingMemory({workingMemory:data},ui()).textContent;
  assert.match(text,/高负荷，等待后台整理/);assert.match(text,/是否休息由角色自主决定/);assert.doesNotMatch(text,/强制睡眠|已经睡着|必须睡觉/);
  const empty=renderWorkingMemory({},ui()).textContent;assert.match(empty,/工作区尚未建立/);assert.doesNotMatch(empty,/48,000|0 字节/);
});

test('overflow remains numerically visible while the capacity graphic is bounded',()=>{
  const data={...workspace(),usedBytes:50000,remainingBytes:0,overflowBytes:2000,usedPercent:104.1667};
  data.sections[0].bytes=40000;data.sections[1].bytes=10000;
  const output=renderWorkingMemory({workingMemory:data},ui());
  assert.match(output.textContent,/104.2%/);assert.match(output.textContent,/超出预算 2,000 字节/);
  const elements=flatten(output),segments=elements.filter(el=>el.dataset.focusKey?.startsWith('working-memory-segment-'));
  assert.deepEqual(segments.map(el=>Number.parseFloat(el.style.width)),[80,20]);
  const free=elements.find(el=>el.className==='working-memory-free');assert.ok(!free||Number.parseFloat(free.style.width)===0);
  const conversation=elements.find(el=>el.dataset.focusKey==='working-memory-source-conversation')!;
  assert.match(conversation.attributes['aria-label'],/83.3%/,'the true capacity percentage is preserved even when the graphic is normalized');
});

test('workspace JSON lines are formatted separately without altering stored text or byte accounting',()=>{
  const data=workspace(),original='{"text":"第一段感受","at":100}\n{"text":"另一段感受","at":200}';data.sections[0].text=original;
  const state={...workingMemoryViewState(),open:true,sectionId:'conversation',data};
  const output=renderWorkingMemoryDialog({workingMemory:data},ui(),state);
  assert.equal(flatten(output).filter(item=>item.className==='context-fragment').length,2);assert.match(output.textContent,/内容 1/);assert.match(output.textContent,/内容 2/);
  assert.equal(data.sections[0].text,original);assert.equal(data.sections[0].bytes,9000);
});

test('dialog keeps the selected readable snapshot during loading and exposes retry without changing the card',()=>{
  const h=ui(),previous=workspace(1),next=workspace(2),state={...workingMemoryViewState(),open:true,sectionId:'conversation',data:previous,loading:true};
  const loading=renderWorkingMemoryDialog({workingMemory:next},h,state);
  assert.match(loading.textContent,/当前对话内容 1/);assert.doesNotMatch(loading.textContent,/当前对话内容 2/);
  const before=flatten(loading).find(el=>el.className==='context-content working-memory-content')!;
  state.loading=false;state.error='临时读取故障';
  const failed=renderWorkingMemoryDialog({workingMemory:next},h,state),after=flatten(failed).find(el=>el.className==='context-content working-memory-content')!;
  assert.equal(before.dataset.scrollKey,after.dataset.scrollKey);assert.match(failed.textContent,/临时读取故障/);assert.match(failed.textContent,/当前对话内容 1/);
  flatten(failed).find(el=>el.dataset.focusKey==='working-memory-retry')!.listeners.click();assert.deepEqual(h.clicks,['refresh']);
  assert.equal(state.data,previous);assert.equal(state.sectionId,'conversation');
});

test('dialog section selection and closing use the existing workspace controls',()=>{
  const h=ui(),data=workspace(),state={...workingMemoryViewState(),open:true,sectionId:'conversation',data};
  const elements=flatten(renderWorkingMemoryDialog({workingMemory:data},h,state));
  const selector=elements.find(el=>el.dataset.focusKey==='working-memory-dialog-section')!;assert.ok(selector);
  selector.value='brief';selector.listeners.change();
  elements.find(el=>el.dataset.focusKey==='working-memory-close')!.listeners.click();
  assert.deepEqual(h.clicks,['brief','close']);assert.equal(state.sectionId,'conversation','rendering and DOM callbacks do not mutate the provided snapshot');
});

test('workspace maintenance describes pending work, failures and disabled work without quota waits',()=>{
  const data:any=workspace();data.maintenance={status:'pending',lastFreedBytes:0,lastFinishedAt:null,nextAttemptAt:400,budget:{used:12,limit:null}};
  const waiting=renderWorkingMemory({workingMemory:data},ui()).textContent;assert.match(waiting,/等待后台整理/);assert.match(waiting,/下次尝试 400/);assert.doesNotMatch(waiting,/额度|上次释放/);
  data.maintenance={status:'failed',error:'测试故障',nextAttemptAt:500};const failed=renderWorkingMemory({workingMemory:data},ui()).textContent;assert.match(failed,/测试故障/);assert.match(failed,/下次尝试 500/);
  data.maintenance={status:'disabled'};data.pressure.level='high';assert.match(renderWorkingMemory({workingMemory:data},ui()).textContent,/后台整理已关闭/);
});

const app=readFileSync(new URL('../public/admin/app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('function openWorkingMemory('),app.indexOf('function openCharacterContext('));
function controller(){
  const requests:any[]=[],context:any={view:{id:'character',page:'character',workingMemory:workingMemoryViewState()},overview:workspace(),current:()=>({workingMemory:context.overview}),renderPage:()=>{},URLSearchParams,request:(path:string)=>new Promise((resolve,reject)=>requests.push({path,resolve,reject}))};
  vm.runInNewContext(source,context);return {context,requests};
}

test('workspace content is fetched only on demand and on revisions, preserves selected section, and uses no model request',async()=>{
  const {context,requests}=controller();context.syncWorkingMemory(context.overview);assert.equal(requests.length,0);
  context.openWorkingMemory('conversation');assert.equal(requests.length,1);assert.equal(requests[0].path,'/api/working-memory?id=character');
  requests[0].resolve(workspace());await new Promise(resolve=>setImmediate(resolve));
  context.syncWorkingMemory(context.overview);assert.equal(requests.length,1);
  context.openWorkingMemory('brief');assert.equal(requests.length,1,'all section text is already in the current container snapshot');
  context.overview=workspace(2);const update=context.syncWorkingMemory(context.overview);
  assert.equal(context.view.workingMemory.data.version,1,'old readable text remains visible during the next fetch');
  requests[1].resolve(workspace(2));await update;
  assert.equal(context.view.workingMemory.sectionId,'brief');assert.equal(context.view.workingMemory.data.version,2);
});

test('working context late fetches are discarded after closing or changing character',async()=>{
  const {context,requests}=controller();context.openWorkingMemory('conversation');context.closeWorkingMemory();requests[0].resolve(workspace());await new Promise(resolve=>setImmediate(resolve));
  assert.equal(context.view.workingMemory.data,null);assert.equal(context.view.workingMemory.open,false);
  context.openWorkingMemory('conversation');context.view.id='another';requests[1].resolve(workspace());await new Promise(resolve=>setImmediate(resolve));
  assert.equal(context.view.workingMemory.data,null);
});

test('failed workspace refresh retains current text and retries only through explicit action or a later version',async()=>{
  const {context,requests}=controller();Object.assign(context.view.workingMemory,{open:true,sectionId:'conversation',data:workspace()});context.overview=workspace(2);
  const update=context.syncWorkingMemory(context.overview);requests[0].reject(new Error('读取暂时失败'));await update;
  assert.equal(context.view.workingMemory.data.version,1);context.syncWorkingMemory(context.overview);assert.equal(requests.length,1);
  const output=renderWorkingMemoryDialog({workingMemory:context.overview},ui(),context.view.workingMemory).textContent;assert.match(output,/当前对话内容 1/);assert.match(output,/重新读取/);
  const retry=context.refreshWorkingMemory(true);requests[1].resolve(workspace(2));await retry;assert.equal(context.view.workingMemory.data.version,2);
});
