import { counterpartPanel, hasQqPeople, qqPeoplePanel } from './counterpart-view.js';
import { semanticPanel } from './semantic-view.js';
const array = value => Array.isArray(value) ? value : [];
const KINDS = { user_fact:'用户事实', impression:'主观印象', experience:'亲历事件', self_knowledge:'自我认识', procedure:'做事方法' };
const TOPICS = { user_fact:'用户明确告知的信息', impression:'主观印象', experience:'亲历事件', self_knowledge:'自我认识', procedure:'做事经验' };
const LAYERS = { recent:'近期', long:'长期', archive:'归档' };
const STATUS = { active:'有效', superseded:'已被更新', suppressed:'已屏蔽' };
const JOBS = { pending:'等待整理', running:'整理中', completed:'已完成', done:'已完成', failed:'失败', stale:'输入已变化', interrupted:'已中断' };

function tabbar(h, selected, showPeople) {
  const bar = h.node('div','subnav'); bar.setAttribute('role','tablist'); bar.setAttribute('aria-label','记忆层次');
  for (const [key,label] of [['overview','记忆概览'],...(showPeople?[['people','认识的人']]:[]),['recent','近期记忆'],['long','长期记忆'],['archive','经历检索'],['context','调用快照']]) {
    const button = h.button(label,`memory-tab-${key}`,()=>h.switchMemoryTab?.(key),selected===key?'selected':'');
    button.setAttribute('role','tab'); button.setAttribute('aria-selected',String(selected===key)); h.add(bar,button);
  }
  return bar;
}

function sources(ids,h,key) {
  return h.add(h.node('div','record-actions'),array(ids).map((id,index)=>h.source(id,`${key}-${index}`,`来源 ${index+1}`)));
}

function revisionList(records,h) {
  const list = h.node('div','memory-revisions');
  for (const change of records) {
    const item = change.after || {};
    const row = h.add(h.node('article','record-row'),h.facts([`版本 ${change.revision}`,h.time(change.at),change.key]),h.paragraph(change.reason,'small-note'));
    const changeSide=(label,value)=>h.add(h.node('div','memory-change-side'),h.node('h4','',label),value?h.paragraph(value.content):h.paragraph('尚不存在','small-note'),value?h.facts([LAYERS[value.layer] || value.layer,STATUS[value.status] || value.status,value.core===true?'核心常驻':value.core===false?'按需召回':null,value.topic?`主题：${value.topic}`:null]):null);
    h.add(row,h.add(h.node('div','memory-change'),changeSide('变更前',change.before),changeSide('变更后',change.after)),sources(change.sourceIds,h,`revision-${change.id}`));
    if (change.canRestore === true) h.add(row,h.control('恢复此版本','memory_restore',{key:change.key,revision:change.revision},`memory-restore-${change.id}`));
    h.add(list,row);
  }
  return list;
}

function memoryCard(item,snapshot,h,now,compact=false,originalPreview=false) {
  const expired = item.retention!=='ongoing' && item.validUntil !== null && item.validUntil !== undefined && item.validUntil <= now;
  const row = h.node('article',`record-row memory-record${compact?' memory-record-preview':''}`);
  const occurred=Number.isFinite(item.occurredAt)?h.time(item.occurredAt):'未记录，无法确定';
  const organized=Number.isFinite(item.updatedAt)?h.time(item.updatedAt):'未记录';
  const timeLabel=originalPreview?(Number.isFinite(item.occurredAt)?`原始记忆 · 发生于 ${occurred}`:'原始记忆 · 发生时间未知'):`整理于 ${organized}`;
  h.add(row,h.add(h.node('div','record-heading'),h.node('span','memory-record-category',KINDS[item.kind] || item.kind),expired||item.status!=='active'?h.badge(expired?'有效期已过':STATUS[item.status] || item.status,'neutral'):null,item.accessMode==='recall_only'?h.badge('仅供主动回想','neutral'):null,h.node('time','',timeLabel)),h.paragraph(item.content));
  const versions = array(snapshot.revisions).filter(change=>change.key===item.key);
  const detail = h.add(h.node('div','record-detail-body'),compact?h.paragraph(item.content):null,h.paragraph(item.reason ? `保留原因：${item.reason}` : '尚未记录保留原因','memory-retention-reason'),item.recallCue?h.paragraph(`回想线索：${item.recallCue}`,'small-note'):null,sources(item.sourceIds,h,item.id),h.definition([['发生时间',occurred],['首次写入时间',Number.isFinite(item.createdAt)?h.time(item.createdAt):'未记录'],['最近整理时间',organized],['记录性质',item.ownerSet?'管理员设定':item.retention==='ongoing'?'仍在延续的事项':item.retention==='stable'?'长期有效':'阶段性记忆'],['有效期限',item.validUntil?h.time(item.validUntil):'未设置期限'],['置信度',Number.isFinite(item.confidence)?`${Math.round(item.confidence*100)}%`:'尚未记录'],['记忆标识',item.key],['版本',item.revision],['主题',item.topic || '尚未分类']]));
  if (versions.length) h.add(detail,h.disclosure(`版本变化 · ${versions.length}`,revisionList(versions,h),`memory-history-${item.id}`));
  h.add(row,h.disclosure(compact?'完整内容 · 保留依据':'为什么留下 · 来源与变化',detail,`memory-info-${item.id}`));
  return row;
}

