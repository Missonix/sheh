import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { characterContextState, contextCallKey, renderCharacterCallContext as renderCharacterContext } from '../public/admin/context-view.js';
import { renderCharacter, renderDiagnostics } from '../public/admin/views.js';

class Element {
  tag:string;className:string;text:string;dataset:Record<string,string>={};style:any={setProperty(key:string,value:string){this[key]=value;}};attributes:Record<string,string>={};children:Element[]=[];listeners:Record<string,Function>={};value='';selected=false;
  constructor(tag:string,cls='',text:unknown=''){this.tag=tag;this.className=cls;this.text=String(text??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  addEventListener(key:string,callback:Function){this.listeners[key]=callback;}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
function flatten(element:Element):Element[]{return [element,...element.children.flatMap(flatten)];}
function ui(){
  const selected:any[]=[],node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);
  const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};
  return {node,add,selected,button:(label:string,key:string,callback:Function,cls='')=>{const el=node('button',`button ${cls}`,label);el.dataset.focusKey=key;el.addEventListener('click',callback);return el;},badge:(label:string)=>node('span','',label),time:(at:unknown)=>String(at??'—'),openCharacterContext:(id:string)=>selected.push(id),selectCharacterContext:(call:any)=>selected.push(call),closeCharacterContext:()=>selected.push('close'),
    empty:(title:string,description:string)=>node('div','',`${title} ${description}`),definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),parsed:(value:any)=>typeof value==='string'?JSON.parse(value):value??{},details:()=>node('div'),online:true,busy:false,refreshing:false,control:()=>{},refreshData:()=>{},switchDiagnosticsTab:()=>{}};
}
function snapshot(runId='run',ordinal:number|null=1){
  const selected={runId,ordinal,mode:ordinal===2?'deep':'shallow',status:'completed',startedAt:100,finishedAt:110,modelId:'fixture-model',source:'character_call',configurationSource:'snapshot'};
  return {available:true,selected,calls:[selected],accounting:{inputTokens:1200,inputBasis:'provider',allocationBasis:'estimated_weighted',promptBytes:1000,contextWindow:10000,maxOutputTokens:1000,usedPercent:12,reservedPercent:10,remainingTokens:7800},sections:[{id:'recent',label:'短期记忆',tokens:900,percentOfInput:75,percentOfCapacity:9,text:'这次实际送入的近期内容',fragments:[{path:'recent',text:'这次实际送入的近期内容'}]},{id:'psychology',label:'心理与当前状态',tokens:300,percentOfInput:25,percentOfCapacity:3,text:'想继续理解这件事',fragments:[]},{id:'long',label:'长期记忆',tokens:0,percentOfInput:0,percentOfCapacity:0,text:'',fragments:[]}],notes:['来源分项按文本权重估算。']};
}

test('context overview separates provider input, output reserve and proportional input sources; text loads on demand',()=>{
  const h=ui(),data=snapshot(),panel=renderCharacterContext({characterContext:data},h);
  for(const copy of ['单次模型调用','服务商回报','1,200','10,000 tokens','输入占用 12.0%','输出预留 1,000 tokens','可用余量 7,800 tokens','短期记忆','75.0%','长期记忆','分项为估算'])assert.ok(panel.textContent.includes(copy),copy);
  assert.doesNotMatch(panel.textContent,/这次实际送入的近期内容/,'overview never renders prompt text before inspection');
  const source=flatten(panel).find(el=>el.dataset.focusKey==='character-context-source-recent')!;
  assert.equal(source.attributes['aria-pressed'],'false');source.listeners.click();assert.deepEqual(h.selected,['recent']);
  assert.equal(flatten(panel).filter(el=>el.className==='button context-segment').length,2,'zero-size sections remain in source list, not invisible chart buttons');
});

test('unknown historical capacity stays unknown, and estimates and empty state never masquerade as actual provider counts',()=>{
  const data:any=snapshot();Object.assign(data.accounting,{inputBasis:'estimated',contextWindow:null,usedPercent:null});
  data.currentConfigurationReference={modelId:'current-model',contextWindow:1000000};
  const text=renderCharacterContext({characterContext:data},ui()).textContent;
  assert.match(text,/本次输入 · 估算/);assert.match(text,/约 1,200/);assert.match(text,/此调用未保存当时的容量设置/);assert.match(text,/当前配置仅供参考/);assert.doesNotMatch(text,/输入占用/);
  const empty=renderCharacterContext({characterContext:{available:false,currentConfigurationReference:{modelId:null,contextWindow:null}}},ui()).textContent;
  assert.match(empty,/尚无已采集/);assert.match(empty,/模型未配置/);assert.doesNotMatch(empty,/0 tokens/);
});

