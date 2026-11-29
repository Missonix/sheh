import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState } from '../src/domain.ts';
import { prepareCharacterPrompt, validateCharacterModelTurn } from '../src/character-narrative.ts';
import { estimateContextTokens, resolveContextBudget } from '../src/context-budget.ts';
import type { CharacterContext } from '../src/narrative-types.ts';
import type { MemoryItem } from '../src/memory-types.ts';

const now = Date.parse('2026-09-23T08:00:00Z');
function context(mode: 'shallow' | 'deep' = 'shallow'): CharacterContext {
  const persona = { id: 'PRIVATE_PERSONA', version: 1, name: '小澄', identity: '我住在海边。', background: '爱观察海面。',
    personality: ['认真'], values: ['尊重彼此'], desires: ['把小事做好'], timezone: 'Asia/Shanghai',
    sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: .1, arousal: .2, energy: .8 } };
  return { instanceId: 'PRIVATE_INSTANCE', persona, now, state: createInitialState(persona, now),
    trigger: { id: 'PRIVATE_TRIGGER', kind: 'user_message', body: { text: '今天吃饭了吗？' }, createdAt: now },
    memories: [], recentMessages: [], availableTools: [], reflection: { mode },
    workingMemory: { revision: 1, briefs: [], budget: resolveContextBudget({ contextWindow: 120000, outputReserveTokens: 8192,
      incomingReserveTokens: 1024, attentionTokens: 16000 }, {}) },
    conversation: { enabled: true, inboundRevision: 0, episode: null, preferredScope: 'brief', maxAutomaticSteps: 8,
      newerInputs: [], newerInputCount: 0 },
    narrative: { sleeping: false, cast: [], recentExperience: [], mind: { focus: '留意眼前', intentions: [], location: '窗边',
      updatedAt: now, drives: { curiosity: .4, shareDesire: .3, socialNeed: .5 } } } };
}
function rules(ctx: CharacterContext) {
  const prepared = prepareCharacterPrompt(ctx);
  return prepared.sections.filter(section => section.id === 'rules').map(section => prepared.prompt.slice(section.start, section.end)).join('');
}
function memory(): MemoryItem {
  return { id: 'PRIVATE_MEMORY', key: 'PRIVATE_MEMORY_KEY', content: '对方曾告诉我喜欢清淡的饭菜，这只是其自述。', layer: 'long',
    kind: 'user_fact', reason: '对方谈到自己的偏好', sourceIds: ['PRIVATE_MEMORY_SOURCE'], confidence: .8, retention: 'stable',
    validUntil: null, occurredAt: now - 86400000, createdAt: now - 86400000, updatedAt: now - 86400000, revision: 1,
    status: 'active', ownerSet: false };
}
const quiet = () => ({ psychology: { text: '这会儿还没吃，先如实回答。' }, speech: [], actions: [], nextWakeMinutes: 15 });

test('speaking habits remain available with a cognition package in both conversation and independent life turns', () => {
  for (const mode of ['shallow', 'deep'] as const) {
    for (const chatting of [true, false]) {
      const ctx = context(mode);
      ctx.persona.communicationStyle = '说话慢，句子短；答应不了就直说，不用夸张的客气话。';
      ctx.cognition = { mode: 'package', revision: 'test', resident: [], relevant: [], directory: [],
        omitted: { resident: 0, relevant: 0, directory: 0 },
        budget: { residentMaxBytes: 2000, residentBytes: 0, relevantMaxBytes: 4000, directoryMaxBytes: 2000 }, issues: [] };
      if (!chatting) {
        ctx.conversation = undefined;
        ctx.trigger = { id: 'PRIVATE_LIFE', kind: 'observation', body: { observations: [{ text: '喷嘴仍然有些堵。', sense: 'sight' }] }, createdAt: now };
      }
      const prepared = prepareCharacterPrompt(ctx);
      assert.equal(prepared.prompt.split(ctx.persona.communicationStyle).length - 1, 1, `${mode}, conversation=${chatting}`);
      assert.ok(prepared.sections.some(section => section.id === 'core_cognition' &&
        prepared.prompt.slice(section.start, section.end).includes(ctx.persona.communicationStyle!)));
      assert.match(prepared.prompt, /惯常表达方式/);
      assert.doesNotMatch(prepared.prompt, /communicationStyle|PRIVATE_/);
    }
  }
});