function toolbar(state,h,archive=false) {
  const bar = h.node('div','memory-toolbar');
  const search = h.node('input','search-input'); search.type='search'; search.value=state.query || ''; search.placeholder=archive?'搜索角色亲历的消息、事件与感受':'搜索记忆内容、保留原因'; search.setAttribute('aria-label',search.placeholder); search.dataset.focusKey='memory-search';
  h.bindSearchInput?.(search,value=>h.setMemoryQuery?.(value)); h.add(bar,search);
  if (!archive) {
    const select = h.node('select','filter-select'); select.setAttribute('aria-label','记忆分类'); select.dataset.focusKey='memory-kind';
    for (const [key,label] of [['all','全部分类'],...Object.entries(KINDS)]) { const option=h.node('option','',label); option.value=key; option.selected=(state.kind || 'all')===key; h.add(select,option); }
    select.addEventListener('change',()=>h.setMemoryKind?.(select.value)); h.add(bar,select);
  }
  return bar;
}

function contextView(detail,state,h) {
  const result = h.node('div','memory-context');
  const contexts = array(state.snapshot?.contexts);
  h.add(result,h.paragraph('查看调用前保存的角色提示与记忆选择，不含 OpenClaw 自身注入的系统说明。历史不会用当前状态重建，保存快照也不表示推理已成功。','small-note'));
  if (!contexts.length) return h.add(result,h.empty('尚未采集上下文','旧调用没有保存完整快照；后续角色调用采集后，可在这里查看。'));
  const select = h.node('select','filter-select memory-context-select'); select.setAttribute('aria-label','选择模型调用'); select.dataset.focusKey='memory-context-run';
  for (const context of contexts) { const option=h.node('option','',`${h.time(context.at)} · ${context.runId} · ${context.promptBytes || 0} bytes`); option.value=context.runId; option.selected=context.runId===state.runId; h.add(select,option); }
  select.addEventListener('change',()=>h.selectMemoryContext?.(select.value)); h.add(result,select);
  if (state.contextLoading) return h.add(result,h.node('p','loading-note','正在读取这次调用的快照…'));
  if (state.contextError) return h.add(result,h.node('p','inline-error',state.contextError));
  const context=state.context;
  if (!context) return h.add(result,h.empty('尚未读取此调用','选择一次已采集的模型调用。'));
  const selection=context.selection || {};
  const run=array(detail.runs).find(item=>item.id===context.runId);
  const runStatus=context.status || run?.status;
  h.add(result,h.facts([context.provider==='demo'?'离线演示上下文':context.provider==='openclaw'?'模型请求上下文':'角色调用上下文',runStatus?`调用状态：${h.labelStatus?.(runStatus) || runStatus}`:'调用状态未附带']));
  h.add(result,h.facts([`采集 ${h.time(context.at)}`,`记忆版本 ${context.revision}`,`近期 ${array(selection.recent).length} 条`,`长期 ${array(selection.long).length} 条`]));
  if(Array.isArray(selection.core)) h.add(result,h.facts([`其中核心常驻 ${selection.core.length} 条`,`主题索引 ${array(selection.topics).length} 个`]));
  if(Array.isArray(selection.reasons)) {
    const labels={core:'核心常驻',legacy_core:'历史关键事实兼容选入',owner:'管理员设定',ongoing:'延续事项',recent:'近期经历',related:'与当前输入相关',semantic_related:'通过已验证版本的记忆关联选入'};
    const reasons=h.add(h.node('div'),selection.reasons.map(item=>h.add(h.node('div','record-row'),h.facts([item.key,labels[item.reason]||item.reason,Number.isFinite(item.score)?`相关分数 ${item.score}`:null]))));
    h.add(result,h.disclosure('本次记忆选择依据',reasons,`memory-selection-${context.id}`));
  }
  if(Array.isArray(selection.topics))h.add(result,h.disclosure(`本次可发现的主题 · ${selection.topics.length}`,h.add(h.node('div'),selection.topics.map(topic=>h.add(h.node('div','record-row'),h.paragraph(topic.topic),h.paragraph(array(topic.recallCues).join(' · '),'small-note'),sources(topic.sourceIds,h,`context-topic-${context.id}-${topic.topic}`)))),`memory-context-topics-${context.id}`));
  for (const [key,title] of [['recent','本次选入的近期记忆'],['long','本次选入的长期记忆']]) {
    const selected=h.node('div','readable-list');
    for (const memory of array(selection[key])) h.add(selected,h.add(h.node('div','record-row'),h.paragraph(memory.content),sources(memory.sourceIds,h,`context-${context.id}-${memory.id}`)));
    h.add(result,h.disclosure(`${title} · ${array(selection[key]).length}`,selected,`memory-context-${context.id}-${key}`));
  }
  h.add(result,h.disclosure('提交给模型适配器的角色提示',h.node('pre','raw-json memory-prompt',context.prompt || '未保存提示文本'),`memory-prompt-${context.id}`));
  return result;
}