test('open content stays on selected single call when a newer shallow or deep call arrives',()=>{
  const h=ui(),previous=snapshot('same-run',1),latest=snapshot('same-run',2);
  latest.calls=[latest.selected,previous.selected];latest.sections[0].text='新深思内容';
  const state={...characterContextState(),open:true,call:previous.selected,data:previous,sectionId:'recent'};
  const panel=renderCharacterContext({characterContext:latest},h,state);
  assert.match(panel.textContent,/这次实际送入的近期内容/);assert.doesNotMatch(panel.textContent,/新深思内容/);assert.match(panel.textContent,/有更新的调用/);
  const select=flatten(panel).find(el=>el.tag==='select')!;
  assert.equal(select.children.find(el=>el.selected)?.value,contextCallKey(previous.selected));
  select.value=contextCallKey(latest.selected);select.listeners.change();assert.equal(h.selected[0],latest.selected);
  const content=flatten(panel).find(el=>el.className==='context-content')!;
  assert.equal(content.dataset.scrollKey,`character-context-content-${contextCallKey(previous.selected)}-recent`,'polling retains a stable key for content scroll');
  const rerender=renderCharacterContext({characterContext:latest},h,state);
  assert.equal(flatten(rerender).find(el=>el.className==='context-content')!.dataset.scrollKey,content.dataset.scrollKey);
});

test('same-call completion refreshes input accounting without replacing an inspected prompt',()=>{
  const data:any=snapshot(),latest:any=snapshot();data.accounting.inputBasis='estimated';data.accounting.inputTokens=1100;data.selected.status='running';
  const state={...characterContextState(),open:true,call:data.selected,data,sectionId:'recent'};
  const panel=renderCharacterContext({characterContext:latest},ui(),state);
  assert.match(panel.textContent,/服务商回报/);assert.match(panel.textContent,/1,200/);assert.match(panel.textContent,/这次实际送入的近期内容/);
});

test('multiple source fragments are separated and readable without changing original snapshot accounting or text',()=>{
  const data=snapshot(),original='"first":{"feeling":"在意"}"second":["想听听"]';
  data.sections[0].text=original;data.sections[0].fragments=[{path:'first',text:'"first":{"feeling":"在意"}'},{path:'second',text:'"second":["想听听"]'}];
  const state={...characterContextState(),open:true,call:data.selected,data,sectionId:'recent'};
  const panel=renderCharacterContext({characterContext:data},ui(),state),pieces=flatten(panel).filter(el=>el.className==='context-fragment');
  assert.equal(pieces.length,2);assert.match(pieces[0].textContent,/片段 1/);assert.match(pieces[1].textContent,/片段 2/);
  assert.ok(pieces[0].textContent.includes('\n'));assert.equal(data.sections[0].text,original);assert.equal(data.sections[0].tokens,900);
  assert.match(panel.textContent,/计数始终依据原始请求/);
});

test('single-call inspection lives only in the diagnostics model tab and renders even when the run list is empty',()=>{
  const data=snapshot(),state={...characterContextState(),open:true,call:data.selected,data,sectionId:'recent'};
  const workspace={available:true,version:1,budgetBytes:48000,usedBytes:6000,remainingBytes:42000,usedPercent:12.5,sections:[],maintenance:{status:'idle'},pressure:{level:'normal'}};
  const detail={characterContext:data,workingMemory:workspace,runs:[]};
  const character=renderCharacter(detail,ui());
  assert.equal(flatten(character).filter(element=>element.attributes['aria-label']==='角色当前上下文').length,1);
  assert.doesNotMatch(character.textContent,/单次模型调用|角色模型上下文|服务商回报|这次实际送入的近期内容/);
  const diagnostics=renderDiagnostics(detail,ui(),{tab:'runs'},state);
  assert.match(diagnostics.textContent,/单次模型调用/);assert.match(diagnostics.textContent,/这次实际送入的近期内容/);
  assert.doesNotMatch(diagnostics.textContent,/角色当前上下文|持续工作区/);
  assert.equal(flatten(diagnostics).filter(element=>element.attributes.role==='tab'&&element.textContent==='模型调用').length,1);
  for(const tab of ['events','actions','reminders'])assert.doesNotMatch(renderDiagnostics(detail,ui(),{tab},state).textContent,/单次模型调用|这次实际送入的近期内容/);
  const legacy=renderDiagnostics({},ui(),{tab:'runs'});
  assert.match(legacy.textContent,/尚无已采集的角色模型调用/);assert.doesNotMatch(legacy.textContent,/0 tokens/);
});

