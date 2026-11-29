import type {Store} from './store.ts';
import {sourceAllowsAutomaticRecall} from './memory-lifecycle.ts';

interface PrivateSource {seq:number;bot_id:string;account_id:string;seen_at:number;text:string}
interface Subject {account_id:string;group_id:string;event_id:string}
export interface PrivateIntroduction {groupId:string;reporterId:string;subjectName:string;sourceEventId:string;quote:string;at:number}

export function initializeQqIntroductions(store:Store){
  store.db.exec(`CREATE TABLE IF NOT EXISTS qq_private_introductions(
    event_id TEXT PRIMARY KEY REFERENCES qq_person_messages(event_id),
    member_event TEXT NOT NULL REFERENCES qq_person_messages(event_id), subject_name TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS qq_intro_member ON qq_private_introductions(member_event)`);
}

function privateSource(store:Store,eventId:string):PrivateSource|undefined {
  // The person row is created only when the character actually reads a verified private input.
  return store.db.prepare(`SELECT m.seq,m.bot_id,m.account_id,m.seen_at,json_extract(e.body,'$.text') AS text
    FROM qq_person_messages m JOIN events e ON e.id=m.event_id WHERE m.event_id=? AND m.group_id=''
    AND e.kind='user_message' AND json_extract(e.body,'$.channel')='qq' AND json_type(e.body,'$.room') IS NULL
    AND (json_type(e.body,'$.sender') IS NULL OR json_extract(e.body,'$.sender.id')=m.account_id)
    AND NOT EXISTS (SELECT 1 FROM message_awareness a WHERE a.event_id=e.id AND a.read_at IS NULL)
    AND json_type(e.body,'$.text')='text'`).get(eventId) as unknown as PrivateSource|undefined;
}

function namedSubject(text:string,question:boolean):string|undefined {
  if(text.length>240 || /[，,；;！!：:\n\r]/u.test(text))return;
  const sentence=text.trim().replace(/[。.?？]$/u,'');
  if(/[。.?？]/u.test(sentence))return;
  if(!question && (/[?？]$/u.test(text.trim()) || /(?:吗|么|呢)$|(?:是不是|有没有|如果|假如|要是|的话|是否|好像|可能|不确定)/u.test(sentence)))return;
  // Match an explicit grammatical subject, never a name merely mentioned somewhere in a message.
  const prefix=sentence.replace(/^(?:我们群里的|群里的|群里那位)/u,'');
  const match=question
    ? /^(.{2,48}?)(?:最近|上次|之前|还是|是不是|怎么样|呢$|喜欢|擅长|负责|从事|是我|是做|在做|是个|是一位|是一名)/u.exec(prefix)
    : /^(.{2,48}?)(?:喜欢|擅长|负责|从事|是我|是做|在做|是个|是一位|是一名).+$/u.exec(prefix);
  const name=match?.[1].trim().replace(/^「([^「」]+)」$|^“([^“”]+)”$/u,(_m,a,b)=>a??b);
  return name && name.length>=2 && !/^(?:对方|我们|大家|那个人|群主|管理员|新成员|这位|那位|自己|你们|他们|她们|群友)$/u.test(name)?name:undefined;
}

function resolveSubject(store:Store,source:PrivateSource,name:string):Subject|undefined {
  const binding=store.get<{botId:string;peerId:string;groupIds?:string[];groupInviters?:Record<string,string>}>('channel_binding_v1');
  if(!binding||binding.botId!==source.bot_id||binding.peerId!==source.account_id)return;
  const allowed=(binding.groupIds??[]).filter(group=>binding.groupInviters?.[group]===source.account_id);
  if(!allowed.length)return;
  if(store.db.prepare(`SELECT 1 FROM qq_person_messages WHERE bot_id=? AND account_id=? AND seq<=?
    AND (nickname=? OR card=?) LIMIT 1`).get(source.bot_id,source.account_id,source.seq,name,name))return;
  // A name in another known group can also be the intended referent. Require a unique
  // group/person among all observed exact matches, then check who invited the role.
  const rows=store.db.prepare(`SELECT event_id,account_id,group_id FROM qq_person_messages
    WHERE bot_id=? AND group_id!='' AND seq<? AND seen_at<=? AND (nickname=? OR card=?)
    ORDER BY seq DESC`).iterate(source.bot_id,source.seq,source.seen_at,name,name);
  let target:Subject|undefined;
  for(const raw of rows){
    const row=raw as unknown as Subject;
    if(!sourceAllowsAutomaticRecall(store,row.event_id,source.seen_at))continue;
    if(target && (target.account_id!==row.account_id||target.group_id!==row.group_id))return;
    target??=row;
  }
  return target && target.account_id!==source.account_id && allowed.includes(target.group_id)?target:undefined;
}