test('separate chat bubbles, exact punctuation and choosing silence survive turn validation without transport rewriting', () => {
  for (const mode of ['shallow', 'deep'] as const) {
    const ctx = context(mode);
    const texts = ['好，我慢点弄', '刚才的原话是“别硬拧。”'];
    const result = validateCharacterModelTurn({ ...quiet(), speech: texts.map(text => ({ to: '正在通信的对方', text })) }, ctx);
    assert.deepEqual(result.decision.messages, texts);
    ctx.conversation = undefined;
    ctx.trigger = { id: 'PRIVATE_LIFE', kind: 'observation', body: { observations: [{ text: '喷嘴仍然有些堵。', sense: 'sight' }] }, createdAt: now };
    assert.deepEqual(validateCharacterModelTurn(quiet(), ctx).decision.messages, []);
  }
});

test('QQ reply and proactive sharing choose short semantic units before committing, retaining complete quoted material',()=>{
  const ctx=context();ctx.privateChatChannel='qq';
  const reply=['hi就完了？你这就跟服务器握手成功然后不发数据包一样，我等你下文呢','正好跟你说，刚刷到一个讲麦克斯韦的抽象视频，简介一句话给我整不会了——"幸福的人生不靠时间的长度来衡量，深远的足迹千万年之后也熠熠生光"。我一个学AI的看物理学家视频看破防了，你说好笑不好笑'];
  const share=['本来打算捂着这条等你自己来问的，算了，好东西憋不住','『辽阔的土地生不出狭隘的爱』评论区有人把人生写成游戏任务清单：“铸造一些圣剑，听取一些歌曲，观察一些风景，最后欣赏一些美人”','把过日子说成开放世界，又轻又浪漫，我搁那儿品了半天'];
  for(const [texts,quote] of [[reply,'"幸福的人生不靠时间的长度来衡量，深远的足迹千万年之后也熠熠生光"'],[share,'“铸造一些圣剑，听取一些歌曲，观察一些风景，最后欣赏一些美人”']] as const){
    const generate=(parts:readonly string[])=>validateCharacterModelTurn({...quiet(),speech:parts.map(text=>({to:'正在通信的对方',text}))},ctx);
    const result=generate(texts), bubbles=result.decision.messages;
    assert.ok(bubbles.length>texts.length && bubbles.length<=6);
    assert.ok(bubbles.some(text=>text.includes(quote)));
    assert.equal(bubbles.join(''),texts.join(''));
    assert.deepEqual(result.turn.speech.map(s=>s.text),bubbles);
    assert.deepEqual(generate(bubbles).decision.messages,bubbles);
    ctx.trigger={id:'wake',kind:'wake',body:{},createdAt:now};ctx.reflection={mode:'deep'};
  }
});

test('exact requests, structured replies, short greetings and non-QQ dialogue preserve their original units',()=>{
  const ctx=context();ctx.privateChatChannel='qq';
  const generate=(parts:string[])=>validateCharacterModelTurn({...quiet(),speech:parts.map(text=>({to:'正在通信的对方',text}))},ctx).decision.messages;
  const examples=['嗨','约好了。你到地方敲我一下。等我有空的时候再来给你讲电话里提到的那件事。','链接 https://example.com/path?q=test 。想看完整的排练说明可以打开看看。我等下也要再看一遍。','发你看\n1. 先试一下短的那一段。\n2. 练到第三拍的时候右脚才往前迈。接下来要换方向。','刚才那句话是「你如果能看到我正式演出时那一整套走位的话。大概就知道我今天在练什么了。」'];
  assert.deepEqual(generate(examples.filter((_,i)=>i!==1)),examples.filter((_,i)=>i!==1));
  const long='我终于把一开始总跳错的那段连起来了，练的时候还以为得拖到明天。今天是我第一次能从头到尾跟上音乐。';
  ctx.trigger.body.text='把完整原话用一条消息发来';assert.deepEqual(generate([long]),[long]);
  ctx.privateChatChannel=undefined;ctx.trigger.body.text='怎么样';assert.deepEqual(generate([long]),[long]);
  assert.throws(()=>generate(['一','二','三','四']));
  ctx.privateChatChannel='qq';assert.deepEqual(generate(['一','二','三','四','五','六']),['一','二','三','四','五','六']);
  assert.throws(()=>generate(['一','二','三','四','五','六','七']));
});

