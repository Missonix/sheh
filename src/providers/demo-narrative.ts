import { DemoProvider } from './demo.ts';
import { validateCharacterTurn } from '../character-narrative.ts';
import { validateNarratorDecision, validatePerceptionDecision } from '../narrative.ts';
import type { CharacterContext, CharacterTurn, CharacterTurnResult, NarrativeProvider, NarrativeResult, NarratorContext, NarratorDecision, PerceptionContext, PerceptionDecision } from '../narrative-types.ts';

const usage = { inputTokens: 0, outputTokens: 0, model: 'deterministic-narrative-demo-not-an-ai-model' };
const label = (text: string): string => `[确定性叙事演示，非模型推理] ${text}`;
const fixtureText = '窗外响起两声清脆的自行车铃，随后声音沿街远去。';

/** Explicit offline orchestration fixture. Never use as a fallback after a real model failure. */
export class DemoNarrativeProvider implements NarrativeProvider {
  async decideGroup() { return {decision:{messages:[]},usage}; }
  async observeGroupHistory() { return {decision:{impressions:[]},usage}; }
  async narrate(context: NarratorContext): Promise<NarrativeResult<NarratorDecision>> {
    const shown = context.chapters.some(entry => entry.author === 'narrator' && entry.text === fixtureText) || context.continuity.includes('demo.bicycle-bell');
    return { decision: validateNarratorDecision({
      summary: label(shown ? '演示场景已发生，保持安静，不重复生成新的模板经历。' : '生成一段独立于角色心理和用户行为的客观声音。'),
      paragraphs: shown ? [] : [{ kind: 'world', text: fixtureText, knownBy: [], sourceIds: [] }],
      actionOutcomes:(context.actionFocus??[]).map(attemptId=>({attemptId,status:'waiting',paragraphIndexes:[]})),
      cast: [], continuity: shown ? context.continuity : `${context.continuity}\n[demo.bicycle-bell] 窗外曾有自行车铃声，随后远去。`.trim(), nextEventMinutes: 60,
    }, context), usage };
  }

  async perceive(context: PerceptionContext): Promise<NarrativeResult<PerceptionDecision>> {
    return { decision: validatePerceptionDecision({
      summary: label(context.sleeping ? '睡眠中的演示角色未注意到普通铃声。' : '仅将明确的铃声示例转成听觉观察，不推断动机或私人心理。'),
      observations: context.sleeping ? [] : context.candidates.filter(entry => entry.kind === 'world' && entry.text === fixtureText).map(entry => ({ text: '听到窗外有两声自行车铃，随后声音渐渐远去。', sourceIds: [entry.id], sense: 'hearing' as const })),
    }, context), usage };
  }

  async decideCharacter(context: CharacterContext): Promise<CharacterTurnResult> {
    const turn: CharacterTurn = { psychology: { text: label('暂时没有需要继续的演示操作，保留当前关注。') }, speech: [], actions: [], nextWakeMinutes: 60 };
    if (context.trigger.kind === 'arrival' || context.trigger.kind === 'user_message') {
      const { life: _life, world: _world, ...withoutWorld } = context;
      const legacy = (await new DemoProvider().decide(withoutWorld)).decision;
      turn.psychology = { text: legacy.summary,
        ...(legacy.emotionDelta ? { emotionDelta: legacy.emotionDelta } : {}),
        ...(legacy.relationshipDelta ? { relationshipDelta: legacy.relationshipDelta } : {}),
        ...(legacy.memories ? { memories: legacy.memories } : {}) };
      turn.speech = legacy.messages.map(text => ({ to: 'user', text }));
      turn.nextWakeMinutes = legacy.nextWakeMinutes;
      if (legacy.reminder) turn.actions.push({ kind: 'reminder', ...legacy.reminder });
      // A small explicit tool fixture supplements the legacy demo's name/city/reminder rules.
      const message = typeof context.trigger.body.text === 'string' ? context.trigger.body.text : '';
      if (!context.reminderRequest && /在忙|在做什么|最近怎么样/.test(message)) {
        turn.psychology = { text: label('按当前叙事关注回答，不沿用旧版结构化目标作为现实进展。') };
        turn.speech = [{ to: 'user', text: `现在在想：${context.narrative.mind.focus}` }];
      } else if (!context.reminderRequest && /(?:演示|测试).*(?:写笔记|写文件)/.test(message) && context.availableTools.includes('write_note')) {
        turn.psychology = { text: label('用户要求演示实际写笔记；先提出工具请求，等待回执。'), focus: '核对演示笔记的实际写入结果', intentions: ['收到 write_note 回执后确认结果'] };
        turn.speech = [{ to: 'user', text: '我先试着写一份演示笔记，完成与否等工具返回后再确认。' }];
        turn.actions = [{ kind: 'tool', tool: 'write_note', args: { path: 'narrative/demo-notes.md', content: '# 叙事演示笔记\n\n这是实际文件工具写入的离线演示，不证明其他事情已经完成。\n' } }];
      } else if (!context.reminderRequest && /(?:演示|测试).*(?:读笔记|读取文件)/.test(message) && context.availableTools.includes('read_note')) {
        turn.psychology = { text: label('用户要求演示读取笔记，等真实结果后再描述内容。') };
        turn.speech = [{ to: 'user', text: '我先读取演示笔记，看看工具实际返回什么。' }];
        turn.actions = [{ kind: 'tool', tool: 'read_note', args: { path: 'narrative/demo-notes.md' } }];
      }
    } else if (context.trigger.kind === 'tool_result') {
      const succeeded = context.trigger.body.status === 'succeeded';
      turn.psychology = { text: label(succeeded ? '已经收到成功回执，只确认本次工具操作，不扩大为其他目标完成。' : '工具没有确认成功，保留未完成的打算。'), ...(succeeded ? { intentions: [] } : {}) };
      turn.speech = [{ to: 'user', text: succeeded ? '这次工具操作已返回成功。' : '这次工具操作还没有确认成功。' }];
    } else if (context.narrative.sleeping) {
      turn.psychology.text = label('当前睡眠时段，规则演示不编造梦境。');
    } else {
      const heard = context.narrative.recentExperience.find(entry => entry.kind === 'perception' && entry.knownBy.includes('character') && entry.text.includes('自行车铃'));
      const alreadyRemembered = context.memories.some(memory => memory.key === 'demo.bicycle-bell');
      if (heard && !alreadyRemembered) {
        turn.psychology = {
          text: label('刚听到自行车铃，有点好奇是谁路过，但并不知道骑车人的身份或想法。'),
          focus: '留意窗外的声音，然后继续自己的事', intentions: ['稍后继续整理自己的想法'],
          driveDelta: { curiosity: 0.02 },
          memories: [{ kind: 'experience', key: 'demo.bicycle-bell', content: '听到窗外两声自行车铃，声音随后远去；不知道骑车人的身份。', confidence: 1 }],
        };
        turn.actions = [{ kind: 'embodied', mode: 'self', text: '稍稍抬起头，留意窗外的声音。' }];
      }
    }
    return { ...validateCharacterTurn(turn, context), usage };
  }
}