function archiveView(state,h) {
  const result=h.add(h.node('div','memory-archive'),toolbar(state,h,true),h.paragraph('只检索角色实际接触过的经历，不包含全知剧情或其他人物的私密心理。搜索不会调用模型。','small-note'));
  const dates=h.node('div','memory-date-range');
  for (const [key,label] of [['from','开始日期'],['to','结束日期']]) {
    const input=h.node('input','filter-select'); input.type='date'; input.value=state[key] || ''; input.setAttribute('aria-label',label); input.dataset.focusKey=`memory-${key}`;
    input.addEventListener('change',()=>h.setMemoryDate?.(key,input.value)); h.add(dates,h.add(h.node('label'),h.node('span','small-note',label),input));
  }
  const run=h.button(state.searchLoading?'检索中…':'检索经历','memory-search-submit',()=>h.searchMemory?.(),'quiet'); run.disabled=Boolean(state.searchLoading)||!(state.query || '').trim(); h.add(result,h.add(dates,run));
  if (state.searchError) h.add(result,h.node('p','inline-error',state.searchError));
  const records=state.searchResults;
  if (records===null || records===undefined) h.add(result,h.empty('从一件事开始回想','输入关键词，查找当时实际留下的记录；可用日期缩小范围。'));
  else if (!records.length) h.add(result,h.empty('没有找到相关经历','尝试换个关键词或扩大日期范围；未找到不代表那件事发生过。'));
  else {
    h.add(result,h.paragraph(`已显示 ${records.length} 条${Number.isFinite(state.searchPage?.total)?` / 共 ${state.searchPage.total} 条`:''}`,'small-note'));
    for (const record of records) h.add(result,h.add(h.node('article','record-row'),h.facts([h.time(record.at),`记录 ${record.seq}`,record.truncated||record.excerpt?`匹配片段 · 原文 ${record.originalChars ?? '更多'} 字符`:null]),h.paragraph(record.text),h.source(record.id,`archive-${record.id}`,'阅读原文与前后文')));
    if(state.searchPage?.hasMore&&state.searchPage?.nextCursor){const more=h.button(state.searchLoading?'继续检索中…':'继续加载经历','memory-search-more',()=>h.loadMoreMemorySearch?.(),'quiet');more.disabled=Boolean(state.searchLoading);h.add(result,more);}
  }
  const archived=array(state.snapshot?.items).filter(item=>(item.effectiveLayer || item.layer)==='archive'&&(!state.query||[item.content,item.reason].join(' ').includes(state.query)));
  if (archived.length) h.add(result,h.disclosure(`归档记忆 · ${archived.length}`,h.add(h.node('div'),archived.map(item=>memoryCard(item,state.snapshot,h,Date.now()))),'memory-archived-items'));
  return result;
}

