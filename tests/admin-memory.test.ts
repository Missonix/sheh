import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startAdmin } from '../src/admin.ts';
import { socketPath } from '../src/client.ts';
import { renderMemories } from '../public/admin/views.js';
import { Kernel } from '../src/kernel.ts';
import { callBudget } from '../src/diagnostics.ts';
import { recordMemoryContext, readMemoryContext } from '../src/memory-store.ts';

async function fixture(handler:(method:string,params:any)=>unknown) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ssai-memory-admin-'));
  const calls:any[]=[];const sockets=new Set<net.Socket>();
  const runtime=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));let buffer='';socket.on('data',chunk=>{buffer+=chunk;const boundary=buffer.indexOf('\n');if(boundary<0)return;const payload=JSON.parse(buffer.slice(0,boundary));calls.push({method:payload.method,params:payload.params});socket.end(JSON.stringify({id:payload.id,ok:true,result:handler(payload.method,payload.params)})+'\n');});});
  await new Promise<void>((resolve,reject)=>{runtime.once('error',reject);runtime.listen(socketPath(root),resolve);});
  const admin=await startAdmin(root,0);
  return {calls,admin,close:async()=>{await admin.close();for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>runtime.close(()=>resolve()));await fs.rm(root,{recursive:true,force:true});}};
}
function httpCall(base:string,route:string,options:{method?:string;headers?:Record<string,string>;body?:string}={}):Promise<{status:number;data:any;text:string}> {
  return new Promise((resolve,reject)=>{
    const target=new URL(base);
    const req=http.request({hostname:target.hostname,port:target.port,path:route,method:options.method||'GET',headers:options.headers},res=>{
      let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);
      res.on('end',()=>{let data;try{data=JSON.parse(text);}catch{}resolve({status:res.statusCode||0,data,text});});
    });
    req.on('error',reject);req.setTimeout(3000,()=>req.destroy(new Error('HTTP timeout')));req.end(options.body);
  });
}

test('memory endpoints preserve empty snapshots and exact captured context, search is read only and scrubbed',{timeout:10000},async()=>{
  const f=await fixture((method,params)=>method==='memory_snapshot'?{items:[],contexts:[],revisions:[],jobs:[],revision:0,cursor:0}:method==='memory_search'?[{id:'seen-1',text:'角色看见的内容',at:10}]:params.runId==='missing'?null:{runId:params.runId,prompt:'实际保存的提示 Bearer fixture-secret',selection:{recent:[],long:[]},input:{password:'fixture-password'}});
  try {
    const snapshot=await httpCall(f.admin.url,'/api/memory?id=linche');assert.equal(snapshot.status,200);assert.deepEqual(snapshot.data.items,[]);assert.equal(Object.hasOwn(snapshot.data,'prompt'),false);
    const context=await httpCall(f.admin.url,'/api/memory-context?id=linche&runId=run-42');assert.equal(context.status,200);assert.match(context.data.prompt,/实际保存的提示/);assert.ok(!context.text.includes('fixture-secret'));assert.ok(!context.text.includes('fixture-password'));
    const search=await httpCall(f.admin.url,'/api/memory-search?id=linche&q=%E9%92%B1%E5%8C%85&from=0&to=10&limit=5');assert.equal(search.status,200);assert.equal(search.data[0].text,'角色看见的内容');
    assert.deepEqual(f.calls.slice(0,3),[{method:'memory_snapshot',params:{id:'linche'}},{method:'memory_context',params:{id:'linche',runId:'run-42'}},{method:'memory_search',params:{id:'linche',q:'钱包',from:0,to:10,limit:5}}]);
    assert.equal((await httpCall(f.admin.url,'/api/memory-context?id=linche&runId=missing')).status,404);
    assert.equal((await httpCall(f.admin.url,'/memory-view.js')).status,200);
  }finally{await f.close();}
});

