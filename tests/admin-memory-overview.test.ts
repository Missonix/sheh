import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMemories } from '../public/admin/views.js';

class Element {
  tag:string;className:string;text:string;dataset:Record<string,string>={};attributes:Record<string,string>={};children:Element[]=[];listeners:Record<string,Function>={};value='';disabled=false;open=false;
  constructor(tag:string,cls='',text:unknown=''){this.tag=tag;this.className=cls;this.text=String(text??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  addEventListener(key:string,fn:Function){this.listeners[key]=fn;}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
function helpers(){
  const node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);
  const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};
  return{node,add,button:(label:string,key:string,click:Function)=>{const el=node('button','',label);el.dataset.focusKey=key;el.addEventListener('click',click);return el;},badge:(text:string)=>node('span','',text),empty:(title:string,subtitle:string)=>node('div','empty-state',`${title} ${subtitle}`),time:(at:unknown)=>String(at??'—'),definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),control:()=>{},openSource:()=>{},online:true,busy:false};
}
function descendants(el:Element):Element[]{return[el,...el.children.flatMap(descendants)];}
function visible(el:Element):string{return el.text+(el.tag==='details'&&!el.open?el.children.slice(0,1):el.children).map(visible).join(' ');}
const item=(key:string,extra:any={})=>({id:key,key,kind:'experience',layer:'recent',content:`记忆正文 ${key}`,reason:`保留依据 ${key}`,sourceIds:[`source-${key}`],status:'active',revision:2,createdAt:10,updatedAt:20,...extra});
const base=()=>({items:[],contexts:[],jobs:[],revisions:[],revision:2,cursor:3});

test('memory overview leads with actual contents and committed changes while maintenance starts collapsed',()=>{
  const long=item('long',{layer:'long'}),recent=item('recent');
  const output=renderMemories({},helpers(),{snapshot:{...base(),counts:{long:1,recent:1,archive:0},items:[long,recent],jobs:[{id:'job',status:'failed',summary:'后台任务信息',error:'模型错误详情'}],revisions:[{id:1,key:'long',at:20,after:long,reason:'长期影响'}]}});
  const text=visible(output);
  for(const value of ['记忆概览','长久记住了什么','最近还记着什么','记忆正文 long','记忆正文 recent','最近记忆有什么变化','新留下','审查与维护记录'])assert.ok(text.includes(value),value);
  for(const value of ['后台任务信息','模型错误详情','当前版本','处理至经历','记忆标识','置信度'])assert.ok(!text.includes(value),value);
  const review=descendants(output).find(el=>el.dataset.detailKey==='memory-review')!;
  assert.equal(review.open,false);review.open=true;
  const audit=descendants(review).find(el=>el.dataset.detailKey==='memory-consolidation-audit')!;audit.open=true;
  assert.match(visible(output),/后台任务信息/);assert.match(visible(output),/模型错误详情/);
});

test('memory overview distinguishes saved counts from visible previews and never invents long memories',()=>{
  const known=item('known'),unavailable=item('unavailable'),archive=item('expired',{effectiveLayer:'archive',validUntil:1});
  const output=renderMemories({status:{now:100}},helpers(),{snapshot:{...base(),counts:{long:0,recent:7,archive:23},items:[known,unavailable,archive],catalog:{core:[],topics:[{topic:'亲历事件',keys:['known']}],counts:{visible:24}}}});
  const text=visible(output);
  assert.match(text,/长期留下 0/);assert.match(text,/近期保留 7/);assert.match(text,/已归档 23/);
  assert.match(text,/尚无长期记忆/);assert.match(text,/记忆正文 known/);
  assert.ok(!text.includes('记忆正文 unavailable'));assert.ok(!text.includes('记忆正文 expired'));
  assert.match(text,/展示 1 条内容预览/);
});

