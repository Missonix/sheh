import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { findNarrativeTemporalIssues } from '../src/narrative-temporal.ts';
import { narrativeTimeContext } from '../src/narrative-time.ts';
import { buildNarratorPrompt, validateNarratorDecision } from '../src/narrative.ts';
import type { NarratorContext, NarratorDecision, NovelEntry } from '../src/narrative-types.ts';

const now = Date.parse('2026-09-22T05:38:10Z');
const options = { now, timezone:'Asia/Shanghai' };
const persona = JSON.parse(await readFile(new URL('../characters/linche.json',import.meta.url),'utf8'));
const npc = {id:'npc_shopkeeper',name:'店主',description:'街边小店的店主。'};
const context = (): NarratorContext => ({instanceId:'temporal-test', now, persona, sleeping:false, reason:'当下推进', chapters:[], continuity:'', cast:[npc],
  mind:{location:'街边',focus:'看街景',intentions:[],updatedAt:now,drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}}});
const quiet = (): NarratorDecision => ({summary:'街边有些变化。',paragraphs:[],cast:[],continuity:'街边。',nextEventMinutes:30});
const source = (text:string,at=now-60_000): NovelEntry => ({seq:1,id:'source',at,sourceEventId:'event',author:'narrator',kind:'world',text,knownBy:[npc.id],sourceIds:[]});

test('future minute histories from live regression are rejected without rewriting prose',()=>{
  for (const text of [
    '约13:40时两轮电动车经过；约13:52时一辆轿车驶过，此后恢复安静。',
    '印刷店自12:00机器停转后截至13:55始终保持安静。',
    '约13:42小卖部里响起脚步，门帘被掀开后折返。',
    '主街先响起13:52的车声。',
    '“截至13:55始终安静”。',
    '2026-09-22 周二 14:00 下午。小卖部依旧平静。',
  ]) assert.ok(findNarrativeTemporalIssues(text,{...options,checkRetrospective:false}).some(issue=>issue.code==='future_factual_time'),text);
});

test('normal current scene, real current clock reading and quiet prose remain legal',()=>{
  for(const text of ['门帘轻轻晃了一下，街边的光落在门口。','钟面显示13:38。','现在是13:38:10。','店主有一点迟疑，一时没回答。']) assert.deepEqual(findNarrativeTemporalIssues(text,options),[],text);
  assert.equal(findNarrativeTemporalIssues('钟面显示13:38:59。',options)[0]?.code,'future_factual_time');
});

test('future appointments remain speech or unfulfilled plans, never authorize factual following prose',()=>{
  for(const text of [
    '店主说：“下午15:00开门。”',
    '店主嘀咕：“等到14:00再关门。”',
    '门上的告示写着：“营业时间15:00。”',
    '店主计划今天15:00开门。',
    '约定明天15:00见面，结果尚未发生。',
    '还没到14:00。',
  ]) assert.deepEqual(findNarrativeTemporalIssues(text,options),[],text);
  assert.equal(findNarrativeTemporalIssues('店主说：“15:00开门。”约13:52有轿车驶过。',options)[0]?.code,'future_factual_time');
  assert.equal(findNarrativeTemporalIssues('店主计划15:00开门，约13:52有轿车驶过。',options)[0]?.code,'future_factual_time');
  assert.equal(findNarrativeTemporalIssues('时钟显示“14:00”。',options)[0]?.code,'future_factual_time');
});

test('past precision requires provenance while historical audits do not infer missing provenance',()=>{
  const text='12:55餐盒合盖，12:58水龙头响起，13:05电视音量降低。';
  assert.equal(findNarrativeTemporalIssues(text,options).filter(issue=>issue.code==='ungrounded_past_time').length,3);
  assert.deepEqual(findNarrativeTemporalIssues(text,{...options,checkRetrospective:false}),[]);
  assert.deepEqual(findNarrativeTemporalIssues('上次12:55餐盒合盖。',{...options,sourceTexts:['2026-09-22 12:55:23\n餐盒合盖。']}),[]);
});

