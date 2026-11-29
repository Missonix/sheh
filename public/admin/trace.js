import { renderTimeline } from './timeline.js';
import { inferenceStepsView } from './semantic-view.js';
import { awarenessDescription, renderMessageAwareness } from './sleep-view.js';
import { renderTraceTime } from './trace-time.js';
const lanes={narrative:'事件叙事',user:'用户输入',perception:'角色感知',psychology:'角色心理',speech:'角色语言',action:'角色动作',tool:'工具调用',system:'系统记录'};
const presets={all:'全部轨迹',narrative:'小说',character:'角色',conversation:'对话'};
const kinds={world:'世界',npc_action:'NPC 行动',npc_thought:'NPC 心理',perception:'外部感知',psychology:'心理',speech:'语言',embodied:'动作',tool_request:'工具请求',tool_result:'工具结果',user_message:'用户',delivery:'角色消息',reminder:'提醒',dream:'梦境',migration:'历史'};
const nameOf=(id,detail)=>id==='user'?'用户':id==='character'?detail.persona?.name||'角色':(detail.narrative?.cast||[]).find(n=>n.id===id)?.name||id||'—';
function laneOf(item){return item.lane||({world:'narrative',npc_action:'narrative',npc_thought:'narrative',perception:'perception',psychology:'psychology',dream:'psychology',speech:'speech',embodied:'action',tool_request:'tool',tool_result:'tool',user_message:'user',reminder:'action',delivery:'speech'})[item.kind]||'system';}
function short(text,max=240){const value=String(text||'').replace(/\s+/g,' ').trim();return value.length>max?`${value.slice(0,max)}…`:value;}
function entryTitle(item,detail){if(item.kind==='delivery')return '角色消息';if(item.kind==='speech')return `${nameOf(item.actorId,detail)} → ${nameOf(item.details?.to,detail)}`;if(['npc_action','npc_thought'].includes(item.kind))return nameOf(item.actorId,detail);if(item.kind==='tool_request'||item.kind==='tool_result')return item.details?.tool||'工具';return item.label||kinds[item.kind]||item.kind;}
function findOrdinal(items,id){return items.findIndex(e=>e.id===id);}

