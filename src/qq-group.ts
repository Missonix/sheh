import { createHash, randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Message } from './types.ts';
import type { NarrativeProvider } from './narrative-types.ts';
import { qqGroupPersonContext, recordQqGroupImpression, recordQqPersonMessage } from './qq-people.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { narrativeClock } from './narrative-time.ts';
import { evolveNarrativeState } from './sleep-state.ts';
import { evolveState } from './domain.ts';
import { narrativeEnabled } from './narrative-runtime.ts';
import { withForegroundRouteAudit } from './providers/foreground.ts';
import { OpenClawError } from './providers/openclaw.ts';
import { modelRetryDelay } from './model-retry.ts';

import type {QqGroupInput as QqGroupAddress} from './channels/channel-store.ts';
export type QqGroupInput = QqGroupAddress & {platformId:string;text:string;groupHistory?:boolean;groupHistoryEnd?:boolean};
interface StoredLine {
  id:number;group_id:string;event_id:string;direction:'in'|'out';text:string;at:number;sender_id:string;display_name:string;
  nickname:string|null;card:string|null;read_at:number|null;delivered_at:number|null;directed:number;historical:number;history_end:number;
  mentions:string;reply_id:string|null;reply_sender:string|null;platform_id:string|null;batch_id:string;ordinal:number;
}
interface GroupLine {
  speaker:string;name:string;text:string;at:string;mentions:string[];
  source:'入群历史'|'群内实况'; excerpt?:true;
  reply?:{speaker?:string;name?:string;text?:string};
}
export interface QqGroupContext {
  self:{name:string;personality:string[];communicationStyle:string}; room:string;
  now:string; inviter?:string; recent:GroupLine[]; current:GroupLine;
  participation:{disposition:string;recentActivity:string};
  speakerHistory:{aliases:string[];familiarAccount:boolean;recentMessages:string[];impressions:string[]};
}
const curiosityKinds=['how_people_met','shared_interests','group_customs'] as const;
type Curiosity = typeof curiosityKinds[number];
function curiosityKind(raw:unknown):Curiosity|undefined {
  if(raw===undefined)return;
  if(!curiosityKinds.includes(raw as Curiosity))throw new Error('向邀请人了解的话题须从允许的方向中选择');
  return raw as Curiosity;
}
interface Impression {text:string;quote:string}
export interface QqGroupDecision { messages:string[]; impression?:Impression;curiosity?:Curiosity }
export interface QqGroupHistoryContext {self:QqGroupContext['self'];room:string;now:string;inviter?:string;lines:GroupLine[]}
export interface QqGroupHistoryDecision {impressions:Array<Impression & {line:number}>;curiosity?:Curiosity}
function checkedImpression(raw:unknown,source:string):Impression{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('群内印象须附对应发言者的原文');
  const {text,quote}=raw as Record<string,unknown>;
  if(typeof text!=='string'||!text.trim()||text.length>300||text.includes('\0')||typeof quote!=='string'||!quote.trim()||quote.length>300||!source.includes(quote))
    throw new Error('群内印象缺少对应发言中的有效依据');
  return {text:text.trim(),quote};
}
export function validateGroupHistoryDecision(value:unknown,context:QqGroupHistoryContext):QqGroupHistoryDecision{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['impressions','curiosity'].includes(k)))
    throw new Error('读入群历史只能形成有来源的印象和可选的好奇方向');
  const {impressions,curiosity}=value as Record<string,unknown>,seen=new Set<number>();
  if(!Array.isArray(impressions)||impressions.length>6)throw new Error('每批历史至多记录六条印象');
  const entries=impressions.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(k=>!['line','text','quote'].includes(k))||
      !Number.isSafeInteger(item.line)||item.line<1||item.line>context.lines.length||seen.has(item.line))throw new Error('印象须标注唯一的本批发言行号');
    const line=context.lines[item.line-1]!;
    if(line.speaker==='自己'||line.source!=='入群历史')throw new Error('这不是其他成员的入群历史发言');
    seen.add(item.line);return {...checkedImpression(item,line.text),line:item.line};
  });
  return {impressions:entries,...(curiosity!==undefined?{curiosity:curiosityKind(curiosity)}:{})};
}
export function validateQqGroupDecision(value:unknown,currentText:string):QqGroupDecision {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).some(k=>!['messages','impression','curiosity'].includes(k)))
    throw new Error('群聊决定只接受 messages、可选印象及好奇方向');
  const {messages,impression,curiosity}=value as Record<string,unknown>;
  if (!Array.isArray(messages) || messages.length>3 || messages.some(s=>typeof s!=='string'||!s.trim()||s.length>1200||s.includes('\0')))
    throw new Error('群发言须为最多三条非空的短文本；本轮不发言用空数组');
  if(messages.some(line=>/(?:^|\n)\s*(?:发言人\s*\d+|系统消息|系统通知)\s*[:：]/u.test(line)))
    throw new Error('群聊只能提交角色本人的发言');
  let supported:QqGroupDecision['impression'];
  if(impression!==undefined){
    if(!impression||typeof impression!=='object'||Array.isArray(impression)||Object.keys(impression).some(k=>!['text','quote'].includes(k)))
      throw new Error('群内印象须附当前发言者本条消息中的原文');
    supported=checkedImpression(impression,currentText);
  }
  return {messages:messages.map(s=>s.trim()),...(supported?{impression:supported}:{}),...(curiosity!==undefined?{curiosity:curiosityKind(curiosity)}:{})};
}

