// Read-only projections of persisted sleep and attention facts. All copy enters
// the DOM as text; ledger content is never treated as markup.
export const sleepStageLabels={awake:'清醒',settling:'准备入睡',light:'浅睡',deep:'深睡',rem:'REM／梦境阶段',briefly_awake:'短暂醒来'};
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const percent=value=>finite(value)?`${Math.round(Math.max(0,Math.min(1,value))*100)}%`:'尚无记录';
const stageLabel=value=>sleepStageLabels[value]||'阶段未记录';

export function awarenessDescription(awareness){
  if(!awareness)return '';
  if(finite(awareness.readAt))return '角色已实际查看正文；查看不等于已经回复。';
  if(finite(awareness.notifiedAt))return '角色已察觉提示，但尚未查看正文；提示不会透露发件人或消息内容。';
  if(awareness.stageAtArrival==='deep')return '消息到达时处于深睡，正文未进入角色上下文；这是正常未读状态。';
  if(awareness.environment?.mode==='silent'||awareness.decision==='silent')return '消息已到达设备；通知为静音，角色尚未查看正文。';
  if(awareness.decision==='out_of_reach')return '消息已到达设备；手机放远，角色没有察觉这次提示，也尚未查看正文。';
  return '消息已到达设备，但没有角色察觉提示或查看正文的记录。';
}

export function renderMessageAwareness(data,ui){
  const awareness=data?.awareness||data?.entry?.details?.awareness;
  if(!awareness)return null;
  const {node,add,definition}=ui,delivery=data.messageDelivery;
  const retired=data.event?.status==='superseded'||data.entry?.sourceEventStatus==='superseded';
  const at=value=>finite(value)?ui.time(value):null;
  const rows=[
    ['到达设备',at(awareness.receivedAt)||'未记录'],
    ['到达时阶段',stageLabel(awareness.stageAtArrival)],
    ['察觉提示',at(awareness.notifiedAt)||'没有察觉记录'],
    ['由通知唤醒',at(awareness.awakenedAt)||'没有由这条通知触发的醒来记录'],
    ['查看正文',at(awareness.readAt)||'尚未查看'],
    ['处理',retired?'已取消处理，不再等待角色查看':!finite(awareness.readAt)?'等待角色实际查看':data.event?.status==='done'?(['continue','deferred','wait_event'].includes(data.conversation?.status)?'首轮已完成，交流后续见下方':'已完成'):'已查看，处理状态见下方'],
    ['实际回复',delivery?.count?`${delivery.count} 条已入箱${at(delivery.lastAt)?` · 最近 ${at(delivery.lastAt)}`:''}${awareness.processedEventId&&awareness.processedEventId!==awareness.eventId?'（本批消息合并处理）':''}`:'尚无关联回复入箱'],
  ];
  return add(node('section','message-awareness'),node('h3','inspector-subtitle','消息感知与回复'),node('p','small-note',retired?'这条输入已取消后续处理；下方保留历史到达、感知和阅读记录，不代表仍在等待处理。':awarenessDescription(awareness)),definition(rows));
}

export function sleepCurvePoints(curve){
  const points=(Array.isArray(curve)?curve:[]).filter(p=>finite(p?.at)&&finite(p?.depth)&&p.depth>=0&&p.depth<=1).sort((a,b)=>a.at-b.at);
  return points.filter((p,i)=>i===0||p.at!==points[i-1].at);
}

function sleepCurve(rest,now,h){
  const points=sleepCurvePoints(rest.curve);
  if(points.length<2)return h.node('p','small-note','当前没有可绘制的睡眠过程。角色安排休息后将显示深浅变化。');
  const {node,add}=h,first=points[0].at,last=points.at(-1).at,span=Math.max(1,last-first);
  const svgNode=(tag,attributes={})=>{const element=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [name,value]of Object.entries(attributes))element.setAttribute(name,String(value));return element;};
  const svg=svgNode('svg',{viewBox:'0 0 1000 150',role:'img','aria-label':'睡眠深度随时间变化，实线表示截至当前的推算，虚线表示后续计划。','preserveAspectRatio':'none'});
  const coords=p=>`${Math.round((p.at-first)/span*1000)},${Math.round(10+p.depth*125)}`;
  for(const depth of [0,.5,1])svg.append(svgNode('line',{x1:0,x2:1000,y1:10+depth*125,y2:10+depth*125,class:'sleep-guide'}));
  const past=points.filter(p=>p.at<=now),future=points.filter(p=>p.at>now);
  if(past.length)svg.append(svgNode('polyline',{points:past.map(coords).join(' '),class:'sleep-curve-past',fill:'none'}));
  if(future.length)svg.append(svgNode('polyline',{points:[...(past.length?[past.at(-1)]:[]),...future].map(coords).join(' '),class:'sleep-curve-future',fill:'none'}));
  if(finite(now)&&now>=first&&now<=last){const x=(now-first)/span*1000;svg.append(svgNode('line',{x1:x,x2:x,y1:0,y2:145,class:'sleep-now'}));}
  return add(node('figure','sleep-curve'),add(node('div','sleep-curve-axis'),node('span','','清醒'),node('span','','深睡')),svg,
    add(node('div','sleep-curve-times'),node('time','',h.time(first)),node('span','',`${finite(now)&&now>=first&&now<=last?'竖线为当前；':''}虚线为计划；中途醒来后会更新`),node('time','',h.time(last))));
}