test('a plain QQ greeting and a spontaneous share keep their task through shallow, deep and recovery',()=>{
  for(const mode of ['shallow','deep'] as const)for(const recovery of [false,true]){
    const ctx=context(mode);ctx.privateChatChannel='qq';ctx.protocolRecovery=recovery;
    ctx.trigger.body.text='hi';ctx.availableTools=['search_bilibili','read_bilibili','search_stickers'];
    const greeting=rules(ctx);
    assert.match(greeting,/对方刚来打招呼/);
    assert.doesNotMatch(greeting,/psychology\.connection|wantToKnow|practiceUpdates|search_bilibili\(query\)/);
    assert.doesNotMatch(greeting,/search_bilibili|read_bilibili/);
    assert.match(greeting,/search_stickers/);
    assert.ok(greeting.length<1800,'a greeting should not download world, relationship, and media manuals');
    ctx.trigger={id:'life',kind:'wake',body:{restPeriodId:'ended-sleep'},createdAt:now};
    assert.doesNotMatch(rules(ctx),/你正在用 QQ 私聊|对方刚来打招呼/,'a waking role has not just received a message');
    ctx.narrative.recentExperience=[{id:'sleep-dream',kind:'dream',text:'梦到我的车突然变成一片叶子。',at:now-60000,
      seq:1,sourceEventId:'rest-event',sourceIds:[],knownBy:['character'],author:'character'}];
    const independent=rules(ctx);
    assert.match(independent,/没有对方新说的话/);
    assert.match(independent,/继续自己的生活、实际做点事/);
    assert.doesNotMatch(independent,/你正在用 QQ 私聊/);
    assert.match(independent,/背景够对方接话/);
    assert.match(independent,/read_bilibili\(url\)/);
    assert.doesNotMatch(independent,/psychology\.connection|wantToKnow/);
  }
});

test('QQ specialized tasks and deliberate deepening retain their actual action and revision contracts',()=>{
  const ctx=context('deep');ctx.privateChatChannel='qq';
  ctx.trigger.body.text='我想认真谈谈之前的约定。';
  assert.match(rules(ctx),/psychology\.intentionChanges/,'substantive input routed to deep thinking has the full contract');
  ctx.trigger={id:'wake',kind:'wake',body:{},createdAt:now};
  ctx.reflection={mode:'deep',extendedContract:true};
  assert.match(rules(ctx),/psychology\.intentionChanges/);
  ctx.trigger.kind='dream';ctx.narrative.sleeping=true;
  assert.match(rules(ctx),/本轮唯一任务是REM/);
});

test('natural recipient shorthand is accepted only when the phone partner is unambiguous', () => {
  const ctx=context();
  const proposed={...quiet(),speech:[{to:'对方',text:'好，我慢点弄'}]};
  assert.deepEqual(validateCharacterModelTurn(proposed,ctx).decision.messages,['好，我慢点弄']);
  ctx.narrative.cast=[{id:'npc-neighbor',name:'邻居',description:'刚才站在身边说话的邻居。'}];
  assert.throws(()=>validateCharacterModelTurn(proposed,ctx),/说话对象/);
  assert.deepEqual(validateCharacterModelTurn({...quiet(),speech:[{to:'正在通信的对方',text:'一会儿说'}]},ctx).decision.messages,['一会儿说']);
  assert.throws(()=>validateCharacterModelTurn({...quiet(),speech:[{to:'从未见过的人',text:'嗨'}]},context()),/说话对象/);
});