function jobSteps(job,h) {
  const steps=array(job.steps),body=h.node('div','memory-job-steps');
  if(!steps.length)return h.paragraph('此任务未记录只读查询与复核步骤。','small-note');
  h.add(body,h.facts([steps.some(step=>step.kind==='lookup')?null:'只读查询：未记录调用',steps.some(step=>step.kind==='review')?null:'记忆复核：未记录调用']));
  const kinds={lookup:'只读查询',consolidation:'归纳整理',review:'记忆复核'};
  for(const step of steps){
    const row=h.add(h.node('article','record-row'),h.add(h.node('div','record-heading'),h.node('strong','',kinds[step.kind]||step.kind),h.badge(JOBS[step.status]||step.status,step.status)),h.facts([h.time(step.startedAt),step.finishedAt?`结束 ${h.time(step.finishedAt)}`:null,step.usage?.model,Number.isFinite(step.usage?.inputTokens)?`输入 ${step.usage.inputTokens} tokens`:null,Number.isFinite(step.usage?.outputTokens)?`输出 ${step.usage.outputTokens} tokens`:null]));
    if(step.kind==='lookup')h.add(row,h.paragraph(step.input?.tool||'查询名称未记录','small-note'),step.output?h.facts([Number.isFinite(step.output.count)?`返回 ${step.output.count} 项`:null,...array(step.output.memoryKeys)]):null,sources(step.output?.entryIds,h,`step-${step.id}`));
    if(step.kind==='review'&&step.output)h.add(row,h.paragraph(step.output.summary),h.facts([Array.isArray(step.output.changedKeys)?`复核后保留 ${step.output.changedKeys.length} 项`:null,Array.isArray(step.output.removedKeys)?`移除提案 ${step.output.removedKeys.length} 项`:null]));
    if(step.error)h.add(row,h.paragraph(step.error,'inline-error'));
    if(step.input||step.output)h.add(row,h.disclosure('查询 / 复核的实际记录',h.node('pre','raw-json',JSON.stringify({input:step.input,output:step.output},null,2)),`memory-step-${step.id}`));
    h.add(body,row);
  }
  return body;
}

function auditView(snapshot,h) {
  const body=h.node('div','memory-audit');
  h.add(body,h.facts([`处理至经历 ${snapshot.cursor ?? 0}`,`当前版本 ${snapshot.revision ?? 0}`]));
  if (snapshot.migration) h.add(body,h.disclosure('历史记忆迁移',h.node('pre','raw-json',JSON.stringify(snapshot.migration,null,2)),'memory-migration'));
  const jobs=array(snapshot.jobs);
  if (!jobs.length) h.add(body,h.paragraph('尚无整理任务记录。','small-note'));
  for (const job of jobs) {
    const changes=array(snapshot.revisions).filter(change=>change.jobId===job.id);
    const row=h.add(h.node('article','record-row'),h.add(h.node('div','record-heading'),h.badge(JOBS[job.status] || job.status,job.status),h.node('time','',h.time(job.finishedAt || job.startedAt))),h.paragraph(job.summary || '尚未产生整理摘要'),h.facts([`经历 ${job.fromSeq}–${job.throughSeq}`,job.attempts?`尝试 ${job.attempts} 次`:null]),job.error?h.paragraph(job.error,'inline-error'):null);
    const detail=h.add(h.node('div'),jobSteps(job,h),changes.length?h.add(h.node('div'),h.node('h4','','已提交的记忆变更'),revisionList(changes,h)):h.paragraph('当前版本记录中没有此任务的已提交变更。','small-note'));
    if(job.proposal&&Array.isArray(job.proposal.changes)){
      const proposal=h.add(h.node('div'),h.paragraph('这是整理阶段保存的提案；是否最终生效，以已提交变更和任务结果为准。','small-note'),h.paragraph(job.proposal.summary));
      for(const [index,change]of job.proposal.changes.entries())h.add(proposal,h.add(h.node('article','record-row'),h.facts([change.key,change.operation==='archive'?'拟归档':change.operation==='supersede'?'拟替代':'拟更新']),h.paragraph(change.content),h.paragraph(change.reason,'small-note'),sources(change.sourceIds,h,`proposal-${job.id}-${index}`)));
      h.add(detail,h.disclosure(`整理提案 · ${job.proposal.changes.length} 项`,proposal,`memory-proposal-${job.id}`));
    }
    h.add(row,h.disclosure(`任务详情 · ${changes.length} 项可见变更`,detail,`memory-job-${job.id}`));h.add(body,row);
  }
  return h.disclosure('整理与版本变化',body,'memory-consolidation-audit');
}

