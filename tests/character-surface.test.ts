import test from 'node:test';
import assert from 'node:assert/strict';
import { projectCharacterInput, projectCharacterConversation, projectCharacterProse, translateCharacterModelTurn } from '../src/character-surface.ts';
import { CONVERSATION_PERSON } from '../src/conversation-person.ts';

const zone='Asia/Shanghai', now=Date.parse('2026-09-21T07:35:00Z');
const UUID='6806fb1c-32d2-40e2-9a44-a0335817a15c';
const topic={id:'self.identity',path:'身份/INDEX.md',title:'身份与生活重心',summary:'我在澄湾生活。',kind:'topic',parentId:'self.core',revision:'SECRET_REVISION',scope:'identity',origin:'authored',recallCues:['生日']};
const detail={id:'self.identity.birthday',path:'身份/references/生日.md',title:'基本资料与生日',summary:'个人基本资料。',kind:'detail',parentId:'self.identity',revision:'SECRET_REVISION',body:'我的生日是7月23日。',bodyChars:12,bodyTruncated:false};
test('browsing opportunities retain their specific motive without exposing scheduler metadata or raw reasons',()=>{
  const project=(body:Record<string,unknown>)=>projectCharacterInput({persona:{timezone:zone},trigger:{kind:'wake',createdAt:now,body}},zone).input.trigger.body;
  const browsing=project({browsingReview:now,reason:'SECRET_HOST_REASON 已经读到一个热点'});
  assert.match(browsing.reason,/上网/);
  assert.match(browsing.reason,/还没打开/);
  assert.match(browsing.reason,/继续手头的事/);
  assert.doesNotMatch(JSON.stringify(browsing),/browsingReview|SECRET_HOST|已经读到|179/);
  for(const marker of [undefined,'fake',NaN,Infinity,-1]){
    assert.doesNotMatch(project({browsingReview:marker,reason:'上网 SECRET_HOST_REASON'}).reason,/上网|SECRET_HOST/);
  }
  const rest=project({browsingReview:now,restPeriodId:'PRIVATE_REST',plannedWakeAt:now});
  assert.match(rest.reason,/休息已结束/);assert.doesNotMatch(rest.reason,/上网/);
});
function fixture(){return {
  instanceId:'PRIVATE_INSTANCE',now,localTime:'2026/9/21 15:35:00',sleeping:false,
  time:{clock:{now,timezone:zone,localDateTime:'2026-09-21 15:35:00',localDate:'2026-09-21',weekday:'星期一',dayPeriod:'下午'},requiresSceneRevalidation:false,mind:{location:{status:'current',originalAt:now,originalLocalTime:'2026-09-21 15:35:00'}}},
  rest:{stage:'briefly_awake',sleeping:false,depth:0,inertia:0.4,periodId:UUID,revision:'SECRET_SLEEP',nextTransitionAt:now+60_000,plannedWakeAt:now+300_000,factors:{tension:.4,rumination:.3,seed:124,stateRevision:7}},notificationEnvironment:{mode:'vibrate',placement:'near',revision:21},
  persona:{id:'PRIVATE_PERSONA',name:'林澈',timezone:zone},state:{emotion:{valence:.5,arousal:.5,energy:.8,revision:7},relationship:{trust:.3,affinity:.4,familiarity:.5,version:27}},mind:{focus:'想起message 90的雨。',location:'家中',intentions:['去海边'],updatedAt:now,drives:{curiosity:.5}},
  trigger:{id:UUID,kind:'user_message',createdAt:now,body:{text:'明天去海边吧。',messageId:90,readBatchEventIds:['hidden'],receivedMessages:[{eventId:UUID,messageId:90,text:'明天去海边吧。',receivedAt:now,readAt:now}]}},
  recentExperience:[{id:'entry-private',seq:1917,at:now,kind:'psychology',sourceIds:['private-source'],actorId:'character',text:'我在message 90说过雨。',details:{revision:9}}],
  recentMessages:[{id:90,batchId:'PRIVATE_BATCH',direction:'out',ordinal:1,text:'雨一直下着。',createdAt:now,sourceEventId:UUID,reminderId:'PRIVATE_REMINDER'}],
  cognition:{mode:'package',revision:'PRIVATE_REV',resident:[{...topic,id:'self.core',title:'整体认识',kind:'package',summary:'我是林澈。',body:'UNREAD_ROOT_BODY'}],directory:[{...topic,body:'UNREAD_DIRECTORY_BODY'}],relevant:[],issues:[{code:'private',message:'PRIVATE_ERROR'}],budget:{residentBytes:323}},
  cast:[{id:'NPC_INTERNAL',name:'小陈',description:'楼下书店的店员。',privateThought:'UNSEEN_THOUGHT'}],availableTools:['read_cognition','search_experiences','read_experience','write_note'],
  memories:[],memoryContext:{revision:21,core:[{id:UUID,key:'PRIVATE_MEMORY_KEY',kind:'user_fact',topic:'对方的工作',content:'对方在书店工作。',sourceIds:['PRIVATE_SOURCE'],confidence:.9,occurredAt:now}],recent:[],long:[],index:[],topics:[{topic:'相处',keys:['PRIVATE_MEMORY_KEY'],sourceIds:[UUID],recallCues:['最近的交流']}]},
  intentionSourceIds:[`event:${UUID}`],intentionContext:{selfPlans:[{id:'intention:PRIVATE_INTENTION',text:'去海边',kind:'self_plan',status:'self_plan',sourceIds:[UUID],evidence:[]}],confirmedCommitments:[],unverifiedCommitments:[],entryReferences:{'entry-private':['private-source']}},
  reminders:[{id:'PRIVATE_REMINDER',sourceEventId:UUID,messageId:90,status:'pending',dueAt:now+1000,requestText:'一会儿提醒我',deliveryText:'时间到了。'}],previousError:'OpenClaw SECRET_STACK: '+UUID,
};}
const turn=(actions:any[]=[])=>({psychology:{text:'想一想。'},speech:[],actions,nextWakeMinutes:15});
const toolTurn=(tool:string,args:Record<string,string>)=>turn([{kind:'tool',tool,args}]);
function withReceipt(base:any,tool:string,output:any,args:any={}){base.trigger={id:UUID,kind:'tool_result',createdAt:now,body:{tool,args,output,status:'succeeded',actionId:UUID,fullRecord:{eventId:UUID}}};return base;}