export function initializeQqGroupStorage(store:Store):void {
  // Private conversation queries never read these lines. Only the event shell
  // and model usage participate in the common scheduler and accounting.
  store.db.exec(`CREATE TABLE IF NOT EXISTS qq_group_messages(
    id INTEGER PRIMARY KEY,group_id TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES events(id),
    direction TEXT NOT NULL,text TEXT NOT NULL,at INTEGER NOT NULL,sender_id TEXT NOT NULL,display_name TEXT NOT NULL,
    mentions TEXT NOT NULL DEFAULT '[]',reply_id TEXT,reply_sender TEXT,platform_id TEXT,batch_id TEXT NOT NULL,ordinal INTEGER NOT NULL,
    delivered_at INTEGER,read_at INTEGER,nickname TEXT,card TEXT,directed INTEGER NOT NULL DEFAULT 0,
    historical INTEGER NOT NULL DEFAULT 0,history_end INTEGER NOT NULL DEFAULT 0,
    UNIQUE(group_id,batch_id,ordinal,direction),UNIQUE(group_id,platform_id));
    CREATE INDEX IF NOT EXISTS qq_group_room_history ON qq_group_messages(group_id,id);
    CREATE INDEX IF NOT EXISTS qq_group_event ON qq_group_messages(event_id,direction);
    CREATE TABLE IF NOT EXISTS qq_group_curiosities(event_id TEXT PRIMARY KEY REFERENCES events(id),group_id TEXT NOT NULL,inviter_id TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS qq_inviter_topic_offers(curiosity_id TEXT PRIMARY KEY REFERENCES qq_group_curiosities(event_id), private_event_id TEXT UNIQUE NOT NULL REFERENCES events(id), offered_at INTEGER NOT NULL);`);
}

export function groupOutboxCursor(store:Store,groupId:string):number {
  return Number(store.db.prepare("SELECT coalesce(max(id),0) n FROM qq_group_messages WHERE group_id=? AND direction='out'").get(groupId)!.n);
}
export function revokeQqGroupTurns(store:Store,groupId:string,_at:number):void {
  store.db.prepare(`UPDATE events SET status='superseded',error='此群已移除' WHERE kind='qq_group_message' AND status IN ('pending','running','failed')
    AND id IN (SELECT event_id FROM qq_group_messages WHERE group_id=? AND direction='in')`).run(groupId);
}