test('shallow rules are substantially smaller while the full selected material, references and budgets remain intact', () => {
  const ctx = context();
  ctx.trigger.body.text = '请结合我以前说过的饭菜偏好再聊聊。'.repeat(90) + '最后补充：现在只是问你吃过没有。';
  ctx.memoryContext = { revision: 1, recent: [], long: [memory()], index: [] };
  ctx.narrative.recentExperience = [
    { seq: 1, id: 'PRIVATE_PERCEPTION', at: now - 60000, sourceEventId: 'PRIVATE_OLD_EVENT', sourceIds: [],
      kind: 'perception', author: 'perception', knownBy: ['character'], text: '桌旁放着尚未打开的饭盒。', details: { sense: 'sight' } },
    { seq: 2, id: 'PRIVATE_THOUGHT', at: now - 59000, sourceEventId: 'PRIVATE_THOUGHT_EVENT', sourceIds: [],
      kind: 'psychology', author: 'character', knownBy: ['character'], text: '忙完以后再吃饭，不把这打算当成已经吃过。' },
  ];
  const before = structuredClone(ctx), deep = structuredClone(ctx); deep.reflection = { mode: 'deep' };
  const shallowPrepared = prepareCharacterPrompt(ctx), deepPrepared = prepareCharacterPrompt(deep);
  assert.deepEqual(shallowPrepared.input, deepPrepared.input, 'protocol trimming does not remove current input, remembered qualifications or history');
  assert.deepEqual(shallowPrepared.references, deepPrepared.references);
  assert.deepEqual(shallowPrepared.materialSelection, deepPrepared.materialSelection);
  for (const text of [ctx.trigger.body.text, memory().content, ...ctx.narrative.recentExperience.map(entry => entry.text)]) {
    assert.ok(shallowPrepared.prompt.includes(text as string), 'whole applicable material remains visible');
  }
  const shortRules = rules(ctx), fullRules = rules(deep);
  assert.ok(shortRules.length < fullRules.length * .5, `${shortRules.length} / ${fullRules.length} rule characters`);
  assert.ok(estimateContextTokens(shortRules) < estimateContextTokens(fullRules) * .5);
  assert.doesNotMatch(shallowPrepared.prompt, /PRIVATE_|requiredContextSources|attentionTokens|configurationId/);
  assert.deepEqual(ctx, before, 'preparation leaves character state and capacity untouched');
});

test('shallow routine reaction can validate a concrete feeling, expression and complete sendable message without deeper schemas', () => {
  const ctx = context(); ctx.trigger.body.text = '先吃点饭吧，别把自己饿着。';
  const proposed = { ...quiet(), psychology: { text: '被惦记着，有点暖意。', scope: 'brief', affect: {
    episodes: [{ topic: '吃饭时的关心', target: '正在通信的对方', label: '温暖', cause: '刚读到对方提醒我吃饭。',
      feeling: '有人关心我的饭点，让我感到温暖。', intensity: .25, valence: .3, arousal: .2, halfLifeMinutes: 30,
      basis: 'new_event', reason: '来自此刻读到的关心。', evidence: [{ text: ctx.trigger.body.text }] }],
    expression: { purpose: '回应关心', manner: '自然简短', disclosure: '只说此刻的感受' },
  } }, speech: [{ to: '正在通信的对方', text: '好，我正准备吃。被你这么惦记着还挺暖的。' }] };
  const result = validateCharacterModelTurn(proposed, ctx);
  assert.equal(result.turn.psychology.affect?.episodes?.[0]?.intensity, .25);
  assert.equal(result.turn.psychology.affect?.expression?.purpose, '回应关心');
  assert.equal(result.turn.psychology.deepen, undefined);
  assert.deepEqual(result.decision.messages, [proposed.speech[0].text]);
  assert.equal(result.turn.psychology.relationships, undefined);
  assert.equal(result.turn.psychology.memories, undefined);
});

