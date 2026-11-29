import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona,createInitialState } from '../src/domain.ts';
import { contactOrigin,currentSituationText,currentExchangeSources,communicationSituationText,activitySituationText } from '../src/current-situation.ts';
import { renderCharacterContext } from '../src/character-context-render.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { resolveContextBudget } from '../src/context-budget.ts';
import type { CharacterContext,NovelEntry } from '../src/narrative-types.ts';

const now=Date.parse('2026-09-23T18:40:00+08:00');
const persona=await loadPersona(resolve('characters/linche.json'));
function context():CharacterContext{return {instanceId:'fixture',persona,now,state:createInitialState(persona,now),trigger:{id:'new-scene',kind:'observation',createdAt:now,body:{observations:[{id:'scene',text:'窗外的风轻轻吹过。',sense:'hearing'}]}},memories:[],recentMessages:[],availableTools:[],narrative:{sleeping:false,cast:[],recentExperience:[],mind:{focus:'整理照片',intentions:[],location:'家里',updatedAt:now,drives:{curiosity:.4,shareDesire:.3,socialNeed:.3}}}};}
function entry(kind:NovelEntry['kind'],id:string,text:string,offset:number,details?:Record<string,unknown>):NovelEntry{return {id,seq:offset+10,kind,text,at:now+offset,sourceEventId:id,sourceIds:[],knownBy:['character'],author:kind==='psychology'||kind==='speech'?'character':'runtime',details};}

test('recent thought, conversation and operations are ordered together by acquisition, not type',()=>{
  const rendered=renderCharacterContext({recentExperience:[
    {kind:'speech',text:'先去歇会儿吧。',to:'user',speechDelivered:true,at:'2026-09-23 18:33:00'},
    {kind:'tool_result',text:'查看手机',at:'2026-09-23 18:30:00',details:{tool:'check_notifications',status:'succeeded',output:{unreadCount:1}}},
    {kind:'user_message',text:'今天忙了一整天。',at:'2026-09-23 17:00:00',details:{receivedAt:'2026-09-23 17:00:00',readAt:'2026-09-23 18:31:00'}},
    {kind:'psychology',text:'听起来今天很累。',at:'2026-09-23 18:32:00'},
  ]});
  assert.ok(rendered.text.indexOf('操作：check_notifications')<rendered.text.indexOf('今天忙了一整天'));
  assert.ok(rendered.text.indexOf('今天忙了一整天')<rendered.text.indexOf('听起来今天很累'));
  assert.ok(rendered.text.indexOf('听起来今天很累')<rendered.text.indexOf('先去歇会儿吧'));
  assert.match(rendered.text,/17:00:00.*实际查看于 2026-09-23 18:31:00/);
  assert.match(rendered.text,/旧通知|上次通知列表里的条数不能继续当作现在的未读数/);
  assert.match(rendered.text,/已经说过的话，不是待发送的草稿/);
  assert.equal(rendered.sections.map(s=>rendered.text.slice(s.start,s.end)).join(''),rendered.text);
});

test('new current input never inherits an old no-response assertion; unknown inbox cannot become knowledge',()=>{
  const input={time:{clock:{localDateTime:'2026-09-23 18:40:00'}},recentExperience:[{kind:'user_message',text:'忙了一天',at:'2026-09-23 18:30:00'},{kind:'speech',text:'歇一会儿吧',to:'user',speechDelivered:true,at:'2026-09-23 18:32:00'}],trigger:{kind:'user_message',createdAt:'2026-09-23 18:39:00',body:{text:'刚刚忙完啦'}}};
  const snapshot=currentSituationText(input);
  assert.doesNotMatch(snapshot,/尚未看到对方新的回应/);
  assert.match(snapshot,/18:40:00/);
  assert.match(snapshot,/原发送时间为 2026-09-23 18:39:00/);
  assert.equal(currentSituationText({...input,administratorUnreadCount:99}),snapshot,'admin inbox is not consulted');
});