/** Current event state wins over a failed attempt retained for audit. */
export function traceProcessingStatus(data,detail={}){
  const event=data?.event;
  if(!event)return null;
  const parse=value=>{if(typeof value!=='string')return value||{};try{return JSON.parse(value);}catch{return {};}};
  const runs=[...(Array.isArray(data.runs)?data.runs:[])];
  if(data.run&&!runs.some(run=>run.id===data.run.id))runs.push(data.run);
  runs.sort((a,b)=>(a.started_at??0)-(b.started_at??0));
  const failed=runs.filter(run=>['failed','interrupted'].includes(run.status));
  const completed=runs.findLast(run=>run.status==='completed');
  const decision=parse(completed?.decision);
  const retrying=Boolean(event.error||failed.length);
  const result={title:'',tone:'neutral',note:'',error:null,retryLabel:null,retryAt:null,retryEventId:event.id,attempts:Number(event.attempts)||0,historicalFailures:failed.length};
  const awareness=data.awareness||data.entry?.details?.awareness;
  if(event.status==='superseded'){
    result.title='已结束，不再处理';result.note='此输入已被后续修正或更新取代，原始记录保留。';result.error=event.error??null;
  }else if(event.status==='attention_buffered'){
    result.title='已感知，继续当前活动';result.note='这段环境变化符合角色已选定的继续条件，暂未展开新的心理回合；原始内容与时间已保留，之后回想时会再次纳入。';
  }else if(awareness&&awareness.readAt===null){
    result.title='已送达，角色尚未查看';result.note=awarenessDescription(awareness);
  }else if(event.status==='running'){
    result.title=retrying?'正在重试':'正在处理';result.tone='warning';
    result.note=retrying?'当前调用正在执行，上一次失败不代表这一次的结果。':'尚未收到本次调用结果。';
    result.error=failed.at(-1)?.error??event.error??null;
  }else if(event.status==='pending'&&retrying){
    result.title=detail.status?.paused?'已暂停，恢复后自动重试':'上次调用失败，等待自动重试';result.tone='warning';
    result.note='输入仍在队列中；自动重试不会重复添加这条用户消息。';
    result.error=event.error??failed.at(-1)?.error??null;
    result.retryAt=Number.isFinite(event.due_at)?event.due_at:null;result.retryLabel='立即重试';
  }else if(event.status==='failed'){
    result.title='处理失败，等待重新处理';result.tone='error';
    result.note='输入与失败记录已经保留。';result.error=event.error??failed.at(-1)?.error??null;result.retryLabel='重新处理';
  }else if(event.status==='done'&&['continue','deferred','wait_event'].includes(data.conversation?.status)){
    const conversation=data.conversation;
    result.title=conversation.status==='deferred'?'交流待续':conversation.status==='wait_event'?'等待实际事件或工具结果':'角色仍在组织表达';
    result.note=`这条输入的首轮处理已完成，交流尚未结束。${data.messageDelivery?.count?`已有 ${data.messageDelivery.count} 条关联回复入箱。`:'目前尚无关联回复入箱。'}`;
    if(conversation.status==='continue'){
      result.attempts=Number(conversation.attempts)||0;
      result.error=conversation.error??null;
      result.retryEventId=conversation.taskId;
      if(conversation.taskStatus==='running'){
        result.title=conversation.error?'正在重试交流续想':'正在继续组织表达';result.tone='warning';
      }else if(conversation.taskStatus==='failed'){
        result.title='交流续想失败，等待重新处理';result.tone='error';result.retryLabel=conversation.taskId?'重试续想':null;
      }else if(conversation.taskStatus==='pending'&&conversation.error){
        result.title='续想失败，等待自动重试';result.tone='warning';result.retryAt=Number.isFinite(conversation.dueAt)?conversation.dueAt:null;result.retryLabel=conversation.taskId?'立即重试续想':null;
      }
      if(detail.status?.paused)result.title='交流已暂停，恢复后继续';
    }
  }else if(event.status==='done'){
    const entries=Array.isArray(data.relatedEntries)?data.relatedEntries:[];
    const realOutput=entries.some(entry=>entry.sourceEventId===event.id&&['speech','delivery'].includes(entry.kind)&&entry.details?.disposition==='stored'&&Number.isSafeInteger(entry.details?.messageId)&&(entry.kind==='delivery'||entry.details?.to==='user'));
    result.title='已处理';result.tone='good';
    if(data.messageDelivery?.count||realOutput||decision.messageDisposition==='stored')result.note='角色消息已保存在本地，展示状态以消息回执为准。';
    else if(decision.messageDisposition==='silent')result.note='本轮未发消息。';
    else result.note='来源事件已经完成；是否发送消息以实际语言输出和消息回执为准。';
    if(failed.length||event.error)result.note+=' 此前的失败仅为历史记录。';
    result.error=failed.at(-1)?.error??event.error??null;
  }else{
    result.title=detail.status?.paused?'已收到，角色已暂停':'已收到，等待处理';result.note='尚未开始新的模型调用。';
  }
  return result;
}