function diagnosticsView(snapshot,h) {
  if(!snapshot.diagnostics)return null;
  const body=h.node('div','memory-diagnostics'),issues=array(snapshot.diagnostics.issues);
  h.add(body,h.paragraph('检查可核对的重复内容、日期、来源和上下文预算；不将文本相近直接认定为事实矛盾。','small-note'));
  if(!issues.length)h.add(body,h.paragraph('本次结构检查未发现问题；不代表已经通过语义准确性审查。','small-note'));
  for(const [index,issue]of issues.entries()){
    const row=h.add(h.node('article','record-row'),h.badge(issue.severity==='warning'?'需检查':'提示',issue.severity),h.paragraph(issue.message),h.facts(array(issue.keys)),sources(issue.sourceIds,h,`diagnostic-${index}`));
    const items=array(snapshot.items).filter(item=>array(issue.keys).includes(item.key));
    if(items.length)h.add(row,h.disclosure('检查涉及的条目',h.add(h.node('div'),items.map(item=>h.add(h.node('div','record-row'),h.paragraph(item.content),h.facts([item.key,`更新 ${h.time(item.updatedAt)}`]),sources(item.sourceIds,h,`issue-${index}-${item.id}`)))),`memory-issue-${index}`));
    h.add(body,row);
  }
  return h.disclosure(`记忆检查 · ${issues.length} 项`,body,'memory-diagnostics');
}

function matches(item,state){const query=(state.query||'').trim().toLocaleLowerCase('zh-CN');return(state.kind==='all'||!state.kind||item.kind===state.kind)&&(!query||[item.content,item.key,item.reason,item.topic,item.recallCue].join(' ').toLocaleLowerCase('zh-CN').includes(query));}

function activeLayerItems(snapshot,layer,now){
  return array(snapshot.items).filter(item=>item.status==='active'&&(item.effectiveLayer || item.layer)===layer&&(layer==='archive'||!(item.validUntil!=null&&item.retention!=='ongoing'&&item.validUntil<=now)));
}

