import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCharacterPrompt, validateCharacterModelTurn } from '../src/character-narrative.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const now = Date.parse('2026-09-23T08:00:00Z');
const original = '你可以叫我小雨。我正在写用户研究报告。';
function context(): CharacterContext {
  return {
    instanceId: 'private-partner-prompt', now,
    persona: { id: 'private-role', version: 1, name: '林澈', identity: '摄影师', background: '住在海边。', personality: ['安静'], values: ['诚实'], desires: ['摄影'], timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: 0, arousal: .2, energy: .8 } },
    trigger: { id: 'private-message', kind: 'user_message', createdAt: now, body: { text: original } },
    state: { version: 1, updatedAt: now, emotion: { valence: 0, arousal: .2, energy: .8 }, relationship: { trust: .3, familiarity: .2, affinity: .1 }, goals: [] },
    memories: [], recentMessages: [], availableTools: [],
    conversation: { enabled: true, inboundRevision: 1, episode: null, preferredScope: 'brief', maxAutomaticSteps: 8, newerInputs: [], newerInputCount: 0 },
    narrative: { sleeping: false, cast: [], recentExperience: [], mind: { location: '窗边', focus: '休息', intentions: [], updatedAt: now, drives: { curiosity: .3, shareDesire: .3, socialNeed: .2 } } },
  };
}

test('role rules describe a progressively known person while preserving their exact words', () => {
  const prepared = prepareCharacterPrompt(context());
  const rules = prepared.sections.filter(section => section.id === 'rules').map(section => prepared.prompt.slice(section.start, section.end)).join('');
  assert.doesNotMatch(rules, /用户|"to":"user\b|to=user/);
  assert.match(rules, /"to":"正在通信的对方"/);
  assert.match(rules, /没有实际获知的姓名、性别、职业、性格、喜好和与你的关系都保持未知/);
  assert.match(rules, /不能从设备账户、管理员身份或付费属性推断/);
  assert.match(rules, /自述.*不等于.*独立证实/);
  assert.match(rules, /已经获知称呼后，可在心理与说话中自然使用/);
  assert.match(rules, /当前对方消息/);
  assert.match(rules, /user_fact/);
  assert.match(rules, /wait_user/);
  assert.equal(prepared.input.trigger.body.text, original);
  assert.ok(prepared.prompt.includes(original), 'authentic speech containing the word 用户 is evidence, not a label to rewrite');
  assert.doesNotMatch(JSON.stringify(prepared.input), /private-partner-prompt|private-role|private-message/);
});

test('natural communication target routes the reply without rewriting a learned form of address', () => {
  const text = '小雨，你这份报告现在写到哪儿了？';
  const result = validateCharacterModelTurn({ psychology: { text: '刚刚知道对方愿意让我叫小雨，还不了解其他事。' }, speech: [{ to: '正在通信的对方', text }], actions: [], nextWakeMinutes: 15 }, context());
  assert.deepEqual(result.decision.messages, [text]);
  assert.equal(result.turn.speech[0].to, 'user', 'the natural recipient maps to the existing private transport address');
  assert.equal(result.turn.psychology.text, '刚刚知道对方愿意让我叫小雨，还不了解其他事。');
});
