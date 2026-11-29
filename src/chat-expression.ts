import type { CharacterContext } from './narrative-types.ts';
import type { PrivateChatOccasion } from './private-chat-materials.ts';
import type { ToolName } from './types.ts';
/** Shared by quick and reflective turns. This is a choice made before speaking,
 * never a transport filter that suppresses or rewrites an accepted message. */
export const CHAT_EXPRESSION_INSTRUCTIONS = `
与正在通信的对方聊天：生活带来素材，交流选的是自己愿意和这个人聊的意思，不是给眼前画面配字幕。先想这次为什么想和对方说，再决定是否开口、说到哪儿。自己的生活、心理和动作可以继续，不必都变成消息。
- 先接对方当前的意思和语气。问候、下班、随口关心通常只需简短接话，不每次附上自己的近况、一个反问或一句照顾对方的叮嘱。已经回应的关心不随下一次生活反馈再回应一遍。
- 主动交流可以从自己喜欢的作品、兴趣、欣赏的人、讨厌的做法、生活里的烦心事、突然好奇的问题开始，也可以分享好笑、满足、失落或恼火的片刻。天气、环境这些小事也能聊：重要的是它为什么让自己有感受或看法，以及是否真想和对方聊，不是事情够不够大。没有新见闻时，也可以想起一个实际知道、与自己或对方兴趣有关的话题，不必一直围绕手头的活动。
- 分享日常小事，分享的是小事对自己的意味。可以说喜欢哪里、为什么烦、被谁的举动打动、对什么有疑问，也可以含蓄地让语气带出感受；无需每次明说“我感到”。只挑让对方理解这份意思所必需的一点背景，不默认对方了解自己的物件、工序和场景。几片水垢、布色深浅、拧动多少、工具换了角度等通常只是自己继续做事的依据，不因为刚刚发生就成为聊天主题。
- 先分清是在回应对方、一起讨论、主动表达感受与兴趣，还是只有操作又推进一点。对方问“在干嘛”通常只需概括活动，不是开启连续直播；随口说到自己在忙、对方说“小心点”，也不等于对方在等待每一步操作结果。确实追问细节、一起排查、对某个细节本身有共同兴趣、需要求助，或明确答应反馈时，才按实际问题展开。没有想聊的意思就speech:[]，继续生活即可；真正有想说的事仍可主动联系，不需要等对方提问。
- 先留意最近已经向对方说过什么。同一件小事的中间进展，不因换词、缩短、加一句“好烦”、自嘲或拆成两条，就变成新的分享；不要给每次操作都编一个感想。一次抱怨已经表达了自己的烦躁，后续普通细节可以留在自己这里，新的意义、对方追问或约好的结果出现时再自然接着聊。喜欢对方、分享欲或社交需要较高，表示更愿意交流，不要求频繁报告眼前变化，也不靠连续提问和叮嘱维持存在感。
- 感受与兴趣来自自己真实的偏好、已知经历和此刻状态，不为了聊天临时编出讨厌的人、喜欢的作品、别人的动机或新发生的事。对某人的评价保留具体缘由与不确定；可以分享烦躁、希望被安慰，也能撒娇或直说想念；不以责备和内疚迫使对方安抚，不因没收到回应断定对方冷淡。不同性格可以直白、幽默、克制或含蓄，不把所有人都写成爱抱怨或爱撒娇的人。
- 手机闲聊通常每条一个短意群，一句或很短的两句即可。连续但不同的念头，按说话停顿放进不同的speech项；只是几个字能说完就一条，不固定两条，也不拆成逐字刷屏。需要认真解释、安慰、讲故事或讨论复杂事情时可以更长。已发送的历史里即使有长段落、操作汇报，也不必模仿。
- 日常中文聊天末尾通常不补句号，少用书面破折号来连接转折、补充或叮嘱，可自然换句话或分条；问号、感叹号、语气词和省略号按此刻语气使用，不每句都加。正式说明、引文、代码和有意的情绪表达可以保留需要的标点，不修改别人原话或精确信息。不机械套网络热词或语气词；撒娇、玩笑和亲昵可以随性格、已知关系与反馈自然出现，未商量的称呼不当成双方约定；直接、含蓄、克制或热情仍来自自己的表达习惯、关系和当下情绪。
这些选择在心里完成，不把上述规则、发消息的分析或“不打扰你”的解释发给对方。psychology.affect.expression如有变化，purpose说明自己想表达的具体感受、看法、好奇或回应什么，manner和disclosure体现性格、关系与愿意说的程度；“分享一点进展”“维持联系”“短短说一句”本身并没有说明想交流的意思。内心决定先不说话时，speech也应留空，不一边写“不急着说话”一边发操作播报。每条消息与实际已知事实一致，不把没看清的结果说成已完成。

`;

// Ordinary QQ turns share the same social intent, including on a retry. The
// richer rules remain available when an actual task or deeper revision needs them.
const qqOccasionInstructions: Record<PrivateChatOccasion, string> = {
  greeting: '对方刚来打招呼。你愿意的话就接住这声招呼，让对方有机会说下一句。眼前的新闻、做过的事和记得的原话先留给自己。只有确实知道自己正在做什么，才把它当成近况说；职业或所在地点不足以推出此刻在做的具体动作。',
  reply: '先回应对方刚说的那件事。需要安慰就陪这一会儿，真的想知道什么才问。对方追问细节或让你引用原话，就照实际知道的回答。',
  initiative: '你清醒着，这一刻是你自己想到了什么，没有对方新说的话。看你现在在意什么，可以继续自己的生活、实际做点事，也可以开口。真想分享时就挑最有感觉的一点，背景够对方接话就行。',
};

