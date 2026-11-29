import { counterpartPanel, qqPeoplePreview, RELATIONSHIP_ASPECT } from './counterpart-view.js';
import { renderMemoryView } from './memory-view.js';
import { semanticPanel } from './semantic-view.js';
import { awarenessDescription, renderSleepPanel, sleepStageLabels } from './sleep-view.js';
import { renderCharacterContext, renderCharacterCallContext } from './context-view.js';
// Read-only views over the administrator snapshot. Mutations use the existing control API.
const STATUS = { attention_buffered:'已感知，继续活动', pending: '等待处理', running: '处理中', completed: '已完成', done: '已完成', succeeded: '已成功', failed: '失败', cancelled: '已取消', delivered: '已入箱', missed: '已错过', stale: '未提交', superseded: '已被修正', requested: '等待执行', unknown: '结果待确认', interrupted: '进程中断', active: '进行中', paused: '已暂停', abandoned: '已放下' };
const EVENT = { arrival: '初次相识', user_message: '用户输入', notification: '通知提示', wake: '角色思考', conversation: '交流续想', world: '历史世界事件', world_generation: '历史世界生成', narration: '事件叙事', perception: '关系判断', observation: '角色外部输入', life: '历史生活事件', reminder: '提醒投递', tool_result: '工具结果' };
const PURPOSE = { character: '角色模型', narrator: '事件叙事模型', perception: '关系判断模型', world: '历史世界模型', memory: '记忆整理' };
const TOOL = { browse_topics:'浏览热点',plan_browsing:'调整浏览节奏', write_note: '写入笔记', read_note: '读取笔记', fetch_page: '读取网页', search_experiences: '检索经历', read_experience: '读取经历', check_notifications: '查看通知', read_messages: '查看消息正文', configure_notifications: '调整通知环境',search_bilibili:'搜索B站',read_bilibili:'读取视频资料',search_media:'查找图片与表情',save_media:'收藏图片与表情',send_media:'发送图片与表情',search_stickers:'搜索表情包',list_avatar_images:'查看头像相册',set_qq_avatar:'更换QQ头像' };
const MEMORY = { user_fact: '用户事实', impression: '主观印象', experience: '生活经历' };
const NOVEL = { perception: '外部感知', psychology: '心理描写', speech: '语言输出', embodied: '动作', tool_request: '工具请求', tool_result: '工具结果', user_message: '用户输入', delivery: '角色消息', reminder: '提醒', dream: '梦境' };
const RELATIONSHIP_CONFIDENCE = { tentative: '暂时的判断', supported: '已有依据', established: '较稳定的认识' };
const RELATIONSHIP_BASIS = { experience: '新的经历', reflection: '重新理解', correction: '修正看法' };
const COMMON_GROUND = {shared:'已表达 · 未确认理解',acknowledged:'已明确回应 · 不代表同意',claimed:'对方自述 · 尚未证实',uncertain:'知情情况不确定'};
const THREAD_STATUS = {active:'正在处理',waiting:'等待信息',shelved:'暂时搁置',explained:'已有解释',resolved:'已解决',reopened:'重新出现',planned:'打算进行',attempting:'正在尝试',progressing:'已有进展',blocked:'遇到阻碍',completed:'已经完成',abandoned:'已经放下'};
const array = value => Array.isArray(value) ? value : [];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const hasText = value => typeof value === 'string' && value.trim().length > 0;
const text = value => value === null || value === undefined || value === '' ? '—' : String(value);

function helpers(ui) {
  const { node, add } = ui;
  const paragraph = (value, className = 'readable-copy') => hasText(value) ? node('p', className, value) : null;
  const heading = (title, subtitle) => add(node('header', 'section-heading'), node('h2', '', title), paragraph(subtitle, 'section-subtitle'));
  const card = (title, ...children) => add(node('section', 'detail-card'), node('h3', '', title), ...children);
  const facts = values => add(node('div', 'record-meta'), values.filter(value => value !== null && value !== undefined && value !== '').map(value => node('span', '', value)));
  const disclosure = (title, body, key, open = false) => {
    const result = node('details', 'record-disclosure');
    result.dataset.detailKey = key;
    result.open = open;
    const summary = node('summary', '', title);
    summary.dataset.focusKey = `details-${key}`;
    return add(result, summary, body);
  };
  const source = (id, key, label = '查看来源') => {
    if (!id) return null;
    if (id === 'owner') return node('span', 'small-note', '来源：管理员设定');
    const result = ui.button(label, `source-${key}-${id}`, () => ui.openSource?.(id), 'reference-link');
    result.title = `来源事件 ${id}`;
    return result;
  };
  const recordHeader = (title, status, at) => add(node('div', 'record-heading'), node('strong', '', title), status ? ui.badge(STATUS[status] || status, status) : null, at ? node('time', '', ui.time(at)) : null);
  const control = (label, method, target, key) => {
    const result = ui.button(ui.busy ? '操作中…' : label, key, () => ui.control(method, target), 'quiet');
    result.dataset.control = method;
    result.disabled = Boolean(ui.busy || !ui.online);
    return result;
  };
  return { ...ui, paragraph, heading, card, facts, disclosure, source, recordHeader, control };
}

function metric(ui, label, value, bipolar = false) {
  const { node, add } = ui;
  const row = node('div', 'metric-bar');
  const scale = node('div', 'metric-track');
  scale.setAttribute('role', 'meter');
  scale.setAttribute('aria-label', label);
  scale.setAttribute('aria-valuemin', bipolar ? '-1' : '0');
  scale.setAttribute('aria-valuemax', '1');
  if (finite(value)) scale.setAttribute('aria-valuenow', String(value));
  else scale.setAttribute('aria-valuetext', '尚无记录');
  const fill = node('span', 'metric-fill');
  fill.style.width = `${finite(value) ? Math.min(100, Math.max(0, (bipolar ? (value + 1) / 2 : value) * 100)) : 0}%`;
  add(scale, fill);
  return add(row, add(node('div', 'metric-label-row'), node('span', '', label), node('strong', 'metric-number', finite(value) ? value.toFixed(3) : '—')), scale);
}

const relationPart = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
const relationshipSlot = entry => JSON.stringify([relationPart(entry.subject), entry.aspect, relationPart(entry.domain)]);
const relationshipKey = entry => `relationship-history-${encodeURIComponent(relationshipSlot(entry))}`;

function relationshipHistoryRow(entry, h) {
  const { node, add } = h;
  const label = entry.available === false ? entry.current ? '当前存档 · 角色不可回想' : '旧看法 · 角色不可回想' : entry.current ? '当前看法' : '旧看法';
  const row = add(node('article', 'relationship-history-row'), h.recordHeader(`${entry.subject} · ${RELATIONSHIP_ASPECT[entry.aspect] || entry.aspect}`, label, entry.at),
    h.facts([hasText(entry.domain) ? `范围：${entry.domain}` : null, RELATIONSHIP_BASIS[entry.basis] || null, RELATIONSHIP_CONFIDENCE[entry.confidence] || null]));
  if (hasText(entry.previousView)) add(row, h.definition([['修订前', entry.previousView], ['这次看法', entry.view]]));
  else add(row, h.paragraph(entry.view));
  add(row, h.definition([['变化缘由', entry.reason], ...(hasText(entry.expectation) ? [['接下来期待', entry.expectation]] : [])]));
  if (entry.available === false) add(row, node('p', 'small-note', '仅供管理员审查，不能作为角色当前可回想的材料。'));
  return row;
}

