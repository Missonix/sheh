import test from 'node:test';
import assert from 'node:assert/strict';
import { traceProcessingStatus, renderTraceProcessing, traceRowStatus } from '../public/admin/trace.js';

class Element{
  text:string;tag:string;children:Element[]=[];disabled=false;open=false;click?:()=>void;
  constructor(tag:string,text:unknown=''){this.tag=tag;this.text=String(text??'');}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
  get visibleText():string{return this.tag==='details'&&!this.open?this.text:this.text+this.children.map(child=>child.visibleText).join(' ');}
}
function setup(){
  const calls:any[]=[],node=(tag:string,_className='',text:unknown='')=>new Element(tag,text);
  const add=(parent:Element,...children:any[])=>{parent.children.push(...children.flat().filter(Boolean));return parent;};
  const ui={node,add,button:(label:string,_key:string,click:()=>void)=>{const button=node('button','',label);button.click=click;return button;},definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),badge:(label:string)=>node('span','',label),details:(title:string,body:unknown)=>add(node('details','',title),node('pre','',body)),time:(at:number)=>`本地时间 ${at}`,online:true,busy:false,control:(...args:any[])=>calls.push(args)};
  return{ui,calls};
}
const failed={id:'failure',status:'failed',started_at:10,error:'模型调用失败（unknown）。请检查 API key。'};
const data=(status:string,extra:any={})=>({event:{id:'event',status,error:status==='done'?null:failed.error,due_at:300,attempts:2},runs:[failed],run:failed,relatedEntries:[],...extra});
const descend=(element:Element):Element[]=>[element,...element.children.flatMap(descend)];

test('pending failure explains automatic retry timing and has one immediate-retry action',()=>{
  const value=data('pending'),state=traceProcessingStatus(value,{status:{now:200}});
  assert.equal(state.title,'上次调用失败，等待自动重试');assert.equal(state.retryAt,300);assert.equal(state.attempts,2);assert.equal(state.retryLabel,'立即重试');
  const{ui,calls}=setup(),view=renderTraceProcessing(value,{status:{now:200}},ui);
  assert.match(view.visibleText,/自动重试时间（本地）/);assert.match(view.visibleText,/本地时间 300/);assert.match(view.visibleText,/2 次/);
  assert.match(view.visibleText,/无法据此判断/);assert.doesNotMatch(view.visibleText,/请检查 API key/);
  const buttons=descend(view).filter(node=>node.tag==='button');assert.equal(buttons.length,1);buttons[0].click!();assert.deepEqual(calls,[['retry','event']]);
});

test('a running retry never looks permanently failed and cannot be retried twice',()=>{
  const{ui}=setup(),view=renderTraceProcessing(data('running'),{status:{now:200}},ui);
  assert.match(view.visibleText,/正在重试/);assert.match(view.visibleText,/上一次失败不代表这一次的结果/);
  assert.doesNotMatch(view.visibleText,/处理未完成|等待重新处理|立即重试/);
  assert.equal(descend(view).filter(node=>node.tag==='button').length,0);
  assert.deepEqual(traceRowStatus({sourceEventStatus:'running',error:'previous failure'}),{label:'重试中',error:false});
});

test('successful retry with a silent decision is completed even when inspecting an older failed run',()=>{
  const completed={id:'success',status:'completed',started_at:20,decision:{messageDisposition:'silent'}};
  const value=data('done',{runs:[failed,completed],event:{id:'event',status:'done',error:failed.error,attempts:2}});
  const state=traceProcessingStatus(value);assert.equal(state.title,'已处理');assert.match(state.note,/本轮未发消息/);assert.match(state.note,/此前的失败仅为历史记录/);assert.equal(state.retryLabel,null);
  const{ui}=setup(),view=renderTraceProcessing(value,{},ui);
  assert.doesNotMatch(view.visibleText,/处理未完成|请检查 API key/);
  assert.equal(descend(view).filter(node=>node.tag==='button').length,0);
  assert.deepEqual(traceRowStatus({sourceEventStatus:'done',error:failed.error}),{label:'',error:false});
});

test('stored speech and actual completion disposition are distinguished from unsent fictional speech',()=>{
  const speech={id:'reply',sourceEventId:'event',kind:'speech',details:{to:'user',disposition:'stored',messageId:10}};
  const state=traceProcessingStatus(data('done',{relatedEntries:[speech]}));assert.match(state.note,/角色消息已保存在本地/);
  const fictional=traceProcessingStatus(data('done',{relatedEntries:[{...speech,details:{to:'npc_one',disposition:'fictional'}}]}));
  assert.doesNotMatch(fictional.note,/角色消息已保存在本地|本轮未发消息/);
  const unrelated=traceProcessingStatus(data('done',{relatedEntries:[{...speech,sourceEventId:'other-event'}]}));assert.doesNotMatch(unrelated.note,/角色消息已保存在本地/);
  const persisted=traceProcessingStatus(data('done',{runs:[{id:'success',status:'completed',started_at:30,decision:JSON.stringify({messageDisposition:'stored'})}]}));assert.match(persisted.note,/保存在本地/);
});

