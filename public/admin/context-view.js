// The overview is lightweight. Prompt text is requested only after an explicit inspection.
const list = value => Array.isArray(value) ? value : [];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const count = value => finite(value) ? Math.round(value).toLocaleString('zh-CN') : '—';
const percent = value => finite(value) ? `${value > 0 && value < .1 ? '< 0.1' : value.toFixed(1)}%` : '—';
const modeLabel = mode => ({ shallow:'浅度思考', deep:'深入思考', standard:'角色思考', legacy:'历史调用' })[mode] || '角色思考';
const statusLabel = status => ({ running:'进行中', completed:'已完成', failed:'失败', stale:'未提交', interrupted:'已中断' })[status] || status || '状态未记录';
export const contextCallKey = call => call ? JSON.stringify([call.runId, call.ordinal ?? null]) : '';
export function characterContextState() { return { open:false, call:null, sectionId:null, data:null, loading:false, refreshing:false, error:'', refreshError:'', attemptedUpdateKey:'', generation:0 }; }
export function workingMemoryViewState() { return { open:false,sectionId:null,data:null,loading:false,error:'',requestedVersion:null,generation:0 }; }

function readableFragment(fragment) {
  const raw=typeof fragment.text==='string'?fragment.text:'';
  try { return JSON.stringify(JSON.parse(raw),null,2); } catch { /* Most captured ranges include an object member name. */ }
  try { const wrapped=JSON.stringify(JSON.parse(`{${raw}}`),null,2);return wrapped.slice(2,-2).replace(/^  /gm,''); } catch { return raw; }
}

function sourceButton(section, index, state, h, compact = false) {
  const selected = state.open && state.sectionId === section.id;
  const button = h.button('', `character-context-${compact?'segment':'source'}-${section.id}`, () => h.openCharacterContext?.(section.id), compact ? 'context-segment' : `context-source${selected?' selected':''}`);
  button.style.setProperty?.('--context-tone', `var(--context-tone-${index % 8})`);
  button.setAttribute('aria-label', `${section.label}，约 ${count(section.tokens)} tokens，占输入 ${percent(section.percentOfInput)}，查看内容`);
  button.setAttribute('aria-pressed', String(selected));
  button.title = `${section.label} · 约 ${count(section.tokens)} tokens · 输入的 ${percent(section.percentOfInput)}`;
  if (compact) button.style.flexGrow = String(Math.max(0, section.tokens || 0));
  else h.add(button, h.node('span','context-source-dot'), h.node('span','context-source-label',section.label), h.add(h.node('span','context-source-amount'), h.node('strong','',count(section.tokens)), h.node('span','',percent(section.percentOfInput))));
  return button;
}

function callLabel(call, h) {
  return `${h.time(call.startedAt)} · ${modeLabel(call.mode)}${finite(call.ordinal)?` · 第 ${call.ordinal} 次调用`:''} · ${statusLabel(call.status)}`;
}