function relationshipPanel(data, h) {
  if (!data) return null;
  const { node, add } = h, entries = array(data.entries), history = array(data.history);
  const card = h.card('关系与具体认识', entries.length || history.length ? node('p', 'section-subtitle', '分别看待不同的人与事情。同一对象可以值得欣赏，也有让角色保留意见的方面。') : null);
  card.className += ` relationship-panel${!entries.length&&!history.length?' relationship-empty':''}`;
  const groups = new Map();
  for (const entry of entries) { const subject = entry.subject || '尚未命名的对象'; if (!groups.has(subject)) groups.set(subject, []); groups.get(subject).push(entry); }
  for (const [subject, views] of groups) {
    const group = add(node('section', 'relationship-subject'), node('h4', '', subject));
    for (const entry of views) {
      const row = add(node('article', 'relationship-entry'), add(node('div', 'relationship-entry-heading'), node('strong', '', RELATIONSHIP_ASPECT[entry.aspect] || entry.aspect || '具体认识'),
        node('span', `relationship-confidence ${entry.confidence || ''}`, RELATIONSHIP_CONFIDENCE[entry.confidence] || '确信程度未记录')),
        hasText(entry.domain) ? node('p', 'relationship-domain', `范围：${entry.domain}`) : null,
        h.paragraph(entry.view, 'relationship-view'),
        h.definition([['为什么这样想', entry.reason], ...(hasText(entry.limits) ? [['还不确定的部分', entry.limits]] : []), ...(hasText(entry.expectation) ? [['接下来期待', entry.expectation]] : [])]),
        h.facts([RELATIONSHIP_BASIS[entry.basis] || null, finite(entry.at) ? `最近变化 ${h.time(entry.at)}` : null]));
      const overview=entry.evidenceOverview;
      if(overview){
        const body=node('div','relationship-history');body.dataset.scrollKey=`relationship-evidence-${relationshipSlot(entry)}`;
        for(const [label,items] of [['支持这份看法的经历',overview.supporting],['需要一起考虑的反例',overview.counterexamples]]){
          add(body,node('h4','subheading',label));
          for(const item of array(items))add(body,add(node('article','record-row'),h.facts([{their_words:'听到或收到的说法，非独立证明',observed:'实际感知的经历',my_interpretation:'自己的表达或理解，非对方新反馈'}[item.kind]||'经历',finite(item.at)?h.time(item.at):null,item.excerpt?'仅展示片段':null]),h.paragraph(item.text)));
          if(!array(items).length)add(body,node('p','small-note','本次未展开对应经历；不等于不存在。'));
        }
        if(overview.omitted>0)add(body,node('p','small-note',`另有 ${overview.omitted} 段依据未展开。`));
        add(row,h.disclosure('查看依据与反例',body,`relationship-evidence-${relationshipSlot(entry)}`));
      }
      const matching = history.filter(item => relationshipSlot(item) === relationshipSlot(entry)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || (b.seq ?? 0) - (a.seq ?? 0));
      if (matching.length) {
        const body = add(node('div', 'relationship-history'), matching.map(item => relationshipHistoryRow(item, h)));
        body.dataset.scrollKey = relationshipKey(entry);
        add(row, h.disclosure(`查看变化记录 · ${matching.length} 条`, body, relationshipKey(entry)));
      }
      add(group, row);
    }
    add(card, group);
  }
  if (!entries.length) add(card, node('p', 'small-note', history.length ? '当前没有进入自动回想的具体关系认识。历史记录仍可供管理员审查。' : '尚无具体关系记录。角色形成新的认识后，会在这里按对象与方面呈现。'));
  if (finite(data.omitted) && data.omitted > 0) add(card, node('p', 'small-note', `当前展示 ${entries.length} 项具体认识，另有 ${data.omitted} 项未包含在本次概览中。`));
  const shown = new Set(entries.map(relationshipSlot)), remaining = history.filter(item => !shown.has(relationshipSlot(item)));
  if (remaining.length) {
    const body = add(node('div', 'relationship-history'), remaining.map(item => relationshipHistoryRow(item, h)));
    body.dataset.scrollKey = 'relationship-other-history';
    add(card, h.disclosure(`查看其他关系记录 · ${remaining.length} 条`, body, 'relationship-other-history'));
  }
  return card;
}

const continuitySlot=(entry,type)=>JSON.stringify(type==='ground'?[relationPart(entry.subject),relationPart(entry.topic)]:[entry.kind,relationPart(entry.relatedSubject),relationPart(entry.topic)]);
function continuityRow(entry,h,type,history=false){
  const {node,add}=h,isGround=type==='ground',label=isGround?COMMON_GROUND[entry.status]:THREAD_STATUS[entry.status];
  const row=add(node('article','continuity-entry'),h.recordHeader(entry.topic,label||'尚未记录',entry.at),
    h.facts([isGround?`对象：${entry.subject}`:hasText(entry.relatedSubject)?`相关的人：${entry.relatedSubject}`:null,
      history?entry.available===false?'仅供审查 · 角色不可回想':entry.current?'当前记录':'历史记录':null]));
  if(isGround){
    if(hasText(entry.previousFact))add(row,h.definition([['此前的认识',entry.previousFact]]));
    add(row,h.paragraph(entry.fact),h.definition([['判断依据',entry.reason]]));
  }else add(row,h.definition([['在意的缘由',entry.why],...(hasText(entry.currentChoice)?[['现在的选择',entry.currentChoice]]:[]),
    ...(hasText(entry.lastOutcome)?[['实际进展或结果',entry.lastOutcome]]:[]),...(hasText(entry.nextCondition)?[['再次关注的条件',entry.nextCondition]]:[]),
    ...(history&&entry.previousStatus?[['此前状态',THREAD_STATUS[entry.previousStatus]||entry.previousStatus]]:[])]));
  if(history&&entry.available===false)add(row,node('p','small-note','来源已不可用，这段历史不会重新作为角色当前认识。'));
  return row;
}
function continuityPanel(data,h,type){
  if(!data)return null;
  const {node,add}=h,isGround=type==='ground',entries=array(data.entries).filter(item=>isGround||item.kind===type),history=array(data.history).filter(item=>isGround||item.kind===type);
  const title=isGround?'共同背景':type==='activity'?'活动的进展':'仍然挂心的事';
  const subtitle=isGround?'分别记录说过什么、对方实际回应什么，以及仍不知道的部分。投递、阅读、理解与同意分别看待。':type==='activity'?'打算、尝试与实际结果分别记录；放下或中断以后，可以从真实进展继续。':'情绪平复不会自动解决问题。角色可以等待信息、暂时搁置，也可以在有新线索时重新关注。';
  const card=h.card(title,node('p','section-subtitle',subtitle));card.className+=' continuity-panel';
  for(const entry of entries){
    const slot=continuitySlot(entry,type),row=continuityRow(entry,h,type),matching=history.filter(item=>continuitySlot(item,type)===slot);
    if(matching.length){const key=`continuity-${type}-${encodeURIComponent(slot)}`,body=add(node('div','continuity-history'),matching.map(item=>continuityRow(item,h,type,true)));body.dataset.scrollKey=key;add(row,h.disclosure(`查看变化记录 · ${matching.length} 条`,body,key));}
    add(card,row);
  }
  if(!entries.length)add(card,node('p','small-note',history.length?'本次没有可自动回想的当前记录，已有历史可展开审查。':'尚未形成相关记录。'));
  const shown=new Set(entries.map(item=>continuitySlot(item,type))),other=history.filter(item=>!shown.has(continuitySlot(item,type)));
  if(other.length){const key=`continuity-${type}-other`,body=add(node('div','continuity-history'),other.map(item=>continuityRow(item,h,type,true)));body.dataset.scrollKey=key;add(card,h.disclosure(`查看其他历史 · ${other.length} 条`,body,key));}
  if(data.omitted>0)add(card,node('p','small-note',isGround?`另有 ${data.omitted} 项共同背景未包含在本次概览。`:`活动与挂心事项合计另有 ${data.omitted} 项未包含在本次概览。`));
  return card;
}