test('sticker and avatar receipts expose usable names and truthful outcomes without media or account identifiers',()=>{
  for(const tool of ['search_stickers','list_avatar_images']){
    const data=withReceipt(fixture(),tool,{items:[{title:'困困猫',description:'素材描述：打哈欠',tags:['困'],understanding:'仅描述',id:'PRIVATE_ASSET',sourceKey:'PRIVATE_CAPTURE',file:'/private/PRIVATE_FILE'}],note:'取得图片不代表发出。'},{query:'困',limit:'2'});
    const shown=projectCharacterInput(data,zone).input.trigger.body;
    assert.equal(shown.output.items[0].title,'困困猫');assert.doesNotMatch(JSON.stringify(shown),/PRIVATE_/);
  }
  const data=withReceipt(fixture(),'set_qq_avatar',{title:'我的生活照',note:'QQ 已确认头像更换',assetId:'PRIVATE_ASSET',botId:'PRIVATE_ACCOUNT',file:'/private/PRIVATE_FILE'},{title:'我的生活照'});
  const shown=projectCharacterInput(data,zone).input.trigger.body;assert.equal(shown.output.title,'我的生活照');assert.doesNotMatch(JSON.stringify(shown),/PRIVATE_/);
  data.trigger.body.status='unknown';assert.equal(projectCharacterInput(data,zone).input.trigger.body.note,'尚不能确认这次操作是否完成。');
});

test('character surface strictly drops persistence, scheduling, private fields and unselected cognition bodies',()=>{
  const data=fixture(),before=structuredClone(data),{input,references}=projectCharacterInput(data,zone),encoded=JSON.stringify(input);
  for(const hidden of ['PRIVATE_','SECRET_','UNREAD_','UNSEEN_',UUID,'message 90','"id":','"seq":','"revision":','"sourceIds":','"path":','"batchId":','"nextTransitionAt":','OpenClaw'])assert.ok(!encoded.includes(hidden),hidden);
  assert.equal(input.cognition.resident[0].summary,'我是林澈。');assert.equal(input.cognition.directory[0].title,topic.title);
  assert.equal(input.recentMessages[0].at,'2026-09-21 15:35:00');assert.equal(input.rest.plannedWakeAt,'2026-09-21 15:40:00');assert.equal(input.rest.factors.tension,.4);
  assert.equal(input.trigger.body.text,'明天去海边吧。');assert.equal(references.sources[0].id,`event:${UUID}`);assert.deepEqual(data,before);
});