test('explicit prior dates and midnight crossings are not interpreted as today future',()=>{
  const midnight={now:Date.parse('2026-09-21T16:02:00Z'),timezone:'Asia/Shanghai',checkRetrospective:false};
  for(const text of ['昨天23:58小店关灯。','2026-09-21 23:58小店关灯。','9月21日23:58小店关灯。']) assert.deepEqual(findNarrativeTemporalIssues(text,midnight),[],text);
  assert.equal(findNarrativeTemporalIssues('明天00:01小店已经关灯。',midnight)[0]?.code,'future_factual_time');
  assert.deepEqual(findNarrativeTemporalIssues('昨日23:58小店关灯。',{...midnight,checkRetrospective:true,sourceTexts:['2026-09-21 23:58:42\n小店关灯。']}),[]);
  assert.deepEqual(findNarrativeTemporalIssues('2026年9月21日14:00店主说过这件事。',{...options,sourceTexts:['2026-09-21 14:00:01\n店主说起往事。']}),[]);
});

test('clock comparison uses the supplied timezone rather than host timezone',()=>{
  const utc={...options,timezone:'UTC'};
  assert.deepEqual(findNarrativeTemporalIssues('05:38店门打开。',utc),[]);
  assert.equal(findNarrativeTemporalIssues('13:38店门打开。',utc)[0]?.code,'future_factual_time');
  assert.equal(findNarrativeTemporalIssues('下午两点整有车驶过。',options)[0]?.code,'future_factual_time');
});

test('validator rejects future paragraphs/continuity and an invented precise past timeline',()=>{
  const paragraph=(text:string)=>({...quiet(),paragraphs:[{kind:'world' as const,text,knownBy:[],sourceIds:[]}]});
  for(const text of ['约13:52轿车经过。','12:55餐盒合盖，12:58水龙头响起。']) assert.throws(()=>validateNarratorDecision(paragraph(text),context()),/Narrative time conflict/);
  assert.throws(()=>validateNarratorDecision({...quiet(),continuity:'2026-09-22 周二 14:00 下午，街道平静。'},context()),/time conflict in continuity/);
  assert.throws(()=>validateNarratorDecision({...quiet(),summary:'截至13:55没有新变化。'},context()),/time conflict in summary/);
  assert.doesNotThrow(()=>validateNarratorDecision(paragraph('风吹动店门口的纸条。'),context()));
  assert.doesNotThrow(()=>validateNarratorDecision({...quiet(),nextEventMinutes:180},context()));
});

test('validated source-backed recollections and future NPC speech preserve original time text',()=>{
  const current=context(); current.chapters=[source('店主在2026-09-21 14:00谈过营业安排。',Date.parse('2026-09-21T06:00:00Z'))];
  const value={...quiet(),paragraphs:[{kind:'npc_action' as const,actorId:npc.id,text:'店主说：“明天下午15:00开门。”',knownBy:[npc.id],sourceIds:[]}]};
  assert.deepEqual(validateNarratorDecision(value,current),value);
  const remembered={...quiet(),paragraphs:[{kind:'world' as const,text:'上次2026-09-21 14:00店主谈过营业安排。',knownBy:[],sourceIds:['source']}]};
  assert.deepEqual(validateNarratorDecision(remembered,current),remembered);
  assert.throws(()=>validateNarratorDecision(remembered,current,[]),/supplied in this context/);
});