function affectEpisode(entry, h) {
  const { node, add } = h;
  const knownOrigin = finite(entry.occurredAt) && entry.occurrenceEstimated !== true;
  const timeline = [['起因发生', knownOrigin ? h.time(entry.occurredAt) : '确切时间未记录'],
    ...(!knownOrigin && finite(entry.occurredAt) ? [['已有记录', h.time(entry.occurredAt)]] : []),
    ['最近变化', finite(entry.updatedAt) ? h.time(entry.updatedAt) : '尚未记录']];
  return add(node('article', 'affect-entry'), node('h4', 'subheading', `${entry.label} · ${entry.target}`), h.paragraph(entry.feeling), metric(h, '强度', entry.intensity),
    h.definition([['在意的事', entry.topic], ['缘由', entry.cause], ['这次变化', entry.reason]]),
    add(node('div', 'affect-timing'), h.definition(timeline)));
}

function conversationPanel(detail, h) {
  const data=detail.conversation;if(!data)return null;
  const {node,add}=h,e=data.current;
  const labels={continue:'还有待完成的表达',wait_user:'等待用户',wait_event:'等待实际事件',finish:'已结束',interrupted:'新输入已打断',deferred:'待续，需要重新判断',cleared:'工作区已清除'};
  const card=h.card('连续交流',h.paragraph('仅调整角色心理输出预算；输入窗口和记忆检索保持原有机制。','small-note'));
  add(card,h.definition([['机制',data.enabled?'已开启':'已关闭'],['当前交流',e?labels[e.status]||e.status:'暂无'],['已完成步骤',e?.step??0],['自动续想工作预算',`${data.maxAutomaticSteps} 步`],['下次续想',e?.nextAt?h.time(e.nextAt):'未安排']]));
  if(e?.focus)add(card,h.paragraph(e.focus));
  if(e?.openPoints?.length)add(card,h.disclosure('尚未完成的内容',h.paragraph(e.openPoints.join('\n')),`conversation-points-${e.id}`));
  if(e?.draft)add(card,h.disclosure('未发送草稿',h.paragraph(e.draft),`conversation-draft-${e.id}`));
  const last=data.steps?.[0];if(last?.reflection){const r=last.reflection;add(card,h.facts([`最近心理输出 ${r.actualCharacters} 字符`,`软目标 ${r.targetCharacters} 字符`,r.exceeded?'超过软目标，完整保留输出':null,'角色心理描写，不是底层模型隐藏推理']));}
  if(data.pending?.some(t=>t.error))add(card,h.paragraph(data.pending.find(t=>t.error).error,'inline-error'));
  add(card,add(node('div','record-actions'),h.control(data.enabled?'关闭连续交流':'启用连续交流',data.enabled?'conversation_disable':'conversation_enable',undefined,'conversation-toggle'),data.enabled&&e?.status==='deferred'?h.control('重新考虑待续内容','conversation_resume',undefined,'conversation-resume'):null));
  return card;
}

function reminderCard(reminder, detail, h, compact = false) {
  const { node, add } = h;
  const pending = reminder.status === 'pending';
  const overdue = pending && finite(detail.status?.now) && detail.status.now > reminder.dueAt;
  const label = pending && detail.status?.paused ? '等待恢复后投递' : overdue ? '已到期，等待投递' : STATUS[reminder.status] || reminder.status;
  const article = add(node('article', 'record-row reminder-row'), add(node('div', 'record-heading'), node('strong', '', pending ? `提醒时间 ${h.time(reminder.dueAt)}` : h.time(reminder.dueAt)), h.badge(label, overdue ? 'warning' : reminder.status)));
  add(article, h.paragraph(reminder.deliveryText), reminder.blockedReason ? h.paragraph(reminder.blockedReason, 'small-note') : null);
  if (!compact) {
    if (reminder.requestText && reminder.requestText !== reminder.deliveryText) add(article, h.disclosure('用户原始请求', h.paragraph(reminder.requestText), `reminder-request-${reminder.id}`));
    const reason = { cancelled: '这条提醒已取消', delivery_window_elapsed: '已超过角色设置的有效投递时间', legacy_request_elapsed: '过期历史请求，仅保留审计记录', accepted_after_due: '决定提交时已超过约定时间' }[reminder.reason] || reminder.reason;
    add(article, h.facts([reminder.deliveredAt ? `入箱 ${h.time(reminder.deliveredAt)}` : null, reminder.status === 'delivered' ? reminder.displayed ? '终端已显示' : '等待终端显示' : null, pending ? reminder.expiresAt === null ? '未设截止时间' : `截止 ${h.time(reminder.expiresAt)}` : null]), h.paragraph(reason, 'small-note'));
  }
  add(article, add(node('div', 'record-actions'), h.source(reminder.sourceEventId, `reminder-${reminder.id}`), pending ? h.control('取消提醒', 'reminder_cancel', { reminderId: reminder.id }, `reminder-cancel-${reminder.id}`) : null));
  return article;
}

/** The dashboard describes saved evidence. It never infers a new thought from a live clock. */
export function characterOverview(detail) {
  const entries = array(detail.narrative?.entries);
  const thought = entries.filter(entry => entry.kind === 'psychology').sort((a,b) => b.seq-a.seq)[0];
  const at = thought?.at ?? detail.narrative?.mind?.updatedAt;
  const now = detail.status?.now;
  return { thought, at, ageHours: finite(now) && finite(at) && now >= at ? (now-at)/3_600_000 : null,
    fields: Object.fromEntries(['focus','intentions','location'].map(key => [key, detail.sceneTime?.mind?.[key] || {status:'unknown',originalAt:null}])) };
}

function overviewMetric(h, label, value) {
  const {node,add}=h, row=node('div','overview-metric');
  const track=node('span','overview-meter'), fill=node('span');
  track.setAttribute('role','meter'); track.setAttribute('aria-label',label); track.setAttribute('aria-valuemin','0');track.setAttribute('aria-valuemax','100');
  if(finite(value))track.setAttribute('aria-valuenow',String(Math.round(value*100)));else track.setAttribute('aria-valuetext','尚未记录');
  fill.style.width=`${finite(value)?Math.max(0,Math.min(100,value*100)):0}%`;
  return add(row,node('span','',label),add(track,fill),node('strong','',finite(value)?`${Math.round(value*100)}%`:'—'));
}