test('authentic user quotations are never rewritten while old model engineering prose is naturalized',()=>{
  const data=fixture(),text=`用户在询问 message 90，UUID 是 ${UUID}`;data.trigger.body.text=text;data.recentMessages=[{...data.recentMessages[0],direction:'in',text}];
  const {input}=projectCharacterInput(data,zone);assert.equal(input.trigger.body.text,text);assert.equal(input.recentMessages[0].text,text);
  assert.equal(projectCharacterProse('明天赴约。〔历史约定核对 intention:afce27：原日期已过，结果未知〕'),'明天赴约。〔旧约定：原日期已过，结果未知〕');
  assert.equal(projectCharacterProse('[基本资料与生日](references/生日.md)；[网页](https://example.com/a.md)'),'基本资料与生日；[网页](https://example.com/a.md)');
});

test('cognition reads use shown titles and topic names and preserve actual bounded bodies',()=>{
  const data=withReceipt(fixture(),'read_cognition',{entry:detail,hasMore:true,nextOffset:12,offset:0,originalChars:100,revision:'SECRET_REVISION'},{id:detail.id});
  const {input,references}=projectCharacterInput(data,zone),receipt=input.trigger.body;
  assert.equal(receipt.output.entry.body,detail.body);assert.equal(receipt.output.entry.bodyTruncated,false);assert.equal(receipt.output.entry.bodyChars,12);assert.equal(receipt.output.nextOffset,12);
  assert.deepEqual(receipt.args,{title:detail.title,topic:topic.title});
  const decoded:any=translateCharacterModelTurn(toolTurn('read_cognition',{title:detail.title,topic:topic.title,offset:'12'}),references);
  assert.deepEqual(decoded.actions[0].args,{id:detail.id,offset:'12'});
  assert.deepEqual((translateCharacterModelTurn(toolTurn('list_cognition',{topic:topic.title,limit:'5'}),references) as any).actions[0].args,{parentId:topic.id,limit:'5'});
  assert.throws(()=>translateCharacterModelTurn(toolTurn('read_cognition',{id:detail.id}),references),/标题/);
  assert.throws(()=>translateCharacterModelTurn(toolTurn('read_cognition',{title:'没有读到的认识'}),references),/先查找/);
});

test('duplicate cognition titles require the observed topic and never choose arbitrarily',()=>{
  const data=fixture();data.cognition.directory.push({...topic,id:'self.other',title:'另一个主题'});
  const entries=[detail,{...detail,id:'self.other.birthday',parentId:'self.other'}];
  const {references}=projectCharacterInput(withReceipt(data,'search_cognition',{entries,hasMore:false},{query:'生日'}),zone);
  assert.throws(()=>translateCharacterModelTurn(toolTurn('read_cognition',{title:detail.title}),references),/重名/);
  assert.equal((translateCharacterModelTurn(toolTurn('read_cognition',{title:detail.title,topic:'另一个主题'}),references) as any).actions[0].args.id,'self.other.birthday');
});

test('experience excerpts are addressed by actual passage and time, with opaque cursor kept only on host',()=>{
  const cursor='SECRET_CURSOR',entry={id:'private-experience',seq:20,at:now,kind:'perception',text:'他把钱包还给了我。',sourceEventId:UUID,sourceIds:[UUID],excerpt:true,offset:30,nextOffset:42,originalChars:60,truncated:true};
  const {input,references}=projectCharacterInput(withReceipt(fixture(),'search_experiences',{entries:[entry],hasMore:true,nextCursor:cursor,total:3,asOf:now},{query:'钱包',from:String(now-1000)}),zone);
  assert.ok(!JSON.stringify(input).includes(cursor));assert.equal(input.trigger.body.output.canContinue,true);
  const decoded:any=translateCharacterModelTurn(toolTurn('read_experience',{passage:entry.text,at:'2026-09-21 15:35:00',offset:'42',before:'1'}),references);
  assert.deepEqual(decoded.actions[0].args,{id:entry.id,offset:'42',before:'1'});
  const search:any=translateCharacterModelTurn(toolTurn('search_experiences',{query:'钱包',from:'2026-09-21 15:34:59',continue:'true'}),references);
  assert.deepEqual(search.actions[0].args,{query:'钱包',from:String(now-1000),cursor});
  assert.throws(()=>translateCharacterModelTurn(toolTurn('search_experiences',{query:'未知',continue:'true'}),references),/重新查找/);
  assert.throws(()=>translateCharacterModelTurn(toolTurn('search_experiences',{query:'钱包',cursor}),references),/内部游标/);
  assert.throws(()=>translateCharacterModelTurn(toolTurn('read_experience',{id:entry.id}),references),/片段原文/);
  assert.throws(()=>translateCharacterModelTurn(toolTurn('read_experience',{passage:'不是返回的原文'}),references),/先查找/);
});

