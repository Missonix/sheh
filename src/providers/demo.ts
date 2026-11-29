import { isSleeping, validateDecisionForContext } from '../domain.ts';
import type { CognitionProvider, Decision, DecisionContext, DecisionResult } from '../types.ts';
import type { LifeActivityPlan } from '../life-types.ts';

const NOTE_PATH = 'market/prepare.md';
const summary = (value: string): string => `[确定性规则演示，非模型推理] ${value}`;

/** An offline fixture for persistence and orchestration smoke tests, not a simulated LLM. */
export class DemoProvider implements CognitionProvider {
  async decide(context: DecisionContext): Promise<DecisionResult> {
    let decision: Decision;
    const base: Decision = { messages: [], summary: summary('目前没有新的行动依据，稍后再观察。'), nextWakeMinutes: 120 };
    const { trigger, persona } = context;
    if (trigger.kind === 'arrival') {
      decision = {
        ...base,
        messages: [`我是${persona.name}。现在是明确标记的规则演示模式，用来检查记忆、生活节奏和工具执行；接入模型后才会开始自然角色交往。`, '可以先告诉我你希望怎么称呼你。'],
        summary: summary('首次接触，说明演示边界并邀请用户介绍自己。'),
        nextWakeMinutes: 30,
      };
    } else if (trigger.kind === 'user_message') {
      decision = this.onMessage(context);
    } else if (trigger.kind === 'tool_result') {
      decision = this.onToolResult(context);
    } else if (isSleeping(persona, context.now)) {
      decision = { ...base, summary: summary('当前为睡眠时段，不发消息或提出行动。'), nextWakeMinutes: 60 };
    } else if (trigger.kind === 'life' && context.life) {
      decision = this.onLife(context);
    } else if (trigger.kind === 'world') {
      const description = typeof trigger.body.description === 'string' ? trigger.body.description : '收到一条平行世界观察。';
      decision = {
        ...base,
        summary: summary('记录由世界生成器提供的观察；没有把观察当作亲身行动。'),
        memories: [{ kind: 'experience', key: `world.${trigger.id}`, content: `平行世界公开观察：${description}`, confidence: 1 }],
        emotionDelta: { valence: 0.02, arousal: 0.01 },
        nextWakeMinutes: 15,
      };
    } else {
      const goal = context.state.goals.find((item) => item.id === 'market-notes' && item.status === 'active');
      if (goal && context.availableTools.includes('write_note') && context.state.emotion.energy >= 0.2) {
        decision = {
          ...base,
          summary: summary('清醒且精力足够，选择推进自己的市集目标。先提出写笔记的意图，完成状态等待工具证据。'),
          action: {
            tool: 'write_note',
            args: {
              path: NOTE_PATH,
              content: '# 摄影小册子市集准备清单\n\n状态：准备计划，以下事项尚未完成。\n\n- 挑选候选照片并说明取舍\n- 核对印刷方式和预算\n- 准备作品介绍和价签\n- 确认摊位需要自带的物品\n\n这份文件只记录计划，不证明印刷、参展或销售已经发生。\n',
            },
          },
          goalUpdates: [{ id: goal.id, status: 'active', note: '提出写准备清单的意图，等待 write_note 的实际执行结果。' }],
          nextWakeMinutes: 30,
        };
      } else {
        decision = base;
      }
    }
    return {
      decision: validateDecisionForContext(decision, context),
      usage: { inputTokens: 0, outputTokens: 0, model: 'deterministic-demo-not-an-ai-model' },
    };
  }