export function renderTraceProcessing(data,detail,ui){
  const state=traceProcessingStatus(data,detail);if(!state)return null;
  const {node,add,button,definition,details}=ui;
  const block=add(node('section','record-row trace-processing-state'),node('h3','inspector-subtitle','当前处理状态'),ui.badge(state.title,state.tone),node('p','small-note',state.note));
  const facts=[];
  if(state.retryAt!==null){
    const now=detail.status?.now;
    facts.push(['自动重试时间（本地）',ui.time(state.retryAt)+(Number.isFinite(now)&&state.retryAt<=now?' · 已到期，等待调度':'')]);
  }
  if(state.attempts)facts.push(['已尝试',`${state.attempts} 次`]);
  if(state.historicalFailures)facts.push(['历史失败',`${state.historicalFailures} 次`]);
  if(facts.length)add(block,definition(facts));
  if(state.error){
    const raw=String(state.error);
    const unknown=/\bunknown(?:[_-]error)?\b|未知错误类型|错误类型[：:]?\s*未知/i.test(raw);
    if(unknown)add(block,node('p','small-note','该历史记录未保存可确定的错误类型，无法据此判断为密钥、额度或模型问题。'));
    else if(['pending','failed'].includes(data.event.status)||['pending','failed'].includes(data.conversation?.taskStatus))add(block,node('p','small-note',raw));
    add(block,details('查看上次失败的原始记录',raw,`event-error-${data.event.id}`));
  }
  if(state.retryLabel&&ui.online){
    const retry=button(state.retryLabel,`retry-${state.retryEventId}`,()=>ui.control('retry',state.retryEventId));
    retry.disabled=Boolean(ui.busy);add(block,retry);
  }
  return block;
}

export function traceRowStatus(item){
  if(item.sourceEventStatus==='superseded')return{label:'已取消处理',error:false};
  if(item.sourceEventStatus==='unread'||item.details?.awareness?.readAt===null)return{label:'未读',error:false};
  if(item.sourceEventStatus==='running')return{label:item.error?'重试中':'处理中',error:false};
  if(item.sourceEventStatus==='failed')return{label:'!',error:true};
  if(item.sourceEventStatus==='pending'&&item.error)return{label:'待重试',error:false};
  return{label:'',error:false};
}

