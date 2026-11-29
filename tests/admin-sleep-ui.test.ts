import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { awarenessDescription, renderMessageAwareness, renderSleepPanel, sleepCurvePoints } from '../public/admin/sleep-view.js';
import { traceProcessingStatus, renderTraceProcessing, traceRowStatus } from '../public/admin/trace.js';

class Element {
  tag:string;className:string;text:string;children:Element[]=[];attributes:Record<string,string>={};dataset:Record<string,string>={};style:Record<string,string>={};
  constructor(tag:string,cls='',value:unknown=''){this.tag=tag;this.className=cls;this.text=String(value??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  set innerHTML(_value:string){throw new Error('Untrusted diagnostic text must never be HTML');}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
const descend=(el:Element):Element[]=>[el,...el.children.flatMap(descend)];
function helpers(){
  const node=(tag:string,cls='',value:unknown='')=>new Element(tag,cls,value);
  const add=(parent:Element,...children:any[])=>{parent.append(...children.flat().filter(Boolean));return parent;};
  return {node,add,time:(at:number)=>`time:${at}`,card:(title:string,...children:any[])=>add(node('section','',title),...children),
    definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),paragraph:(value:string,cls='')=>value?node('p',cls,value):null,
    disclosure:(title:string,body:Element)=>add(node('details','',title),body),badge:(title:string)=>node('span','',title),
    details:(title:string,body:unknown)=>add(node('details','',title),node('pre','',String(body))),button:(title:string)=>node('button','',title),online:true,busy:false,control:()=>{}};
}
const unread={eventId:'input',messageId:1,receivedAt:100,notifiedAt:null,awakenedAt:null,readAt:null,processedEventId:null,decision:'deep_sleep',stageAtArrival:'deep'};

test('deep-sleep unread input is normal even with historical failure and cannot be retried into awareness',()=>{
  const data={event:{id:'input',kind:'user_message',status:'unread',error:'old timeout',attempts:1},awareness:unread,runs:[{id:'old',status:'failed',error:'old timeout'}]};
  const state=traceProcessingStatus(data,{status:{paused:false}});
  assert.equal(state.title,'已送达，角色尚未查看');assert.equal(state.tone,'neutral');assert.equal(state.retryLabel,null);assert.equal(state.error,null);
  assert.match(state.note,/深睡.*正文未进入角色上下文/);
  const rendered=renderTraceProcessing(data,{},helpers());
  assert.equal(descend(rendered).filter(el=>el.tag==='button').length,0);
  assert.doesNotMatch(rendered.textContent,/处理失败|重新处理|old timeout/);
  assert.deepEqual(traceRowStatus({sourceEventStatus:'unread',error:'old timeout'}),{label:'未读',error:false});
});

test('retired unread input is cancelled in every inspector projection, preserving its historical unread evidence',()=>{
  const data={event:{id:'input',status:'superseded',error:'机主修改记忆，旧输入不再解释'},awareness:unread,entry:{sourceEventStatus:'superseded',details:{awareness:unread}}};
  const state=traceProcessingStatus(data);assert.equal(state.title,'已结束，不再处理');assert.equal(state.retryLabel,null);
  assert.deepEqual(traceRowStatus(data.entry),{label:'已取消处理',error:false});
  const ui=helpers(),processing=renderTraceProcessing(data,{},ui),awareness=renderMessageAwareness(data,ui);
  assert.doesNotMatch(processing.textContent,/等待自动重试|已送达，角色尚未查看/);assert.equal(descend(processing).filter(el=>el.tag==='button').length,0);
  assert.match(awareness.textContent,/已取消处理，不再等待角色查看/);assert.match(awareness.textContent,/尚未查看/);
  assert.doesNotMatch(awareness.textContent,/等待角色实际查看|正常未读状态/);
  assert.equal(data.awareness.readAt,null);
});

test('attention chain distinguishes notification, wake, reading and a real batched reply',()=>{
  const ui=helpers();
  const sleeping=renderMessageAwareness({event:{status:'unread'},awareness:unread},ui).textContent;
  for(const copy of ['到达设备','time:100','深睡','没有察觉记录','没有由这条通知触发的醒来记录','尚未查看','尚无关联回复入箱'])assert.ok(sleeping.includes(copy),copy);
  const noticed={...unread,stageAtArrival:'light',notifiedAt:110,awakenedAt:110,decision:'noticed'};
  assert.match(awarenessDescription(noticed),/提示不会透露发件人或消息内容/);
  const read={...noticed,readAt:120,processedEventId:'batch'};
  const pending=renderMessageAwareness({event:{status:'pending'},awareness:read},ui).textContent;
  assert.match(pending,/已查看，处理状态见下方/);assert.match(pending,/查看不等于已经回复/);assert.doesNotMatch(pending,/已完成/);
  const replied=renderMessageAwareness({event:{status:'done'},awareness:read,messageDelivery:{count:2,lastAt:150}},ui).textContent;
  assert.match(replied,/2 条已入箱.*time:150.*本批消息合并处理/);
  const continuing=renderMessageAwareness({event:{status:'done'},awareness:read,conversation:{status:'continue'}},ui).textContent;
  assert.match(continuing,/首轮已完成，交流后续见下方/);
});

test('sleep panel exposes stages and projected depth separately, handles bad data and renders strings as text',t=>{
  const previous=globalThis.document;
  Object.assign(globalThis,{document:{createElementNS:(_ns:string,tag:string)=>new Element(tag)}});
  t.after(()=>{if(previous)globalThis.document=previous;else delete (globalThis as any).document;});
  const attack='<img src=x onerror=alert(1)>';
  const view=renderSleepPanel({status:{now:200},rest:{stage:'deep',depth:.8,cycle:1,startedAt:100,asleepAt:150,plannedWakeAt:500,nextTransitionAt:300,settlingMinutes:20,inertia:.3,sleepPressure:.8,source:'character',reason:attack,estimated:true,
    factors:{arousal:.2,tension:.4,rumination:.1,awakeHours:16,sleptLast24Hours:7,circadianSleepWindow:true},curve:[{at:100,depth:0},{at:200,depth:.8},{at:500,depth:0},{at:'invalid',depth:1}]},awareness:{notificationEnvironment:{mode:'vibrate',placement:'near'},unreadCount:3}},helpers());
  for(const copy of ['深睡','第 1 个周期','80%','20 分钟','震动','床边／身边','3 条','迁移估算','虚线为计划','16.0 小时','7.0 小时',attack])assert.ok(view.textContent.includes(copy),copy);
  const elements=descend(view);assert.equal(elements.filter(el=>el.tag==='img').length,0);
  assert.equal(elements.find(el=>el.tag==='svg')?.attributes.role,'img');
  assert.equal(elements.filter(el=>el.tag==='polyline').length,2,'past and planned portions use separate paths');
  for(const el of elements)for(const value of Object.values(el.attributes))assert.doesNotMatch(value,/NaN|Infinity|onerror/);
  assert.deepEqual(sleepCurvePoints([{at:2,depth:.5},{at:1,depth:1},{at:1,depth:0},{at:3,depth:Infinity}]),[{at:1,depth:1},{at:2,depth:.5}]);
  assert.doesNotThrow(()=>renderSleepPanel({rest:{}},helpers()));
});

test('Escape still closes trace details while composition guards protect Chinese input',()=>{
  const script=readFileSync(new URL('../public/admin/app.js',import.meta.url),'utf8');
  const match=script.match(/document\.addEventListener\('keydown',([\s\S]*?)\);document\.addEventListener\('visibilitychange'/);
  assert.ok(match,'global keydown controller remains registered');
  let handler:(event:any)=>void=()=>{};let closed=0,prevented=0;
  const sandbox:any={document:{addEventListener:(_type:string,listener:(event:any)=>void)=>{handler=listener;}},view:{page:'trace',trace:{selectedId:'input'},memories:{}},settingsDialog:null,searchComposition:null,closeEntry:()=>closed++,closeMemoryEvidence:()=>{}};
  vm.runInNewContext(`document.addEventListener('keydown',${match[1]});`,sandbox);
  handler({key:'Escape',isComposing:true,preventDefault:()=>prevented++});
  assert.equal(closed,0);assert.equal(prevented,0);
  sandbox.searchComposition={};handler({key:'Escape',preventDefault:()=>prevented++});assert.equal(closed,0);
  sandbox.searchComposition=null;handler({key:'Escape',preventDefault:()=>prevented++});assert.equal(closed,1);assert.equal(prevented,1);
  sandbox.settingsDialog={open:true};handler({key:'Escape',preventDefault:()=>prevented++});assert.equal(closed,1,'modal Escape must not close underlying trace details');
});
