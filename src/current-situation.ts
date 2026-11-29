import type { NovelEntry } from './narrative-types.ts';
import type { Observation } from './types.ts';
import type { Store } from './store.ts';

/** Keep a short span of actual sent messages, so small repeated updates cannot
 * disappear behind the newest bubble. This is context, never a sending limit.
 * Entries have already passed the ordinary knowledge/forgetting boundary. */
export function currentExchangeSources(entries:NovelEntry[]):string[]{
  const ordered=[...entries].sort((a,b)=>a.at-b.at||a.seq-b.seq);
  const incoming=ordered.filter(e=>e.kind==='user_message'||e.kind==='perception'&&e.details?.messageAcquisition===true).at(-1);
  const sent=ordered.filter(e=>e.kind==='speech'&&e.details?.to==='user'&&e.details?.disposition==='stored');
  return [...new Set([...(incoming?[incoming.id]:[]),...sent.slice(-6).map(e=>e.id)])];
}

export type ContactOrigin='reply'|'initiative'|'continuation';
/** Classify the causal conversation, not the last transport/tool event. Never
 * use this label to grant knowledge or to block a character's chosen message. */
export function contactOrigin(store:Store,trigger:Observation,episode?:{rootEventId:string}|null):ContactOrigin {
  const seen=new Set<string>();
  const walk=(id:string):ContactOrigin=>{
    if(seen.has(id)||seen.size>=32)return 'continuation';seen.add(id);
    const row=store.db.prepare('SELECT kind,body FROM events WHERE id=?').get(id) as {kind:string;body:string}|undefined;
    if(!row)return 'continuation';
    if(row.kind==='user_message')return 'reply';
    const body=JSON.parse(row.body);
    if(row.kind==='tool_result'&&typeof body.actionId==='string'){
      const action=store.db.prepare('SELECT source_event_id FROM actions WHERE id=?').get(body.actionId) as {source_event_id:string}|undefined;
      return action?walk(action.source_event_id):'continuation';
    }
    if(row.kind==='conversation'&&typeof body.episodeId==='string'){
      const source=store.db.prepare('SELECT root_event_id FROM conversation_episodes WHERE id=?').get(body.episodeId) as {root_event_id:string}|undefined;
      return source?walk(source.root_event_id):'continuation';
    }
    return 'initiative';
  };
  if(trigger.kind==='user_message')return 'reply';
  // Only prepareConversation's applicable episode is supplied here. Unrelated
  // background observations must not inherit an arbitrary old conversation.
  if(episode&&episode.rootEventId!==trigger.id)return walk(episode.rootEventId)==='reply'?'reply':'continuation';
  const origin=walk(trigger.id);
  return ['tool_result','conversation'].includes(trigger.kind)&&origin!=='reply'?'continuation':origin;
}

type Input=Record<string,any>;
const at=(entry:Input)=>String(entry.acquiredAt??entry.details?.readAt??entry.at??'');
/** No database reads: the snapshot cannot discover unseen notifications. The
 * latest displayed facts summarize the same sources as the ordered timeline. */
export function communicationSituationText(input:Input):string {
  const lines:string[]=[];
  const currentTool=input.trigger?.kind==='tool_result'?{kind:'tool_result',at:input.trigger.createdAt,details:input.trigger.body}:undefined;
  const entries:Input[]=[...(input.recentExperience??[]),...(input.recentMessages??[]).map((e:Input)=>({...e,kind:e.direction==='in'?'user_message':'speech',to:'user',speechDelivered:e.direction==='out'})),...(currentTool?[currentTool]:[])]
    .sort((a,b)=>at(a).localeCompare(at(b)));
  const batch=input.trigger?.body?.receivedMessages;
  const received=Array.isArray(batch)&&batch.length?batch.at(-1)?.receivedAt:input.trigger?.createdAt;
  const current=input.trigger?.kind==='user_message'?{kind:'user_message',at:received,details:{readAt:input.trigger.readAt??input.time?.clock?.localDateTime,receivedAt:received}}:undefined;
  const read=current??entries.filter(e=>e.kind==='user_message').at(-1);
  const sentEntries=entries.filter(e=>e.kind==='speech'&&e.to==='user'&&e.speechDelivered===true);
  const sent=sentEntries.at(-1);
  if(sent){
    lines.push(`最近一次已经向对方发出的话在 ${sent.at}。这是已经说过的话，不是待发送的草稿。`);
    if(!current&&read&&at(read)<=at(sent)){
      const count=sentEntries.filter(e=>at(e)>=at(read)).length;
      lines.push(`当前展开的交流记录中，最近读到对方的话后，自己已经发出 ${count} 条消息。`);
      lines.push('在随后已经查看的经历里，尚未看到对方新的回应；这不说明对方此刻是否又发了消息，也不代表对方的态度。');
    }
  }
  if(read)lines.push(`最近一次实际读到对方的话在 ${at(read)}${read.details?.receivedAt&&read.details.receivedAt!==at(read)?`，原发送时间为 ${read.details.receivedAt}`:''}。`);
  const check=entries.filter(e=>e.kind==='tool_result'&&e.details?.status==='succeeded'&&['check_notifications','read_messages'].includes(e.details?.tool)).at(-1);
  if(check){
    const n=check.details.output?.unreadCount??check.details.output?.remainingUnread;
    if(typeof n==='number'){
      lines.push(`${check.at} 查看手机时，${n===0?'没有看到尚未打开的消息':`还有 ${n} 条尚未打开的消息`}。`);
      if(read&&at(read)>=at(check))lines.push('后来已经打开过对话；上次通知列表里的条数不能继续当作现在的未读数。');
      else lines.push('这是上次查看时的情况，之后没有查看的内容仍然不知道。');
    }
  }
  const episode=input.conversation?.episode;
  if(episode?.waitingFor==='world')lines.push('刚才的交流还在等待实际感知到外界后续；不能把预期当作结果。');
  if(episode?.waitingFor==='tool')lines.push('刚才的交流还在等待操作的实际结果。');
  return lines.join('\n');
}

/** Activity feedback is available for acting, not presented as phone dialogue. */
export function activitySituationText(input:Input):string {
  const lines:string[]=[];
  if(input.phoneAttention?.activity)lines.push(`正在投入：${input.phoneAttention.activity}`);
  else if(input.attentionPlan?.activity)lines.push(`正在投入：${input.attentionPlan.activity}`);
  for(const item of (input.pendingActions??[])){
    const feedback:Array<Input>=Array.isArray(item.feedback)?item.feedback:[];
    const known=feedback.map(entry=>`${entry.at}${entry.acquiredAt&&entry.acquiredAt!==entry.at?`（${entry.acquiredAt} 才实际感知到）`:''}：${entry.text}`);
    lines.push([`${item.startedAt} 开始尝试：${item.text}`,
      ...(known.length?[`与这次尝试有关、已经实际感知的后续：\n${known.join('\n')}`]:[]),item.note].filter(Boolean).join('\n'));
  }
  return lines.join('\n');
}

/** Compatibility view; the actual prompt presents these as separate sections. */
export function currentSituationText(input:Input):string {
  return [communicationSituationText(input),activitySituationText(input)].filter(Boolean).join('\n');
}
