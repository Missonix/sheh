import test from 'node:test';
import assert from 'node:assert/strict';
import { characterOverview, renderCharacter } from '../public/admin/views.js';

class Element {
  tag:string;className:string;text:string;children:Element[]=[];dataset:Record<string,string>={};style:Record<string,string>={};attributes:Record<string,string>={};open=false;
  constructor(tag:string,cls='',text:unknown=''){this.tag=tag;this.className=cls;this.text=String(text??'');}
  append(...children:Element[]){this.children.push(...children);}
  setAttribute(k:string,v:string){this.attributes[k]=v;}
  get textContent():string{return this.text+' '+this.children.map(c=>c.textContent).join(' ');}
}
const flatten=(e:Element):Element[]=>[e,...e.children.flatMap(flatten)];
function ui(){
  const node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);
  const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};
  return {node,add,button:(label:string,key:string)=>{const e=node('button','',label);e.dataset.focusKey=key;return e;},badge:(label:string)=>node('span','',label),time:(at:unknown)=>String(at??'—'),definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),empty:(title:string,description:string)=>node('p','',title+description),parsed:(v:any)=>typeof v==='string'?JSON.parse(v):v??{},online:true};
}

test('dashboard keeps per-field confirmation distinct from a new thought and the live clock',()=>{
  const data={status:{now:10*86400000,sleeping:false},narrative:{mind:{updatedAt:9*86400000,focus:'旧打算',location:'旧位置',intentions:['明天再去']},entries:[{seq:2,kind:'psychology',at:5*86400000,text:'当时的思考'}]},sceneTime:{mind:{focus:{status:'historical',originalAt:100},location:{status:'unknown',originalAt:null},intentions:{status:'historical',originalAt:200}},requiresSceneRevalidation:true}};
  const overview=characterOverview(data);
  assert.equal(overview.at,5*86400000);assert.equal(overview.ageHours,120);assert.equal(overview.fields.focus.originalAt,100);
  const out=renderCharacter(data,ui());
  for(const text of ['距今 5 天','上次记录的关注','上次记录的打算','上次记录的位置','缺少可靠确认时间','不代表这段时间仍在做同一件事'])assert.ok(out.textContent.includes(text),text);
  assert.doesNotMatch(out.textContent,/确认于 777600000/);
});

test('missing state and missing relationship evidence never become a current state or invented insight',()=>{
  const out=renderCharacter({experienceThreads:{entries:[],history:[]},commonGround:{entries:[],history:[]},relationships:{entries:[],history:[]}},ui());
  assert.match(out.textContent,/状态尚未记录/);
  assert.doesNotMatch(out.textContent,/活动的进展|仍然挂心的事|共同背景/);
  assert.match(out.textContent,/尚无具体关系记录/);
  const raw=flatten(out).find(e=>e.dataset.detailKey==='character-parameters')!;
  assert.equal(raw.open,false);assert.match(raw.textContent,/历史关系概览/);
});

test('long psychology remains fully inspectable and overdue schedule is not presented as a future action',()=>{
  const text='角色留下的完整感受。'.repeat(90)+'结尾仍有重要内容';
  const out=renderCharacter({status:{now:900,nextWakeAt:100},narrative:{nextEventAt:200,entries:[{seq:1,id:'thought',kind:'psychology',at:100,text,sourceEventId:'event'}]},worldRuntime:{stages:[{blocked:true,error:'provider issue'}]}},ui());
  assert.match(out.textContent,/运行有待处理的问题/);
  assert.ok(flatten(out).some(e=>e.dataset.focusKey==='character-open-diagnostics'));
  const full=flatten(out).find(e=>e.dataset.detailKey==='character-thought-thought')!;
  assert.ok(full.textContent.includes(text));assert.equal(full.open,false);
  const schedule=flatten(out).find(e=>e.dataset.detailKey==='character-scheduling')!;
  assert.equal((schedule.textContent.match(/计划时间已过/g)||[]).length,2);
});

test('normal scheduled waits are not failures and an empty attention plan is not valid',()=>{
  const out=renderCharacter({worldRuntime:{stages:[{blocked:true,blockedReason:'scheduled',status:'pending'},{blocked:true,blockedReason:'paused'}]},activityAttention:{plan:null,bufferCount:2,expired:false}},ui());
  assert.doesNotMatch(out.textContent,/运行有待处理的问题/);
  assert.match(out.textContent,/没有有效的继续计划/);
  const issue=renderCharacter({worldRuntime:{stages:[{blocked:true,blockedReason:'budget'}]}},ui());
  assert.match(issue.textContent,/运行有待处理的问题/);
});