/** The text remains solely in the original private event. Save only its attribution. */
export function recordQqPrivateIntroduction(store:Store,eventId:string):void {
  const source=privateSource(store,eventId);
  if(!source||!sourceAllowsAutomaticRecall(store,eventId,source.seen_at))return;
  const name=namedSubject(source.text,false);
  const target=name && resolveSubject(store,source,name);
  if(!target)return;
  if(store.db.prepare(`SELECT 1 FROM qq_person_messages WHERE bot_id=? AND account_id!=? AND seq<?
    AND ((length(nickname)>=2 AND instr(?,nickname)>0) OR (length(card)>=2 AND instr(?,card)>0)) LIMIT 1`)
    .get(source.bot_id,target.account_id,source.seq,source.text,source.text))return;
  store.db.prepare(`INSERT INTO qq_private_introductions(event_id,member_event,subject_name) VALUES (?,?,?)
    ON CONFLICT(event_id) DO NOTHING`).run(eventId,target.event_id,name);
}

const projection=`SELECT member.account_id AS subjectId,member.group_id AS groupId,
  source.account_id AS reporterId,i.subject_name AS subjectName,i.event_id AS sourceEventId,
  i.member_event AS memberEvent,json_extract(e.body,'$.text') AS quote,source.seen_at AS at
  FROM qq_private_introductions i JOIN qq_person_messages source ON source.event_id=i.event_id
  JOIN qq_person_messages member ON member.event_id=i.member_event JOIN events e ON e.id=i.event_id`;

function visibleReports(store:Store,rows:Iterable<unknown>,now:number,limit:number){
  const result:(PrivateIntroduction & {subjectId:string})[]=[];
  for(const raw of rows){
    const {memberEvent,...entry}=raw as PrivateIntroduction & {subjectId:string;memberEvent:string};
    if(sourceAllowsAutomaticRecall(store,entry.sourceEventId,now) && sourceAllowsAutomaticRecall(store,memberEvent,now)){
      result.push(entry);if(result.length===limit)break;
    }
  }
  return result;
}

export function qqPrivateIntroductionContext(store:Store,eventId:string){
  const current=privateSource(store,eventId);
  if(!current || !sourceAllowsAutomaticRecall(store,eventId,current.seen_at))return [];
  const name=namedSubject(current.text,true);
  const target=name && resolveSubject(store,current,name);
  if(!target)return [];
  const rows=store.db.prepare(projection+` WHERE member.bot_id=? AND member.account_id=? AND member.group_id=?
    AND source.account_id=? AND source.seq<=? AND source.seen_at<=? ORDER BY source.seq DESC`)
    .iterate(current.bot_id,target.account_id,target.group_id,current.account_id,current.seq,current.seen_at);
  return visibleReports(store,rows,current.seen_at,3).map(r=>({subject:r.subjectName,quote:r.quote}));
}

/** A direct introducer statement is not first-person evidence, even when two
 * members share the named alias and neither can safely be assigned the report. */
export function privateStatementAboutQqMember(store:Store,eventId:string):boolean {
  if(store.db.prepare('SELECT 1 FROM qq_private_introductions WHERE event_id=?').get(eventId))return true;
  const source=privateSource(store,eventId), name=source && namedSubject(source.text,false);
  if(!source||!name)return false;
  const binding=store.get<{botId:string;peerId:string;groupIds?:string[];groupInviters?:Record<string,string>}>('channel_binding_v1');
  if(binding?.botId!==source.bot_id||binding.peerId!==source.account_id)return false;
  const groups=(binding.groupIds??[]).filter(group=>binding.groupInviters?.[group]===source.account_id);
  return groups.some(group=>Boolean(store.db.prepare(`SELECT 1 FROM qq_person_messages WHERE bot_id=? AND group_id=?
    AND account_id!=? AND seq<? AND seen_at<=? AND (nickname=? OR card=?) LIMIT 1`)
    .get(source.bot_id,group,source.account_id,source.seq,source.seen_at,name,name)));
}

export function qqIntroductionOverview(store:Store,botId:string,accountIds:string[]){
  if(!accountIds.length)return [];
  const rows=store.db.prepare(projection+` WHERE member.bot_id=? AND member.account_id IN (${accountIds.map(()=>'?').join(',')})
    ORDER BY source.seen_at DESC,source.seq DESC`).iterate(botId,...accountIds);
  return visibleReports(store,rows,Date.now(),100);
}