function roleQqSettings(detail,h){
  const capability=detail.qqGroupCapability;
  if(!(capability?.available??(detail.config?.provider==='openclaw'&&detail.config?.clock==='real')))return null;
  const bound=detail.channel?.binding;
  const mode=capability?.binding??(bound?(bound.peerId?'private_and_groups':'groups_only'):'unconnected');
  const activeGroups=capability?.configuredGroupCount??bound?.groupIds?.length??0;
  const account=mode==='unconnected'?'运行端尚未绑定':`${bound?.botId?'QQ '+bound.botId+' · ':''}${mode==='groups_only'?'仅群聊':'私聊与群聊'}`;
  const card=h.card('QQ 群聊',h.facts(['群聊能力 · 可接入',`接入账号 · ${account}`,`已配置参与的群 · ${activeGroups} 个`]),
    h.button('QQ 群聊设置','role-qq-settings',()=>h.openQqSettings?.(),'quiet'));
  card.className+=' role-qq-summary';return card;
}

export function renderCharacter(detail, ui, workingState) {
  const h=helpers(ui),{node,add}=h;
  const {persona={},state={},status={},config={},narrative={}}=detail;
  const mind=narrative.mind||{},emotion=state.emotion||{},relationship=state.relationship||{},affect=state.affect||{},condition=affect.condition||{};
  const drives=config.lifeEngine==='narrative'?mind.drives||{}:detail.life?.drives||{};
  const overview=characterOverview(detail),{thought:latestPsyche,fields}=overview;
  const rest=detail.rest, phone=detail.phoneAttention,awareness=detail.awareness||{},environment=awareness.notificationEnvironment||awareness.environment||{};
  const mode=status.paused?'运行已暂停':sleepStageLabels[rest?.stage]||(status.sleeping===true?'睡眠中':status.sleeping===false?'清醒':'状态尚未记录');
  const result=add(node('div','secondary-view character-view character-dashboard'),h.heading('当前角色情况','状态、打算与感受，各自保留真实的记录时间。'));
  result.dataset.scrollKey='character';
  const stamp=finite(overview.at)?`${h.time(overview.at)} 最近思考`:'尚无思考记录';
  const fieldNote=(key)=>fields[key].status==='current'?`确认于 ${h.time(fields[key].originalAt)}`:finite(fields[key].originalAt)?`上次确认 ${h.time(fields[key].originalAt)} · 待确认`:'缺少可靠确认时间';
  const band=node('section','character-now-band');
  band.setAttribute('aria-label','当前确认的状态');
  const bandHead=add(node('div','character-now-heading'),node('span','character-eyebrow','此刻 · 当前确认的状态'),h.badge(mode,status.paused?'paused':status.sleeping?'neutral':'good'));
  const clockText=detail.sceneTime?.clock?`${detail.sceneTime.clock.localDateTime} ${detail.sceneTime.clock.weekday} · ${detail.sceneTime.clock.dayPeriod}`:'角色当地时间尚未记录';
  const snapshotField=(label,value,note)=>add(node('div','character-now-field'),node('span','character-eyebrow',label),node('p','character-now-value',value),hasText(note)?node('p','character-now-note',note):null);
  const confirmed=(key,value)=>fields[key].status==='current'&&hasText(value)?value:hasText(value)?'待确认':'尚未记录';
  add(band,bandHead,add(node('div','character-now-grid'),
    snapshotField('位置',confirmed('location',mind.location||detail.life?.current?.location),fieldNote('location')),
    snapshotField('关注点',confirmed('focus',mind.focus||detail.life?.current?.title),fieldNote('focus')),
    snapshotField('通知环境',({silent:'静音',vibrate:'震动',sound:'响铃'})[environment.mode]||'尚未记录',({near:'设备在身边',far:'设备已放远'})[environment.placement]||'设备位置未记录'),
    snapshotField('休息状态',sleepStageLabels[rest?.stage]||(status.sleeping===true?'睡眠中':status.sleeping===false?'清醒':'状态尚未记录'),finite(rest?.startedAt)?`${['settling','light','deep','rem','briefly_awake'].includes(rest?.stage)||(!rest?.stage&&status.sleeping===true)?'开始休息':'上次开始休息'} ${h.time(rest.startedAt)}`:null)),
    add(node('div','character-status-line'),node('span','',clockText),node('time','',stamp)));
  add(result,band,roleQqSettings(detail,h));
  const blocked=array(detail.worldRuntime?.stages).some(stage=>stage.error||stage.status==='failed'||['retry','budget'].includes(stage.blockedReason))||Boolean(status.lastError);
  if(blocked||overview.ageHours>=24||detail.sceneTime?.requiresSceneRevalidation){
    const notice=add(node('div','character-data-notice'),node('span','notice-marker','!'),add(node('div'),node('strong','',blocked?'运行有待处理的问题':overview.ageHours>=24?'最近记录尚未更新':'旧场景待确认'),node('p','',overview.ageHours>=24?`最近思考距今 ${Math.floor(overview.ageHours/24)} 天。以下保留上次记录，不代表这段时间仍在做同一件事。`:'上次位置与打算以各自确认时间为准；时钟推进不代表角色获得了新经历。')));
    if(blocked)add(notice,h.button('查看运行诊断','character-open-diagnostics',()=>h.openDiagnostics?.(),'quiet'));
    add(result,notice);
  }
  const primary=node('div','character-primary'),main=node('div','character-main-column'),aside=node('div','character-side-column');
  const psyche=h.card('最近的心理',h.facts([finite(latestPsyche?.at)?h.time(latestPsyche.at):null,'角色生成的心理描写']));
  const thoughtText=latestPsyche?.text||state.lastSummary;
  if(thoughtText){
    add(psyche,h.paragraph(thoughtText.length>440?`${thoughtText.slice(0,440)}…`:thoughtText,'character-thought'));
    if(thoughtText.length>440)add(psyche,h.disclosure('展开完整心理',h.paragraph(thoughtText),`character-thought-${latestPsyche?.id||'summary'}`));
  }else add(psyche,h.paragraph('尚未保存心理描写。','small-note'));
  if(latestPsyche)add(psyche,h.source(latestPsyche.sourceEventId,'latest-psyche','查看这一轮经历与变化'));
  psyche.className+=' character-psyche-panel';

  const current=h.card('关注与打算',h.paragraph('打算 / 注意安排 / 已答应的提醒','character-panel-kicker'));
  current.className+=' character-plans-panel';
  const sceneRecord=add(node('div'),node('h4','overview-label',fields.focus.status==='current'?'当前关注':'上次记录的关注'),h.paragraph(mind.focus||detail.life?.current?.title||'尚未记录','character-focus'),node('p','small-note',fieldNote('focus')),
    add(node('div','character-location'),node('span','overview-label',fields.location.status==='current'?'当前位置':'上次记录的位置'),h.paragraph(mind.location||detail.life?.current?.location||'尚未记录'),node('p','small-note',`位置最后确认：${finite(fields.location.originalAt)?h.time(fields.location.originalAt):'缺少可靠确认时间'}`)));
  const intentions=array(mind.intentions);
  add(current,node('h4','overview-label',fields.intentions.status==='current'?'接下来的打算':'上次记录的打算'),intentions.length?add(node('ol','character-intentions'),intentions.map(value=>node('li','',value))):h.paragraph('尚未留下接下来的打算。','small-note'),node('p','small-note',`${fieldNote('intentions')}；打算不代表已经付诸行动。`));
  add(current,h.disclosure('关注与位置的记录',sceneRecord,'character-scene-record'));
  const attention=detail.activityAttention,behavior=detail.behaviorContinuity;
  if(phone?.mode==='focused')add(current,h.facts([`专注：${phone.activity}`,`原定结束 ${h.time(phone.until)}`]));
  if(behavior?.choice){const c=behavior.choice;add(current,h.disclosure('最近一次选择与权衡',h.definition([['先前选择',c.chooses],['想要',array(c.wants).join('；')],['顾虑',array(c.concerns).join('；')],['重新考虑的条件',c.revisitWhen],['选择时间',h.time(c.at)]]),'character-choice'));}
  if(attention&&(attention.plan||attention.bufferCount))add(current,h.disclosure('活动与注意安排',add(node('div'),h.definition([['正在继续',attention.plan?.activity||'等待重新分配注意'],['计划状态',!attention.plan?'没有有效的继续计划':attention.expired?'已到回顾时间':'计划有效'],['暂存的环境变化',`${attention.bufferCount||0} 段`],['回顾时间',h.time(attention.nextReviewAt||attention.expiresAt)]]),h.paragraph(array(attention.plan?.backgroundConditions).join('；')),h.paragraph(array(attention.plan?.attendConditions).join('；')),h.paragraph('暂存内容保留原时间，不会在回想时当作新事件。','small-note')),'character-attention'));
  add(main,current,psyche);

  const episodes=array(affect.episodes).filter(e=>e.intensity>.01).sort((a,b)=>b.intensity-a.intensity);
  const feelings=h.card('情绪与身心',node('h4','character-panel-kicker','正在经历的感受'));
  feelings.className+=' character-feelings-panel';
  if(episodes.length)for(const e of episodes){
    const row=add(node('article','character-feeling-summary'),add(node('div','record-heading'),node('strong','',`${e.label} · ${e.target}`),h.facts([`强度 ${Math.round(e.intensity*100)}%`,finite(e.updatedAt)?h.time(e.updatedAt):null])),h.paragraph(e.feeling),hasText(e.cause)?h.paragraph(`触动它的事：${e.cause}`,'small-note'):null,h.disclosure('缘由与变化详情',affectEpisode(e,h),`feeling-${e.id||[e.target,e.topic].join('-')}`));add(feelings,row);
  }else add(feelings,h.paragraph('当前没有明显的情绪余波。','small-note'));
  if(affect.expression){const e=affect.expression;add(feelings,h.disclosure('上次的表达选择',h.definition([...(hasText(e.impulse)?[['最初的冲动',e.impulse]]:[]),['目的',e.purpose],['方式',e.manner],['愿意表露',e.disclosure],['作出选择',h.time(e.updatedAt)]]),'character-expression'));}
  const states=add(node('div','character-vitals'),node('h4','character-panel-kicker','身心状态 · 数值高低不代表好坏'),
    add(node('div','character-vitals-grid'),overviewMetric(h,'精力',emotion.energy),overviewMetric(h,'心理压力',condition.stress),overviewMetric(h,'注意负荷',condition.attentionLoad),overviewMetric(h,'社交需要',drives.socialNeed)));
  if(hasText(condition.reason))add(states,add(node('div','character-state-reason'),node('span','overview-label','最近记录的缘由'),h.paragraph(condition.reason),finite(condition.updatedAt)?h.facts([h.time(condition.updatedAt)]):null));
  add(aside,add(feelings,states));
  const contact=h.card('交流与消息',h.definition([['通知方式',({silent:'静音',vibrate:'震动',sound:'响铃'})[environment.mode]||'尚未记录'],['手机位置',({near:'身边',far:'放远'})[environment.placement]||'尚未记录'],['尚未查看',finite(awareness.unreadCount)?`${awareness.unreadCount} 条消息`:'未提供统计']]));
  add(contact,h.paragraph(rest?.stage==='deep'?'深睡期间普通消息不会进入角色感知。':status.sleeping?'消息需先被察觉，醒来并查看后才会知道正文。':'收到、查看和回复分别记录；未读数量仅供管理员查看。','small-note'));
  const conversation=detail.conversation?.current;
  if(conversation?.focus)add(contact,h.paragraph(conversation.focus),h.facts([{continue:'表达待续',wait_user:'等待对方回应',wait_event:'等待实际反馈',finish:'本轮交流已结束',deferred:'待续，需重新判断'}[conversation.status]||'已保存的交流安排']));
  const pending=array(detail.reminders).filter(r=>r.status==='pending').sort((a,b)=>a.dueAt-b.dueAt);
  if(pending.length)add(contact,h.disclosure(`已答应的提醒 · ${pending.length}`,add(node('div'),pending.map(r=>reminderCard(r,detail,h,true))),'character-reminders'));
  add(aside,contact);
  add(result,add(primary,main,aside));

  add(result,renderCharacterContext(detail,h,workingState));

  const hasContinuity=array(detail.experienceThreads?.entries).length||array(detail.experienceThreads?.history).length||array(detail.commonGround?.entries).length||array(detail.commonGround?.history).length;
  if(hasContinuity){add(result,add(node('div','section-grid'),continuityPanel(detail.experienceThreads,h,'activity'),continuityPanel(detail.experienceThreads,h,'concern')),continuityPanel(detail.commonGround,h,'ground'));}
  add(result,qqPeoplePreview(detail,h),counterpartPanel(detail,h));
  const relationships=relationshipPanel(detail.relationships,h);
  if(relationships)add(result,relationships);
  if(detail.relationshipStart?.configured){
    const start=detail.relationshipStart;
    add(result,h.disclosure('相处前提',h.definition([['关系设定',start.kind==='online_partner'?'网恋伴侣 · 喜欢但还不熟悉':start.kind==='liking'?'带着好感开始相处':'自然相识'],['状态',start.kind==='none'?'由真实相处形成感受':start.status==='active'?'已参与当前相处':'等待第一次真正查看对方的消息'],['说明',start.kind==='online_partner'?'伴侣关系不代表已经了解彼此；具体认识与共同经历随实际交流形成。':'最初的好感不自动确认恋人身份，后续感受随真实相处变化。']]),'relationship-start'));
  }
  const lastRun=[...array(detail.runs)].filter(run=>run.status==='completed'&&(!run.purpose||run.purpose==='character')).sort((a,b)=>b.started_at-a.started_at)[0];
  const parameters=add(node('div','character-parameters'),h.paragraph('状态参数为系统模拟数值；情绪倾向 −1～1，其余 0～1。','small-note'),add(node('div','section-grid'),h.card('情绪与精力',metric(h,'情绪倾向',emotion.valence,true),metric(h,'唤醒程度',emotion.arousal),metric(h,'精力',emotion.energy)),h.card('压力与注意',metric(h,'心理压力',condition.stress),metric(h,'紧张',condition.tension),metric(h,'反复思考',condition.rumination),metric(h,'注意负荷',condition.attentionLoad)),h.card('好奇与交流倾向',metric(h,'好奇',drives.curiosity),metric(h,'分享欲',drives.shareDesire),metric(h,'社交需要',drives.socialNeed))));
  const legacy=h.card('历史关系概览',h.paragraph('旧机制留下的概括值，尚不能说明在什么事情上信任、欣赏或有所保留。','small-note'),metric(h,'信任',relationship.trust),metric(h,'熟悉',relationship.familiarity),metric(h,'亲近',relationship.affinity));
  if(array(detail.relationships?.entries).length)add(parameters,h.disclosure('查看历史关系概览',legacy,'character-legacy-relationship'));else add(parameters,legacy);
  if(lastRun)add(parameters,h.disclosure('查看最近一轮参数变化',add(node('div'),h.stateChanges?.(h.parsed(lastRun.decision)),h.source(lastRun.event_id,`state-${lastRun.id}`,'查看关联剧情')),`character-last-change-${lastRun.id}`));
  const more=add(node('section','character-more'),node('h3','','深入查看'),h.disclosure('完整状态参数与最近变化',parameters,'character-parameters'));
  if(rest)add(more,h.disclosure('睡眠与消息感知详情',renderSleepPanel(detail,h),'character-sleep'));
  if(array(behavior?.adoptedPractices).length||array(behavior?.practiceCandidates).length)add(more,h.disclosure('做事经验与待考虑的做法',add(node('div'),array(behavior.adoptedPractices).map(e=>h.card(e.topic,h.paragraph(e.practice),h.paragraph(e.reason),h.paragraph(e.revisitWhen?`重新考虑的条件：${e.revisitWhen}`:''),finite(e.at)?h.facts([h.time(e.at)]):null)),array(behavior.practiceCandidates).map(e=>h.card(e.topic,h.paragraph(e.candidate),h.paragraph(e.reason)))),'character-practices'));
  const identity=node('div');
  const hour=v=>finite(v)?`${String(v).padStart(2,'0')}:00`:'—';
  add(identity,h.definition([['角色时区',persona.timezone],['常规睡眠时段（默认参考）',`${hour(persona.sleep?.startHour)} – ${hour(persona.sleep?.endHour)}`],['可用工具',array(config.allowedTools).map(v=>TOOL[v]||v).join('、')||'暂无'],['网页访问范围',array(config.allowedHosts).join('、')||'未开放'],['状态更新时间',h.time(state.updatedAt)]]));
  add(more,h.disclosure('运行环境',identity,'character-environment'),h.disclosure('思考与世界推进时间',h.definition([['下次思考',finite(status.nextWakeAt)?`${h.time(status.nextWakeAt)}${status.nextWakeAt<status.now?'（计划时间已过）':''}`:'尚未安排'],['下次世界推进',finite(narrative.nextEventAt)?`${h.time(narrative.nextEventAt)}${narrative.nextEventAt<status.now?'（计划时间已过）':''}`:'尚未安排']]),'character-scheduling'));
  if(array(state.goals).length)add(more,h.disclosure(config.lifeEngine==='narrative'?'历史结构化目标':'结构化目标',add(node('div'),array(state.goals).map(g=>add(node('article','record-row'),h.recordHeader(g.title,g.status),h.paragraph(g.note),g.sourceEventId?h.source(g.sourceEventId,`goal-${g.id}`):null))),'character-goals'));
  add(result,more);
  return result;
}