function inspection(overview, state, h) {
  const { node, add } = h, result=node('div','context-inspection');
  const selectedKey=contextCallKey(state.call), calls=list(overview?.calls);
  const options=calls.some(call=>contextCallKey(call)===selectedKey)?calls:[state.call,...calls].filter(Boolean);
  const picker=node('select','filter-select context-call-picker');
  picker.dataset.focusKey='character-context-call';
  picker.setAttribute('aria-label','选择要查看的单次角色模型调用');
  for (const call of options) {
    const option=node('option','',callLabel(call,h)); option.value=contextCallKey(call); option.selected=option.value===selectedKey; add(picker,option);
  }
  picker.addEventListener('change',()=>h.selectCharacterContext?.(options.find(call=>contextCallKey(call)===picker.value)));
  const close=h.button('收起详情','character-context-close',()=>h.closeCharacterContext?.(),'quiet');
  add(result,add(node('div','context-inspection-heading'),node('h4','','调用详情'),close),picker);
  add(result,node('p','small-note','查看的是这一次实际请求的快照；每次调用独立计算，浅思与深思不会相加。'));
  if (state.loading) { const loading=node('p','loading-note','正在读取这次调用的内容…'); loading.setAttribute('role','status'); return add(result,loading); }
  if (state.error) {
    const error=node('p','inline-error',state.error); error.setAttribute('role','alert');
    return add(result,error,h.button('重新读取','character-context-retry',()=>h.selectCharacterContext?.(state.call,true),'quiet'));
  }
  if (!state.data) return add(result,node('p','small-note','这次调用尚未保存可查看的内容。'));
  if(state.refreshing){const message=node('p','small-note','这次调用状态已更新，正在补充实际用量；当前内容保持不变。');message.setAttribute('role','status');add(result,message);}
  if(state.refreshError)add(result,node('p','small-note',`实际用量暂未更新：${state.refreshError}`),h.button('刷新这次调用','character-context-refresh',()=>h.selectCharacterContext?.(state.call,true,true),'quiet'));
  const sections=list(state.data.sections), section=sections.find(item=>item.id===state.sectionId)||sections[0];
  if (!section) return add(result,node('p','small-note','这次调用没有可展开的输入来源。'));
  const fragments=list(section.fragments),content=node('div','context-content');
  content.dataset.scrollKey=`character-context-content-${selectedKey}-${section.id}`;
  content.tabIndex=0; content.setAttribute('aria-label',`${section.label}的实际输入内容`);
  if(fragments.length){
    for(const [index,fragment] of fragments.entries())add(content,add(node('section','context-fragment'),add(node('div','context-fragment-heading'),node('span','',fragments.length>1?`片段 ${index+1}`:'输入内容'),node('code','context-fragment-path',fragment.path||'')),node('pre','context-fragment-text',readableFragment(fragment))));
  }else add(content,node('pre','context-fragment-text',typeof section.text==='string'?(section.text||'本次调用未包含这部分内容。'):'这段内容没有保存原文。'));
  add(result,add(node('div','context-content-heading'),node('h4','',section.label),node('span','small-note',`约 ${count(section.tokens)} tokens · 输入的 ${percent(section.percentOfInput)}`)),content);
  if(fragments.length) add(result,node('p','small-note',`该来源包含 ${fragments.length} 个片段，按实际输入顺序展示；结构化内容仅作排版，计数始终依据原始请求。`));
  return result;
}

