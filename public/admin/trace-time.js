const validTime=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&Number.isFinite(new Date(value).getTime());

function timestamp(at,timeZone){
  if(!validTime(at))return '未记录';
  const options={year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'};
  try{return new Intl.DateTimeFormat('zh-CN',{...options,...(timeZone?{timeZone}:{})}).format(new Date(at));}
  catch{return new Date(at).toISOString();}
}

/** Display persisted time evidence only; legacy record time is not an inferred scene time. */
export function traceTimeView(entry,timeZone){
  const temporal=entry?.details?.temporal,correction=entry?.details?.temporalCorrection;
  const timing=temporal?.version===1?temporal:null;
  const facts=[];
  if(timing){
    facts.push(['场景时间',timestamp(timing.sceneAt,timeZone)],['记录时间',timestamp(timing.recordedAt,timeZone)]);
    if(validTime(timing.sceneAt)&&validTime(timing.recordedAt)&&timing.recordedAt>=timing.sceneAt){
      facts.push(['场景至记录',`${((timing.recordedAt-timing.sceneAt)/1000).toFixed(1)} 秒`]);
    }
    if(timeZone)facts.push(['时区',timeZone]);
  }
  const note=!timing?'':entry.kind==='perception'
    ?'场景时间取本条感知最早来源的时间；记录时间是感知结果入账的时刻。间隔可能包含排队和生成耗时。'
    :'场景时间是本轮叙事的时间基准；记录时间是生成结果写入总账的时刻。';
  const warning=['conflict','dependent'].includes(correction?.status)?{
    title:correction.status==='conflict'?'历史时间冲突':'受历史时间冲突影响',
    reason:typeof correction.reason==='string'?correction.reason:'此历史记录的时间依据已被标记为不可靠。',
    checkedAt:timestamp(correction.checkedAt,timeZone),
    note:'原文保留供审查；此提示是后来追加的时间纠正，不代表原始事件处理失败。',
  }:null;
  return {facts,note,warning};
}

export function renderTraceTime(entry,detail,ui){
  const view=traceTimeView(entry,detail?.persona?.timezone);
  if(!view.facts.length&&!view.warning)return null;
  const {node,add,definition}=ui,block=node('section','trace-time-evidence');
  block.setAttribute('aria-label','场景时间与记录时间');
  if(view.warning){
    const warning=node('div','trace-time-correction');
    add(warning,node('strong','',view.warning.title),node('p','',view.warning.reason),
      node('p','small-note',`核对时间：${view.warning.checkedAt}`),node('p','small-note',view.warning.note));
    add(block,warning);
  }
  if(view.facts.length)add(block,node('h3','inspector-subtitle','时间依据'),definition(view.facts),node('p','small-note',view.note));
  return block;
}