/** Source identity and text have already passed the local channel binding boundary. */
export function receiveQqGroup(store:Store,botId:string,input:QqGroupInput,sentAt:number,now:number) {
  return store.transaction(()=>{
    const {room,sender,platformId,text,replyTo}=input;
    const dedup='qq-group:'+createHash('sha256').update(JSON.stringify([botId,room.id,platformId])).digest('hex');
    const result=store.enqueue('qq_group_message',{},dedup,sentAt,now);
    const mentions=JSON.stringify(input.mentions??[]);
    if (result.duplicate) {
      const prior=store.db.prepare("SELECT * FROM qq_group_messages WHERE event_id=? AND direction='in'").get(result.eventId) as unknown as StoredLine|undefined;
      if (!prior || prior.sender_id!==sender.id || prior.text!==text || prior.at!==sentAt || prior.mentions!==mentions
        || prior.reply_id!==(replyTo?.messageId??null) || prior.reply_sender!==(replyTo?.senderId??null)) throw new Error('同一群消息的来源或内容发生冲突');
      return result;
    }
    const original=replyTo&&store.db.prepare('SELECT sender_id FROM qq_group_messages WHERE group_id=? AND platform_id=?').get(room.id,replyTo.messageId);
    const directed=(input.mentions??[]).includes(botId)||(original?.sender_id??replyTo?.senderId)===botId;
    const passive=store.db.prepare(`SELECT min(e.due_at) AS due FROM qq_group_messages m JOIN events e ON e.id=m.event_id
      WHERE m.group_id=? AND m.direction='in' AND m.directed=0 AND m.historical=0 AND e.status='pending'`).get(room.id) as {due:number|null};
    // Ordinary chatter shares one waiting turn per room. Do not keep pushing its deadline out.
    if(!input.groupHistory)store.db.prepare(`UPDATE events SET status='superseded' WHERE status='pending' AND id IN (
      SELECT event_id FROM qq_group_messages WHERE group_id=? AND direction='in' AND directed=0 AND historical=0)`).run(room.id);
    store.db.prepare(`INSERT INTO qq_group_messages(group_id,event_id,direction,text,at,sender_id,display_name,mentions,reply_id,reply_sender,platform_id,batch_id,ordinal,nickname,card,directed,historical,history_end)
      VALUES(?,?,'in',?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)`).run(room.id,result.eventId,text,sentAt,sender.id,sender.card||sender.nickname||'群成员',mentions,
        replyTo?.messageId??null,replyTo?.senderId??null,platformId,result.eventId,sender.nickname??null,sender.card??null,
        Number(!input.groupHistory&&directed),Number(!!input.groupHistory),Number(!!input.groupHistoryEnd));
    if(input.groupHistory){
      if(!input.groupHistoryEnd)store.db.prepare("UPDATE events SET status='superseded' WHERE id=?").run(result.eventId);
      return result;
    }
    if(!directed){
      const policy=store.get<{groupReplyPolicies?:Record<string,string>}>('channel_binding_v1')?.groupReplyPolicies?.[room.id];
      if(policy==='mentions')store.db.prepare("UPDATE events SET status='superseded' WHERE id=?").run(result.eventId);
      else {
        const last=store.db.prepare(`SELECT max(r.started_at) AS at FROM runs r JOIN qq_group_messages m ON m.event_id=r.event_id
          WHERE r.purpose='qq_group' AND m.direction='in' AND m.group_id=? AND m.directed=0 AND m.historical=0`).get(room.id);
        const due=Math.max(passive.due??now+15_000,Number(last?.at??0)+3*60_000);
        store.db.prepare('UPDATE events SET due_at=? WHERE id=?').run(due,result.eventId);
      }
    }
    return result;
  });
}

export function qqGroupInbox(store:Store,groupId:string,after:number):{messages:Message[];cursor:number} {
  const rows=store.db.prepare("SELECT * FROM qq_group_messages WHERE group_id=? AND direction='out' AND id>? ORDER BY id LIMIT 200").all(groupId,after) as unknown as StoredLine[];
  const messages:Message[]=rows.map(r=>({id:r.id,sourceEventId:r.event_id,batchId:r.batch_id,ordinal:r.ordinal,direction:'out',text:r.text,createdAt:r.at,
    proactive:false,room:{kind:'group',id:groupId},...(r.reply_id?{replyTo:{messageId:r.reply_id}}:{})}));
  return {messages,cursor:messages.at(-1)?.id??after};
}
export function recordQqGroupDelivery(store:Store,groupId:string,ids:number[],externalId:string,at:number) {
  if (ids.length!==1) throw new Error('QQ 群回执须对应一条实际群发言');
  const result=store.db.prepare("UPDATE qq_group_messages SET platform_id=?,delivered_at=? WHERE group_id=? AND direction='out' AND id=? AND platform_id IS NULL")
    .run(externalId,at,groupId,ids[0]!);
  if (!result.changes && !store.db.prepare("SELECT 1 FROM qq_group_messages WHERE group_id=? AND direction='out' AND id=? AND platform_id=?")
    .get(groupId,ids[0]!,externalId)) throw new Error('群投递回执与实际群出信不匹配');
  return {recorded:Number(result.changes)};
}