test('continuity and summaries can date a historical mind field from its own published confirmation',()=>{
  const ctx = context();
  ctx.now = Date.parse('2026-11-11T03:08:00Z');
  const observedAt = Date.parse('2026-11-01T06:21:52Z');
  ctx.mind.confirmedAt = {location:observedAt,focus:null,intentions:null};
  ctx.time = narrativeTimeContext(ctx.persona.timezone,ctx.now,ctx.mind,null,null);
  assert.match(buildNarratorPrompt(ctx),/2026-11-01 14:21:52/);
  const recollection = '地点最后一次确认于2026-11-01 14:21，此后的位置未知。';
  assert.doesNotThrow(()=>validateNarratorDecision({...quiet(),summary:recollection,continuity:recollection},ctx,[]));
  assert.doesNotThrow(()=>validateNarratorDecision({...quiet(),continuity:'上次位置记录（11月1日14:21:52）。'},ctx,[]));
  for (const continuity of [
    '地点最后一次确认于2026-11-02 14:21。', '地点最后一次确认于今天14:21。',
    '地点最后一次确认于2026-11-01 14:20。', '地点最后一次确认于2026-11-01 14:21:53。',
    '关注焦点最后一次确认于2026-11-01 14:21。', '2026-11-01 14:21店门已经打开。',
    '上次位置记录已经查过，2026-11-01 14:21小店关门。',
  ]) assert.throws(()=>validateNarratorDecision({...quiet(),continuity},ctx,[]),/time conflict in continuity/,continuity);
  assert.throws(()=>validateNarratorDecision({...quiet(),paragraphs:[{kind:'world',text:recollection,knownBy:[],sourceIds:[]}]},ctx,[]),/time conflict in paragraph/);
});

test('a past planned time from a visible source does not confirm a completed event at that time',()=>{
  const ctx = context();
  ctx.chapters = [source('当时计划2026-09-21 14:21送到。',Date.parse('2026-09-21T04:00:00Z'))];
  assert.doesNotThrow(()=>validateNarratorDecision({...quiet(),continuity:'当时计划2026-09-21 14:21送到，结果未知。'},ctx));
  assert.throws(()=>validateNarratorDecision({...quiet(),continuity:'2026-09-21 14:21货物已经送到。'},ctx),/ungrounded_past_time/);
});

test('prompt establishes current time boundary rather than future scheduling horizon',()=>{
  const prompt=buildNarratorPrompt(context());
  for(const value of ['不向未来推进场景时间','nextEventMinutes 只安排下次运行','不能删掉未来钟点却保留','正文默认不写几点几分']) assert.ok(prompt.includes(value),value);
});

test('numeric measurement ranges are not dates and explicit now resets historical date scope',()=>{
  assert.deepEqual(findNarrativeTemporalIssues('雨滴密度为10-11滴，13:38窗外传来车声。',options),[]);
  assert.deepEqual(findNarrativeTemporalIssues('昨天23:58小店关灯。现在13:38，门口有人经过。',{...options,checkRetrospective:false}),[]);
  const current=context();
  current.chapters=[{...source('早前事实。'),at:now+60_000,details:{temporal:{sceneAt:now-60_000,recordedAt:now+60_000}}}];
  assert.throws(()=>validateNarratorDecision({...quiet(),paragraphs:[{kind:'world',text:'门口有人经过。',knownBy:[],sourceIds:['source']}]},current),/supplied in this context/);
});

test('relative night and morning anchors retain their calendar date during historical audit',()=>{
  const audit={...options,checkRetrospective:false};
  for(const text of ['昨晚23:00小店关灯。','昨夜23:00的街道很安静。','昨晨08:00店主扫过地。','昨早08:00店主扫过地。','今早08:00店主扫过地。','今晨08:00店主扫过地。','昨晚十一点小店关灯。']) assert.deepEqual(findNarrativeTemporalIssues(text,audit),[],text);
  for(const text of ['今晚23:00小店已经关灯。','今夜23:00街道已经安静。','明早08:00店主已扫完地。','明晚十一点店主已经离开。']) assert.equal(findNarrativeTemporalIssues(text,audit)[0]?.code,'future_factual_time',text);
  assert.deepEqual(findNarrativeTemporalIssues('昨晚23:00小店关灯。',{...options,sourceTexts:['2026-09-21 23:00:30\n小店关灯。']}),[]);
});

