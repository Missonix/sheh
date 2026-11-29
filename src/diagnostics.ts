import {onlineBrowsingAudit} from './online-browsing.ts';
import { counterpartPortrait } from './counterpart-portrait.ts';
import { connectionPlanAudit } from './connection-plan.ts';
import { relationshipStartAudit } from './relationship-start.ts';
import { channelBinding, channelDiagnostics } from './channel-runtime.ts';
import { qqGroupCapability } from './qq-group-capability.ts';
import { qqPeopleOverview } from './qq-people.ts';
import { phoneAttentionContext } from './focus-state.ts';
import { behaviorContinuityContext } from './behavior-continuity.ts';
import { experienceThreadsContext, experienceThreadsAudit } from './experience-threads.ts';
import { commonGroundContext, commonGroundAudit } from './common-ground.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './store.ts';
import type { RuntimeStatus } from './types.ts';
import { nextAwakeAt, evolveState } from './domain.ts';
import type { LifeState } from './life-types.ts';
import { listReminders } from './reminders.ts';
import { memoryOverview } from './memory-store.ts';
import { semanticDiagnostics, readSemanticLinks } from './semantic-store.ts';
import { collectSemanticObjects } from './semantic-runtime.ts';
import { memoryCallsToday } from './memory-research.ts';
import { sleepDiagnostics, evolveNarrativeState } from './sleep-state.ts';
import { awarenessDiagnostics, messageAwareness } from './message-awareness.ts';
import { narrativeMind } from './narrative-store.ts';
import { narrativeTimeContext } from './narrative-time.ts';
import { narrativeRecoveryDiagnostics } from './narrative-recovery.ts';
import { conversationDiagnostics } from './conversation.ts';
import { foregroundCallsByPurpose } from './model-usage.ts';
import { configuredFallbackModelRoute, configuredModelRoute, configuredWorldModelRoute } from './providers/model-route.ts';
import { reflectionConfig } from './fast-reflection.ts';
import { activityAttentionDiagnostics } from './activity-attention.ts';
import { characterContextOverview } from './character-context.ts';
import { workingMemoryOverview } from './working-memory.ts';
import { relationshipContext, relationshipAudit } from './relationship.ts';

function reminderDiagnostics(store:Store,status:RuntimeStatus,cursor:number,eventId?:string){
  return listReminders(store,100,eventId).map(reminder=>({...reminder,
    displayed:Boolean(reminder.messageId&&cursor>=reminder.messageId),
    ...(reminder.status==='pending'&&status.paused?{blockedReason:reminder.expiresAt===null?'角色已由管理员暂停，恢复后继续投递；模型未设置截止时间':'角色已由管理员暂停，恢复后才可投递；超过模型指定的截止时间将标记错过'}:{}),
  }));
}

export function callBudget(store: Store, now: number) {
  const start = Date.parse(new Date(now).toISOString().slice(0, 10));
  const byPurpose = foregroundCallsByPurpose(store,start,start+86400000);
  const used = byPurpose.reduce((sum, row) => sum + row.calls, 0);
  // Keep the historical response field for clients; it now reports usage only.
  return { used, limit: null, resetsAt: null, unlimited:true,byPurpose,
    memory: { used: memoryCallsToday(store, now), limit:null, resetsAt:null, enabled:store.config.memoryConsolidation?.enabled!==false } };
}

/** Read-only continuation facts shared by receipts and the trace inspector. */
export function conversationProgress(store: Store, rootEventId: string) {
  const row=store.db.prepare('SELECT body FROM conversation_episodes WHERE root_event_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 1').get(rootEventId) as {body:string}|undefined;
  if(!row)return null;
  const episode=JSON.parse(row.body);
  const task=store.db.prepare('SELECT id,status,error,due_at,attempts FROM events WHERE dedup=?').get(`conversation:${episode.id}:${episode.revision}`) as {id:string;status:string;error:string|null;due_at:number;attempts:number}|undefined;
  return {id:episode.id,status:episode.status,step:episode.step,nextAt:episode.nextAt,
    taskId:task?.id??null,taskStatus:task?.status??null,error:task?.error??null,dueAt:task?.due_at??null,attempts:task?.attempts??0};
}

export function terminalCursor(dataRoot: string, id: string): number {
  try {
    const saved = JSON.parse(readFileSync(join(dataRoot, `terminal-${id}.cursor.json`), 'utf8'));
    return Number.isSafeInteger(saved.cursor) && saved.cursor >= 0 ? saved.cursor : 0;
  } catch { return 0; }
}