test('memory overview navigation and compact provenance retain real source and revision actions',()=>{
  const tabs:string[]=[],sources:string[]=[],controls:any[]=[];const entry=item('important',{layer:'long'});
  const output=renderMemories({}, {...helpers(),switchMemoryTab:(tab:string)=>tabs.push(tab),openMemoryEvidence:(id:string)=>sources.push(id),control:(method:string,payload:any)=>controls.push({method,payload})},{snapshot:{...base(),items:[entry],revisions:[{id:1,key:entry.key,at:10,revision:1,after:entry,sourceIds:entry.sourceIds,canRestore:true}]}});
  descendants(output).find(el=>el.dataset.focusKey==='memory-overview-long')!.listeners.click();
  assert.deepEqual(tabs,['long']);
  const card=descendants(output).find(el=>el.className.includes('memory-record-preview'))!;
  assert.ok(!visible(card).includes('保留依据 important'));
  const detail=descendants(card).find(el=>el.dataset.detailKey==='memory-info-important')!;detail.open=true;
  assert.match(visible(card),/保留依据 important/);
  descendants(card).find(el=>el.dataset.focusKey?.startsWith('memory-source-important-0'))!.listeners.click();
  assert.deepEqual(sources,['source-important']);
  descendants(card).find(el=>el.dataset.focusKey==='memory-restore-1')!.listeners.click();
  assert.deepEqual(controls,[{method:'memory_restore',payload:{key:'important',revision:1}}]);
});

test('memory overview does not present proposals as completed memory changes or assume absent counts are totals',()=>{
  const output=renderMemories({},helpers(),{snapshot:{...base(),items:[item('one')],jobs:[{id:'proposal',status:'running',proposal:{summary:'提案',changes:[{key:'proposal-only',content:'尚未提交的长期认识'}]}}]}});
  const text=visible(output);assert.match(text,/条已载入/);assert.match(text,/还没有可展示的内容变化/);
  assert.ok(!text.includes('尚未提交的长期认识'));
});

test('memory lists keep IME-safe search binding and ongoing memories are not mislabeled expired',()=>{
  let binding:any,query='';
  const output=renderMemories({status:{now:100}}, {...helpers(),bindSearchInput:(input:any,callback:Function)=>binding={input,callback},setMemoryQuery:(value:string)=>query=value},{tab:'recent',snapshot:{...base(),items:[item('ongoing',{retention:'ongoing',validUntil:1})]}});
  assert.equal(binding.input.dataset.focusKey,'memory-search');binding.callback('摄影');assert.equal(query,'摄影');
  assert.ok(!visible(output).includes('有效期已过'));assert.match(visible(output),/记忆正文 ongoing/);
});

test('memory overview preserves catalog time projection and dates original excerpts by occurrence rather than organization',()=>{
  const raw=item('appointment',{layer:'long',content:'明早去取照片',occurredAt:100,createdAt:150,updatedAt:900});
  const projected={...raw,content:'9 月 23 日早上去取照片（现在是否完成尚不明确）'};
  const recent=item('recent-plan',{content:'明早问问那家店',occurredAt:200,createdAt:250,updatedAt:999});
  const unknown=item('unknown-date',{content:'明早继续整理',occurredAt:undefined,updatedAt:888});
  const output=renderMemories({status:{now:1000}},helpers(),{snapshot:{...base(),items:[raw,recent,unknown],catalog:{core:[projected],topics:[{keys:[raw.key,recent.key,unknown.key]}]}}});
  const cards=descendants(output).filter(el=>el.className.includes('memory-record-preview'));
  assert.match(visible(cards[0]),/9 月 23 日早上去取照片/);assert.ok(!visible(cards[0]).includes('明早去取照片'));
  assert.match(visible(cards[1]),/原始记忆 · 发生于 200/);assert.ok(!visible(cards[1]).includes('999'));
  assert.match(visible(cards[2]),/原始记忆 · 发生时间未知/);assert.ok(!visible(cards[2]).includes('888'));
  const detail=descendants(cards[1]).find(el=>el.dataset.detailKey==='memory-info-recent-plan')!;detail.open=true;
  assert.match(visible(cards[1]),/\["发生时间","200"\]/);assert.match(visible(cards[1]),/\["最近整理时间","999"\]/);
  const unknownDetail=descendants(cards[2]).find(el=>el.dataset.detailKey==='memory-info-unknown-date')!;unknownDetail.open=true;
  assert.match(visible(cards[2]),/\["发生时间","未记录，无法确定"\]/);
});