export function renderCharacterCallContext(detail, h, state = characterContextState()) {
  const { node, add } = h, overview=detail.characterContext;
  const panel=node('section','detail-card character-context-panel');
  panel.setAttribute('aria-label','单次模型调用');
  add(panel,node('h3','','单次模型调用'));
  if (!overview?.available || !overview.selected) {
    add(panel,node('p','small-note','尚无已采集的角色模型调用。下一次实际调用后，这里会显示输入占用和来源。'));
    const config=overview?.currentConfigurationReference;
    if(config) add(panel,node('p','small-note',`当前配置参考：${config.modelId||'模型未配置'} · 上下文容量 ${count(config.contextWindow)} tokens。此处尚无实际调用占用。`));
    return panel;
  }
  let snapshot=state.open && state.data ? state.data : overview;
  // Refresh accounting for this same call without fetching or replacing its prompt text.
  if(state.open&&state.data&&contextCallKey(state.data.selected)===contextCallKey(overview.selected))snapshot={...state.data,selected:overview.selected,accounting:overview.accounting,sections:list(state.data.sections).map(section=>({...section,...list(overview.sections).find(item=>item.id===section.id)}))};
  const call=snapshot.selected, a=snapshot.accounting||{}, sections=list(snapshot.sections);
  const estimated=a.inputBasis==='estimated', knownCapacity=finite(a.contextWindow)&&a.contextWindow>0;
  add(panel,add(node('div','context-snapshot-meta'),node('span','',state.open&&state.data?'正在查看的调用快照':'最近一次角色调用'),node('span','',call?.modelId||'模型名称未采集'),node('time','',h.time(call?.startedAt)),h.badge(statusLabel(call?.status),call?.status)));
  add(panel,node('p','small-note context-explanation','核对这一次思考实际发送的输入、来源和用量，用于排查调用问题。角色当前保留的内容与后台整理状态见“角色情况”。'));
  const inputTitle=a.inputBasis==='provider'?'本次输入 · 服务商回报':estimated?'本次输入 · 估算':'本次输入 · 暂无计数';
  const main=add(node('div','context-capacity-main'),add(node('div'),node('span','context-stat-label',inputTitle),add(node('div','context-token-value'),node('strong','',`${estimated?'约 ':''}${count(a.inputTokens)}`),node('span','','tokens'))),add(node('div','context-capacity-total'),node('span','context-stat-label','模型总上下文容量'),node('strong','',knownCapacity?`${count(a.contextWindow)} tokens`:'此调用未记录容量')));
  add(panel,main);
  if(knownCapacity){
    const track=node('div','context-capacity-track');track.setAttribute('role','img');track.setAttribute('aria-label',`输入占 ${percent(a.usedPercent)}，输出预留 ${count(a.maxOutputTokens)} tokens，可用余量 ${count(a.remainingTokens)} tokens`);
    const input=node('span','context-capacity-used');input.style.width=`${Math.min(100,Math.max(0,a.usedPercent||0))}%`;
    const reserved=node('span','context-capacity-reserved');reserved.style.width=`${Math.min(Math.max(0,100-(a.usedPercent||0)),Math.max(0,a.reservedPercent||0))}%`;
    add(panel,add(track,input,reserved),add(node('div','context-capacity-legend'),node('span','',`输入占用 ${estimated?'约 ':''}${percent(a.usedPercent)}`),node('span','',`输出预留 ${count(a.maxOutputTokens)} tokens`),node('span','',`可用余量 ${count(a.remainingTokens)} tokens`)));
    add(panel,node('p','small-note','输出预留用于本次生成，尚未被输入占用；可用余量已扣除这部分预留。'));
  }else if(snapshot.currentConfigurationReference){
    const config=snapshot.currentConfigurationReference;
    add(panel,node('p','small-note',`此调用未保存当时的容量设置，无法计算占用比例。当前配置仅供参考：${config.modelId||'未配置模型'} · ${count(config.contextWindow)} tokens。`));
  }
  const latestChanged=state.open && contextCallKey(overview.selected)!==contextCallKey(state.call);
  if(latestChanged)add(panel,h.button('有更新的调用 · 查看最新','character-context-latest',()=>h.selectCharacterContext?.(overview.selected),'reference-link'));
  if(sections.length){
    add(panel,add(node('div','context-sources-heading'),node('h4','','输入来自哪里'),node('span','small-note','比例以本次输入为分母 · 分项为估算')));
    const bar=node('div','context-source-track');bar.setAttribute('role','group');bar.setAttribute('aria-label','按来源查看输入内容');
    add(bar,sections.filter(section=>section.tokens>0).map(section=>sourceButton(section,sections.indexOf(section),state,h,true)));
    add(panel,bar,add(node('div','context-sources'),sections.map((section,index)=>sourceButton(section,index,state,h))));
  }
  if(list(snapshot.notes).length)add(panel,node('p','small-note context-accounting-note',snapshot.notes.join(' ')));
  if(!state.open)add(panel,h.button('查看调用详情','character-context-open',()=>h.openCharacterContext?.(sections[0]?.id),'quiet'));
  else add(panel,inspection(overview,state.data?{...state,data:snapshot}:state,h));
  return panel;
}

export function renderCharacterContext(detail,h,workingState=workingMemoryViewState()){
  return h.add(h.node('div','character-context-group'),renderWorkingMemory(detail,h,workingState));
}

const WORKING_MEMORY_COLORS={conversation:'var(--color-cat-speech)',psychology:'var(--color-cat-mind)',perception:'var(--color-cat-percept)',actions:'var(--color-cat-action)',brief:'#bc9990',core_cognition:'#8ca0bb',short_term_memory:'#d0a24f',long_term_memory:'#b796d3',memory_index:'#9aa0ab',self_state:'#ce947e',understandings:'#80af7b',plans:'#b8a282',current_thought:'var(--color-cat-mind)',retrieved:'#7b8cde',episode_recall:'#64a598'};
function workingColor(id){let hash=0;for(const character of String(id))hash=(hash*31+character.charCodeAt(0))>>>0;return WORKING_MEMORY_COLORS[id]||`hsl(${hash%360} 26% 62%)`;}
function workingCapacityPercent(section,capacity){return finite(capacity)&&capacity>0?(Math.max(0,section.bytes||0)/capacity)*100:null;}