test('diagnostics keeps actionable run errors before call accounting and historical runs after it',()=>{
  const detail={characterContext:snapshot(),events:[{id:'active-event',status:'failed',kind:'user_message',created_at:200}],runs:[
    {id:'failed-run',event_id:'active-event',status:'failed',started_at:200,finished_at:210,error:'本轮仍待处理的调用错误'},
    {id:'done-run',event_id:'old-event',status:'completed',started_at:100,finished_at:110,decision:{summary:'已经结束的旧调用'}},
  ]};
  const output=renderDiagnostics(detail,ui(),{tab:'runs'}).textContent;
  const failure=output.indexOf('本轮仍待处理的调用错误'),call=output.indexOf('单次模型调用'),history=output.indexOf('历史模型调用');
  assert.ok(failure>=0&&failure<call,'current failures must stay ahead of optional usage inspection');
  assert.ok(call<history&&history<output.indexOf('已经结束的旧调用'),'history remains available after the call audit');
});

const app=readFileSync(new URL('../public/admin/app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('function openCharacterContext('),app.indexOf('function setMemoryQuery('));
function controller(){
  const requests:any[]=[];
  const context:any={view:{id:'first',page:'diagnostics',diagnostics:{tab:'runs'},characterContext:characterContextState()},current:()=>({characterContext:snapshot()}),renders:0,renderPage:()=>{context.renders++;},contextCallKey,URLSearchParams,request:(path:string)=>new Promise((resolve,reject)=>requests.push({path,resolve,reject}))};
  vm.runInNewContext(source,context);return {context,requests};
}

test('late context loads cannot replace a newly selected call, a different instance or closed inspection',async()=>{
  const {context,requests}=controller(),first=snapshot(),second=snapshot('run',2);
  const a=context.selectCharacterContext(first.selected),b=context.selectCharacterContext(second.selected);
  assert.match(requests[0].path,/runId=run&ordinal=1/);assert.match(requests[1].path,/ordinal=2/);
  requests[1].resolve(second);await b;requests[0].resolve(first);await a;
  assert.equal(context.view.characterContext.data,second);
  const c=context.selectCharacterContext(first.selected);context.view.id='different';requests[2].resolve(first);await c;assert.equal(context.view.characterContext.data,null);
  context.view.id='first';const d=context.selectCharacterContext(first.selected);context.closeCharacterContext();requests[3].resolve(first);await d;
  assert.equal(context.view.characterContext.open,false);assert.equal(context.view.characterContext.data,null);
});

test('call details and failure recovery repaint immediately in the diagnostics model tab',async()=>{
  const {context,requests}=controller(),data=snapshot();
  const loading=context.selectCharacterContext(data.selected),beforeSuccess=context.renders;
  requests[0].resolve(data);await loading;assert.equal(context.renders,beforeSuccess+1);
  const failing=context.selectCharacterContext(data.selected,true),beforeFailure=context.renders;
  requests[1].reject(new Error('诊断详情临时不可读'));await failing;assert.equal(context.renders,beforeFailure+1);
  assert.equal(context.view.characterContext.error,'诊断详情临时不可读');
  const retry=context.selectCharacterContext(data.selected,true),beforeRetry=context.renders;
  requests[2].resolve(data);await retry;assert.equal(context.renders,beforeRetry+1);assert.equal(context.view.characterContext.error,'');
});

test('a call fetch completing after navigation preserves its selection without repainting another tab or page',async()=>{
  const {context,requests}=controller(),data=snapshot();
  const loading=context.selectCharacterContext(data.selected);context.view.diagnostics.tab='events';const before=context.renders;
  requests[0].resolve(data);await loading;assert.equal(context.renders,before);assert.equal(context.view.diagnostics.tab,'events');assert.equal(context.view.characterContext.data,data);
  context.view.diagnostics.tab='runs';context.openCharacterContext('recent');
  assert.equal(requests.length,1,'returning to the model tab reuses the selected exact snapshot');assert.equal(context.renders,before+1);
  const failing=context.selectCharacterContext(data.selected,true);context.view.page='character';const beforeFailure=context.renders;
  requests[1].reject(new Error('暂时失败'));await failing;assert.equal(context.renders,beforeFailure);assert.equal(context.view.page,'character');assert.equal(context.view.characterContext.call.runId,data.selected.runId);
});

test('failed detail request offers retry and does not replace the requested snapshot with the latest',async()=>{
  const {context,requests}=controller(),data=snapshot('old-run');
  const pending=context.selectCharacterContext(data.selected);requests[0].reject(new Error('读取超时'));await pending;
  assert.equal(context.view.characterContext.loading,false);assert.equal(context.view.characterContext.error,'读取超时');
  const panel=renderCharacterContext({characterContext:snapshot('new-run')},ui(),context.view.characterContext);
  assert.match(panel.textContent,/读取超时/);assert.match(panel.textContent,/重新读取/);
  assert.equal(context.view.characterContext.call.runId,'old-run');
});

test('a pinned running shallow call refreshes once when it finishes behind a newer deep call, preserving the inspected section',async()=>{
  const {context,requests}=controller(),running=snapshot('run',1),done=snapshot('run',1),deep=snapshot('run',2);
  running.selected.status='running';running.selected.finishedAt=null as any;running.accounting.inputBasis='estimated';
  Object.assign(context.view.characterContext,{open:true,call:running.selected,data:running,sectionId:'psychology'});
  const overview={...deep,calls:[deep.selected,done.selected]};
  const pending=context.syncCharacterContext(overview);
  assert.equal(requests.length,1);assert.equal(context.view.characterContext.data,running,'reading contents do not disappear during metadata refresh');
  assert.equal(context.view.characterContext.loading,false);assert.equal(context.view.characterContext.refreshing,true);
  context.syncCharacterContext(overview);assert.equal(requests.length,1,'polling does not issue duplicate detail requests');
  requests[0].resolve(done);await pending;
  assert.equal(context.view.characterContext.data,done);assert.equal(context.view.characterContext.sectionId,'psychology');
  context.syncCharacterContext(overview);assert.equal(requests.length,1,'terminal status is not refetched every three seconds');
});

test('hidden call inspection waits until the diagnostics model tab is visible before refreshing usage',async()=>{
  const {context,requests}=controller(),running=snapshot(),done=snapshot();running.selected.status='running';running.selected.finishedAt=null as any;
  Object.assign(context.view.characterContext,{open:true,call:running.selected,data:running,sectionId:'recent'});
  context.view.page='character';await context.syncCharacterContext(done);
  context.view.page='diagnostics';context.view.diagnostics.tab='events';await context.syncCharacterContext(done);
  assert.equal(requests.length,0);assert.equal(context.view.characterContext.attemptedUpdateKey,'');assert.equal(context.view.characterContext.data,running);
  context.view.diagnostics.tab='runs';const refresh=context.syncCharacterContext(done);
  assert.equal(requests.length,1);assert.equal(context.view.characterContext.data,running);
  requests[0].resolve(done);await refresh;assert.equal(context.view.characterContext.data,done);
  context.syncCharacterContext(done);assert.equal(requests.length,1);
});

test('background detail refresh failure leaves readable content and waits for manual retry instead of polling repeatedly',async()=>{
  const {context,requests}=controller(),running=snapshot(),done=snapshot();running.selected.status='running';
  Object.assign(context.view.characterContext,{open:true,call:running.selected,data:running,sectionId:'recent'});
  const pending=context.syncCharacterContext(done);requests[0].reject(new Error('超时'));await pending;
  assert.equal(context.view.characterContext.data,running);assert.equal(context.view.characterContext.refreshError,'超时');
  context.syncCharacterContext(done);assert.equal(requests.length,1);
  const panel=renderCharacterContext({characterContext:done},ui(),context.view.characterContext);
  assert.match(panel.textContent,/这次实际送入的近期内容/);assert.match(panel.textContent,/刷新这次调用/);
});

test('a late automatic usage refresh cannot overwrite a newly selected deep call',async()=>{
  const {context,requests}=controller(),running=snapshot(),done=snapshot(),deep=snapshot('run',2);running.selected.status='running';
  Object.assign(context.view.characterContext,{open:true,call:running.selected,data:running,sectionId:'recent'});
  const background=context.syncCharacterContext({...deep,calls:[deep.selected,done.selected]});
  const selection=context.selectCharacterContext(deep.selected);
  requests[1].resolve(deep);await selection;requests[0].resolve(done);await background;
  assert.equal(context.view.characterContext.data,deep);assert.equal(context.view.characterContext.call.ordinal,2);
});


test('diagnostics shows configured routes, sent requests and confirmed subtotals even with missing provider usage',()=>{
  const detail:any={model:{id:'zhipu/main',world:'tokener/world',fallback:'tokener/backup'},budget:{},status:{},events:[],runs:[
    {id:'r',event_id:'e',purpose:'narrator',status:'completed',started_at:100,finished_at:110,usage:{
      model:'tokener/backup',inputTokens:200,outputTokens:10,routeAttempts:[
        {model:'tokener/world',status:'failed',category:'request_timeout',inputTokens:3},
        {model:'tokener/backup',status:'completed',inputTokens:200,outputTokens:10}
      ]}}
  ]};
  const text=renderDiagnostics(detail,ui(),{tab:'runs'}).textContent;
  for(const phrase of ['角色模型 zhipu/main','世界叙事与感知 tokener/world','备用模型 tokener/backup','实际请求 2 次','已知用量 213 tokens','1 次用量未完整返回','request_timeout']){
    assert(text.includes(phrase),phrase);
  }
});
