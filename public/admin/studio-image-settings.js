const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const add=(n,...children)=>{n.append(...children);return n;};
const field=(label,input)=>add(el('label','studio-field'),el('span','',label),input);
const button=(label,action,primary=false)=>{const b=el('button',`button${primary?' primary':''}`,label);b.type='button';b.onclick=action;return b;};

/** One stable form shared by the settings page and the character studio shortcut. */
export function createImageSettingsForm({request,onSaved=()=>{},onBusyChange=()=>{},onStateChange=()=>{}}){
  let busy=false,dirty=false,generation=0,loaded=false;
  const element=el('div','studio-image-settings-form');element.setAttribute('role','form');element.setAttribute('aria-label','生图模型配置');
  const model=el('input','studio-input');model.placeholder='填写服务提供的准确模型名称';model.autocomplete='off';model.maxLength=200;
  const base=el('input','studio-input');base.type='url';base.placeholder='https://api.example.com/v1';base.autocomplete='off';base.maxLength=2000;
  const key=el('input','studio-input');key.type='password';key.autocomplete='new-password';key.maxLength=8192;
  const keyNote=el('p','studio-field-help'),feedback=el('p','studio-settings-feedback');feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
  const verify=button('检查配置与连接',()=>work(async()=>{const result=await request('image-settings/verify',payload());feedback.textContent=result.message;feedback.dataset.state=result.verified===true&&result.modelAvailable!==false?'success':'warning';}));
  const save=button('保存配置',()=>work(async()=>{const result=await request('image-settings',payload());key.value='';dirty=false;describeKey(result);feedback.textContent='生图模型配置已保存，后续生成任务将使用这份配置。';feedback.dataset.state='success';await onSaved(result);} ),true);
  const reset=button('重新读取',()=>void load(true));reset.classList.add('quiet');
  add(element,field('模型名称',model),field('API 地址',base),field('API Key',key),keyNote,
    el('p','studio-settings-note','支持百炼 Qwen Image 3.0，以及兼容的文生图和参考图生图服务。检查和保存配置都不会生成图片；百炼仅检查配置格式，实际可用性需生成图片验证。人物资料经你确认后，新的生图任务使用这份配置。'),feedback,
    add(el('div','studio-settings-form-actions'),reset,add(el('div','studio-actions'),verify,save)));
  function payload(){return {modelId:model.value.trim(),baseUrl:base.value.trim(),...(key.value.trim()?{apiKey:key.value.trim()}:{})};}
  function describeKey(result){key.placeholder=result.apiKeyConfigured?'已配置，留空保留当前密钥':'输入此服务的 API Key';keyNote.textContent=result.apiKeyConfigured?'已保存的密钥不会回显；更换服务地址时需填写对应密钥。':'密钥只保存在本机，不会放入人物资料或角色上下文。';}
  function controls(){for(const input of [model,base,key])input.readOnly=busy;reset.disabled=busy;verify.disabled=save.disabled=busy||!model.value.trim()||!base.value.trim();save.textContent=busy?'请稍候…':'保存配置';onBusyChange(busy);onStateChange({busy,dirty,loaded});}
  async function work(fn){if(busy)return;busy=true;feedback.textContent='';feedback.dataset.state='';controls();try{await fn();}catch(error){feedback.textContent=error.message;feedback.dataset.state='error';}finally{busy=false;controls();}}
  async function load(force=false){
    if(busy||dirty&&!force)return;const ticket=++generation;busy=true;key.value='';feedback.textContent='';feedback.dataset.state='';if(!loaded)keyNote.textContent='正在读取配置…';controls();
    try{const result=await request('image-settings');if(ticket!==generation)return;model.value=result.modelId||'';base.value=result.baseUrl||'';dirty=false;loaded=true;describeKey(result);}
    catch(error){feedback.textContent=error.message;feedback.dataset.state='error';}
    finally{busy=false;controls();}
  }
  for(const input of [model,base,key])input.addEventListener('input',()=>{dirty=true;feedback.textContent='';controls();});
  function clearSecret(){key.value='';controls();}
  controls();return {element,load,clearSecret,focus:()=>model.focus(),isBusy:()=>busy};
}

/** Credentials stay in this dialog only and are never included in a draft or preview. */
export function createImageSettingsDialog({request,onSaved=()=>{}}){
  const dialog=el('dialog','studio-publish-dialog studio-model-dialog');dialog.setAttribute('aria-labelledby','studio-image-settings-title');
  const title=el('h2','','生图模型设置');title.id='studio-image-settings-title';
  const cancel=button('取消',()=>dialog.close());
  const form=createImageSettingsForm({request,onSaved:async result=>{dialog.close();await onSaved(result);},onBusyChange:busy=>{cancel.disabled=busy;}});
  add(dialog,title,el('p','studio-dialog-description','确认人物资料后，三视图和生活照使用同一个生图模型。生活照会参考三视图，请选择同时支持文生图和参考图生图的服务。'),form.element,add(el('div','studio-dialog-actions'),cancel));
  dialog.addEventListener('cancel',event=>{if(form.isBusy())event.preventDefault();});
  dialog.addEventListener('close',()=>form.clearSecret());
  async function open(){if(dialog.open)return;dialog.showModal();await form.load(true);if(dialog.open)form.focus();}
  return {dialog,open};
}
