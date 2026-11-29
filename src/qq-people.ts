import {createHash} from 'node:crypto';
import type {Store} from './store.ts';
import {qqIntroductionOverview,type PrivateIntroduction} from './qq-introductions.ts';
import {sourceAllowsAutomaticRecall} from './memory-lifecycle.ts';

type Sender = {id:string; nickname?:string; card?:string};
interface PersonMessage {
  botId:string; sender:Sender; groupId?:string; eventId:string; text:string; at:number;
}
interface Evidence {
  seq:number; event_id:string; bot_id:string; account_id:string; group_id:string;
  nickname:string|null; card:string|null; excerpt:string|null; seen_at:number;
}
interface Impression {text:string; eventId:string; at:number; quote?:string}

const account = (id:string) => typeof id==='string' && /^\d{5,20}$/.test(id);
function alias(value?:string) {
  return typeof value==='string'?value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').trim().slice(0,80)||null:null;
}
export function qqPersonKey(botId:string,accountId:string):string {
  if(!account(botId)||!account(accountId))throw new Error('无效的 QQ 人员标识');
  return 'qq-person-'+createHash('sha256').update(botId+':'+accountId).digest('hex').slice(0,24);
}

export function initializeQqPeople(store:Store):void {
  if(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='qq_person_messages'").get()){
    if(!store.db.prepare('PRAGMA table_info(qq_person_impressions)').all().some(row=>row.name==='quote')){
      store.db.exec('ALTER TABLE qq_person_impressions ADD COLUMN quote TEXT');
    }
    return;
  }
  store.transaction(()=>{
    store.db.exec(`CREATE TABLE IF NOT EXISTS qq_person_messages (
      seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, bot_id TEXT NOT NULL, account_id TEXT NOT NULL,
      group_id TEXT NOT NULL, nickname TEXT, card TEXT, excerpt TEXT, seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS qq_person_evidence ON qq_person_messages(bot_id,account_id,group_id,seen_at DESC,seq DESC);
    CREATE TABLE IF NOT EXISTS qq_person_impressions (
      event_id TEXT PRIMARY KEY REFERENCES qq_person_messages(event_id), text TEXT NOT NULL, created_at INTEGER NOT NULL, quote TEXT
    );`);
    // Historical QQ private traffic was accepted only from this immutable bound peer.
    // Keep its identity/timeline link without copying private conversation text.
    const binding=store.get<{channel:string;botId:string;peerId:string}>('channel_binding_v1');
    if(binding?.channel==='qq' && account(binding.botId) && account(binding.peerId)){
      store.db.prepare(`INSERT OR IGNORE INTO qq_person_messages(event_id,bot_id,account_id,group_id,seen_at)
        SELECT e.id,?,?,'',coalesce(a.read_at,legacy.first_read)
        FROM events e LEFT JOIN message_awareness a ON a.event_id=e.id
        LEFT JOIN (SELECT event_id,min(coalesce(finished_at,started_at)) AS first_read FROM runs
          WHERE purpose='character' AND status='completed' GROUP BY event_id) legacy ON legacy.event_id=e.id
        WHERE e.kind='user_message' AND json_extract(CASE WHEN json_valid(e.body) THEN e.body ELSE '{}' END,'$.channel')='qq'
          AND (a.read_at IS NOT NULL OR (a.event_id IS NULL AND legacy.first_read IS NOT NULL))
        ORDER BY coalesce(a.read_at,legacy.first_read),e.rowid`).run(binding.botId,binding.peerId);
    }
  });
}

/** Called when the character actually perceives an authenticated platform message. */
export function recordQqPersonMessage(store:Store,input:PersonMessage):string {
  const key=qqPersonKey(input.botId,input.sender.id);
  if(input.botId===input.sender.id||input.groupId!==undefined&&!account(input.groupId)
    ||typeof input.eventId!=='string'||!input.eventId||input.eventId.length>200
    ||typeof input.text!=='string'||!Number.isSafeInteger(input.at)||input.at<0)throw new Error('无效的 QQ 消息来源');
  const scope=input.groupId??'';
  const binding=store.get<{botId:string;peerId:string}>('channel_binding_v1');
  if(!binding||binding.botId!==input.botId||(!scope && binding.peerId!==input.sender.id))
    throw new Error('QQ 人员来源与已绑定的账号不匹配');
  const excerpt=scope?input.text:null;
  const nick=alias(input.sender.nickname),card=scope?alias(input.sender.card):null;
  const result=store.db.prepare(`INSERT INTO qq_person_messages(event_id,bot_id,account_id,group_id,nickname,card,excerpt,seen_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING`).run(input.eventId,input.botId,input.sender.id,scope,nick,card,excerpt,input.at);
  if(!result.changes){
    const prior=store.db.prepare('SELECT * FROM qq_person_messages WHERE event_id=?').get(input.eventId) as unknown as Evidence;
    if(prior.bot_id!==input.botId||prior.account_id!==input.sender.id||prior.group_id!==scope||prior.seen_at!==input.at||prior.excerpt!==excerpt)
      throw new Error('QQ 人员证据与原消息不一致');
  }
  return key;
}