function workingSourceButton(section,index,state,h,capacity,divisor,compact=false,unit='字节'){
  const selected=state.open&&state.sectionId===section.id,share=workingCapacityPercent(section,capacity);
  const button=h.button('',`working-memory-${compact?'segment':'source'}-${section.id}`,()=>h.openWorkingMemory?.(section.id),compact?'working-memory-segment':`working-memory-legend-item${selected?' selected':''}`);
  button.style.setProperty?.('--context-tone',workingColor(section.id));
  button.setAttribute('aria-label',`${section.label}，${unit==='tokens'?'约 ':''}${count(section.bytes)} ${unit}，占容量 ${percent(share)}，查看当前内容`);
  button.setAttribute('aria-pressed',String(selected));button.title=`${section.label} · ${count(section.bytes)} ${unit} · 占容量 ${percent(share)}`;
  if(section.selectedTokens>0){button.className+=' attention-selected';button.title+=` · 上次选用且仍保留约 ${count(section.selectedTokens)} tokens`;button.dataset.attention='selected';}
  if(compact)button.style.width=`${divisor>0?Math.max(0,section.bytes||0)/divisor*100:0}%`;
  else h.add(button,h.node('span','context-source-dot'),h.node('span','working-memory-legend-label',section.label),h.node('span','working-memory-legend-percent',percent(share)));
  return button;
}

function workingMetrics(workspace={}){
  const tokens=workspace.accountingVersion===2&&finite(workspace.windowTokens)&&workspace.windowTokens>0;
  const sections=list(workspace.sections).map(section=>tokens?{...section,bytes:section.tokens??section.estimatedTokens??0}:section);
  const capacity=tokens?workspace.windowTokens:workspace.budgetBytes,used=Math.max(0,(tokens?workspace.usedTokens:workspace.usedBytes)||0);
  const reserve=workspace.reservedTokens||{},bands=tokens?[['规则与工具',reserve.protocol||0,'repeating-linear-gradient(120deg,#555044,#555044 3px,#3b372f 3px,#3b372f 6px)'],['输出预留',reserve.output||0,'repeating-linear-gradient(120deg,#997139,#997139 3px,#634b2b 3px,#634b2b 6px)'],['接收余量',reserve.safety||0,'#4a4439']]:[];
  const reserved=bands.reduce((sum,band)=>sum+band[1],0),free=Math.max(0,(tokens?workspace.freeTokens:workspace.remainingBytes)||0);
  const overflow=Math.max(0,used+reserved-(capacity||0));
  return{tokens,sections,capacity,used,free,overflow,bands,reserved,unit:tokens?'tokens':'字节',usedPercent:capacity?used/capacity*100:0};
}

function workingContent(section,h){
  const {node,add}=h,content=node('div','context-content working-memory-content');
  content.dataset.scrollKey=`working-memory-content-${section.id}`;content.dataset.focusKey=`working-memory-content-${section.id}`;content.tabIndex=0;content.setAttribute('aria-label',`${section.label}的当前内容`);
  const fragments=list(section.fragments);
  if(fragments.length){for(const [index,fragment]of fragments.entries())add(content,add(node('section','context-fragment'),node('div','context-fragment-heading',fragment.label||`片段 ${index+1}`),node('pre','context-fragment-text',readableFragment(fragment))));}
  else {
    const text=typeof section.text==='string'?section.text:'',lines=text.split('\n').filter(line=>line.trim());
    const structuredLines=lines.length>1&&lines.every(line=>{try{return typeof JSON.parse(line)==='object';}catch{return false;}});
    if(structuredLines)for(const [index,line]of lines.entries())add(content,add(node('section','context-fragment'),node('div','context-fragment-heading',`内容 ${index+1}`),node('pre','context-fragment-text',readableFragment({text:line}))));
    else add(content,node('pre','context-fragment-text',text?readableFragment({text}):'这个分区当前为空。'));
  }
  return content;
}