function overviewView(detail,state,h,now){
  const snapshot=state.snapshot,body=h.node('div','memory-overview');
  const summary=h.node('div','memory-summary-line');
  for(const [layer,label]of [['long','长期留下'],['recent','近期保留'],['archive','已归档']]){
    const count=snapshot.counts?.[layer],loaded=activeLayerItems(snapshot,layer,now).length;
    const button=h.button('',`memory-summary-${layer}`,()=>h.switchMemoryTab?.(layer),'memory-summary-item');
    h.add(button,h.node('span','',label),h.node('strong','',Number.isFinite(count)?count:loaded),h.node('span','memory-summary-unit',Number.isFinite(count)?'条':'条已载入'));h.add(summary,button);
  }
  h.add(summary,h.node('span','memory-summary-note','保存数量不等于此刻想到的内容'));h.add(body,summary);
  const grid=h.node('div','memory-overview-grid');
  // The overview previews only entries named by the character-visible catalog when it is available.
  // Administrator-only history remains inspectable in the layer lists and audit disclosure.
  const discoverable=snapshot.catalog?new Set([...array(snapshot.catalog.core).map(item=>item.key),...array(snapshot.catalog.topics).flatMap(topic=>array(topic.keys))]):null;
  for(const [layer,title,note]of [['long','长久记住了什么','对人、生活和自己的稳定认识'],['recent','最近还记着什么','近期经历与仍在延续的事情']]){
    const raw=activeLayerItems(snapshot,layer,now),core=layer==='long'?array(snapshot.catalog?.core):[];
    const unique=new Map(core.map(item=>[item.key,item])),coreKeys=new Set(unique.keys());
    for(const item of raw)if(!unique.has(item.key))unique.set(item.key,item);
    const eligible=[...unique.values()].filter(item=>!discoverable||discoverable.has(item.key));
    const selected=eligible.slice(0,4),section=h.node('section',`memory-overview-section${eligible.length?'':' is-empty'}`);
    if(!eligible.length)grid.className='memory-overview-grid has-empty-layer';
    h.add(section,h.add(h.node('header','memory-section-heading'),h.add(h.node('div'),h.node('h3','',title),h.paragraph(note,'small-note')),h.button('查看全部 →',`memory-overview-${layer}`,()=>h.switchMemoryTab?.(layer),'quiet')));
    if(selected.length)h.add(section,selected.map(item=>memoryCard(item,snapshot,h,now,true,!coreKeys.has(item.key))));
    else h.add(section,h.empty(snapshot.counts?.[layer]===0?(layer==='long'?'尚无长期记忆':'尚无近期记忆'):'当前没有可展示的记忆',snapshot.counts?.[layer]>0?'已有保存条目，但当前可见目录未提供预览；可进入列表核对。':'整理后的内容会显示在这里。'));
    if(eligible.length>selected.length||snapshot.counts?.[layer]>selected.length)h.add(section,h.paragraph(`展示 ${selected.length} 条内容预览，更多内容见完整列表。`,'memory-preview-note'));
    h.add(grid,section);
  }
  h.add(body,grid);
  const changes=array(snapshot.revisions).filter(change=>change.before?.content!==change.after?.content||change.before?.layer!==change.after?.layer||change.before?.status!==change.after?.status).slice(0,5);
  const recent=h.node('section','memory-recent-changes');
  h.add(recent,h.add(h.node('header','memory-section-heading'),h.add(h.node('div'),h.node('h3','','最近记忆有什么变化'),h.paragraph('仅显示已经写入的变化。','small-note'))));
  for(const change of changes){
    const before=change.before,after=change.after;
    const label=!before?'新留下':after?.status==='suppressed'?'停止使用':after?.layer==='archive'&&before?.layer!=='archive'?'转为归档':after?.layer==='long'&&before?.layer!=='long'?'沉淀为长期':'更新记忆';
    const row=h.add(h.node('article','memory-change-preview'),h.add(h.node('div','record-heading'),h.node('span','memory-change-label',label),h.node('time','',h.time(change.at))),h.paragraph(after?.content || before?.content || '此项变更未保存正文'),change.reason?h.paragraph(change.reason,'small-note'):null);
    h.add(row,h.disclosure('查看变化前后与依据',revisionList([change],h),`memory-overview-change-${change.id}`));h.add(recent,row);
  }
  if(!changes.length)h.add(recent,h.paragraph('当前记录中还没有可展示的内容变化。整理任务与原始版本记录可在下方审查。','small-note'));
  h.add(body,recent);return body;
}