  private onMessage(context: DecisionContext): Decision {
    const input = typeof context.trigger.body.text === 'string' ? context.trigger.body.text : '';
    const base: Decision = { messages: [], summary: summary('用显式规则处理本轮输入。'), nextWakeMinutes: 60 };
    const request=context.reminderRequest;
    if(request){
      const pending=(context.reminders??[]).filter(item=>item.status==='pending');
      if(request.kind==='unsupported'||request.kind==='schedule'&&request.dueAt<=context.now||request.kind==='cancel'&&request.scope==='only'&&pending.length>1){
        const reason=request.kind==='unsupported'?request.reason:request.kind==='cancel'?'有多个提醒，请说明取消最近一个还是全部。':'提醒时间已经过去，没能及时安排。';
        return {...base,messages:[reason],summary:summary(reason),reminder:{action:'decline',reason}};
      }
      if(request.kind==='cancel')return {...base,messages:[pending.length?'好，取消对应的提醒。':'现在没有待提醒的约定。'],summary:summary('按用户明确要求取消待办提醒。'),reminder:{action:'cancel',reason:'用户明确要求取消。'}};
      if(request.kind==='schedule')return {...base,messages:[`好，已安排在${new Date(request.dueAt).toLocaleTimeString('zh-CN',{timeZone:context.persona.timezone,hour12:false})}提醒你。`],summary:summary('接受明确时间的提醒，由持久任务计时。'),reminder:{action:'schedule',reason:'用户明确请求这个时间的提醒。',deliveryText:request.deliveryText}};
    }
    if (context.life) {
      if (/不想聊|先别联系|别给我发|不用找我/.test(input)) {
        return { ...base, messages: ['好，先不打扰你。你想聊的时候再找我。'],
          summary: summary('接受用户暂不聊天的边界，不据此降低信任或停止自己的生活。'),
          memories: [{ kind: 'user_fact', key: 'user.contact_preference', content: '用户明确表示暂时不想聊天；等待用户重新表示愿意交流。', confidence: 1 }],
          driveDelta: { shareDesire: -0.15 }, socialIntent: { kind: 'none', reason: '尊重用户本轮明确的交流边界。', experienceIds: [] } };
      }
      if (/又想聊|可以联系我|继续聊/.test(input)) {
        return { ...base, messages: ['好，我们继续聊。'],
          summary: summary('用户明确恢复交流，更新先前的临时联系偏好。'),
          memories: [{ kind: 'user_fact', key: 'user.contact_preference', content: '用户明确表示现在愿意继续交流。', confidence: 1 }], driveDelta: { socialNeed: 0.05 } };
      }
      if (/取消去海边|不去海边|别去海边|不要去海边/.test(input)) {
        const interruptSeaWalk = context.life.current.kind === 'walk' && /海/.test(context.life.current.title + context.life.current.detail);
        return { ...base, messages: ['那我把去海边的安排放下，接下来准备在家整理照片。'],
          summary: summary('接受取消建议，以自己的摄影工作替代尚未完成的海边安排，不撤销已经发生的经历。'),
          lifePlan: { mode: interruptSeaWalk && !isSleeping(context.persona, context.now) ? 'switch_now' : 'after_current', reason: '用户建议取消去海边；改为整理作品，继续推进自己的摄影安排。', activities: [{ kind: 'creative_work', title: '在家整理照片', detail: '挑选摄影小册子的候选照片，逐张比较。', durationMinutes: 60 }] },
          socialIntent: { kind: 'none', reason: '本轮先回应安排变化，不额外主动联系。', experienceIds: [] } };
      }
      if (/去海边|海边走走/.test(input)) {
        const statedInterest = /喜欢看海|喜欢海边|喜欢大海/.test(input);
        return { ...base, messages: ['这个主意合我心意。等手上的事情告一段落，我准备去海边走走，也看看有没有适合拍摄的光线。'],
          summary: summary('用户的海边建议与人物摄影兴趣相符；保留当前活动，调整之后的有限安排。尚未声称已经出门。'),
          lifePlan: { mode: 'after_current', reason: '用户提到海边，我也想观察海岸光线；先完成眼下的事，再把散步和整理照片接起来。', activities: [
            { kind: 'walk', title: '去海边走走', detail: '沿澄湾海岸散步，留意光线和适合摄影的细节。', durationMinutes: 45 },
            { kind: 'creative_work', title: '整理海边观察', detail: '回到家后，把已经实际观察到的摄影想法整理进小册子草稿。', durationMinutes: 60 },
          ] }, driveDelta: { curiosity: 0.1, shareDesire: 0.05 },
          ...(statedInterest ? { memories: [{ kind: 'user_fact' as const, key: 'user.interest.sea', content: '用户明确说喜欢看海。', confidence: 1 }] } : {}),
        };
      }
      if (/在忙|在做什么|最近怎么样/.test(input)) {
        return { ...base, messages: [`这会儿正在${context.life.current.title}。`], summary: summary('依据运行端提供的当前活动回答，没有把后续计划当作已完成经历。') };
      }
    }
    const facts: NonNullable<Decision['memories']> = [];
    // Narrow fixtures only. This is deliberately not advertised as general language extraction.
    const names = [...input.matchAll(/我(?:的名字是|名叫|叫)(?!你|他|她|它|醒|什么|啥|谁)([^，。！？、\s]{1,20})(?=$|[，。！？、\s])/g)];
    const cities = [...input.matchAll(/我(?:现在)?(?:住在|搬到)(?!哪|什么)([^，。！？、\s]{1,30})(?=$|[，。！？、\s])/g)];
    if (names.length) facts.push({ kind: 'user_fact', key: 'user.name', content: names.at(-1)![1]!, confidence: 1 });
    if (cities.length) facts.push({ kind: 'user_fact', key: 'user.city', content: cities.at(-1)![1]!, confidence: 1 });
    if (facts.length) {
      const corrected = facts.some((fact) => context.memories.some((old) => old.kind === 'user_fact' && old.key === fact.key && old.content !== fact.content));
      const name = facts.find((fact) => fact.key === 'user.name');
      const city = facts.find((fact) => fact.key === 'user.city');
      return {
        ...base,
        messages: [corrected ? `记住了，以你刚说的为准：${facts.map((fact) => fact.content).join('，')}。` : name ? `好，那我叫你${name.content}。` : `记住了，你现在住在${city!.content}。`],
        summary: summary(corrected ? '用户明确纠正事实，使用同一记忆 key 更新，不改变信任或亲近程度。' : '只提取本轮明确自述的名字或居住城市。'),
        memories: facts,
      };
    }
    if (/我(?:叫什么|叫啥|的名字)|记得.{0,5}(?:名字|怎么称呼)/.test(input)) {
      const name = context.memories.find((item) => item.kind === 'user_fact' && item.key === 'user.name');
      return { ...base, messages: [name ? `你告诉我你叫${name.content}。` : '我还没有记下你希望怎么被称呼。'], summary: summary('从当前实例的有效用户事实中检索称呼；没有则明确不知道。') };
    }
    if (/我(?:住哪|住在哪里|在哪.{0,2}住)|记得.{0,5}(?:城市|住)/.test(input)) {
      const city = context.memories.find((item) => item.kind === 'user_fact' && item.key === 'user.city');
      return { ...base, messages: [city ? `你最近告诉我你住在${city.content}。` : '你还没告诉我现在住在哪个城市。'], summary: summary('查询有效的居住城市事实。') };
    }
    if (/你是.{0,4}(?:ai|AI|人工智能|机器人)|真人吗/.test(input)) {
      return { ...base, messages: ['这是 AI 虚构角色服务；当前甚至还没有调用模型，正在运行确定性的功能演示。'], summary: summary('如实说明服务身份和当前运行模式。') };
    }
    if (/在忙|在做什么|最近怎么样/.test(input)) {
      const goal = context.state.goals.find((item) => item.id === 'market-notes');
      return { ...base, messages: [goal?.status === 'completed' ? '准备清单已经写进笔记了。小册子本身还没做完。' : '我在准备摄影小册子的市集清单，还没有写好。'], summary: summary('按已提交的目标状态描述进展，不虚构工具结果。') };
    }
    return { ...base, messages: ['收到。当前规则演示只能处理少量固定场景；可以试试“我叫小雨”“我住在杭州”，再纠正这些信息。自然聊天需要接入模型。'], summary: summary('输入不匹配演示规则，明确说明限制。') };
  }

