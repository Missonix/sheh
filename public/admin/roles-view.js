const node=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=String(text);return n;};
const add=(n,...children)=>{n.append(...children.flat().filter(Boolean));return n;};
const button=(label,action,cls='')=>{const n=node('button',`button ${cls}`,label);n.type='button';n.onclick=action;return n;};

export function createRolesView({openRole,createRole,controlRole}){
  const root=node('div','secondary-view roles-view');root.dataset.scrollKey='roles';
  const summary=node('p'),cards=node('div','roles-grid');
  add(root,add(node('header','section-heading'),add(node('div'),node('h1','','角色列表'),summary),button('创作新角色',createRole,'primary')),cards);
  let signature='';
  root.update=({instances=[],online=false,busy=false,action=null})=>{
    const next=JSON.stringify([instances.map(({id,name,provider,paused,sleeping,lastError})=>({id,name,provider,paused,sleeping,lastError})),online,busy,action]);if(next===signature)return;signature=next;
    summary.textContent=`${instances.length} 位角色 · ${instances.filter(i=>!i.paused).length} 位已启用 · ${instances.filter(i=>i.paused).length} 位已暂停`;
    cards.replaceChildren();
    if(!instances.length){cards.append(node('p','profile-note',online?'还没有角色，可以先创作一个人物。':'正在连接运行端，连接后会显示已有角色。'));return;}
    for(const role of instances){
      const duplicates=instances.filter(i=>i.name===role.name),name=duplicates.length>1?`${role.name}（${duplicates.findIndex(i=>i.id===role.id)+1}）`:role.name;
      const operating=action?.id===role.id;
      const status=role.paused?'已暂停':role.sleeping?'已启用 · 睡眠中':'已启用 · 清醒';
      const badge=node('span',`role-status ${role.paused?'is-paused':'is-enabled'}`,status);
      const toggle=button(operating?(action.method==='pause'?'正在暂停…':'正在启用…'):role.paused?'启用角色':'暂停角色',()=>controlRole(role.id,role.paused?'resume':'pause'),role.paused?'primary':'');
      toggle.disabled=busy||!online;toggle.setAttribute('aria-label',`${role.paused?'启用':'暂停'}${name}`);
      const actions=add(node('div','role-actions'),button('查看档案',()=>openRole(role.id,'profile')),button('当前情况',()=>openRole(role.id,'character')),toggle);
      const card=add(node('article','role-card'),add(node('header','role-card-heading'),node('span','avatar',Array.from(role.name||'人')[0]),add(node('div'),node('h2','',name),node('p','small-note',role.provider==='demo'?'离线演示角色':'实时角色'))),badge,
        node('p','small-note',role.paused?'活动已暂停，已有记忆与关系保留。':role.sleeping?'角色正在休息，按自身作息继续生活。':'角色已启用，按自身状态与安排继续生活。'));
      if(role.lastError)add(card,node('p','role-error','运行有待处理的问题'),button('查看运行诊断',()=>openRole(role.id,'diagnostics'),'quiet'));
      add(cards,add(card,actions));
    }
  };
  return root;
}
