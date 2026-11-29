import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { renderCharacter } from '../public/admin/views.js';

class Element {
  tag:string; className:string; text:string; dataset:Record<string,string>={}; style:Record<string,string>={};
  attributes:Record<string,string>={}; children:Element[]=[]; open=false; scrollTop=0; scrollLeft=0;
  focusOptions:unknown;
  constructor(tag:string, className='', text:unknown=''){this.tag=tag;this.className=className;this.text=String(text??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  focus(options:unknown){this.focusOptions=options;}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
const flatten=(element:Element):Element[]=>[element,...element.children.flatMap(flatten)];
function ui(){
  const node=(tag:string,className='',text:unknown='')=>new Element(tag,className,text);
  const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};
  return {node,add,button:(label:string,key:string)=>{const result=node('button','',label);result.dataset.focusKey=key;return result;},
    badge:(label:string)=>node('span','badge',label),time:(value:unknown)=>value===undefined?'—':`时间${value}`,
    definition:(rows:any[])=>add(node('dl','definition-list'),rows.map(([label,value])=>add(node('div','definition-row'),node('dt','',label),node('dd','',value)))),
    empty:(title:string,description:string)=>node('div','',`${title} ${description}`),parsed:(value:any)=>typeof value==='string'?JSON.parse(value):value??{},
    details:()=>node('div'),online:true,busy:false,refreshing:false};
}
const relationship=(changes:Record<string,unknown>={})=>({subject:'用户',aspect:'competence',domain:'摄影',view:'谈构图时，他的意见值得认真听。',reason:'他具体指出了主体与背景之间的关系。',confidence:'supported',basis:'experience',expectation:'下次选片时愿意请他一起看。',at:200,...changes});
const detail=(relationships:unknown)=>({state:{emotion:{valence:0.2,arousal:0.4,energy:0.7},relationship:{trust:0.31,familiarity:0.5,affinity:0.37}},relationships});

test('concrete relationship views stay separate by person, aspect and scope with confidence and expectation',()=>{
  const first=relationship(),second=relationship({aspect:'reliability',domain:'约定时间',view:'约好的时间还需要再观察。',reason:'上次临时迟到，后来说明了原因。',confidence:'tentative',expectation:'下次确认一下能否准时。'}),third=relationship({subject:'邻居',aspect:'benevolence',domain:undefined,view:'他愿意帮忙。',confidence:'established'});
  const output=renderCharacter(detail({entries:[first,second,third],omitted:2,history:[]}),ui());
  for(const expected of ['关系与具体认识','用户','邻居','对能力的判断','摄影','履约与可靠','约定时间','暂时的判断','已有依据','较稳定的认识',first.view,first.reason,first.expectation,'另有 2 项未包含'])assert.ok(output.textContent.includes(expected),expected);
  assert.equal(flatten(output).filter(element=>element.className==='relationship-subject').length,2);
  const entries=flatten(output).filter(element=>element.className==='relationship-entry');
  assert.equal(entries.length,3);assert.doesNotMatch(entries[0].textContent,/约好的时间还需要再观察/);
  const legacy=flatten(output).find(element=>element.dataset.detailKey==='character-legacy-relationship')!;
  assert.equal(legacy.tag,'details');assert.equal(legacy.open,false);assert.match(legacy.textContent,/历史关系概览/);
  assert.equal(flatten(output).filter(element=>element.tag==='h3'&&element.text==='对用户的关系').length,0);
});

test('relationship disclosure retains old versus revised views and does not mix another domain into the history',()=>{
  const current=relationship({basis:'correction',view:'他是在建议改善构图，不是否定我的投入。'});
  const output=renderCharacter(detail({entries:[current],omitted:0,history:[
    {...current,seq:2,replacesSeq:1,current:true,available:true,previousView:'他可能并不重视我的作品。'},
    {...relationship(),seq:1,at:100,current:false,available:true,view:'他可能并不重视我的作品。'},
    {...relationship({domain:'旅行安排',view:'行程上我更愿意自己拿主意。'}),seq:3,current:true,available:true},
  ]}),ui());
  const expanded=flatten(output).find(element=>element.tag==='details'&&element.dataset.detailKey.startsWith('relationship-history-'))!;
  for(const expected of ['查看变化记录 · 2 条','修订前','这次看法','旧看法','当前看法','时间100','时间200','修正看法','他可能并不重视我的作品。'])assert.ok(expanded.textContent.includes(expected),expected);
  assert.doesNotMatch(expanded.textContent,/旅行安排|行程上我更愿意/);
  const other=flatten(output).find(element=>element.dataset.detailKey==='relationship-other-history')!;
  assert.match(other.textContent,/旅行安排/);
});

test('unavailable relationship history is administrative audit and never presented as a current view',()=>{
  const output=renderCharacter(detail({entries:[],omitted:0,history:[{...relationship({view:'这条看法的来源后来已撤销。'}),seq:4,current:true,available:false}]}),ui());
  assert.match(output.textContent,/当前没有进入自动回想的具体关系认识/);
  assert.match(output.textContent,/当前存档 · 角色不可回想/);
  assert.match(output.textContent,/仅供管理员审查/);
  assert.equal(flatten(output).filter(element=>element.className==='relationship-entry').length,0);
  assert.equal(flatten(output).find(element=>element.dataset.detailKey==='relationship-other-history')!.open,false);
});

test('legacy and empty data retain historical numeric overview without inventing detailed relationships',()=>{
  for(const relationships of [undefined,{entries:[],history:[],omitted:0}]){
    const output=renderCharacter(detail(relationships),ui());
    for(const expected of ['历史关系概览','尚不能说明','0.310','0.500','0.370'])assert.ok(output.textContent.includes(expected),expected);
    assert.equal(flatten(output).filter(element=>element.dataset.detailKey==='character-legacy-relationship').length,0);
    assert.equal(flatten(output).filter(element=>element.className==='relationship-entry').length,0);
    if(relationships)assert.match(output.textContent,/尚无具体关系记录/);
  }
});

test('emotion display separates known occurrence, uncertain historical origin and semantic change, with impulse independent of expression',()=>{
  const output=renderCharacter({state:{affect:{episodes:[
    {topic:'作品被评价',target:'朋友',label:'委屈',cause:'听到评价',feeling:'难过但也想理解',intensity:0.8,reason:'重新看待这句话',occurredAt:100,updatedAt:200},
    {topic:'交稿',target:'自己',label:'紧张',cause:'担心交稿',feeling:'想把事情做好',intensity:0.3,reason:'尚未完成',occurredAt:50,occurrenceEstimated:true,updatedAt:250},
  ],expression:{impulse:'想马上反驳',purpose:'先弄清对方的意思',manner:'放慢语速',disclosure:'先说自己不太理解',updatedAt:300}}}},ui());
  const emotions=flatten(output).filter(element=>element.className==='affect-entry');
  assert.equal(emotions.length,2);
  for(const expected of ['起因发生','时间100','最近变化','时间200'])assert.ok(emotions[0].textContent.includes(expected),expected);
  for(const expected of ['确切时间未记录','已有记录','时间50','最近变化','时间250'])assert.ok(emotions[1].textContent.includes(expected),expected);
  for(const expected of ['最初的冲动','想马上反驳','目的','先弄清对方的意思','作出选择','时间300'])assert.ok(output.textContent.includes(expected),expected);
});

test('polling with changed relationship content preserves open history, page scroll, history scroll and keyboard focus',()=>{
  const first=relationship(),last={...first,view:'看过更多作品后，我更愿意与他讨论摄影。',at:300};
  let root=renderCharacter(detail({entries:[first],history:[{...first,seq:1,current:true,available:true}],omitted:0}),ui());
  const open=flatten(root).find(element=>element.tag==='details'&&element.dataset.detailKey.startsWith('relationship-history-'))!;
  const summary=open.children[0],history=flatten(open).find(element=>element.className==='relationship-history')!;
  open.open=true;root.scrollTop=680;history.scrollTop=90;
  const document={activeElement:summary,querySelectorAll:(selector:string)=>flatten(root).filter(element=>selector==='[data-scroll-key]'?element.dataset.scrollKey!==undefined:
    selector==='details[open][data-detail-key]'?element.tag==='details'&&element.open&&element.dataset.detailKey!==undefined:
    selector==='details[data-detail-key]'?element.tag==='details'&&element.dataset.detailKey!==undefined:
    selector==='[data-focus-key]'?element.dataset.focusKey!==undefined:false)};
  const app=readFileSync(new URL('../public/admin/app.js',import.meta.url),'utf8');
  const source=app.slice(app.indexOf('function preserve(callback){'),app.indexOf('\nfunction helpers(){'));
  const preserve=vm.runInNewContext(`${source};preserve`,{document,HTMLInputElement:class{}});
  preserve(()=>{root=renderCharacter(detail({entries:[last],history:[{...last,seq:2,current:true,available:true,previousView:first.view},{...first,seq:1,current:false,available:true}],omitted:0}),ui());});
  const restored=flatten(root).find(element=>element.dataset.detailKey===open.dataset.detailKey)!;
  assert.equal(root.scrollTop,680);assert.equal(restored.open,true);
  assert.equal(flatten(restored).find(element=>element.className==='relationship-history')!.scrollTop,90);
  assert.equal(JSON.stringify(restored.children[0].focusOptions),JSON.stringify({preventScroll:true}));
  assert.match(restored.textContent,/看过更多作品后/);
});

test('continuity separates activity progress, unresolved concerns and exact common-ground claims',()=>{
  const activity={kind:'activity',topic:'整理照片',status:'blocked',why:'想把这组作品整理出来',currentChoice:'先找原始照片',lastOutcome:'还没找到底片',nextCondition:'找到底片后继续',at:300};
  const concern={kind:'concern',topic:'昨天的误会',status:'shelved',why:'还没有问清楚',currentChoice:'尊重对方先不聊',nextCondition:'对方愿意解释时再谈',at:400};
  const ground={subject:'用户',topic:'照片展览',status:'shared',fact:'已告诉对方展览日期，但没有得到回应。',reason:'终端确实显示了那条消息。',at:200};
  const output=renderCharacter({experienceThreads:{entries:[activity,concern],history:[],omitted:0},commonGround:{entries:[ground],history:[],omitted:0}},ui());
  for(const expected of ['活动的进展','仍然挂心的事','共同背景','遇到阻碍','暂时搁置','实际进展或结果','还没找到底片','再次关注的条件','已表达 · 未确认理解','投递、阅读、理解与同意分别看待'])assert.ok(output.textContent.includes(expected),expected);
  const cards=flatten(output).filter(element=>element.className.includes('continuity-panel'));
  assert.equal(cards.length,3);assert.doesNotMatch(cards[0].textContent,/昨天的误会/);assert.doesNotMatch(cards[1].textContent,/整理照片/);
});

test('relationship supporting words, counterexamples and unknown scope never appear as unqualified proof',()=>{
  const view=relationship({limits:'只听过自述，还没有看到实际结果。',evidenceOverview:{supporting:[{text:'我很擅长摄影。',at:100,kind:'their_words'}],counterexamples:[{text:'作品尚未实际展示。',at:150,kind:'observed',excerpt:true}],omitted:2}});
  const output=renderCharacter(detail({entries:[view],history:[],omitted:0}),ui());
  for(const expected of ['还不确定的部分','只听过自述','查看依据与反例','非独立证明','需要一起考虑的反例','仅展示片段','另有 2 段依据未展开'])assert.ok(output.textContent.includes(expected),expected);
  const disclosure=flatten(output).find(element=>element.dataset.detailKey?.startsWith('relationship-evidence-'))!;assert.equal(disclosure.open,false);
});

test('continuity refresh preserves disclosure, independent history scroll and focus across a status change',()=>{
  const first={subject:'用户',topic:'作品展',status:'shared',fact:'已说过时间，尚无回应。',reason:'有投递回执。',at:200};
  const snapshot=(entry:any,history:any[])=>({commonGround:{entries:[entry],history,omitted:0}});
  let root=renderCharacter(snapshot(first,[{...first,current:true,available:true,seq:1}]),ui());
  const open=flatten(root).find(element=>element.dataset.detailKey?.startsWith('continuity-ground-'))!,scroll=flatten(open).find(element=>element.className==='continuity-history')!;
  open.open=true;scroll.scrollTop=75;root.scrollTop=910;
  const document={activeElement:open.children[0],querySelectorAll:(selector:string)=>flatten(root).filter(element=>selector==='[data-scroll-key]'?element.dataset.scrollKey!==undefined:
    selector==='details[open][data-detail-key]'?element.tag==='details'&&element.open&&element.dataset.detailKey!==undefined:selector==='details[data-detail-key]'?element.tag==='details'&&element.dataset.detailKey!==undefined:selector==='[data-focus-key]'?element.dataset.focusKey!==undefined:false)};
  const app=readFileSync(new URL('../public/admin/app.js',import.meta.url),'utf8'),source=app.slice(app.indexOf('function preserve(callback){'),app.indexOf('\nfunction helpers(){'));
  const preserve=vm.runInNewContext(`${source};preserve`,{document,HTMLInputElement:class{}});
  const next={...first,status:'acknowledged',fact:'对方确认了时间，没有答应参加。',at:300};
  preserve(()=>{root=renderCharacter(snapshot(next,[{...next,current:true,available:true,seq:2,previousFact:first.fact},{...first,current:false,available:true,seq:1}]),ui());});
  const restored=flatten(root).find(element=>element.dataset.detailKey===open.dataset.detailKey)!;
  assert.equal(restored.open,true);assert.equal(root.scrollTop,910);assert.equal(flatten(restored).find(element=>element.className==='continuity-history')!.scrollTop,75);
  assert.deepEqual(JSON.parse(JSON.stringify(restored.children[0].focusOptions)),{preventScroll:true});assert.match(restored.textContent,/已明确回应 · 不代表同意/);
});

test('inaccessible continuity history stays in audit disclosure and never becomes a current item',()=>{
  const entry={subject:'用户',topic:'旧安排',status:'claimed',fact:'已撤销的来源曾说知道这件事。',reason:'仅供审查。',at:200,current:true,available:false};
  const output=renderCharacter({commonGround:{entries:[],history:[entry],omitted:0}},ui());
  assert.match(output.textContent,/本次没有可自动回想/);assert.match(output.textContent,/仅供审查 · 角色不可回想/);
  const other=flatten(output).find(element=>element.dataset.detailKey==='continuity-ground-other')!;assert.equal(other.open,false);
});