export function renderTrace(detail,ui){const {node,add,button}=ui,t=ui.trace;const root=node('div','trace-view');
add(root,node('h1','sr-only','剧情总账'));
const exportButton=button('导出记录 ↓','trace-export',ui.exportTrace,'quiet');exportButton.title='导出当前已加载、已筛选的轨迹及来源引用';exportButton.disabled=!t.items.length;
const toolbar=node('div','trace-toolbar');const filters=node('div','trace-presets');filters.setAttribute('role','group');filters.setAttribute('aria-label','轨迹视角');for(const [key,label]of Object.entries(presets)){const b=button(label,`preset-${key}`,()=>ui.setTraceFilter('preset',key),t.preset===key?'selected':'');b.setAttribute('aria-pressed',String(t.preset===key));add(filters,b);}const searchWrap=node('label','search-box');add(searchWrap,node('span','search-icon','⌕'));const search=node('input');search.type='search';search.placeholder='搜索全部历史…';search.value=t.query;search.maxLength=200;search.setAttribute('aria-label','搜索全部历史记录');search.dataset.focusKey='trace-search';ui.bindSearchInput?.(search,value=>ui.setTraceFilter('query',value));add(searchWrap,search);add(toolbar,filters,add(node('div','trace-toolbar-actions'),searchWrap,exportButton));add(root,toolbar);
const stats=node('div','trace-stats');const p=t.page;add(stats,node('span','',p?`${p.total} 条记录`:'读取总账…'),node('span','stat-divider','·'),node('span','',`${detail.budget?.used??0} 次今日模型调用`),node('span','stat-divider','·'),node('span','',p?.firstAt!=null?`${ui.time(p.firstAt)} — ${ui.time(p.lastAt)}`:'暂无记录'));
const viewSwitch=node('div','display-switch');for(const [mode,label]of [['list','轨迹'],['reading','阅读']]){const b=button(label,`mode-${mode}`,()=>ui.setTraceMode(mode),t.mode===mode?'selected':'');b.setAttribute('aria-pressed',String(t.mode===mode));add(viewSwitch,b);}add(stats,viewSwitch);add(root,stats);
if(t.error)add(root,add(node('div','banner error-banner'),node('span','',t.error),button('重试','trace-reload',()=>ui.setTraceFilter('query',`${t.query} `),'quiet')));
add(root,renderTimeline(ui));
const workspace=node('div',`trace-workspace${t.selectedId?' has-inspector':''}`);const scroller=node('div','trace-scroll');scroller.tabIndex=0;scroller.setAttribute('aria-label','剧情事件流');scroller.dataset.scrollKey='trace-list';
const history=node('div','history-control');const more=p&&(t.timeline.data?.items?.length?t.items[0]?.seq>t.timeline.data.items[0].seq:p.hasMore);if(more){const b=button(t.loadingOlder?'加载中…':'↑ 加载更早的记录','load-history',ui.loadEarlier,'quiet');b.disabled=t.loadingOlder||!ui.online;add(history,b,node('span','',`已加载 ${t.items.length} / ${p.matchedCount}`));}else add(history,node('span','',p?.matchedCount?(t.windowBefore?`已加载 ${t.items.length} / ${p.matchedCount} 条 · 已到最早记录`:`已显示全部 ${p.matchedCount} 条${t.preset!=='all'||t.query||t.lane?'匹配记录':''}`):'没有匹配记录'));add(scroller,history);
if(t.windowBefore)add(scroller,node('div','history-window','正在查看历史记录附近的窗口 · 点击下方“返回最新”继续查看新记录'));
const body=node('div',t.mode==='reading'?'reading-list':'trace-rows');add(scroller,body);
const renderedItems=t.items;
if(!t.items.length)add(body,ui.empty(t.loading?'正在读取轨迹…':t.query||t.preset!=='all'||t.lane?'没有匹配的记录':'故事尚未开始',t.query||t.lane?'尝试更换关键词或清除类型筛选。':'角色收到输入或世界推进后，记录会出现在这里。'));
let virtualStart=-1,virtualEnd=-1;
const drawRows=()=>{if(!renderedItems.length)return;const virtual=t.mode==='list'&&renderedItems.length>300;const start=virtual?Math.max(0,Math.floor((scroller.scrollTop-32)/36)-12):0;const end=virtual?Math.min(renderedItems.length,start+Math.ceil((scroller.clientHeight||600)/36)+24):renderedItems.length;if(start===virtualStart&&end===virtualEnd)return;virtualStart=start;virtualEnd=end;const fragment=document.createDocumentFragment();if(start){const spacer=node('div','virtual-spacer');spacer.style.height=`${start*36}px`;fragment.append(spacer);}for(let i=start;i<end;i++)fragment.append(t.mode==='reading'?readingEntry(renderedItems[i],detail,ui):traceRow(renderedItems[i],detail,ui));if(end<renderedItems.length){const spacer=node('div','virtual-spacer');spacer.style.height=`${(renderedItems.length-end)*36}px`;fragment.append(spacer);}body.replaceChildren(fragment);};
drawRows();scroller.addEventListener('scroll',()=>{t.scrollTop=scroller.scrollTop;const bottom=scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop<=3;if(!bottom&&t.follow)ui.setFollow(false);drawRows();},{passive:true});
scroller.addEventListener('keydown',e=>{if(!['ArrowDown','ArrowUp'].includes(e.key)||e.target.closest('input,textarea,select'))return;const index=findOrdinal(t.items,t.selectedId);const target=t.items[Math.min(t.items.length-1,Math.max(0,index+(e.key==='ArrowDown'?1:-1)))];if(target){e.preventDefault();ui.selectEntry(target.id,true);}});
add(workspace,scroller);if(t.selectedId)add(workspace,inspector(detail,ui));add(root,workspace);
const foot=node('footer','trace-footer');add(foot,node('span','',t.lane?`${lanes[t.lane]} · ${p?.matchedCount??0} 条匹配`:`按记录顺序排列${t.query?' · 搜索覆盖全部历史':''}`));if(t.lane)add(foot,button('清除类型筛选','clear-lane',()=>ui.setTraceFilter('lane',''),'text-button'));
const follow=button(t.windowBefore?'返回最新':t.follow?'正在跟随':'跟随最新','follow-latest',()=>ui.latest(),'quiet');follow.dataset.followButton='true';follow.setAttribute('aria-pressed',String(t.follow));add(foot,follow);add(root,foot);
requestAnimationFrame(()=>{if(!scroller.isConnected)return;scroller.scrollTop=t.scrollTop;drawRows();});return root;}

