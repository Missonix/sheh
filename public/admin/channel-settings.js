import {createGroupEditor} from './qq-groups.js';
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const add=(n,...children)=>{n.append(...children);return n;};
const button=(text,fn)=>{const n=el('button','button',text);n.type='button';n.onclick=fn;return n;};
const field=(label,input)=>add(el('label','studio-field'),el('span','',label),input);
const reviewStatuses=new Map([['pending','等待角色查看'],['reviewing','正在查看'],['completed','已完成'],['partial','部分完成']]);
const fieldStatuses=new Map([['considering','已有备选，等待比较'],['kept','保留'],['changed','已更换'],['deferred','稍后再看'],['sending','正在提交'],['unknown','结果待核对'],['failed','未完成']]);
function accountReview(review){
  const section=el('section','qq-profile-review');
  add(section,el('h4','','账号资料审视'),el('p','settings-caption',reviewStatuses.get(review.status)||'状态待核对'));
  if(review.note)section.append(el('p','settings-caption',review.note));
  for(const [key,label] of [['avatar','头像'],['nickname','昵称'],['signature','个性签名']]){
    const field=review.fields?.[key];
    if(!field)continue;
    const status=fieldStatuses.get(field.status)||'状态待核对';
    let value='';
    if(field.status==='changed'&&typeof field.value==='string')value=field.value||(key==='signature'?'已清空':'');
    const decision=[label,status,value].filter(Boolean).join(' · ');
    const row=el('div');
    row.append(el('strong','',decision));
    if(typeof field.proposal==='string' && (key==='avatar'||field.proposal!==field.value)){
      const idea=key==='avatar'?'原本想用的画面':key==='nickname'?'想过的昵称':'想过的签名';
      row.append(el('p','settings-caption',idea+' · '+(field.proposal||'留白')));
    }
    if(field.comparedWith && field.comparedWith!==field.proposal && field.comparedWith!==field.value){
      row.append(el('p','settings-caption','对照过的内容 · '+field.comparedWith));
    }
    for(const description of new Set([field.reason,field.note].filter(Boolean)))row.append(el('p','settings-caption',description));
    section.append(row);
  }
  return section;
}

