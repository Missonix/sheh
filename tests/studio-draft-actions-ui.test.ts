import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHTML} from 'linkedom';
import {createStudioView} from '../public/admin/studio-view.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const job=(kind:string)=>({id:'job-'+kind,kind,status:'running',createdAt:100,startedAt:100,draftRevision:1});
const draft=(id:string,phase='character',extra={})=>({
  id,phase,revision:1,brief:id+'人物设想',createdAt:100,updatedAt:100,jobs:[],supplements:[],publications:[],conversation:[],
  bundle:{persona:{name:id,identity:'测试人物',background:'临时场景',personality:[],values:[],desires:[],communicationStyle:'简短'},
    appearance:{description:'虚构外形'},coreSummary:'测试'},...extra
});

async function setup(t:any,initial:ReturnType<typeof draft>[]){
  const {document,window}=parseHTML('<html><body><main></main></body></html>');
  const snapshots=new Map(initial.map(d=>[d.id,d])),writes:any[]=[],timers=new Map();
  const browserGlobals:any={document,requestAnimationFrame:(fn:Function)=>fn(),setInterval:(fn:Function,ms:number)=>{timers.set(ms,fn);return {};},
    fetch:async(input:string,init:any={})=>{
      const path=input.split('?')[0],body=init.body?JSON.parse(init.body):null;
      if(path==='/api/session')return Response.json({csrfToken:'test-token'});
      if(path==='/api/studio')return Response.json({drafts:[...snapshots.values()].map(d=>({...d,name:d.bundle?.persona.name})),status:{image:{configured:true}}});
      if(path==='/api/studio/draft'){
        const d=snapshots.get(new URL(input,'https://fixture.test').searchParams.get('id')!);
        return d?Response.json(d):Response.json({error:'找不到草稿'},{status:404});
      }
      writes.push({path,body});
      const d=snapshots.get(body.id);
      if(d?.revision!==body.revision)return Response.json({error:'草稿版本已更新'},{status:409});
      if(path==='/api/studio/discard'){snapshots.delete(d.id);return Response.json({id:d.id,discardedAt:200});}
      if(path==='/api/studio/confirm'){d.phase='images';return Response.json(d);}
      if(path==='/api/studio/generate'){
        const next=job('generate');
        (d.jobs as any[]).unshift(next);
        return Response.json(next);
      }
      throw new Error('unexpected request '+path);
    }};
  const previous=Object.fromEntries(Object.keys(browserGlobals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value] of Object.entries(browserGlobals))Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
  t.after(()=>{for(const key of Object.keys(browserGlobals)){if(previous[key])Object.defineProperty(globalThis,key,previous[key]);else Reflect.deleteProperty(globalThis,key);}});
  window.HTMLElement.prototype.showModal=function(){this.open=true;this.setAttribute('open','');};
  window.HTMLElement.prototype.close=function(){this.open=false;this.removeAttribute('open');this.dispatchEvent(new window.Event('close'));};
  const select=Object.getPrototypeOf(document.createElement('select'));
  if(!Object.getOwnPropertyDescriptor(select,'value')?.set)Object.defineProperty(select,'value',{configurable:true,get(){return this.getAttribute('value')??'';},set(v){this.setAttribute('value',v);}});
  const panel=createStudioView();
  document.querySelector('main')!.append(panel);
  await tick();await tick();
  const button=(name:string,inside=panel)=>[...inside.querySelectorAll('button')].find(n=>n.textContent===name)!;
  const open=()=>panel.querySelector('dialog[open]')!;
  const composer=panel.querySelector('textarea');
  const type=(text:string)=>{composer.value=text;composer.dispatchEvent(new window.Event('input'));};
  return {panel,button,open,writes,snapshots,composer,type,poll:async()=>{timers.get(2500)();await tick();}};
}

test('confirming images and cancelling publication never disposes of the draft',async t=>{
  const ui=await setup(t,[draft('渡口')]);
  ui.button('确认人物，下一步').click();
  assert.match(ui.open().textContent,/渡口/);
  ui.button('继续编辑',ui.open()).click();assert.deepEqual(ui.writes,[]);
  ui.button('确认人物，下一步').click();ui.button('确认并生成图像',ui.open()).click();await tick();
  assert.deepEqual(ui.writes,[{path:'/api/studio/confirm',body:{id:'渡口',revision:1}}]);
  const d:any=ui.snapshots.get('渡口');d.images={turnaround:{assetId:'one'},lifestyle:{assetId:'two'}};
  await ui.poll();
  ui.button('确认创建角色').click();
  ui.button('取消创建，返回草稿',ui.open()).click();
  assert.equal(ui.writes.length,1);assert.equal(ui.snapshots.size,1);
  d.publications=[{status:'published',instanceId:'existing',draftRevision:1}];await ui.poll();
  assert(ui.button('放弃草稿').disabled);
});

test('discard is explicit during text and image generation, retains typed text on cancel, and selects the next draft',async t=>{
  const ui=await setup(t,[draft('A','character',{jobs:[job('generate')]}),draft('B','images',{jobs:[job('image')]})]);
  ui.type('这条补充还没发送');
  ui.button('放弃草稿').click();assert.match(ui.open().textContent,/正在处理/);
  ui.button('保留草稿',ui.open()).click();assert.equal(ui.composer.value,'这条补充还没发送');assert.equal(ui.writes.length,0);
  ui.button('放弃草稿').click();ui.button('确认放弃',ui.open()).click();await tick();
  assert.equal(ui.panel.querySelector('h1')!.textContent,'B');
  assert.equal(ui.panel.querySelector('[data-id=A]'),null);
  ui.button('放弃草稿').click();ui.button('确认放弃',ui.open()).click();await tick();
  assert.deepEqual(ui.writes.map(w=>w.body),[{id:'A',revision:1},{id:'B',revision:1}]);
  assert.equal(ui.panel.querySelectorAll('[data-id]').length,0);
  assert.equal(ui.panel.querySelector('h1')!.textContent,'新人物');
  assert.equal(ui.composer.value,'');
});