test('memory APIs reject malformed IDs, duplicate params, invalid time ranges and cross-origin access before RPC',{timeout:10000},async()=>{
  const f=await fixture(()=>({items:[],contexts:[]}));
  try {
    for(const route of ['/api/memory','/api/memory?id=../x','/api/memory?id=linche&id=other','/api/memory?id=linche&q=x','/api/memory-context?id=linche','/api/memory-context?id=linche&runId=x%0Ay','/api/memory-context?id=linche&runId=x&runId=y','/api/memory-search?id=linche&q=x&q=y','/api/memory-search?id=linche&q=%00',`/api/memory-search?id=linche&q=${'x'.repeat(201)}`,'/api/memory-search?id=linche&from=2&to=1','/api/memory-search?id=linche&limit=0','/api/memory-search?id=linche&limit=101','/api/memory-search?id=linche&from=9007199254740992','/api/memory-search?id=linche&to=1.2','/api/memory-search?id=linche&method=send']) assert.equal((await httpCall(f.admin.url,route)).status,400,route);
    for(const route of ['/api/memory?id=linche','/api/memory-context?id=linche&runId=x','/api/memory-search?id=linche&q=x']) {
      assert.equal((await httpCall(f.admin.url,route,{headers:{Origin:'https://other.example'}})).status,403);
      assert.equal((await httpCall(f.admin.url,route,{headers:{Host:'attacker.example'}})).status,403);
      assert.equal((await httpCall(f.admin.url,route,{method:'POST'})).status,405);
    }
    assert.equal(f.calls.length,0);
  }finally{await f.close();}
});

test('restoring one memory revision requires CSRF and cannot carry unrelated control fields',{timeout:10000},async()=>{
  const f=await fixture((_method,params)=>params);
  try {
    const {data}=await httpCall(f.admin.url,'/api/session');const headers={Origin:f.admin.url,'Content-Type':'application/json','X-CSRF-Token':data.csrfToken};
    const payload={id:'linche',method:'memory_restore',key:'user.preference',revision:3};
    assert.equal((await httpCall(f.admin.url,'/api/control',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})).status,403);
    for(const body of [{...payload,revision:0},{...payload,revision:1.1},{...payload,key:''},{...payload,revision:'3'},{...payload,eventId:'extra'},{...payload,method:'pause'},{...payload,all:true}]) assert.equal((await httpCall(f.admin.url,'/api/control',{method:'POST',headers,body:JSON.stringify(body)})).status,400);
    assert.equal(f.calls.length,0);
    assert.equal((await httpCall(f.admin.url,'/api/control',{method:'POST',headers,body:JSON.stringify(payload)})).status,200);
    assert.deepEqual(f.calls,[{method:'memory_restore',params:{id:'linche',key:'user.preference',revision:3}}]);
  }finally{await f.close();}
});

