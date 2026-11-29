/** Shared readable portrait; all content comes from source-checked runtime data. */
export const RELATIONSHIP_ASPECT = { familiarity: '了解与熟悉', benevolence: '对善意的判断', reliability: '履约与可靠', competence: '对能力的判断', expression_safety: '表达不同意见时的安心', appreciation: '欣赏与认同', closeness: '亲近与依恋', attraction: '吸引', unresolved: '尚未解开的分歧' };
export function counterpartPanel(detail,h) {
  const p=detail.counterpart||{}, plan=detail.connection;
  const facts=Array.isArray(p.facts)?p.facts:[], impressions=Array.isArray(p.impressions)?p.impressions:[];
  const card=h.card('对通信者的认识');
  h.add(card,h.paragraph('随实际交流逐渐形成。明确自述和主观印象分开，未知的部分不补全。','small-note'));
  if(plan)h.add(card,h.disclosure('现在想怎样靠近与了解',h.add(h.node('div'),h.paragraph(plan.wish),
    h.paragraph(plan.anticipation),
    h.definition([['想慢慢了解',(plan.wantToKnow||[]).join('；')||'暂时没有新的问题'],['想让对方了解自己',(plan.wantToShare||[]).join('；')||'暂时没有新的分享想法'],['下一次复想',plan.nextReviewAt?new Date(plan.nextReviewAt).toLocaleString('zh-CN'):'暂未安排']]),h.paragraph('复想是重新决定是否联系的机会，不是定时发送任务。','small-note')),'counterpart-connection'));
  for(const f of facts.slice(0,2))h.add(card,h.paragraph(`${f.origin||'对方自述'}：${f.content}`));
  if(impressions[0])h.add(card,h.paragraph(`目前的印象：${impressions[0].latest}`));
  const factList=h.node('div','readable-list');
  for(const [i,f]of facts.entries())h.add(factList,h.add(h.node('article','relationship-entry'),
    h.recordHeader(f.topic||'了解到的信息',`${f.origin||'对方自述'} · ${f.layer==='long'?'长期记忆':'近期记忆'}`,f.updatedAt||f.at),
    h.paragraph(f.content),h.add(h.node('div','record-actions'),...(f.sourceIds||[]).slice(0,3).map((id,j)=>h.source(id,`portrait-fact-${i}-${j}`,'查看交流依据')))));
  h.add(card,h.disclosure(`已了解到的信息 · ${facts.length}${p.omitted?'＋':''}`,facts.length?factList:h.paragraph('还没有留下稳定的信息；真实交流后才逐渐补充。','small-note'),'counterpart-facts'));
  const views=h.node('div','readable-list');
  for(const i of impressions)h.add(views,h.add(h.node('article','relationship-entry'),h.recordHeader(i.aspect||'相处印象','角色的理解 · 可修正',i.latestAt),h.paragraph(i.latest)));
  h.add(card,h.disclosure(`印象与感受 · ${impressions.length}`,impressions.length?views:h.paragraph('还没有形成值得保留的印象；关系预设不等于已经认识这个人。','small-note'),'counterpart-impressions'));
  const relationships=Array.isArray(p.relationships)?p.relationships:[];
  if(relationships.length){const feelings=h.node('div','readable-list');for(const r of relationships)h.add(feelings,h.add(h.node('article','relationship-entry'),
    h.recordHeader(RELATIONSHIP_ASPECT[r.aspect]||r.aspect,'在相处中形成的看法',r.at),h.paragraph(r.view),
    h.paragraph(r.reason,'small-note'),r.expectation?h.paragraph(`目前的期待：${r.expectation}`):null));
    h.add(card,h.disclosure(`相处中的信任与亲近 · ${relationships.length}`,feelings,'counterpart-relationships'));}
  if(Array.isArray(p.history)&&p.history.length){const history=h.node('div','readable-list');for(const i of p.history)h.add(history,h.add(h.node('article','relationship-entry'),h.recordHeader(i.aspect||'当时的认识',i.status==='reconsidered'?'后来已重新理解':'认识记录',i.at),h.paragraph(i.conclusion||i.text)));h.add(card,h.disclosure('认识如何变化',history,'counterpart-history'));}
  return card;
}

const entries=value=>Array.isArray(value)?value:[];
const nameFor=person=>entries(person.aliases).find(alias=>alias.kind==='nickname')?.name
  ||entries(person.aliases).find(alias=>alias.kind==='card')?.name||'昵称未记录';

export function hasQqPeople(detail){
  return detail?.channel?.binding?.channel==='qq'||entries(detail?.qqPeople?.people).length>0;
}

