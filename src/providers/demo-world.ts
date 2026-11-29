import type { WorldContext, WorldDecision, WorldGenerationResult, WorldProvider } from '../world-types.ts';
import { validateWorldDecisionForContext } from '../world.ts';

/** Deterministic fixtures for offline tests, never a fallback for a real world model. */
export class DemoWorldProvider implements WorldProvider {
  async generateWorld(context: WorldContext): Promise<WorldGenerationResult> {
    const activity = context.life.current;
    const facts = new Map(context.world.facts.map(fact => [fact.key, fact.value]));
    const change = (key: string, after: string) => ({ key, before: facts.get(key) ?? null, after });
    let decision: WorldDecision = { summary: '确定性离线演示：已知情境暂时没有新变化。', event: null, nextEventMinutes: 30 };
    if ((activity as typeof activity & { status?: string }).status === 'awaiting_outcome') {
      const material = facts.get('resource.demo_material');
      const outcome = material === 'ready' ? 'succeeded' : material === 'limited' ? 'partial' : 'setback';
      const conclusion = { succeeded: '现有条件够用，完成本次虚构活动。', partial: '可用条件有限，只推进了一部分。', setback: '缺少可确认的条件，本次没有获得预期进展。' }[outcome];
      const outcomeKey = `activity.${activity.id}.outcome`;
      decision = { summary: '确定性离线演示：根据持久材料状态分支结算，不代表真实模型或外部工具执行。',
        event: { kind: 'activity_outcome', title: `离线演示：${activity.title}的结果`, detail: `这是一段规则测试的虚构结果。${conclusion}`, causes: [activity.id], activityId: activity.id, outcome,
          changes: [change(outcomeKey, outcome)] }, nextEventMinutes: 20 };
    } else if (activity.kind === 'sleep') {
      if (!context.world.recentEvents.some(event => event.kind === 'dream' && event.activityId === activity.id)) {
        const subject = context.goals[0]?.title ?? '白天没有做完的一件事';
        decision = { summary: '确定性离线演示：睡眠中的梦境样例，仅供醒后解释。', event: { kind: 'dream', title: '离线演示：一个未完成的梦',
          detail: `梦里还在琢磨“${subject}”，场景中一扇门总也推不开。这只是梦，不是用户的实际行为或世界事实。`, causes: [activity.id], activityId: activity.id, changes: [] }, nextEventMinutes: 60 };
      }
    } else if (activity.status === 'idle') {
      decision.summary = '确定性离线演示：当前没有正在执行的活动，不编造活动进展。';
    } else if (!facts.has('resource.demo_material')) {
      decision = { summary: '确定性离线演示：引入一个后续会持续约束活动的资源条件。', event: { kind: 'external', title: '离线演示：可用材料有限',
        detail: `围绕“${activity.title}”核对演示材料时，发现现有材料只够部分试做；这个条件将保留到后续活动结果中。`, causes: [activity.id], changes: [change('resource.demo_material', 'limited')] }, nextEventMinutes: 15 };
    } else {
      const progressKey = `activity.${activity.id}.progress`;
      if (!facts.has(progressKey)) {
        decision = { summary: '确定性离线演示：推进当前活动，保留先前资源条件。', event: { kind: 'activity_progress', title: `离线演示：${activity.title}的中途检查`,
          detail: `仍在进行“${activity.title}”。这次只完成中途检查；材料条件是“${facts.get('resource.demo_material')}”，活动尚未结算。`, causes: [activity.id], activityId: activity.id,
          changes: [change(progressKey, 'checked')] }, nextEventMinutes: 20 };
      }
    }
    return { decision: validateWorldDecisionForContext(decision, context), usage: { model: 'deterministic-demo-world-fixture' } };
  }
}
