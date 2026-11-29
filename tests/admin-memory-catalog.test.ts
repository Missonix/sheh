import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import vm from 'node:vm';
import { startAdmin } from '../src/admin.ts';
import { socketPath } from '../src/client.ts';
import { renderMemories } from '../public/admin/views.js';

class Element {
  tag:string;className:string;text:string;dataset:Record<string,string>={};attributes:Record<string,string>={};children:Element[]=[];listeners:Record<string,Function>={};value='';disabled=false;
  constructor(tag:string,cls='',text:unknown=''){this.tag=tag;this.className=cls;this.text=String(text??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  addEventListener(key:string,fn:Function){this.listeners[key]=fn;}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
function ui(){const node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};return{node,add,button:(label:string,key:string,click:Function)=>{const el=node('button','',label);el.dataset.focusKey=key;el.addEventListener('click',click);return el;},badge:(text:string)=>node('span','',text),empty:(title:string,subtitle:string)=>node('div','',`${title} ${subtitle}`),time:(at:unknown)=>String(at??'—'),definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),control:()=>{},openSource:()=>{},online:true,busy:false};}
function descendants(el:Element):Element[]{return[el,...el.children.flatMap(descendants)];}
const item=(key:string,extra:any={})=>({id:key,key,kind:'user_fact',layer:'long',content:`记忆 ${key}`,reason:`保留 ${key}`,sourceIds:[`source-${key}`],status:'active',revision:2,...extra});
const base=()=>({items:[],contexts:[],jobs:[],revisions:[],revision:2,cursor:3});

test('long memories expose actual core selection, deferred topics and source inspection without fabricating old classifications',()=>{
  const core=item('preference',{core:true,topic:'交往偏好'}),deferred=item('trip',{topic:'共同经历',recallCue:'聊起第一次旅行'});
  const opened:string[]=[];
  const output=renderMemories({status:{now:100}}, {...ui(),openMemoryEvidence:(id:string)=>opened.push(id)}, {tab:'long',snapshot:{...base(),items:[core,deferred],catalog:{core:[core],topics:[{topic:'交往偏好',count:1,sourceIds:core.sourceIds},{topic:'共同经历',count:1,sourceIds:deferred.sourceIds,recallCues:['聊起第一次旅行']}],omitted:{core:1,topics:2}}}});
  for(const text of ['核心常驻 · 1','按需主题','共同经历 · 1 条','聊起第一次旅行','1 条核心候选','2 个主题'])assert.ok(output.textContent.includes(text),text);
  const source=descendants(output).find(el=>el.dataset.focusKey?.includes('memory-source-trip-0'))!;
  source.listeners.click();assert.deepEqual(opened,['source-trip']);
  const legacy=renderMemories({},ui(),{tab:'long',snapshot:{...base(),items:[item('old')]}});
  assert.match(legacy.textContent,/尚无核心 \/ 主题分类/);assert.ok(!legacy.textContent.includes('核心常驻 · 1'));
});

test('memory diagnostics show evidence-based issues, affected entries and preserve restoration controls',()=>{
  const output=renderMemories({},ui(),{tab:'long',snapshot:{...base(),items:[item('duplicate')],diagnostics:{scope:'structural',issues:[{code:'duplicate_content',severity:'warning',keys:['duplicate'],message:'两条有效记忆内容完全相同',sourceIds:['source-duplicate']}]},revisions:[{id:1,key:'duplicate',revision:1,after:item('duplicate'),sourceIds:['source-duplicate'],canRestore:true}]}});
  for(const text of ['记忆检查 · 1 项','两条有效记忆内容完全相同','检查涉及的条目','不将文本相近直接认定','恢复此版本'])assert.ok(output.textContent.includes(text),text);
  const clean=renderMemories({},ui(),{snapshot:{...base(),diagnostics:{scope:'structural',issues:[]}}});
  assert.match(clean.textContent,/不代表已经通过语义准确性审查/);
});

test('job detail shows persisted before and after plus actual lookup/review stages, without asserting old jobs were reviewed',()=>{
  const snapshot={...base(),jobs:[{id:'new-job',status:'done',fromSeq:1,throughSeq:3,steps:[{id:'lookup',kind:'lookup',status:'failed',input:{tool:'search_experiences',args:{query:'咖啡'}},error:'来源查询失败'},{id:'review',kind:'review',status:'completed',input:{keys:['drink']},output:{summary:'保留用户纠正后的偏好',changedKeys:['drink'],removedKeys:[]}}]},{id:'old-job',status:'done',fromSeq:0,throughSeq:1}],revisions:[{id:2,jobId:'new-job',key:'drink',revision:2,reason:'用户明确纠正',before:item('drink',{content:'喜欢咖啡'}),after:item('drink',{content:'不喝咖啡'}),sourceIds:['correction-source']}]};
  const output=renderMemories({},ui(),{snapshot});
  for(const text of ['变更前','喜欢咖啡','变更后','不喝咖啡','用户明确纠正','只读查询','来源查询失败','记忆复核','保留用户纠正后的偏好','此任务未记录只读查询与复核步骤'])assert.ok(output.textContent.includes(text),text);
});

test('experience inspector presents paged original text and neighboring records with a reversible close action',()=>{
  let closed=0,more=0;
  const state={snapshot:base(),evidence:{id:'record',pages:[{offset:0,entries:[{id:'previous',role:'before',text:'前一件事'},{id:'record',role:'target',offset:0,nextOffset:8000,originalChars:9000,text:'第一段原文'},{id:'next',role:'after',text:'后一件事'}]},{offset:8000,entries:[{id:'record',role:'target',offset:8000,nextOffset:8500,originalChars:9000,text:'续读原文'}]}],page:{hasMore:true,nextOffset:8500}}};
  const output=renderMemories({}, {...ui(),closeMemoryEvidence:()=>closed++,readMoreMemoryEvidence:()=>more++},state);
  for(const text of ['原始经历与前后文','前一件事','第一段原文','续读原文','后一件事','继续阅读原文'])assert.ok(output.textContent.includes(text),text);
  descendants(output).find(el=>el.dataset.focusKey==='memory-evidence-close')!.listeners.click();
  descendants(output).find(el=>el.dataset.focusKey==='memory-evidence-more')!.listeners.click();assert.equal(closed,1);assert.equal(more,1);
});

async function controller(){
  const source=await fs.readFile(new URL('../public/admin/app.js',import.meta.url),'utf8');
  const text=source.slice(source.indexOf('function memoryViewState()'),source.indexOf('async function control('));
  const pending:Array<{path:string;resolve:(value:any)=>void}>=[];
  const sandbox:any={URLSearchParams,setTimeout,clearTimeout,view:{id:'fixture',page:'memories'},renderPage:()=>{},request:(path:string)=>new Promise(resolve=>pending.push({path,resolve}))};
  vm.runInNewContext(text,sandbox);sandbox.view.memories=sandbox.memoryViewState();return{sandbox,pending};
}

test('restoring expanded topic content precedes scroll restoration so browser height cannot clamp the saved position',async()=>{
  const source=await fs.readFile(new URL('../public/admin/app.js',import.meta.url),'utf8');
  const code=source.slice(source.indexOf('function preserve(callback)'),source.indexOf('function helpers()'));
  let expanded=true,top=2709,maxScroll=4000;
  const detail={dataset:{detailKey:'memory-topic-long'},get open(){return expanded;},set open(value:boolean){expanded=value;maxScroll=value?4000:0;}};
  const scroll={dataset:{scrollKey:'memory-long'},get scrollTop(){return top;},set scrollTop(value:number){top=Math.min(value,maxScroll);},scrollLeft:0};
  const document={activeElement:null,querySelectorAll:(selector:string)=>selector==='[data-scroll-key]'?[scroll]:selector==='details[open][data-detail-key]'?(expanded?[detail]:[]):selector==='details[data-detail-key]'?[detail]:[]};
  const sandbox:any={document,HTMLInputElement:class{}};vm.runInNewContext(code,sandbox);
  sandbox.preserve(()=>{expanded=false;maxScroll=0;top=0;});
  assert.equal(detail.open,true);assert.equal(scroll.scrollTop,2709);
});

test('pagination appends without duplicate rows and ignores results for superseded filters',async()=>{
  const{sandbox:s,pending:p}=await controller();s.view.memories.query='旅行';
  const first=s.searchMemory();p[0].resolve({entries:[{id:'one'}],hasMore:true,nextCursor:'next',total:3});await first;
  const more=s.loadMoreMemorySearch();assert.match(p[1].path,/cursor=next/);p[1].resolve({entries:[{id:'one'},{id:'two'}],hasMore:true,nextCursor:'last',total:3});await more;
  assert.equal(s.view.memories.searchResults.length,2);
  const stale=s.loadMoreMemorySearch();s.updateMemoryView({query:'新问题',searchResults:null,searchPage:null});p[2].resolve({entries:[{id:'old-result'}],hasMore:false,total:3});await stale;
  assert.equal(s.view.memories.searchResults,null);assert.equal(s.view.memories.query,'新问题');
});

test('closing or changing a source invalidates in-flight evidence pages and keeps search data',async()=>{
  const{sandbox:s,pending:p}=await controller();s.view.memories.query='钱包';s.view.memories.searchResults=[{id:'record'}];
  s.openMemoryEvidence('old');s.closeMemoryEvidence();p[0].resolve({entries:[{id:'old',role:'target',text:'late'}],hasMore:false});await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(s.view.memories.evidence,null);assert.equal(s.view.memories.query,'钱包');
  s.openMemoryEvidence('first');s.openMemoryEvidence('second');
  p[2].resolve({entries:[{id:'second',role:'target',text:'current'}],hasMore:true,nextOffset:8000});p[1].resolve({entries:[{id:'first',role:'target',text:'stale'}],hasMore:false});await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(s.view.memories.evidence.id,'second');assert.equal(s.view.memories.evidence.pages[0].entries[0].text,'current');
  const more=s.readMoreMemoryEvidence();assert.match(p[3].path,/offset=8000/);assert.match(p[3].path,/before=0/);p[3].resolve({entries:[{id:'second',role:'target',text:'next'}],hasMore:false});await more;
  assert.equal(s.view.memories.evidence.pages.length,2);
  s.openMemoryEvidence('second');assert.equal(s.view.memories.evidence,null,'second click closes selection');
});

test('snapshot polling preserves an open inspector and its pending next page',async()=>{
  const{sandbox:s,pending:p}=await controller();s.view.memories.tab='archive';s.openMemoryEvidence('source');
  p[0].resolve({entries:[{id:'source',role:'target',text:'first'}],hasMore:true,nextOffset:8000});await new Promise(resolve=>setTimeout(resolve,0));
  const selected=s.view.memories.evidence;const more=s.readMoreMemoryEvidence();const poll=s.refreshMemory();
  p[2].resolve({...base(),revision:3});await poll;assert.equal(s.view.memories.evidence,selected);
  p[1].resolve({entries:[{id:'source',role:'target',text:'second'}],hasMore:false});await more;
  assert.equal(selected.pages.length,2);assert.equal(selected.loading,false);
});

test('topic loading reaches beyond the snapshot and rejects stale pagination revisions or switched instances',async()=>{
  const{sandbox:s,pending:p}=await controller();const first=s.loadMemoryTopic('共同经历');
  assert.match(p[0].path,/memory-items/);assert.match(p[0].path,/layer=long/);
  p[0].resolve({items:[item('old-topic')],total:2,nextOffset:1,revision:2});await first;
  const more=s.loadMemoryTopic('共同经历',true);p[1].resolve({items:[item('second-topic')],total:3,nextOffset:2,revision:3});await more;
  assert.equal(s.view.memories.topics['共同经历'].items.length,1);assert.match(s.view.memories.topics['共同经历'].error,/已变化/);
  const other=s.loadMemoryTopic('交往偏好');s.view.id='other';s.view.memories=s.memoryViewState();p[2].resolve({items:[item('wrong-character')],total:1,nextOffset:null,revision:2});await other;
  assert.equal(Object.keys(s.view.memories.topics).length,0);
});

async function fixture(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ssai-catalog-admin-'));const calls:any[]=[];const sockets=new Set<net.Socket>();
  const runtime=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));let buffer='';socket.on('data',chunk=>{buffer+=chunk;const boundary=buffer.indexOf('\n');if(boundary<0)return;const payload=JSON.parse(buffer.slice(0,boundary));calls.push({method:payload.method,params:payload.params});const result=payload.params.entryId==='missing'?{entries:[],hasMore:false}:payload.method==='memory_items'?{items:[item('topic')],total:1,nextOffset:null,revision:2}:{entries:[{id:'one',text:'可见原文 Bearer fixture-secret',password:'secret'}],hasMore:true,nextCursor:'next',nextOffset:8000,total:3};socket.end(JSON.stringify({id:payload.id,ok:true,result})+'\n');});});
  await new Promise<void>((resolve,reject)=>{runtime.once('error',reject);runtime.listen(socketPath(root),resolve);});const admin=await startAdmin(root,0);
  return{calls,admin,close:async()=>{await admin.close();for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>runtime.close(()=>resolve()));await fs.rm(root,{recursive:true,force:true});}};
}
function get(base:string,route:string,options:{method?:string;headers?:Record<string,string>}={}):Promise<{status:number;data:any;text:string}>{return new Promise((resolve,reject)=>{const target=new URL(base);const req=http.request({hostname:target.hostname,port:target.port,path:route,method:options.method||'GET',headers:options.headers},res=>{let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);res.on('end',()=>{let data;try{data=JSON.parse(text);}catch{}resolve({status:res.statusCode||0,data,text});});});req.on('error',reject);req.setTimeout(3000,()=>req.destroy(new Error('timeout')));req.end();});}

