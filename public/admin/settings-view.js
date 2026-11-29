import { createImageSettingsForm } from './studio-image-settings.js';
import { createChannelSettings } from './channel-settings.js';

const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);return n;};
const add=(parent,...children)=>{parent.append(...children.filter(Boolean));return parent;};
const button=(label,action)=>{const b=el('button','button',label);b.type='button';b.onclick=action;return b;};
const toolNames={browse_topics:'浏览热点',plan_browsing:'调整浏览节奏',write_note:'写入笔记',read_note:'读取笔记',fetch_page:'读取网页',search_experiences:'检索经历',read_experience:'读取经历',check_notifications:'查看通知',read_messages:'读取消息正文',configure_notifications:'调整通知环境',search_bilibili:'搜索 B 站',read_bilibili:'读取视频资料',search_media:'查找图片与表情',save_media:'收藏图片与表情',send_media:'发送图片与表情',search_stickers:'搜索表情包',list_avatar_images:'查看头像相册',set_qq_avatar:'更换QQ头像'};

/** Global settings own their DOM. Runtime polling can update summaries, never form fields. */
export function createSettingsView({getRuntime=()=>({online:false,detail:null}),onClose=()=>{}}={}){
  let token='',summaryGeneration=0,runtimeSignature='',tab='models';
  const root=el('section','settings-page');
  const heading=add(el('header','settings-heading'),el('div',null));
  add(heading.firstChild,el('span','settings-eyebrow','工作台配置'),el('h1','','设置'),el('p','','管理模型服务，查看角色正在使用的工具与渠道。'));
  const nav=el('nav','settings-navigation');nav.setAttribute('aria-label','设置分类');
  heading.firstChild.querySelector('h1').id='settings-title';
  const closeButton=button('×',onClose);closeButton.className='settings-close';closeButton.setAttribute('aria-label','关闭设置');heading.append(closeButton);
  const modelsButton=button('模型与服务',()=>selectTab('models')),toolsButton=button('角色工具',()=>selectTab('tools')),channelsButton=button('聊天渠道',()=>selectTab('channels'));
  add(nav,modelsButton,toolsButton,channelsButton,el('p','settings-scope','模型与渠道在本机保存。关闭窗口后，已启用的服务继续运行。'));
  const body=el('div','settings-body');body.dataset.scrollKey='settings-body';
  const models=el('section','settings-models'),tools=el('section','settings-tools');
  const state=el('span','settings-badge','读取配置中'),editState=el('span','settings-edit-state'),summaryError=el('p','settings-feedback');summaryError.setAttribute('role','status');
  const creatorModel=el('strong','','读取中…'),roleModel=el('strong','','等待运行端'),roleLabel=el('span','','当前角色模型');
  const form=createImageSettingsForm({request,onSaved:async result=>{displayImageStatus(result);await refreshSummary();},onStateChange:({busy,dirty,loaded})=>{editState.textContent=busy?'正在处理…':dirty?'有未保存的更改':loaded?'已读取本机配置':'';}});
  const imageCard=add(el('section','settings-image-card'),add(el('div','settings-card-heading'),add(el('div'),el('h2','','生图模型'),el('p','','人物资料经你确认后，生成同一个人物的三视图和生活照。')),state));
  const usage=add(el('aside','settings-image-help'),el('h3','','这份配置会用在哪里'),el('p','settings-caption','先在创作人物中通过对话完善资料。确认人物后，再依次生成两张图片；讨论和修改草稿不会启动生图。'),add(el('div','settings-image-step'),el('span','settings-step-number','1'),add(el('div'),el('strong','','人物三视图'),el('p','','根据已确认的外貌，生成正面、侧面和背面。'))),add(el('div','settings-image-step'),el('span','settings-step-number','2'),add(el('div'),el('strong','','生活照'),el('p','','参考三视图生成生活场景，让两张图片保持同一人物。'))),el('p','settings-help-note','服务需要支持文生图与参考图生图。连接验证成功后，实际图片任务仍可能因接口能力或服务额度失败。'));
  add(imageCard,add(el('div','settings-image-layout'),add(el('div','settings-image-form'),form.element,editState),usage));
  const summary=add(el('section','settings-model-summary'),add(el('div','settings-section-heading'),el('h2','','其他模型'),button('刷新状态',()=>void refreshSummary())),el('p','settings-caption','以下为当前读取到的模型配置；本页暂不修改角色和人物创作的文本模型。'),add(el('div','settings-summary-grid'),add(el('div','settings-summary-item'),roleLabel,roleModel),add(el('div','settings-summary-item'),el('span','','人物创作模型'),creatorModel)),summaryError);
  add(models,imageCard,summary);
  const toolsTitle=el('h2','','当前角色的工具与渠道'),toolsNote=el('p','settings-caption'),toolList=el('div','settings-tool-list'),channelState=el('strong','','等待运行端'),channelNote=el('p','settings-caption');
  const diagnostics=el('a','button','查看运行诊断');diagnostics.href='#diagnostics';
  add(tools,add(el('div','settings-section-heading'),toolsTitle,diagnostics),toolsNote,add(el('section','settings-tools-section'),el('h3','','已启用工具'),toolList),add(el('section','settings-tools-section'),el('h3','','日常聊天渠道'),channelState,channelNote),el('p','settings-help-note','当前展示项目已有的工具授权与渠道绑定。插件安装、工具授权编辑和 QQ 账号绑定尚未提供后台表单，不会用开关模拟实际接入。'));
  tools.lastChild.textContent='这里展示角色当前的工具授权。插件安装和工具授权编辑尚未开放。';
  const channels=createChannelSettings({getRuntime,request});
  add(body,models,tools,channels);add(root,heading,add(el('div','settings-layout'),nav,body));

  async function request(action,payload){
    if(payload&&!token){const session=await fetch('/api/session',{cache:'no-store',signal:AbortSignal.timeout(10000)});if(!session.ok)throw new Error('无法取得操作凭证，请刷新页面后重试。');token=(await session.json()).csrfToken;}
    const route=action.startsWith('channels')?`/api/${action}`:action==='studio'?'/api/studio':`/api/studio/${action}`;
    const response=await fetch(route,{cache:'no-store',...(payload?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':token},body:JSON.stringify(payload)}:{}),signal:AbortSignal.timeout(30000)});
    const data=await response.json();if(!response.ok){if(response.status===403)token='';throw new Error(data.error||'设置请求未完成，请稍后重试。');}return data;
  }
  function displayImageStatus(value){state.textContent=value.configured?'已配置':'待配置';state.dataset.configured=String(!!value.configured);}
  const routeLabel=(primary,fallback)=>fallback?`主模型 ${primary} · 备用 ${fallback}`:primary;
  async function refreshSummary(){
    const generation=++summaryGeneration;summaryError.textContent='';
    try{const [settings,studio]=await Promise.all([request('image-settings'),request('studio')]);if(generation!==summaryGeneration)return;displayImageStatus(settings);const text=studio.status?.text;creatorModel.textContent=routeLabel(text?.modelRoute||text?.modelId||'未配置',text?.fallbackModelRoute);}
    catch(error){if(generation===summaryGeneration){summaryError.textContent=error.message;state.textContent='状态读取失败';delete state.dataset.configured;creatorModel.textContent='暂时无法读取';}}
    updateRuntime();
  }
  function updateRuntime(){
    channels.updateRuntime();
    const {online,detail}=getRuntime()||{},allowed=[...new Set([...(Array.isArray(detail?.config?.allowedTools)?detail.config.allowedTools:[]),...(Array.isArray(detail?.channel?.availableTools)?detail.channel.availableTools:[])])];
    const nextSignature=JSON.stringify([online,detail?.persona?.name,detail?.config?.id,detail?.model?.id,detail?.model?.fallback,allowed,!!detail?.channel?.binding,detail?.channel?.binding?.channel]);
    if(nextSignature===runtimeSignature)return;runtimeSignature=nextSignature;
    roleLabel.textContent=detail?.persona?.name?`${detail.persona.name} · 角色模型`:'当前角色模型';roleModel.textContent=online?routeLabel(detail?.model?.id||'尚未读取到配置',detail?.model?.fallback):'运行端未连接';
    toolsTitle.textContent=detail?.persona?.name?`${detail.persona.name}的工具与渠道`:'当前角色的工具与渠道';
    toolsNote.textContent=online?'来自当前角色的授权与已绑定渠道；启用工具不代表外部服务此刻一定可用。':'运行端未连接，当前无法读取角色的工具和渠道。生图模型仍可独立配置。';
    toolList.replaceChildren();
    if(online&&allowed.length)for(const name of allowed)toolList.append(el('span','settings-tool',toolNames[name]||name));
    else toolList.append(el('p','settings-caption',online?'当前角色没有已启用的工具记录。':'等待运行端连接。'));
    const channel=detail?.channel?.binding?.channel;
    channelState.textContent=!online?'暂时无法读取':channel==='qq'?'QQ 已绑定':channel?'已有渠道绑定':'尚未绑定日常聊天渠道';
    channelNote.textContent=online&&channel?'此状态表示已保存绑定。请在「聊天渠道」查看实际收发状态。':'在「聊天渠道」配置角色 QQ、私聊对象和参与的群聊。';
  }
  function selectTab(value){tab=value;models.hidden=tab!=='models';tools.hidden=tab!=='tools';channels.hidden=tab!=='channels';modelsButton.setAttribute('aria-current',tab==='models'?'page':'false');toolsButton.setAttribute('aria-current',tab==='tools'?'page':'false');channelsButton.setAttribute('aria-current',tab==='channels'?'page':'false');if(tab==='channels')channels.onShow();else channels.onHide();if(tab==='tools')updateRuntime();}
  root.updateRuntime=updateRuntime;
  root.openChannels=()=>selectTab('channels');
  root.clearSecrets=()=>{form.clearSecret();channels.onHide();};
  root.onShow=section=>{if(section==='channels'){selectTab('channels');return;}void form.load();void refreshSummary();if(tab==='channels')channels.onShow();};
  selectTab('models');updateRuntime();void form.load();void refreshSummary();return root;
}