test('a stale revision leaves the draft and its unsubmitted text available',async t=>{
  const ui=await setup(t,[draft('A')]);
  ui.type('仍在输入的修订');
  ui.button('放弃草稿').click();ui.snapshots.get('A')!.revision=2;
  ui.button('确认放弃',ui.open()).click();await tick();
  assert.match(ui.open().textContent,/草稿版本已更新/);assert.equal(ui.snapshots.size,1);
  await ui.poll();assert(ui.button('确认放弃',ui.open()).disabled);
  ui.button('保留草稿',ui.open()).click();assert.equal(ui.composer.value,'仍在输入的修订');
});

test('only explicit confirmation clears an unsaved new idea, and an external discard clears the old selection',async t=>{
  const ui=await setup(t,[]);
  ui.type('未保存的角色想法');
  ui.button('放弃草稿').click();ui.button('保留草稿',ui.open()).click();assert.equal(ui.composer.value,'未保存的角色想法');
  ui.button('放弃草稿').click();ui.button('确认放弃',ui.open()).click();await tick();
  assert.deepEqual(ui.writes,[]);assert.equal(ui.composer.value,'');
  ui.snapshots.set('外部草稿',draft('外部草稿'));await ui.poll();
  ui.panel.querySelector('[data-id="外部草稿"]').click();await tick();
  ui.type('尚未提交的补充');ui.snapshots.delete('外部草稿');await ui.poll();
  assert.equal(ui.panel.querySelector('h1').textContent,'新人物');assert.equal(ui.composer.value,'尚未提交的补充');
  assert.equal(ui.panel.querySelector('[data-id="外部草稿"]'),null);
});

test('editing a reviewed initial request keeps the text local until the revised brief is submitted',async t=>{
  const brief='原始人物设定';
  const rejected={id:'second-attempt',kind:'generate',status:'failed',errorCode:'content_filtered',instruction:brief,canReplaceInitialBrief:true};
  const ui=await setup(t,[draft('A','character',{bundle:null,brief,jobs:[rejected],conversation:[{role:'user',status:'failed',id:'turn',createdAt:100,content:brief}]})]);
  let focused=false;ui.composer.focus=()=>{focused=true;};
  assert.equal(ui.button('重试这一轮'),undefined);
  ui.button('修改后再提交').click();await tick();
  assert(focused);assert.equal(ui.composer.value,brief);assert.deepEqual(ui.writes,[]);
  ui.type('我重新整理的完整人物设定');
  ui.button('修改后再提交').click();await ui.poll();
  assert.equal(ui.composer.value,'我重新整理的完整人物设定');
  ui.button('提交修改后的设定').click();await tick();
  assert.deepEqual(ui.writes,[{path:'/api/studio/generate',body:{id:'A',revision:1,instruction:'我重新整理的完整人物设定',replaceInitialBriefFromJob:'second-attempt'}}]);
});

test('editing a later reviewed turn only submits a new instruction against the existing profile',async t=>{
  const rejected={id:'failed-revision',kind:'generate',status:'failed',errorCode:'content_filtered',instruction:'修改工作经历'};
  const ui=await setup(t,[draft('B','character',{jobs:[rejected],conversation:[{role:'assistant',status:'applied',id:'accepted',createdAt:100,content:'已整理'}]})]);
  ui.button('修改后再提交').click();await tick();
  assert.equal(ui.composer.value,'修改工作经历');assert.deepEqual(ui.writes,[]);
  ui.type('补充日常工作安排');
  ui.button('发送').click();await tick();
  assert.deepEqual(ui.writes,[{path:'/api/studio/generate',body:{id:'B',revision:1,instruction:'补充日常工作安排'}}]);
});

test('a correction being edited stays local when another tab replaces the initial request',async t=>{
  const rejected={id:'old-attempt',kind:'generate',status:'failed',errorCode:'content_filtered',instruction:'',canReplaceInitialBrief:true};
  const ui=await setup(t,[draft('D','character',{bundle:null,jobs:[rejected],conversation:[{role:'user',status:'failed',id:'failed',createdAt:100,content:'旧设定'}]})]);
  ui.button('修改后再提交').click();ui.type('未提交的新设定');
  const changed:any=ui.snapshots.get('D');
  changed.revision=2;changed.brief='另一页已提交的设定';changed.jobs=[{...rejected,id:'new-attempt'}];
  await ui.poll();
  assert(ui.button('提交修改后的设定').disabled);
  assert.equal(ui.composer.value,'未提交的新设定');assert.deepEqual(ui.writes,[]);
  ui.button('基于最新版继续').click();ui.button('提交修改后的设定').click();await tick();
  assert.deepEqual(ui.writes,[{path:'/api/studio/generate',body:{id:'D',revision:2,instruction:'未提交的新设定',replaceInitialBriefFromJob:'new-attempt'}}]);
});

test('a transport failure keeps the ordinary retry action',async t=>{
  const failed={id:'network-fault',kind:'generate',status:'failed',errorCode:'connection_failed',instruction:'补充经历'};
  const ui=await setup(t,[draft('C','character',{jobs:[failed],conversation:[{role:'user',status:'failed',id:'failed',createdAt:100,content:'补充经历'}]})]);
  assert.equal(ui.button('修改后再提交'),undefined);
  ui.button('重试这一轮').click();await tick();
  assert.deepEqual(ui.writes,[{path:'/api/studio/generate',body:{id:'C',revision:1,instruction:'补充经历'}}]);
});