function participationContext(store:Store,visible:StoredLine[],now:number):QqGroupContext['participation'] {
  const narrative=narrativeEnabled(store);
  const drives=store.db.prepare(`SELECT json_extract(value,'$.drives.curiosity') curiosity,
    json_extract(value,'$.drives.shareDesire') sharing FROM meta WHERE key=?`).get(narrative?'narrative_mind':'life');
  const state=store.state;
  const energy=(narrative?evolveNarrativeState(store,state,now):evolveState(state,store.persona,now)).emotion.energy;
  const describe=(value:unknown,low:string,medium:string,high:string)=>{
    if(typeof value!=='number'||!Number.isFinite(value))return null;
    return value<1/3?low:value>2/3?high:medium;
  };
  const disposition=[
    describe(drives?.curiosity,'眼下没什么想追问的','碰上感兴趣的事会想多听一点','现在很想弄明白感兴趣的事'),
    describe(drives?.sharing,'更想听别人说','有合适的话也愿意接一句','挺想和人分享点什么'),
    describe(energy,'精力不太够','精力还可以','精力充足'),
  ].filter(Boolean).join('，')+'。';
  const live=visible.filter(row=>!row.historical)
    .map(row=>({speaker:row.sender_id,at:row.delivered_at??row.at,id:row.id}))
    .filter(row=>row.at>=now-5*60_000&&row.at<=now)
    .sort((a,b)=>a.at-b.at||a.id-b.id);
  const people=new Set(live.map(row=>row.speaker)).size;
  const changes=live.filter((row,i)=>i>0&&row.speaker!==live[i-1]!.speaker).length;
  const recentActivity=live.length
    ?`最近五分钟看到本群 ${people} 人发了 ${live.length} 条消息。`+(changes?`前后换过 ${changes} 次发言人。`:'')
    :'最近五分钟没有看到本群的新发言。';
  return {disposition,recentActivity};
}

function groupContext(store:Store,botId:string,incoming:StoredLine,now:number):{context:QqGroupContext;sources:StoredLine[]} {
  const group=incoming.group_id;
  const names=new Map<string,string>(),zone=store.persona.timezone;
  const visibleName=(name:string)=>/^\d{5,20}$/.test(name)?'群成员':name.replace(/[\u202a-\u202e\u2066-\u2069]/g,'');
  const key=(id:string)=>{
    if(id===botId)return '自己';
    if(id==='all')return '全体群成员';
    if(!names.has(id))names.set(id,'发言人'+(names.size+1));
    return names.get(id)!;
  };
  const project=(r:StoredLine):GroupLine=>{
    const excerpt=Boolean(incoming.historical)&&r.text.length>800;
    const line:GroupLine={speaker:key(r.sender_id),name:visibleName(r.display_name),text:excerpt?r.text.slice(0,800):r.text,...(excerpt?{excerpt:true as const}:{}),at:narrativeClock(zone,r.at).localDateTime,
      source:r.historical?'入群历史':'群内实况',mentions:(JSON.parse(r.mentions) as string[]).map(key)};
    if(r.reply_id){
      const original=store.db.prepare('SELECT event_id,sender_id,display_name,text FROM qq_group_messages WHERE group_id=? AND platform_id=? AND id<?')
        .get(group,r.reply_id,r.id) as {event_id:string;sender_id:string;display_name:string;text:string}|undefined;
      line.reply=original&&sourceAllowsAutomaticRecall(store,original.event_id,now)?{speaker:key(original.sender_id),name:visibleName(original.display_name),text:original.text.slice(0,350)}
        :r.reply_sender?{speaker:key(r.reply_sender)}:{};
    }
    return line;
  };
  const rows=store.db.prepare(`SELECT * FROM qq_group_messages WHERE group_id=? AND id<? AND (direction='in' OR delivered_at IS NOT NULL)
    AND (?=0 OR historical=1) ORDER BY id DESC LIMIT ?`).all(group,incoming.id,incoming.historical,incoming.historical?29:24) as unknown as StoredLine[];
  const recent:GroupLine[]=[],seen:StoredLine[]=[];let remaining=incoming.historical?48000:14000;
  for(const row of rows){
    if(!sourceAllowsAutomaticRecall(store,row.event_id,now))continue;
    const line=project(row);remaining-=JSON.stringify(line).length;if(remaining<0)break;
    recent.unshift(line);seen.unshift(row);
  }
  const mark=store.db.prepare('UPDATE qq_group_messages SET read_at=? WHERE id=? AND read_at IS NULL');
  for(const r of [...seen,incoming])if(r.direction==='in'&&r.read_at===null){
    if(r.sender_id!==botId)recordQqPersonMessage(store,{botId,sender:{id:r.sender_id,...(r.nickname?{nickname:r.nickname}:{}),...(r.card?{card:r.card}:{})},
      groupId:group,eventId:r.event_id,text:r.text,at:now});
    mark.run(now,r.id);
  }
  const {name,personality,communicationStyle}=store.persona;
  const binding=store.get<{groupInviters?:Record<string,string>}>('channel_binding_v1')!;
  const inviter=binding.groupInviters?.[group];
  // Number rooms by first contact so a change in the current allowlist never renames another room.
  const ordinal=store.db.prepare(`SELECT count(DISTINCT group_id) n FROM qq_group_messages
    WHERE id<=(SELECT min(id) FROM qq_group_messages WHERE group_id=?)`).get(group)!.n;
  const room=`QQ群聊 ${ordinal}`;
  const who=incoming.sender_id===botId?null:qqGroupPersonContext(store,{botId,groupId:group,senderId:incoming.sender_id,eventId:incoming.event_id});
  const sources=[...seen,incoming];
  return {sources,context:{self:{name,personality,communicationStyle:communicationStyle??''},room,recent,current:project(incoming),
    participation:participationContext(store,sources,now),
    ...(inviter?{inviter:key(inviter)}:{}),now:narrativeClock(zone,now).localDateTime,speakerHistory:{aliases:who?.aliases.map(visibleName)??[],familiarAccount:who?.familiarAccount??false,
      recentMessages:who?.recentMessages.map(m=>m.text)??[],impressions:who?.impressions.map(i=>i.text)??[]}}};
}