function traceRow(item,detail,ui){const {node,add}=ui,t=ui.trace;const row=node('button',`trace-row lane-${laneOf(item)}${item.id===t.selectedId?' selected':''}`);row.type='button';if(t.timeline?.focusIds?.length&&!t.timeline.focusIds.includes(item.id))row.classList.add('outside-focus');row.dataset.entryId=item.id;row.dataset.focusKey=`record-${item.id}`;row.setAttribute('aria-pressed',String(item.id===t.selectedId));row.setAttribute('aria-label',`记录 ${item.seq} ${kinds[item.kind]||item.kind} ${short(item.text,85)}`);row.addEventListener('click',()=>ui.selectEntry(item.id));
add(row,node('span','row-seq',String(item.seq)),node('span','row-kind',kinds[item.kind]||item.label||item.kind));const preview=node('span','row-preview');if(['speech','npc_action','npc_thought','tool_request','tool_result'].includes(item.kind))add(preview,node('span','row-actor',entryTitle(item,detail)));add(preview,node('span','row-text',short(item.text,2000)));add(row,preview);
const rowStatus=traceRowStatus(item);add(row,node('span',rowStatus.error?'row-error':'row-state',rowStatus.label));add(row,node('time','row-time',ui.time(item.at,true)));return row;}
function readingEntry(item,detail,ui){const {node,add,button}=ui;const card=node('article',`reading-entry lane-${laneOf(item)}${item.id===ui.trace.selectedId?' selected':''}`);if(ui.trace.timeline?.focusIds?.length&&!ui.trace.timeline.focusIds.includes(item.id))card.classList.add('outside-focus');card.dataset.entryId=item.id;const meta=add(node('div','reading-meta'),node('span','row-kind',kinds[item.kind]||item.kind),node('span','',entryTitle(item,detail)),node('time','',ui.time(item.at)),button('查看详情 ↗',`read-${item.id}`,()=>ui.selectEntry(item.id),'text-button'));add(card,meta,node('p','reading-prose',item.text));return card;}