/** Impressions are interpretations of a single source. The caller cannot redirect one to another person or room. */
export function recordQqGroupImpression(store:Store,input:{eventId:string;impression:string;at:number;quote?:string}):void {
  const text=typeof input.impression==='string'?input.impression.trim():'';
  if(!text||text.length>300||!Number.isSafeInteger(input.at)||input.at<0)throw new Error('群成员印象无效');
  const source=store.db.prepare("SELECT group_id,excerpt FROM qq_person_messages WHERE event_id=?").get(input.eventId);
  if(!source?.group_id)throw new Error('缺少本群发言者的来源证据');
  const quote=input.quote??null;
  if(quote!==null && (typeof quote!=='string'||!quote.trim()||quote.length>300||typeof source.excerpt!=='string'||!source.excerpt.includes(quote)))
    throw new Error('印象的引文必须来自该发言者本次的原话');
  const result=store.db.prepare('INSERT INTO qq_person_impressions(event_id,text,created_at,quote) VALUES (?,?,?,?) ON CONFLICT(event_id) DO NOTHING')
    .run(input.eventId,text,input.at,quote);
  if(!result.changes){
    const prior=store.db.prepare('SELECT text,quote FROM qq_person_impressions WHERE event_id=?').get(input.eventId)!;
    if(prior.text!==text||prior.quote!==quote)throw new Error('同一群消息的印象已记录');
  }
}

function previouslySeen(store:Store, current:Evidence):boolean {
  const earlier=store.db.prepare(`SELECT event_id FROM qq_person_messages
    WHERE bot_id=? AND account_id=? AND seq<? AND seen_at<=? ORDER BY seq DESC`);
  for(const source of earlier.iterate(current.bot_id,current.account_id,current.seq,current.seen_at)){
    if(sourceAllowsAutomaticRecall(store,String(source.event_id),current.seen_at))return true;
  }
  return false;
}

/** Private cognition can recognize the sender without receiving any group names, source texts or impressions. */
export function qqPrivateAccountKnown(store:Store,botId:string,accountId:string,eventId:string):boolean {
  const binding=store.get<{botId:string;peerId:string}>('channel_binding_v1');
  if(binding?.botId!==botId||binding.peerId!==accountId)return false;
  const current=store.db.prepare(`SELECT * FROM qq_person_messages WHERE event_id=? AND bot_id=? AND account_id=? AND group_id=''`)
    .get(eventId,botId,accountId) as unknown as Evidence|undefined;
  return Boolean(current && sourceAllowsAutomaticRecall(store,eventId,current.seen_at) && previouslySeen(store,current));
}

/** Only the equality of the account crosses rooms. Text, aliases, and opinions stay with their audience. */
export function qqGroupPersonContext(store:Store,input:{botId:string;groupId:string;senderId:string;eventId:string}) {
  const personKey=qqPersonKey(input.botId,input.senderId);
  if(!account(input.groupId))throw new Error('无效的 QQ 群标识');
  const current=store.db.prepare(`SELECT * FROM qq_person_messages WHERE event_id=? AND bot_id=? AND account_id=? AND group_id=?`)
    .get(input.eventId,input.botId,input.senderId,input.groupId) as unknown as Evidence|undefined;
  if(!current)throw new Error('发言者与当前群事件不匹配');
  const params=[input.botId,input.senderId,input.groupId,current.seq,current.seen_at];
  const prior=store.db.prepare(`SELECT * FROM qq_person_messages WHERE bot_id=? AND account_id=? AND group_id=?
    AND seq<? AND seen_at<=? ORDER BY seen_at DESC,seq DESC LIMIT 36`).all(...params) as unknown as Evidence[];
  const visible=prior.filter(row=>sourceAllowsAutomaticRecall(store,row.event_id,current.seen_at));
  const pastImpressions=store.db.prepare(`SELECT i.text,m.event_id AS eventId,i.created_at AS at,i.quote FROM qq_person_messages m
    JOIN qq_person_impressions i USING(event_id) WHERE m.bot_id=? AND m.account_id=? AND m.group_id=? AND m.seq<? AND m.seen_at<=?
    ORDER BY m.seen_at DESC,m.seq DESC LIMIT 24`).all(...params) as unknown as Impression[];
  const aliases=[...new Set([current,...visible].flatMap(row=>[row.card,row.nickname]).filter((name):name is string=>Boolean(name)))].slice(0,8);
  return {personKey,displayName:aliases[0]??'群成员',aliases,familiarAccount:previouslySeen(store,current),
    recentMessages:visible.slice(0,6).reverse().map(row=>({eventId:row.event_id,text:row.excerpt?.slice(0,300)??'',at:row.seen_at})),
    impressions:pastImpressions.filter(row=>sourceAllowsAutomaticRecall(store,row.eventId,current.seen_at)).slice(0,5).reverse().map(row=>({text:row.text,eventId:row.eventId,at:row.at,...(row.quote?{quote:row.quote}:{})}))};
}