function tabBar(h, options, selected, callback, prefix) {
  const bar = h.node('div', 'subnav');
  bar.setAttribute('role', 'tablist');
  for (const [key, label] of options) {
    const item = h.button(label, `${prefix}-${key}`, () => callback?.(key), key === selected ? 'active' : '');
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', String(key === selected));
    h.add(bar, item);
  }
  return bar;
}

export function renderMemories(detail, ui, state = {}) {
  return renderMemoryView(detail, helpers(ui), state);
}

function runRecord(run, detail, h, historical = false) {
  const { node, add } = h, decision = h.parsed(run.decision), usage = h.parsed(run.usage);
  const event = array(detail.events).find(item => item.id === run.event_id);
  const recovered = ['failed', 'interrupted'].includes(run.status) && event?.status === 'done';
  const record = add(node('article', 'record-row diagnostic-record'), h.recordHeader(PURPOSE[run.purpose || 'character'] || run.purpose, run.status, run.started_at));
  if (historical && run.error) add(record, node('p', 'small-note', recovered ? '这次尝试曾失败，关联事件之后已完成。' : '这是一次历史调用记录；当前处理状态见事件队列。'));
  if (run.error) add(record, h.paragraph(run.error, historical ? 'historical-error' : 'inline-error'));
  add(record, h.paragraph(decision.summary || (run.status === 'running' ? '模型正在处理，尚无已提交结果。' : '本次没有可用的摘要。')));
  if(decision.reflection)add(record,h.facts([decision.reflection.route==='shallow'?'浅度思考':'深入思考',decision.reflection.characterCalls?`角色生成 ${decision.reflection.characterCalls} 次`:null,({direct_character:'角色直接判断，本轮无需 Jev 路由',character_requested_depth:'角色选择继续深入理解',resume_required_depth:'接续上次未完成的深思',shallow_generation_failed:'浅思生成未完成，已转深思',disabled:'深浅路由未启用'})[decision.reflection.reason]||null]));
  const duration = finite(run.finished_at) && finite(run.started_at) ? `${Math.max(0, (run.finished_at - run.started_at) / 1000).toFixed(1)} 秒` : run.status === 'running' ? '运行中' : null;
  const attempts=array(usage.routeAttempts);
  if(attempts.length){
    const sent=attempts.filter(attempt=>attempt.status!=='not_sent');
    const returned=sent.filter(attempt=>finite(attempt.inputTokens)&&finite(attempt.outputTokens));
    const reported=sent.flatMap(attempt=>[attempt.inputTokens,attempt.outputTokens]).filter(finite);
    const known=reported.reduce((sum,tokens)=>sum+tokens,0);
    add(record,h.facts([duration,`实际请求 ${sent.length} 次`,reported.length?`已知用量 ${known.toLocaleString('zh-CN')} tokens`:null,
      sent.length>returned.length?`${sent.length-returned.length} 次用量未完整返回`:null]));
    for(const attempt of attempts){
      const status=({running:'处理中',completed:'完成',failed:'失败',not_sent:'未发送'})[attempt.status];
      add(record,h.facts([attempt.model,status,attempt.httpStatus?`HTTP ${attempt.httpStatus}`:null,attempt.category||null,
        finite(attempt.inputTokens)?`输入 ${attempt.inputTokens} tokens`:null,finite(attempt.outputTokens)?`输出 ${attempt.outputTokens} tokens`:null]));
    }
    add(record,h.source(run.event_id,`run-${run.id}`));
  }else{
    add(record, h.facts([duration, finite(usage.inputTokens) ? `输入 ${usage.inputTokens.toLocaleString('zh-CN')} tokens` : null, finite(usage.outputTokens) ? `输出 ${usage.outputTokens.toLocaleString('zh-CN')} tokens` : null, usage.model || null]), h.source(run.event_id, `run-${run.id}`));
  }
  const more = node('div', 'record-detail-body');
  add(more, h.definition([['调用 ID', run.id], ['触发事件', EVENT[event?.kind] || event?.kind || '未包含在最近快照中'], ['开始', h.time(run.started_at)], ['结束', h.time(run.finished_at)], ['状态版本', run.state_version]]));
  if (h.stateChanges) add(more, h.stateChanges(decision));
  if (array(decision.adjustments).length) add(more, node('p', 'small-note', `本轮记录了 ${decision.adjustments.length} 项模型输出修正。`));
  add(more, h.details('查看原始决策与用量', { decision, usage }, `run-raw-${run.id}`));
  add(record, h.disclosure('调用详情', more, `run-detail-${run.id}`));
  return record;
}

