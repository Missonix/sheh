import { createRolesView } from './roles-view.js';
import { createCharacterProfileView } from './character-profile.js';
import { createStudioView } from './studio-view.js';
import { createSettingsView } from './settings-view.js';
import { rememberTraceSelection, restoreTraceSelection } from './trace-selection.js';
import { sleepStageLabels } from './sleep-view.js';
import { renderTrace } from './trace.js';
import { renderCharacter, renderMemories, renderDiagnostics } from './views.js';
import { characterContextState, contextCallKey, workingMemoryViewState, renderWorkingMemoryDialog } from './context-view.js';

const $ = id => document.getElementById(id);
let studioPanel=null,settingsPanel=null,settingsDialog=null,settingsOpener=null,profilePanel=null,rolesPanel=null;
const titles = { roles:'角色列表', settings:'设置', studio:'角色创作', trace:'剧情总账', character:'当前角色情况', profile:'角色档案', memories:'角色记忆', diagnostics:'运行诊断' };
const view = { id:null, page:'trace', data:null, online:false, token:null, busy:false, refreshing:false, timer:null,
  trace:{preset:'all',lane:'',query:'',mode:'list',items:[],page:null,loading:false,loadingOlder:false,error:'',generation:0,selectedId:null,detail:null,detailLoading:false,detailError:'',detailTab:'content',follow:true,scrollTop:0,windowBefore:null,timeline:{data:null,loading:false,error:'',scale:'sequence',includeIdle:false,viewport:null,scopeMode:'recent',recentIds:null,range:null,focusIds:[],interacting:false}},
  memories:memoryViewState(), characterContext:characterContextState(), workingMemory:workingMemoryViewState(), diagnostics:{tab:'runs'}, scroll:new Map(), signatures:new Map() };
const statuses = {attention_buffered:'已感知，继续活动',pending:'等待处理',running:'处理中',done:'已完成',completed:'已完成',failed:'失败',cancelled:'已取消',stale:'本轮未提交',superseded:'已被修正',requested:'等待执行',unknown:'结果待确认',active:'进行中',paused:'已暂停',abandoned:'已放下',interrupted:'进程中断',delivered:'已投递',expired:'已过期'};
export function node(tag,className,text) { const el=document.createElement(tag); if(className)el.className=className;if(text!==undefined&&text!==null)el.textContent=String(text);return el; }
function add(parent,...children){for(const child of children.flat())if(child!=null)parent.append(child);return parent;}
const list=value=>Array.isArray(value)?value:[];
const parsed=value=>{if(typeof value!=='string')return value||{};try{return JSON.parse(value);}catch{return {};}};
const textValue=(v,fallback='—')=>v===null||v===undefined||v===''?fallback:typeof v==='object'?JSON.stringify(v,null,2):String(v);
function time(value,short=false){if(value===null||value===undefined||!Number.isFinite(new Date(value).getTime()))return '—';return new Intl.DateTimeFormat('zh-CN',short?{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}:{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(new Date(value));}
function button(label,key,onClick,style=''){const el=node('button',`button ${style}`,label);el.type='button';el.dataset.focusKey=key;el.addEventListener('click',onClick);return el;}
function badge(label,status='neutral'){const tone=['failed','error','unknown'].includes(status)?'error':['completed','done','active','good','delivered'].includes(status)?'good':['running','pending','paused','warning'].includes(status)?'warning':'neutral';return node('span',`badge ${tone}`,label);}
function definition(rows){const el=node('dl','definition-list');for(const [key,val]of rows)add(el,add(node('div','definition-row'),node('dt','',key),node('dd','',textValue(val))));return el;}
function details(title,content,key){const el=node('details','details');el.dataset.detailKey=key;return add(el,node('summary','',title),node('pre','raw-json',textValue(content)));}
function empty(title,description){return add(node('div','empty-state'),node('span','empty-symbol','≋'),node('h3','',title),node('p','',description));}
function stateChanges(decision){const d=parsed(decision),before=d.stateBefore,after=d.stateAfter;const box=node('div','state-diff');if(!before||!after)return empty('没有本轮状态快照','这条记录没有保存角色参数的前后快照。');const names={valence:'心情',arousal:'唤醒程度',energy:'精力',trust:'信任',familiarity:'熟悉',affinity:'好感'};for(const group of ['emotion','relationship'])for(const [key,name]of Object.entries(names)){const a=before[group]?.[key],b=after[group]?.[key];if(typeof a!=='number'||typeof b!=='number')continue;add(box,add(node('div','state-diff-row'),node('span','',name),node('span','before-value',a.toFixed(3)),node('span','diff-arrow','→'),node('strong','',b.toFixed(3)),node('span',`delta ${b>a?'positive':b<a?'negative':''}`,b===a?'未变化':`${b>a?'+':''}${(b-a).toFixed(3)}`)));}return box;}
function current(){return view.data?.selectedId===view.id?view.data.detail:null;}
let searchComposition=null,compositionRenderPending=false;
/** Keep the native input node alive until the IME has committed its final input event. */
function bindSearchInput(input,onValue){
  const scope={id:view.id,page:view.page,tab:view.memories.tab,preset:view.trace.preset,lane:view.trace.lane};
  const valid=()=>input.isConnected&&view.id===scope.id&&view.page===scope.page&&(scope.page==='memories'?view.memories.tab===scope.tab:view.trace.preset===scope.preset&&view.trace.lane===scope.lane);
  let published=input.value,composing=false,finishTimer=null;
  const session={valid,cancel:()=>{clearTimeout(finishTimer);finishTimer=null;composing=false;}};
  const publish=()=>{if(valid()&&input.value!==published){published=input.value;onValue(published);}};
  const begin=()=>{
    // An earlier committed query may still finish; its response is allowed to
    // update state, but renderPage keeps this native composition node intact.
    searchComposition?.cancel();
    composing=true;searchComposition=session;
  };
  const finish=()=>{
    if(!composing)return;
    clearTimeout(finishTimer);
    // Some browsers emit the final input after compositionend. Replacing the
    // input synchronously here would lose that event or cancel the next word.
    finishTimer=setTimeout(()=>{
      composing=false;finishTimer=null;
      if(searchComposition!==session)return;
      searchComposition=null;
      publish();
      if(compositionRenderPending)renderPage();
    },0);
  };
  input.addEventListener('compositionstart',begin);
  input.addEventListener('compositionend',finish);
  input.addEventListener('blur',finish);
  input.addEventListener('input',event=>{
    if(event.isComposing){if(!composing)begin();return;}
    if(!composing)publish();
  });
}
function banner(id,message){$(id).textContent=message||'';$(id).hidden=!message;}
async function request(path,options={}){const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),10000);try{const response=await fetch(path,{cache:'no-store',...options,signal:controller.signal});const data=await response.json();if(!response.ok)throw Object.assign(new Error(data.error||'请求未能完成'),{status:response.status,code:data.code});return data;}finally{clearTimeout(timeout);}}
function preserve(callback){
  const active=document.activeElement,focusKey=active?.dataset?.focusKey;
  const textControl=el=>el instanceof HTMLInputElement||(typeof HTMLTextAreaElement!=='undefined'&&el instanceof HTMLTextAreaElement);
  const selection=textControl(active)?[active.selectionStart,active.selectionEnd]:null;
  const positions=[...document.querySelectorAll('[data-scroll-key]')].map(el=>[el.dataset.scrollKey,el.scrollTop,el.scrollLeft]);
  const opened=new Set([...document.querySelectorAll('details[open][data-detail-key]')].map(el=>el.dataset.detailKey));
  callback();
  // Restore expanded content before scrolling so a collapsed tree cannot clamp the saved offset.
  for(const el of document.querySelectorAll('details[data-detail-key]'))el.open=opened.has(el.dataset.detailKey);
  for(const [key,top,left]of positions){const el=[...document.querySelectorAll('[data-scroll-key]')].find(e=>e.dataset.scrollKey===key);if(el){el.scrollTop=top;el.scrollLeft=left;}}
  if(focusKey){const el=[...document.querySelectorAll('[data-focus-key]')].find(e=>e.dataset.focusKey===focusKey);el?.focus({preventScroll:true});if(selection&&textControl(el)){try{el.setSelectionRange(...selection);}catch{/* Checkbox and number inputs have no text selection. */}}}
}
function helpers(){return {node,add,list,parsed,time,textValue,button,badge,definition,details,empty,stateChanges,online:view.online,busy:view.busy,refreshing:view.refreshing,refreshData:refresh,labelStatus:s=>statuses[s]||s,
  openCharacterContext,closeCharacterContext,selectCharacterContext,openWorkingMemory,closeWorkingMemory,refreshWorkingMemory,
  openSource,control,openQqSettings:()=>openSettings('channels'),openDiagnostics:()=>selectPage('diagnostics'),switchMemoryTab,switchDiagnosticsTab:tab=>{view.diagnostics.tab=tab;renderPage();void syncCharacterContext(current()?.characterContext);},setMemoryQuery,setMemoryKind:kind=>updateMemoryView({kind}),setMemoryDate,selectMemoryContext,searchMemory,loadMemoryTopic,loadMoreMemorySearch,openMemoryEvidence,closeMemoryEvidence,readMoreMemoryEvidence,
  trace:view.trace,bindSearchInput,setTraceFilter,selectEntry,selectTimelineEntry,focusTimeline,refreshTimeline,renderTracePage:renderPage,closeEntry,loadEarlier,latest,changeDetailTab:tab=>{view.trace.detailTab=tab;renderPage();},setTraceMode:mode=>{view.trace.mode=mode;renderPage();},setFollow:follow=>{view.trace.follow=follow;updateFollow();},exportTrace};}