test('pin actual last exchange under ordinary attention pressure, without duplicate message rendering',()=>{
  const ctx=context();
  ctx.narrative.recentExperience=[
    entry('perception','acquired','今天忙了一整天',-5000,{messageAcquisition:true,receivedAt:now-6000,readAt:now-5000}),
    entry('speech','sent','先去歇一会儿吧。',-4000,{to:'user',disposition:'stored',messageId:7}),
    ...Array.from({length:40},(_,i)=>entry('perception',`ambient-${i}`,'窗外的风轻轻吹过，树叶摇晃。'.repeat(50),-3000+i,{sense:'sight'})),
  ];
  ctx.workingMemory={revision:0,briefs:[],budget:resolveContextBudget({attentionTokens:256})};
  const prepared=prepareCharacterPrompt(ctx),material=renderCharacterContext(prepared.input).text;
  assert.ok(prepared.materialSelection.experienceIds.includes('acquired'));
  assert.ok(prepared.materialSelection.experienceIds.includes('sent'));
  assert.equal(material.split('先去歇一会儿吧。').length-1,1);
  assert.match(material,/这是已经说过的话/);
  assert.doesNotMatch(material,/ambient-|messageId|acquired/);
});

test('keep a bounded span of earlier sent bubbles across turns so routine progress cannot hide repetition',()=>{
  const ctx=context(),incoming=entry('perception','read','你先忙',-10000,{messageAcquisition:true,readAt:now-10000});
  const sent=Array.from({length:8},(_,i)=>entry('speech',`sent-${i}`,`刚才已经发出的第${i+1}次近况`,-9000+i*100,{to:'user',disposition:'stored'}));
  const unsent=entry('speech','unsent','只是草稿，未发出去',-2000,{to:'user',disposition:'fictional'});
  const npc=entry('speech','to-neighbor','给邻居说的话',-1000,{to:'npc-neighbor',disposition:'stored'});
  ctx.narrative.recentExperience=[incoming,...sent,unsent,npc,...Array.from({length:40},(_,i)=>entry('perception',`noise-${i}`,'窗边纸张的一角移动了一点。'.repeat(50),-500+i,{sense:'sight'}))];
  assert.deepEqual(currentExchangeSources(ctx.narrative.recentExperience),['read',...sent.slice(-6).map(e=>e.id)]);
  ctx.workingMemory={revision:0,briefs:[],budget:resolveContextBudget({attentionTokens:256})};
  const prepared=prepareCharacterPrompt(ctx),material=renderCharacterContext(prepared.input).text;
  for(const e of sent.slice(-6)){
    assert.ok(prepared.materialSelection.experienceIds.includes(e.id));
    assert.equal(material.split(e.text).length-1,1,'a sent message is rendered once, not re-injected as a new input');
  }
  assert.match(communicationSituationText(prepared.input),/当前展开的交流记录中.*自己已经发出 6 条消息/);
  assert.doesNotMatch(material,/sent-\d|noise-\d/);
  assert.ok(!currentExchangeSources(ctx.narrative.recentExperience.filter(e=>e.id!=='sent-7')).includes('sent-7'),'removed sources are not restored by context pinning');
});

test('phone dialogue and physical progress have separate prompt sections without losing actual action evidence',()=>{
  const ctx=context();ctx.narrative.recentExperience=[entry('user_message','read','忙完再聊',-2000),entry('speech','sent','好，等会儿聊',-1000,{to:'user',disposition:'stored'})];
  ctx.pendingActions=[{id:'private-action',text:'查看灯罩',startedAt:now-3000,sourceIds:['private-source'],sourceFingerprint:'a'.repeat(64),note:'尚未看清结果。'}];
  const prepared=prepareCharacterPrompt(ctx),rendered=renderCharacterContext(prepared.input);
  const activity=rendered.sections.find(s=>s.path==='activitySituation')!,chat=rendered.sections.find(s=>s.path==='communicationSituation')!;
  assert.equal(activity.id,'plans');assert.equal(chat.id,'recent_conversation');
  assert.match(rendered.text.slice(activity.start,activity.end),/查看灯罩/);
  assert.doesNotMatch(rendered.text.slice(chat.start,chat.end),/查看灯罩|尚未看清/);
  assert.ok(activity.end<chat.start);
  assert.ok(prepared.evidence.items.some(e=>e.text==='查看灯罩'&&e.sourceIds.includes('private-source')));
  assert.doesNotMatch(communicationSituationText(prepared.input),/正在投入/);
  assert.match(activitySituationText(prepared.input),/尚未看清结果/);
});