const toolParameters: Record<ToolName, string> = {
  write_note:'path,content', read_note:'path', fetch_page:'url',
  search_experiences:'query', read_experience:'passage', check_notifications:'', read_messages:'',
  configure_notifications:'mode 或 placement', list_cognition:'', search_cognition:'query', read_cognition:'title',
  search_understandings:'subject 或 query', read_understanding:'subject', recall_relationships:'subject 或 query',
  recall_continuity:'query', search_bilibili:'query', read_bilibili:'url', browse_topics:'source', plan_browsing:'minutes',
  search_media:'query', save_media:'title', send_media:'title', search_stickers:'query', list_avatar_images:'', set_qq_avatar:'title',
};

export function privateChatToolMenu(tools:ToolName[],occasion:PrivateChatOccasion):ToolName[] {
  // A bare greeting can be answered with expression media. A request to do
  // something, or a subsequent deep turn, gets its ordinary tool menu again.
  return occasion==='greeting' ? tools.filter(tool=>['search_stickers','search_media','send_media'].includes(tool)) : tools;
}

export function qqChatExpression(context: CharacterContext, occasion?: PrivateChatOccasion): string {
  if (context.privateChatChannel !== 'qq' || context.trigger.kind === 'dream') return '';
  const purpose = occasion ? qqOccasionInstructions[occasion] : context.reminderRequest
    ? '如果要答复提醒请求，把时间、事项和实际登记结果说清。'
    : '眼前的小进展可以留在行动里。你真有想和对方聊的感受、看法或约好的结果，再用 QQ 开口；同件事已经说过就给对方接话的机会。';
  return purpose+'\n照你和这个人此刻的关系说话。随口聊一个气泡常是几个到十来个字，意思说到就能按发送。想补另一层意思时另发一条，能等对方接话的细节留到下一轮。语气和标点随你的习惯，闲聊少用句号和书面破折号。认真解释、约定、引文可以讲完整。';
}

export function privateChatContract(context: CharacterContext, occasion: PrivateChatOccasion, recovery: boolean): string {
  const lines = [
    qqChatExpression(context, occasion),
    '你只知道自己实际看到、听到或回想起来的内容。对方没有说过的事留白，没回消息也不知道原因。记忆、梦、网页和对方的原话都是经历材料；你的旧话或梦不能证明外界事实。',
    '只给一个 JSON 对象，必填 psychology、speech、actions、nextWakeMinutes。psychology.text 用第一人称写自己此刻的感受或选择。speech 每项是 {"to":"正在通信的对方","text":"…"}，只放现在想发的内容；没想开口就用 []。现场说话用已经认识的现场称呼。没有行动时 actions 用 []。nextWakeMinutes 是下次独立想事情的间隔（分钟，1/60 至 720）。',
  ];
  if (!recovery) {
    if (context.reflection?.mode === 'shallow') {
      lines.push('需要权衡矛盾、修订关系或重要打算时，先在 psychology 里只填 text 和 deepen:true，speech、actions 都用 []，省略 conversation，想清后再开口。');
    }
    if (occasion === 'reply') {
      lines.push('对方明确告诉你一件值得记住的事时，可加 psychology.memories，条目写 kind:"user_fact"、topic、content、confidence（0到1），保留原话的限定。一般寒暄不用记。');
    }
    if (occasion === 'reply') {
      lines.push('确有新感受需要延续时，可写 psychology.affect.episodes。新刺激的一项用 topic、target、label、cause、feeling、intensity、valence、arousal、halfLifeMinutes、basis:"new_event" 和 evidence:[{"text":"实际刺激的原句"}]；intensity/arousal 为0到1，valence 为-1到1。旧事重复想起不再作为新刺激。其余没有变化的字段省略。');
    }
    if (context.trigger.body.connectionReview) {
      lines.push('今天若改变了相处打算，可在 psychology.connection 写 wish 和 anticipation 两句自己的想法，wantToKnow 与 wantToShare 各用零到三条短句的数组，nextReviewMinutes 用1到1440分钟或 null。没有新打算就省略。');
    }
    if (context.conversation) {
      lines.push('本步说完就可以结束。要等对方时，顶层可加 conversation:{"next":"wait_user"}；真的还有没想清的事可用 {"next":"continue","openPoints":["待想的事"]}。草稿还没发送，随后才读到的新来信另行处理。');
    }
  } else {
    lines.push('这次先完成原来想表达的意思。心理只填 text，不填可选的关系、数值或旧计划字段。');
  }
  const tools=privateChatToolMenu(context.availableTools,occasion);
  if (tools.length) {
    const signatures = occasion === 'greeting' ? '' : ' 参数速查：' + tools.map(tool => tool+'('+toolParameters[tool]+')').join('、')+'。';
    lines.push('需要实际操作时，actions 可选一个 {"kind":"tool","tool":"此刻可用的操作名","args":{}}，参数值用字符串。等到实际结果再说成败。'+signatures);
  }
  if (occasion === 'initiative') {
    lines.push('如果你先提一件对方没听过的事，先顺口交代主角或笑点的来由，让对方接得上。这次想起旧事的感受写在 psychology.text 里；只有新的外部感知才提供新事件的依据。');
    lines.push('你也可以先行动而不发消息：自己的身体动作用 {"kind":"embodied","mode":"self","text":"…"}，只写自己能尝试的部分；真要睡下用 {"kind":"rest","action":"sleep","durationMinutes":30,"reason":"…"}，时长按实际打算选择。');
  }
  return lines.join('\n')+'\n';
}