/** A receipt reports persisted workflow facts, not whether a person read a message. */
export function messageReceipt(store: Store, status: RuntimeStatus, eventId: string, cursor = 0, currentBudget?: ReturnType<typeof callBudget>) {
  const receivedEvent = store.db.prepare('SELECT * FROM events WHERE id=?').get(eventId) as any;
  if (!receivedEvent || receivedEvent.kind !== 'user_message') throw new Error('找不到这条用户消息');
  const awareness = messageAwareness(store,eventId) ?? null;
  const processingId = awareness?.processedEventId ?? eventId;
  const event = processingId===eventId?receivedEvent:(store.db.prepare('SELECT * FROM events WHERE id=?').get(processingId) as any)??receivedEvent;
  const run = store.db.prepare('SELECT * FROM runs WHERE event_id=? ORDER BY rowid DESC LIMIT 1').get(processingId) as any;
  const decision = run?.decision ? JSON.parse(run.decision) : undefined;
  const reply = store.db.prepare(`SELECT count(*) AS n,max(id) AS last FROM messages WHERE direction='out' AND (source_event_id=? OR batch_id IN
    (SELECT s.run_id FROM conversation_steps s JOIN conversation_episodes e ON e.id=s.episode_id WHERE e.root_event_id=?))`).get(processingId,processingId) as any;
  const conversation=conversationProgress(store,processingId);
  let stage = 'queued', label = '已收到，等待处理', dueAt = event.due_at;
  if (event.status === 'superseded') { stage = 'superseded'; label = '已因记忆修正取消处理'; }
  else if (awareness && awareness.readAt === null) {
    stage='unread';
    label=awareness.notifiedAt!==null?'已察觉提示，尚未查看正文':awareness.stageAtArrival==='deep'?'已送达，深睡中尚未感知':'已送达，角色尚未查看';
  } else if (event.status === 'done') {
    if (reply.n) { stage = 'replied'; label = cursor >= reply.last ? '已回复，终端已显示' : '已回复，等待终端显示'; }
    else if(conversation?.status==='continue'){
      dueAt=conversation.dueAt??dueAt;
      if(status.paused){stage='paused';label='交流已暂停，尚未发送消息';}
      else if(conversation.taskStatus==='failed'){stage='failed';label='交流续想失败，需重试';}
      else if(conversation.error&&dueAt>status.now){stage='retry_wait';label='续想失败，等待自动重试';}
      else{stage='thinking';label='已收到，角色仍在组织表达';}
    }
    else if(conversation?.status==='deferred'){stage='deferred';label='交流待续，尚未发送消息';}
    else if(conversation?.status==='wait_event'){stage='waiting_event';label='等待实际事件或工具结果';}
    else { stage = 'silent'; label = '已处理，本轮没有发送消息'; }
  } else if (event.status === 'failed') { stage = 'failed'; label = '处理失败，需手动重试'; }
  else if (status.paused) { stage = 'paused'; label = event.status === 'running' ? '已暂停，当前调用结果将取消提交' : '已收到，角色已暂停'; }
  else if (event.status === 'running') { stage = 'processing'; label = '正在调用模型'; }
  else if (status.sleeping && !(store.config.lifeEngine==='narrative'&&store.config.lifeEnabled!==false)) { stage = 'sleeping'; label = '已收到，等角色醒来后处理'; dueAt = nextAwakeAt(store.persona, status.now); }
  else if (event.error && event.due_at > status.now) { stage = 'retry_wait'; label = '上次处理失败，等待自动重试'; }
  return {
    eventId, eventStatus: event.status, receivedEventStatus:receivedEvent.status, processingEventId:processingId,
    stage, label, receivedAt: receivedEvent.created_at, awareness,
    attempts: event.attempts, error: event.error ?? null, dueAt,
    runId: run?.id ?? null, startedAt: run?.started_at ?? null,
    finishedAt: run?.finished_at ?? null,
    summary: run?.status === 'completed' ? decision?.summary ?? null : null,
    displayed: Boolean(reply.n && cursor >= reply.last),
    replyCount: Number(reply.n),
    conversation,
    reminders:reminderDiagnostics(store,status,cursor,eventId),
  };
}