test('pending action projection hides host references and has no omniscient status',()=>{
  const ctx=context();ctx.pendingActions=[{id:'secret-action',text:'走到店门前敲门',startedAt:now-1000,sourceIds:['secret-source'],sourceFingerprint:'a'.repeat(64),note:'尝试已开始，最终结果尚未实际看清。'}];
  const prepared=prepareCharacterPrompt(ctx),material=renderCharacterContext(prepared.input).text;
  assert.match(material,/走到店门前敲门/);assert.match(material,/最终结果尚未实际看清/);
  assert.doesNotMatch(material,/secret-action|secret-source|sourceIds|resolved|pending/);
  assert.deepEqual(prepared.pendingActionReceipts,[{id:'secret-action',text:'走到店门前敲门',startedAt:now-1000,sourceFingerprint:'a'.repeat(64)}]);
  assert.ok(prepared.evidence.items.some(item=>item.text==='走到店门前敲门'&&item.sourceIds.includes('secret-source')));
});

test('a historical undelivered line is never called an already sent message',()=>{
  const ctx=context();ctx.narrative.recentExperience=[entry('speech','old-fiction','今晚见。',-1000,{to:'user',disposition:'fictional'})];
  const prepared=prepareCharacterPrompt(ctx),material=renderCharacterContext(prepared.input).text;
  assert.match(material,/当时拟对通信者说的话，尚未确认发出/);
  assert.doesNotMatch(currentSituationText(prepared.input),/已经向对方发出/);
  assert.doesNotMatch(material,/speechDelivered|disposition/);
});

test('the current empty inbox receipt supersedes an older unread snapshot without replaying it',()=>{
  const value={recentExperience:[{kind:'tool_result',at:'2026-09-23 18:30:00',details:{tool:'check_notifications',status:'succeeded',output:{unreadCount:3}}}],trigger:{kind:'tool_result',createdAt:'2026-09-23 18:40:00',body:{tool:'read_messages',status:'succeeded',output:{messages:[],remainingUnread:0}}}};
  const snapshot=currentSituationText(value);
  assert.match(snapshot,/18:40:00 查看手机时，没有看到尚未打开的消息/);
  assert.doesNotMatch(snapshot,/还有 3 条/);
});

test('delayed perceptions sort at the time acquired while keeping their original scene time',()=>{
  const ctx=context();ctx.narrative.recentExperience=[
    entry('speech','old-speech','刚刚答复过。',-2000,{to:'user',disposition:'stored'}),
    entry('perception','late-scene','现在才听清先前的门铃。',-1000,{sense:'hearing',temporal:{version:1,sceneAt:now-10000,recordedAt:now-1000}}),
  ];
  const text=renderCharacterContext(prepareCharacterPrompt(ctx).input).text;
  assert.ok(text.indexOf('刚刚答复过。')<text.indexOf('现在才听清先前的门铃。'));
  assert.match(text,/18:39:50 · 亲自感知/);
});

test('tool replies and conversation continuations follow their causal root, ordinary life starts its own contact',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ssai-contact-origin-')),store=new Store(dir);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const incoming=store.enqueue('user_message',{text:'能帮我查一下吗'},'in',now);
  const life=store.enqueue('wake',{reason:'想起一件值得分享的事'},'life',now);
  store.db.prepare('INSERT INTO actions(id,source_event_id,tool,args,created_at) VALUES (?,?,?,?,?)').run('lookup',incoming.eventId,'read_note','{}',now);
  const tool=store.enqueue('tool_result',{actionId:'lookup',tool:'read_note',status:'succeeded'},'tool',now);
  store.db.prepare('INSERT INTO conversation_episodes VALUES (?,?,?,?,?)').run('talk',incoming.eventId,'continue',now,'{}');
  const continuation=store.enqueue('conversation',{episodeId:'talk'},'next',now);
  const trigger=(id:string)=>{const row=store.db.prepare('SELECT kind,body,created_at FROM events WHERE id=?').get(id) as any;return {id,kind:row.kind,body:JSON.parse(row.body),createdAt:row.created_at};};
  assert.equal(contactOrigin(store,trigger(tool.eventId)),'reply');
  assert.equal(contactOrigin(store,trigger(continuation.eventId)),'reply');
  assert.equal(contactOrigin(store,trigger(life.eventId)),'initiative');
  store.db.prepare('INSERT INTO actions(id,source_event_id,tool,args,created_at) VALUES (?,?,?,?,?)').run('own-tool',life.eventId,'read_note','{}',now);
  const ownResult=store.enqueue('tool_result',{actionId:'own-tool'},'own-result',now);
  assert.equal(contactOrigin(store,trigger(ownResult.eventId)),'continuation');
  assert.equal(contactOrigin(store,trigger(life.eventId),{rootEventId:incoming.eventId}),'reply');
});