export interface QqPersonRoom {
  kind:'private'|'group'; groupId?:string; messageCount:number; lastAt:number;
  impressions:Impression[];
}
export interface QqPersonView {
  personKey:string; accountId:string; isPrivatePeer:boolean; lastAt:number;
  aliases:{scope:'private'|'group';groupId?:string;name:string;kind:'nickname'|'card'}[];
  rooms:QqPersonRoom[]; privateIntroductions?:PrivateIntroduction[];
}

/** Administrative projection. Do not pass this cross-room view to a model. */
export function qqPeopleOverview(store:Store):{total:number;people:QqPersonView[]} {
  const binding=store.get<{botId:string;peerId:string}>('channel_binding_v1');
  if(!binding)return {total:0,people:[]};
  const total=Number(store.db.prepare('SELECT count(DISTINCT account_id) n FROM qq_person_messages WHERE bot_id=?').get(binding.botId)?.n??0);
  const latest=store.db.prepare(`SELECT account_id,max(seen_at) AS lastAt FROM qq_person_messages WHERE bot_id=?
    GROUP BY account_id ORDER BY lastAt DESC,account_id LIMIT 50`).all(binding.botId) as unknown as {account_id:string;lastAt:number}[];
  const people=latest.map(({account_id:id,lastAt}):QqPersonView=>({
    personKey:qqPersonKey(binding.botId,id),accountId:id,isPrivatePeer:id===binding.peerId,lastAt,aliases:[],rooms:[]
  }));
  if(!people.length)return {total,people};
  const byId=new Map(people.map(person=>[person.accountId,person]));
  const ids=people.map(person=>person.accountId);
  const slots=ids.map(()=>'?').join(',');
  const args=[binding.botId,...ids];
  const rooms=store.db.prepare(`WITH scopes AS (
    SELECT account_id,group_id,count(*) AS n,max(seen_at) AS lastAt FROM qq_person_messages
    WHERE bot_id=? AND account_id IN (${slots}) GROUP BY account_id,group_id
  ), ranked AS (SELECT *,row_number() OVER(PARTITION BY account_id ORDER BY lastAt DESC,group_id) AS rank FROM scopes)
  SELECT * FROM ranked WHERE rank<=30 ORDER BY rank`).all(...args);
  const byRoom=new Map<string,QqPersonRoom>();
  for(const row of rooms){
    const groupId=String(row.group_id);
    const room:QqPersonRoom={kind:groupId?'group':'private',...(groupId?{groupId}:{}),messageCount:Number(row.n),lastAt:Number(row.lastAt),impressions:[]};
    byId.get(String(row.account_id))!.rooms.push(room);
    byRoom.set(row.account_id+':'+groupId,room);
  }
  const names=store.db.prepare(`WITH source AS (
    SELECT account_id,group_id,nickname,card,seen_at FROM qq_person_messages WHERE bot_id=? AND account_id IN (${slots})
  ), aliases AS (
    SELECT account_id,group_id,nickname AS name,'nickname' AS kind,max(seen_at) AS seen FROM source WHERE nickname IS NOT NULL GROUP BY account_id,group_id,nickname
    UNION ALL SELECT account_id,group_id,card,'card',max(seen_at) FROM source WHERE card IS NOT NULL GROUP BY account_id,group_id,card
  ), ranked AS (SELECT *,row_number() OVER(PARTITION BY account_id ORDER BY seen DESC,group_id,name,kind) AS rank FROM aliases)
  SELECT * FROM ranked WHERE rank<=50 ORDER BY rank`).all(...args);
  for(const row of names){
    const groupId=String(row.group_id);
    byId.get(String(row.account_id))!.aliases.push({scope:groupId?'group':'private',...(groupId?{groupId}:{}),name:String(row.name),kind:row.kind as 'nickname'|'card'});
  }
  const opinions=store.db.prepare(`WITH ranked AS (
    SELECT m.account_id,m.group_id,i.text,i.event_id,i.created_at,i.quote,
    row_number() OVER(PARTITION BY m.account_id,m.group_id ORDER BY i.created_at DESC,m.seq DESC) AS rank
    FROM qq_person_messages m JOIN qq_person_impressions i USING(event_id) WHERE m.bot_id=? AND m.account_id IN (${slots})
  ) SELECT * FROM ranked WHERE rank<=6 ORDER BY rank`).all(...args);
  for(const row of opinions)byRoom.get(row.account_id+':'+row.group_id)?.impressions.push({
    text:String(row.text),eventId:String(row.event_id),at:Number(row.created_at),...(row.quote?{quote:String(row.quote)}:{})
  });
  for(const {subjectId,...report} of qqIntroductionOverview(store,binding.botId,ids)){
    const person=byId.get(subjectId)!;
    (person.privateIntroductions??=[]).push(report);
  }
  return {total,people};
}