export function renderWorkingMemoryDialog(detail,h,state=workingMemoryViewState()){
  const {node,add}=h,overview=state.data||detail.workingMemory||{},metrics=workingMetrics(overview),sections=metrics.sections;
  const section=list(state.data?.sections).find(item=>item.id===state.sectionId),summary=sections.find(item=>item.id===state.sectionId);
  const label=section?.label||summary?.label||'分区内容',body=node('div','working-memory-dialog-body');
  const title=node('h2','',label);title.id='working-memory-dialog-title';
  const close=h.button('×','working-memory-close',()=>h.closeWorkingMemory?.(),'icon-button working-memory-dialog-close');close.setAttribute('aria-label','关闭分区内容');
  add(body,add(node('header','working-memory-dialog-heading'),add(node('div'),node('p','working-memory-dialog-eyebrow','角色当前上下文'),title),close));
  const picker=node('select','filter-select working-memory-dialog-picker');picker.dataset.focusKey='working-memory-dialog-section';picker.setAttribute('aria-label','切换上下文分区');
  for(const item of sections){const option=node('option','',`${item.label} · ${count(item.bytes)} ${metrics.unit}`);option.value=item.id;option.selected=item.id===state.sectionId;add(picker,option);}
  picker.addEventListener('change',()=>h.openWorkingMemory?.(picker.value));
  add(body,add(node('div','working-memory-dialog-toolbar'),picker,summary?node('span','small-note',`${metrics.tokens?'约 ':''}${count(summary.bytes)} ${metrics.unit} · 占容量 ${percent(workingCapacityPercent(summary,metrics.capacity))}`):null));
  const status=node('div',`working-memory-dialog-status${state.error?' has-error':''}`);status.setAttribute('role','status');
  if(state.error)add(status,node('span','',state.error),h.button('重新读取','working-memory-retry',()=>h.refreshWorkingMemory?.(true),'quiet'));
  else add(status,node('span','',state.loading?(state.data?'正在同步最新内容，当前内容保持可读。':'正在读取当前分区…'):metrics.tokens?'当前维护的角色可读材料；分区 token 数为估算，并非每轮全部发送。':'当前保留的内容；结构化数据仅作排版，计数以原始保存内容为准。'));
  add(body,status);
  const content=section?workingContent(section,h):node('div','context-content working-memory-content working-memory-content-empty',state.loading?'正在读取…':state.error?'内容暂未读取。':'这个分区当前为空。');
  content.dataset.scrollKey=`working-memory-content-${state.sectionId||'empty'}`;content.dataset.focusKey=`working-memory-content-${state.sectionId||'empty'}`;content.tabIndex=0;content.setAttribute('aria-busy',String(Boolean(state.loading)));
  add(body,content);
  return body;
}