function longView(items,snapshot,state,h,now){
  const body=h.node('div','memory-catalog'),catalog=snapshot.catalog;
  if(!catalog)return h.add(body,h.paragraph('这些历史记录尚无核心 / 主题分类。','small-note'),items.map(item=>memoryCard(item,snapshot,h,now)));
  const coreKeys=new Set(array(catalog.core).map(item=>item.key));
  const core=array(catalog.core).filter(item=>matches(item,state));
  h.add(body,h.node('h3','memory-group-title',`核心常驻 · ${core.length}`),h.paragraph('经常带入思考的关键记忆；是否实际带入，以调用快照为准。','small-note'));
  h.add(body,core.length?h.add(h.node('div','memory-records'),core.map(item=>memoryCard(item,snapshot,h,now))):h.paragraph('当前筛选中没有核心常驻记忆。','small-note'));
  if(catalog.omitted?.core)h.add(body,h.paragraph(`${catalog.omitted.core} 条核心候选受预算限制未常驻，仍保留在主题中供检索。`,'small-note'));
  h.add(body,h.node('h3','memory-group-title','按需主题'),h.paragraph('主题用于发现和回想；其中的完整条目不因出现在此处就自动进入每次对话。','small-note'));
  const topics=array(catalog.topics),seen=new Set();
  for(const [index,topic]of topics.entries()){
    const topicItems=items.filter(item=>(item.topic||TOPICS[item.kind]||item.kind)===topic.topic);
    topicItems.forEach(item=>seen.add(item.key));
    const loaded=state.topics&&Object.hasOwn(state.topics,topic.topic)?state.topics[topic.topic]:null;
    const selected=loaded?array(loaded.items).filter(item=>matches(item,state)):topicItems;
    const content=h.add(h.node('div'),h.paragraph(array(topic.recallCues).join(' · '),'small-note'),sources(topic.sourceIds,h,`topic-${index}`));
    if(loaded?.error)h.add(content,h.paragraph(loaded.error,'inline-error'));
    if(loaded?.loading)h.add(content,h.node('p','loading-note','正在读取主题条目…'));
    if(loaded?.total!==null&&loaded?.total!==undefined)h.add(content,h.paragraph(`已读取 ${loaded.items.length} / 共 ${loaded.total} 条长期记忆${loaded.revision!==snapshot.revision?' · 此主题快照早于当前记忆版本，可重新读取':''}`,'small-note'));
    else if(h.loadMemoryTopic)h.add(content,h.paragraph('展开时按需读取此主题的长期记忆，不受首页条数限制。','small-note'));
    h.add(content,selected.map(item=>memoryCard(item,snapshot,h,now)));
    if(loaded&&!loaded.loading&&!selected.length)h.add(content,h.paragraph('此主题中没有符合当前筛选的长期记忆。','small-note'));
    if(h.loadMemoryTopic){const reload=h.button(loaded?'重新读取主题':'读取主题条目',`memory-topic-read-${topic.topic}`,()=>h.loadMemoryTopic(topic.topic),'quiet');reload.disabled=Boolean(loaded?.loading);h.add(content,reload);}
    if(loaded?.nextOffset!=null){const more=h.button('继续加载条目',`memory-topic-more-${topic.topic}`,()=>h.loadMemoryTopic?.(topic.topic,true),'quiet');more.disabled=Boolean(loaded.loading);h.add(content,more);}
    const disclosure=h.disclosure(`${topic.topic}${loaded?.total!=null?` · ${loaded.total} 条长期记忆`:topicItems.length?` · ${topicItems.length} 条预览`:''}`,content,`memory-topic-${topic.topic}`);
    disclosure.addEventListener('toggle',()=>{if(disclosure.open&&h.loadMemoryTopic&&!loaded)void h.loadMemoryTopic(topic.topic);});h.add(body,disclosure);
  }
  const remaining=items.filter(item=>!seen.has(item.key)&&!coreKeys.has(item.key));
  if(remaining.length)h.add(body,h.disclosure(`其他可检索条目 · ${remaining.length}`,h.add(h.node('div'),remaining.map(item=>memoryCard(item,snapshot,h,now))),'memory-other-topics'));
  if(!topics.length&&!remaining.length)h.add(body,h.paragraph('尚无按需主题。','small-note'));
  if(catalog.omitted?.topics)h.add(body,h.paragraph(`主题索引预算未包含 ${catalog.omitted.topics} 个主题；完整记忆仍可检索。`,'small-note'));
  return body;
}

function evidenceView(state,h){
  const evidence=state.evidence;if(!evidence)return null;
  const panel=h.node('aside','memory-evidence');panel.setAttribute('role','region');panel.setAttribute('aria-label','原始经历与前后文');
  h.add(panel,h.add(h.node('div','memory-evidence-heading'),h.node('h3','','原始经历与前后文'),h.button('关闭','memory-evidence-close',()=>h.closeMemoryEvidence?.(),'quiet')));
  const body=h.node('div','memory-evidence-scroll');body.dataset.scrollKey=`memory-evidence-${evidence.id}`;
  h.add(body,h.paragraph('只显示角色实际可见且未被屏蔽的记录；前后文按经历顺序排列。','small-note'));
  if(evidence.error)h.add(body,h.paragraph(evidence.error,'inline-error'));
  const first=array(evidence.pages)[0];
  const neighbor=(entry,label)=>h.add(h.node('article','record-row memory-neighbor'),h.facts([label,h.time(entry.at)]),h.paragraph(entry.text),h.source(entry.id,`neighbor-${entry.id}`,'阅读这条原文'));
  for(const entry of array(first?.entries).filter(entry=>entry.role==='before'))h.add(body,neighbor(entry,'前文'));
  const target=h.node('article','record-row memory-evidence-target');
  for(const page of array(evidence.pages))for(const entry of array(page.entries).filter(entry=>entry.role==='target'||entry.id===evidence.id))h.add(target,h.facts([h.time(entry.at),`字符 ${entry.offset ?? page.offset ?? 0}–${entry.nextOffset ?? entry.originalChars ?? page.originalChars ?? '?'}`]),h.paragraph(entry.text));
  if(evidence.pages?.length)h.add(body,target);
  if(evidence.loading)h.add(body,h.node('p','loading-note','正在读取原文…'));
  if(evidence.page?.hasMore&&evidence.page?.nextOffset!==undefined){const more=h.button(evidence.loading?'读取中…':'继续阅读原文','memory-evidence-more',()=>h.readMoreMemoryEvidence?.(),'quiet');more.disabled=Boolean(evidence.loading);h.add(body,more);}
  for(const entry of array(first?.entries).filter(entry=>entry.role==='after'))h.add(body,neighbor(entry,'后文'));
  h.add(panel,body);return panel;
}

