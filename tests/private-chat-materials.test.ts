import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState } from '../src/domain.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { privateChatOccasion } from '../src/private-chat-materials.ts';
import type { CharacterContext, NovelEntry } from '../src/narrative-types.ts';

const now = Date.UTC(2026,10,12,3);
function context(): CharacterContext {
  const persona = {id:'test',name:'阿澄',version:1,timezone:'Asia/Shanghai',identity:'我在书店工作。',
    background:'喜欢拍鸟。',personality:['安静'],values:['尊重'],desires:['拍一张好照片'],initialGoals:[],
    sleep:{startHour:23,endHour:7},initialEmotion:{valence:.1,arousal:.2,energy:.8}};
  return {instanceId:'test',persona,state:createInitialState(persona,now),privateChatChannel:'qq',now,memories:[],
    recentMessages:[],availableTools:['read_bilibili'],trigger:{id:'today',kind:'user_message',body:{text:'hi'},createdAt:now},
    narrative:{recentExperience:[],sleeping:false,cast:[],mind:{location:'家',focus:'想起赤腹鹰羽毛的颜色',
      intentions:['看看赤腹鹰'],updatedAt:now,drives:{curiosity:.4,shareDesire:.6,socialNeed:.5}}}};
}
function entry(id:string,kind:NovelEntry['kind'],text:string,offset:number,details?:NovelEntry['details']):NovelEntry {
  return {id,kind,text,at:now+offset,seq:1,sourceEventId:id+'-event',sourceIds:[],author:kind==='user_message'?'user':'character',
    knownBy:['character'],details};
}
function archive(){
  const material=entry('hawk','tool_result','读取结果',-50_000,{tool:'read_bilibili',status:'succeeded',
    args:{url:'https://example.com/hawk'},output:{url:'https://example.com/hawk',fetchedAt:now-50_000,
      text:['视频标题：赤腹鹰的羽毛\n发布者：观察站\n简介：赤腹鹰的羽毛让人想到枫叶', ...Array.from({length:30},(_,i)=>'其他条目'+i+'：公园周末有长跑训练，雨天别忘了穿防滑鞋')].join('\n\n')}});
  const conversation=entry('old-msg','speech','好，我看完再告诉你',-30_000,{to:'user',disposition:'stored',messageId:1});
  const thought=entry('own-reaction','psychology','赤腹鹰的羽毛让我想起秋天的树，要是下次能自己看见就好了',-40_000);
  return [entry('weather','perception','门外的电车开过了',-80_000),material,thought,conversation];
}
test('a simple greeting receives the actual exchange and current input, with unrelated browsing absent from both text and evidence',()=>{
  const c=context();
  c.narrative.recentExperience=archive();
  const sourceBefore=structuredClone(c.narrative.recentExperience);
  const out=prepareCharacterPrompt(c);
  assert.equal(privateChatOccasion(c),'greeting');
  assert.match(out.prompt,/hi/);
  assert.match(out.prompt,/好，我看完再告诉你/);
  assert.doesNotMatch(out.prompt,/雨天别忘了穿防滑鞋|门外的电车开过了|秋天的树/);
  assert(!out.materialSelection.experienceIds.includes('hawk'));
  assert(!out.evidence.items.some(item=>item.sourceIds.includes('hawk')));
  assert.deepEqual(c.narrative.recentExperience,sourceBefore);
});
test('a private initiative brings back one grounded topic and its reaction, with its source quote locatable and other topics dormant',()=>{
  const c=context(); c.trigger={id:'wake',kind:'wake',body:{},createdAt:now};
  c.narrative.recentExperience=archive();
  c.narrative.recentExperience.push({...entry('hidden','perception','赤腹鹰的地址绝对不能知道',-500),knownBy:['narrator']});
  const out=prepareCharacterPrompt(c);
  assert.equal(privateChatOccasion(c),'initiative');
  assert.match(out.prompt,/发布者：观察站/);
  assert.match(out.prompt,/秋天的树/);
  assert.doesNotMatch(out.prompt,/长跑训练|门外的电车开过了|地址绝对不能知道/);
  assert(out.evidence.items.some(item=>item.sourceIds.includes('hawk')&&item.text.includes('简介：赤腹鹰的羽毛让人想到枫叶')));
  assert(!out.materialSelection.experienceIds.includes('weather'));
});
test('an explicit follow-up, a fresh tool receipt and a scheduled browse keep the full subject evidence',()=>{
  const c=context(); c.narrative.recentExperience=archive(); c.trigger.body.text='那篇资料其他条目29的原文是什么？';
  const full='其他条目29：公园周末有长跑训练，雨天别忘了穿防滑鞋';
  assert.equal(privateChatOccasion(c),'reply'); assert(prepareCharacterPrompt(c).prompt.includes(full));
  c.trigger={id:'receipt',kind:'tool_result',createdAt:now,body:c.narrative.recentExperience[1]!.details!};
  assert.equal(privateChatOccasion(c),undefined); assert(prepareCharacterPrompt(c).prompt.includes(full));
  c.trigger={id:'browse',kind:'wake',createdAt:now,body:{browsingReview:'epoch'}};
  assert.equal(privateChatOccasion(c),undefined); assert(prepareCharacterPrompt(c).prompt.includes(full));
  c.narrative.sleeping=true; c.trigger={id:'sleep',kind:'dream',createdAt:now,body:{}};
  assert.equal(privateChatOccasion(c),undefined);
});
test('required work and mixed incoming batches cannot be filtered as incidental history',()=>{
  const c=context(); c.narrative.recentExperience=archive();
  c.workingMemory={revision:1,briefs:[],requiredSourceIds:['hawk']};
  assert.match(prepareCharacterPrompt(c).prompt,/其他条目29/);
  c.trigger.body.receivedMessages=[{eventId:'read1',text:'hi',receivedAt:now-2},{eventId:'read2',text:'你刚才看到的是什么',receivedAt:now-1}];
  assert.equal(privateChatOccasion(c),'reply');
  assert.match(prepareCharacterPrompt(c).prompt,/你刚才看到的是什么/);
});
test('newly read hi handles an interrupted episode without inheriting an obsolete tool wait or draft',()=>{
  const c=context();
  c.narrative.recentExperience=archive();
  const episode={id:'old-episode',revision:2,rootEventId:'old',status:'interrupted' as const,focus:'前面的事',
    openPoints:['还想查榜单资料'],draft:'想转述一整段评论',reflectionScope:'brief' as const,
    step:1,automaticSteps:0,inboundRevision:0,createdAt:now-5000,updatedAt:now,nextAt:null,waitingFor:'tool' as const};
  c.conversation={enabled:true,inboundRevision:1,episode,preferredScope:'brief',maxAutomaticSteps:8,newerInputs:[],newerInputCount:0};
  assert.equal(privateChatOccasion(c),'greeting');
  const out=prepareCharacterPrompt(c);
  assert.equal(out.input.conversation.episode.status,'interrupted');
  assert.equal(out.input.conversation.episode.waitingFor,undefined);
  assert.doesNotMatch(out.prompt,/想转述一整段评论|雨天别忘了穿防滑鞋/);
  c.conversation.episode={...episode,status:'wait_event'};
  assert.equal(privateChatOccasion(c),undefined);
  assert.equal(prepareCharacterPrompt(c).input.conversation.episode.waitingFor,'tool');
});
test('a QQ-bound role can keep working through a non-social wake; unseen readings cannot select a sharing turn',()=>{
  const c=context(); c.trigger={id:'wake',kind:'wake',createdAt:now,body:{}};
  c.narrative.mind.focus='自己记完这几页实验笔记';c.narrative.mind.intentions=[];
  c.narrative.recentExperience=[
    entry('notes','embodied','把实验记录里的单位重新校对',-60_000),
    {...entry('not-seen','tool_result','听说有一段很有趣的视频',-20),knownBy:['narrator']},
    entry('thought','psychology','想告诉她今天看见的鸟',-10)
  ];
  assert.equal(privateChatOccasion(c),undefined);
  assert.match(prepareCharacterPrompt(c).prompt,/实验记录里的单位重新校对/);
  c.trigger.body={connectionReview:2};assert.equal(privateChatOccasion(c),'initiative');
  c.trigger.body={};c.narrative.recentExperience=archive();
  c.phoneAttention={mode:'focused',activity:'校对实验记录'};
  assert.equal(privateChatOccasion(c),undefined);
  delete c.phoneAttention;c.trigger.body={restPeriodId:'sleep'};
  c.narrative.recentExperience=[entry('sleep-dream','dream','梦见书架上长出一根羽毛',-5*3_600_000)];
  assert.equal(privateChatOccasion(c),'initiative');
  assert.match(prepareCharacterPrompt(c).prompt,/梦见书架上长出一根羽毛/);
});
test('a settled historical feeling leaves the greeting context while current or active feelings remain available',()=>{
  const c=context();
  const common={topic:'书店',target:'自己',label:'好奇',feeling:'短暂地注意到',valence:.4,arousal:.1,halfLifeMinutes:30,basis:'new_event' as const,updatedAt:now-60_000};
  c.state.affect={version:1,updatedAt:now,episodes:[
    {...common,cause:'旧货架的颜色早就不在意了',intensity:.005,sourceIds:['older']},
    {...common,cause:'眼下很期待的签售',intensity:.43,sourceIds:['last-day']},
    {...common,cause:'当前来话只稍稍牵动',intensity:.006,sourceIds:['event:today']},
  ]} as NonNullable<typeof c.state.affect>;
  const chosen=prepareCharacterPrompt(c);
  assert.doesNotMatch(chosen.prompt,/旧货架的颜色/);
  assert.match(chosen.prompt,/眼下很期待的签售/);assert.match(chosen.prompt,/当前来话只稍稍牵动/);
  c.trigger.body.text='上次货架的那件事是什么？';
  assert.match(prepareCharacterPrompt(c).prompt,/旧货架的颜色/);
  assert.equal(c.state.affect.episodes.length,3);
});
test('a character choosing deeper deliberation can recover material omitted from the brief greeting',()=>{
  const c=context();c.narrative.recentExperience=archive();
  assert.doesNotMatch(prepareCharacterPrompt(c).prompt,/雨天别忘了穿防滑鞋/);
  c.reflection={mode:'deep',extendedContract:true};
  assert.match(prepareCharacterPrompt(c).prompt,/雨天别忘了穿防滑鞋/);
});
