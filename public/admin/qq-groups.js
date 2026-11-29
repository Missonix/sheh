function node(tag, text, className) {
  const item=document.createElement(tag);
  if(text!==undefined)item.textContent=text;
  if(className)item.className=className;
  return item;
}
function action(label,run){
  const button=node('button',label,'button');
  button.type='button';button.addEventListener('click',run);
  return button;
}
function field(label,control){
  const item=node('label',undefined,'studio-field');
  item.append(node('span',label),control);return item;
}

export function createGroupEditor(channel,request,onSaved,onClose){
  const root=node('section',undefined,'channel-card qq-group-editor');
  const title=node('h3','管理 QQ 群聊'), rooms=node('div'), message=node('p','','settings-feedback');
  const fields=node('fieldset');
  fields.style.display='contents';
  fields.setAttribute('aria-label','群聊设置');
  message.setAttribute('role','status');
  const selected=new Map((channel.groupIds??[]).map(id=>[id,{
    policy:channel.groupReplyPolicies?.[id]??'natural',inviter:channel.groupInviters?.[id]??''
  }]));
  const names=new Map();
  const input=node('input',undefined,'studio-input');
  input.inputMode='numeric';input.placeholder='输入群号';
  const picker=node('select',undefined,'studio-input');picker.setAttribute('aria-label','已加入的群');picker.hidden=true;
  function addGroup(id){
    if(!/^\d{5,20}$/.test(id)){message.textContent='请输入 5 至 20 位数字群号。';return;}
    if(selected.has(id)){message.textContent='这个群已经在列表中。';return;}
    if(selected.size>=100){message.textContent='每个角色最多接入 100 个群。';return;}
    selected.set(id,{policy:'natural',inviter:''});input.value='';message.textContent='';render();
  }
  const load=action('从已加入的群选择',async()=>{
    load.disabled=true;
    try{
      const {groups}=await request('channels/joined-groups',{id:channel.id});
      picker.replaceChildren(new Option('选择要接入的群',''));
      for(const group of groups){names.set(group.groupId,group.name);picker.add(new Option(group.name+' · '+group.groupId,group.groupId));}
      picker.hidden=!groups.length;message.textContent=groups.length?'':'这个 QQ 当前没有加入的群。';render();
    }catch(error){message.textContent=error.message;}
    finally{load.disabled=false;}
  });
  picker.onchange=()=>{if(picker.value)addGroup(picker.value);picker.value='';};
  function render(){
    rooms.replaceChildren();
    if(!selected.size){rooms.append(node('p','还没有接入群聊。','settings-caption'));return;}
    for(const [id,item] of selected){
      const row=node('div',undefined,'qq-group-row'),heading=node('div',undefined,'settings-section-heading');
      heading.append(node('strong',names.get(id)?names.get(id)+' · '+id:'群 '+id),action('移除',()=>{selected.delete(id);render();}));
      const mode=node('select',undefined,'studio-input');mode.add(new Option('按兴趣自然接话','natural'));mode.add(new Option('仅在被 @ 或被回复时参与','mentions'));
      mode.value=item.policy;mode.onchange=()=>{item.policy=mode.value;};
      const inviter=node('input',undefined,'studio-input');inviter.inputMode='numeric';inviter.placeholder='不知道可留空';inviter.value=item.inviter;
      inviter.oninput=()=>{item.inviter=inviter.value.trim();};
      const fields=node('div',undefined,'channel-fields');fields.append(field('群内发言方式',mode),field('邀请人的 QQ 号（选填）',inviter));row.append(heading,fields);
      const status=channel.groupRooms?.find(group=>group.groupId===id);
      if(status)row.append(node('p',status.lastError||(!status.initialized?'等待连接群聊':'已建立接收位置'+(status.historyCaptured?' · 首次读取 '+status.historyCaptured+' 条旧消息':'')),'settings-caption'));
      rooms.append(row);
    }
  }
  const save=action('保存群聊',async()=>{
    if([...selected.values()].some(g=>g.inviter&&(!/^\d{5,20}$/.test(g.inviter)||g.inviter===channel.botId))){
      message.textContent='邀请人请填写对方的 QQ 号，未知可留空。';return;
    }
    const host=root.parentNode;
    fields.disabled=true;
    message.textContent='正在保存群聊设置…';
    const policies={},inviters={};
    for(const [id,item] of selected){policies[id]=item.policy;if(item.inviter)inviters[id]=item.inviter;}
    try{
      await request('channels/groups',{id:channel.id,groupIds:[...selected.keys()],groupReplyPolicies:policies,groupInviters:inviters});
      if(root.parentNode===host)await onSaved();
    }catch(error){message.textContent=error.message;}
    finally{fields.disabled=false;}
  });
  const controls=node('div',undefined,'channel-actions');controls.append(action('取消',onClose),save);save.classList.add('primary');
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();addGroup(input.value.trim());}};
  const addControls=node('div',undefined,'qq-group-add');
  addControls.append(field('群号',input),action('添加',()=>addGroup(input.value.trim())),load,picker);
  fields.append(addControls,rooms,controls);
  root.append(title,node('p','选择角色已经加入的群。首次接入会阅读最近的聊天来认识群友，从新消息开始参与。','settings-caption'),fields,message);
  render();return root;
}