test('new read-only memory page APIs forward bounded queries and redact source responses',{timeout:10000},async()=>{
  const f=await fixture();try{
    const page=await get(f.admin.url,'/api/memory-search-page?id=fixture&q=trip&cursor=next&limit=5');assert.equal(page.status,200);assert.ok(!page.text.includes('fixture-secret'));assert.ok(!page.text.includes('"secret"'));
    const evidence=await get(f.admin.url,'/api/memory-evidence?id=fixture&entryId=event%3Aone&offset=8000&before=2&after=2');assert.equal(evidence.status,200);assert.equal(evidence.data.nextOffset,8000);
    assert.deepEqual(f.calls,[{method:'memory_search_page',params:{id:'fixture',q:'trip',cursor:'next',limit:5}},{method:'memory_evidence',params:{id:'fixture',entryId:'event:one',offset:8000,before:2,after:2,limit:8000}}]);
    assert.equal((await get(f.admin.url,'/api/memory-evidence?id=fixture&entryId=missing')).status,404);
    const topic=await get(f.admin.url,'/api/memory-items?id=fixture&topic=trips&layer=long&offset=20');assert.equal(topic.status,200);assert.equal(topic.data.items[0].key,'topic');
    assert.deepEqual(f.calls.at(-1),{method:'memory_items',params:{id:'fixture',topic:'trips',layer:'long',offset:20,limit:20}});
  }finally{await f.close();}
});

