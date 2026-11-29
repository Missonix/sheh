import { createHash } from 'node:crypto';
import { recordQqPersonMessage } from './qq-people.ts';
import { recordQqPrivateIntroduction } from './qq-introductions.ts';
import type { Store } from './store.ts';
import { sleepSnapshot, canAttend, brieflyAwaken, sleepBoundaryToken } from './sleep-state.ts';
import { appendNovel } from './narrative-store.ts';
import { interruptConversation } from './conversation.ts';
import { phoneAttentionContext, phoneAttentionState, focusBoundaryToken, commitPhoneAttention, claimFocusedNotification } from './focus-state.ts';

export const INBOX_TOOLS = ['check_notifications','read_messages','configure_notifications'] as const;
export const isInboxTool = (name:string) => (INBOX_TOOLS as readonly string[]).includes(name);
export interface NotificationEnvironment { mode:'silent'|'vibrate'|'sound'; placement:'near'|'far'; revision:number }
export interface MessageAwareness {
  eventId:string; messageId:number; receivedAt:number; notifiedAt:number|null; awakenedAt:number|null;
  readAt:number|null; processedEventId:string|null; readBatchId:string|null; stageAtArrival:string; decision:string;
}
const projection='event_id AS eventId,message_id AS messageId,received_at AS receivedAt,notified_at AS notifiedAt,awakened_at AS awakenedAt,read_at AS readAt,processed_event_id AS processedEventId,read_batch_id AS readBatchId,stage_at_arrival AS stageAtArrival,decision';
const unreadEligibility="a.read_at IS NULL AND a.message_id>? AND a.received_at<=? AND EXISTS (SELECT 1 FROM events e WHERE e.id=a.event_id AND e.kind='user_message' AND e.status IN ('pending','running','failed','unread'))";
const contextCutoff=(store:Store)=>store.get<number>('context_cutoff')??0;
const inboxContext=(store:Store)=>JSON.stringify([contextCutoff(store),store.get('narrative_context_cutoff')??0,store.get('life_context_cutoff')??-1]);
function inputAvailable(store:Store,eventId:string,messageId:number,at:number):boolean {
  return messageId>contextCutoff(store)&&Boolean(store.db.prepare("SELECT 1 FROM events WHERE id=? AND kind='user_message' AND created_at<=? AND status IN ('pending','running','failed','unread')").get(eventId,at));
}