test('shallow complex judgments use an unchanged side-effect-free deepen contract', () => {
  const ctx = context(), handoff = { ...quiet(), psychology: { text: '这涉及以前的约定，我需要仔细回想。', deepen: true } };
  assert.match(rules(ctx), /旧约定.*仔细想/s);
  assert.doesNotMatch(rules(ctx), /psychology\.intentionChanges|psychology\.relationships.*最多6项|psychology\.practiceUpdates:/);
  const result = validateCharacterModelTurn(handoff, ctx);
  assert.equal(result.turn.psychology.deepen, true);
  assert.deepEqual(result.decision.messages, []);
  assert.throws(() => validateCharacterModelTurn({ ...handoff, speech: [{ to: '正在通信的对方', text: '提前发出。' }] }, ctx), /不能先提交/);
  assert.throws(() => validateCharacterModelTurn({ ...handoff, psychology: { ...handoff.psychology,
    affect: { condition: { stress: .5, reason: '预先改变状态' } } } }, ctx), /不能先提交/);
  const deep = structuredClone(ctx); deep.reflection = { mode: 'deep' };
  assert.match(rules(deep), /psychology\.intentionChanges/);
  assert.match(rules(deep), /psychology\.relationships/);
  assert.throws(() => validateCharacterModelTurn(handoff, deep), /只有即时反应/);
});

test('shallow explicit identity information can still propose a sourced natural memory without a second reasoning round', () => {
  const ctx = context(); ctx.trigger.body.text = '我生日是十一月四日。你今天吃饭了吗？';
  const proposed = { ...quiet(), psychology: { text: '记下对方自己说的生日，再回答饭点的问题。', memories: [
    { kind: 'user_fact', topic: '对方自述的生日', content: '对方说自己的生日是十一月四日，还没有谈到出生年份或庆祝安排。', confidence: .9 },
  ] } };
  assert.match(rules(ctx), /psychology\.memories/);
  const result = validateCharacterModelTurn(proposed, ctx);
  assert.equal(result.turn.psychology.deepen, undefined);
  assert.equal(result.decision.memories?.[0]?.kind, 'user_fact');
  assert.equal(result.decision.memories?.[0]?.content, proposed.psychology.memories[0].content);
  assert.equal(result.decision.messages.length, 0);
});

test('shallow tools are documented only when available, without removing actual recall capability', () => {
  const ctx = context(), unavailable = rules(ctx);
  for (const name of ['search_cognition', 'read_cognition', 'search_experiences', 'read_understanding', 'read_messages', 'fetch_page']) {
    assert.ok(!unavailable.includes(name), name);
  }
  ctx.availableTools = ['search_cognition', 'read_cognition', 'search_experiences', 'read_understanding', 'read_messages'];
  const available = rules(ctx);
  for (const name of ctx.availableTools) assert.ok(available.includes(name), name);
  assert.ok(!available.includes('fetch_page'));
  assert.match(available, /所有tool的args参数值用字符串/);
  const result = validateCharacterModelTurn({ ...quiet(), actions: [
    { kind: 'tool', tool: 'search_experiences', args: { query: '以前谈过的饭菜偏好', limit: '3' } },
  ], conversation: { next: 'wait_event', waitingFor: 'tool' } }, ctx);
  assert.equal(result.decision.action?.tool, 'search_experiences');
  assert.equal(result.turn.conversation?.next, 'wait_event');
});

test('shallow review guidance is conditional on real fitted review material and allows deferral without invented understanding', () => {
  const ctx = context();
  assert.doesNotMatch(rules(ctx), /psychology\.understandingReview/);
  ctx.understandingReview = { context: { instruction: '回想刚才已知的关心。', experiences: [
    { text: '饭点到了，别忘了吃饭。', at: '2026-09-23 15:58:00', source: 'user' },
  ] }, receipt: { scope: 'PRIVATE_REVIEW_SCOPE', key: 'PRIVATE_REVIEW_KEY', preparedAt: now, items: [] } };
  const prepared = prepareCharacterPrompt(ctx);
  assert.match(rules(ctx), /psychology\.understandingReview/);
  assert.doesNotMatch(JSON.stringify(prepared.input), /psychology\.understandingReview|PRIVATE_REVIEW/);
  const result = validateCharacterModelTurn({ ...quiet(), psychology: { text: '这次先回应眼前的话。',
    understandingReview: { outcome: 'deferred', reason: '暂时没打算深入归纳。' } } }, ctx);
  assert.equal(result.turn.psychology.understandingReview?.outcome, 'deferred');
  assert.equal(result.turn.psychology.understandings, undefined);
  ctx.workingMemory!.budget = resolveContextBudget({ contextWindow: 120000, outputReserveTokens: 8192,
    incomingReserveTokens: 1024, attentionTokens: 256 }, {});
  ctx.understandingReview.context.experiences[0]!.text = '这是一段要另外仔细回想的旧经历。'.repeat(300);
  const fitted = prepareCharacterPrompt(ctx);
  assert.equal(fitted.input.understandingReview?.experiences?.length ?? 0, 0);
  assert.doesNotMatch(rules(ctx), /psychology\.understandingReview/);
});