/** Administrative views read the per-person projection; model input is assembled separately. */
export function qqPeoplePreview(detail,h){
  if(!hasQqPeople(detail))return null;
  const people=entries(detail.qqPeople?.people), total=detail.qqPeople?.total??people.length;
  const card=h.card('认识的人');
  if(!people.length){
    h.add(card,h.paragraph(detail.qqPeople?'角色还没有读到 QQ 成员的消息。':'人员记录尚未读取。','small-note'));
    return card;
  }
  const list=h.node('div','qq-people-preview');
  for(const person of people.slice(0,3)){
    h.add(list,h.add(h.node('div','qq-person-line'),h.node('strong','',nameFor(person)),
      h.node('span','small-note',`QQ ${person.accountId}`)));
  }
  const open=h.node('a','reference-link',`查看人员与会话（${total} 人）`);
  open.href='#memories';
  open.addEventListener('click',()=>h.switchMemoryTab?.('people'));
  h.add(card,list,open);
  return card;
}

function personRoom(person,room,h){
  const inGroup=room.kind==='group';
  const title=inGroup?`群聊 · ${room.groupId}`:'私聊';
  const block=h.add(h.node('section','qq-person-room'),h.node('h4','',title),
    h.facts([`已见 ${room.messageCount} 条消息`,room.lastAt!=null?`最近记录 ${h.time(room.lastAt)}`:null]));
  const aliases=entries(person.aliases).filter(alias=>alias.scope===room.kind&&(!inGroup||alias.groupId===room.groupId));
  for(const [kind,label] of [['nickname','出现过的昵称'],['card','出现过的群名片']]){
    const names=aliases.filter(alias=>alias.kind===kind).map(alias=>alias.name);
    if(names.length)h.add(block,h.paragraph(`${label} · ${names.join('、')}`,'small-note'));
  }
  for(const opinion of entries(room.impressions)){
    const entry=h.add(h.node('article','qq-person-opinion'),h.recordHeader('角色当时的印象',null,opinion.at),h.paragraph(opinion.text));
    if(opinion.quote)h.add(entry,h.node('div','small-note','这位成员的原话'),h.node('blockquote','qq-person-quote',opinion.quote));
    else h.add(entry,h.paragraph('这条印象没有保存逐字引文。','small-note'));
    if(opinion.eventId)h.add(entry,h.disclosure('来源事件',h.node('code','qq-source-id',opinion.eventId),`qq-opinion-${person.personKey}-${opinion.eventId}`));
    h.add(block,entry);
  }
  return block;
}

export function qqPeoplePanel(detail,h,query=''){
  const people=entries(detail.qqPeople?.people), total=detail.qqPeople?.total??people.length;
  const card=h.card('已见过的 QQ 成员');
  if(!people.length){h.add(card,h.paragraph(detail.qqPeople?'角色还没有读到 QQ 成员的消息。':'人员记录尚未读取。','small-note'));return card;}
  const search=h.node('input','search-input');
  search.type='search';search.value=query;search.placeholder='搜索 QQ 号、昵称或群名片';
  search.setAttribute('aria-label',search.placeholder);search.dataset.focusKey='qq-people-search';
  h.bindSearchInput?.(search,value=>h.setMemoryQuery?.(value));
  h.add(card,search);
  const needle=query.trim().toLocaleLowerCase('zh-CN');
  const matches=people.filter(person=>[person.accountId,...entries(person.aliases).map(alias=>alias.name)]
    .some(value=>String(value).toLocaleLowerCase('zh-CN').includes(needle)));
  h.add(card,h.paragraph(total>people.length?`最近 ${people.length} 人中显示 ${matches.length} 人，共已见 ${total} 人。`:
    `显示 ${matches.length} 人，共已见 ${total} 人。`,'small-note'));
  if(!matches.length)h.add(card,h.paragraph('当前已载入的人员中没有匹配的记录。'));
  for(const person of matches){
    const rooms=entries(person.rooms);
    const body=h.node('div','qq-person-rooms');
    for(const room of rooms){
      const entry=personRoom(person,room,h);
      if(room.kind==='private'&&person.isPrivatePeer&&detail.channel?.binding?.peerId===person.accountId){
        const portrait=detail.counterpart;
        if([portrait?.facts,portrait?.impressions,portrait?.relationships].some(list=>entries(list).length)){
          h.add(entry,h.disclosure('私聊中的认识',counterpartPanel(detail,h),`qq-private-portrait-${person.personKey}`));
        }
      }
      h.add(body,entry);
    }
    for(const report of entries(person.privateIntroductions)){
      const section=h.add(h.node('section','qq-person-room'),h.node('h4','','邀请人的私聊转述'),
        h.facts([`介绍人 QQ ${report.reporterId}`,`涉及群 ${report.groupId}`,h.time(report.at)]),
        h.paragraph('这是介绍人的说法，尚未经本人证实。','small-note'),
        h.node('blockquote','qq-person-quote',report.quote),
        h.disclosure('私聊来源事件',h.node('code','qq-source-id',report.sourceEventId),`qq-intro-${person.personKey}-${report.sourceEventId}`));
      h.add(body,section);
    }
    const summary=`${nameFor(person)} · QQ ${person.accountId}${person.isPrivatePeer?' · 已绑定私聊':''}`;
    h.add(card,h.disclosure(summary,body,`qq-person-${person.personKey}`,matches.length===1));
  }
  return card;
}
