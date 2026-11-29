import { layoutTimeline, zoomDomain, panDomain, intersectingSpans, recentDomain, visibleTimelineSpans } from './timeline-layout.js';

const lanes={narrative:'事件叙事',user:'用户输入',perception:'角色感知',psychology:'角色心理',speech:'角色语言',action:'角色动作',tool:'工具调用',system:'系统记录'};
const presets={all:Object.keys(lanes),narrative:['narrative'],character:['perception','psychology','speech','action','tool'],conversation:['user','speech']};
const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
const duration=ms=>ms<1000?`${Math.round(ms)} ms`:ms<60000?`${(ms/1000).toFixed(1)} s`:`${(ms/60000).toFixed(1)} min`;

// A recent body page must never determine which historical lanes exist.
export function traceLaneRows(trace){
  const loaded=Object.fromEntries(Object.keys(lanes).map(lane=>[lane,0]));
  const kindLanes={world:'narrative',npc_action:'narrative',npc_thought:'narrative',user_message:'user',delivery:'speech',speech:'speech',perception:'perception',psychology:'psychology',dream:'psychology',embodied:'action',reminder:'action',tool_request:'tool',tool_result:'tool'};
  for(const item of trace.items)loaded[item.lane||kindLanes[item.kind]||'system']++;
  return (presets[trace.preset]||presets.all).map(lane=>({lane,label:lanes[lane],loaded:loaded[lane],total:trace.timeline?.data?.counts?.[lane]??trace.page?.counts?.[lane]??null}));
}