export function renderWorkingMemory(detail,h,state=workingMemoryViewState()){
  const {node,add}=h,workspace=detail.workingMemory,panel=node('section','detail-card character-context-panel working-memory-panel working-memory-compact');
  panel.setAttribute('aria-label','角色当前上下文');
  const heading=add(node('div','working-memory-heading'),node('h3','','角色当前上下文'));
  add(panel,heading);
  if(!workspace?.available){add(panel,node('p','small-note','工作区尚未建立。角色运行后，这里会显示当前保留的内容与占用。'));return panel;}
  const metrics=workingMetrics(workspace),{sections,used,capacity,free,overflow,unit}=metrics;
  const exceeded=overflow>0||used>capacity,divisor=exceeded?used+metrics.reserved:capacity;
  add(heading,add(node('div','working-memory-totals'),node('strong','',`${metrics.tokens?'材料约 ':''}${count(used)} / ${count(capacity)} ${unit}`),node('span',exceeded?'context-overflow':'',`${metrics.tokens?'材料占':'已用'} ${percent(metrics.usedPercent)}`)));
  const track=node('div','working-memory-capacity-bar');track.setAttribute('role','group');track.setAttribute('aria-label',`角色当前上下文容量：材料 ${count(used)} ${unit}，空闲 ${count(free)} ${unit}。点击分区查看内容。`);
  for(const [index,section]of sections.entries())if(section.bytes>0)add(track,workingSourceButton(section,index,state,h,capacity,divisor,true,unit));
  for(const [label,amount,color] of metrics.bands){const band=node('span','working-memory-reserve');band.style.width=`${divisor>0?amount/divisor*100:0}%`;band.style.background=color;band.title=`${label} · ${count(amount)} tokens`;band.setAttribute('aria-label',band.title);add(track,band);}
  const empty=node('span','working-memory-free');empty.style.width=`${divisor>0?free/divisor*100:0}%`;empty.setAttribute('aria-label',`空闲 ${count(free)} ${unit}`);empty.title=`空闲 · ${count(free)} ${unit} · 占容量 ${percent(workingCapacityPercent({bytes:free},capacity))}`;add(track,empty);
  add(panel,track);
  const legend=node('div','working-memory-legend');
  add(legend,sections.map((section,index)=>workingSourceButton(section,index,state,h,capacity,divisor,false,unit)),add(node('span','working-memory-free-legend'),node('span','context-source-dot'),node('span','working-memory-legend-label','空闲'),node('span','working-memory-legend-percent',percent(workingCapacityPercent({bytes:free},capacity)))));
  for(const [label,amount,color] of metrics.bands){const dot=node('span','context-source-dot');dot.style.background=color;add(legend,add(node('span','working-memory-free-legend'),dot,node('span','working-memory-legend-label',label),node('span','working-memory-legend-percent',percent(capacity?amount/capacity*100:0))));}
  add(panel,legend);
  const maintenance=workspace.maintenance||{},labels={idle:maintenance.lastFinishedAt?'已完成上次整理':'暂无待整理内容',requested:'等待后台整理',high_load:'高负荷，等待后台整理',pending:'等待后台整理',queued:'等待后台整理',running:'正在后台整理',completed:'已完成整理',failed:'整理暂未完成',disabled:'后台整理已关闭'};
  const footer=add(node('div','working-memory-compact-footer'),node('span','',`后台整理：${labels[maintenance.status]||'尚无记录'}`),!metrics.tokens&&finite(maintenance.lastFreedBytes)&&(maintenance.lastFinishedAt||maintenance.lastFreedBytes>0)?node('span','',`上次释放 ${count(maintenance.lastFreedBytes)} 字节`):null,node('span','',`空闲 ${count(free)} ${unit}`),workspace.updatedAt?node('time','',`更新 ${h.time(workspace.updatedAt)}`):null);
  add(panel,footer);
  const help=[];
  if(exceeded)help.push(`超出预算 ${count(overflow||used-capacity)} ${unit}；图形按已用空间归一化，图例仍为占容量比例。`);
  else help.push(metrics.tokens?'当前维护材料 · 模型窗口为配置值，未实测上限 · 分项为 token 估算 · 点击查看内容':'UTF-8 字节 · 比例按总容量计算 · 点击色块或图例查看内容');
  if(metrics.tokens)help.push(workspace.attention?.selectedAt
    ?`当前材料中约 ${count(workspace.selectedTokens)} tokens 曾被最近一轮选用（高亮）。每轮按需选择材料，实际请求用量见运行诊断。`
    :'下一轮思考后显示实际选用部分的高亮。每轮按需选择材料，实际请求用量见运行诊断。');
  if(workspace.pressure?.level==='high'||workspace.pressure?.level==='critical')help.push(metrics.tokens?'材料接近整理阈值；技术占用不直接改变角色精力。':'负荷较高，是否休息由角色自主决定。');
  add(panel,node('p',`working-memory-compact-note${exceeded?' context-overflow':''}`,help.join(' ')));
  if(maintenance.error)add(panel,node('p','working-memory-compact-note context-overflow',maintenance.error));
  if(maintenance.nextAttemptAt)add(panel,node('p','working-memory-compact-note',`下次尝试 ${h.time(maintenance.nextAttemptAt)}`));

  return panel;
}