test('known QQ people stay distinct by account and room, including old group cards, quotes and private-only impressions',()=>{
  const people=[
    {personKey:'p1',accountId:'200001',isPrivatePeer:true,aliases:[
      {scope:'group',groupId:'300001',name:'小舟',kind:'nickname'},
      {scope:'group',groupId:'300001',name:'新群名片',kind:'card'},
      {scope:'group',groupId:'300001',name:'旧群名片',kind:'card'},
      {scope:'private',name:'私聊昵称',kind:'nickname'}],rooms:[
        {kind:'group',groupId:'300001',messageCount:2,lastAt:30,impressions:[{text:'愿意带路',quote:'我熟悉山路',eventId:'e1',at:28}]},
        {kind:'private',messageCount:1,lastAt:10,impressions:[]}]},
    {personKey:'p2',accountId:'200002',isPrivatePeer:false,aliases:[{scope:'group',groupId:'300001',name:'小舟',kind:'nickname'}],
      rooms:[{kind:'group',groupId:'300001',messageCount:1,lastAt:20,impressions:[]}]}
  ];
  const detail={channel:{binding:{channel:'qq',peerId:'200001'}},qqPeople:{total:2,people},
    counterpart:{facts:[{content:'只在私聊形成的认识'}]},connection:null};
  const panel=renderMemories(detail,helpers(),{tab:'people'});
  const peopleTab=descendants(panel).find(el=>el.attributes.role==='tab'&&el.text==='认识的人')!;
  assert.equal(peopleTab.attributes['aria-selected'],'true');
  const first=descendants(panel).find(el=>el.dataset.detailKey==='qq-person-p1')!;
  const second=descendants(panel).find(el=>el.dataset.detailKey==='qq-person-p2')!;
  assert.match(first.children[0].textContent,/小舟 · QQ 200001 · 已绑定私聊/);
  assert.match(second.children[0].textContent,/小舟 · QQ 200002/);
  assert.doesNotMatch(second.textContent,/私聊|好感|山路|旧群名片/);
  const group=descendants(first).find(el=>el.className==='qq-person-room'&&el.children[0].text.includes('300001'))!;
  assert.match(group.textContent,/已见 2 条消息/);assert.match(group.textContent,/新群名片、旧群名片/);
  assert.match(group.textContent,/愿意带路/);assert.match(group.textContent,/我熟悉山路/);assert.match(group.textContent,/e1/);
  assert.doesNotMatch(group.textContent,/私聊昵称|只在私聊形成/);
  assert.match(first.textContent,/只在私聊形成的认识/);
  const filtered=renderMemories(detail,helpers(),{tab:'people',query:'旧群名片'});
  assert.equal(descendants(filtered).filter(el=>el.dataset.detailKey?.startsWith('qq-person-')).length,1);
  assert.match(filtered.textContent,/显示 1 人，共已见 2 人/);
  assert.doesNotMatch(filtered.textContent,/200002/);
});

test('QQ introduction quotes appear as the introducer’s private report only on the named member',()=>{
  const group={kind:'group',groupId:'300001',messageCount:1,lastAt:1,impressions:[]};
  const people=[
    {accountId:'200001',personKey:'inviter',isPrivatePeer:true,aliases:[],rooms:[{kind:'private',messageCount:1,lastAt:2,impressions:[]}]},
    {accountId:'200002',personKey:'subject',isPrivatePeer:false,aliases:[{kind:'card',scope:'group',groupId:'300001',name:'小舟'}],rooms:[group],
      privateIntroductions:[{groupId:'300001',reporterId:'200001',subjectName:'小舟',sourceEventId:'dm-reference',quote:'小舟是我的大学同学。',at:2}]}
  ];
  const panel=renderMemories({qqPeople:{total:2,people}},helpers(),{tab:'people'});
  const member=descendants(panel).find(el=>el.dataset.detailKey==='qq-person-subject')!;
  assert.match(member.textContent,/邀请人的私聊转述/);
  assert.match(member.textContent,/小舟是我的大学同学/);
  assert.match(member.textContent,/尚未经本人证实/);
  assert.doesNotMatch(descendants(member).find(el=>el.className==='qq-person-room'&&el.children[0].text.startsWith('群聊'))!.textContent,/大学同学/);
  assert.doesNotMatch(descendants(panel).find(el=>el.dataset.detailKey==='qq-person-inviter')!.textContent,/大学同学/);
});
