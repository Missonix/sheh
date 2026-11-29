const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const add=(n,...children)=>{n.append(...children);return n;};

/** Keep the conversation and its scroll position independent from profile refreshes. */
export function createStudioConversation(){
  const element=el('aside','studio-conversation');element.setAttribute('aria-label','人物创作对话');
  const header=add(el('header','studio-conversation-heading'),el('h2','','创作对话'),el('p','','先聊清楚这个人，再生成形象。'));
  const log=el('div','studio-conversation-log');log.setAttribute('role','log');log.setAttribute('aria-live','polite');log.setAttribute('aria-label','创作对话记录');log.tabIndex=0;
  add(element,header,log);let signature='',draftId=null;
  function update(d){
    const rows=d?.conversation||[],next=JSON.stringify([d?.id,rows]);if(next===signature)return;
    const changedDraft=draftId!==d?.id,atBottom=log.scrollHeight-log.scrollTop-log.clientHeight<80,top=log.scrollTop;
    signature=next;draftId=d?.id;log.replaceChildren();
    if(!rows.length){log.append(add(el('div','studio-conversation-intro'),el('p','',d?.bundle?'继续完善这份人物':'从一个想法开始'),el('span','',d?.bundle?`已有的人物资料已保留。最初的想法：${d.brief}。可以继续讨论、调整，满意后确认进入下一步。`:'可以描述你想要的人物，也可以先讨论性格、经历或相处方式。人物资料会随对话逐渐完善。')));}
    for(const row of rows){
      const message=el('article',`studio-chat-message is-${row.role}`);message.dataset.messageId=row.id;
      const label=row.role==='user'?'你':'创作助手';
      const meta=add(el('div','studio-chat-meta'),el('strong','',label),el('time','',new Date(row.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})));
      if(row.attemptedModelRoutes?.length&&(row.role==='assistant'||row.status==='failed')){
        const route=el('span','',row.attemptedModelRoutes.at(-1));
        route.title='调用顺序：'+row.attemptedModelRoutes.join(' → ');meta.append(route);
      }
      add(message,meta,el('p','studio-chat-body',row.content));
      if(row.role==='user'&&row.status!=='applied')message.append(el('span',`studio-chat-state is-${row.status}`,({pending:'已收到 · 等待回复',failed:'本轮未完成 · 内容已保留',dismissed:'这条补充已忽略'})[row.status]||''));
      log.append(message);
    }
    if(changedDraft||atBottom)requestAnimationFrame(()=>{log.scrollTop=log.scrollHeight;});else log.scrollTop=top;
  }
  return {element,update};
}