test('page APIs reject malformed pagination and cross-origin calls before runtime dispatch',{timeout:10000},async()=>{
  const f=await fixture();try{
    for(const route of ['/api/memory-search-page?id=fixture&q=','/api/memory-search-page?id=fixture&q=x&cursor=','/api/memory-search-page?id=fixture&q=x&cursor=a&cursor=b','/api/memory-search-page?id=fixture&q=x&limit=21','/api/memory-search-page?id=fixture&q=x&from=2&to=1','/api/memory-evidence?id=fixture','/api/memory-evidence?id=fixture&entryId=x&offset=-1','/api/memory-evidence?id=fixture&entryId=x&offset=1.2','/api/memory-evidence?id=fixture&entryId=x&limit=8001','/api/memory-evidence?id=fixture&entryId=x&before=6','/api/memory-evidence?id=fixture&entryId=x&after=9007199254740992','/api/memory-evidence?id=fixture&entryId=x&entryId=y','/api/memory-items?id=fixture','/api/memory-items?id=fixture&topic=x&topic=y','/api/memory-items?id=fixture&topic=x&offset=-1','/api/memory-items?id=fixture&topic=x&limit=21','/api/memory-items?id=fixture&topic=x&layer=unknown'])assert.equal((await get(f.admin.url,route)).status,400,route);
    for(const route of ['/api/memory-search-page?id=fixture&q=trip','/api/memory-evidence?id=fixture&entryId=one','/api/memory-items?id=fixture&topic=x']){
      assert.equal((await get(f.admin.url,route,{headers:{Origin:'https://other.example'}})).status,403);
      assert.equal((await get(f.admin.url,route,{method:'POST'})).status,405);
    }
    assert.equal(f.calls.length,0);
  }finally{await f.close();}
});

test('memory semantic diagnostics show provider, evidence, pending tasks and fallbacks as data',async()=>{
 const {semanticPanel}=await import('../public/admin/semantic-view.js');const h=ui();const view=semanticPanel({mode:'prefer',features:{memory_index:true},model:'jev-1.13.0',configured:true,pending:1,counts:[{provider:'jev',count:2},{provider:'llm',count:1}],jobs:[{task:'memory_index',subjectId:'memory:food',status:'pending'}],links:[{task:'memory_index',subjectId:'memory:dinner',targetId:'memory:food',relation:'constraint',provider:'jev',sourceIds:['source:food']}],calls:[{provider:'llm',model:'claude-sonnet-5',status:'completed',durationMs:1000,reason:'timeout',adopted:true,answers:{pair_0:{choice:'constraint',confidence:.95}}}]},h);
 for(const text of ['Jev 优先','等待处理','行为约束','source:food','来源版本有效','Jev 等待超时','claude-sonnet-5','LLM 自评','不是模型隐藏思考'])assert.ok(view.textContent.includes(text),text);
});