export function nextQqGroupTurn(store:Store,now:number):StoredLine|undefined {
  return store.db.prepare(`SELECT m.* FROM events e JOIN qq_group_messages m ON m.event_id=e.id AND m.direction='in'
    WHERE e.kind='qq_group_message' AND e.status='pending' AND e.due_at<=? AND NOT EXISTS (
      SELECT 1 FROM qq_group_messages older JOIN events o ON o.id=older.event_id WHERE older.group_id=m.group_id AND older.direction='in'
      AND older.id<m.id AND o.status IN ('pending','running'))
    ORDER BY m.directed DESC,e.due_at,m.id LIMIT 1`).get(now) as unknown as StoredLine|undefined;
}
export async function runQqGroupTurn(store:Store,incoming:StoredLine,provider:NarrativeProvider,clock:()=>number,closed:()=>boolean,attending:()=>boolean) {
  const binding=()=>store.get<{botId:string;groupIds?:string[];groupReplyPolicies?:Record<string,string>;groupInviters?:Record<string,string>}>('channel_binding_v1');
  const allowed=()=>Boolean(binding()?.groupIds?.includes(incoming.group_id));
  const mayProcess=()=>allowed() && (Boolean(incoming.history_end||incoming.directed)||binding()?.groupReplyPolicies?.[incoming.group_id]!=='mentions');
  const at=clock(),id=incoming.event_id,runId=randomUUID();
  if(!allowed()){revokeQqGroupTurns(store,incoming.group_id,at);return;}
  if(!mayProcess()||!sourceAllowsAutomaticRecall(store,id,at)){
    store.db.prepare("UPDATE events SET status='superseded' WHERE id=? AND status='pending'").run(id);return;
  }
  if(!(incoming.historical?provider.observeGroupHistory:provider.decideGroup) || !attending())return;
  const botId=binding()!.botId,inviter=binding()?.groupInviters?.[incoming.group_id];
  const claimed=store.transaction(()=>{
    const claim=store.db.prepare("UPDATE events SET status='running',attempts=attempts+1 WHERE id=? AND status='pending' AND due_at<=?").run(id,at);
    if(!claim.changes)return false;
    store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES(?,?,?,?,'running','qq_group')").run(runId,id,store.state.version,at);
    return true;
  });
  if(!claimed)return;
  try {
    const accessEpoch=()=>store.db.prepare('SELECT token FROM memory_access_epoch WHERE singleton=1').get()?.token;
    const capturedEpoch=accessEpoch();
    const evidenceCurrent=()=>capturedEpoch===accessEpoch()&&inviter===binding()?.groupInviters?.[incoming.group_id];
    const {context,sources}=store.transaction(()=>groupContext(store,botId,incoming,at));
    const answer=await withForegroundRouteAudit(store,runId,async()=>{
      if(incoming.historical){
        const observation:QqGroupHistoryContext={self:context.self,room:context.room,now:context.now,inviter:context.inviter,lines:[...context.recent,context.current]};
        const result=await provider.observeGroupHistory!(observation),decision=validateGroupHistoryDecision(result.decision,observation);
        return {messages:[] as string[],impressions:decision.impressions.map(i=>({source:sources[i.line-1]!.event_id,text:i.text,quote:i.quote})),
          curiosity:decision.curiosity,usage:result.usage};
      }
      const result=await provider.decideGroup!(context),decision=validateQqGroupDecision(result.decision,context.current.text);
      return {messages:decision.messages,impressions:decision.impression?[{source:id,...decision.impression}]:[],curiosity:decision.curiosity,usage:result.usage};
    },undefined,()=>!closed()&&mayProcess()&&attending()&&evidenceCurrent()
      &&store.db.prepare('SELECT status FROM events WHERE id=?').get(id)?.status==='running');
    if(closed())return;
    const now=clock();
    store.transaction(()=>{
      const state=store.db.prepare('SELECT status FROM events WHERE id=?').get(id);
      if(state?.status!=='running'||!mayProcess()||!attending()||!evidenceCurrent()){
        if(state?.status==='running')store.db.prepare('UPDATE events SET status=? WHERE id=?').run(mayProcess()?'pending':'superseded',id);
        store.db.prepare("UPDATE runs SET status='stale',finished_at=?,usage=? WHERE id=?").run(now,JSON.stringify(answer.usage??{}),runId);return;
      }
      const insert=store.db.prepare(`INSERT INTO qq_group_messages(group_id,event_id,direction,text,at,sender_id,display_name,reply_id,reply_sender,batch_id,ordinal)
        VALUES(?,?,'out',?,?,?,?,?,?,?,?)`);
      answer.messages.forEach((line,i)=>insert.run(incoming.group_id,id,line,now,botId,store.persona.name,incoming.platform_id,incoming.sender_id,runId,i));
      for(const item of answer.impressions)recordQqGroupImpression(store,{eventId:item.source,impression:item.text,quote:item.quote,at:now});
      if(answer.curiosity&&inviter&&binding()?.groupInviters?.[incoming.group_id]===inviter){
        store.db.prepare('INSERT INTO qq_group_curiosities(event_id,group_id,inviter_id,kind,created_at) VALUES (?,?,?,?,?)').run(id,incoming.group_id,inviter,answer.curiosity,now);
      }
      store.db.prepare("UPDATE events SET status='done',error=NULL WHERE id=?").run(id);
      store.db.prepare("UPDATE runs SET status='completed',finished_at=?,usage=?,decision=? WHERE id=?").run(now,JSON.stringify(answer.usage??{}),
        JSON.stringify({replyCount:answer.messages.length,impressions:answer.impressions.length,readJoinHistory:Boolean(incoming.historical)}),runId);
    });
  }catch(error){
    if(closed())return;
    const now=clock(),message=error instanceof OpenClawError?error.message.slice(0,400):'群聊决定未能提交';
    store.transaction(()=>{
      const attempts=Number(store.db.prepare('SELECT attempts FROM events WHERE id=?').get(id)?.attempts??1);
      store.db.prepare("UPDATE events SET status=?,due_at=?,error=? WHERE id=? AND status='running'").run(attempts>=5?'failed':'pending',
        now+modelRetryDelay(error,attempts,Math.min(60,2**attempts)*60000),message,id);
      store.db.prepare("UPDATE runs SET status='failed',finished_at=?,usage=coalesce(?,usage),error=? WHERE id=?")
        .run(now,error instanceof OpenClawError?JSON.stringify(error.usage??{}):null,message,runId);
    });
  }
}