function updateFollow(){const el=document.querySelector('[data-follow-button]');if(el){el.textContent=view.trace.windowBefore?'返回最新':view.trace.follow?'正在跟随':'跟随最新';el.setAttribute('aria-pressed',String(view.trace.follow));}}
function renderHeader(){const detail=current(),instances=list(view.data?.instances);const select=$('instance-select');const signature=JSON.stringify(instances.map(i=>[i.id,i.name,i.provider]));if(select.dataset.signature!==signature){select.replaceChildren(...instances.map(i=>{const names=instances.filter(other=>other.name===i.name);const label=names.length>1?`${i.name}（${names.findIndex(other=>other.id===i.id)+1}）`:i.name;const opt=node('option','',label);opt.value=i.id;return opt;}));select.dataset.signature=signature;}if(view.id)select.value=view.id;
const name=detail?.persona?.name||instances.find(i=>i.id===view.id)?.name||'角色';$('instance-avatar').textContent=Array.from(name)[0];document.title=`${titles[view.page]} · ${['settings','roles','studio'].includes(view.page)?'工作台':name}`;
const status=detail?.status;$('instance-context').replaceChildren(node('span',`status-dot ${status?.paused?'pending':status?.lastError?'error':'good'}`),document.createTextNode(status?`${status.paused?'已暂停':sleepStageLabels[detail?.rest?.stage]||(status.sleeping?'睡眠中':'清醒')} · ${status.provider==='demo'?'离线演示':'实时模型'}`:'等待运行端'));
if($('connection'))$('connection').replaceChildren(node('span',`status-dot ${view.online?'good':'error'}`),document.createTextNode(view.online?'已连接':'未连接'));if($('connection'))$('connection').title=view.data?`上次更新 ${time(view.data.refreshedAt)}`:'';
if($('refresh'))$('refresh').disabled=view.refreshing;if($('pause-toggle')){$('pause-toggle').hidden=!status;$('pause-toggle').textContent=status?.paused?'恢复角色':'暂停角色';$('pause-toggle').disabled=view.busy||!view.online;}
const problems=list(detail?.events).filter(e=>e.awareness?.readAt!==null&&(e.status==='failed'||e.status==='pending'&&e.error)).length;$('issue-count').hidden=!problems;$('issue-count').textContent=String(problems);
for(const el of $('navigation').querySelectorAll('[data-page]')){if(el.dataset.page===view.page)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');}if(settingsDialog?.open)settingsPanel?.updateRuntime();if(view.page==='roles')rolesPanel?.update({instances,online:view.online,busy:view.busy,action:view.roleAction});}
let workingMemoryModal=null,workingMemoryModalSignature='';
function renderPage(){renderHeader();if(view.page==='studio'&&studioPanel?.isConnected||view.page==='profile'&&profilePanel?.isConnected||view.page==='roles'&&rolesPanel?.isConnected)return;if(searchComposition){if(searchComposition.valid()){compositionRenderPending=true;return;}searchComposition.cancel();searchComposition=null;}compositionRenderPending=false;if(view.trace.timeline.interacting){view.trace.timeline.pendingRender=true;return;}view.trace.timeline.pendingRender=false;const detail=current();preserve(()=>{let content;if(view.page==='roles'){rolesPanel??=createRolesView({openRole:(id,page)=>{selectInstance(id);selectPage(page);},createRole:()=>selectPage('studio'),controlRole:(id,method)=>control(method,null,id)});rolesPanel.update({instances:list(view.data?.instances),online:view.online,busy:view.busy,action:view.roleAction});content=rolesPanel;}else if(view.page==='studio'){studioPanel??=createStudioView({onPublished:result=>{selectInstance(result.id);selectPage('profile');}});content=studioPanel;}else if(!detail)content=empty(view.online?'还没有角色记录':'正在连接角色运行端',view.online?'从终端创建角色后即可查看。':'已有记录会在连接恢复后继续更新。');else if(view.page==='trace')content=renderTrace(detail,helpers());else if(view.page==='profile'){profilePanel??=createCharacterProfileView({id:view.id,detail,request});content=profilePanel;}else if(view.page==='character')content=renderCharacter(detail,helpers(),view.workingMemory);else if(view.page==='memories')content=renderMemories(detail,helpers(),view.memories);else content=renderDiagnostics(detail,helpers(),view.diagnostics,view.characterContext);$('content-panel').replaceChildren(content);$('content-panel').setAttribute('aria-label',titles[view.page]);});syncWorkingMemoryDialog();}
function openSettings(section){
  if(settingsDialog?.open){if(section==='channels')settingsPanel.openChannels();return;}
  settingsOpener=document.activeElement;
  if(!settingsDialog){
    settingsDialog=document.createElement('dialog');settingsDialog.className='settings-dialog';settingsDialog.setAttribute('aria-labelledby','settings-title');
    settingsPanel=createSettingsView({getRuntime:()=>({online:view.online,selectedId:view.id,detail:current(),instances:list(view.data?.instances)}),onClose:()=>closeSettings()});
    settingsDialog.append(settingsPanel);document.body.append(settingsDialog);
    settingsDialog.addEventListener('cancel',event=>{event.preventDefault();closeSettings();});
    let backdropDown=false;
    settingsDialog.addEventListener('pointerdown',event=>{backdropDown=event.target===settingsDialog;});
    settingsDialog.addEventListener('click',event=>{if(backdropDown&&event.target===settingsDialog)closeSettings();backdropDown=false;});
  }
  history.replaceState(null,'','#settings');settingsDialog.showModal();settingsPanel.onShow(section);
}
function closeSettings(restoreHash=true){
  if(!settingsDialog?.open)return;
  settingsPanel.clearSecrets();settingsDialog.close();
  if(restoreHash)history.replaceState(null,'',`#${view.page}`);
  if(settingsOpener?.isConnected)settingsOpener.focus({preventScroll:true});
}
function selectPage(page){if(page==='settings'){openSettings();return;}if(settingsDialog?.open)closeSettings(false);if(!titles[page])page='trace';const previousPage=view.page;if(previousPage==='profile'&&page!=='profile')profilePanel?.closePreview();if(page!=='character'&&view.workingMemory.open){view.workingMemory.open=false;view.workingMemory.loading=false;view.workingMemory.generation++;}view.page=page;history.replaceState(null,'',`#${page}`);renderPage();if(page==='trace')void refreshTrace();if(page==='memories')void refreshMemory();if(page==='diagnostics')void syncCharacterContext(current()?.characterContext);}
function resetTrace(){const old=view.trace;view.trace={...old,items:[],page:null,selectedId:null,detail:null,error:'',detailError:'',generation:old.generation+1,loading:false,loadingOlder:false,scrollTop:0,windowBefore:null,selectionOrigin:null,revealId:null,navigationVersion:(old.navigationVersion||0)+1,timeline:{...old.timeline,data:null,loading:false,error:'',viewport:null,scopeMode:'recent',recentIds:null,range:null,focusIds:[],interacting:false},follow:true};}
function selectInstance(id){if(id===view.id)return;clearTimeout(memorySearchTimer);try{sessionStorage.setItem('admin-selected-role',id);}catch{}profilePanel?.closePreview();profilePanel=null;view.id=id;view.data=null;view.signatures.delete(id);resetTrace();view.memories=memoryViewState();view.characterContext=characterContextState();view.workingMemory=workingMemoryViewState();renderPage();void refresh();}
function traceParams(before){const t=view.trace;const params=new URLSearchParams({id:view.id,view:t.preset,limit:'100'});if(t.query.trim())params.set('q',t.query.trim());if(t.lane)params.set('lane',t.lane);if(before)params.set('before',String(before));return params;}
let searchTimer;
function setTraceFilter(key,value){if(view.trace[key]===value&&!(key==='preset'&&view.trace.lane))return;view.trace[key]=value;if(key==='preset'){view.trace.lane='';view.trace.mode=value==='narrative'?'reading':'list';}resetTrace();if(key==='query'){clearTimeout(searchTimer);searchTimer=setTimeout(()=>{void refreshTrace();},220);}else{renderPage();void refreshTrace();}}
function mergeItems(items){const map=new Map(view.trace.items.map(item=>[item.id,item]));for(const item of items)map.set(item.id,item);view.trace.items=[...map.values()].sort((a,b)=>a.seq-b.seq);}
async function refreshTrace(){const t=view.trace;void refreshTimeline();if(!view.id||t.loading)return;const generation=t.generation,id=view.id,windowBefore=t.windowBefore,navigation=t.navigationVersion||0;const valid=()=>view.trace===t&&t.generation===generation&&view.id===id&&t.windowBefore===windowBefore&&(t.navigationVersion||0)===navigation;t.loading=true;try{const page=await request(`/api/trace?${traceParams(windowBefore)}`);if(!valid())return;const oldSignature=JSON.stringify([t.page,t.items.slice(-100)]);const previousLast=t.items.at(-1)?.seq;const additions=[...(page.items||[])];let bridge=page;
while(previousLast&&bridge.hasMore&&bridge.items?.[0]?.seq>previousLast){bridge=await request(`/api/trace?${traceParams(bridge.items[0].seq)}`);if(!valid())return;additions.push(...(bridge.items||[]));}
mergeItems(additions);t.page=page;t.error='';t.loading=false;if(view.page==='trace'&&JSON.stringify([t.page,t.items.slice(-100)])!==oldSignature){renderPage();if(t.follow)latest(false);}
if(t.selectedId)void refreshDetail(t.selectedId,false);
}catch(error){if(!valid())return;t.error=error.message;t.loading=false;if(view.page==='trace')renderPage();}finally{if(view.trace.generation===generation)t.loading=false;}}
async function loadEarlier(){const t=view.trace;if(t.loadingOlder||!t.items.length)return;const first=t.items[0].seq;if(first<=1)return;const generation=t.generation,id=view.id,navigation=t.navigationVersion||0,windowBefore=t.windowBefore;const valid=()=>view.trace===t&&t.generation===generation&&view.id===id&&(t.navigationVersion||0)===navigation&&t.windowBefore===windowBefore;const scroller=document.querySelector('.trace-scroll');const anchor=scroller?.querySelector('[data-entry-id]');const anchorId=anchor?.dataset.entryId,anchorTop=anchor?.getBoundingClientRect().top;t.loadingOlder=true;t.follow=false;renderPage();try{const page=await request(`/api/trace?${traceParams(first)}`);if(!valid())return;const oldCount=t.items.length;mergeItems(page.items||[]);t.page={...t.page,...page};t.loadingOlder=false;t.error='';renderPage();const next=document.querySelector('.trace-scroll');if(next){const target=[...next.querySelectorAll('[data-entry-id]')].find(e=>e.dataset.entryId===anchorId);if(target&&anchorTop!==undefined)next.scrollTop+=target.getBoundingClientRect().top-anchorTop;else next.scrollTop+=(t.items.length-oldCount)*36;} }
catch(error){if(valid()){t.error=error.message;t.loadingOlder=false;renderPage();}}
finally{if(view.trace.generation===generation)t.loadingOlder=false;}}

async function refreshTimeline(){
  const t=view.trace,tl=t.timeline;if(!view.id||tl.loading)return;
  const generation=t.generation,id=view.id;tl.loading=true;
  const params=traceParams();params.delete('limit');params.delete('before');
  try{const data=await request(`/api/trace-timeline?${params}`);if(view.trace.generation!==generation||view.id!==id)return;
    const changed=JSON.stringify(data)!==JSON.stringify(tl.data);tl.data=data;tl.error='';tl.loading=false;
    if(changed&&view.page==='trace')renderPage();
  }catch(error){if(view.trace.generation===generation&&view.id===id){tl.error=error.message;tl.loading=false;if(view.page==='trace')renderPage();}}
  finally{if(view.trace.generation===generation)tl.loading=false;}
}
async function revealTimelineItem(item,last=item){
  const t=view.trace;
  if(t.items.some(entry=>entry.id===item.id)&&t.items.some(entry=>entry.id===last.id)){scrollToEntry(item.id);return;}
  // A separate body window avoids fetching every intervening page just to inspect an old marker.
  const generation=t.generation,id=view.id,requested=item.id,navigation=t.navigationVersion||0;const valid=()=>view.trace===t&&t.generation===generation&&view.id===id&&t.revealId===requested&&(t.navigationVersion||0)===navigation;t.revealId=requested;t.follow=false;
  const overview=t.timeline.data?.items||[],lastIndex=overview.findIndex(entry=>entry.id===last.id);
  const through=lastIndex>=0?overview[Math.min(overview.length-1,lastIndex+25)]:last;
  try{let page=await request(`/api/trace?${traceParams(through.seq+1)}`);
    const entries=[...(page.items||[])];
    while(page.hasMore&&page.items?.[0]?.seq>item.seq){
      if(!valid())return;
      page=await request(`/api/trace?${traceParams(page.items[0].seq)}`);entries.unshift(...(page.items||[]));
    }
    if(!valid())return;
    t.windowBefore=through.seq+1;t.items=entries;t.page=page;t.scrollTop=0;t.error='';
    renderPage();scrollToEntry(item.id);
  }catch(error){if(valid()){t.error=error.message;renderPage();}}
}
function scrollToEntry(entryId){const generation=view.trace.generation,navigation=view.trace.navigationVersion;requestAnimationFrame(()=>{
  if(view.trace.generation!==generation||view.trace.navigationVersion!==navigation)return;
  const scroller=document.querySelector('.trace-scroll'),index=view.trace.items.findIndex(e=>e.id===entryId);
  if(scroller&&index>=0&&view.trace.mode==='list')scroller.scrollTop=Math.max(0,index*36-scroller.clientHeight/2+32);
  requestAnimationFrame(()=>{if(view.trace.generation===generation&&view.trace.navigationVersion===navigation)[...document.querySelectorAll('[data-entry-id]')].find(e=>e.dataset.entryId===entryId)?.scrollIntoView({block:'center'});});
});}
function selectTimelineEntry(item){const t=view.trace;if(t.selectedId===item.id){closeEntry();return;}rememberTraceSelection(t,document.querySelector('.trace-scroll')?.scrollTop??t.scrollTop);t.timeline.range=null;t.timeline.focusIds=[];selectEntry(item.id);void revealTimelineItem(item);}
function focusTimeline(items){view.trace.navigationVersion=(view.trace.navigationVersion||0)+1;view.trace.revealId=null;view.trace.timeline.focusIds=items.map(item=>item.id);view.trace.follow=false;renderPage();if(items.length)void revealTimelineItem(items[0],items.at(-1));}

async function refreshDetail(entryId,showLoading=true){const t=view.trace,id=view.id,generation=t.generation;if(showLoading){t.detailLoading=true;t.detail=null;t.detailError='';if(view.page==='trace')renderPage();}try{const data=await request(`/api/trace-detail?${new URLSearchParams({id,entryId})}`);if(view.id!==id||view.trace.generation!==generation||t.selectedId!==entryId)return;const changed=JSON.stringify(t.detail)!==JSON.stringify(data);t.detail=data;t.detailError='';t.detailLoading=false;if(changed&&view.page==='trace')renderPage();}catch(error){if(view.id===id&&view.trace.generation===generation&&t.selectedId===entryId){t.detailLoading=false;t.detailError=error.message;if(view.page==='trace')renderPage();}}}
function selectEntry(entryId,scroll=false){const t=view.trace;if(t.selectedId===entryId){closeEntry();return;}rememberTraceSelection(t,document.querySelector('.trace-scroll')?.scrollTop??t.scrollTop);t.navigationVersion=(t.navigationVersion||0)+1;t.revealId=null;t.selectedId=entryId;t.detailTab='content';t.follow=false;void refreshDetail(entryId);if(scroll)scrollToEntry(entryId);}
function closeEntry(){const t=view.trace,top=restoreTraceSelection(t);renderPage();if(top!==null)requestAnimationFrame(()=>{if(t!==view.trace||t.selectedId)return;const scroller=document.querySelector('.trace-scroll');if(scroller)scroller.scrollTop=top;t.scrollTop=top;});}
function latest(render=true){if(render){view.trace.navigationVersion=(view.trace.navigationVersion||0)+1;view.trace.revealId=null;}if(render&&view.trace.windowBefore){view.trace.revealId=null;view.trace.windowBefore=null;view.trace.items=[];view.trace.page=null;view.trace.follow=true;renderPage();void refreshTrace();return;}view.trace.follow=true;if(render)renderPage();requestAnimationFrame(()=>{const scroller=document.querySelector('.trace-scroll');if(scroller){scroller.scrollTop=scroller.scrollHeight;view.trace.scrollTop=scroller.scrollTop;}updateFollow();});}
function openSource(eventId){view.page='trace';view.trace.preset='all';view.trace.lane='';view.trace.query=eventId;view.trace.mode='list';resetTrace();history.replaceState(null,'','#trace');renderPage();void refreshTrace();}
function exportTrace(){const data={exportedAt:new Date().toISOString(),instanceId:view.id,scope:'loaded_filtered_records',filter:{view:view.trace.preset,lane:view.trace.lane,query:view.trace.query},totalMatched:view.trace.page?.matchedCount,items:view.trace.items};const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=node('a');a.href=url;a.download=`${view.id}-trace-${new Date().toISOString().slice(0,10)}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
async function refresh(){clearTimeout(view.timer);if(view.refreshing){view.timer=setTimeout(refresh,500);return;}view.refreshing=true;renderHeader();const requestedId=view.id;try{let data=await request(`/api/snapshot${requestedId?`?id=${encodeURIComponent(requestedId)}`:''}`);if(!requestedId){let preferred;try{preferred=sessionStorage.getItem('admin-selected-role');}catch{}if(preferred&&preferred!==data.selectedId&&list(data.instances).some(i=>i.id===preferred))data=await request(`/api/snapshot?id=${encodeURIComponent(preferred)}`);}if(requestedId!==view.id)return;view.online=true;view.data=data;view.id=data.selectedId||view.id;banner('connection-error','');const detail=current();syncCharacterContext(detail?.characterContext);syncWorkingMemory(detail?.workingMemory);const signature=JSON.stringify(detail?{...detail,status:{...detail.status,now:0},narrative:detail.narrative}:null);if(view.signatures.get(view.id)!==signature){view.signatures.set(view.id,signature);renderPage();}else renderHeader();if(view.page==='trace')void refreshTrace();if(view.page==='memories')void refreshMemory();}catch(error){view.online=false;banner('connection-error',`${error.message} 页面保留上次读取的记录。`);renderHeader();}finally{view.refreshing=false;renderHeader();view.timer=setTimeout(refresh,document.hidden?10000:3000);}}
function memoryViewState(){return {tab:'overview',query:'',kind:'all',from:'',to:'',snapshot:null,loading:false,error:'',runId:null,context:null,contextLoading:false,contextError:'',searchResults:null,searchPage:null,searchLoading:false,searchError:'',evidence:null,topics:{}};}
let memorySearchTimer;
function updateMemoryView(patch){clearTimeout(memorySearchTimer);view.memories={...view.memories,...patch,evidence:Object.hasOwn(patch,'evidence')?patch.evidence:null,topics:Object.fromEntries(Object.entries(view.memories.topics||{}).map(([key,value])=>[key,{...value,loading:false}])),loading:false,contextLoading:false,searchLoading:false};renderPage();}
function switchMemoryTab(tab){if(view.memories.tab===tab)return;updateMemoryView({tab,query:'',kind:'all',searchResults:null,searchPage:null,searchError:'',evidence:null});void refreshMemory();}
// Keep the native modal outside the polled page so refresh cannot recreate its focus trap.
function syncWorkingMemoryDialog(){
  const state=view.workingMemory,detail=current();
  if(view.page!=='character'||!state.open||!detail){
    if(workingMemoryModal?.open)workingMemoryModal.close();
    workingMemoryModal?.replaceChildren();workingMemoryModalSignature='';return;
  }
  if(!workingMemoryModal){
    workingMemoryModal=node('dialog','working-memory-dialog');
    workingMemoryModal.setAttribute('aria-labelledby','working-memory-dialog-title');
    workingMemoryModal.addEventListener('cancel',event=>{event.preventDefault();closeWorkingMemory();});
    workingMemoryModal.addEventListener('click',event=>{
      if(event.target!==workingMemoryModal)return;
      const rect=workingMemoryModal.getBoundingClientRect();
      if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)closeWorkingMemory();
    });
    workingMemoryModal.addEventListener('close',()=>{if(!workingMemoryModal.open&&view.workingMemory.open)closeWorkingMemory();});
    document.body.append(workingMemoryModal);
  }
  const signature=JSON.stringify([view.id,state.sectionId,state.loading,state.error,state.data?.version,detail.workingMemory?.version]);
  if(signature!==workingMemoryModalSignature){
    preserve(()=>workingMemoryModal.replaceChildren(renderWorkingMemoryDialog(detail,helpers(),state)));
    workingMemoryModalSignature=signature;
  }
  if(!workingMemoryModal.open)workingMemoryModal.showModal();
}
function openWorkingMemory(sectionId){
  const state=view.workingMemory,overview=current()?.workingMemory;
  if(!overview?.available||!sectionId)return;
  if(state.open&&state.sectionId===sectionId){closeWorkingMemory();return;}
  if(!state.open&&typeof document!=='undefined')state.returnFocusKey=document.activeElement?.dataset?.focusKey||`working-memory-source-${sectionId}`;
  state.sectionId=sectionId;state.open=true;renderPage();
  if(state.data?.version!==overview.version)void refreshWorkingMemory();
}
function closeWorkingMemory(){
  const state=view.workingMemory,sectionId=state.sectionId;state.open=false;state.loading=false;state.generation++;renderPage();
  if(typeof requestAnimationFrame==='function')requestAnimationFrame(()=>[...document.querySelectorAll('[data-focus-key]')].find(element=>element.dataset.focusKey===(state.returnFocusKey||`working-memory-source-${sectionId}`))?.focus({preventScroll:true}));
}
function syncWorkingMemory(overview){
  const state=view.workingMemory;
  if(!state.open||state.loading||!overview?.available||state.data?.version===overview.version||state.requestedVersion===overview.version&&state.error)return;
  return refreshWorkingMemory();
}
async function refreshWorkingMemory(force=false){
  const state=view.workingMemory,overview=current()?.workingMemory,id=view.id;
  if(!id||!state.open||state.loading||!overview?.available||!force&&state.data?.version===overview.version)return;
  const generation=++state.generation,version=overview.version;
  state.loading=true;state.error='';state.requestedVersion=version;renderPage();
  const valid=()=>view.id===id&&view.workingMemory===state&&state.open&&state.generation===generation;
  try{
    const data=await request(`/api/working-memory?${new URLSearchParams({id})}`);
    if(!valid())return;
    if(!data?.available||!Array.isArray(data.sections))throw new Error('当前工作区暂不可用，请稍后重新读取。');
    state.data=data;state.loading=false;if(view.page==='character')renderPage();
  }catch(error){if(valid()){state.loading=false;state.error=error.message;if(view.page==='character')renderPage();}}
}
function openCharacterContext(sectionId){
  const state=view.characterContext,call=state.open?state.call:current()?.characterContext?.selected;
  if(!call)return;
  state.sectionId=sectionId||state.sectionId;state.open=true;
  if(state.data&&contextCallKey(state.data.selected)===contextCallKey(call)){renderPage();return;}
  void selectCharacterContext(call);
}
function closeCharacterContext(){
  const state=view.characterContext;state.open=false;state.loading=false;state.refreshing=false;state.generation++;renderPage();
  if(typeof requestAnimationFrame==='function')requestAnimationFrame(()=>document.querySelector('[data-focus-key="character-context-open"]')?.focus({preventScroll:true}));
}
function syncCharacterContext(overview){
  const state=view.characterContext;
  if(view.page!=='diagnostics'||view.diagnostics?.tab!=='runs'||!state.open||!state.data||state.loading||state.refreshing)return;
  const selected=state.data.selected,updated=overview?.calls?.find(call=>contextCallKey(call)===contextCallKey(selected));
  if(!updated||updated.status===selected.status&&updated.finishedAt===selected.finishedAt)return;
  const key=JSON.stringify([contextCallKey(updated),updated.status,updated.finishedAt]);
  if(state.attemptedUpdateKey===key)return;
  state.attemptedUpdateKey=key;return selectCharacterContext(updated,true,true);
}
async function selectCharacterContext(call,reload=false,background=false){
  if(!call||!view.id)return;
  const state=view.characterContext,id=view.id,key=contextCallKey(call);
  state.open=true;state.call=call;
  if(!reload&&state.data&&contextCallKey(state.data.selected)===key){renderPage();return;}
  const generation=++state.generation;
  const preserveContent=background&&state.data&&contextCallKey(state.data.selected)===key;
  if(!preserveContent)state.data=null;
  state.loading=!preserveContent;state.refreshing=Boolean(preserveContent);state.error='';state.refreshError='';renderPage();
  const valid=()=>view.id===id&&view.characterContext===state&&state.open&&state.generation===generation&&contextCallKey(state.call)===key;
  const params=new URLSearchParams({id,runId:call.runId});
  if(call.ordinal!==null&&call.ordinal!==undefined)params.set('ordinal',String(call.ordinal));
  try{
    const data=await request(`/api/character-context?${params}`);
    if(!valid())return;
    if(!data?.selected||contextCallKey(data.selected)!==key)throw new Error('这次调用的快照已不可用，请重新选择调用。');
    state.data=data;state.loading=false;state.refreshing=false;
    if(!data.sections?.some(section=>section.id===state.sectionId))state.sectionId=data.sections?.[0]?.id||null;
    if(view.page==='diagnostics'&&view.diagnostics?.tab==='runs')renderPage();
  }catch(error){if(valid()){state.loading=false;state.refreshing=false;if(preserveContent)state.refreshError=error.message;else state.error=error.message;if(view.page==='diagnostics'&&view.diagnostics?.tab==='runs')renderPage();}}
}
function setMemoryQuery(query){updateMemoryView({query,searchResults:null,searchPage:null,searchError:'',evidence:null});if(view.memories.tab==='archive'&&query.trim())memorySearchTimer=setTimeout(()=>void searchMemory(),250);}
function setMemoryDate(key,value){updateMemoryView({[key]:value,searchResults:null,searchPage:null,searchError:'',evidence:null});}
function selectMemoryContext(runId){updateMemoryView({runId,context:null,contextError:''});void refreshMemoryContext();}
function syncMemoryContextStatus(context,snapshot){if(!context)return context;const status=snapshot?.contexts?.find(item=>item.runId===context.runId)?.status;if(typeof status!=='string'||status===context.status)return context;if(context.status&&context.status!=='running'&&status==='running')return context;return {...context,status};}
async function refreshMemory(){const m=view.memories,id=view.id;if(!id||m.loading)return;const valid=()=>view.memories===m&&view.id===id;m.loading=true;try{const snapshot=await request(`/api/memory?${new URLSearchParams({id})}`);if(!valid())return;const changed=Boolean(m.error)||JSON.stringify(snapshot)!==JSON.stringify(m.snapshot);m.snapshot=snapshot;m.context=syncMemoryContextStatus(m.context,snapshot);m.loading=false;m.error='';if(!m.runId)m.runId=snapshot.contexts?.[0]?.runId||null;if(changed&&view.page==='memories')renderPage();if(m.tab==='context'&&m.runId&&m.context?.runId!==m.runId)void refreshMemoryContext();}catch(error){if(valid()){m.loading=false;m.error=error.message;if(view.page==='memories')renderPage();}}}
async function refreshMemoryContext(){const m=view.memories,id=view.id,runId=m.runId;if(!id||!runId||m.contextLoading)return;const valid=()=>view.memories===m&&view.id===id&&m.runId===runId;m.contextLoading=true;m.contextError='';if(view.page==='memories')renderPage();try{const context=await request(`/api/memory-context?${new URLSearchParams({id,runId})}`);if(!valid())return;m.context=syncMemoryContextStatus(context,m.snapshot);m.contextLoading=false;if(view.page==='memories')renderPage();}catch(error){if(valid()){m.contextLoading=false;m.contextError=error.message;if(view.page==='memories')renderPage();}}}
async function loadMemoryTopic(topic,append=false){
  const m=view.memories,id=view.id;if(!id)return;
  const previous=Object.hasOwn(m.topics,topic)?m.topics[topic]:null;
  if(previous?.loading||append&&previous?.nextOffset==null)return;
  const value=append?previous:{items:[],total:null,nextOffset:null,revision:null,loading:false,error:''};
  const offset=append?value.nextOffset:0;m.topics={...m.topics,[topic]:value};value.loading=true;value.error='';renderPage();
  const valid=()=>view.memories===m&&view.id===id&&m.topics[topic]===value;
  try{
    const result=await request(`/api/memory-items?${new URLSearchParams({id,topic,layer:'long',offset:String(offset),limit:'20'})}`);if(!valid())return;
    if(append&&value.revision!==null&&result.revision!==value.revision){value.loading=false;value.error='主题内容已变化，请重新读取。';value.nextOffset=null;renderPage();return;}
    const existing=append?value.items:[],seen=new Set(existing.map(item=>item.key));value.items=[...existing,...result.items.filter(item=>!seen.has(item.key))];
    value.total=result.total;value.nextOffset=result.nextOffset;value.revision=result.revision;value.loading=false;if(view.page==='memories')renderPage();
  }catch(error){if(valid()){value.loading=false;value.error=error.message;if(view.page==='memories')renderPage();}}
}
async function searchMemory(){return loadMemorySearch(false);}
async function loadMoreMemorySearch(){return loadMemorySearch(true);}
async function loadMemorySearch(append){
  clearTimeout(memorySearchTimer);const m=view.memories,id=view.id;
  if(!id||m.searchLoading||!m.query.trim()||append&&!m.searchPage?.nextCursor)return;
  const cursor=append?m.searchPage.nextCursor:null;
  const valid=()=>view.memories===m&&view.id===id&&(!append||m.searchPage?.nextCursor===cursor);
  const params=new URLSearchParams({id,q:m.query.trim(),limit:'20'});
  if(cursor)params.set('cursor',cursor);
  if(m.from)params.set('from',String(new Date(`${m.from}T00:00:00`).getTime()));
  if(m.to)params.set('to',String(new Date(`${m.to}T23:59:59.999`).getTime()));
  m.searchLoading=true;m.searchError='';renderPage();
  try{
    const result=await request(`/api/memory-search-page?${params}`);if(!valid())return;
    const records=Array.isArray(result)?result:result.entries;
    const existing=append?m.searchResults||[]:[],seen=new Set(existing.map(item=>item.id));
    m.searchResults=[...existing,...records.filter(item=>!seen.has(item.id))];
    m.searchPage=Array.isArray(result)?{hasMore:false,total:records.length}:result;
    m.searchLoading=false;if(view.page==='memories')renderPage();
  }catch(error){if(valid()){m.searchLoading=false;m.searchError=error.message;if(view.page==='memories')renderPage();}}
}
function openMemoryEvidence(entryId){
  if(view.memories.evidence?.id===entryId){closeMemoryEvidence();return;}
  updateMemoryView({evidence:{id:entryId,pages:[],page:null,loading:false,error:''}});
  void loadMemoryEvidence(false);
}
function closeMemoryEvidence(){updateMemoryView({evidence:null});}
async function readMoreMemoryEvidence(){return loadMemoryEvidence(true);}
async function loadMemoryEvidence(append){
  const m=view.memories,id=view.id,e=m.evidence;
  if(!id||!e||e.loading||append&&e.page?.nextOffset===undefined)return;
  const offset=append?e.page.nextOffset:0;
  const valid=()=>view.memories===m&&view.id===id&&m.evidence===e&&(!append||e.page?.nextOffset===offset);
  e.loading=true;e.error='';renderPage();
  const params=new URLSearchParams({id,entryId:e.id,offset:String(offset),limit:'8000',before:append?'0':'2',after:append?'0':'2'});
  try{
    const result=await request(`/api/memory-evidence?${params}`);if(!valid())return;
    e.pages=append?[...e.pages,result]:[result];e.page=result;e.loading=false;
    if(view.page==='memories')renderPage();
  }catch(error){if(valid()){e.loading=false;e.error=error.message;if(view.page==='memories')renderPage();}}
}
async function control(method,detail,targetId=view.id){
  if(view.busy||!view.online)return;
  const id=targetId,name=list(view.data?.instances).find(i=>i.id===id)?.name||'角色';view.busy=true;view.roleAction=['pause','resume'].includes(method)?{id,method}:null;renderHeader();
  try{
    if(!view.token)view.token=(await request('/api/session')).csrfToken;
    const body={id,method};
    if(method==='retry'&&detail)body.eventId=typeof detail==='string'?detail:detail.eventId;
    if(method==='reminder_cancel')body.reminderId=typeof detail==='string'?detail:detail.reminderId;
    if(method==='memory_restore'){body.key=detail.key;body.revision=detail.revision;}
    const result=await request('/api/control',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':view.token},body:JSON.stringify(body)});
    if(view.id===id||view.page==='roles'){
      const notices={pause:'角色已暂停，已有记录保留。',resume:'角色已恢复运行。',memory_restore:'此项记忆已恢复为新版本；其他记忆与经历保持原样。',conversation_enable:'连续交流已开启，输入与记忆机制保持不变。',conversation_disable:'连续交流已关闭，旧续想已取消。',conversation_resume:'待续内容已安排重新判断，不会直接发送旧草稿。'};
      if(method==='retry')notices.retry=Number.isSafeInteger(result?.retried)?result.retried>0?`${result.retried} 条事件已重新排队。`:'当前没有需要重新排队的事件；它可能已经开始处理或完成。':'重试请求已处理，当前状态以刷新后的记录为准。';
      if(method==='reminder_cancel')notices.reminder_cancel=result?.cancelled===true?'提醒已取消。':result?.cancelled===false?'提醒未发生变更；它可能已经取消或完成。':'提醒取消请求已处理，当前状态以刷新后的记录为准。';
      banner('action-notice',view.page==='roles'?`${name}：${notices[method]}`:notices[method]);
      if(method==='memory_restore')await refreshMemory();
    }
    await refresh();
  }catch(error){if(view.id===id||view.page==='roles')banner('action-notice',`${name}：${error.message}`);}
  finally{view.busy=false;view.roleAction=null;renderPage();}
}
$('instance-select').addEventListener('change',e=>selectInstance(e.target.value));$('navigation').addEventListener('click',e=>{const el=e.target.closest('[data-page]');if(el)selectPage(el.dataset.page);});
document.addEventListener('keydown',e=>{if(settingsDialog?.open)return;if(e.isComposing||e.keyCode===229||searchComposition)return;if(e.key==='Escape'&&view.page==='character'&&view.workingMemory.open){closeWorkingMemory();e.preventDefault();return;}if(e.key==='Escape'&&view.page==='diagnostics'&&view.diagnostics.tab==='runs'&&view.characterContext.open){closeCharacterContext();e.preventDefault();return;}if(e.key==='Escape'&&view.page==='memories'&&view.memories.evidence){closeMemoryEvidence();e.preventDefault();return;}if(e.key==='Escape'&&view.trace.selectedId){closeEntry();e.preventDefault();}});document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});window.addEventListener('hashchange',()=>selectPage(location.hash.slice(1)));
const initialPage=location.hash.slice(1);view.page=titles[initialPage]&&initialPage!=='settings'?initialPage:'character';if(['studio','roles'].includes(view.page))renderPage();if(initialPage==='settings')openSettings();void refresh();