class Element {
  tag:string;className:string;text:string;dataset:Record<string,string>={};attributes:Record<string,string>={};children:Element[]=[];listeners:Record<string,Function>={};value='';
  constructor(tag:string,className='',text:unknown=''){this.tag=tag;this.className=className;this.text=String(text??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  addEventListener(key:string,fn:Function){this.listeners[key]=fn;}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
function domHelpers(){const node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};return{node,add,button:(label:string,key:string,click:Function)=>{const el=node('button','',label);el.dataset.focusKey=key;el.addEventListener('click',click);return el;},badge:(text:string)=>node('span','',text),empty:(title:string,subtitle:string)=>node('div','',`${title} ${subtitle}`),time:(at:unknown)=>String(at??'—'),definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),control:()=>{},openSource:()=>{},online:true,busy:false};}

test('memory view separates overview and captured calls, never reconstructs uncaptured context, and preserves subjective classifications',()=>{
  const ui=domHelpers();const snapshot={items:[],contexts:[],jobs:[],revisions:[],cursor:0,revision:0};
  const blank=renderMemories({narrative:{entries:[{text:'This must not become a prompt'}]}},ui,{tab:'context',snapshot});
  for(const label of ['记忆概览','调用快照','近期记忆','长期记忆','经历检索','尚未采集上下文'])assert.ok(blank.textContent.includes(label));
  assert.ok(!blank.textContent.includes('This must not become a prompt'));
  const item={id:'m1',key:'impression',kind:'impression',layer:'long',content:'我觉得他可能很在意这件事',reason:'此事多次影响我们的交流',sourceIds:['source-1'],status:'active',revision:2};
  const long=renderMemories({status:{now:100}},ui,{tab:'long',snapshot:{...snapshot,items:[item]}});
  for(const label of ['主观印象','保留原因','此事多次影响我们的交流','来源 1'])assert.ok(long.textContent.includes(label));
  const past=renderMemories({},ui,{tab:'context',runId:'run1',snapshot:{...snapshot,contexts:[{runId:'run1',at:10}]},context:{id:'c1',runId:'run1',at:10,revision:2,prompt:'EXACT CAPTURED PROMPT',selection:{recent:[],long:[]}}});
  assert.ok(past.textContent.includes('EXACT CAPTURED PROMPT'));
});

test('late memory responses cannot replace a different character, search or captured run',async()=>{
  // Exercise the real browser controller functions with controlled HTTP completion order.
  const source=await fs.readFile(new URL('../public/admin/app.js',import.meta.url),'utf8');
  const controller=source.slice(source.indexOf('function memoryViewState()'),source.indexOf('async function control('));
  assert.ok(controller.includes('async function searchMemory()'));
  const pending:Array<{path:string;resolve:(value:any)=>void}>=[];
  const sandbox:any={URLSearchParams,setTimeout,clearTimeout,view:{id:'linche',page:'memories'},renderPage:()=>{},request:(path:string)=>new Promise(resolve=>pending.push({path,resolve}))};
  vm.runInNewContext(controller,sandbox);sandbox.view.memories=sandbox.memoryViewState();
  const loadingOld=sandbox.refreshMemory();
  sandbox.view.id='other';sandbox.view.memories=sandbox.memoryViewState();
  const loadingNew=sandbox.refreshMemory();
  pending[1].resolve({items:[{id:'other-memory'}],contexts:[]});await loadingNew;
  pending[0].resolve({items:[{id:'linche-memory'}],contexts:[]});await loadingOld;
  assert.equal(sandbox.view.memories.snapshot.items[0].id,'other-memory');

  sandbox.view.memories.tab='archive';sandbox.view.memories.query='钱包';
  const oldSearch=sandbox.searchMemory();sandbox.updateMemoryView({query:'地铁',searchResults:null});const newSearch=sandbox.searchMemory();
  pending[3].resolve([{id:'new-search'}]);await newSearch;pending[2].resolve([{id:'old-search'}]);await oldSearch;
  assert.equal(sandbox.view.memories.searchResults[0].id,'new-search');

  sandbox.view.memories.tab='context';sandbox.view.memories.runId='old-run';
  const oldContext=sandbox.refreshMemoryContext();sandbox.updateMemoryView({runId:'new-run',context:null});const newContext=sandbox.refreshMemoryContext();
  pending[5].resolve({runId:'new-run',prompt:'new captured prompt'});await newContext;
  pending[4].resolve({runId:'old-run',prompt:'old captured prompt'});await oldContext;
  assert.equal(sandbox.view.memories.context.runId,'new-run');
});

test('memory polling advances a captured run status without rebuilding its prompt or regressing on a late response',async()=>{
  const source=await fs.readFile(new URL('../public/admin/app.js',import.meta.url),'utf8');
  const controller=source.slice(source.indexOf('function memoryViewState()'),source.indexOf('async function control('));
  const pending:Array<{path:string;resolve:(value:any)=>void}>=[];
  const sandbox:any={URLSearchParams,setTimeout,clearTimeout,view:{id:'linche',page:'memories'},renderPage:()=>{},request:(path:string)=>new Promise(resolve=>pending.push({path,resolve}))};
  vm.runInNewContext(controller,sandbox);sandbox.view.memories=sandbox.memoryViewState();
  const m=sandbox.view.memories;m.runId='selected-run';m.context={runId:'selected-run',status:'running',prompt:'immutable saved prompt',selection:{recent:[],long:[]}};
  const selection=m.context.selection;
  const refresh=sandbox.refreshMemory();pending[0].resolve({items:[],contexts:[{runId:'selected-run',status:'completed'}]});await refresh;
  assert.equal(m.context.status,'completed');assert.equal(m.context.prompt,'immutable saved prompt');assert.equal(m.context.selection,selection);
  assert.equal(pending.length,1,'a status-only change must not fetch or reconstruct the saved prompt');

  m.context=null;m.snapshot={items:[],contexts:[{runId:'selected-run',status:'running'}]};
  const detail=sandbox.refreshMemoryContext();const poll=sandbox.refreshMemory();
  pending[2].resolve({items:[],contexts:[{runId:'selected-run',status:'completed'}]});await poll;
  pending[1].resolve({runId:'selected-run',status:'running',prompt:'exact delayed snapshot'});await detail;
  assert.equal(m.context.status,'completed');assert.equal(m.context.prompt,'exact delayed snapshot');

  const olderPoll=sandbox.refreshMemory();pending[3].resolve({items:[],contexts:[{runId:'selected-run',status:'running'}]});await olderPoll;
  assert.equal(m.context.status,'completed','an older running response cannot replace an observed terminal status');
});

test('memory calls do not exhaust conversation receipts and polling never includes captured prompts',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ssai-memory-budget-'));const kernel=new Kernel(root);
  try {
    await kernel.init({id:'fixture',personaPath:fileURLToPath(new URL('../characters/linche.json',import.meta.url)),provider:'demo',clock:'test'});
    const store=kernel.store('fixture');const now=kernel.now(store);
    store.set('config',{...store.config,lifeEnabled:false,maxDailyCalls:1,memoryConsolidation:{maxDailyCalls:2}});
    const eventId=store.enqueue('wake',{},'memory-budget-fixture',now).eventId;
    store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES ('memory-fixture',?,?,?,'completed','memory')").run(eventId,store.state.version,now);
    const budget=callBudget(store,now);assert.equal(budget.used,0);assert.equal(budget.memory.used,1);assert.equal(budget.memory.limit,null);assert.deepEqual(budget.byPurpose,[]);
    const sent=await kernel.dispatch('send',{id:'fixture',text:'等你有空聊聊。'}) as any;
    assert.equal(sent.receipt.stage,'queued','memory budget must not produce a false conversation budget warning');
    recordMemoryContext(store,'memory-fixture',{memoryContext:{recent:[],long:[],index:[],revision:0}},'exact-private-prompt-fixture',now);
    const saved=readMemoryContext(store,'memory-fixture') as any;
    assert.equal(saved.prompt,'exact-private-prompt-fixture');assert.equal(saved.provider,'demo');
    const snapshot=await kernel.dispatch('diagnostics',{id:'fixture'}) as any;
    assert.equal(snapshot.detail.memory.contextCount,1);assert.ok(!JSON.stringify(snapshot).includes('exact-private-prompt-fixture'));
    store.set('config',{...store.config,memoryConsolidation:{maxDailyCalls:0}});
    assert.equal(callBudget(store,now).memory.limit,null,'a retired zero quota is ignored');
  } finally {kernel.close();await fs.rm(root,{recursive:true,force:true});}
});