function eventRecord(event, detail, h, historical = false) {
  const { node, add } = h, body = h.parsed(event.body);
  const retired = detail.config?.lifeEngine === 'narrative' && ['world_generation', 'world', 'life'].includes(event.kind);
  const unread=event.awareness?.readAt===null;
  const retryable = !unread && !retired && (event.status === 'failed' || event.status === 'pending' && event.error);
  const record = add(node('article', 'record-row diagnostic-record'), h.recordHeader(EVENT[event.kind] || event.kind, unread?'已送达，尚未查看':event.status, event.created_at), h.paragraph(body.text || body.description || body.summary || body.title));
  if(unread)add(record,h.paragraph(awarenessDescription(event.awareness),'small-note'));
  add(record, h.facts([`尝试 ${text(event.attempts || 0)} 次`, !unread&&['pending', 'running', 'failed'].includes(event.status) ? `计划处理 ${h.time(event.due_at)}` : null]));
  if (event.error) add(record, unread?h.details('查看历史错误',event.error,`unread-error-${event.id}`):h.paragraph(event.error, historical ? 'historical-error' : 'inline-error'));
  if (!unread&&event.status === 'pending' && event.error) add(record, node('p', 'small-note', '已安排自动重试；恢复运行后按重试时间继续处理。'));
  if (retired && retryable === false && ['pending', 'failed'].includes(event.status)) add(record, node('p', 'small-note', '旧引擎事件，仅保留历史，不在当前叙事引擎中重放。'));
  add(record, add(node('div', 'record-actions'), h.source(event.id, `event-${event.id}`, '在剧情中定位'), retryable ? h.control('重试事件', 'retry', event.id, `retry-${event.id}`) : null), h.details('事件原始内容', body, `event-body-${event.id}`));
  return record;
}