/** A sidecar preserves the append-only historical ledger, including its past mistakes. */
export function initializeAwarenessStorage(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS message_awareness (
    event_id TEXT PRIMARY KEY REFERENCES events(id),message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id),
    received_at INTEGER NOT NULL,notified_at INTEGER,awakened_at INTEGER,read_at INTEGER,
    processed_event_id TEXT,read_batch_id TEXT,stage_at_arrival TEXT NOT NULL,decision TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS unread_messages ON message_awareness(read_at,message_id);`);
  if(store.get('awareness_protocol')===2)return;
  store.transaction(()=>{
    store.db.prepare(`INSERT OR IGNORE INTO message_awareness
      SELECT e.id,m.id,m.created_at,NULL,NULL,CASE WHEN e.status='done' THEN m.created_at ELSE NULL END,
      CASE WHEN e.status='done' THEN e.id ELSE NULL END,NULL,'legacy',CASE WHEN e.status='done' THEN 'legacy_read' ELSE 'awaiting_inspection' END
      FROM messages m JOIN events e ON e.id=m.source_event_id WHERE m.direction='in'`).run();
    // Reset cutoffs and terminal event states predate this sidecar. Migration
    // must not grant a second chance to inputs the administrator already retired.
    store.db.prepare("UPDATE events SET status='superseded',error='机主修改记忆，旧输入不再解释' WHERE kind='user_message' AND status IN ('pending','running','failed','unread') AND id IN (SELECT event_id FROM message_awareness WHERE message_id<=?)").run(contextCutoff(store));
    store.db.prepare("UPDATE events SET status='unread',error=NULL WHERE kind='user_message' AND status IN ('pending','running','failed','unread') AND id IN (SELECT event_id FROM message_awareness WHERE read_at IS NULL AND message_id>?)").run(contextCutoff(store));
    store.set('awareness_protocol',2);
    // Old snapshots were built under the received=known rule. Preserve their audit, never submit them.
    store.db.prepare("UPDATE memory_jobs SET status='stale',error='消息感知协议已升级，重新收集可知证据' WHERE status IN ('pending','running','failed')").run();
    store.db.prepare("UPDATE semantic_jobs SET status='stale',error='消息感知协议已升级' WHERE status IN ('pending','running','failed')").run();
  });
}
export function messageAwareness(store:Store,eventId:string):MessageAwareness|undefined {
  return store.db.prepare(`SELECT ${projection} FROM message_awareness WHERE event_id=?`).get(eventId) as unknown as MessageAwareness|undefined;
}
export function messageReadAt(store:Store,eventId:string):number|null {
  const record=messageAwareness(store,eventId);
  if(record)return record.readAt;
  // Compatibility for pre-protocol completed history and isolated legacy fixtures only.
  const row=store.db.prepare("SELECT created_at FROM events WHERE id=? AND kind='user_message' AND status='done'").get(eventId) as {created_at:number}|undefined;
  return row?.created_at??null;
}
export function messageIsRead(store:Store,eventId:string,now=Infinity):boolean {
  const at=messageReadAt(store,eventId);return at!==null&&at<=now;
}
export function notificationEnvironment(store:Store):NotificationEnvironment {
  return store.get<NotificationEnvironment>('notification_environment')??{mode:'vibrate',placement:'near',revision:0};
}
export function awarenessRevision(store:Store):number {return store.get<number>('awareness_revision')??0;}
export function attentionToken(store:Store,now:number):string {
  return `${sleepBoundaryToken(store,now)}:${notificationEnvironment(store).revision}:${awarenessRevision(store)}:${focusBoundaryToken(store,now)}`;
}
export function awarenessDiagnostics(store:Store,now:number) {
  return {environment:notificationEnvironment(store),revision:awarenessRevision(store),phoneAttention:phoneAttentionContext(store,now),
    unreadCount:Number(store.db.prepare(`SELECT count(*) AS n FROM message_awareness a WHERE ${unreadEligibility}`).get(contextCutoff(store),now)!.n),
    recent:store.db.prepare(`SELECT ${projection} FROM message_awareness ORDER BY message_id DESC LIMIT 50`).all()};
}

/** Caller owns transaction. Grant knowledge only for text actually returned to the character. */
export function recordPrivateQqRead(store:Store,eventId:string,at:number):void {
  const event=store.db.prepare("SELECT body FROM events WHERE kind='user_message' AND id=?").get(eventId);
  if(!event)return;
  const body=JSON.parse(String(event.body));
  if(body.channel!=='qq'||body.room||typeof body.text!=='string')return;
  const binding=store.get<{botId:string;peerId?:string}>('channel_binding_v1');
  if(!binding?.peerId||store.db.prepare('SELECT 1 FROM qq_person_messages WHERE event_id=?').get(eventId))return;
  recordQqPersonMessage(store,{botId:binding.botId,sender:{id:binding.peerId,...(body.sender?.id===binding.peerId&&body.sender?.nickname?{nickname:body.sender.nickname}:{})},
    eventId,at,text:body.text});
  recordQqPrivateIntroduction(store,eventId);
}
export function acquireMessage(store:Store,eventId:string,at:number,batchId:string):void {
  const item=messageAwareness(store,eventId);if(!item||item.readAt!==null||!inputAvailable(store,eventId,item.messageId,at))return;
  const message=store.db.prepare('SELECT text FROM messages WHERE id=?').get(item.messageId) as {text:string};
  store.db.prepare('UPDATE message_awareness SET read_at=?,read_batch_id=? WHERE event_id=? AND read_at IS NULL').run(at,batchId,eventId);
  recordPrivateQqRead(store,eventId,at);
  store.db.prepare("UPDATE events SET status='superseded',error=NULL WHERE dedup=? AND status='pending'").run(`notification:${eventId}`);
  store.db.prepare("UPDATE events SET status='pending',due_at=?,error=NULL WHERE id=? AND status IN ('unread','pending','failed')").run(at,eventId);
  appendNovel(store,{id:`message-read:${eventId}`,at,sourceEventId:eventId,author:'runtime',kind:'perception',text:message.text,
    actorId:'character',knownBy:['character'],sourceIds:[eventId],details:{messageAcquisition:true,sense:'sight',messageId:item.messageId,receivedAt:item.receivedAt,readAt:at,batchId}});
  store.set('awareness_revision',awarenessRevision(store)+1);
  store.set('unanswered_batches',0);
}

/** Receipt-time stimulation is evaluated once, with no access to message semantics. */
export function receiveMessage(store:Store,eventId:string,at:number):void {
  if(messageAwareness(store,eventId))return;
  const msg=store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in'").get(eventId) as {id:number}|undefined;
  if(!msg||!inputAvailable(store,eventId,msg.id,at))return;
  const rest=sleepSnapshot(store,at),env=notificationEnvironment(store);
  store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(eventId,msg.id,at,rest.stage,'awaiting_inspection');
  const focusUntil=store.get<number>('phone_attention_until');
  const focused=phoneAttentionContext(store,at).mode==='focused';
  const looking=!focused&&(focusUntil===undefined?!rest.periodId:focusUntil>at);
  if(rest.stage==='awake'&&env.placement==='near'&&looking){
    store.db.prepare("UPDATE message_awareness SET decision='direct_read' WHERE event_id=?").run(eventId);
    acquireMessage(store,eventId,at,`direct:${eventId}`);interruptConversation(store,at);return;
  }
  store.db.prepare("UPDATE events SET status='unread',error=NULL WHERE id=?").run(eventId);
  let decision='not_noticed';
  if(rest.stage==='deep')decision='deep_sleep';
  else if(env.mode==='silent')decision='silent';
  else if(env.placement==='far'&&env.mode==='vibrate')decision='out_of_reach';
  else {
    const sample=createHash('sha256').update(`${rest.periodId??'awake'}:${eventId}:notification-v1`).digest().readUInt32BE(0)/0x100000000;
    const signal=(env.mode==='sound'?1:.7)*(env.placement==='far'?.25:1);
    const probability=canAttend(store,at)?1:Math.min(1,Math.max(.02,signal*(1-rest.depth)**2*(1+.4*rest.factors.tension+.2*rest.factors.rumination)));
    if(sample<probability){
      decision='noticed';
      const wasAsleep=rest.sleeping;
      if(wasAsleep)brieflyAwaken(store,eventId,at);
      store.db.prepare('UPDATE message_awareness SET notified_at=?,awakened_at=? WHERE event_id=?').run(at,wasAsleep?at:null,eventId);
      const reason=env.mode==='sound'?'听到手机提示音；尚未查看屏幕，不知道是谁或什么内容。':'察觉手机震动；尚未查看屏幕，不知道是谁或什么内容。';
      const foreground=!focused||rest.stage!=='awake'||claimFocusedNotification(store,at,eventId);
      if(foreground){
        const notification=store.enqueue('notification',{reason},`notification:${eventId}`,at);
        appendNovel(store,{id:`notification:${eventId}`,at,sourceEventId:notification.eventId,author:'runtime',kind:'perception',text:reason,
          knownBy:['character'],sourceIds:[],details:{notification:true,messageEventId:eventId,sense:env.mode==='sound'?'hearing':'touch',awakened:wasAsleep}});
        interruptConversation(store,at);
      }else{
        // A later ping adds no sender or body, and does not interrupt the same chosen activity again.
        decision='focused_background';
        appendNovel(store,{id:`notification:${eventId}`,at,sourceEventId:eventId,author:'runtime',kind:'perception',text:'专注做事时又察觉手机提示，没有查看屏幕或打开消息。',
          knownBy:['character'],sourceIds:[],details:{notification:true,messageEventId:eventId,sense:env.mode==='sound'?'hearing':'touch',focused:true,foreground:false}});
      }
      if(focused&&foreground)decision='focused_noticed';
    }
  }
  store.db.prepare('UPDATE message_awareness SET decision=? WHERE event_id=?').run(decision,eventId);
}

export function validateInboxArgs(tool:string,args:Record<string,unknown>):Record<string,string> {
  const fields=tool==='configure_notifications'?['mode','placement']:tool==='read_messages'?['limit']:[];
  if(Object.keys(args).some(k=>!fields.includes(k))||Object.values(args).some(v=>typeof v!=='string'))throw new Error('Invalid inbox tool arguments');
  if(tool==='configure_notifications'){
    if(!Object.keys(args).length)throw new Error('Specify notification mode or placement');
    if(args.mode!==undefined&&!['silent','vibrate','sound'].includes(String(args.mode)))throw new Error('Invalid notification mode');
    if(args.placement!==undefined&&!['near','far'].includes(String(args.placement)))throw new Error('Invalid phone placement');
  }
  if(args.limit!==undefined&&(!/^\d+$/.test(String(args.limit))||Number(args.limit)<1||Number(args.limit)>20))throw new Error('Read limit must be 1–20');
  return args as Record<string,string>;
}
export function executeInboxTool(store:Store,tool:string,args:Record<string,string>,at:number,actionId:string) {
  const unavailable=()=>({status:'failed',output:{error:'记忆上下文已调整，旧的查看结果仅保留审计，请重新发起操作。'}});
  if(store.get(`action_context_retired:${actionId}`))return unavailable();
  const saved=store.get<any>(`inbox-action:${actionId}`);
  if(saved){
    const captured=store.get<string>(`inbox-action-context:${actionId}`);
    if(captured!==undefined&&captured!==inboxContext(store))return unavailable();
    // Legacy receipts lack a captured boundary. Revalidate referenced inputs,
    // allowing already-processed messages but never superseded or forgotten ones.
    const references=[...(saved.output?.messages??[]),...(saved.output?.notifications??[])];
    if(references.some((value:any)=>typeof value.eventId!=='string'||!store.db.prepare("SELECT 1 FROM messages m JOIN events e ON e.id=m.source_event_id WHERE e.id=? AND m.direction='in' AND m.id>? AND e.status!='superseded'").get(value.eventId,contextCutoff(store))))return unavailable();
    return saved;
  }
  if(!canAttend(store,at))return {status:'failed',output:{error:'当前仍在睡眠，不能操作手机或查看消息。'}};
  const clean=validateInboxArgs(tool,args);
  return store.transaction(()=>{
    let output:unknown;
    // Looking at a notification list does not open the conversation or expose
    // future message bodies. Only explicitly opening messages establishes that
    // attention window (including an empty conversation waiting for a reply).
    if(tool==='read_messages'){
      if(phoneAttentionState(store)?.mode==='focused')commitPhoneAttention(store,{mode:'conversation'},at,`inbox:${actionId}`);
      store.set('phone_attention_until',at+5*60_000);
    }
    if(tool==='configure_notifications'){
      const env=notificationEnvironment(store),next={...env,...clean,revision:env.revision+1};store.set('notification_environment',next);if(next.placement==='far')store.set('phone_attention_until',0);output={environment:next};
    }else if(tool==='check_notifications'){
      const rows=store.db.prepare(`SELECT a.event_id AS eventId,a.received_at AS receivedAt FROM message_awareness a WHERE ${unreadEligibility} ORDER BY a.message_id LIMIT 20`).all(contextCutoff(store),at);
      output={notifications:rows.map(r=>({...r,sender:'用户'})),unreadCount:awarenessDiagnostics(store,at).unreadCount,note:'已查看通知列表，尚未打开正文。'};
    }else{
      const rows=store.db.prepare(`SELECT a.event_id AS eventId,m.id AS messageId,m.text,a.received_at AS receivedAt FROM message_awareness a JOIN messages m ON m.id=a.message_id WHERE ${unreadEligibility} ORDER BY a.message_id LIMIT ?`).all(contextCutoff(store),at,Number(clean.limit??8)) as unknown as {eventId:string;messageId:number;text:string;receivedAt:number}[];
      // Preserve the chronological prefix: skipping a large earlier message can
      // expose its later correction on its own. A single accepted message must
      // always be readable, even when JSON escaping exceeds the batch budget.
      let bytes=0;const selected:typeof rows=[];
      for(const row of rows){const size=Buffer.byteLength(JSON.stringify(row));if(selected.length&&bytes+size>30_000)break;selected.push(row);bytes+=size;}
      for(const row of selected)acquireMessage(store,row.eventId,at,actionId);
      if(selected.length)interruptConversation(store,at);
      output={messages:selected.map(r=>({...r,readAt:at})),remainingUnread:awarenessDiagnostics(store,at).unreadCount,note:'按原发送时间理解。这些已读消息将优先交由用户输入回合合并处理，不要从工具回执重复回答。'};
    }
    const result={status:'succeeded',output};store.set(`inbox-action:${actionId}`,result);store.set(`inbox-action-context:${actionId}`,inboxContext(store));return result;
  });
}
