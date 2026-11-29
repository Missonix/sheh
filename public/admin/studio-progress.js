const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const add=(n,...children)=>{n.append(...children.filter(Boolean));return n;};
const button=(label,fn)=>{const n=el('button','button quiet',label);n.type='button';n.onclick=fn;return n;};
export const activeStudioJob=d=>d?.jobs?.find(j=>['queued','running'].includes(j.status));
export const pendingSupplements=d=>(d?.supplements||[]).filter(s=>['queued','applying'].includes(s.status));
export const isImageReplacement=job=>['regenerate','regenerate_lifestyle'].includes(job?.instruction);
export const currentReplacementPending=(d,job)=>isImageReplacement(job)&&['queued','running','failed'].includes(job.status)&&Number.isInteger(d?.revision)&&job.draftRevision===d.revision;
export const needsTextRevision=job=>job?.kind==='generate'&&job.status==='failed'&&job.errorCode==='content_filtered';

const failureLabels = new Map([
  ['request_timeout','等待模型回复超时'], ['rate_limit','服务限流'],
  ['insufficient_credits','服务方拒绝了本次请求的额度'], ['provider_unavailable','服务暂不可用'],
  ['authentication','凭证未通过验证'], ['authorization','没有访问权限'],
  ['network','连接中断'], ['context_limit','超过模型上下文容量'],
  ['output_limit','达到服务方的输出上限'], ['request_rejected','服务拒绝请求'],
  ['timeout','等待模型回复超时'], ['connection_failed','连接模型服务失败'],
  ['incomplete_stream','回复流提前中断'], ['stream_error','服务方在传输回复时报告错误'],
  ['incomplete_output','回复不完整，此次未记录具体停止原因'],
  ['empty_response','模型未返回正文'], ['invalid_response','服务响应格式无效'],
  ['invalid_output','回复格式不符合创作要求'], ['incomplete_profile','返回的人物资料不完整'],
  ['response_too_large','回复超出可保存的大小'], ['provider_error','服务方返回错误'],
]);
const finishLabels = new Map([
  ['length','达到服务方的输出上限'], ['max_tokens','达到服务方的输出上限'],
  ['max_output_tokens','达到服务方的输出上限'], ['model_context_window_exceeded','超过模型上下文容量'],
  ['sensitive','服务方因内容审核停止生成'], ['content_filter','服务方因内容审核停止生成'],
  ['refusal','服务方拒绝生成本轮内容'],
  ['tool_calls','模型以工具调用结束本轮'], ['function_call','模型以工具调用结束本轮'], ['toolUse','模型以工具调用结束本轮'],
  ['network_error','服务方报告连接中断'], ['timeout','服务方报告超时'],
  ['error','服务方在生成时报告错误'], ['cancelled','服务方报告请求已取消'],
]);
const responseLabels = new Map([
  ['content_filtered','服务方因内容审核停止生成'], ['model_network_error','服务方报告连接中断'],
  ['unexpected_tool_call','模型以工具调用结束本轮'], ['stream_interrupted','回复流提前中断'],
  ['invalid_envelope','服务响应缺少有效的创作结果'], ['missing_stop_reason','服务方未返回停止原因'],
  ['unexpected_stop_reason','服务方返回了无法识别的停止原因'],
]);
const routeStates = new Map([
  ['running','等待回复'], ['succeeded','已返回'], ['cancelled','已取消'], ['interrupted','已中断'],
]);
export function studioTextRouteLines(job){
  if(job?.kind!=='generate'||!Array.isArray(job.modelAttempts))return [];
  return job.modelAttempts.map((a,i)=>{
    const elapsed=Number.isFinite(a.finishedAt)&&Number.isFinite(a.startedAt)?Math.max(0,Math.round((a.finishedAt-a.startedAt)/1000)):null;
    const state = a.status==='failed'
      ? finishLabels.get(a.stopReason) || responseLabels.get(a.code) || failureLabels.get(a.category) || failureLabels.get(a.code) || '请求失败，此次未记录具体原因'
      : routeStates.get(a.status) || '状态未知';
    const http=a.httpStatus&&a.httpStatus>=400?`，HTTP ${a.httpStatus}`:'';
    return `${i===0?'首选':'备用'} · ${a.route}：${state}${http}${elapsed!==null?`（${elapsed} 秒）`:''}`;
  });
}