test('identical remembered excerpts require distinguishing time, preserving character-level offsets',()=>{
  const entries=[{id:'e1',at:now,text:'今天下雨。',kind:'perception',offset:123,nextOffset:129},{id:'e2',at:now-1000,text:'今天下雨。',kind:'perception',offset:123,nextOffset:129}];
  const {references}=projectCharacterInput(withReceipt(fixture(),'search_experiences',{entries,hasMore:false},{query:'雨'}),zone);
  assert.throws(()=>translateCharacterModelTurn(toolTurn('read_experience',{passage:'今天下雨。'}),references),/重复/);
  const decoded:any=translateCharacterModelTurn(toolTurn('read_experience',{passage:'今天下雨。',at:'2026-09-21 15:34:59',offset:'129'}),references);
  assert.equal(decoded.actions[0].args.id,'e2');assert.equal(decoded.actions[0].args.offset,'129');
});

test('raw tool errors and unknown tool metadata cannot enter character perception',()=>{
  const base=withReceipt(fixture(),'read_note',{error:`SECRET_STACK ${UUID}`,path:'/private/secret'},{});base.trigger.body.status='failed';base.trigger.body.error='OpenClaw SECRET_PROVIDER';
  const {input}=projectCharacterInput(base,zone);assert.deepEqual(input.trigger.body,{tool:'read_note',status:'failed',note:'这次操作没有完成，原因尚不能确认。'});
  const unknown=projectCharacterInput(withReceipt(fixture(),'other',{id:UUID,text:'PRIVATE_UNKNOWN_OUTPUT'}),zone).input.trigger.body;
  assert.equal(unknown.output,undefined);assert.ok(!JSON.stringify(unknown).includes('PRIVATE_'));
});

test('understanding recall rebuilds host notes and keeps actual quoted prose unchanged',()=>{
  const hostNote='管理员已将这条记录移出有效认识；历史迁移审计保存在数据库 source_ids。';
  const original='上次解释过后，我对她的用意多理解了一些。';
  const raw={subject:'小岚',kind:'person',at:now,text:original,passage:original,status:'reconsidered',revisionNote:hostNote,note:hostNote,
    sourceEvidence:[{id:'remembered-user',at:now,kind:'user_message',text:'我说的是数据库迁移，管理员会保留审计记录。',understandingQuote:true}],sourceEvidenceNote:hostNote,sourceEvidenceBasis:'quoted'};
  const projected=projectCharacterInput(withReceipt(fixture(),'read_understanding',raw,{subject:'小岚'}),zone);
  const output=projected.input.trigger.body.output;
  assert.equal(output.text,original);assert.equal(output.sourceEvidence[0].text,raw.sourceEvidence[0].text,'authentic technical discussion remains ordinary message content');
  assert.match(output.revisionNote,/后来已经重新考虑过/);
  for(const value of [output.note,output.revisionNote,output.sourceEvidenceNote])assert.doesNotMatch(value,/管理员|移出|迁移|审计|数据库|source_ids|read_experience/);
  assert.ok(!JSON.stringify(projected.input).includes('sourceEvidenceBasis'));
  const legacy=structuredClone(raw);delete (legacy as any).sourceEvidenceBasis;
  const fallback=projectCharacterInput(withReceipt(fixture(),'read_understanding',legacy,{subject:'小岚'}),zone).input.trigger.body.output;
  assert.ok(!JSON.stringify(fallback).includes(hostNote));assert.match(fallback.sourceEvidenceNote,/没有记下究竟哪句话/);
});

test('automatic understanding previews cannot replay old administration notes as self-knowledge',()=>{
  const data:any=fixture(),hostNote='管理员已移出这条记录；迁移审计仅用于数据库校验。';
  data.understandings={subjects:[{subject:'自己',kind:'self',latest:'想起自己有时需要先整理再说。',latestAt:now,latestContent:'conclusion',latestNote:hostNote,
    recent:[{at:now-1000,text:'那次交流让我意识到自己说得太急了。',status:'reconsidered',note:hostNote,revisionNote:hostNote}]}],omitted:0};
  const input=projectCharacterInput(data,zone).input;
  assert.equal(input.understandings.subjects[0].latest,data.understandings.subjects[0].latest);
  assert.match(input.understandings.subjects[0].latestNote,/当时的这句结论/);
  assert.match(input.understandings.subjects[0].recent[0].revisionNote,/重新考虑过/);
  assert.ok(!JSON.stringify(input).includes(hostNote));
});