test('failed terminal input has a distinct reprocess action and disabled controls while busy or offline',()=>{
  const{ui}=setup();const view=renderTraceProcessing(data('failed'),{},ui);
  assert.match(view.visibleText,/处理失败，等待重新处理/);assert.equal(descend(view).find(node=>node.tag==='button')?.text,'重新处理');
  const busy=renderTraceProcessing(data('pending'),{}, {...ui,busy:true});assert.equal(descend(busy).find(node=>node.tag==='button')?.disabled,true);
  const offline=renderTraceProcessing(data('failed'),{}, {...ui,online:false});assert.equal(descend(offline).filter(node=>node.tag==='button').length,0);
});

test('known output-limit diagnosis remains visible and old unknown errors do not invent a root cause',()=>{
  const value=data('pending',{event:{id:'event',status:'pending',due_at:300,attempts:2,error:'模型输出达到长度上限（output_limit），未形成完整结果；将使用调整后的输出预算重试。'}});
  const{ui}=setup();const view=renderTraceProcessing(value,{status:{now:400}},ui);
  assert.match(view.visibleText,/模型输出达到长度上限/);assert.match(view.visibleText,/已到期，等待调度/);assert.doesNotMatch(view.visibleText,/密钥/);
  const unknown=renderTraceProcessing(data('pending'),{},ui);
  assert.match(unknown.visibleText,/未保存可确定的错误类型/);assert.doesNotMatch(unknown.visibleText,/请检查 API key/);
  assert.match(unknown.textContent,/请检查 API key/,'raw historical evidence is retained in a collapsed disclosure');
});

test('queued inputs and superseded records never expose unsafe duplicate retry controls',()=>{
  const queued=traceProcessingStatus(data('pending',{event:{id:'event',status:'pending',error:null,attempts:0},runs:[],run:null}));
  assert.equal(queued.title,'已收到，等待处理');assert.equal(queued.retryLabel,null);
  const paused=traceProcessingStatus(data('pending'),{status:{paused:true}});assert.equal(paused.title,'已暂停，恢复后自动重试');
  const superseded=traceProcessingStatus(data('superseded'));assert.equal(superseded.retryLabel,null);assert.equal(superseded.title,'已结束，不再处理');
  assert.deepEqual(traceRowStatus({sourceEventStatus:'pending',error:'timeout'}),{label:'待重试',error:false});
  assert.deepEqual(traceRowStatus({sourceEventStatus:'failed',error:'timeout'}),{label:'!',error:true});
});

test('completed input with a failing continuation retries the actual continuation, not the completed input',()=>{
  const value=data('done',{conversation:{status:'continue',taskId:'continuation',taskStatus:'pending',error:'续想模型输出达到长度上限',dueAt:800,attempts:2},messageDelivery:{count:0},runs:[{id:'first-turn',status:'completed',decision:{messageDisposition:'silent'}}],run:null});
  const state=traceProcessingStatus(value,{status:{now:500}});
  assert.equal(state.title,'续想失败，等待自动重试');assert.equal(state.retryAt,800);assert.equal(state.retryEventId,'continuation');assert.match(state.note,/交流尚未结束/);assert.doesNotMatch(state.note,/本轮未发消息/);
  const {ui,calls}=setup(),view=renderTraceProcessing(value,{status:{now:500}},ui);
  assert.match(view.visibleText,/续想模型输出达到长度上限/);
  const buttons=descend(view).filter(node=>node.tag==='button');assert.equal(buttons.length,1);buttons[0].click!();assert.deepEqual(calls,[['retry','continuation']]);
  value.conversation.taskStatus='running';assert.equal(traceProcessingStatus(value).retryLabel,null);assert.match(traceProcessingStatus(value).title,/正在重试交流续想/);
  value.conversation.taskStatus='failed';assert.equal(traceProcessingStatus(value).retryLabel,'重试续想');
});

test('deferred or tool-waiting conversations are not silently marked finished, including after an earlier reply',()=>{
  for(const [status,title] of [['deferred','交流待续'],['wait_event','等待实际事件或工具结果']]){
    const state=traceProcessingStatus(data('done',{conversation:{status},messageDelivery:{count:2}}));
    assert.equal(state.title,title);assert.match(state.note,/2 条关联回复入箱/);assert.equal(state.retryLabel,null);
  }
  const final=traceProcessingStatus(data('done',{conversation:{status:'finish'},messageDelivery:{count:1},runs:[{status:'completed',decision:{messageDisposition:'silent'}}],run:null}));
  assert.equal(final.title,'已处理');assert.match(final.note,/角色消息已保存在本地/);
});

test('buffered perception is an intentional continuation, not failure or retry',()=>{
  const value=data('attention_buffered',{event:{id:'event',status:'attention_buffered',error:null,attempts:0},runs:[],run:null});
  const state=traceProcessingStatus(value);assert.equal(state.title,'已感知，继续当前活动');assert.equal(state.retryLabel,null);assert.equal(state.error,null);
  const {ui}=setup(),view=renderTraceProcessing(value,{},ui);
  assert.match(view.textContent,/原始内容与时间已保留/);assert.equal(descend(view).filter(node=>node.tag==='button').length,0);
});