export function renderTimeline(ui){
  const {node,add,button}=ui,t=ui.trace,tl=t.timeline;
  const data=tl.data,layout=layoutTimeline(data?.items||[],tl.scale,tl.includeIdle);
  const laneRows=traceLaneRows(t),full=layout.bounds;
  tl.scopeMode??='recent';
  const coordinates=`${layout.effectiveMode}:${tl.includeIdle}`;
  if(tl.coordinates&&tl.coordinates!==coordinates){tl.viewport=null;tl.range=null;tl.focusIds=[];}
  tl.coordinates=coordinates;if(tl.viewport)tl.viewport=panDomain(tl.viewport,full,0);
  if(tl.scopeMode==='recent'&&!tl.range&&(!t.selectedId||!tl.viewport)){
    tl.viewport=recentDomain(layout,500,t.selectedId?tl.recentIds:undefined);
    if(!t.selectedId)tl.recentIds=layout.spans.slice(-500).map(span=>span.id);
  }
  const shell=node('section','timeline');shell.setAttribute('aria-label','完整历史轨迹泳道');
  const controls=node('div','timeline-controls');
  const changeScale=scale=>{tl.scale=scale;if(tl.scopeMode==='manual')tl.scopeMode='recent';tl.viewport=null;tl.range=null;tl.focusIds=[];ui.renderTracePage();};
  for(const [scale,label]of [['sequence','按顺序'],['duration','Duration']]){
    const b=button(label,`timeline-${scale}`,()=>changeScale(scale),tl.scale===scale?'selected':'');
    b.setAttribute('aria-pressed',String(tl.scale===scale));
    b.title=scale==='duration'?'按真实模型调用和工具生命周期耗时展示，默认压缩空闲时间':'每条记录等宽，按总账顺序排列';add(controls,b);
  }
  if(tl.scale==='duration'){
    const idle=button('保留空闲','timeline-idle',()=>{tl.includeIdle=!tl.includeIdle;if(tl.scopeMode==='manual')tl.scopeMode='recent';tl.viewport=null;tl.range=null;tl.focusIds=[];ui.renderTracePage();},tl.includeIdle?'selected':'');
    idle.setAttribute('aria-pressed',String(tl.includeIdle));add(controls,idle);
  }
  const zoomControls=node('div','timeline-zoom');
  const zoomOut=button('−','timeline-zoom-out',()=>zoom(1.5,.5),'icon-button');zoomOut.setAttribute('aria-label','缩小泳道');
  const zoomIn=button('+','timeline-zoom-in',()=>zoom(1/1.5,.5),'icon-button');zoomIn.setAttribute('aria-label','放大泳道');
  const zoomLabel=node('span','timeline-zoom-label','1×');zoomLabel.setAttribute('aria-live','polite');
  const recent=button('最近 500 条','timeline-recent',()=>{tl.scopeMode='recent';tl.viewport=recentDomain(layout);tl.recentIds=layout.spans.slice(-500).map(span=>span.id);tl.range=null;tl.focusIds=[];ui.renderTracePage();});
  const fit=button('全览','timeline-fit',()=>{tl.scopeMode='all';tl.viewport=null;draw();},'');fit.setAttribute('aria-label','显示完整时间范围');
  add(zoomControls,zoomOut,zoomLabel,zoomIn,recent,fit);add(controls,zoomControls);add(shell,controls);
  if(tl.error){add(shell,add(node('div','timeline-error'),node('span','','完整泳道读取失败，已加载列表仍可查看。'),button('重试','timeline-retry',ui.refreshTimeline,'text-button')));}
  const labels=node('div','timeline-labels'),chart=node('div','timeline-chart');
  chart.tabIndex=0;chart.setAttribute('aria-label','可缩放轨迹时间轴');
  chart.setAttribute('aria-description','滚轮缩放；左键拖动框选；右键或 Shift 拖动平移；左右方向键平移；加减键缩放；Home 恢复全览；Escape 清除选区。');
  const tracks=new Map();
  for(const {lane,total,loaded} of laneRows){
    const label=button('',`lane-${lane}`,()=>ui.setTraceFilter('lane',t.lane===lane?'':lane),`lane-label lane-${lane}`);
    add(label,node('span','lane-name',lanes[lane]),node('span','lane-count',total===null?'—':total));
    label.setAttribute('aria-label',lanes[lane]);label.setAttribute('aria-pressed',String(t.lane===lane));
    label.title=`${lanes[lane]} · 全部历史 ${total??'—'} 条 · 列表已加载 ${loaded} 条 · 点击${t.lane===lane?'清除类型筛选':'筛选'}`;
    add(labels,label);
    const track=node('div',`timeline-lane lane-${lane}`);track.setAttribute('aria-label',lanes[lane]);tracks.set(lane,track);add(chart,track);
  }
  const selection=node('div','timeline-selection');selection.hidden=true;add(chart,selection);
  add(shell,labels,chart);
  const axis=node('div','timeline-axis');const axisStart=node('span'),axisEnd=node('span');add(axis,axisStart,axisEnd);add(shell,axis);
  const navigator=node('input','timeline-pan');navigator.type='range';navigator.min='0';navigator.max='1000';navigator.step='1';navigator.value='0';navigator.setAttribute('aria-label','平移泳道时间窗口');
  navigator.addEventListener('input',()=>{tl.scopeMode='manual';const domain=current(),width=domain.end-domain.start,maxStart=full.end-width;const start=full.start+Number(navigator.value)/1000*(maxStart-full.start);tl.viewport={start,end:start+width};draw();});add(shell,navigator);
  const footer=node('div','timeline-scope'),scope=node('span'),help=node('span','timeline-help','滚轮缩放 · 拖动框选 · Shift / 右键拖动平移');
  const clear=button('清除选区','timeline-clear',()=>clearRange(),'text-button');add(footer,scope,help,clear);add(shell,footer);
  const rowItems=new Map((data?.items||[]).map(item=>[item.id,item]));
  let drag=null,suppressClick=false;
  function current(){return tl.viewport||full;}
  function visibleSpans(){
    if(tl.scopeMode!=='recent')return visibleTimelineSpans(layout,current());
    const ids=new Set(tl.recentIds??layout.spans.slice(-500).map(span=>span.id));
    return visibleTimelineSpans({...layout,spans:layout.spans.filter(span=>ids.has(span.id))},current());
  }
  function clearRange(){tl.range=null;tl.focusIds=[];ui.renderTracePage();}
  function zoom(factor,fraction){tl.scopeMode='manual';tl.viewport=zoomDomain(tl.viewport,full,factor,fraction,layout.effectiveMode==='duration'?20:4);draw();}
  function axisText(value){return layout.effectiveMode==='sequence'?`第 ${clamp(Math.floor(value)+1,1,Math.max(1,layout.spans.length))} 条`:tl.includeIdle?ui.time(value,true):duration(value-full.start);}
  function draw(){
    const domain=current(),width=Math.max(1,domain.end-domain.start),visible=visibleSpans();
    for(const [lane,track]of tracks){
      const fragment=document.createDocumentFragment();
      for(const span of visible){
        if(span.lane!==lane)continue;
        const mark=button('',`mark-${span.id}`,()=>{if(!suppressClick)ui.selectTimelineEntry(span);},'timeline-mark');
        const left=clamp((span.start-domain.start)/width*100,0,100),right=clamp((span.end-domain.start)/width*100,0,100);
        mark.style.left=right===left?`clamp(0px, ${left}%, calc(100% - 2px))`:`${left}%`;mark.style.width=`${Math.max(0,right-left)}%`;
        const elapsed=span.durationMs===null?'未记录耗时':duration(span.durationMs);
        mark.title=`#${span.seq} ${lanes[lane]} · ${ui.time(span.at)}\n${span.durationSource==='tool_lifecycle'?'工具生命周期（含等待）':span.durationSource==='model'?'模型生成耗时':'事件时间点'}：${elapsed}${span.endAt===null?' · 尚未结束':''}`;
        mark.setAttribute('aria-label',`定位记录 ${span.seq}，${lanes[lane]}`);mark.setAttribute('aria-pressed',String(span.id===t.selectedId));mark.dataset.timelineId=span.id;
        if(span.id===t.selectedId)mark.classList.add('active');
        if(tl.range&&(span.start>tl.range.end||span.end<tl.range.start))mark.classList.add('outside');
        fragment.append(mark);
      }
      if(!fragment.childNodes.length)fragment.append(node('span','lane-empty',data?((data.items||[]).some(item=>item.lane===lane)?'当前缩放范围内无记录':'暂无匹配记录'):'读取完整历史…'));
      track.replaceChildren(fragment);
    }
    const factor=(full.end-full.start)/width;zoomLabel.textContent=`${Math.max(1,factor).toFixed(factor>1.05?1:0)}×`;
    recent.setAttribute('aria-pressed',String(tl.scopeMode==='recent'));recent.classList.toggle('selected',tl.scopeMode==='recent');
    zoomOut.disabled=!tl.viewport;zoomIn.disabled=!layout.spans.length||width<=(layout.effectiveMode==='duration'?20:4);fit.disabled=!tl.viewport&&!(tl.scopeMode==='recent'&&layout.spans.length>500);
    axisStart.textContent=axisText(domain.start);axisEnd.textContent=axisText(domain.end-(layout.effectiveMode==='sequence'?.0001:0));
    navigator.disabled=!tl.viewport;navigator.value=String(tl.viewport?Math.round((domain.start-full.start)/Math.max(1,full.end-full.start-width)*1000):0);
    navigator.setAttribute('aria-valuetext',`${axisStart.textContent} 至 ${axisEnd.textContent}`);
    scope.textContent=data?`完整历史 ${data.matchedCount} 条${t.query||t.lane||t.preset!=='all'?'匹配记录':''} · 当前范围 ${visible.length} 条${layout.isFallback?' · 无耗时数据，按顺序展示':''}`:'正在读取完整历史…';
    clear.hidden=!tl.range;
    if(tl.range&&tl.range.end>=domain.start&&tl.range.start<=domain.end){selection.hidden=false;selection.style.left=`${clamp((tl.range.start-domain.start)/width*100,0,100)}%`;selection.style.width=`${(clamp(tl.range.end,domain.start,domain.end)-clamp(tl.range.start,domain.start,domain.end))/width*100}%`;}
    else selection.hidden=true;
  }
  chart.addEventListener('wheel',event=>{event.preventDefault();const rect=chart.getBoundingClientRect();if(event.shiftKey||Math.abs(event.deltaX)>Math.abs(event.deltaY)){tl.scopeMode='manual';tl.viewport=panDomain(tl.viewport,full,(event.deltaX||event.deltaY)/rect.width*(current().end-current().start));draw();}else zoom(Math.exp(event.deltaY*.0015),clamp((event.clientX-rect.left)/rect.width,0,1));},{passive:false});
  chart.addEventListener('contextmenu',event=>event.preventDefault());
  chart.addEventListener('dblclick',event=>{event.preventDefault();clearRange();});
  chart.addEventListener('keydown',event=>{if(['+','=','-','ArrowLeft','ArrowRight','Home','Escape'].includes(event.key))event.preventDefault();if(['+','='].includes(event.key))zoom(1/1.5,.5);else if(event.key==='-')zoom(1.5,.5);else if(event.key==='Home'){tl.scopeMode='all';tl.viewport=null;draw();}else if(event.key==='Escape')clearRange();else if(event.key==='ArrowLeft'||event.key==='ArrowRight'){tl.scopeMode='manual';tl.viewport=panDomain(tl.viewport,full,(event.key==='ArrowLeft'?-1:1)*(current().end-current().start)*.15);draw();}});
  chart.addEventListener('pointerdown',event=>{
    if(![0,2].includes(event.button)||!layout.spans.length)return;
    const rect=chart.getBoundingClientRect(),domain=current();
    drag={id:event.pointerId,button:event.button,x:event.clientX,anchor:domain.start+clamp((event.clientX-rect.left)/rect.width,0,1)*(domain.end-domain.start),domain:{...domain},pan:event.button===2||event.shiftKey,moved:false,marker:event.target.closest('[data-timeline-id]')?.dataset.timelineId};
    tl.interacting=true;chart.setPointerCapture(event.pointerId);
  });
  chart.addEventListener('pointermove',event=>{
    if(!drag||drag.id!==event.pointerId)return;
    if(!drag.moved&&Math.abs(event.clientX-drag.x)<3)return;drag.moved=true;tl.scopeMode='manual';event.preventDefault();
    const rect=chart.getBoundingClientRect();
    if(drag.pan){tl.viewport=panDomain(drag.domain,full,-(event.clientX-drag.x)/rect.width*(drag.domain.end-drag.domain.start));}
    else{let domain=current();const edge=Math.min(32,rect.width*.08),x=event.clientX-rect.left;
      if(tl.viewport&&(x<edge||x>rect.width-edge)){const strength=x<edge?-clamp((edge-x)/edge,0,1):clamp((x-(rect.width-edge))/edge,0,1);tl.viewport=panDomain(tl.viewport,full,(domain.end-domain.start)*.025*strength);domain=current();}
      const at=domain.start+clamp(x/rect.width,0,1)*(domain.end-domain.start);tl.range={start:Math.min(drag.anchor,at),end:Math.max(drag.anchor,at)};
    }draw();
  });
  chart.addEventListener('pointerup',event=>{
    if(!drag||drag.id!==event.pointerId)return;
    const finished=drag;drag=null;tl.interacting=false;suppressClick=finished.moved;
    if(chart.hasPointerCapture(event.pointerId))chart.releasePointerCapture(event.pointerId);
    if(finished.moved&&!finished.pan)ui.focusTimeline(intersectingSpans(layout.spans,tl.range));
    else if(!finished.moved&&finished.button===2)clearRange();
    else if(!finished.moved&&finished.marker){suppressClick=true;ui.selectTimelineEntry(rowItems.get(finished.marker));}
    else if(!finished.moved){const closest=visibleSpans().reduce((best,span)=>!best||Math.abs(span.start-finished.anchor)<Math.abs(best.start-finished.anchor)?span:best,null);if(closest)ui.selectTimelineEntry(closest);}
    if(tl.pendingRender)ui.renderTracePage();
    setTimeout(()=>{suppressClick=false;},0);
  });
  chart.addEventListener('pointercancel',()=>{drag=null;tl.interacting=false;tl.range=null;tl.focusIds=[];ui.renderTracePage();});
  draw();return shell;
}