test('known tool failures retain recoverable distinctions without leaking host errors or paths',()=>{
  const cases=[
    {tool:'read_note',args:{path:'missing.md'},error:"ENOENT: no such file, lstat '/private/SECRET_HOST/missing.md'",match:/没有找到这份笔记/,retry:false},
    {tool:'read_note',args:{path:'linked.md'},error:'笔记路径不能包含符号链接 SECRET_HOST',match:/这处笔记位置不能访问/,retry:false},
    {tool:'fetch_page',args:{url:'https://example.com'},error:'网页地址不在已授权的 HTTPS 主机列表中 SECRET_HOST',match:/不能打开这个网页/,retry:false},
    {tool:'fetch_page',args:{url:'https://example.com'},error:'网页读取超过 12 秒总时限 SECRET_HOST',match:/暂时没有响应/,retry:true},
    {tool:'fetch_page',args:{url:'https://example.com'},error:'网页返回 HTTP 404；不自动跟随重定向 SECRET_HOST',match:/没有找到这个网页/,retry:false},
    {tool:'write_note',args:{path:'draft.md'},error:'UNKNOWN_SECRET_HOST_STACK',match:/原因尚不能确认/,retry:false},
  ];
  for(const item of cases){const data=withReceipt(fixture(),item.tool,{error:item.error},item.args);data.trigger.body.status='failed';
    const receipt=projectCharacterInput(data,zone).input.trigger.body;
    assert.match(receipt.note,item.match);assert.deepEqual(receipt.args,item.args);assert.ok(!JSON.stringify(receipt).includes('SECRET_HOST'));
    assert.equal(receipt.note.includes('稍后再试'),item.retry);
  }
  const data=withReceipt(fixture(),'read_note',{error:'路径无效'},{path:'/private/SECRET_HOST/file.md'});data.trigger.body.status='failed';
  assert.ok(!JSON.stringify(projectCharacterInput(data,zone).input.trigger.body).includes('SECRET_HOST'));
});

test('actual note contents and resource address remain usable without write hashes',()=>{
  const note=projectCharacterInput(withReceipt(fixture(),'write_note',{path:'notes/my-note.txt',sha256:'SECRET_HASH',bytes:52,executedAt:now},{path:'notes/my-note.txt',content:'今天的备忘。'}),zone).input.trigger.body;
  assert.equal(note.output.path,'notes/my-note.txt');assert.equal(note.args.content,'今天的备忘。');assert.ok(!JSON.stringify(note).includes('SECRET_HASH'));
  const text=`这是用户保存的文本和 ${UUID}`;
  const read=projectCharacterInput(withReceipt(fixture(),'read_note',{path:'notes/my-note.txt',content:text},{path:'notes/my-note.txt'}),zone).input.trigger.body;
  assert.equal(read.output.content,text);
});

test('notifications reveal only actual notification list; inbox reads have no backend identifiers',()=>{
  const notified=projectCharacterInput(withReceipt(fixture(),'check_notifications',{notifications:[{eventId:UUID,receivedAt:now,sender:'用户',text:'SECRET_UNREAD_BODY'}],unreadCount:1}),zone).input.trigger.body;
  assert.deepEqual(notified.output.notifications,[{sender:'正在通信的对方',receivedAt:'2026-09-21 15:35:00'}]);
  const read=projectCharacterInput(withReceipt(fixture(),'read_messages',{messages:[{eventId:UUID,messageId:90,receivedAt:now,readAt:now,text:'你好'}],remainingUnread:0}),zone).input.trigger.body;
  assert.equal(read.output.messages[0].text,'你好');assert.ok(!JSON.stringify(read).includes(UUID));assert.equal(read.output.remainingUnread,0);
});

test('actor natural names restore known internal targets without accepting guessed actor IDs',()=>{
  const {references}=projectCharacterInput(fixture(),zone),raw={...turn([{kind:'embodied',mode:'interaction',target:'小陈',text:'递过书。'}]),speech:[{to:'小陈',text:'谢谢你。'},{to:'user',text:'刚才借到书了。'}]};
  const before=structuredClone(raw),decoded:any=translateCharacterModelTurn(raw,references);
  assert.equal(decoded.actions[0].targetId,'NPC_INTERNAL');assert.equal(decoded.speech[0].to,'NPC_INTERNAL');assert.equal(decoded.speech[1].to,'user');assert.deepEqual(raw,before);
  assert.throws(()=>translateCharacterModelTurn({...turn(),speech:[{to:'NPC_INTERNAL',text:'谢谢'}]},references),/先查找/);
  assert.throws(()=>translateCharacterModelTurn(turn([{kind:'embodied',mode:'interaction',targetId:'NPC_INTERNAL',text:'递书'}]),references),/target/);
});