  private onLife(context: DecisionContext): Decision {
    const life = context.life!;
    const decision: Decision = { messages: [], summary: summary('观察当前活动与内在需要，暂时继续自己的生活。'), nextWakeMinutes: 60 };
    if (life.current.kind === 'sleep') return { ...decision, summary: summary('睡眠状态不安排即时切换或联系，梦留待醒后理解。') };
    if (!life.planned.length) {
      const activities: LifeActivityPlan[] = context.state.emotion.energy < 0.25
        ? [{ kind: 'rest', title: '安静休息一会儿', detail: '放下手头事情，给自己一点恢复精力的时间。', durationMinutes: 45 }]
        : [{ kind: 'creative_work', title: '整理摄影小册子', detail: '逐步筛选照片，保持自己的创作目标。', durationMinutes: 60 }, { kind: 'meal', title: '准备一顿饭', detail: '结束这段工作后正常吃饭休息。', durationMinutes: 30 }];
      decision.lifePlan = { mode: 'after_current', activities, reason: '当前后续安排为空，按自己的精力补上少量日常活动；不改写当前经历。' };
    }
    if (life.contact && !life.contact.canSend) {
      return { ...decision, socialIntent: { kind: 'none', reason: '当前运行端不允许主动联系，先继续自己的生活安排。', experienceIds: [] } };
    }
    const boundary = context.memories.find(memory => memory.kind === 'user_fact' && memory.key === 'user.contact_preference');
    if (boundary?.content.includes('暂时不想聊天')) {
      return { ...decision, socialIntent: { kind: 'none', reason: '用户之前明确表示暂不聊天，先照常生活。', experienceIds: [] } };
    }
    const seaInterest = context.memories.some(memory => memory.kind === 'user_fact' && memory.key === 'user.interest.sea');
    const candidates = life.unsharedExperiences.filter(experience => experience.at <= context.now && ['small_event', 'activity_completed', 'dream'].includes(experience.kind));
    const experience = (seaInterest ? candidates.find(item => /海/.test(item.title + item.detail)) : undefined) ?? candidates[0];
    const relationship = context.state.relationship;
    const willingness = relationship.trust * 0.4 + relationship.familiarity * 0.3 + relationship.affinity * 0.3 + life.drives.shareDesire * 0.4 + life.drives.socialNeed * 0.2;
    if (experience && (willingness >= 0.45 || (seaInterest && /海/.test(experience.title + experience.detail)))) {
      decision.messages = experience.source === 'dream' || experience.kind === 'dream'
        ? [`醒来还记得一个梦：${experience.detail}`, '这只是梦里的片段，我想起它才跟你说说。']
        : [`刚才有个小片段：${experience.detail}`, seaInterest && /海/.test(experience.title + experience.detail) ? '想起你说过喜欢看海，就想把这个片段告诉你。' : '觉得你也许会对这个片段有兴趣。'];
      decision.summary = summary('从运行端已经产生的未分享经历中选一项，结合关系和明确用户兴趣提出分享。');
      decision.socialIntent = { kind: 'share', reason: seaInterest ? '这段已发生经历与用户明确表达的海边兴趣有关。' : '已有经历值得分享，当前熟悉程度和分享欲支持联系。', experienceIds: [experience.id] };
      decision.driveDelta = { shareDesire: -0.05 };
    } else if (life.drives.curiosity >= 0.6 && relationship.familiarity >= 0.2 && seaInterest) {
      decision.messages = ['你之前说喜欢看海，更喜欢清晨的海面，还是傍晚的时候？'];
      decision.socialIntent = { kind: 'ask', reason: '基于已知兴趣和已有熟悉程度，想进一步了解用户。', experienceIds: [] };
      decision.driveDelta = { curiosity: -0.05 };
    } else {
      decision.socialIntent = { kind: 'none', reason: '没有足够具体、适合此刻分享的话题，继续自己的活动。', experienceIds: [] };
    }
    return decision;
  }

