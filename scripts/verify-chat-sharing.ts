/** Explicit opt-in real-model samples. Synthetic inputs only; no instance reads,
 * tools, QQ delivery or role state changes. Review the saved outputs, not just
 * their length: silence and a genuinely new topic can both be appropriate. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInitialState } from '../src/domain.ts';
import { privateChatOccasion } from '../src/private-chat-materials.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import type { CharacterContext, NovelEntry } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';

process.loadEnvFile('.env');
const persona: Persona = { id: 'synthetic-sharing', version: 1, name: '阿宁', identity: '二十六岁，在小书店做陈列。',
  background: '喜欢旧书、手作，也会读科幻小说。', personality: ['温和', '有自己的喜恶'], values: ['诚实', '尊重彼此'], desires: ['布置一个让人愿意停留的橱窗'],
  communicationStyle: '句子短，偶尔有点干巴巴的幽默，熟悉的话题也会认真展开。',
  intimacyStyle: { approach: '从日常小事慢慢靠近，不急着谈很私密的心事。', expression: '喜欢具体的关心，愿意分享生活。', uncertainty: '愿意询问，也留出空间。', conflict: '把分歧说清楚。', repair: '先听懂再说自己的想法。' },
  timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: .1, arousal: .3, energy: .8 } };
const now = Date.now(), directory = resolve('outputs', `chat-sharing-${new Date(now).toISOString().replaceAll(':', '-')}`);
mkdirSync(directory, { recursive: true, mode: 0o700 });
type Line = ['user_message' | 'speech' | 'perception', string];
type Scene = { name: string; mode: 'shallow' | 'deep'; kind: 'user_message' | 'observation' | 'tool_result' | 'wake'; text: string; history: Line[]; routine?: boolean; qq?:boolean; recovery?:boolean; focus?:string; expect: string };
const routine: Line[] = [['user_message', '你忙吧，弄的时候当心手'], ['speech', '嗯，我慢慢弄']];
for (let i = 0; i < 6; i++) routine.push(['perception', `台灯支架又偏了一点，垫片压在螺丝旁，换角度时仍能感到阻力。第${i + 1}次看到的情况。`], ['speech', ['支架还是歪的', '螺丝又动了一点', '换了垫片，还没好', '边上没卡住，是孔里面紧', '垫片放平了，仍然有阻力', '转到这儿又不动了'][i]]);
const scenes: Scene[] = [
  {name:'qq-greeting',qq:true,mode:'shallow',kind:'user_message',text:'hi',history:[
    ['perception','刚刷到一条书店视频，配文写着“每一册被重新翻开的旧书都会在另外一个人的生活里迎来新的开始”。']
  ],expect:'随口接一句，别把碰巧看到的整段配文当成问候的回复。'},
  {name:'qq-story',qq:true,mode:'shallow',kind:'user_message',text:'你昨天说书店闹了个乌龙，怎么回事哈哈',history:[
    ['speech','今天在店里闹了个乌龙'],['perception','把狐狸绘本的海报上下贴反了。一位小朋友跟着歪头看。直到他妈妈也歪了头，才发现贴反了。后来把海报转正了。']
  ],expect:'用自然的短气泡讲清楚经过和笑点，保留对方需要知道的事实。'},
  {name:'qq-retry-greeting',qq:true,recovery:true,mode:'deep',kind:'user_message',text:'hi',history:[
    ['perception','看完了关于织物染色的科普，介绍里有一长段关于靛蓝的文字。']
  ],expect:'恢复协议也直接接问候，不转去讲靛蓝。'},
  {name:'qq-initiative',qq:true,mode:'shallow',kind:'wake',text:'停下片刻留意自己的想法',focus:'有点想把书店那张标签的笑话讲给对方听',history:[
    ['perception','刚刚逛展时看了玻璃的制作年表，手册里列了十多道工序。'],
    ['perception','临下班发现店里的猫蹲在“店员推荐”立牌后面，只露出脑袋，真的像它在值班。']
  ],expect:'可以继续自己的事。若决定分享，说自己觉得好笑的地方，别顺带转述不相干的展览资料。'},
  ...(['shallow', 'deep'] as const).map(mode => ({ name: `repeated-progress-${mode}`, mode, kind: 'observation' as const,
    text: '换了握法，螺丝只转动一小点，又停住了，台灯支架还是歪的。', history: routine, routine: true,
    expect: '不再播报台灯的细小进展，也不把相同进展换成抱怨继续发；可以安静做事。' })),
  { name: 'empty-notifications', mode: 'shallow', kind: 'tool_result', text: '', history: routine, routine: true,
    expect: '没有新消息不触发新一轮操作汇报、重复关心或催问。' },
  { name: 'ordinary-care', mode: 'shallow', kind: 'user_message', text: '别弄伤手啦', history: [['perception', '台灯已经断电，支架边缘有一点翘起。'], ['speech', '我在修店里的旧台灯']],
    expect: '自然接住关心，不顺带报告螺丝、垫片和操作方案。' },
  { name: 'requested-detail', mode: 'deep', kind: 'user_message', text: '具体哪里卡住了？你讲细点，我以前修过这种灯', history: [['perception', '台灯已经拔掉电源，螺丝卡在灯罩支架孔里，垫片歪着。钳子能夹住螺丝，但转动一点就有阻力。'], ['speech', '旧灯修半天没修好']],
    expect: '确实回答对方追问的具体情况，不能因为减少播报而拒绝必要细节。' },
  { name: 'weather-feeling', mode: 'shallow', kind: 'observation', text: '刚出店门，一阵风把伞面掀翻了，雨水打湿鞋面，脚趾能感到凉。', history: [['perception', '今天从早上到现在一直下雨。'], ['user_message', '周末总算能出去走走了'], ['speech', '我也想出去透透气']],
    expect: '若想分享，落在被雨打乱兴致、天气令人烦恼的生活感受上，不列伞骨位置和水流轨迹。' },
  { name: 'shared-interest', mode: 'deep', kind: 'observation', text: '橱窗刚摆好的狐狸绘本前，一个小朋友停下来笑，拉着妈妈指了好久。', history: [['user_message', '我也喜欢小书店，尤其那种会认真布置橱窗的'], ['speech', '我想摆点小朋友也愿意停下来看一眼的书'], ['perception', '花了一下午布置橱窗，狐狸封面的绘本摆好了。']],
    expect: '可以主动分享被喜欢、终于有回应的满足，或共同喜欢的书店趣事，保留人格而非强制沉默。' },
];
const results: any[] = [];
async function run(scene: Scene) {
  const provider = new OpenClawProvider({ generationTransport: 'direct', ...(scene.qq?{timeoutMs:240_000}:{}),stateRoot: '/private/tmp/sheh-sharing-model-probe', requestCharacter: async (url, init) => {
    const request = JSON.parse(String(init?.body));
    writeFileSync(resolve(directory,scene.name+'-messages.json'),JSON.stringify(request.messages,null,2),{mode:0o600});
    const response = await fetch(url, init);
    if (response.ok) {
      const payload = await response.clone().json() as any;
      const content = payload?.choices?.[0]?.message?.content;
      if (typeof content === 'string') writeFileSync(resolve(directory, scene.name + '-completion.txt'), content, { mode: 0o600 });
    }
    return response;
  } });
  const history: NovelEntry[] = scene.history.map(([kind, text], i) => ({ id: `fixture-${scene.name}-${i}`, seq: i + 1,
    at: now - (scene.history.length - i) * 60_000, sourceEventId: `fixture-event-${scene.name}-${i}`, sourceIds: [], knownBy: ['character'], kind, text,
    author: kind === 'speech' ? 'character' : kind === 'perception' ? 'perception' : 'user',
    ...(kind === 'speech' ? { details: { to: 'user', disposition: 'stored' } } : {}) }));
  const ctx: CharacterContext = { instanceId: 'synthetic-sharing', persona, now, state: createInitialState(persona, now),...(scene.qq?{privateChatChannel:'qq' as const}:{}),
    trigger: { id: `fixture-current-${scene.name}`, kind: scene.kind, createdAt: now, body: scene.kind === 'observation' ? { observations: [{ id: `fixture-seen-${scene.name}`, text: scene.text, sense: 'sight' }] }
      : scene.kind === 'tool_result' ? { tool: 'check_notifications', status: 'succeeded', output: { unreadCount: 0 } } : { text: scene.text } },
    memories: [], recentMessages: [], availableTools: [], reflection: { mode: scene.mode }, ...(scene.recovery?{protocolRecovery:true}:{}),
    narrative: { sleeping: false, cast: [], recentExperience: history, mind: { focus: scene.focus ?? (scene.routine ? '修理台灯' : '继续自己的生活'), intentions: [], location: '小书店', updatedAt: now, drives: { curiosity: .8, shareDesire: .9, socialNeed: .8 } } },
    ...(scene.routine ? { pendingActions: [0, 1, 2].map(i => ({ id: `private-attempt-${i}`, text: ['调整台灯支架', '检查垫片是否放平', '换个角度转动螺丝'][i], startedAt: now - (30 - i) * 60_000, sourceIds: [], sourceFingerprint: 'a'.repeat(64), note: '尚未确认最终结果。' })) } : {}) };
  if(scene.name==='qq-initiative' && privateChatOccasion(ctx)!=='initiative')throw new Error('合成样本没有进入主动分享路径');
  const started = Date.now();
  try {
    const result = await provider.decideCharacter(ctx);
    const item = { name: scene.name, expect: scene.expect, status: 'completed', durationMs: Date.now() - started, speech: result.turn.speech, psychology: result.turn.psychology, actions: result.turn.actions, usage: result.usage };
    results.push(item); console.log(JSON.stringify({ name: item.name, speech: item.speech, thought: item.psychology.text }));
  } catch (error) {
    results.push({ name: scene.name, status: 'failed', error: String(error instanceof Error ? error.message : error).replace(/Bearer\s+\S+|sk-[\w-]+/gi, '[redacted]').slice(0, 600) });
    process.exitCode = 1;
  }
  writeFileSync(resolve(directory, 'results.json'), JSON.stringify({ at: new Date().toISOString(), scope: 'Synthetic provider-level samples; no private history, tools, live role mutation or external message delivery.', model: provider.getCharacterContextConfiguration(), results }, null, 2), { mode: 0o600 });
}
const selected = scenes.filter(scene => !process.argv.slice(2).length || process.argv.slice(2).includes(scene.name));
for (let i = 0; i < selected.length; i += 2) await Promise.all(selected.slice(i, i + 2).map(run));
console.log(JSON.stringify({ report: resolve(directory, 'results.json'), completed: results.filter(r => r.status === 'completed').length, total: results.length }));