export function renderMemoryView(detail,h,state={}) {
  if(h.openMemoryEvidence){const original=h.source;h={...h,source:(id,key,label='查看来源')=>!id?null:id==='owner'?original(id,key,label):h.button(label,`memory-source-${key}-${id}`,()=>h.openMemoryEvidence(id),'reference-link')};}
  const showPeople=hasQqPeople(detail);
  const tab=(state.tab==='people'&&showPeople)||['overview','context','recent','long','archive'].includes(state.tab)?state.tab:'overview';
  const result=h.add(h.node('div','secondary-view memory-view'),h.heading('角色记忆','了解角色留下了什么，以及这些认识如何变化。'),tabbar(h,tab,showPeople));
  result.dataset.scrollKey=`memory-${tab}`;
  if (tab==='people')return h.add(result,qqPeoplePanel(detail,h,state.query||''));
  if (state.error) h.add(result,h.node('p','inline-error',state.error));
  if (!state.snapshot) return h.add(result,h.empty(state.loading?'正在读取记忆':'尚未读取记忆',state.loading?'正在加载此角色的记忆记录。':'连接运行端后重试。'));
  const now=detail.status?.now ?? Date.now();
  if (tab==='overview') h.add(result,counterpartPanel(detail,h),overviewView(detail,state,h,now));
  else if (tab==='context') h.add(result,h.node('h3','memory-group-title','历史调用快照'),contextView(detail,state,h));
  else if (tab==='archive') h.add(result,archiveView(state,h));
  else {
    h.add(result,toolbar(state,h));
    const query=(state.query || '').trim().toLocaleLowerCase('zh-CN');
    const items=array(state.snapshot.items).filter(item=>item.status==='active'&&(item.effectiveLayer || item.layer)===tab&&matches(item,state));
    h.add(result,h.paragraph(`当前筛选 ${items.length} 条已载入记录${Number.isFinite(state.snapshot.counts?.[tab])?` · 已保存${tab==='long'?'长期':'近期'}记忆 ${state.snapshot.counts[tab]} 条`:''}${tab==='long'?' · 主题展开后可继续读取完整条目':''}`,'memory-list-status'));
    const records=h.node('div','readable-list memory-records');
    if(tab==='long'&&state.snapshot.catalog)h.add(records,longView(items,state.snapshot,state,h,detail.status?.now ?? Date.now()));
    else if (!items.length) h.add(records,h.empty(query?'没有符合条件的记忆':tab==='long'?'尚无长期记忆':'尚无近期记忆',query?'调整搜索词或分类。':'角色经历经整理后会出现在这里；不会用历史原文冒充整理结果。'));
    else if(tab==='long')h.add(records,longView(items,state.snapshot,state,h,detail.status?.now ?? Date.now()));
    else h.add(records,items.map(item=>memoryCard(item,state.snapshot,h,detail.status?.now ?? Date.now())));
    h.add(result,records);
  }
  const review=h.node('div','memory-review-content');
  if(state.snapshot.semantic)h.add(review,h.disclosure('后台语义关联',semanticPanel(state.snapshot.semantic,h),'memory-semantic'));
  h.add(review,diagnosticsView(state.snapshot,h),auditView(state.snapshot,h));
  h.add(result,h.disclosure('审查与维护记录',review,'memory-review'),evidenceView(state,h));
  return result;
}