test('people with the same name use observed descriptions consistently for speech and interaction',()=>{
  const data=fixture();data.cast=[{id:'person-a',name:'路人',description:'穿灰外套的年轻人'},{id:'person-b',name:'路人',description:'提购物袋的老人'}] as any;
  data.recentExperience.push({id:'past-speech',kind:'speech',at:now,text:'谢谢你。',details:{to:'person-b'}} as any);
  const {input,references}=projectCharacterInput(data,zone);
  assert.deepEqual(input.cast.map((actor:any)=>actor.name),['路人（穿灰外套的年轻人）','路人（提购物袋的老人）']);
  assert.equal(input.recentExperience.at(-1).to,'路人（提购物袋的老人）');
  const model={...turn([{kind:'embodied',mode:'interaction',target:input.cast[0].name,text:'向他递出钱包。'}]),speech:[{to:input.cast[1].name,text:'谢谢你。'}]};
  const decoded:any=translateCharacterModelTurn(model,references);
  assert.equal(decoded.actions[0].targetId,'person-a');assert.equal(decoded.speech[0].to,'person-b');
  assert.throws(()=>translateCharacterModelTurn({...turn(),speech:[{to:'路人',text:'谢谢'}]},references),/先查找/);
  assert.ok(!JSON.stringify(input).includes('person-a'));assert.ok(!JSON.stringify(input).includes('person-b'));
});

test('an NPC named user never collides with the real-user delivery address',()=>{
  const data=fixture();data.cast=[{id:'person-user',name:'user',description:'取这个网名的书店店员'}] as any;
  const {input,references}=projectCharacterInput(data,zone);
  assert.notEqual(input.cast[0].name,'user');
  const decoded:any=translateCharacterModelTurn({...turn(),speech:[{to:input.cast[0].name,text:'向店员道谢。'},{to:'user',text:'给通信对象的话。'}]},references);
  assert.equal(decoded.speech[0].to,'person-user');assert.equal(decoded.speech[1].to,'user');
});

test('neutral partner reference preserves delivery identity and does not infer identity from mentions',()=>{
  const data=fixture();data.cast=[{id:'npc-same-label',name:CONVERSATION_PERSON,description:'这是路人的网名'}] as any;
  data.trigger.body.text='我是用户体验设计师。我的朋友小雨说可以叫他阿雨。';
  const before=structuredClone(data),{input,references}=projectCharacterInput(data,zone);
  assert.equal(input.trigger.body.text,data.trigger.body.text);
  assert.notEqual(input.cast[0].name,CONVERSATION_PERSON);
  const decoded:any=translateCharacterModelTurn({...turn(),speech:[{to:CONVERSATION_PERSON,text:'还不知道该怎么称呼你。'},{to:input.cast[0].name,text:'你好。'}]},references);
  assert.equal(decoded.speech[0].to,'user');assert.equal(decoded.speech[1].to,'npc-same-label');
  assert.throws(()=>translateCharacterModelTurn({...turn(),speech:[{to:'小雨',text:'你好。'}]},references),/先查找/);
  assert.deepEqual(data,before);
});

test('neutral understanding lookup maps to the existing archive including continuation after restart',()=>{
  const data=withReceipt(fixture(),'search_understandings',{entries:[{subject:'用户',kind:'person',text:'还在慢慢认识这个人。',passage:'还在慢慢认识这个人。',at:now}],total:2,hasMore:true,nextOffset:1,asOf:now},{subject:'用户',kind:'person',query:'认识'});
  const {input,references}=projectCharacterInput(data,zone);
  assert.equal(input.trigger.body.output.entries[0].subject,CONVERSATION_PERSON);
  assert.equal(input.trigger.body.args.subject,CONVERSATION_PERSON);
  const search:any=translateCharacterModelTurn(toolTurn('search_understandings',{subject:CONVERSATION_PERSON,kind:'person',query:'认识',continue:'true'}),references);
  assert.deepEqual(search.actions[0].args,{subject:'用户',kind:'person',query:'认识',asOf:String(now),offset:'1'});
  const read:any=translateCharacterModelTurn(toolTurn('read_understanding',{subject:CONVERSATION_PERSON,kind:'person',passage:'还在慢慢认识这个人。'}),references);
  assert.equal(read.actions[0].args.subject,'用户');assert.equal(read.actions[0].args.at,String(now));
  const relationship:any=translateCharacterModelTurn(toolTurn('recall_relationships',{subject:CONVERSATION_PERSON}),references);
  assert.equal(relationship.actions[0].args.subject,'用户');
  const continuity:any=translateCharacterModelTurn(toolTurn('recall_continuity',{query:CONVERSATION_PERSON,kind:'common_ground'}),references);
  assert.equal(continuity.actions[0].args.query,'用户');
  const ordinaryQuery:any=translateCharacterModelTurn(toolTurn('recall_continuity',{query:'用户体验研究报告',kind:'threads'}),references);
  assert.equal(ordinaryQuery.actions[0].args.query,'用户体验研究报告');
});