test('diagnostic memory usage counts model attempts, not jobs, and excludes preparation-only runs',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ssai-memory-budget-steps-'));const kernel=new Kernel(root);
  try{
    await kernel.init({id:'fixture',personaPath:fileURLToPath(new URL('../characters/linche.json',import.meta.url)),provider:'demo',clock:'test'});
    const store=kernel.store('fixture'),now=kernel.now(store),day=Date.parse(new Date(now).toISOString().slice(0,10));
    const event=store.enqueue('wake',{},'budget-steps',now).eventId;
    const run=store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,1,?,'completed','memory')");
    for(const id of ['legacy','multi-step','preparation-only'])run.run(id,event,now);
    store.set('memory_step_accounting:preparation-only',true);
    const step=store.db.prepare("INSERT INTO memory_job_steps(id,job_id,run_id,kind,status,started_at) VALUES (?,'job','multi-step',?,?,?)");
    step.run('draft','consolidation','completed',now);step.run('review-failed','review','failed',now);step.run('review-retry','review','completed',now);
    step.run('lookup','read_experience','completed',now);step.run('old-review','review','completed',day-1);step.run('tomorrow-review','review','completed',day+86400000);
    const before=store.db.prepare('SELECT total_changes() AS n').get();
    const budget=callBudget(store,now);
    assert.equal(budget.memory.used,4,'three model attempts plus one pre-step legacy run; no double counting or zero-call preparation');
    assert.equal(budget.used,0);assert.deepEqual(budget.byPurpose,[]);assert.equal(budget.memory.resetsAt,null);
    assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(),before);
  }finally{kernel.close();await fs.rm(root,{recursive:true,force:true});}
});
