const node=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=String(text);return n;};
const add=(parent,...children)=>{parent.append(...children.flat().filter(Boolean));return parent;};
const list=value=>Array.isArray(value)?value:[];
const paragraph=text=>text?node('p','profile-prose',text):null;
const section=(title,...content)=>add(node('section','profile-section'),node('h2','',title),...content);
const bullets=items=>add(node('ul','profile-list'),list(items).map(text=>node('li','',text)));
const facts=entries=>add(node('dl','profile-facts'),entries.filter(([,v])=>v!==undefined&&v!==null&&v!=='').map(([k,v])=>add(node('div'),node('dt','',k),node('dd','',v))));
const button=(text,action,cls='')=>{const n=node('button',`button ${cls}`,text);n.type='button';n.onclick=action;return n;};

/** Authored material only. Never combine a changed draft with an existing role. */
export function profileContent(profile,detail={}){
  const bundle=profile?.bundle;
  return {persona:bundle?.persona||profile?.persona||detail.persona||{},
    summary:bundle?.coreSummary||profile?.coreSummary||'',appearance:bundle?.appearance,
    life:bundle?.lifeProfile,cognition:bundle?.cognition||profile?.cognition||[],previews:bundle?.previews||[],
    draftId:profile?.draftId||detail.studio?.draftId,
    images:profile?.images||detail.studio?.images||{turnaround:detail.studio?.image},
    createdAt:profile?.createdAt,complete:!!bundle};
}