test('already archived generic previews stay marked incomplete without exposing serialized metadata',()=>{
  const {input}=projectCharacterInput(withReceipt(fixture(),'read_note',{truncated:true,preview:'{"actionId":"SECRET_ACTION","content":"hello',originalBytes:99_000},{path:'notes/旧笔记.txt'}),zone);
  assert.equal(input.trigger.body.status,'succeeded');assert.equal(input.trigger.body.output.truncated,true);
  assert.equal(input.trigger.body.args.path,'notes/旧笔记.txt');assert.ok(!JSON.stringify(input).includes('SECRET_ACTION'));
  assert.match(input.trigger.body.output.note,/不要把未显示的内容当作空白/);
});

test('intention references translate only actually supplied evidence, preserving ambiguity and trigger aliases',()=>{
  const data=fixture(),oldId='external-duplicate';data.intentionSourceIds.push(oldId);data.recentExperience.push({id:oldId,seq:25,at:now,kind:'perception',sourceIds:[],actorId:'user',text:'明天去海边吧。',details:{originalAt:now}} as any);
  const {references}=projectCharacterInput(data,zone),raw={...turn(),psychology:{text:'决定赴约',intentions:['明天去海边'],intentionLinks:[{text:'明天去海边',continues:'去海边',sources:['明天去海边吧。'],kind:'external_commitment'}]}};
  const decoded:any=translateCharacterModelTurn(raw,references);assert.equal(decoded.psychology.intentionLinks[0].continues,'intention:PRIVATE_INTENTION');assert.deepEqual(decoded.psychology.intentionLinks[0].sourceIds,[`event:${UUID}`]);
  assert.throws(()=>translateCharacterModelTurn({...turn(),psychology:{intentionLinks:[{sourceIds:[`event:${UUID}`]}]}},references),/sources/);
  assert.throws(()=>translateCharacterModelTurn({...turn(),psychology:{intentionLinks:[{sources:['并未提供的约定']}]}},references),/先查找/);
  data.recentExperience[1].at=now-1000;data.recentExperience[1].details={originalAt:now-1000};
  assert.throws(()=>translateCharacterModelTurn(raw,projectCharacterInput(data,zone).references),/重复/);
});

test('a natural current-message reference is limited to a self plan from one actual visible input',()=>{
  const data=fixture();delete (data.trigger.body as any).receivedMessages;
  const raw={...turn(),psychology:{text:'想听得更清楚',intentions:['问清楚'],intentionLinks:[{text:'问清楚',kind:'self_plan',sources:['当前用户消息']}]}};
  const refs=projectCharacterInput(data,zone).references;
  const translated:any=translateCharacterModelTurn(raw,refs);
  assert.deepEqual(translated.psychology.intentionLinks[0].sourceIds,[`event:${UUID}`]);
  assert.throws(()=>translateCharacterModelTurn({...raw,psychology:{...raw.psychology,intentionLinks:[{...raw.psychology.intentionLinks[0],kind:'external_commitment'}]}},refs),/先查找/);
  assert.throws(()=>translateCharacterModelTurn(raw,projectCharacterInput(fixture(),zone).references),/先查找/);
  const unseen=structuredClone(data);unseen.intentionSourceIds=[];
  assert.throws(()=>translateCharacterModelTurn(raw,projectCharacterInput(unseen,zone).references),/先查找/);
  assert.ok(!JSON.stringify(projectCharacterInput(data,zone).input).includes('currentSingleInput'));
});

test('memory natural topic keeps matching kind and derives stable host-only keys for new topics',()=>{
  const {references}=projectCharacterInput(fixture(),zone);
  const raw={...turn(),psychology:{text:'记下来',memories:[{kind:'user_fact',topic:'对方的工作',content:'对方仍在书店工作',confidence:1}]}};
  assert.equal((translateCharacterModelTurn(raw,references) as any).psychology.memories[0].key,'PRIVATE_MEMORY_KEY');
  raw.psychology.memories[0].kind='impression';const key=(translateCharacterModelTurn(raw,references) as any).psychology.memories[0].key;
  assert.notEqual(key,'PRIVATE_MEMORY_KEY');assert.match(key,/^topic:[0-9a-f]{32}$/);assert.equal((translateCharacterModelTurn(raw,references) as any).psychology.memories[0].key,key);
});

