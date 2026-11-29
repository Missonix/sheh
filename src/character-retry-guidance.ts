/** Host-authored repair instructions only. Never copy error text (which can
 * contain private identifiers or untrusted output) into lived experience. */
export function characterRetryGuidance(error: string | undefined): string {
  if (!error) return '';
  const general = '这次请简要完整表达当前所想、所说及必要动作，不重抄旧记忆和计划。没有新的外部确认时，不要给旧约定增添依据。';
  let repair = '';
  if (error.startsWith('Decision must be strict JSON')) {
    repair = '只返回一个完整 JSON 对象；文本中的双引号、换行须正确转义，不加说明、Markdown 或第二个对象。';
  } else if (error.startsWith('模型达到本次输出长度上限')) {
    repair = '优先完成一个简短而完整的步骤，只保留本轮必要字段；不要逐项复述资料、展开所有支线或写满每个字段。重要但尚未想清的事可以留到后续，不补造结论。';
  } else if (error.startsWith('Sleep duration must be between')) {
    repair = '此刻确实睡下才写 rest / sleep，durationMinutes 填明确的分钟数，范围 1/60 至 1440。例如半小时填数字 30。打算稍后休息可写在心理里；保持清醒就省略睡眠动作。';
  } else if (error.startsWith('新的感受需要明确的实际刺激')) {
    repair = '每个 basis="new_event" 的感受都用 evidence:[{"text":"实际已感知的原句"}] 指出具体刺激；多条输入时逐项选择确实相关的原文，不把自己的解释当作外部刺激。只是重想旧事用 reappraisal 或 rumination，正在平复用 settling；没有新变化可省略，不能为了通过格式而编造引文或改变感受缘由。';
  } else if (error.startsWith('认识审视标为 changed 时')) {
    repair = 'understandingReview 只回答“值得重新想一想的已知经历”这一组材料。选 changed 须同时写出由这组经历支持的 understandings，并引用其中真正相关的原文。对其他新输入形成的认识不能代替这次回顾：旧认识没有变化用 unchanged，未考虑或资料不足用 deferred，也可以省略审视结论；不为完成回顾制造新认识。';
  } else if (error.startsWith('活动结果须来自实际观察或成功工具回执')) {
    repair = '只有亲自感知的结果或真实成功工具回执才能确认活动完成或失败，并引用对应原文。自己的心理、台词、动作意图、梦与对方自述不能证明已经做成；尚未确认时保留未决状态，不把缺少结果当作失败，也不要重复执行同一次尝试。';
  }
  return general + (repair ? '\n本轮表达校正：' + repair : '');
}

/** A fresh decision on the same visible materials. No failed speech, state
 * patch, guessed evidence or unregistered recipient is carried forward. */
export function recoveryContract(): string {
  return `你在经历眼前的事情。依据真实读到的内容、自己的性格与关系做一个简短完整的决定，保留自己的态度。只控制自己；未知的时间、他人想法、工具结果不能补写。私聊可以分条，也可以不发。
只返回一个严格 JSON 对象。四个顶层字段为 psychology、speech、actions、nextWakeMinutes。psychology 只写 {"text":"自己的实际感受和打算"}。本轮不要展开可选的数值、关系档案、证据引文、位置确认或旧计划修订；此前经过和感受仍可影响你的选择。
speech 是数组。每个元素只有 to 和 text；私聊用“正在通信的对方”，现场人物用实际看到的“交谈时使用的称呼”。不知道称呼时可以仅描述自己的动作。不要把私聊错发给店员，也不要把对店员说的话发给通信者。actions 没有就用 []；自己的动作示例 {"kind":"embodied","mode":"self","text":"我想做的动作"}。需要核实时可使用实际可用的工具，工具动作写 {"kind":"tool","tool":"工具名","args":{}}，参数均为字符串。工具结果尚待返回，不宣称成功。
完整示例 {"psychology":{"text":"我有点在意，想先说清自己的意思。"},"speech":[{"to":"正在通信的对方","text":"这件事我想自己选"}],"actions":[],"nextWakeMinutes":15}。nextWakeMinutes 必须是 1 到 720 的整数，通常填 15。不要复制示例的台词。缺少依据只表达已经知道的部分。输出 JSON 以外不要加文字。
角色收到的上下文：
`;
}