export function createChannelSettings({getRuntime,request}){
  const root=el('section','settings-channels'),list=el('div','channel-connections'),editorHost=el('div','channel-group-editor');
  const heading=el('h2'), feedback=el('p','settings-feedback');
  feedback.setAttribute('role','status');
  const refreshButton=button('刷新状态',()=>void refresh());
  const form=el('form','channel-form'),fields=el('div','channel-fields'),formRole=el('p','settings-caption');
  const address=el('input','studio-input'),token=el('input','studio-input'),bot=el('input','studio-input'),peer=el('input','studio-input');
  const localAddress='http://127.0.0.1:3001';
  address.required=true;address.value=localAddress;
  token.type='password';token.autocomplete='off';token.placeholder='本机 OneBot HTTP 服务的访问令牌';
  bot.inputMode='numeric';bot.required=true;bot.pattern='[0-9]{5,20}';bot.placeholder='检查登录后自动填写';
  peer.inputMode='numeric';peer.pattern='[0-9]{5,20}';
  const privateMode=el('input');privateMode.type='checkbox';
  const modeControl=add(el('label','qq-private-mode'),privateMode,el('span','','同时接入私聊'));
  const peerField=field('私聊对象 QQ',peer);
  function updateMode(){peerField.hidden=!privateMode.checked;peer.required=privateMode.checked;if(!privateMode.checked)peer.value='';}
  privateMode.onchange=updateMode;updateMode();
  const probe=button('检查 QQ 登录',()=>void perform(async current=>{
    const result=await request('channels/probe',{baseUrl:address.value,accessToken:token.value});
    if(!current())return;
    bot.value=result.botId;feedback.textContent=`已登录 ${result.nickname}，QQ ${result.botId}。`;
  }));
  const submit=el('button','button primary','保存连接');submit.type='submit';
  add(fields,field('本机 OneBot 地址',address),field('访问令牌',token),field('角色 QQ',bot));
  add(form,el('h3','','接入角色 QQ'),formRole,fields,modeControl,peerField,
    el('p','settings-caption','默认仅接入群聊。已有私聊或终端聊天记录的角色可继续使用仅群聊模式。'),
    add(el('div','channel-actions'),probe,submit));
  add(root,add(el('div','settings-section-heading'),heading,refreshButton),list,editorHost,feedback,form);

  let selectedId=null,epoch=0,load=0,loaded=false,channel=null,active=false,busy=false,timer=null,signature='';
  function role(){
    const runtime=getRuntime()||{},detail=runtime.detail,id=runtime.selectedId??detail?.config?.id;
    if(!id||detail?.config?.id!==id)return {id,online:false};
    return {id,online:runtime.online,name:detail.persona?.name||id,paused:!!detail.status?.paused,
      capable:detail.qqGroupCapability?.available??(detail.config.provider==='openclaw'&&detail.config.clock==='real'),
      binding:detail.channel?.binding,profileReview:detail.channel?.profileReview,capability:detail.qqGroupCapability};
  }
  function resetScope(){
    epoch++;load++;busy=false;loaded=false;channel=null;signature='';
    editorHost.replaceChildren();list.replaceChildren();feedback.textContent='';token.value='';bot.value='';peer.value='';
    address.value=localAddress;privateMode.checked=false;updateMode();
  }
  function live(captured){return active&&epoch===captured&&role().id===selectedId&&role().online&&role().capable;}
  async function perform(fn){
    const captured=epoch;
    if(busy||!live(captured)||!loaded)return;
    busy=true;feedback.textContent='正在处理…';render();
    try{await fn(()=>live(captured));}catch(error){if(live(captured))feedback.textContent=error.message;}
    finally{if(epoch===captured){busy=false;render();}}
  }
  form.onsubmit=event=>{
    event.preventDefault();
    if(!form.reportValidity()||form.hidden||channel||role().binding)return;
    const data={instanceId:selectedId,baseUrl:address.value,accessToken:token.value,botId:bot.value,
      ...(privateMode.checked?{peerId:peer.value}:{})};
    void perform(async current=>{
      await request('channels/configure',data);
      if(!current())return;
      token.value='';feedback.textContent='连接已保存。可以管理要参与的群聊，启用连接后开始收发。';
      await refresh();
    });
  };
  function manageGroups(c){
    const captured=epoch;
    const current=()=>live(captured)&&channel?.id===c.id;
    const editor=createGroupEditor(c,(action,data)=>{
      if(!current()||data.id!==c.id)throw new Error('角色或连接已切换，请重新打开群聊设置。');
      return request(action,data);
    },async()=>{
      if(!current())return;
      editorHost.replaceChildren();feedback.textContent='群聊设置已保存。';await refresh();
    },()=>{if(current())editorHost.replaceChildren();});
    editorHost.replaceChildren(editor);editor.scrollIntoView({block:'nearest'});editor.querySelector('input')?.focus({preventScroll:true});
  }
  function connectionCard(c,state,online){
    const fresh=c.lastPollAt&&Date.now()-c.lastPollAt<Math.max((c.pollMs??2000)*3,30000),failure=c.processError||c.lastError;
    const status=!c.enabled?'连接已停用':failure?'连接异常':c.initialized&&c.running&&fresh?'收发在线':'正在连接';
    const card=el('article','channel-card'),badge=el('span','settings-badge',status);badge.dataset.configured=String(status==='收发在线');
    add(card,add(el('div','settings-section-heading'),el('h3','',`角色 QQ ${c.botId}`),badge),
      el('p','settings-caption',c.peerId?`群聊与私聊 · 私聊对象 QQ ${c.peerId}`:'仅群聊'),
      el('p','settings-caption',c.baseUrl));
    const received=c.inbound?.find(row=>row.status==='accepted')?.count??0,sent=c.outbound?.find(row=>row.status==='acknowledged')?.count??0;
    card.append(el('p','settings-caption',`已收取 ${received} 条 · 平台确认投递 ${sent} 条`));
    if(c.nextOutbound?.retryAt>Date.now())card.append(el('p','settings-feedback',`QQ 未受理私聊消息，${new Date(c.nextOutbound.retryAt).toLocaleTimeString('zh-CN')} 后重试。`));
    const groups=c.groupIds??[],listening=(c.groupRooms??[]).filter(g=>groups.includes(g.groupId)&&g.initialized&&!g.lastError).length;
    const summary=groups.length?`已配置参与 ${groups.length} 个群${status==='收发在线'?` · ${listening} 个已建立接收位置`:''}`:'尚未配置参与的群聊';
    card.append(el('p','settings-caption',summary));
    if(failure)card.append(el('p','settings-feedback',failure));
    if(state.paused)card.append(el('p','settings-caption','角色已暂停，恢复后才会处理消息。'));
    if(state.profileReview)card.append(accountReview(state.profileReview));
    const edit=button('管理群聊',()=>manageGroups(c));
    const toggle=button(c.enabled?'停用连接':'启用连接',()=>void perform(async current=>{
      if(channel?.id!==c.id)return;
      await request(c.enabled?'channels/stop':'channels/start',{id:c.id});
      if(current()){feedback.textContent=c.enabled?'连接已停用。':'连接已启动，正在确认收发状态。';await refresh();}
    }));
    edit.disabled=toggle.disabled=!online||busy;
    add(card,add(el('div','channel-actions'),edit,toggle));return card;
  }
  function render(){
    const state=role(),online=!!(state.online&&state.capable);
    heading.textContent=state.name?`${state.name}的 QQ 设置`:'QQ 设置';
    formRole.textContent=state.name?`连接角色 · ${state.name}（${state.id}）`:'';
    form.hidden=true;
    for(const control of form.querySelectorAll('input,button'))control.disabled=busy||!online||!loaded;
    refreshButton.disabled=busy||!active;
    const next=JSON.stringify([selectedId,state.online,state.capable,state.paused,state.capability,state.binding,state.profileReview,loaded,busy,channel,
      channel?.lastPollAt?Date.now()-channel.lastPollAt<Math.max((channel.pollMs??2000)*3,30000):false]);
    if(next!==signature){
      signature=next;list.replaceChildren();
      if(!state.online)list.append(el('p','channel-empty','等待当前角色的运行状态。'));
      else if(!state.capable)list.append(el('p','channel-empty','请选择使用真实时间运行的正式角色。'));
      else if(!loaded)list.append(el('p','channel-empty','正在读取这个角色的 QQ 连接。'));
      else if(channel)list.append(connectionCard(channel,state,online));
      else if(state.binding||state.capability?.binding&&state.capability.binding!=='unconnected'){
        list.append(el('p','channel-empty',`运行端已绑定角色 QQ${state.binding?.botId?' '+state.binding.botId:''}。本机尚未读取到该连接的管理配置。`));
      }else list.append(el('p','channel-empty','群聊能力已就绪，尚未接入角色 QQ。'));
    }
    form.hidden=!online||!loaded||!!channel||!!state.binding||Boolean(state.capability?.binding&&state.capability.binding!=='unconnected');
  }
  async function refresh(){
    clearTimeout(timer);
    if(!active)return;
    const captured=epoch,sequence=++load,id=selectedId;
    try{
      if(!id||!role().capable)return;
      const data=await request('channels');
      if(!active||captured!==epoch||sequence!==load||id!==role().id)return;
      channel=(data.channels||[]).find(c=>c.instanceId===id)??null;loaded=true;render();
    }catch(error){if(active&&captured===epoch&&sequence===load){loaded=false;channel=null;editorHost.replaceChildren();feedback.textContent=error.message;render();}}
    finally{if(active&&captured===epoch&&sequence===load)timer=setTimeout(refresh,3000);}
  }
  function updateRuntime(refreshOnChange=true){
    const id=role().id??null,changed=id!==selectedId;
    if(changed){resetScope();selectedId=id;}
    render();
    if(changed&&active&&refreshOnChange)void refresh();
  }
  root.updateRuntime=updateRuntime;
  root.onShow=()=>{active=true;updateRuntime(false);void refresh();};
  root.onHide=()=>{active=false;clearTimeout(timer);resetScope();render();};
  updateRuntime();return root;
}
