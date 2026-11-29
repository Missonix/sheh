import type { Store } from './store.ts';
import type { QqProfileReview } from './qq-profile-review.ts';
import { recordCommonGroundDelivery } from './common-ground.ts';
import { MediaLibrary } from './media-library.ts';
import { MEDIA_TOOLS } from './social-tools.ts';
import { validateQqGroups, validateGroupPolicies,validateGroupInviters,type QqGroupPolicies,type QqGroupInput } from './channels/channel-store.ts';
import { groupOutboxCursor, recordQqGroupDelivery, revokeQqGroupTurns } from './qq-group.ts';

export interface ChannelBinding { channel:'qq'; peerId?:string; botId:string; boundAt:number; cursor:number; groupIds?:string[];groupReplyPolicies?:QqGroupPolicies;groupInviters?:Record<string,string> }
function account(value:unknown):string {
  if(typeof value!=='string'||!/^\d{5,20}$/.test(value))throw new Error('QQ 账号标识无效');return value;
}
function identity(params:Record<string,unknown>){
  if(params.channel!=='qq')throw new Error('此渠道尚未接入');
  return {channel:'qq' as const,botId:account(params.botId),...(params.peerId===undefined?{}:{peerId:account(params.peerId)})};
}
export function channelBinding(store:Store):ChannelBinding|undefined{return store.get<ChannelBinding>('channel_binding_v1');}
export function bindChannel(store:Store,params:Record<string,unknown>,at:number):ChannelBinding & {groupCursors?:Record<string,number>}{
  const value=identity(params),old=channelBinding(store);
  if(value.botId===value.peerId)throw new Error('角色账号与对方账号不能相同');
  if(old&&(old.channel!==value.channel||old.peerId!==value.peerId||old.botId!==value.botId))throw new Error('此角色已绑定其他聊天对象，请创建独立角色');
  // The private route uses the existing terminal relationship and memory. Only a group-only
  // binding can attach to a lived-in instance without claiming those private conversations.
  if(!old&&value.peerId&&store.db.prepare('SELECT 1 FROM messages LIMIT 1').get())throw new Error('已有聊天记录的角色可仅接入群聊；首次接入 QQ 私聊请使用尚无聊天记录的全新角色');
  if(!old&&store.config.clock!=='real')throw new Error('测试时钟角色不能绑定真实聊天渠道');
  const cursor=old?.cursor??Number((store.db.prepare('SELECT coalesce(max(id),0) n FROM messages').get() as {n:number}).n);
  const groups=params.groupIds===undefined?old?.groupIds??[]:validateQqGroups(params.groupIds);
  const policies=params.groupReplyPolicies===undefined?Object.fromEntries(Object.entries(old?.groupReplyPolicies??{}).filter(([id])=>groups.includes(id))):validateGroupPolicies(params.groupReplyPolicies,groups);
  const inviters=params.groupInviters===undefined?Object.fromEntries(Object.entries(old?.groupInviters??{}).filter(([id])=>groups.includes(id))):validateGroupInviters(params.groupInviters,groups,value.botId);
  const binding={...value,boundAt:old?.boundAt??at,cursor,...(groups.length?{groupIds:groups}:{}),...(Object.keys(policies).length?{groupReplyPolicies:policies}:{}),...(Object.keys(inviters).length?{groupInviters:inviters}:{})};
  for(const group of old?.groupIds??[])if(!groups.includes(group))revokeQqGroupTurns(store,group,at);
  if(!old||JSON.stringify(old.groupIds??[])!==JSON.stringify(groups)||JSON.stringify(old.groupReplyPolicies??{})!==JSON.stringify(policies)||JSON.stringify(old.groupInviters??{})!==JSON.stringify(inviters))store.set('channel_binding_v1',binding);
  if(!old)store.set('qq_profile_review_v1',{status:'pending',attempts:0,nextAt:at,fields:{},updatedAt:at});
  return {...binding,...(groups.length?{groupCursors:Object.fromEntries(groups.map(id=>[id,groupOutboxCursor(store,id)]))}:{})};
}
export function requireChannel(store:Store,params:Record<string,unknown>):ChannelBinding{
  const value=identity(params),binding=channelBinding(store);
  if(!binding||binding.channel!==value.channel||binding.botId!==value.botId||binding.peerId!==value.peerId)throw new Error('渠道与角色的绑定不匹配');return binding;
}
export function requireQqPrivate(store:Store,params:Record<string,unknown>):ChannelBinding{
  const binding=requireChannel(store,params);
  if(!binding.peerId)throw new Error('此 QQ 连接仅启用群聊，没有私聊对象');
  return binding;
}
export function requireQqGroup(store:Store,params:Record<string,unknown>):string{
  const binding=requireChannel(store,params),room=params.room as {kind?:string;id?:string}|undefined;
  if(room?.kind!=='group'||!room.id||!binding.groupIds?.includes(room.id))throw new Error('此 QQ 群聊尚未启用');return room.id;
}
function groupInput(store:Store,params:Record<string,unknown>):QqGroupInput & {platformId:string}{
  const id=requireQqGroup(store,params),sender=params.sender as Record<string,unknown>|undefined;
  const name=(raw:unknown)=>{if(raw!==undefined&&(typeof raw!=='string'||raw.length>128||/[\x00-\x1f\x7f]/.test(raw)))throw new Error('群昵称或名片无效');return raw as string|undefined;};
  const senderId=account(sender?.id),nickname=name(sender?.nickname),card=name(sender?.card);
  if(params.groupHistory!==undefined&&params.groupHistory!==true)throw new Error('历史标志无效');
  if(params.groupHistoryEnd!==undefined&&(params.groupHistoryEnd!==true||params.groupHistory!==true))throw new Error('只有历史批次末行可以结束导入');
  if(senderId===params.botId&&!params.groupHistory)throw new Error('不能把角色自己的群消息作为新输入');
  const messageId=(v:unknown)=>{if(typeof v!=='string'||!/^-?\d{1,24}$/.test(v))throw new Error('群消息的平台标识无效');return v;};
  if(!Array.isArray(params.mentions)||params.mentions.length>100)throw new Error('群消息提及对象无效');
  const mentions=params.mentions.map(v=>v==='all'?'all':account(v));
  const reply=params.replyTo as Record<string,unknown>|undefined;
  return {room:{kind:'group',id},sender:{id:senderId,...(nickname?{nickname}:{}),...(card?{card}:{})},mentions,platformId:messageId(params.platformId),...(params.groupHistory===true?{groupHistory:true}:{}),...(params.groupHistoryEnd===true?{groupHistoryEnd:true}:{}),
    ...(reply?{replyTo:{messageId:messageId(reply.messageId),...(reply.senderId===undefined?{}:{senderId:account(reply.senderId)})}}:{})};
}
export function channelInput(store:Store,params:Record<string,unknown>,now:number):{sentAt:number;body:Record<string,unknown>}{
  if(params.room===undefined)requireQqPrivate(store,params);
  if(!Number.isSafeInteger(params.sentAt)||Number(params.sentAt)<0||Number(params.sentAt)>now+300000)throw new Error('平台原始发送时间无效');
  if(typeof params.key!=='string'||!params.key||params.key.length>160)throw new Error('渠道消息必须提供稳定幂等键');
  if(params.room===undefined&&(params.groupHistory!==undefined||params.groupHistoryEnd!==undefined||params.mentions!==undefined||params.replyTo!==undefined))throw new Error('群聊消息缺少所属会话');
  const group=params.room===undefined?null:groupInput(store,params);
  const rawSender=params.sender as {id?:string;nickname?:string}|undefined;
  let privateSender:{id:string;nickname?:string}|undefined;
  if(!group&&rawSender!==undefined){
    if(!rawSender||rawSender.id!==params.peerId||rawSender.nickname!==undefined&&(typeof rawSender.nickname!=='string'||rawSender.nickname.length>128||/[\x00-\x1f\x7f]/.test(rawSender.nickname)))throw new Error('私聊发送人须与绑定对方一致');
    privateSender={id:rawSender.id!,...(rawSender.nickname?{nickname:rawSender.nickname}:{})};
  }
  if(group&&(!Array.isArray(params.attachments??[])||(params.attachments as unknown[]|undefined)?.length))throw new Error('群消息不能引用私聊媒体库');
  let attachments:Record<string,unknown>[]|undefined;
  if(params.attachments!==undefined&&!group){
    if(!Array.isArray(params.attachments)||params.attachments.length>8)throw new Error('消息附件数量无效');
    const library=new MediaLibrary(store.dir);
    try{attachments=params.attachments.map(raw=>{
      if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(key=>!['kind','assetId'].includes(key))||raw.kind!=='image'||typeof raw.assetId!=='string')throw new Error('消息附件无效');
      const asset=library.getForCapture(raw.assetId,params.key as string);
      if(!asset||!library.capturedFor(asset.id,params.key as string))throw new Error('附件并非从此消息实际获取');
      return {kind:'image',assetId:asset.id,name:asset.title,mimeType:asset.mime,description:asset.description};
    });}finally{library.close();}
  }
  return {sentAt:Math.min(now,Number(params.sentAt)),body:{text:params.text,channel:'qq',platformSentAt:params.sentAt,...(privateSender?{sender:privateSender}:{}),...group,...(attachments?.length?{attachments}:{})}};
}
export function bindIncomingMedia(store:Store,body:Record<string,unknown>,eventId:string,sourceKey:string):void{
  if(!Array.isArray(body.attachments)||!body.attachments.length)return;
  const library=new MediaLibrary(store.dir);try{for(const attachment of body.attachments)library.bindSource(attachment.assetId,eventId,sourceKey);}finally{library.close();}
}
export function initializeChannelReceipts(store:Store):void{
  store.db.exec('CREATE TABLE IF NOT EXISTS channel_delivery_receipts(message_id INTEGER NOT NULL REFERENCES messages(id),channel TEXT NOT NULL,external_id TEXT NOT NULL,delivered_at INTEGER NOT NULL,PRIMARY KEY(message_id,channel))');
}
export function channelDelivered(store:Store,params:Record<string,unknown>,at:number):{recorded:number}{
  const binding=params.room===undefined?requireQqPrivate(store,params):requireChannel(store,params);
  if(!Array.isArray(params.messageIds)||!params.messageIds.length||params.messageIds.length>200||params.messageIds.some(id=>!Number.isSafeInteger(id)||Number(id)<1))throw new Error('平台投递回执的消息列表无效');
  if(typeof params.externalId!=='string'||!params.externalId||params.externalId.length>160||/[\x00-\x1f]/.test(params.externalId))throw new Error('平台投递必须有实际消息回执标识');
  const externalId=params.externalId;
  if(params.room!==undefined){
    const room=params.room as {kind?:unknown;id?:unknown}|null;
    if(!room||room.kind!=='group'||typeof room.id!=='string'||!/^\d{5,20}$/.test(room.id)||!/^[-]?\d{1,24}$/.test(externalId))throw new Error('群消息回执无效');
    return store.transaction(()=>recordQqGroupDelivery(store,room.id as string,params.messageIds as number[],externalId,at));
  }
  return store.transaction(()=>{
    initializeChannelReceipts(store);
    let recorded=0;
    for(const id of params.messageIds as number[]){
      if(id<=binding.cursor)throw new Error('此消息早于 QQ 私聊绑定');
      const message=store.db.prepare('SELECT direction FROM messages WHERE id=?').get(id) as {direction:string}|undefined;
      if(message?.direction!=='out')throw new Error('只能确认角色已保存的出信');
      const prior=store.db.prepare('SELECT external_id FROM channel_delivery_receipts WHERE message_id=? AND channel=?').get(id,'qq') as {external_id:string}|undefined;
      if(prior&&prior.external_id!==externalId)throw new Error('此消息已有不同平台回执，请核对是否发生重复投递');
      recorded+=Number(store.db.prepare('INSERT OR IGNORE INTO channel_delivery_receipts(message_id,channel,external_id,delivered_at) VALUES (?,?,?,?)').run(id,'qq',externalId,at).changes);
    }
    recordCommonGroundDelivery(store,params.messageIds as number[],at,'qq');return {recorded};
  });
}
export function channelDiagnostics(store:Store){
  const binding=channelBinding(store);if(!binding)return null;
  const table=store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_delivery_receipts'").get();
  const deliveries=table?store.db.prepare('SELECT message_id AS messageId,channel,external_id AS externalId,delivered_at AS deliveredAt FROM channel_delivery_receipts ORDER BY delivered_at DESC LIMIT 30').all():[];
  const review=store.get<QqProfileReview>('qq_profile_review_v1');
  // The worker also keeps its private execution state here. Only publish the admin-facing decisions.
  const profileReview=review?{status:review.status,updatedAt:review.updatedAt,note:review.note,fields:Object.fromEntries(
    (['avatar','nickname','signature'] as const).flatMap(key=>{
      const field=review.fields[key];
      const idea=review.intention?.[key];
      if(!field && !idea)return [];
      return [[key,{status:field?.status??'considering',reason:field?.reason,note:field?.note,value:field?.value,comparedWith:field?.comparedWith,
        ...(idea?{proposal:idea.proposal,basis:idea.basis}:{})}]];
    }))}:undefined;
  return {binding,deliveries,profileReview,availableTools:binding.peerId&&store.config.lifeEnabled!==false&&store.config.lifeEngine==='narrative'?MEDIA_TOOLS:[],note:'平台接收回执不代表对方已读'};
}