/** Existing displayed images are not evidence that a replacement stage completed. */
export function studioImageStageState(d,key){
  const job=d?.jobs?.find(j=>j.kind==='image'),images=d?.images||{turnaround:d?.image,lifestyle:null};
  if(!job)return images[key]?'done':'waiting';
  const replacing=currentReplacementPending(d,job);
  if(isImageReplacement(job)&&!replacing)return images[key]?'done':'waiting';
  const active=['queued','running'].includes(job.status);
  if(job.instruction==='regenerate_lifestyle'&&key==='turnaround')return images.turnaround?'done':'waiting';
  const saved=job.completedImageStages?.includes(key);
  const done=replacing?(saved||active&&job.imageStage==='lifestyle'&&key==='turnaround'):!!images[key];
  if(done)return 'done';
  if(active&&(job.imageStage||'turnaround')===key)return job.status==='queued'?'queued':'running';
  if(['failed','stale'].includes(job.status)&&(job.imageStage||'turnaround')===key)return 'failed';
  return 'waiting';
}

/** Only confirmed profiles have image stages. Discussion has no automatic successor. */
export function createStudioProgress({retryText,editText,retryImage,configure,retrySupplement,dismissSupplement}){
  const root=el('section','studio-progress');root.hidden=true;root.setAttribute('aria-label','人物生成进度');
  let signature='',elapsed=null,started=null;
  function tick(){if(elapsed&&started){const seconds=Math.max(0,Math.floor((Date.now()-started)/1000));elapsed.textContent=seconds<60?`已等待 ${seconds} 秒`:`已等待 ${Math.floor(seconds/60)} 分 ${String(seconds%60).padStart(2,'0')} 秒`;}}
  function update(d,{configured,busy=false,composing=false}={}){
    const next=JSON.stringify([d?.id,d?.revision,d?.phase,d?.jobs,d?.supplements,configured]);
    if(next===signature){for(const b of root.querySelectorAll('button'))b.disabled=busy||composing;tick();return;}
    signature=next;root.replaceChildren();elapsed=null;started=null;
    const inImages=d?.phase==='images',job=activeStudioJob(d),pending=pendingSupplements(d),failed=(d?.supplements||[]).filter(s=>s.status==='failed');
    const latest=d?.jobs?.find(j=>j.kind===(inImages?'image':'generate')),images=d?.images||{turnaround:d?.image,lifestyle:null},complete=!!images.turnaround&&!!images.lifestyle;
    const fault=!job&&!pending.length&&latest&&['failed','stale'].includes(latest.status)&&!['supplement_pending','phase_changed'].includes(latest.errorCode)&&(!isImageReplacement(latest)||currentReplacementPending(d,latest));
    const running=!!job||pending.length>0;
    const review=fault&&needsTextRevision(latest);
    const replacing=inImages&&currentReplacementPending(d,latest),lifestyleOnly=replacing&&latest?.instruction==='regenerate_lifestyle';
    const allReplacementStagesSaved=replacing&&latest.completedImageStages?.includes('lifestyle')&&(lifestyleOnly||latest.completedImageStages?.includes('turnaround'));
    root.hidden=!d||!inImages&&!running&&!fault&&!failed.length;if(root.hidden)return;
    root.dataset.state=running?'running':fault||failed.length?'attention':'done';
    const heading=job?.kind==='generate'?'创作助手正在思考':job?.kind==='image'?(job.status==='queued'?'图片任务已排队':job.imageStage==='lifestyle'?'正在生成生活照':'正在生成三视图'):
      pending.length?'补充已收到，等待回复':failed.length?'有补充尚未完成':fault?(replacing?'本次重新生成未完成，原图已保留':'这次请求未完成'):complete?'人物图像已完成':configured?'人物资料已确认，可以开始生图':'人物资料已确认，等待配置生图模型';
    const mark=el('span',`studio-progress-mark${running?' is-running':''}`,running?'':'✓');mark.setAttribute('aria-hidden','true');if(fault||failed.length)mark.textContent='!';
    const headline=el('h2','',heading);headline.setAttribute('role','status');headline.setAttribute('aria-live','polite');
    elapsed=el('span','studio-progress-elapsed');started=job?.startedAt||job?.createdAt||pending[0]?.createdAt;
    add(root,add(el('div','studio-progress-heading'),mark,headline,elapsed));tick();
    const caption=running?(inImages?(replacing?(lifestyleOnly?'沿用现有三视图，只重新生成生活照。下方仍显示原生活照，新图完成后替换。可以离开页面，任务会继续。':'正在以原三视图保持人物外貌，重新生成双图。下方仍显示原图；两张新图都完成后一起替换。可以离开页面，任务会继续。'):'图像将基于你确认的人物资料生成。可以离开页面，任务会继续。'):pending.some(s=>s.status==='queued')?'补充已保存，当前回复结束后会接着处理。':'你可以继续发送补充。这里只讨论和完善人物，不会开始生图。'):
      failed.length?'未完成的补充已保留，请重试或忽略后再确认人物。':review?'服务方停止了本轮创作。草稿已保留，你可以修改设定后再提交。':fault?(latest.error||'请求未完成，已完成的资料与图像均已保留。'):
      complete?'查看三视图和生活照，满意后确认创建角色。要修改人物，可以返回上一步。':configured?'点击「生成人物图像」，依次生成三视图和生活照。':'在「设置 → 模型与服务」配置生图模型，然后在这里开始生成。';
    root.append(el('p','studio-progress-description',caption));
    const textJob=job||latest;
    for(const [index,line] of studioTextRouteLines(textJob).entries()){
      const attempt=textJob.modelAttempts[index];
      if(attempt.status==='failed'&&/^req_[0-9a-f]{32}$/i.test(attempt.providerRequestId||'')){
        const details=el('details','studio-route-status');
        add(details,el('summary','',line),el('p','',`服务请求 ID · ${attempt.providerRequestId}`));
        root.append(details);
      }else root.append(el('p','studio-route-status',line));
    }
    if(replacing&&fault&&(allReplacementStagesSaved||!lifestyleOnly&&latest.completedImageStages?.includes('turnaround')))root.append(el('p','studio-progress-recovery',allReplacementStagesSaved?(lifestyleOnly?'新生活照曾生成成功。':'两张新图曾生成成功。')+'重试会检查暂存结果，优先完成替换；如果结果已过期，或人物、生图配置已改变，会重新生成。':'新三视图曾生成成功。重试会检查暂存结果，有效时继续生成生活照；如果结果已过期，或人物、生图配置已改变，会重新生成。'));
    if(inImages){
      const steps=el('ol','studio-progress-steps studio-image-progress-steps');
      for(const [index,key,label]of [[1,'turnaround','三视图'],[2,'lifestyle','生活照']]){
        const status=studioImageStageState(d,key),isActive=['running','queued'].includes(status),done=status==='done';
        const item=el('li',`studio-progress-step is-${status}`);if(isActive)item.setAttribute('aria-current','step');
        add(item,el('span','studio-progress-step-index',done?'✓':String(index)),add(el('div'),el('strong','',label),el('span','',({running:'生成中',queued:'已排队',done:lifestyleOnly&&key==='turnaround'?'沿用现有三视图':replacing?(fault?'此前已生成':'已保存新图'):'已完成',failed:'待重试',waiting:key==='turnaround'?'等待生成':'等待三视图完成'})[status])));steps.append(item);
      }root.append(steps);
    }
    if(pending.length||failed.length){const history=el('div','studio-request-history');
      for(const s of d.supplements.filter(s=>['queued','applying','failed'].includes(s.status))){
        const row=el('div',`studio-supplement is-${s.status}`);add(row,el('strong','studio-supplement-top',({queued:'待处理',applying:'正在回复',failed:'未完成'})[s.status]),el('p','',s.instruction));
        if(s.error)row.append(el('p','studio-supplement-error',s.error));
        if(s.status!=='applying'){const actions=el('div','studio-supplement-actions');if(s.status==='failed')actions.append(button('重试补充',()=>retrySupplement(s.id)));actions.append(button('忽略这条',()=>dismissSupplement(s.id)));row.append(actions);}history.append(row);
      }root.append(history);
    }
    if(!running&&!failed.length){const actions=el('div','studio-progress-actions');
      if(inImages&&(!complete||replacing&&fault))actions.append(button(configured?(replacing?(allReplacementStagesSaved?'重试完成替换':lifestyleOnly?'重试生活照':'继续双图生成'):'生成人物图像'):'配置生图模型',configured?retryImage:configure));
      else if(review)actions.append(button('修改后再提交',()=>editText(latest)));
      else if(!inImages&&fault)actions.append(button('重试这一轮',retryText));
      if(actions.childElementCount)root.append(actions);
    }
    for(const b of root.querySelectorAll('button'))b.disabled=busy||composing;
  }
  return {element:root,update,tick};
}
