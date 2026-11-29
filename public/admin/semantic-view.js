const array=value=>Array.isArray(value)?value:[];
const tasks={perception:'感知筛选',intentions:'计划关联',memory_index:'记忆关联',evidence:'巩固证据整理'};
const reasons={not_configured:'未配置 Jev 凭证',timeout:'Jev 等待超时',auth:'凭证不可用',rate_limit:'服务限流',service:'服务暂不可用',network:'网络异常',invalid_response:'返回格式不完整',request_limit:'超过本次输入容量',circuit_open:'等待服务恢复',low_confidence:'判断把握不足',uncertain:'无法确定',needs_rewrite:'需要 LLM 改写',sleep_boundary:'需要核对睡眠感知',output_limit_or_invalid:'需要合并或改写感知',empty_candidates:'没有有效候选',shadow:'影子验证，结果未采用',provider_failed:'模型调用未完成'};
const relations={same:'同一计划',reconsider:'重新核实',different:'不同计划',same_event:'同一经历',complementary:'互补信息',constraint:'行为约束',conflict:'潜在事实冲突',topic_related:'主题相关',unrelated:'无关联',uncertain:'待确定'};
export function inferenceStepsView(steps,h){
  if(!array(steps).length)return null;
  const body=h.node('div','semantic-steps');
  for(const step of steps){
    const text=[step.provider==='local'?'本地判断':step.provider==='jev'?'Jev':'LLM',step.model,step.status==='completed'?'已返回':step.status==='skipped'?'未请求':'调用失败',Number.isFinite(step.durationMs)?`${(step.durationMs/1000).toFixed(2)} 秒`:null,step.adopted?'结果已采用':null].filter(Boolean).join(' · ');
    h.add(body,h.node('p','small-note',text));
    if(step.reason)h.add(body,h.node('p','small-note',reasons[step.reason]||step.reason));
    if(step.answers)for(const [id,answer]of Object.entries(step.answers)){
      const ref=step.references?.[id],label=ref?[ref.subjectId,ref.targetId].filter(Boolean).join(' → '):id;
      h.add(body,h.node('p','small-note',`${label}：${relations[answer.choice]||answer.choice} · ${step.provider==='jev'?'置信度':'LLM 自评'} ${Math.round(answer.confidence*100)}%`));
      if(ref)h.add(body,h.node('p','small-note',`来源 ${array(ref.sourceIds).join('、')} · 版本 ${ref.subjectVersion.slice(0,12)}${ref.targetVersion?` / ${ref.targetVersion.slice(0,12)}`:''}${Number.isInteger(ref.start)?` · 原文位置 ${ref.start}–${ref.end}`:''}`));
    }
  }
  return body;
}
export function semanticPanel(snapshot,h){
  if(!snapshot)return null;
  const body=h.node('div','semantic-panel');
  h.add(body,h.node('h3','inspector-subtitle','语义增强'),h.node('p','small-note',`${({off:'未启用',shadow:'影子验证',prefer:'Jev 优先'})[snapshot.mode]||snapshot.mode} · ${snapshot.model||'Jev'} · ${snapshot.configured?'已配置凭证（不代表调用已验证）':'未配置 Jev 凭证'} · ${snapshot.pending??0} 个待处理任务`));
  if(array(snapshot.counts).length)h.add(body,h.node('p','small-note',`今日增强请求：${snapshot.counts.map(c=>`${c.provider==='jev'?'Jev':'LLM'} ${c.count} 次`).join(' · ')}。与角色回合次数分开统计。`));
  for(const job of array(snapshot.jobs).slice(0,8))h.add(body,h.node('p','small-note',`${tasks[job.task]||job.task} · ${job.subjectId} · ${({pending:'等待处理',running:'处理中',done:'已完成',stale:'来源已变化',shadowed:'影子验证完成',skipped:'保留原路径'})[job.status]||job.status}${job.error?` · ${job.error}`:''}`));
  for(const link of array(snapshot.links).filter(l=>!['unrelated','uncertain'].includes(l.relation)).slice(0,16))h.add(body,h.node('p','small-note',`${link.subjectId} → ${link.targetId} · ${relations[link.relation]||link.relation} · ${link.provider==='jev'?'Jev':'LLM'} · 来源 ${array(link.sourceIds).join('、')} · ${snapshot.mode==='prefer'&&snapshot.features?.[link.task]?'来源版本有效':'当前未启用'}`));
  const calls=array(snapshot.calls).slice(0,6);
  if(calls.length)h.add(body,h.node('h4','','最近判断'),inferenceStepsView(calls,h));
  h.add(body,h.node('p','small-note','这里只显示结构化判断、来源与执行回执，不是模型隐藏思考。后台结果未完成时，聊天继续使用现有路径。'));
  return body;
}