test('undated historical cues do not become falsely certain future events in historical audit',()=>{
  const audit={...options,checkRetrospective:false};
  for(const text of ['上次23:00小店关灯。','那天23:00街道很安静。','当时23:00小店关灯。','此前23:00有人经过。','上回约23:00有人经过。']) assert.deepEqual(findNarrativeTemporalIssues(text,audit),[],text);
  assert.equal(findNarrativeTemporalIssues('上次23:00小店关灯。',options)[0]?.code,'ungrounded_past_time');
  assert.deepEqual(findNarrativeTemporalIssues('上次23:00小店关灯。',{...options,sourceTexts:['2026-09-21 23:00:30\n小店关灯。']}),[]);
  const issues=findNarrativeTemporalIssues('上次13:00之后直到13:55一直安静。',audit);
  assert.equal(issues.length,1); assert.equal(issues[0]?.clock,'13:55'); assert.equal(issues[0]?.code,'future_factual_time');
  assert.equal(findNarrativeTemporalIssues('那天23:00关灯。当前14:00门帘晃了一下。',audit)[0]?.clock,'14:00');
});

test('reported delivery estimate stays a prediction and cannot excuse a following completed timeline',()=>{
  const original='手机屏幕在桌角亮了一下，是印刷店老板发来的一条消息：说本来讲好明天下午才到的那批哑光纸，物流那边提前了，今晚八点前应该就能送到店里，问要不要索性明天一早就把正式印量的活儿开起来，别再卡在下午。消息发完之后就没再说话。';
  const clock={now:Date.parse('2026-09-11T08:48:50Z'),timezone:'Asia/Shanghai'};
  assert.deepEqual(findNarrativeTemporalIssues(original,clock),[]);
  assert.deepEqual(findNarrativeTemporalIssues(original,{...clock,checkRetrospective:false}),[]);
  for(const text of ['如果14:00还没人来，就准备关门。','预计14:00能到。','14:00前应该能到。','14:00可能会响起电话声。']) assert.deepEqual(findNarrativeTemporalIssues(text,options),[],text);
  for(const text of ['预计14:00能到，截至14:15一直安静。','如果14:00没人来就关门。14:30卷帘已经拉下。','14:00前应该能到；约14:05有一辆车经过。']) {
    const issues=findNarrativeTemporalIssues(text,options);
    assert.equal(issues.length,1,text); assert.equal(issues[0]?.code,'future_factual_time',text);
  }
});

test('real-model postfix dialogue attribution and indirectly announced opening time stay legal',()=>{
  const spoken='店主抬眼看向门口，抬起一只手轻轻摆了摆。“明天下午三点才开门，今天休息了。”他说完又低头拿起柜台上的圆珠笔，继续在账本上划了两笔。';
  const summary='当前时间13:38，小店中午运营中，店主在柜台后。门口有人经过；店主按给出的安排向门口的人说明明天15:00才开门。只写店主的动作和话语，不替角色做反应。';
  const continuity='小店（街边杂货店），中午13:38，店主在柜台后整理账本。店内风扇转动，阳光照入门槛。店主向门口的人说明明天（2026-09-23）15:00才开门，今天已休息。门口有经过的人。';
  for(const text of [spoken,summary,continuity]) assert.deepEqual(findNarrativeTemporalIssues(text,options),[],text);
  const decision={...quiet(),summary,continuity,paragraphs:[{kind:'npc_action' as const,actorId:npc.id,text:spoken,knownBy:[],sourceIds:[]}]};
  assert.deepEqual(validateNarratorDecision(decision,context()),decision);
  assert.equal(findNarrativeTemporalIssues('“截至13:55始终安静”。风继续吹着。',options)[0]?.code,'future_factual_time');
  assert.equal(findNarrativeTemporalIssues('店主说明明天15:00才开门。直到14:00店里始终安静。',options)[0]?.clock,'14:00');
  assert.equal(findNarrativeTemporalIssues('店主说明14:00已经开门。',options)[0]?.code,'future_factual_time');
});