test('conversation projection keeps subjective focus and interruption contents without episode bookkeeping',()=>{
  const raw={enabled:true,inboundRevision:32,maxAutomaticSteps:8,newerInputCount:1,preferredScope:'brief',episode:{id:UUID,revision:2,rootEventId:UUID,status:'continue',focus:'话还没说完',draft:'我还想解释一下',openPoints:['举个例子'],step:3,automaticSteps:2,inboundRevision:32,waitingActionId:UUID,nextAt:now},newerInputs:[{eventId:UUID,at:now,text:'先等等'}]};
  const out=projectCharacterConversation(raw,zone);assert.deepEqual(out.episode,{status:'continue',focus:'话还没说完',draft:'我还想解释一下',openPoints:['举个例子']});
  assert.deepEqual(out.newerInputs,[{text:'先等等',at:'2026-09-21 15:35:00'}]);assert.ok(!JSON.stringify(out).includes(UUID));
});

test('failed recall output cannot grant access to a title that was never shown',()=>{
  const data=withReceipt(fixture(),'search_cognition',{entries:[detail],error:'SECRET_ERROR'},{query:'生日'});data.trigger.body.status='failed';
  const {input,references}=projectCharacterInput(data,zone);assert.ok(!JSON.stringify(input).includes(detail.title));
  assert.throws(()=>translateCharacterModelTurn(toolTurn('read_cognition',{title:detail.title}),references),/先查找/);
});

test('experience search cannot smuggle serialized tool hashes, errors, metadata or NPC IDs back into context',()=>{
  const entries=[
    {id:'old-tool',at:now,kind:'tool_result',text:'write_note 实际执行结果：succeeded。\n'+JSON.stringify({tool:'write_note',status:'succeeded',output:{path:'notes/回忆.txt',sha256:'SECRET_HASH',bytes:80,actionId:UUID}})},
    {id:'old-error',at:now,kind:'tool_result',text:JSON.stringify({tool:'fetch_page',status:'failed',output:{error:`SECRET_STACK ${UUID}`}})},
    {id:'old-speech',at:now,kind:'speech',text:'谢谢你。\n'+JSON.stringify({to:'NPC_INTERNAL',disposition:'simulation',revision:50})},
    {id:'partial-receipt',at:now,kind:'tool_result',offset:150,truncated:true,text:'"sha256":"SECRET_HASH","sourceEventId":"'+UUID+'"}'},
  ];
  const {input,references}=projectCharacterInput(withReceipt(fixture(),'search_experiences',{entries,hasMore:false},{query:'写笔记'}),zone),encoded=JSON.stringify(input);
  for(const hidden of ['SECRET_HASH','SECRET_STACK',UUID,'NPC_INTERNAL','sourceEventId','sha256'])assert.ok(!encoded.includes(hidden),hidden);
  assert.match(input.trigger.body.output.entries[0].text,/notes\/回忆.txt/);assert.equal(input.trigger.body.output.entries[2].text,'谢谢你。\n对象：小陈');
  const fragment=input.trigger.body.output.entries[3];assert.equal(fragment.offset,150);
  const read:any=translateCharacterModelTurn(toolTurn('read_experience',{passage:fragment.text,at:fragment.at,offset:'0'}),references);assert.equal(read.actions[0].args.id,'partial-receipt');
});

test('legacy learned cognition titles derived from internal memory keys become natural semantic titles',()=>{
  const data=fixture(),learned={id:'learned:opaque-id',title:'self.preference.private-storage-key',memoryKey:'self.preference.private-storage-key',path:'learned/internal.md',summary:'我喜欢在黄昏沿着海边散步。',origin:'learned',sourceIds:[UUID]};
  data.cognition.directory.push(learned as any);
  const {input,references}=projectCharacterInput(data,zone);assert.equal(input.cognition.directory.at(-1).title,learned.summary);assert.ok(!JSON.stringify(input).includes(learned.memoryKey));
  const decoded:any=translateCharacterModelTurn(toolTurn('read_cognition',{title:learned.summary}),references);assert.equal(decoded.actions[0].args.id,learned.id);
});

test('reminder expiry accepts local human time while preserving canonical numeric and null values',()=>{
  const {references}=projectCharacterInput(fixture(),zone);
  const action=(expiresAt:any)=>({kind:'reminder',action:'schedule',deliveryText:'留意下车。',reason:'按约定提醒。',expiresAt});
  for(const [supplied,expected] of [['2026-09-21 15:40:00',now+300_000],[now+300_000,now+300_000],[null,null]] as const){
    const decoded:any=translateCharacterModelTurn(turn([action(supplied)]),references);assert.equal(decoded.actions[0].expiresAt,expected);
  }
  for(const invalid of ['明天','2026-02-31 12:00:00','2026-09-21 25:00:00'])assert.throws(()=>translateCharacterModelTurn(turn([action(invalid)]),references),/时间|日期/);
});