test('sleep perception and attempted action boundaries remain expressed and enforced in shallow mode', () => {
  const ctx = context(); ctx.trigger = { id: 'PRIVATE_NOTIFICATION', kind: 'notification', body: { text: 'PRIVATE_UNREAD_BODY' }, createdAt: now };
  const prepared = prepareCharacterPrompt(ctx);
  assert.match(rules(ctx), /不能知道发件人或正文/);
  assert.match(rules(ctx), /外部结果到来前.*动作只是尝试/);
  for (const mode of ['shallow', 'deep'] as const) {
    const checked = structuredClone(ctx); checked.reflection = { mode };
    assert.match(rules(checked), /结果尚未看清，不等于失败、无人回应或门锁着/);
    assert.match(rules(checked), /不能仅因没有新结果就反复敲门/);
  }
  assert.doesNotMatch(prepared.prompt, /PRIVATE_UNREAD_BODY/);
  ctx.narrative.cast = [{ id: 'npc_neighbor', name: '邻居', description: '先前认识的人。' }];
  const result = validateCharacterModelTurn({ ...quiet(), actions: [
    { kind: 'embodied', mode: 'interaction', target: '邻居', outcome: 'attempt', text: '向邻居问候，等其回应。' },
  ] }, ctx);
  assert.equal(result.turn.actions[0]?.kind, 'embodied');
  assert.throws(() => validateCharacterModelTurn({ ...quiet(), actions: [
    { kind: 'embodied', mode: 'interaction', target: '邻居', outcome: 'direct', text: '邻居接过了我递的东西。' },
  ] }, ctx), /需要等待对方反应/);
});

test('a misrouted dream still receives the REM-only contract instead of the ordinary shallow protocol', () => {
  const ctx = context(); ctx.trigger = { id: 'PRIVATE_DREAM', kind: 'dream', body: {}, createdAt: now }; ctx.narrative.sleeping = true;
  assert.match(rules(ctx), /本轮唯一任务是REM内部主观体验/);
  assert.ok(!rules(ctx).startsWith('以自己的身份、经历和此刻感受完成一个自然反应'));
  const result = validateCharacterModelTurn({ ...quiet(), psychology: { text: '海面成了纸张的颜色。', dream: '梦里的海像一张纸。' } }, ctx);
  assert.equal(result.turn.psychology.dream, '梦里的海像一张纸。');
  assert.throws(() => validateCharacterModelTurn({ ...quiet(), speech: [{ to: '正在通信的对方', text: '睡梦中直接回复。' }] }, ctx), /REM回合/);
});

test('a repair preserves the visible input and operator configuration, and still checks recipients',()=>{
  const ctx=context('deep');
  ctx.protocolRecovery=true;
  ctx.operatorInstructions='用自己的话慢慢说，喜欢蓝色。';
  const prepared=prepareCharacterPrompt(ctx);
  assert.equal(rules(ctx).split(ctx.operatorInstructions).length-1,1);
  assert.match(prepared.prompt,/只控制自己/);
  assert.match(prepared.prompt,/今天吃饭了吗/);
  assert.doesNotMatch(prepared.prompt,/PRIVATE_TRIGGER/);
  assert.throws(()=>validateCharacterModelTurn({...quiet(),speech:[{to:'未出现过的陌生人',text:'你好'}]},ctx));
});