  private onToolResult(context: DecisionContext): Decision {
    const body = context.trigger.body;
    const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args as Record<string, unknown> : {};
    const base: Decision = { messages: [], summary: summary('记录工具返回，未推导额外进展。'), nextWakeMinutes: 120 };
    const goal = context.state.goals.find((item) => item.id === 'market-notes' && item.status === 'active');
    if (body.status === 'succeeded' && body.tool === 'write_note' && args.path === NOTE_PATH && body.output !== undefined && goal) {
      return {
        ...base,
        messages: ['刚把市集准备清单写进笔记了。', '接下来还要挑照片。现在只是写好了清单，小册子还没完成。'],
        summary: summary('write_note 已返回成功，完成范围只限于清单写入。两条主动消息由发送策略决定是否投递。'),
        goalUpdates: [{ id: goal.id, status: 'completed', note: `写入 ${NOTE_PATH} 成功；证据来自工具结果事件 ${context.trigger.id}。` }],
        memories: [{ kind: 'experience', key: 'market.prepare-note', content: `工具确认已写入市集准备清单：${NOTE_PATH}。未声称完成印刷、参展或销售。`, confidence: 1 }],
        emotionDelta: { valence: 0.05, arousal: -0.02 },
      };
    }
    if (body.status === 'failed' || body.status === 'unknown') {
      return {
        ...base,
        summary: summary(body.status === 'unknown' ? '工具结果不确定，不能声称完成，也不在本轮盲目重试。' : '工具明确失败，保留未完成目标。'),
        ...(body.status === 'unknown' && goal && body.tool === 'write_note' && args.path === NOTE_PATH
          ? { goalUpdates: [{ id: goal.id, status: 'paused' as const, note: '写入结果不确定，等待人工核对后再恢复目标，避免重复写入。' }] }
          : {}),
      };
    }
    return base;
  }
}