function actionRecord(action, detail, h, historical = false) {
  const { node, add } = h, args = h.parsed(action.args), output = h.parsed(action.result);
  const record = add(node('article', 'record-row diagnostic-record'), h.recordHeader(TOOL[action.tool] || action.tool, action.status, action.created_at), h.paragraph(args.path || args.url));
  if (action.status === 'unknown') add(record, node('p', 'inline-error', '进程中断后结果尚未确认；请核对实际执行结果。'));
  if (output.error) add(record, h.paragraph(typeof output.error === 'string' ? output.error : h.textValue(output.error), historical ? 'historical-error' : 'inline-error'));
  if (action.status === 'succeeded') add(record, node('p', 'small-note', '工具已返回成功结果。'));
  add(record, h.facts([action.finished_at ? `完成于 ${h.time(action.finished_at)}` : '尚无完成记录']), h.source(action.source_event_id, `action-${action.id}`), h.details('查看请求与实际结果', { actionId: action.id, tool: action.tool, args, result: action.result === null ? '尚无结果' : output }, `action-details-${action.id}`));
  return record;
}

function worldRuntimeCard(detail,h){
  const stages=array(detail.worldRuntime?.stages);
  if(!stages.length)return null;
  const {node,add}=h,now=detail.status?.now,paused=Boolean(detail.worldRuntime?.paused);
  const card=h.card('世界与感知运行',node('p','small-note','角色回复、世界叙事、角色感知分别运行；能收到角色消息，不代表世界和感知都在正常推进。'));
  for(const stage of stages){
    const retrying=stage.status==='failed'||Boolean(stage.error&&stage.status==='pending');
    const label=paused?'已暂停':stage.status==='running'?'正在处理':retrying?'等待自动重试':stage.status==='pending'?'等待处理':'等待下一次事件';
    const title=stage.stage==='narration'?'世界叙事':'角色感知';
    const row=add(node('article','record-row'),add(node('div','record-heading'),node('strong','',title),h.badge(label,paused?'paused':retrying?'warning':stage.status==='running'?'running':'good')),
      h.definition([['最近成功',finite(stage.lastSuccess)?h.time(stage.lastSuccess):'尚无成功记录'],
        ...(retrying?[['恢复时间',finite(stage.retryAt)?stage.retryAt>now?h.time(stage.retryAt):'已到重试时间，等待调度':'尚未安排']]:stage.status==='pending'&&finite(stage.retryAt)?[['计划处理',h.time(stage.retryAt)]]:[]),
        ...(stage.attempts?[['当前事件已尝试',`${stage.attempts} 次`]]:[])]));
    if(stage.error)add(row,h.paragraph(stage.error,'historical-error'));
    if(paused&&retrying)add(row,node('p','small-note','恢复角色运行后，按已保存的重试时间继续。'));
    if(stage.eventId)add(row,h.source(stage.eventId,`world-stage-${stage.stage}`,'查看关联事件'));
    add(card,row);
  }
  return card;
}