export function createCharacterProfileView({id,detail,request}){
  const root=node('div','secondary-view character-profile');root.dataset.scrollKey=`profile-${id}`;
  const header=add(node('header','section-heading'),add(node('div'),node('h1','','角色档案'),node('p','','人物形象、生活背景与相处方式。')));
  const content=node('div','profile-content');
  const dialog=node('dialog','studio-image-dialog');dialog.setAttribute('aria-labelledby','profile-image-title');
  const title=node('h2');title.id='profile-image-title';
  const image=node('img','studio-full-image'),viewport=add(node('div','studio-image-viewport'),image);
  const feedback=node('p','studio-image-feedback');feedback.setAttribute('role','status');
  const close=button('关闭',()=>dialog.close());
  const fit=button('原始尺寸',()=>{const zoom=viewport.classList.toggle('is-original');fit.textContent=zoom?'适应窗口':'原始尺寸';fit.setAttribute('aria-pressed',String(zoom));viewport.scrollTo(0,0);});
  const download=node('a','button','保存图片');
  add(dialog,add(node('header','studio-image-viewer-heading'),title,add(node('div','studio-image-viewer-actions'),fit,download,close)),viewport,feedback);
  image.onload=()=>{feedback.textContent=`${image.naturalWidth} × ${image.naturalHeight}`;};
  image.onerror=()=>{feedback.textContent='图片暂时未能加载，请关闭后重试。';};
  root.closePreview=()=>{if(dialog.open)dialog.close();};
  function picture(data,kind,label){
    const asset=data.images?.[kind],figure=node('figure',`profile-photo profile-photo-${kind}`);
    if(asset&&data.draftId){
      const url=`/api/studio/asset?${new URLSearchParams({id:data.draftId,asset:asset.assetId})}`;
      const img=node('img');img.alt=`${data.persona.name}的${label}`;img.src=url;img.decoding='async';
      const hint=node('span','studio-image-open-hint','查看大图');let failed=false;
      const open=button('',()=>{
        if(failed){img.src=url;hint.textContent='正在重新加载…';return;}
        title.textContent=`${data.persona.name} · ${label}`;image.alt=title.textContent;image.src=url;feedback.textContent='正在加载原图…';
        viewport.classList.remove('is-original');fit.textContent='原始尺寸';fit.setAttribute('aria-pressed','false');
        download.href=url;download.download=`${data.persona.name}-${label}.${asset.mime==='image/jpeg'?'jpg':asset.mime==='image/webp'?'webp':'png'}`;
        dialog.showModal();close.focus();
      });
      open.className='studio-image-open';open.setAttribute('aria-label',`查看${label}大图`);
      img.onerror=()=>{failed=true;open.classList.add('has-load-error');hint.textContent='图片未加载 · 点击重试';};
      img.onload=()=>{failed=false;open.classList.remove('has-load-error');hint.textContent='查看大图';};
      add(figure,add(open,img,hint));
    }else add(figure,add(node('div','profile-photo-empty'),node('span','',data.persona.name?.slice(0,1)||'人'),node('p','',`尚未保存${label}`)));
    return add(figure,node('figcaption','',label));
  }
  function render(profile){
    const data=profileContent(profile,detail),p=data.persona;
    const intro=add(node('div','profile-intro'),node('span','profile-eyebrow','人物资料'),node('h2','profile-name',p.name||'角色'),paragraph(p.identity),paragraph(data.summary),add(node('ul','profile-traits'),list(p.personality).map(t=>node('li','',t))));
    if(data.createdAt)add(intro,node('p','small-note',`创建于 ${new Date(data.createdAt).toLocaleString('zh-CN',{hour12:false})} · 创建时确认的资料`));
    content.replaceChildren(add(node('div','profile-hero'),picture(data,'lifestyle','生活照'),intro));
    if(!data.complete)content.append(node('p','profile-note',profile?'这位角色的早期档案未完整归档，以下展示已保留的人物设定和核心资料。':'这位角色未通过角色创作生成，以下展示已有的人物设定；缺失资料不会自动补写。'));
    content.append(section('人物形象',paragraph(data.appearance?.description),picture(data,'turnaround','人物三视图')));
    const life=data.life;
    if(life){
      const education=section('学校与学习经历');
      for(const e of list(life.education))add(education,add(node('article','profile-school'),node('h3','',e.school),facts([['所在地区',e.location],['就读时间',e.period],['学习方向',e.focus],['当前状态',e.status]]),paragraph(e.experience)));
      add(education,paragraph(life.educationNote));
      const r=life.residence||{},o=life.occupation||{},d=life.everyday||{};
      add(content,add(node('div','profile-grid'),education,
        section('居住与家庭',facts([['城市',r.city],['区 / 县',r.district],['街区 / 社区',r.neighborhood],['居住方式',r.arrangement],['同住的人',r.household]]),paragraph(r.dailyLife)),
        section('职业与当前生活',facts([['当前状态',o.status],['单位 / 团队',o.organization],['角色 / 职责',o.role],['活动地点',o.location],['时间安排',o.schedule]]),paragraph(o.details)),
        section('日常活动',facts([['生活节奏',d.routine],['通勤方式',d.commute],['经济情况',d.financialSituation]]),bullets(d.places))));
    }
    const style=p.intimacyStyle||{};
    add(content,add(node('div','profile-grid'),section('生活背景',paragraph(p.background)),section('怎样与人相处',paragraph(p.communicationStyle),facts([['如何靠近',style.approach],['表达喜欢',style.expression],['不确定时',style.uncertainty],['发生分歧',style.conflict],['修复关系',style.repair]])),section('重视的原则',bullets(p.values)),section('想做的事',bullets(p.desires))));
    if(data.cognition.length){const core=section('核心认知','');for(const t of data.cognition){const item=add(node('details','profile-topic'),node('summary','',t.title),paragraph(t.summary),paragraph(t.body));add(core,item);}content.append(core);}
    if(data.previews.length){const previews=section('创作时的相处预演',node('p','small-note','以下是人物创作时的表达样例，不是已经发生的共同经历。'));for(const p of data.previews)add(previews,add(node('details','profile-topic'),node('summary','',p.scenario),node('blockquote','profile-prose',p.reply),paragraph(p.action)));content.append(previews);}
  }
  async function load(){
    content.replaceChildren(node('p','small-note','正在读取角色档案…'));content.setAttribute('aria-busy','true');
    try{render(await request(`/api/studio/profile?${new URLSearchParams({id})}`));}
    catch(error){content.replaceChildren(add(node('div','profile-note'),node('p','',`档案未能加载：${error.message}`),button('重新加载',load)));}
    finally{content.setAttribute('aria-busy','false');}
  }
  add(root,header,content,dialog);void load();return root;
}