test('a quoted future date never advances the following objective scene clock',()=>{
  for(const text of ['店主说：“明天15:00开门。”钟面显示13:38。','“明天（2026-09-23）下午三点开门。”他说完看了眼13:38的挂钟。']) assert.deepEqual(findNarrativeTemporalIssues(text,options),[],text);
  assert.equal(findNarrativeTemporalIssues('店主说：“明天15:00开门。”钟面显示14:00。',options)[0]?.localDateTime,'2026-09-22 14:00:00');
});

test('validated NPC action quotation is speech without requiring a speaking-verb vocabulary',()=>{
  const text='店主从柜台后直起身，手撑着台面，朝门口的方向抬了抬声音：“不好意思，今天已经不接新东西了——明天下午三点才开门。你要是送东西来，明天再来吧。”';
  const summary='店主在柜台后向门口的人说明明天15:00才开门的安排。';
  const continuity='小店门口，店主在柜台后。店主向门口的人说明明天(2026-09-23)15:00才开门，今天已经不再接东西。';
  const decision={...quiet(),summary,continuity,paragraphs:[{kind:'npc_action' as const,actorId:npc.id,text,knownBy:[],sourceIds:[]}]};
  assert.deepEqual(validateNarratorDecision(decision,context()),decision);
  for(const quoted of [text,'店主抬头，声音越过柜台：“明天15:00开门。”','店主：“现在14:00已经开门了。”']) assert.deepEqual(findNarrativeTemporalIssues(quoted,{...options,kind:'npc_action'}),[],quoted);
  for(const reading of ['店主举起手机，屏幕显示“14:00”。','店主看了眼挂钟，它显示：“14:00”。','时间读数是“14:00”。']) assert.equal(findNarrativeTemporalIssues(reading,{...options,kind:'npc_action'})[0]?.code,'future_factual_time',reading);
  assert.equal(findNarrativeTemporalIssues('“截至14:00始终安静”。',{...options,kind:'world'})[0]?.code,'future_factual_time');
  assert.equal(findNarrativeTemporalIssues('店主：“明天15:00开门。”14:00电话已经响过。',{...options,kind:'npc_action'})[0]?.code,'future_factual_time');
});

test('explicit afternoon synonyms cannot create future facts or precise unsourced elapsed events',()=>{
  const text='大约午后两点半前后，机器重新启动，店内又响起嗡鸣声。';
  const future=findNarrativeTemporalIssues(text,options);
  assert.equal(future[0]?.code,'future_factual_time');
  assert.equal(future[0]?.localDateTime,'2026-09-22 14:30:00');
  const later={...options,now:Date.parse('2026-09-22T06:41:00Z')};
  assert.equal(findNarrativeTemporalIssues(text,later)[0]?.code,'ungrounded_past_time');
  assert.deepEqual(findNarrativeTemporalIssues(text,{...later,sourceTexts:['2026-09-22 14:30:12\n机器重新启动。']}),[]);
  assert.deepEqual(findNarrativeTemporalIssues('14:30机器重新启动。',{...later,sourceTexts:['午后两点半，机器重新启动。']}),[]);
  for(const clock of ['午后2:30','午后14:30','下午两点半']) assert.equal(findNarrativeTemporalIssues(`${clock}机器已经重新启动。`,options)[0]?.localDateTime,'2026-09-22 14:30:00',clock);
});

test('explicit morning/night period synonyms share clock parsing without matching broad time ranges',()=>{
  const morning={...options,now:Date.parse('2026-09-22T01:00:00Z')};
  for(const [phrase,expected] of [['午前十一点','11:00'],['清晨六点','06:00'],['晨间七点','07:00'],['夜里两点','02:00'],['夜间十一点','23:00'],['晚间九点','21:00'],['傍晚六点半','18:30'],['中午一点','13:00']]) {
    const issue=findNarrativeTemporalIssues(`${phrase}机器启动了。`,morning)[0];
    assert.equal(issue?.localDateTime,`2026-09-22 ${expected}:00`,phrase);
  }
  for(const text of ['下午两三点最磨人。','午后一两点通常没什么人。','清晨五六点的光很柔和。','午后雨声渐细。']) assert.deepEqual(findNarrativeTemporalIssues(text,options),[],text);
});