export function renderSleepPanel(detail,h){
  const rest=detail.rest;if(!rest)return null;
  const {node,add}=h,awareness=detail.awareness||{},environment=awareness.notificationEnvironment||awareness.environment||{},factors=rest.factors||{};
  const source={character:'角色主动安排',planned_wake:'已到角色安排的醒来时间',schedule:'常规作息参考'}[rest.source]||'来源待确认';
  const card=h.card('睡眠与消息感知',h.paragraph(rest.reason,'small-note'),sleepCurve(rest,detail.status?.now,h),add(node('div','sleep-facts'),h.definition([
    ['当前阶段',sleepStageLabels[rest.stage]||(rest.sleeping?'睡眠中':'清醒')],['状态来源',source],
    ['睡眠深度',percent(rest.depth)],['睡眠周期',rest.cycle>0?`第 ${rest.cycle} 个周期`:'尚未进入睡眠周期'],
    ['开始休息',finite(rest.startedAt)?h.time(rest.startedAt):'尚无实际休息记录'],
    ['实际入睡',finite(rest.asleepAt)?`${h.time(rest.asleepAt)}${rest.asleepAt>detail.status?.now?'（预计）':''}`:'尚未入睡'],
    ['预计醒来',finite(rest.plannedWakeAt)?h.time(rest.plannedWakeAt):'尚未安排'],
    ['下次阶段变化',rest.source!=='schedule'&&finite(rest.nextTransitionAt)?h.time(rest.nextTransitionAt):'等待角色实际安排休息'],
    ['入睡过渡',finite(rest.settlingMinutes)?`${Math.round(rest.settlingMinutes)} 分钟`:'尚未记录'],
    ['睡眠惯性',percent(rest.inertia)],['睡眠压力',percent(rest.sleepPressure)],
    ['通知方式',({silent:'静音',vibrate:'震动',sound:'响铃'})[environment.mode]||'尚未记录'],
    ['手机位置',({near:'床边／身边',far:'放远'})[environment.placement]||'尚未记录'],
    ['未读消息',Number.isFinite(awareness.unreadCount)?`${awareness.unreadCount} 条`:'尚无记录'],
  ])));
  if(rest.source==='schedule')add(card,node('p','small-note','作息只影响困意，不代表角色已经入睡；是否休息以实际动作记录为准。'));
  if(rest.estimated)add(card,node('p','sleep-estimated-note','迁移估算：旧记录没有完整的阶段证据，曲线不代表当时已观测到的睡眠阶段。'));
  add(card,h.disclosure('影响本次睡眠的因素',h.definition([
    ['兴奋程度',percent(factors.arousal)],['紧张程度',percent(factors.tension)],['反复思考',percent(factors.rumination)],
    ['连续清醒',finite(factors.awakeHours)?`${factors.awakeHours.toFixed(1)} 小时`:'尚无记录'],
    ['过去 24 小时睡眠',finite(factors.sleptLast24Hours)?`${factors.sleptLast24Hours.toFixed(1)} 小时`:'尚无记录'],
    ['常规睡眠时段',typeof factors.circadianSleepWindow==='boolean'?factors.circadianSleepWindow?'处于常规睡眠时段':'不在常规睡眠时段':'尚无记录'],
  ]),'sleep-factors'),node('p','small-note','曲线由已保存的休息安排和状态计算，是产品运行机制，不是生理测量。后台记忆任务单独运行，不决定角色何时醒来。'));
  return card;
}