function inspector(detail,ui){const {node,add,button,definition,details,parsed,list,textValue}=ui,t=ui.trace;const data=t.detail;const entry=data?.entry||t.items.find(e=>e.id===t.selectedId);const pane=node('aside','trace-inspector');pane.setAttribute('aria-label','轨迹记录详情');const resize=node('div','inspector-resize');resize.setAttribute('role','separator');resize.setAttribute('aria-label','调整详情宽度');resize.setAttribute('aria-orientation','vertical');resize.tabIndex=0;
if(t.inspectorWidth)pane.style.width=`${t.inspectorWidth}px`;const resizeTo=width=>{t.inspectorWidth=Math.min(700,Math.max(300,width));pane.style.width=`${t.inspectorWidth}px`;};resize.addEventListener('pointerdown',e=>{resize.setPointerCapture(e.pointerId);const start=e.clientX,width=pane.getBoundingClientRect().width;const move=ev=>resizeTo(width+start-ev.clientX);const end=()=>{resize.removeEventListener('pointermove',move);resize.removeEventListener('pointerup',end);};resize.addEventListener('pointermove',move);resize.addEventListener('pointerup',end);});resize.addEventListener('keydown',e=>{if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();resizeTo(pane.getBoundingClientRect().width+(e.key==='ArrowLeft'?24:-24));}});add(pane,resize);
const header=node('header','inspector-header');add(header,add(node('div'),node('span',`row-kind lane-${laneOf(entry||{})}`,kinds[entry?.kind]||'记录详情'),node('strong','',`#${entry?.seq??'—'}`)),button('×','close-detail',ui.closeEntry,'icon-button'));header.lastChild.setAttribute('aria-label','关闭记录详情');add(pane,header);
const nav=node('div','inspector-tabs');nav.setAttribute('role','tablist');nav.setAttribute('aria-label','记录详情内容');for(const [key,label]of Object.entries({content:'内容',state:'状态变化',related:'关联记录',raw:'原始记录'})){const b=button(label,`detail-tab-${key}`,()=>ui.changeDetailTab(key),key===t.detailTab?'selected':'');b.setAttribute('role','tab');b.setAttribute('aria-selected',String(key===t.detailTab));add(nav,b);}add(pane,nav);
const body=node('div','inspector-body');body.dataset.scrollKey=`detail-${t.selectedId}-${t.detailTab}`;if(t.detailError)add(body,ui.empty('详情暂不可用',t.detailError));else if(t.detailLoading&&!data)add(body,node('p','loading-note','正在读取这条记录的完整来源…'));else if(data&&entry){const run=data.run,decision=parsed(run?.decision),action=data.action,event=data.event,message=data.message;
if(t.detailTab==='content'){
add(body,node('div','detail-time',`${ui.time(entry.at)} · ${entryTitle(entry,detail)}`),node('p',entry.kind==='psychology'||entry.kind==='dream'?'detail-prose psyche-prose':'detail-prose',entry.text));if(entry.kind==='dream')add(body,node('p','small-note','角色的梦境描写，不是客观世界事实。'));
if(entry.kind==='npc_thought')add(body,node('p','small-note','叙事者视角的 NPC 内心；不作为角色已知内容。'));
if(entry.kind==='psychology')add(body,node('p','small-note','角色生成的心理描写，仅供管理员查看。'));
add(body,renderTraceTime(entry,detail,ui));
if(entry.kind==='speech'||entry.kind==='delivery')add(body,definition([['交流对象',nameOf(entry.details?.to||'user',detail)],['投递',entry.details?.disposition==='fictional'?'虚构场景内对话':message?(message.id<=Number(detail.terminal?.cursor)?'本地已保存 · 终端已展示':'本地已保存 · 等待终端展示'):'此历史记录未关联投递回执']]));
if(action){add(body,node('h3','inspector-subtitle','真实工具执行'),definition([['工具',action.tool],['状态',ui.labelStatus(action.status)],['开始',ui.time(action.created_at??action.createdAt)],['结束',ui.time(action.finished_at??action.finishedAt)]]),details('调用参数',parsed(action.args),`tool-args-${action.id}`));if(action.result)add(body,details('完整执行结果',parsed(action.result),`tool-result-${action.id}`));}
add(body,renderMessageAwareness(data,ui));
if(!data.awareness||data.awareness.readAt!==null)add(body,renderTraceProcessing(data,detail,ui));
if(run)add(body,node('h3','inspector-subtitle',event?.status==='done'&&['failed','interrupted'].includes(run.status)?'本记录关联的历史失败回合':'模型回合'),definition([['职责',({narrator:'事件叙事',perception:'关系判断',character:'角色'})[run.purpose]||run.purpose||'角色'],['状态',ui.labelStatus(run.status)],['耗时',run.finished_at&&run.started_at?`${((run.finished_at-run.started_at)/1000).toFixed(1)} 秒`:'尚未结束'],['处理回合数',data.runsCount??(list(data.runs).length||1)]]));
if(decision.inferenceSteps?.length)add(body,node('h3','inspector-subtitle','感知判断过程'),inferenceStepsView(decision.inferenceSteps,ui));
if(decision.conversation){const c=decision.conversation,r=c.reflection;add(body,node('h3','inspector-subtitle','连续交流与心理输出'),definition([['交流 ID',c.episodeId||'本轮未安排续想'],['步骤',c.step??'—'],['后续选择',({continue:'继续思考',wait_user:'等用户',wait_event:'等实际事件',finish:'结束',deferred:'待续'})[c.status]||c.status||'未安排'],['心理输出',r?`${r.actualCharacters} 字符 / 软目标 ${r.targetCharacters} 字符`:'—'],['展开偏好',({brief:'简短',normal:'普通',extended:'展开'})[r?.scope]||'—']]));if(c.openPoints?.length)add(body,node('p','detail-prose',c.openPoints.join('\n')));}
if(entry.author==='character')add(body,node('h3','inspector-subtitle','剧情回写'),node('p','small-note','已写入剧情总账。可在“关联记录”追踪这段输出的来源与后续叙事。'));
}else if(t.detailTab==='state'){
add(body,node('h3','inspector-subtitle','本轮角色参数'),ui.stateChanges({...decision,stateBefore:run?.stateBefore||decision.stateBefore,stateAfter:run?.stateAfter||decision.stateAfter}));const turn=run?.turn||decision.turn;const psyche=turn?.psychology;if(psyche){if(psyche.focus)add(body,node('h3','inspector-subtitle','这一轮的关注'),node('p','detail-prose',psyche.focus));if(psyche.intentions){add(body,node('h3','inspector-subtitle','更新后的打算'));const ul=node('ul','intention-list');for(const intention of psyche.intentions)add(ul,node('li','',intention));add(body,ul);}if(psyche.driveDelta){const names={curiosity:'好奇',shareDesire:'分享欲',socialNeed:'社交需要'};add(body,node('h3','inspector-subtitle','驱动参数变化'),definition(Object.entries(psyche.driveDelta).map(([key,val])=>[names[key]||key,`${val>0?'+':''}${Number(val).toFixed(3)}`])));}}
if(run)add(body,node('p','small-note','使用这次模型提交时保存的快照，不以角色当前状态代替历史状态。'));
}else if(t.detailTab==='related'){
add(body,node('h3','inspector-subtitle','来源与后续'),node('p','small-note','按事件 ID 和显式来源引用关联；先后出现不一定代表因果关系。'));
const related=list(data.relatedEntries);if(!related.length)add(body,ui.empty('没有可展开的关联记录','这条记录尚未关联其他已保存的剧情条目。'));for(const item of related){if(item.id===entry.id)continue;const b=button('',`related-${item.id}`,()=>ui.selectEntry(item.id),'related-record');add(b,add(node('span','related-meta'),node('span',`row-kind lane-${laneOf(item)}`,kinds[item.kind]||item.kind),node('span','',`#${item.seq} · ${ui.time(item.at,true)}`)),node('span','related-preview',short(item.text,180)));add(body,b);}if(data.relatedHasMore)add(body,node('p','small-note',`共有 ${data.relatedCount} 条关联记录，此处显示前 200 条。`));
if(list(data.runs).length){add(body,node('h3','inspector-subtitle','处理尝试'));if(data.runsTruncated)add(body,node('p','small-note',`共 ${data.runsCount} 次尝试，此处显示最近 200 次。`));for(const attempt of data.runs)add(body,add(node('div','attempt-row'),ui.badge(ui.labelStatus(attempt.status),attempt.status),node('time','',ui.time(attempt.started_at)),attempt.error?node('p','',attempt.error):null));}
}else add(body,details('账本原始记录',data.record||entry,`raw-entry-${entry.id}`),details('来源事件',data.receivedEvent||event,`raw-event-${entry.id}`),data.receivedEvent?.id!==event?.id?details('合并处理事件',event,`raw-processing-${entry.id}`):null,data.awareness?details('消息感知记录',data.awareness,`raw-awareness-${entry.id}`):null,details('模型运行与输出',run,`raw-run-${entry.id}`),action?details('真实工具动作',action,`raw-action-${entry.id}`):null,message?details('原始消息',message,`raw-message-${entry.id}`):null,node('p','small-note',`记录 ID：${entry.id}`));
}
add(pane,body);return pane;}