export function instanceDiagnostics(store: Store, status: RuntimeStatus, dataRoot: string) {
  const cursor = terminalCursor(dataRoot, status.id);
  // All receipts describe this same snapshot. Recomputing the daily ledger for
  // each of 100 messages made ordinary admin polling monopolize the runtime.
  const budget = callBudget(store, status.now);
  // Fetch the latest messages, not the first page of the terminal's incremental inbox.
  const boundary = store.db.prepare('SELECT id FROM messages ORDER BY id DESC LIMIT 1 OFFSET 99').get() as {id:number}|undefined;
  const messages = store.messages(boundary ? boundary.id - 1 : 0, 100).map(message => ({
    ...message,
    ...(message.direction === 'in' ? { receipt: messageReceipt(store, status, message.sourceEventId, cursor, budget) } : {}),
  }));
  const config = store.config;
  const fallback=config.provider==='demo'?null:configuredFallbackModelRoute();
  const life=store.get<LifeState>('life');
  const lifeEvent=store.db.prepare("SELECT due_at FROM events WHERE kind='life' AND status='pending' ORDER BY due_at LIMIT 1").get() as any;
  const narrativeActive=config.lifeEngine==='narrative'&&config.lifeEnabled!==false;
  // "environment" is intentionally redacted by the HTTP boundary. This narrow,
  // non-secret notification projection must not weaken that generic protection.
  const attention=narrativeActive?awarenessDiagnostics(store,status.now):null;
  const awareness=attention?{revision:attention.revision,unreadCount:attention.unreadCount,recent:attention.recent,notificationEnvironment:attention.environment}:null;
  // Only timestamps are needed here; do not build a role prompt or update its
  // derived knowledge index merely because an administrator refreshes a page.
  const sceneTimes=narrativeActive?store.db.prepare(`SELECT
    max(CASE WHEN kind IN ('perception','embodied') THEN occurred_at END) AS scene,
    max(CASE WHEN kind='perception' THEN occurred_at END) AS external
    FROM narrative_entries WHERE seq>? AND occurred_at<=?`).get(store.get<number>('narrative_context_cutoff')??0,status.now) as {scene:number|null;external:number|null}:null;
  return {
    relationshipStart:relationshipStartAudit(store),
    onlineBrowsing:onlineBrowsingAudit(store),counterpart:counterpartPortrait(store,status.now),connection:connectionPlanAudit(store,status.now),
    studio:store.get('studio_template')??null,
    channel:channelDiagnostics(store),qqPeople:qqPeopleOverview(store),
    qqGroupCapability:status.qqGroupCapability??qqGroupCapability(store.config.clock,channelBinding(store)),
    status, persona: store.persona, state: store.state.affect?(narrativeActive?evolveNarrativeState(store,store.state,status.now):evolveState(store.state,store.persona,status.now)):store.state,
    rest:narrativeActive?sleepDiagnostics(store,status.now):null,
    relationships:{...relationshipContext(store,'',status.now,{limit:20,maxBytes:24000}),history:relationshipAudit(store,{now:status.now,limit:40})},
    experienceThreads:{...experienceThreadsContext(store,'',status.now,{limit:24,maxBytes:24000,includeClosed:true}),history:experienceThreadsAudit(store,{now:status.now,limit:40})},
    commonGround:{...commonGroundContext(store,'',status.now,{limit:20,maxBytes:24000}),history:commonGroundAudit(store,{now:status.now,limit:40})},
    behaviorContinuity:behaviorContinuityContext(store,'',status.now,{includeDeferred:true}),
    phoneAttention:phoneAttentionContext(store,status.now),
    awareness,
    sceneTime:sceneTimes?narrativeTimeContext(store.persona.timezone,status.now,narrativeMind(store,status.now),sceneTimes.scene,sceneTimes.external):null,
    worldRuntime:narrativeActive?narrativeRecoveryDiagnostics(store,status.now):null,
    config: { id: config.id, provider: config.provider, clock: config.clock, paused: config.paused,
      allowedTools: config.allowedTools, allowedHosts: config.allowedHosts, quietHours: config.quietHours,
      minContactMinutes: config.minContactMinutes, maxUnansweredBatches: config.maxUnansweredBatches,
      lifeEnabled:config.lifeEnabled!==false,lifeEngine:config.lifeEngine??'causal' },
    life:life?{...(store.inspect('life') as Record<string,unknown>),
      lastSocialDecision:store.get('last_social_decision'),nextReflectionAt:Math.min(lifeEvent?.due_at??Infinity,status.nextWakeAt??Infinity)}:null,
    reminders:reminderDiagnostics(store,status,cursor),
    narrative:store.inspect('novel'),
    conversation:conversationDiagnostics(store),
    world:store.inspect('world'),
    messages, events: (store.inspect('events') as Array<Record<string,unknown>>).map(event=>event.kind==='user_message'?{...event,awareness:messageAwareness(store,String(event.id))??null}:event), runs: store.inspect('runs'), actions: store.inspect('actions'),
    memory: memoryOverview(store, status.now), budget, terminal: { cursor },
    reflection:{mode:reflectionConfig().mode,configured:Boolean(process.env.TYPESAFE_API_KEY)},
    activityAttention:activityAttentionDiagnostics(store,status.now),
    characterContext:characterContextOverview(store),
    workingMemory:workingMemoryOverview(store,status.now),
    semantic:{...semanticDiagnostics(store,status.now),links:(()=>{const o=collectSemanticObjects(store,status.now);return readSemanticLinks(store,'intentions',[...o.intentions,...o.statements],{enabled:true,now:status.now}).slice(0,50);})()},
    model: { id: config.provider === 'demo' ? 'demo（离线规则）' : configuredModelRoute() ?? '未指定',
      ...(config.provider !== 'demo' && process.env.SSAI_WORLD_MODEL_ID?.trim() ? {world:configuredWorldModelRoute()} : {}),
      ...(fallback?{fallback}:{}) },
    limits: { messages: 100, events: 100, runs: 100, actions: 100 },
  };
}