export function renderDiagnostics(detail, ui, state = {}, contextState) {
  const h = helpers(ui), { node, add } = h;
  const validTabs = ['runs', 'events', 'actions', 'reminders'];
  const tab = validTabs.includes(state.tab) ? state.tab : validTabs.includes(state.diagnosticsTab) ? state.diagnosticsTab : 'runs';
  const { budget = {}, status = {}, config = {} } = detail;
  const result = add(node('div', 'secondary-view diagnostics-view'), h.heading('运行诊断', '追踪模型调用、事件处理、工具执行与提醒投递。'));
  result.dataset.scrollKey = `diagnostics-${tab}`;
  const controls = node('div', 'diagnostic-controls');
  const connection = add(node('span', 'connection'), node('span', `status-dot ${ui.online ? 'good' : 'error'}`), node('span', '', ui.online ? '运行端已连接' : '运行端未连接'));
  connection.id = 'connection';
  connection.setAttribute('role', 'status');
  const refresh = h.button(ui.refreshing ? '刷新中…' : '刷新', 'refresh', () => ui.refreshData());
  refresh.id = 'refresh';
  refresh.disabled = Boolean(ui.refreshing);
  refresh.setAttribute('aria-busy', String(Boolean(ui.refreshing)));
  const pause = h.button(ui.busy ? '操作中…' : status.paused ? '恢复角色' : '暂停角色', 'pause-toggle', () => ui.control(status.paused ? 'resume' : 'pause'), status.paused ? 'primary' : '');
  pause.id = 'pause-toggle';
  pause.dataset.control = status.paused ? 'resume' : 'pause';
  pause.disabled = Boolean(ui.busy || !ui.online);
  add(result, add(controls, connection, refresh, pause));
  const budgetCard = add(node('section', 'diagnostic-summary detail-card'), add(node('div', 'stat-grid'), add(node('div', 'diagnostic-stat'), node('span', 'small-note', '今日认知调用'), node('strong', '', `${text(budget.used)} 次`)), add(node('div', 'diagnostic-stat'), node('span', 'small-note', '待处理事件'), node('strong', '', text(status.pendingEvents))), add(node('div', 'diagnostic-stat'), node('span', 'small-note', '待执行工具'), node('strong', '', text(status.pendingActions))), add(node('div', 'diagnostic-stat'), node('span', 'small-note', '待投递提醒'), node('strong', '', text(status.pendingReminders)))));
  add(budgetCard, h.facts(['不设每日调用上限', ...array(budget.byPurpose).map(item => `${PURPOSE[item.purpose] || item.purpose} ${item.calls} 次`)]));
  if(detail.model?.id)add(budgetCard,h.facts([`角色模型 ${detail.model.id}`,...(detail.model.world?[`世界叙事与感知 ${detail.model.world}`]:[]),...(detail.model.fallback?[`备用模型 ${detail.model.fallback}`]:[])]));
  if (budget.memory) add(budgetCard, h.facts([`今日记忆整理 ${budget.memory.used} 次`]));
  if(detail.reflection)add(budgetCard,h.paragraph(`深浅思考路由：${({off:'未启用，使用深入思考',direct:'角色直接浅思，按需深入',shadow:'影子观察，仍使用深入思考',prefer:'Jev 单批筛选简单场景'})[detail.reflection.mode]||detail.reflection.mode} · ${detail.reflection.mode==='direct'?'聊天前不调用 Jev':detail.reflection.configured?'Jev 已配置，调用结果见记录':'Jev 凭证未配置'}`,'small-note'));
  if (detail.memory) add(budgetCard, h.facts([`近期记忆 ${detail.memory.counts?.recent ?? 0} 条`,`长期记忆 ${detail.memory.counts?.long ?? 0} 条`,`归档 ${detail.memory.counts?.archive ?? 0} 条`,detail.memory.lastConsolidatedAt?`上次整理 ${h.time(detail.memory.lastConsolidatedAt)}`:'尚未完成记忆整理']));
  if (status.paused) add(budgetCard, node('p', 'small-note', '角色已暂停，新的事件与提醒会保留在队列中。'));
  add(result, budgetCard, conversationPanel(detail,h),worldRuntimeCard(detail,h),semanticPanel(detail.semantic,h),tabBar(h, [['runs', '模型调用'], ['events', '事件队列'], ['actions', '工具行动'], ['reminders', '提醒任务']], tab, ui.switchDiagnosticsTab, 'diagnostics-tab'));
  if(detail.onlineBrowsing){
    const b=detail.onlineBrowsing,o=b.opportunity;
    const choice=o?.motiveVisible===false?'本次浏览契机未进入角色上下文':o?.runStatus==='completed'?(o.requestedTools?.some(t=>['browse_topics','read_bilibili','search_bilibili'].includes(t))?'决定打开内容，读取结果另行记录':o.requestedTools?.includes('plan_browsing')?'决定调整浏览节奏':'本轮没有选择打开内容'):o?.runStatus==='failed'?'本次思考未完成':o?.status==='superseded'?'机会已过期，未补做':o?'等待角色处理':'尚无浏览机会';
    const content=add(node('div'),h.definition([['浏览节奏',b.enabled?`空闲时约每 ${b.intervalMinutes} 分钟重新考虑`:'已暂时放下定期浏览'],['下次浏览机会',b.enabled?h.time(b.nextAt):'由角色自主开启'],['最近一次考虑',o?`${h.time(o.at)} · ${choice}`:choice],['最近实际尝试',b.lastAttemptAt?h.time(b.lastAttemptAt):'尚未调用联网工具'],['最近成功读取',b.lastSuccessAt?h.time(b.lastSuccessAt):'尚无成功读取'],['最近来源',({bilibili:'B站',baidu:'百度热搜'})[b.lastSource]||'—']]),h.paragraph(b.lastError||'浏览机会、决定浏览、读取成功、形成感受和实际分享分别记录；事件已处理不代表已经联网。','small-note'));
    if(o?.thought)add(content,h.paragraph(`当时的想法：${o.thought}`,'small-note'));
    add(budgetCard,h.disclosure('联网浏览与兴趣见闻',content,'online-browsing'));
  }
  if(detail.channel){const c=detail.channel;add(budgetCard,h.disclosure('QQ 私聊与投递回执',add(node('div'),h.definition([['渠道','QQ 私聊'],['绑定时间',h.time(c.binding.boundAt)],['最近确认投递',c.deliveries.length?h.time(c.deliveries[0].deliveredAt):'尚无平台成功回执']]),h.paragraph('投递失败或结果未知可通过 npm run channel -- status 查看；平台接收不代表对方已读。','small-note')),'channel-receipts'));}
  const runs = [...array(detail.runs)].sort((a, b) => b.started_at - a.started_at);
  const events = [...array(detail.events)].sort((a, b) => b.created_at - a.created_at);
  const latestRuns = new Map(); for (const run of runs) if (!latestRuns.has(run.event_id)) latestRuns.set(run.event_id, run.id);
  const eventsById = new Map(events.map(event => [event.id, event]));
  let all, isCurrent, render, historyLabel;
  if (tab === 'runs') {
    all = runs;
    isCurrent = run => run.status === 'running' || ['failed', 'interrupted'].includes(run.status) && latestRuns.get(run.event_id) === run.id && eventsById.get(run.event_id)?.awareness?.readAt!==null && ['pending', 'running', 'failed'].includes(eventsById.get(run.event_id)?.status);
    render = (item, historical) => runRecord(item, detail, h, historical); historyLabel = '历史模型调用';
  } else if (tab === 'events') {
    all = events;
    isCurrent = event => ['unread', 'pending', 'running', 'failed'].includes(event.status) && !(config.lifeEngine === 'narrative' && ['world_generation', 'world', 'life'].includes(event.kind));
    render = (item, historical) => eventRecord(item, detail, h, historical); historyLabel = '已结束与历史事件';
  } else if (tab === 'actions') {
    all = [...array(detail.actions)].sort((a, b) => b.created_at - a.created_at);
    isCurrent = action => ['requested', 'running', 'unknown'].includes(action.status) || action.status === 'failed' && !events.some(event => event.kind === 'tool_result' && h.parsed(event.body).actionId === action.id && event.status === 'done');
    render = (item, historical) => actionRecord(item, detail, h, historical); historyLabel = '已结束的工具行动';
  } else {
    all = [...array(detail.reminders)].sort((a, b) => b.dueAt - a.dueAt);
    isCurrent = reminder => reminder.status === 'pending';
    render = item => reminderCard(item, detail, h); historyLabel = '已结束的提醒';
  }
  if (!all.length) return add(result, tab === 'runs' ? renderCharacterCallContext(detail,h,contextState) : null, h.empty('暂无记录', ({ runs: '模型开始处理后，调用状态与结果会记录在这里。', events: '输入消息、外部感知或工具结果后，会产生待处理事件。', actions: '角色决定调用工具后，可以在这里核对真实执行结果。', reminders: '角色接受提醒请求后，这里会显示约定时间和投递状态。' })[tab]));
  const current = all.filter(isCurrent), history = all.filter(item => !isCurrent(item));
  if (tab === 'reminders') current.sort((a, b) => a.dueAt - b.dueAt);
  add(result, add(node('div', 'section-heading'), node('h3', '', current.length ? `当前待办与异常 · ${current.length}` : ({runs:'当前没有执行中的调用或未恢复的调用错误',events:'当前没有待处理事件',actions:'当前没有待执行工具或未确认结果',reminders:'当前没有待投递提醒'})[tab])));
  if (current.length) add(result, add(node('div', 'readable-list diagnostic-records'), current.map(item => render(item, false))));
  else add(result, node('p', 'small-note', tab==='runs'&&status.pendingEvents ? `另有 ${status.pendingEvents} 条事件等待处理，可在“事件队列”查看。` : '已结束记录保留在下方。'));
  if (tab === 'runs') add(result, renderCharacterCallContext(detail,h,contextState));
  if (history.length) add(result, h.disclosure(`${historyLabel} · ${history.length}`, add(node('div', 'readable-list diagnostic-records'), history.map(item => render(item, true))), `diagnostic-history-${tab}`));
  if (tab !== 'reminders') add(result, node('p', 'small-note', `当前快照最多展示最近 ${detail.limits?.[tab] || 100} 条记录。`));
  else add(result, node('p', 'small-note', '提醒“已入箱”表示保存到本机消息记录；终端显示状态来自本机游标，不代表用户已阅读。'));
  return result;
}
