import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export interface QqChannelConfig {
  version: 1; id: string; instanceId: string; botId: string; peerId?: string;
  baseUrl: string; tokenEnv?: string; pollMs: number; groupIds?: string[]; groupReplyPolicies?:QqGroupPolicies; groupInviters?:Record<string,string>;
}
export type QqGroupPolicies=Record<string,'mentions'|'natural'>;
export function validateGroupInviters(value:unknown,groups:string[],botId?:string):Record<string,string>{
  if(value===undefined)return {};
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('邀请人配置格式无效');
  const entries=Object.entries(value);
  if(entries.some(([group,account])=>!groups.includes(group)||typeof account!=='string'||!/^\d{5,20}$/.test(account)||account===botId))throw new Error('邀请人须为已启用群中明确获知的 QQ 账号');
  return Object.fromEntries(entries.sort(([a],[b])=>a.localeCompare(b)));
}
export function validateGroupPolicies(value:unknown,groups:string[]):QqGroupPolicies{
  if(value===undefined)return {};
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('群回复策略格式无效');
  const entries=Object.entries(value);
  if(entries.some(([id,policy])=>!groups.includes(id)||!['mentions','natural'].includes(policy as string)))throw new Error('只能为已启用的群配置 mentions 或 natural 策略');
  return Object.fromEntries(entries.sort(([a],[b])=>a.localeCompare(b)));
}
export interface QqGroupRoom { kind:'group'; id:string }
export interface QqGroupInput {
  room:QqGroupRoom; sender:{id:string;nickname?:string;card?:string}; mentions:string[]; replyTo?:{messageId:string;senderId?:string}; groupHistory?:true;groupHistoryEnd?:true;
}
export function validateQqGroups(value:unknown):string[] {
  if(!Array.isArray(value)||value.length>100||value.some(id=>typeof id!=='string'||!/^\d{5,20}$/.test(id))||new Set(value).size!==value.length)throw new Error('群号必须为不重复的 5–20 位数字，最多启用 100 个群');
  return [...value].sort();
}
export interface ChannelAttachment {kind:'image';assetId:string}
export function validateAttachments(raw:unknown):ChannelAttachment[]{
  if(raw===undefined)return [];if(!Array.isArray(raw)||raw.length>8)throw new Error('媒体附件数量无效');
  return raw.map(v=>{if(!v||typeof v!=='object'||v.kind!=='image'||typeof v.assetId!=='string'||!/^[a-f0-9]{64}$/.test(v.assetId))throw new Error('媒体附件无效');return {kind:'image',assetId:v.assetId};});
}
export interface InboundRecord { key:string; platformId:string; text:string; sentAt:number; status:'pending'|'accepted'; eventId?:string;attachments?:ChannelAttachment[];group?:QqGroupInput;sender?:{id:string;nickname?:string} }
export interface OutboundRecord { messageId:number; text:string; status:'queued'|'sending'|'sent'|'acknowledged'|'unknown'; platformId?:string; error?:string;attachments?:ChannelAttachment[];groupId?:string;replyId?:string }
export const channelId=(id:unknown):string=>{
  if(typeof id!=='string'||!/^[a-z][a-z0-9_-]{0,47}$/.test(id))throw new Error('渠道或角色 ID 无效');return id;
};
export function validateQqConfig(raw:unknown):QqChannelConfig {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('QQ 配置无效');
  const v=raw as Record<string,unknown>;
  if(Object.keys(v).some(k=>!['version','id','instanceId','botId','peerId','baseUrl','tokenEnv','pollMs','groupIds','groupReplyPolicies','groupInviters'].includes(k)))throw new Error('QQ 配置包含未知字段');
  if(v.version!==1)throw new Error('QQ 配置版本无效');
  const id=channelId(v.id),instanceId=channelId(v.instanceId);
  if(typeof v.botId!=='string'||!/^\d{5,20}$/.test(v.botId))throw new Error('botId 必须为 QQ 号码');
  if(v.peerId!==undefined&&(typeof v.peerId!=='string'||!/^\d{5,20}$/.test(v.peerId)))throw new Error('peerId 须为有效私聊账号，或省略以仅启用群聊');
  if(v.botId===v.peerId)throw new Error('机器人与聊天对象不能是同一个账号');
  let url:URL;try{url=new URL(String(v.baseUrl));}catch{throw new Error('OneBot 地址无效');}
  if(url.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(url.hostname)||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('OneBot 仅允许本机 HTTP 地址，不允许凭证、查询或子路径');
  if(v.tokenEnv!==undefined&&(typeof v.tokenEnv!=='string'||! /^[A-Z][A-Z0-9_]{0,95}$/.test(v.tokenEnv)))throw new Error('tokenEnv 须为环境变量名，不是密钥');
  const pollMs=v.pollMs??2000;
  if(!Number.isInteger(pollMs)||Number(pollMs)<1000||Number(pollMs)>60000)throw new Error('pollMs 须为 1000–60000');
  const groups=v.groupIds===undefined?[]:validateQqGroups(v.groupIds);
  const policies=validateGroupPolicies(v.groupReplyPolicies,groups);
  const inviters=validateGroupInviters(v.groupInviters,groups,v.botId as string);
  return {version:1,id,instanceId,botId:v.botId,...(v.peerId?{peerId:v.peerId as string}:{}),baseUrl:url.origin,...(v.tokenEnv?{tokenEnv:v.tokenEnv as string}:{}),pollMs:Number(pollMs),...(groups.length?{groupIds:groups}:{}),...(Object.keys(policies).length?{groupReplyPolicies:policies}:{}),...(Object.keys(inviters).length?{groupInviters:inviters}:{})};
}
export function channelRoot(dataRoot:string,id:string):string {return join(resolve(dataRoot),'channels',channelId(id));}
function privateDir(dir:string):void {
  mkdirSync(dir,{recursive:true,mode:0o700});
  if(lstatSync(dir).isSymbolicLink()||!lstatSync(dir).isDirectory())throw new Error('渠道目录必须为普通目录');
}
export function createQqChannel(dataRoot:string,raw:unknown):QqChannelConfig {
  const config=validateQqConfig(raw),root=channelRoot(dataRoot,config.id);privateDir(root);
  writeFileSync(join(root,'config.json'),JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'});
  return config;
}
export function loadQqChannel(dataRoot:string,id:string):QqChannelConfig {
  const path=join(channelRoot(dataRoot,id),'config.json');
  if(lstatSync(path).isSymbolicLink()||lstatSync(path).size>16384)throw new Error('渠道配置文件无效');
  const config=validateQqConfig(JSON.parse(readFileSync(path,'utf8')));
  if(config.id!==id)throw new Error('渠道配置 ID 不匹配');return config;
}
export function setQqGroups(dataRoot:string,id:string,groupIds:unknown,groupReplyPolicies?:unknown,groupInviters?:unknown):QqChannelConfig {
  loadQqChannel(dataRoot,id);
  const root=channelRoot(dataRoot,id),store=new ChannelStore(root);
  const file=join(root,'config.json'), temp=file+'.'+randomUUID()+'.tmp';
  try{return store.transaction(()=>{
    const old=loadQqChannel(dataRoot,id),groups=validateQqGroups(groupIds);
    const policies=groupReplyPolicies===undefined?Object.fromEntries(Object.entries(old.groupReplyPolicies??{}).filter(([id])=>groups.includes(id))):groupReplyPolicies;
    const inviters=groupInviters===undefined?Object.fromEntries(Object.entries(old.groupInviters??{}).filter(([id])=>groups.includes(id))):groupInviters;
    const config=validateQqConfig({...old,groupIds:groups,groupReplyPolicies:policies,groupInviters:inviters});
    if(JSON.stringify(old)===JSON.stringify(config))return config;
    for(const group of old.groupIds??[])if(!config.groupIds?.includes(group))store.resetGroup(group);
    store.set('groupConfigRevision',(store.get<number>('groupConfigRevision')??0)+1);
    store.set('needsBind',true);
    writeFileSync(temp,JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,file);
    return config;
  });}finally{store.close();if(existsSync(temp))unlinkSync(temp);}
}
export const roomKey=(id:string|undefined,key:string):string=>id?`group:${id}:${key}`:key;
export function inboundKey(config:QqChannelConfig,id:string,groupId?:string):string{
  if(!groupId&&!config.peerId)throw new Error('此渠道未启用私聊');
  return 'qq:'+createHash('sha256').update((groupId?[config.botId,'group',groupId,id]:[config.botId,config.peerId,id]).join(':')).digest('hex');
}
export class ChannelStore {
  readonly db:DatabaseSync;
  constructor(root:string){
    privateDir(root);const file=join(root,'channel.sqlite');
    if(existsSync(file)&&lstatSync(file).isSymbolicLink())throw new Error('渠道数据库不能是符号链接');
    this.db=new DatabaseSync(file);chmodSync(file,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbound(key TEXT PRIMARY KEY,platform_id TEXT NOT NULL,text TEXT NOT NULL,sent_at INTEGER NOT NULL,status TEXT NOT NULL,event_id TEXT);
      CREATE TABLE IF NOT EXISTS outbound(message_id INTEGER PRIMARY KEY,text TEXT NOT NULL,status TEXT NOT NULL,platform_id TEXT,error TEXT);`);
    for(const table of ['inbound','outbound']){const columns=this.db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[];if(!columns.some(c=>c.name==='attachments'))this.db.exec(`ALTER TABLE ${table} ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'`);}
    if(!this.db.prepare('PRAGMA table_info(inbound)').all().some(c=>c.name==='group_context'))this.db.exec('ALTER TABLE inbound ADD COLUMN group_context TEXT');
    if(!this.db.prepare('PRAGMA table_info(inbound)').all().some(c=>c.name==='sender'))this.db.exec('ALTER TABLE inbound ADD COLUMN sender TEXT');
    if(!this.db.prepare('PRAGMA table_info(outbound)').all().some(c=>c.name==='group_id'))this.transaction(()=>{
      if(this.db.prepare('PRAGMA table_info(outbound)').all().some(c=>c.name==='group_id'))return;
      this.db.exec(`ALTER TABLE outbound RENAME TO outbound_private;
        CREATE TABLE outbound(group_id TEXT NOT NULL DEFAULT '',message_id INTEGER NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,platform_id TEXT,error TEXT,attachments TEXT NOT NULL DEFAULT '[]',PRIMARY KEY(group_id,message_id));
        INSERT INTO outbound(message_id,text,status,platform_id,error,attachments) SELECT message_id,text,status,platform_id,error,attachments FROM outbound_private;
        DROP TABLE outbound_private;`);
    });
    if(!this.db.prepare('PRAGMA table_info(outbound)').all().some(c=>c.name==='reply_id'))this.db.exec('ALTER TABLE outbound ADD COLUMN reply_id TEXT');
  }
  close():void{this.db.close();}
  transaction<T>(fn:()=>T):T{this.db.exec('BEGIN IMMEDIATE');try{const value=fn();this.db.exec('COMMIT');return value;}catch(e){this.db.exec('ROLLBACK');throw e;}}
  get<T>(key:string):T|undefined{const row=this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as {value:string}|undefined;return row?JSON.parse(row.value):undefined;}
  set(key:string,value:unknown):void{this.db.prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value));}
  recover(includePrivate=true):void{
    this.db.prepare("UPDATE outbound SET status='unknown',error='进程中断，平台发送结果待核对；未自动重发' WHERE status='sending' AND (?=1 OR group_id!='')").run(Number(includePrivate));
    // Older bridges used this exact generic wording for any status=failed, even
    // when NTQQ had already recorded the send. Nothing proves these are safe retries.
    this.db.prepare("UPDATE outbound SET status='unknown',error='旧版本未记录可验证的拒绝原因，请核对 QQ 历史后处理' WHERE status='queued' AND error='QQ 明确拒绝发送，将稍后重试' AND (?=1 OR group_id!='')").run(Number(includePrivate));
  }
  resetGroup(group:string):void {
    if(this.get(roomKey(group,'initialized')))this.set('everEnabled:'+group,true);
    this.db.prepare('DELETE FROM meta WHERE key LIKE ?').run(roomKey(group,'%'));
    this.set('groupEpoch:'+group,(this.get<number>('groupEpoch:'+group)??0)+1);
    this.set('revokedGroups',[...new Set([...(this.get<string[]>('revokedGroups')??[]),group])]);
    this.db.prepare("UPDATE inbound SET status='disabled' WHERE status='pending' AND json_extract(group_context,'$.room.id')=?").run(group);
    this.db.prepare("UPDATE outbound SET status=CASE WHEN status='queued' THEN 'disabled' ELSE 'disabled_unknown' END WHERE group_id=? AND status IN ('queued','sending','unknown')").run(group);
  }
  putInbound(value:InboundRecord):void {
    const old=this.db.prepare('SELECT text,sent_at,attachments,group_context FROM inbound WHERE key=?').get(value.key) as {text:string;sent_at:number;attachments:string;group_context:string|null}|undefined;
    const attachments=JSON.stringify(validateAttachments(value.attachments));
    const group=value.group?JSON.stringify(value.group):null;
    if(old){if(old.text!==value.text||old.sent_at!==value.sentAt||old.attachments!==attachments||old.group_context!==group)throw new Error('同一平台消息的内容发生冲突');return;}
    this.db.prepare("INSERT INTO inbound(key,platform_id,text,sent_at,status,event_id,attachments,group_context,sender) VALUES(?,?,?,?,'pending',NULL,?,?,?)").run(value.key,value.platformId,value.text,value.sentAt,attachments,group,value.sender?JSON.stringify(value.sender):null);
  }
  pendingInbound(groupId?:string):InboundRecord[]{return (this.db.prepare("SELECT * FROM inbound WHERE status='pending' AND json_extract(group_context,'$.room.id') IS ? ORDER BY sent_at,rowid LIMIT 100").all(groupId??null) as Record<string,unknown>[]).map(r=>({key:String(r.key),platformId:String(r.platform_id),text:String(r.text),sentAt:Number(r.sent_at),status:'pending',attachments:validateAttachments(JSON.parse(String(r.attachments))),...(r.group_context?{group:JSON.parse(String(r.group_context))}:{}),...(r.sender?{sender:JSON.parse(String(r.sender))}:{})}));}
  acceptInbound(key:string,eventId:string):void{this.db.prepare("UPDATE inbound SET status='accepted',event_id=? WHERE key=?").run(eventId,key);}
  groupReplySender(groupId:string,messageId:string,botId:string):string|undefined{
    const received=this.db.prepare("SELECT json_extract(group_context,'$.sender.id') AS sender FROM inbound WHERE platform_id=? AND json_extract(group_context,'$.room.id')=? LIMIT 1").get(messageId,groupId);
    if(typeof received?.sender==='string')return received.sender;
    return this.db.prepare("SELECT 1 FROM outbound WHERE group_id=? AND platform_id=? AND status IN ('sent','acknowledged')").get(groupId,messageId)?botId:undefined;
  }
  putOutbound(messageId:number,text:string,rawAttachments?:ChannelAttachment[],groupId?:string,replyId?:string):void{
    const old=this.db.prepare('SELECT text,attachments,reply_id FROM outbound WHERE message_id=? AND group_id=?').get(messageId,groupId??'') as {text:string;attachments:string;reply_id:string|null}|undefined;
    const attachments=JSON.stringify(validateAttachments(rawAttachments));
    if(old){if(old.text!==text||old.attachments!==attachments||old.reply_id!==(replyId??null))throw new Error('同一出站消息内容发生冲突');return;}
    this.db.prepare("INSERT INTO outbound(message_id,text,status,platform_id,error,attachments,group_id,reply_id) VALUES(?,?,'queued',NULL,NULL,?,?,?)").run(messageId,text,attachments,groupId??'',replyId??null);
  }
  nextOutbound(groupId?:string):OutboundRecord|undefined{
    const row=this.db.prepare("SELECT * FROM outbound WHERE status IN ('queued','sending','sent','unknown') AND group_id=? ORDER BY message_id LIMIT 1").get(groupId??'') as Record<string,unknown>|undefined;
    return row?{messageId:Number(row.message_id),text:String(row.text),attachments:validateAttachments(JSON.parse(String(row.attachments))),status:row.status as OutboundRecord['status'],...(row.group_id?{groupId:String(row.group_id)}:{}),...(row.platform_id?{platformId:String(row.platform_id)}:{}),...(row.error?{error:String(row.error)}:{}),...(row.reply_id?{replyId:String(row.reply_id)}:{})}:undefined;
  }
  claimOutbound(id:number,groupId?:string):boolean{
    return Number(this.db.prepare("UPDATE outbound SET status='sending' WHERE message_id=? AND group_id=? AND status='queued'").run(id,groupId??'').changes)===1;
  }
  retryTime(id:number,groupId?:string):number|undefined{
    const rule=this.get<{id:number;at:number}>(roomKey(groupId,'outboundRetry'));
    return rule?.id===id?rule.at:undefined;
  }
  deferRejectedSend(id:number,groupId?:string):void{
    const key=roomKey(groupId,'outboundRetry'),previous=this.get<{id:number;attempts:number}>(key);
    const attempts=(previous?.id===id?previous.attempts:0)+1;
    const waitMs=Math.min(900_000,30_000*2**Math.min(attempts-1,6));
    this.transaction(()=>{
      this.set(key,{id,attempts,at:Date.now()+waitMs});
      this.setOutbound(id,'queued',undefined,'QQ 未受理这条消息，等待重试',groupId);
    });
  }
  setOutbound(id:number,status:OutboundRecord['status'],platformId?:string,error?:string,groupId?:string):void{
    this.db.prepare("UPDATE outbound SET status=CASE WHEN status='disabled_unknown' AND ?='queued' THEN 'disabled' WHEN status='disabled_unknown' AND ?='unknown' THEN status ELSE ? END,platform_id=COALESCE(?,platform_id),error=? WHERE message_id=? AND group_id=?").run(status,status,status,platformId??null,error??null,id,groupId??'');
  }
  resolveUnknown(id:number,decision:{delivered:string}|{notSent:true},groupId?:string):void{
    const row=this.db.prepare('SELECT status FROM outbound WHERE message_id=? AND group_id=?').get(id,groupId??'') as {status:string}|undefined;
    if(!row||!['unknown','disabled_unknown'].includes(row.status))throw new Error('只可核对发送结果未知的消息');
    if('delivered' in decision){if(!/^-?\d{1,24}$/.test(decision.delivered))throw new Error('平台消息 ID 无效');this.setOutbound(id,'sent',decision.delivered,undefined,groupId);}
    else this.setOutbound(id,'queued',undefined,undefined,groupId);
  }
  status():object{
    const accountOnly=this.get<QqChannelConfig>('binding')?.peerId===undefined;
    const next=accountOnly?undefined:this.nextOutbound(),policies=this.get<QqGroupPolicies>('syncedPolicies')??{};
    const groupRooms=(this.get<string[]>('syncedGroups')??[]).map(groupId=>{
      const get=(key:string)=>this.get(roomKey(groupId,key))??null;
      const next=this.nextOutbound(groupId);
      return {groupId,replyPolicy:policies[groupId]??'natural',initialized:get('initialized')===true,lastPollAt:get('lastPollAt'),lastError:get('lastError'),historyAnchor:get('historyAnchor'),outboxCursor:get('outboxCursor'),historyCaptured:this.get<number>('groupHistoryCount:'+groupId)??0,
        nextOutbound:next?{messageId:next.messageId,status:next.status,error:next.error??null,retryAt:next.status==='queued'?this.retryTime(next.messageId,groupId):undefined}:null};
    });
    return {initialized:this.get(accountOnly?'accountInitialized':'initialized')===true,lastPollAt:this.get('lastPollAt')??null,lastError:this.get('lastError')??null,historyAnchor:this.get('historyAnchor')??null,outboxCursor:this.get('outboxCursor')??null,
      groupRooms,inbound:this.db.prepare('SELECT status,count(*) count FROM inbound GROUP BY status').all(),outbound:this.db.prepare('SELECT status,count(*) count FROM outbound GROUP BY status').all(),
      nextOutbound:next?{messageId:next.messageId,status:next.status,error:next.error??null,retryAt:next.status==='queued'?this.retryTime(next.messageId):undefined}:null};
  }
}
