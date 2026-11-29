import { createImageSettingsDialog } from './studio-image-settings.js';
import { createStudioProgress, activeStudioJob, pendingSupplements, currentReplacementPending, needsTextRevision } from './studio-progress.js';
import { createStudioConversation } from './studio-conversation.js';
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);return n;};
const add=(n,...children)=>{n.append(...children.filter(Boolean));return n;};
const field=(label,input)=>add(el('label','studio-field'),el('span','',label),input);
const btn=(label,action,primary=false)=>{const n=el('button',`button${primary?' primary':''}`,label);n.type='button';n.onclick=action;return n;};
const time=value=>new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(value);

/** Stable composer DOM: polling must never interrupt typing or an IME composition. */
export function createStudioView({onPublished=()=>{}}={}){
  let current=null,token='',busy=false,signature='',listSignature='',jobSignature='',loading=false,firstLoad=true,selection=0,editRevision=null,inputAnchor=null,composing=false,publication=null,imageConfigured=null;
  const buffers=new Map(),submitted=new Map(),failedRequests=new Map();
  let listedDrafts=[],pendingAction=null,initialEditJob=null;
  const root=el('section','studio-page');
  const notice=el('p','studio-notice');notice.setAttribute('role','status');notice.setAttribute('aria-live','polite');
  const input=el('textarea','studio-composer-input');input.rows=2;input.maxLength=6000;input.setAttribute('aria-label','人物创作要求');
  const start=el('select','studio-input');for(const [value,label]of [['none','自然相识'],['liking','带着好感开始相处'],['online_partner','网恋伴侣 · 喜欢但还不熟悉']]){const option=el('option','',label);option.value=value;start.append(option);}
  const drafts=el('div','studio-draft-list'),preview=el('div','studio-preview'),jobs=el('div','studio-jobs');
  const title=el('h1','','新人物'),state=el('span','studio-draft-state','尚未保存'),composerLabel=el('span','studio-composer-label'),composerHint=el('span','studio-composer-hint'),publishStatus=el('p','small-note');
  const newDraft=btn('＋ 新建草稿',()=>{if(busy||composing)return;stash();++selection;current=null;editRevision=null;inputAnchor=null;signature='';restore();notice.textContent='';start.value='none';renderCurrent();input.focus();});
  const save=btn('保存草稿',()=>run(async()=>{await saveBrief();notice.textContent='草稿已保存，可以稍后继续生成。';await reload();}));save.classList.add('quiet');
  const generate=btn('生成人物',()=>run(async()=>{
    const text=input.value.trim(),wasGenerated=!!current?.bundle,hasConversation=!!current?.conversation?.length;
    const anchor=inputAnchor||activeStudioJob(current)?.id;
    const replacement=initialEditJob||(!anchor&&editableInitialJob()?.id);
    if(!replacement&&(anchor||pendingSupplements(current).length)){
      if(text.length>4000)throw new Error('每次补充最多 4000 字，可以分次发送。');
      const storageKey=`studio-supplement:${current.id}`;let cached;
      try{cached=JSON.parse(sessionStorage.getItem(storageKey)||'null');}catch{}
      const payload=cached?.instruction===text?cached:{id:current.id,revision:editRevision??current.revision,instruction:text,requestId:crypto.randomUUID(),...(anchor?{anchorJobId:anchor}:{})};
      try{sessionStorage.setItem(storageKey,JSON.stringify(payload));}catch{}
      const supplement=await api('supplement',payload);
      try{sessionStorage.removeItem(storageKey);}catch{}
      current.supplements=[...(current.supplements||[]).filter(s=>s.id!==supplement.id),supplement];
      input.value='';editRevision=null;inputAnchor=null;stash();resizeInput();
      notice.textContent=supplement.status==='applied'?'这条补充已应用。':supplement.status==='applying'?'补充已收到，正在应用。':'补充已收到并保存，将在当前请求结束后应用。';renderCurrent();await reload();return;
    }
    if((replacement||wasGenerated||hasConversation)&&editRevision!==null&&editRevision!==current.revision)throw new Error('人物已在别处更新。请先核对最新资料，再选择“基于最新版继续”。');
    if(!replacement&&!wasGenerated&&!hasConversation)await saveBrief();
    const job=await api('generate',{id:current.id,revision:current.revision,instruction:replacement||wasGenerated||hasConversation?text:'',...(replacement?{replaceInitialBriefFromJob:replacement}:{})});
    submitted.set(current.id,{jobId:job.id,text});input.value='';editRevision=null;inputAnchor=null;initialEditJob=null;stash();resizeInput();
    current.jobs=[job,...(current.jobs||[])];renderCurrent();await reload();
  }),true);
  const rebase=btn('基于最新版继续',()=>{editRevision=current?.revision??null;inputAnchor=null;initialEditJob=editableInitialJob()?.id??null;notice.textContent='输入已保留，将基于当前显示的人物资料继续调整。';stash();controls();});rebase.classList.add('quiet');
  const regenerate=btn('重新生成双图',()=>run(async()=>{await api('regenerate',{id:current.id,revision:current.revision});notice.textContent='正在重新生成双图，原图会保留到两张新图都完成后再替换。';await reload();}));
  regenerate.title='沿用原三视图的人物外貌，重新拍摄白色短袖与白色短裤三视图和自然生活照；两张新图都完成后再替换。';
  const regenerateLifestyle=btn('只重新生成生活照',()=>run(async()=>{await api('regenerate',{id:current.id,revision:current.revision,kind:'lifestyle'});notice.textContent='正在重新生成生活照，沿用现有三视图，原生活照会保留到新图完成后再替换。';await reload();}));
  regenerateLifestyle.title='沿用当前三视图确定的外貌，只调用一次生图来更新生活照。';
  const nextStep=btn('确认人物，下一步',()=>openAction('images'),true);
  const discard=btn('放弃草稿',()=>openAction('discard'));discard.classList.add('quiet','studio-discard');
  const backStep=btn('返回人物设定',()=>run(async()=>{
    current=await api('edit',{id:current.id,revision:current.revision});signature='';inputAnchor=null;editRevision=input.value.trim()?current.revision:null;stash();renderCurrent();canvas.scrollTop=0;input.focus();
    notice.textContent='已返回人物设定。可以继续对话，修改完成后重新确认进入生图。';
  }));
  const imageSettings=createImageSettingsDialog({request:api,onSaved:async settings=>{
    imageConfigured=settings.configured;notice.textContent='生图模型配置已保存。';
    await run(async()=>{
      await reload();
      notice.textContent='配置已保存。确认人物资料后，在图像步骤中开始生成。';
    });
  }});
  const settingsButton=btn('生图模型设置',()=>void imageSettings.open());
  const progress=createStudioProgress({
    configure:()=>{location.hash='settings';},
    editText:job=>{
      if(!input.value.trim())input.value=job.instruction||current.brief;
      if(editRevision===null)editRevision=current.revision;
      if(job.canReplaceInitialBrief)initialEditJob=job.id;
      inputAnchor=null;stash();resizeInput();controls();input.focus();
    },
    retryText:()=>{if(!input.value.trim())input.value=current?.jobs?.find(j=>j.kind==='generate')?.instruction||current?.brief||'';editRevision=current?.revision??null;resizeInput();controls();generate.click();},
    retryImage:()=>run(async()=>{if(input.value.trim())throw new Error('请先发送或清空下方的调整要求，再继续生成图片。');const previous=current?.jobs?.find(j=>j.kind==='image'),replacing=currentReplacementPending(current,previous),route=replacing?'regenerate':'image',lifestyleOnly=replacing&&previous?.instruction==='regenerate_lifestyle';await api(route,{id:current.id,revision:current.revision,...(lifestyleOnly?{kind:'lifestyle'}:{})});notice.textContent='图片任务已提交，请查看上方进度。';await reload();}),
    retrySupplement:id=>run(async()=>{await api('supplement/retry',{id:current.id,revision:current.revision,supplementId:id});notice.textContent='已重新排队应用这条补充。';await reload();}),
    dismissSupplement:id=>run(async()=>{await api('supplement/dismiss',{id:current.id,revision:current.revision,supplementId:id});notice.textContent='已忽略这条补充。';await reload();})
  });
  const dialog=el('dialog','studio-publish-dialog');dialog.setAttribute('aria-labelledby','studio-publish-title');
  const close=btn('取消创建，返回草稿',()=>dialog.close());
  const publish=btn('创建独立角色',()=>run(async()=>{
    const result=await api('publish',{id:publication.id,revision:publication.revision,relationshipStart:{kind:start.value}});
    dialog.close();notice.textContent=`${result.name||current.bundle.persona.name}已创建，${result.paused?'当前暂停。前往角色情况确认后，可恢复运行。':'当前正在运行。'}`;await reload();onPublished(result);
  }),true);
  const confirm=btn('确认创建角色',()=>{const existing=current?.publications?.find(p=>p.draftRevision===current.revision&&p.status==='published');if(existing){onPublished({id:existing.instanceId});return;}publication={id:current.id,revision:current.revision};dialogNotice.textContent='';dialog.showModal();controls();start.focus();},true);
  const dialogTitle=el('h2','','创建独立角色');dialogTitle.id='studio-publish-title';
  const dialogNotice=el('p','studio-notice');dialogNotice.setAttribute('role','status');
  add(dialog,dialogTitle,el('p','studio-dialog-description','从当前人物资料、三视图和生活照开始一段独立的相处。每个角色拥有自己的记忆与关系，创建后先保持暂停。'),field('关系起点',start),dialogNotice,add(el('div','studio-dialog-actions'),close,publish));
  const actionDialog=el('dialog','studio-publish-dialog');
  const actionTitle=el('h2'),actionText=el('p','studio-dialog-description'),actionError=el('p','studio-notice');
  actionTitle.id='studio-action-title';actionText.id='studio-action-description';actionError.setAttribute('role','status');
  actionDialog.setAttribute('aria-labelledby',actionTitle.id);actionDialog.setAttribute('aria-describedby',actionText.id);
  const keep=btn('继续编辑',()=>actionDialog.close()),proceed=btn('',()=>run(confirmAction),true);
  add(actionDialog,actionTitle,actionText,actionError,add(el('div','studio-dialog-actions'),keep,proceed));
  actionDialog.addEventListener('close',()=>{pendingAction=null;actionError.textContent='';});
  for(const modal of [actionDialog,dialog])modal.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
  const imageDialog=el('dialog','studio-image-dialog');imageDialog.setAttribute('aria-labelledby','studio-image-viewer-title');
  let previewedImage=null;
  const imageTitle=el('h2');imageTitle.id='studio-image-viewer-title';
  const imageDimensions=el('span','studio-image-dimensions'),fullImage=el('img','studio-full-image'),imageViewport=add(el('div','studio-image-viewport'),fullImage);
  const imageFeedback=el('p','studio-image-feedback');imageFeedback.setAttribute('role','status');
  const fitImage=btn('原始尺寸',()=>{const zoomed=imageViewport.classList.toggle('is-original');fitImage.textContent=zoomed?'适应窗口':'原始尺寸';fitImage.setAttribute('aria-pressed',String(zoomed));imageViewport.scrollTo(0,0);});
  const saveImage=el('a','button','保存图片'),closeImage=btn('关闭',()=>imageDialog.close());
  add(imageDialog,add(el('header','studio-image-viewer-heading'),add(el('div'),imageTitle,imageDimensions),add(el('div','studio-image-viewer-actions'),fitImage,saveImage,closeImage)),imageViewport,imageFeedback);
  fullImage.onload=()=>{imageDimensions.textContent=`${fullImage.naturalWidth} × ${fullImage.naturalHeight}`;imageFeedback.textContent='';fitImage.disabled=false;};
  fullImage.onerror=()=>{imageFeedback.textContent='图片暂时未能加载。关闭预览后重试即可，无需重新生成。';fitImage.disabled=true;};
  imageDialog.addEventListener('click',event=>{if(event.target===imageDialog){const bounds=imageDialog.getBoundingClientRect();if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)imageDialog.close();}});
  imageDialog.addEventListener('close',()=>{previewedImage=null;saveImage.removeAttribute('href');});
  function showImage(d,kind,asset,url){
    previewedImage={draftId:d.id,kind,assetId:asset.assetId};
    imageTitle.textContent=`${d.bundle.persona.name} · ${kind==='lifestyle'?'生活照':'人物三视图'}`;imageDimensions.textContent='正在加载原图…';imageFeedback.textContent='';
    imageViewport.classList.remove('is-original');fitImage.textContent='原始尺寸';fitImage.setAttribute('aria-pressed','false');fitImage.disabled=true;
    fullImage.alt=imageTitle.textContent;fullImage.src=url;saveImage.href=url;saveImage.download=`${d.bundle.persona.name}-${kind==='lifestyle'?'生活照':'三视图'}.${asset.mime==='image/jpeg'?'jpg':asset.mime==='image/webp'?'webp':'png'}`;
    imageDialog.showModal();imageViewport.scrollTo(0,0);closeImage.focus();
  }
  const composer=add(el('div','studio-composer'),add(el('div','studio-composer-top'),composerLabel,composerHint),input,add(el('div','studio-composer-footer'),el('span','studio-shortcut','⌘ / Ctrl + Enter 提交'),add(el('div','studio-actions'),rebase,save,generate)));
  const conversation=createStudioConversation();
  const detailArea=add(el('div','studio-editing-area'),preview,conversation.element);
  const canvas=add(el('div','studio-canvas'),progress.element,detailArea,publishStatus);canvas.setAttribute('data-scroll-key','studio-canvas');canvas.setAttribute('aria-label','人物详情');canvas.tabIndex=0;
  const firstStage=add(el('li','studio-flow-step'),el('span','','1'),el('strong','','对话完善人物'));
  const secondStage=add(el('li','studio-flow-step'),el('span','','2'),el('strong','','生成人物图像'));
  const stages=add(el('ol','studio-flow-stages'),firstStage,secondStage);stages.setAttribute('aria-label','角色创作步骤');
  const library=add(el('aside','studio-library'),add(el('div','studio-library-heading'),el('h2','','人物草稿'),newDraft),drafts);
  const work=add(el('div','studio-work'),add(el('header','studio-heading'),add(el('div','studio-heading-copy'),el('span','studio-eyebrow','角色创作'),add(el('div','studio-title-row'),title,state)),add(el('div','studio-heading-actions'),discard,settingsButton,backStep,nextStep,confirm)),stages,canvas,add(el('div','studio-compose-dock'),notice,jobs,composer));
  add(root,library,work,dialog,actionDialog,imageSettings.dialog,imageDialog);

  async function api(action,payload,draftId=current?.id){
    if(payload&&!token)token=(await api('session')).csrfToken;
    const url=action==='session'?'/api/session':`/api/studio${action==='list'?'':action==='get'?`/draft?id=${encodeURIComponent(draftId)}`:`/${action}`}`;
    const response=await fetch(url,{cache:'no-store',...(payload?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':token},body:JSON.stringify(payload)}:{}),signal:AbortSignal.timeout(30000)});
    const value=await response.json();if(!response.ok)throw Object.assign(new Error(value.error||'操作未完成，请稍后重试。'),{status:response.status});return value;
  }
  function publishProtected(draft){return draft?.publications?.some(item=>item.status==='prepared'||item.status==='published')??false;}
  function editableInitialJob(){const latest=current?.jobs?.[0];return latest?.canReplaceInitialBrief?latest:null;}
  function stash(){buffers.set(current?.id||'new',{value:input.value,revision:editRevision,anchor:inputAnchor,initialEditJob});}
  function imagesOf(draft){return draft?.images||{turnaround:draft?.image||null,lifestyle:null};}
  function completeImages(draft){const images=imagesOf(draft);return !!images.turnaround&&!!images.lifestyle;}
  function restore(){const buffer=buffers.get(current?.id||'new');input.value=buffer?.value??(current&&!current.bundle&&!current.conversation?.length&&!activeStudioJob(current)&&!pendingSupplements(current).length?current.brief:'');editRevision=buffer?.revision??null;inputAnchor=buffer?.anchor??null;initialEditJob=buffer?.initialEditJob??null;resizeInput();}
  function resizeInput(){input.style.height='auto';input.style.height=`${Math.min(144,Math.max(58,input.scrollHeight))}px`;}
  async function saveBrief(){
    const brief=input.value.trim();
    if(!current){current=await api('create',{brief});buffers.delete('new');}
    else if(current.brief!==brief)current=await api('update',{id:current.id,revision:editRevision??current.revision,brief});
    editRevision=null;stash();signature='';renderCurrent();
  }
  function controls(){
    const active=!!activeStudioJob(current)||pendingSupplements(current).length>0,hasBundle=!!current?.bundle,supplementMode=!initialEditJob&&(active||!!inputAnchor),inImages=current?.phase==='images',hasConversation=!!current?.conversation?.length;
    const revisingInitial=!!initialEditJob||!supplementMode&&!!editableInitialJob();
    const dirty=hasBundle||hasConversation?!!input.value.trim():!!current&&input.value.trim()!==current.brief;
    const initialEditChanged=!!initialEditJob&&initialEditJob!==editableInitialJob()?.id;
    const conflict=!supplementMode&&!!current&&!!input.value.trim()&&(initialEditChanged||editRevision!==null&&editRevision!==current.revision);
    input.readOnly=busy;
    newDraft.disabled=busy||composing;settingsButton.disabled=busy||composing;
    for(const b of drafts.querySelectorAll('button'))b.disabled=busy||composing;
    for(const b of preview.querySelectorAll('[data-complete-life-profile]'))b.disabled=busy||composing;
    save.hidden=hasBundle||hasConversation||active;save.disabled=busy||active||composing||conflict||!input.value.trim()||!!current&&!dirty;
    const imageJob=current?.jobs?.find(j=>j.kind==='image');
    if(notice.textContent==='正在重新生成双图，原图会保留到两张新图都完成后再替换。'&&!activeStudioJob(current)&&imageJob?.instruction==='regenerate')notice.textContent=imageJob.status==='succeeded'?'两张新图已完成并替换，可以查看效果。':'本次重新生成未完成，原双图已保留。';
    if(notice.textContent==='正在重新生成生活照，沿用现有三视图，原生活照会保留到新图完成后再替换。'&&!activeStudioJob(current)&&imageJob?.instruction==='regenerate_lifestyle')notice.textContent=imageJob.status==='succeeded'?'新生活照已完成并替换，三视图保持不变。':'本次生活照生成未完成，原图已保留。';
    if(notice.textContent==='图片任务已提交，请查看上方进度。'&&!activeStudioJob(current))notice.textContent=imageJob?.status==='succeeded'?'图片任务已完成，可以查看效果。':'图片任务未完成，已保存的图片保留，请查看上方进度。';
    if(current?.phase==='images'&&notice.textContent==='人物资料已确认，开始生成三视图和生活照。'&&!activeStudioJob(current))notice.textContent=completeImages(current)?'三视图和生活照已完成，查看后可以确认创建角色。':'图片尚未完成，请查看上方的任务状态。';
    generate.textContent=busy?'正在提交…':supplementMode?'发送补充':revisingInitial?'提交修改后的设定':hasConversation?'发送':'开始创作对话';
    generate.disabled=busy||composing||conflict||!input.value.trim();
    const unresolved=(current?.supplements||[]).some(s=>['queued','applying','failed'].includes(s.status));
    const replacementFailed=currentReplacementPending(current,imageJob)&&imageJob.status==='failed'&&!['supplement_pending','phase_changed'].includes(imageJob.errorCode);
    regenerate.hidden=!inImages||!completeImages(current)||imageConfigured===false||replacementFailed;regenerate.disabled=busy||active||dirty||unresolved||composing;
    regenerateLifestyle.hidden=regenerate.hidden;regenerateLifestyle.disabled=regenerate.disabled;
    nextStep.hidden=inImages;nextStep.disabled=busy||active||dirty||unresolved||composing||!hasBundle;nextStep.title=dirty?'请先发送或清空未提交的想法。':unresolved?'请先处理未完成的补充。':active?'请等待这一轮对话完成。':!hasBundle?'通过对话形成完整人物资料后，即可进入下一步。':'确认当前人物资料，进入图像生成步骤。';
    backStep.hidden=!inImages;backStep.disabled=busy||composing;
    confirm.textContent=current?.publications?.some(p=>p.draftRevision===current.revision&&p.status==='published')?'查看已创建角色':'确认创建角色';
    confirm.hidden=!inImages;confirm.disabled=!inImages||busy||active||dirty||unresolved||composing||!hasBundle||!completeImages(current);confirm.title=unresolved?'请先处理尚未应用的补充。':dirty?'请先应用调整，再创建角色。':hasBundle&&!completeImages(current)?'三视图和生活照生成完成后，即可确认创建。':'';
    const publicationChanged=publication&&(publication.id!==current?.id||publication.revision!==current?.revision);
    publish.disabled=confirm.disabled||publicationChanged;close.disabled=busy;
    discard.hidden=!current&&!input.value.trim();discard.disabled=busy||composing||publishProtected(current);
    discard.title=publishProtected(current)?'这份草稿已用于创建角色，将保留创建来源。':'放弃当前草稿';
    keep.disabled=busy;
    if(actionDialog.open&&pendingAction){
      const changed=pendingAction.id!==(current?.id??null)||pendingAction.revision!==(current?.revision??null);
      const protectedDraft=pendingAction.kind==='discard'&&publishProtected(current);
      const imageStepChanged=pendingAction.kind==='images'&&current?.phase==='images';
      proceed.disabled=busy||changed||protectedDraft||imageStepChanged||(pendingAction.kind==='images'&&nextStep.disabled);
      if(imageStepChanged)actionError.textContent='人物设定已确认。返回草稿即可查看图像步骤。';
      if(protectedDraft)actionError.textContent='这份草稿已用于创建角色，将保留创建来源。';
      if(changed)actionError.textContent='草稿已更新，请返回后核对最新内容。';
    }
    if(dialog.open&&publicationChanged)dialogNotice.textContent='人物资料已更新，请取消并重新查看，再确认创建。';
    rebase.hidden=!conflict;rebase.disabled=busy||active||composing;
    input.placeholder=supplementMode?'还想到什么？可以继续补充学校、住处、工作、性格或相处方式。':revisingInitial?'在这里编辑完整的人物设定。':hasConversation?'继续聊聊：回答助手的问题、讨论建议，或修改学校、住处、工作等细节。':'描述你想创造的人：生活在哪里、读过什么学校、做什么，以及性格与在意的事。';
    composerLabel.textContent=supplementMode?'继续补充想法':revisingInitial?'修改最初的人物设定':'和创作助手聊聊';
    composerHint.textContent=supplementMode?'补充会保存排队，当前回复结束后处理':conflict?'人物已更新，请核对后继续':revisingInitial?'提交时，用这段完整设定替换原设定':'先完善人物，确认后再生图';
    composer.hidden=inImages;conversation.element.hidden=inImages;detailArea.classList.toggle('is-image-step',inImages);root.dataset.phase=inImages?'images':'character';
    firstStage.setAttribute('aria-current',inImages?'false':'step');secondStage.setAttribute('aria-current',inImages?'step':'false');
    state.textContent=active?(inImages?'生图中':'对话进行中'):inImages?(completeImages(current)?'图像已完成':'图像待生成'):needsTextRevision(current?.jobs?.[0])?'本轮待修改':hasBundle?'人物待确认':hasConversation?'正在构思':current?'已保存草稿':'尚未保存';
    state.classList.toggle('is-generating',!!active);
    progress.update(current,{configured:imageConfigured,busy,composing});
    // Keep long/IME input in place, but reserve its actual size in the scrollable canvas.
    updateInset();
  }
  function updateInset(){const dock=root.querySelector('.studio-compose-dock');if(dock?.isConnected)work.style.setProperty('--studio-dock-height',`${dock.offsetHeight+24}px`);}
  async function run(fn){if(busy||composing)return;++selection;busy=true;notice.textContent='';dialogNotice.textContent='';controls();try{await fn();}catch(e){notice.textContent=e.message;if(dialog.open)dialogNotice.textContent=e.message;if(actionDialog.open)actionError.textContent=e.message;}finally{busy=false;controls();}}
  function openAction(kind){
    if(busy||composing||actionDialog.open||dialog.open)return;
    if(kind==='images'&&(!current||nextStep.disabled))return;
    if(kind==='discard'&&(publishProtected(current)||!current&&!input.value.trim()))return;
    pendingAction={kind,id:current?.id??null,revision:current?.revision??null};
    const name=current?.bundle?.persona?.name||current?.brief||input.value.trim();
    const target=name?'「'+name.slice(0,40)+(name.length>40?'…':'')+'」':'此草稿';
    if(kind==='discard'){
      actionTitle.textContent='放弃这份草稿？';keep.textContent='保留草稿';proceed.textContent='确认放弃';
      actionText.textContent=current?`${target} 将从人物草稿列表移除。`:`将清除尚未保存的想法 ${target}。`;
      if(current&&(activeStudioJob(current)||pendingSupplements(current).length))actionText.textContent+='本草稿正在处理的创作任务也将取消。';
    }else{
      actionTitle.textContent='确认人物设定？';keep.textContent='继续编辑';proceed.textContent=completeImages(current)?'查看人物图像':imageConfigured?'确认并生成图像':'确认，进入图像步骤';
      actionText.textContent=completeImages(current)?`继续查看 ${target} 已保存的三视图和生活照。`:
        imageConfigured?`确认后，将根据 ${target} 的当前资料生成人物三视图和生活照。`:`确认 ${target} 的资料后，可在下一步配置并生成人物图像。`;
    }
    proceed.classList.toggle('studio-destructive',kind==='discard');
    actionError.textContent='';actionDialog.showModal();controls();keep.focus();
  }
  function releaseDraft(id){
    if(id){
      submitted.delete(id);failedRequests.delete(id);
      try{sessionStorage.removeItem('studio-supplement:'+id);}catch{}
    }
    buffers.delete(id??'new');
    current=null;editRevision=null;inputAnchor=null;publication=null;firstLoad=false;start.value='none';signature='';
    if(actionDialog.open)actionDialog.close();
    if(dialog.open)dialog.close();
    restore();renderCurrent();
    showDraftList(listedDrafts.filter(d=>d.id!==id));
  }
  async function confirmAction(){
    const action=pendingAction;
    if(!action||action.id!==(current?.id??null)||action.revision!==(current?.revision??null))throw new Error('当前草稿已变更，请重新确认。');
    if(action.kind==='images'){
      if(current?.phase==='images')throw new Error('人物设定已确认，请返回草稿。');
      current=await api('confirm',{id:action.id,revision:action.revision});inputAnchor=null;editRevision=null;signature='';
      actionDialog.close();notice.textContent=activeStudioJob(current)?.kind==='image'?'人物资料已确认，开始生成三视图和生活照。':completeImages(current)?'人物资料已确认，已有图片已保留，请核对后创建角色。':imageConfigured?'人物资料已确认，可以开始生成图像。':'人物资料已确认，配置生图模型后即可生成图片。';
      renderCurrent();canvas.scrollTop=0;await reload();return;
    }
    if(publishProtected(current))throw new Error('这份草稿已用于创建角色，将保留创建来源。');
    if(action.id)await api('discard',{id:action.id,revision:action.revision});
    const position=listedDrafts.findIndex(d=>d.id===action.id);
    releaseDraft(action.id);
    notice.textContent='草稿已放弃。';
    try{
      const data=await api('list');showDraftList(data.drafts||[]);
      const next=listedDrafts[Math.max(0,Math.min(position,listedDrafts.length-1))];
      if(next){
        const draft=await api('get',undefined,next.id);
        current=draft;signature='';restore();renderCurrent();
      }
    }catch(error){notice.textContent='草稿已放弃。读取其他草稿时出错：'+error.message;}
    canvas.scrollTop=0;if(current?.phase==='images')canvas.focus();else input.focus();
  }
  async function choose(id){
    if(busy||composing||current?.id===id)return;stash();const ticket=++selection;busy=true;controls();
    try{const next=await api('get',undefined,id);if(ticket!==selection)return;current=next;signature='';restore();start.value='none';notice.textContent='';renderCurrent();canvas.scrollTop=0;}
    catch(e){notice.textContent=e.message;}finally{busy=false;controls();}
  }
  function section(heading,...nodes){return add(el('section','studio-detail-section'),el('h3','',heading),...nodes);}
  function list(items){const ul=el('ul','studio-detail-list');for(const text of items||[])ul.append(el('li','',text));return ul;}
  function profileFacts(entries){
    const facts=el('dl','studio-life-facts');
    for(const [label,value]of entries)if(typeof value==='string'&&value.trim())facts.append(add(el('div'),el('dt','',label),el('dd','',value)));
    return facts;
  }
  function requestLifeProfile(){
    if(busy||composing||!current||current.phase==='images')return;
    const request='请保留已经确定的人物设定，补全具体的生活档案：学校名称、所在城市、就读时间、专业或学习方向与重要经历；目前居住的城市、区和街区、居住方式及同住的人；职业或学业状态、具体单位和职责、工作地点与时间；日常活动地点、通勤和经济情况。没有工作或没有正规就学经历时按人物实际情况说明。未确定的细节请给出连贯的创作建议，让我可以继续调整。';
    if(!input.value.includes(request))input.value=input.value.trim()?`${input.value.trim()}\n\n${request}`:request;
    if(editRevision===null)editRevision=current.revision;
    if(!inputAnchor)inputAnchor=activeStudioJob(current)?.id||null;
    stash();resizeInput();controls();input.focus();
    notice.textContent='补全要求已放入输入框，可以修改后发送。';
  }
  function renderLifeProfile(d){
    const profile=d.bundle.lifeProfile;
    if(!profile){
      const note=add(el('section','studio-life-missing'),el('h3','','生活档案待细化'),el('p','','这份草稿已有背景概述，学校、居住区域和工作日常还没有单独整理。可以继续对话补全，已有设定会作为基础。'));
      if(d.phase!=='images'){const action=btn('补全生活档案',requestLifeProfile);action.dataset.completeLifeProfile='true';note.append(action);}
      else note.append(el('p','small-note','需要补充时，先返回人物设定。'));
      return note;
    }
    const area=el('div','studio-life-profile');area.setAttribute('aria-label','具体生活档案');
    const schooling=section('学校与学习经历');
    for(const item of profile.education||[]){
      const entry=add(el('article','studio-school-entry'),el('h4','studio-school-name',item.school),profileFacts([['所在地区',item.location],['就读时间',item.period],['学习方向',item.focus],['当前状态',item.status]]));
      if(item.experience)entry.append(add(el('details','studio-life-more'),el('summary','','这段经历留下了什么'),el('p','',item.experience)));
      schooling.append(entry);
    }
    if(profile.educationNote)schooling.append(el('p','studio-life-note',profile.educationNote));
    const residence=profile.residence||{},occupation=profile.occupation||{},everyday=profile.everyday||{};
    const home=section('现在住在哪里',profileFacts([['城市',residence.city],['区 / 县',residence.district],['街区 / 社区',residence.neighborhood],['居住方式',residence.arrangement],['同住的人',residence.household]]));
    if(residence.dailyLife)home.append(add(el('details','studio-life-more'),el('summary','','住处的日常'),el('p','',residence.dailyLife)));
    const work=section('职业与当前生活',profileFacts([['当前状态',occupation.status],['单位 / 团队',occupation.organization],['角色 / 职责',occupation.role],['活动地点',occupation.location],['时间安排',occupation.schedule]]));
    if(occupation.details)work.append(el('p','studio-life-note',occupation.details));
    const daily=section('日常活动范围',profileFacts([['生活节奏',everyday.routine],['通勤方式',everyday.commute],['经济情况',everyday.financialSituation]]));
    if(everyday.places?.length)daily.append(el('h4','','常去的地方'),list(everyday.places));
    return add(area,schooling,home,work,daily);
  }
  function picture(d,kind){
    const asset=imagesOf(d)[kind],label=kind==='lifestyle'?'生活照':'人物三视图',job=d.jobs?.find(j=>j.kind==='image');
    const active=job&&['queued','running'].includes(job.status);
    const replacementPending=currentReplacementPending(d,job)&&(job.instruction!=='regenerate_lifestyle'||kind==='lifestyle');
    const status=asset&&replacementPending?(active?'显示原图 · 新图生成中':'显示原图 · 新图尚未完成'):asset?'已自动生成':imageConfigured===false?'待配置生图模型':active?(job.imageStage===kind?'正在生成…':kind==='lifestyle'?'等待三视图完成':'等待生成…'):job?.status==='failed'?'生成未完成':'图片待补全';
    const visual=el('figure',`studio-visual studio-visual-${kind}`);
    if(asset){
      const url=`/api/studio/asset?id=${encodeURIComponent(d.id)}&asset=${encodeURIComponent(asset.assetId)}`,img=el('img',`studio-picture studio-picture-${kind}`),hint=el('span','studio-image-open-hint','查看大图');let failed=false;
      const open=btn('',()=>{if(failed){failed=false;hint.textContent='正在重新加载…';img.src=url;return;}showImage(d,kind,asset,url);});open.className='studio-image-open';open.setAttribute('aria-label',`查看${d.bundle.persona.name}的${label}大图`);
      img.decoding='async';img.alt=kind==='lifestyle'?`${d.bundle.persona.name}的生活照`:`${d.bundle.persona.name}的正面、侧面与背面三视图`;
      img.onerror=()=>{failed=true;open.classList.add('has-load-error');hint.textContent='图片未加载 · 点击重试加载';open.setAttribute('aria-label',`重新加载${label}，不会重新生成`);};
      img.onload=()=>{failed=false;open.classList.remove('has-load-error');hint.textContent='查看大图';open.setAttribute('aria-label',`查看${d.bundle.persona.name}的${label}大图`);};
      img.src=url;add(open,img,hint);visual.append(open);
    }
    else visual.append(add(el('div',`studio-image-placeholder studio-placeholder-${kind}`),el('span','studio-image-monogram',d.bundle.persona.name.slice(0,1)),el('span','',label),el('small','',kind==='lifestyle'?'同一个人，自然的生活片刻':'正面 · 侧面 · 背面')));
    visual.append(add(el('figcaption','studio-image-caption'),el('span','',label),el('span',`studio-image-status${active&&!asset?' is-generating':''}`,status)));return visual;
  }
  function renderDraft(d){
    const b=d?.bundle;preview.replaceChildren();
    if(!b){
      const empty=add(el('div','studio-empty'),el('div','studio-empty-emblem','人'),el('h2','','先认识这个人。'),el('p','','从生活、性格和在意的事说起。你可以多聊几轮，人物资料会在这里逐步成形。确认后再生成图像。'));
      if(d?.brief&&!d.conversation?.length)empty.append(add(el('div','studio-saved-brief'),el('span','studio-eyebrow','已保存的创作想法'),el('p','',d.brief)));
      preview.append(empty);return;
    }
    const inImages=d.phase==='images',visual=inImages?picture(d,'lifestyle'):null;
    const traits=el('div','studio-traits');for(const t of b.persona.personality||[])traits.append(el('span','studio-trait',t));
    const overview=add(el('div','studio-person-overview'),el('span','studio-eyebrow','人物档案'),el('h2','',b.persona.name),el('p','studio-identity',b.persona.identity),traits,el('p','studio-summary',b.coreSummary),section('形象说明',el('p','',b.appearance.description)));
    preview.append(add(el('div',`studio-hero${inImages?'':' is-text-profile'}`),visual,overview));
    if(inImages)preview.append(add(el('section','studio-image-pair'),picture(d,'turnaround'),add(el('div','studio-image-pair-note'),el('p','small-note',imageConfigured===false?'先在「设置 → 模型与服务」配置生图模型，再继续生成两张人物图片。':'白色短袖与白色短裤三视图用于确定外貌，生活照以它为参考选择日常衣着。点击图片可查看原图细节。满意三视图时，可只重新生成生活照；重新生成会调用生图服务，原图保留到新图完成。'),add(el('div','studio-image-regenerate-actions'),regenerateLifestyle,regenerate))));
    preview.append(renderLifeProfile(d));
    const style=b.persona.intimacyStyle,styleContent=el('dl','studio-style-list');
    for(const [key,label]of Object.entries({approach:'如何靠近',expression:'表达喜欢',uncertainty:'不确定时',conflict:'发生分歧',repair:'修复关系'}))if(style?.[key])styleContent.append(add(el('div'),el('dt','',label),el('dd','',style[key])));
    add(preview,add(el('div','studio-detail-grid'),section('生活与在意的事',el('p','',b.persona.background),el('h4','','想做的事'),list(b.persona.desires),el('h4','','重视的原则'),list(b.persona.values)),section('怎样与人相处',el('p','',b.persona.communicationStyle),styleContent)));
    const rehearsals=section('相处预演',el('p','small-note','这些创作样例帮助你判断人物是否鲜活，不会写成已经发生的经历。'));
    for(const p of b.previews||[]){const item=el('details','studio-rehearsal');add(item,el('summary','',p.scenario),el('blockquote','',p.reply),el('p','small-note',p.action));rehearsals.append(item);}preview.append(rehearsals);
    if(b.cognition?.length){const core=el('details','studio-core');core.append(el('summary','',`核心认知 · ${b.cognition.length} 个主题`));for(const topic of b.cognition)core.append(section(topic.title,el('p','',topic.summary),el('p','small-note',topic.body)));preview.append(core);}
  }
  function renderCurrent(){
    if(imageDialog.open&&previewedImage&&(current?.id!==previewedImage.draftId||imagesOf(current)[previewedImage.kind]?.assetId!==previewedImage.assetId)){
      imageDialog.close();saveImage.removeAttribute('href');previewedImage=null;notice.textContent='图片已更新，旧预览已关闭。点击当前图片查看或保存新图。';
    }
    title.textContent=current?.bundle?.persona.name||'新人物';
    conversation.update(current);
    if(notice.textContent.startsWith('补充已收到')&&!pendingSupplements(current).length)notice.textContent=(current?.supplements||[]).some(s=>s.status==='failed')?'有补充未能完成，要求已保留，请查看上方的重试提示。':'助手已处理你的补充，可以继续对话。';
    const imageJob=current?.jobs?.find(j=>j.kind==='image');
    if(imageJob?.status==='succeeded'&&completeImages(current)&&notice.textContent==='配置已保存，正在继续生成缺失的图片。')notice.textContent='三视图和生活照已生成，查看后即可确认创建。';
    const nextSig=JSON.stringify([current?.id,current?.revision,current?.phase,current?.images,current?.image,current?.jobs?.[0]?.status,imageJob?.status,imageJob?.imageStage,imageConfigured]);if(signature!==nextSig){signature=nextSig;renderDraft(current);}
    for(const b of drafts.querySelectorAll('[data-id]'))b.setAttribute('aria-pressed',String(b.dataset.id===current?.id));
    const pending=current&&submitted.get(current.id),job=pending&&current.jobs?.find(j=>j.id===pending.jobId);
    if(job&&!composing&&!['queued','running'].includes(job.status)){
      submitted.delete(current.id);
      if(job.status==='succeeded'){failedRequests.delete(current.id);editRevision=input.value.trim()?current.revision:null;notice.textContent=pendingSupplements(current).length?'这一轮已完成，正在继续处理补充。':'助手已回复，可以继续对话。';}
      else{failedRequests.set(current.id,pending.text);if(!input.value.trim())input.value=pending.text;editRevision=current.revision;notice.textContent=needsTextRevision(job)?'本轮要求已保留，可以修改后再提交。':'本次生成未完成，已保留上次提交的要求；可以查看并重新提交。';}
      stash();resizeInput();
    }
    const latest=current?.jobs?.[0],failed=current&&failedRequests.get(current.id),nextJobSig=JSON.stringify([current?.id,latest,failed]);
    if(jobSignature!==nextJobSig){
      jobSignature=nextJobSig;jobs.replaceChildren();
      if(failed)jobs.append(add(el('details','studio-failed-request'),el('summary','','查看上次提交的要求'),el('p','',failed)));
    }
    const published=(current?.publications||[]).filter(p=>p.status==='published');
    publishStatus.textContent=published.length?`已从这份人物资料创建 ${published.length} 个独立角色，草稿作为创建来源保留。`:
      publishProtected(current)?'这份草稿已用于提交角色创建，将保留创建来源。':'';
    publishStatus.hidden=!publishStatus.textContent;
    controls();
  }
  function showDraftList(items){
    listedDrafts=items;
    const ls=JSON.stringify(items);
    if(ls!==listSignature){listSignature=ls;drafts.replaceChildren();for(const d of items){const item=btn('',()=>void choose(d.id));item.classList.add('studio-draft');item.dataset.id=d.id;const label=d.pendingSupplementCount?'正在应用补充':d.activeJob?(d.activeJob.kind==='image'?'正在生成图片':'正在生成人物'):d.failedSupplementCount?'补充待处理':d.name?'人物草稿':'创作想法';add(item,el('span','studio-draft-name',d.name||d.brief?.slice(0,28)||'未命名人物'),el('small','',`${label} · ${time(d.updatedAt)}`));drafts.append(item);}if(!items.length)drafts.append(el('p','studio-library-empty','还没有草稿。\n在下方写下第一个人物的想法。'));}
  }
  async function reload(){
    if(loading)return;loading=true;const initialSelection=selection;
    try{
      const data=await api('list'),items=data.drafts||[];
      imageConfigured=data.status?.image?.configured??null;
      if(initialSelection!==selection)return;
      showDraftList(items);
      if(firstLoad){firstLoad=false;if(items.length&&!current&&!input.value&&!composing&&!busy&&selection===initialSelection)await choose(items[0].id);}
      if(current){
        const id=current.id,ticket=selection;
        let next;
        try{next=await api('get',undefined,id);}
        catch(error){
          if(current?.id!==id||ticket!==selection)return;
          if(error.status!==404)throw error;
          const unsent=!current.bundle&&!current.conversation?.length&&input.value===current.brief?'':input.value;
          releaseDraft(id);
          if(unsent&&!input.value){input.value=unsent;stash();resizeInput();}
          notice.textContent='原草稿已移除，已切换到新草稿。';return;
        }
        if(current?.id!==id||ticket!==selection)return;
        if(next.revision!==current.revision&&!submitted.has(id)&&!inputAnchor){
          if(!initialEditJob&&JSON.stringify(next.bundle)===JSON.stringify(current.bundle)&&editRevision===current.revision)editRevision=next.revision;
          else if(!composing&&editRevision===null&&!current.bundle&&input.value.trim()===current.brief){input.value=next.bundle?'':next.brief;resizeInput();}
          else if(!composing&&input.value.trim()&&editRevision===null)editRevision=current.revision;
        }
        current=next;renderCurrent();
      }
    }catch(e){notice.textContent=e.message;}finally{loading=false;controls();}
  }
  input.addEventListener('input',()=>{
    if(editRevision===null&&current)editRevision=current.revision;
    if(!initialEditJob&&!inputAnchor){
      inputAnchor=activeStudioJob(current)?.id||null;
      if(!inputAnchor)initialEditJob=editableInitialJob()?.id??null;
    }
    if(!input.value.trim())initialEditJob=null;
    stash();resizeInput();controls();
  });
  input.addEventListener('compositionstart',()=>{composing=true;if(editRevision===null&&current)editRevision=current.revision;controls();});
  input.addEventListener('compositionend',()=>{composing=false;stash();resizeInput();controls();});
  input.addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)&&!e.isComposing&&!composing){e.preventDefault();if(!generate.disabled)generate.click();}});
  if(typeof ResizeObserver!=='undefined'){const observer=new ResizeObserver(updateInset);observer.observe(root.querySelector('.studio-compose-dock'));}
  const timer=setInterval(()=>{if(root.isConnected&&!document.hidden&&!busy)void reload();},2500);timer.unref?.();
  const clock=setInterval(()=>{if(root.isConnected&&!document.hidden)progress.tick();},1000);clock.unref?.();
  renderCurrent();void reload();return root;
}
