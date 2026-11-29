import {join,resolve} from 'node:path';
import {MediaLibrary} from '../media-library.ts';
import { request } from '../client.ts';
import { acquireRuntimeLock } from '../server.ts';
import type { Message } from '../types.ts';
import { ChannelStore,channelRoot,inboundKey,roomKey,loadQqChannel,type QqChannelConfig,type InboundRecord,validateAttachments } from './channel-store.ts';
import { exactOneBotId,HttpOneBot,OneBotError,parseHistory,type QqMessage,type OneBot } from './onebot.ts';
import { normalizeQqInput,ModelMediaPerceiver,type MediaPerceiver } from './media.ts';
export type ChannelRpc=(method:string,params:Record<string,unknown>)=>Promise<unknown>;
type RoutedMessage = Message;
interface HistoryPage { messages:QqMessage[]; requestedAt:number }
const fixedBinding=(c:QqChannelConfig)=>JSON.stringify([c.id,c.instanceId,c.botId,c.peerId,c.baseUrl,c.tokenEnv??null,c.pollMs]);

export class QqBridge {
  readonly config:QqChannelConfig;readonly store:ChannelStore;
  private rpc:ChannelRpc;private onebot:OneBot;private media?:MediaPerceiver;private library?:MediaLibrary;private busy=false;
  private bindingVerified=false;
  private loadConfig:()=>QqChannelConfig;
  constructor(config:QqChannelConfig,store:ChannelStore,deps:{rpc:ChannelRpc;onebot:OneBot;media?:MediaPerceiver;library?:MediaLibrary;loadConfig?:()=>QqChannelConfig}){
    this.config=config;this.store=store;this.rpc=deps.rpc;this.onebot=deps.onebot;this.media=deps.media;this.library=deps.library;
    this.loadConfig=()=>{
      const latest=deps.loadConfig?.()??config;
      if(fixedBinding(latest)!==fixedBinding(config))throw new Error('渠道绑定已变化，不能继承旧水位');
      return latest;
    };
    const old=store.get<QqChannelConfig>('binding');
    if(old&&fixedBinding(old)!==fixedBinding(config))throw new Error('渠道绑定已存在，不能替换账号或角色后继承旧水位');
    if(!old)store.set('binding',config);
    store.recover(Boolean(config.peerId));
  }
  private identity(){return {id:this.config.instanceId,channel:'qq',botId:this.config.botId,...(this.config.peerId?{peerId:this.config.peerId}:{})};}
  private async validateLogin():Promise<void>{
    const info=await this.onebot.call('get_login_info',{});
    if(exactOneBotId(info.user_id)!==this.config.botId)throw new Error('QQ 登录账号与绑定不一致，未收取或发送消息');
  }
  private async history(groupId?:string,count=100):Promise<HistoryPage>{
    const requestedAt=Math.floor(Date.now()/1000);
    const result=groupId?await this.onebot.call('get_group_msg_history',{group_id:groupId,count}):
      await this.onebot.call('get_friend_msg_history',{user_id:this.config.peerId,count:100});
    return {requestedAt,messages:parseHistory(result,this.loadConfig(),groupId)};
  }
  private async inbox(after:number,groupId?:string):Promise<{messages:RoutedMessage[];cursor:number}>{
    const params={...this.identity(),after,...(groupId?{room:{kind:'group',id:groupId}}:{})};
    const r=await this.rpc('inbox',params) as {messages:RoutedMessage[];cursor:number};
    if(!r||!Array.isArray(r.messages)||!Number.isSafeInteger(r.cursor)||r.cursor<after||r.messages.length>200)throw new Error('角色收件箱响应无效');
    let previous=after;
    for(const m of r.messages){
      if(!Number.isSafeInteger(m.id)||m.id<=previous||m.id>r.cursor||!['in','out'].includes(m.direction)||typeof m.text!=='string')throw new Error('角色消息顺序或内容无效');
      if(groupId?m.room?.kind!=='group'||m.room.id!==groupId:m.room!==undefined)throw new Error('出站消息与目的会话不符');
      if(validateAttachments(m.attachments).length&&groupId)throw new Error('群聊不能发送私聊媒体库附件');
      if(m.replyTo&&(!groupId||!/^[-]?\d{1,24}$/.test(m.replyTo.messageId)))throw new Error('群回复引用标识无效');
      previous=m.id;
    }
    return r;
  }
  private async pollRoom(groupId:string|undefined,initialCursor:number|undefined,signal?:AbortSignal,firstPage?:HistoryPage):Promise<void>{
    if(!groupId&&!this.config.peerId)throw new Error('此渠道未启用私聊');
    const key=(name:string)=>roomKey(groupId,name);
    const epoch=groupId?this.store.get<number>('groupEpoch:'+groupId):undefined;
    const current=()=>!signal?.aborted&&(!groupId||this.loadConfig().groupIds?.includes(groupId)&&epoch===this.store.get<number>('groupEpoch:'+groupId));
    if(!current())return;
    const initializing=!this.store.get(key('initialized'));
    const seedHistory=!!groupId&&initializing&&this.store.get('everEnabled:'+groupId)!==true;
    const page=firstPage??await this.history(groupId,initializing&&groupId?(seedHistory?30:1):100),history=page.messages;
    if(!current())return;
    const anchor=this.store.get<string|null>(key('historyAnchor')),seen=new Set(this.store.get<string[]>(key('historySeen'))??[]),start=this.store.get<number>(key('historyStartAt'))??0;
    const anchorIndex=anchor?history.findIndex(m=>m.message_id===anchor):-1;
    if(initializing&&(initialCursor===undefined||!Number.isSafeInteger(initialCursor)||initialCursor<0))throw new Error('角色运行端未确认会话水位');
    if(!initializing&&(anchor&&anchorIndex<0||!anchor&&history.length===100))throw new Error('history_gap：QQ 历史未覆盖上次水位，未跳过消息；请核对历史缺口');
    let candidates=seedHistory?history.slice(-30):initializing?[]:history.slice(anchorIndex+1);
    const waitingSince=initializing&&!groupId?this.store.get<number>('privateHistoryWaitingSince'):undefined;
    if(typeof waitingSince==='number'){
      // The account was bound while private history was unavailable. QQ only supplies seconds;
      // exclude that boundary second and earlier history, and keep the first later greeting.
      if(history.length===100&&history[0]!.time*1000>waitingSince)throw new Error('history_gap：首次获取的私聊历史未覆盖账号绑定时间，未跳过消息');
      candidates=history.filter(message=>message.time*1000>waitingSince);
    }
    const pending:InboundRecord[]=[];
    for(const m of candidates){
      if(m.skipIdentity)continue;
      if(!seedHistory&&(seen.has(m.message_id)||!anchor&&m.time<start||m.user_id===this.config.botId))continue;
      if(seedHistory&&m.message.every(s=>s.type==='text'&&!String(s.data.text??'').trim()))continue;
      const messageKey=inboundKey(this.config,m.message_id,groupId),sentAt=m.time*1000;
      const reply=m.group?.replyTo;
      if(groupId&&reply&&!reply.senderId){const sender=this.store.groupReplySender(groupId,reply.messageId,this.config.botId);if(sender)reply.senderId=sender;}
      const normalized=await normalizeQqInput(m,groupId?undefined:this.media,{sourceKey:messageKey,capturedAt:sentAt});
      if(!current())return;
      pending.push({key:messageKey,platformId:m.message_id,...normalized,sentAt,status:'pending',...(m.group?{group:{...m.group,...(seedHistory?{groupHistory:true as const}:{})}}:{}),...(m.sender?{sender:m.sender}:{})});
    }
    if(seedHistory&&pending.length)pending.at(-1)!.group!.groupHistoryEnd=true;
    this.store.transaction(()=>{
      for(const m of pending)this.store.putInbound(m);
      this.store.set(key('historySeen'),history.map(m=>m.message_id));this.store.set(key('historyAnchor'),history.at(-1)?.message_id??anchor??null);
      if(initializing){
        this.store.set(key('outboxCursor'),initialCursor);this.store.set(key('historyStartAt'),page.requestedAt);this.store.set(key('initialized'),true);
        if(typeof waitingSince==='number')this.store.set('privateHistoryWaitingSince',null);
        if(groupId)this.store.set('everEnabled:'+groupId,true);
        if(seedHistory)this.store.set('groupHistoryCount:'+groupId,pending.length);
      }
    });
    for(const input of this.store.pendingInbound(groupId)){
      if(!current())return;
      const result=await this.rpc('channel_receive',{...this.identity(),text:input.text,key:input.key,sentAt:input.sentAt,attachments:input.attachments??[],
        ...(input.sender?{sender:input.sender}:{}),...(input.group?{...input.group,platformId:input.platformId}:{})}) as {eventId:string};
      if(!result||typeof result.eventId!=='string'||!result.eventId)throw new Error('角色运行端未确认收信');
      this.store.acceptInbound(input.key,result.eventId);
    }
    if(!current())return;
    const inbox=await this.inbox(this.store.get<number>(key('outboxCursor'))??0,groupId);
    if(!current())return;
    this.store.transaction(()=>{
      for(const m of inbox.messages)if(m.direction==='out')this.store.putOutbound(m.id,m.text,m.attachments,groupId,m.replyTo?.messageId);
      this.store.set(key('outboxCursor'),inbox.cursor);
    });
    for(let i=0;i<100;i++){
      if(!current())return;
      const next=this.store.nextOutbound(groupId);if(!next)break;
      if(next.status==='unknown')throw new Error('outbound_unknown：此会话有一条平台发送结果未知，已暂停该会话后续发送；请核对后恢复');
      if(next.status==='queued'){
        const retryAt=this.store.retryTime(next.messageId,groupId);
        if(retryAt!==undefined && retryAt>Date.now())break;
        const message:Record<string,unknown>[]=[];
        if(next.replyId){
          if(!groupId||!this.store.db.prepare("SELECT 1 FROM inbound WHERE json_extract(group_context,'$.room.id')=? AND platform_id=? AND status='accepted'").get(groupId,next.replyId))throw new Error('群回复引用不属于此群已接收的消息');
          message.push({type:'reply',data:{id:next.replyId}});
        }
        if(next.text)message.push({type:'text',data:{text:next.text}});
        for(const attachment of next.attachments??[]){
          if(groupId||!this.library)throw new Error('会话媒体库不可用，图片未发送');
          const bytes=this.library.readBytes(attachment.assetId);message.push({type:'image',data:{file:'base64://'+bytes.toString('base64')}});
        }
        if(!next.text&&!next.attachments?.length)throw new Error('角色消息没有可发送内容');
        await this.validateLogin();
        if(!current()||!this.store.claimOutbound(next.messageId,groupId))return;
        try{
          const result=groupId?await this.onebot.call('send_group_msg',{group_id:groupId,message,auto_escape:true}):
            await this.onebot.call('send_private_msg',{user_id:this.config.peerId,message,auto_escape:true});
          const id=exactOneBotId(result.message_id);if(!/^-?\d{1,24}$/.test(id))throw new OneBotError(false,'QQ 未返回有效消息 ID');
          this.store.setOutbound(next.messageId,'sent',id,undefined,groupId);
        }catch(error){
          const definite=error instanceof OneBotError&&error.definite;
          if(definite)this.store.deferRejectedSend(next.messageId,groupId);
          else this.store.setOutbound(next.messageId,'unknown',undefined,'QQ 发送结果未知，未自动重发',groupId);
          throw new Error(definite?'QQ 明确拒绝发送':'QQ 发送结果未知，需核对');
        }
      }
      const sent=this.store.nextOutbound(groupId);
      if(!sent?.platformId)throw new Error('缺少实际平台回执，未确认投递');
      await this.rpc('channel_delivered',{...this.identity(),messageIds:[next.messageId],externalId:sent.platformId,...(groupId?{room:{kind:'group',id:groupId}}:{})});
      this.store.setOutbound(next.messageId,'acknowledged',undefined,undefined,groupId);
    }
    this.store.set(key('lastError'),null);this.store.set(key('lastPollAt'),Date.now());
  }
  async tick(signal?:AbortSignal):Promise<void>{
    if(this.busy||signal?.aborted)return;this.busy=true;
    try{
      await this.validateLogin();
      if(signal?.aborted)return;
      const revision=this.store.get<number>('groupConfigRevision')??0;
      const config=this.loadConfig(),groups=config.groupIds??[],policies=config.groupReplyPolicies??{},inviters=config.groupInviters??{},previous=this.store.get<string[]>('syncedGroups')??[];
      const initializing=config.peerId&&!this.store.get('initialized');
      let firstPage:HistoryPage|undefined,firstError:unknown;
      const firstReadAt=Date.now();
      if(initializing){try{firstPage=await this.history();}catch(error){firstError=error;}}
      if(!this.bindingVerified||this.store.get('needsBind')||JSON.stringify(groups)!==JSON.stringify(previous)||JSON.stringify(policies)!==JSON.stringify(this.store.get('syncedPolicies')??{})||JSON.stringify(inviters)!==JSON.stringify(this.store.get('syncedInviters')??{})){
        this.store.transaction(()=>{for(const group of previous)if(!groups.includes(group)&&!(this.store.get<string[]>('revokedGroups')??[]).includes(group))this.store.resetGroup(group);});
        const revoked=this.store.get<string[]>('revokedGroups')??[];
        if(revoked.some(id=>groups.includes(id)))await this.rpc('channel_bind',{...this.identity(),groupIds:groups.filter(id=>!revoked.includes(id))});
        const binding=await this.rpc('channel_bind',{...this.identity(),groupIds:groups,groupReplyPolicies:policies,groupInviters:inviters}) as {cursor:number;boundAt?:number;groupCursors?:Record<string,number>};
        if(!binding||config.peerId&&(!Number.isSafeInteger(binding.cursor)||binding.cursor<0)||groups.some(id=>!Number.isSafeInteger(binding.groupCursors?.[id])||binding.groupCursors![id]<0))throw new Error('角色运行端未确认渠道绑定及会话水位');
        const synced=this.store.transaction(()=>{
          if((this.store.get<number>('groupConfigRevision')??0)!==revision)return false;
          if(config.peerId)this.store.set('initialPrivateCursor',binding.cursor);
          if(initializing&&firstError&&this.store.get('privateHistoryWaitingSince')==null){
            // An older binding may have never read private history. Do not import
            // everything since that account was created when it comes online now.
            this.store.set('privateHistoryWaitingSince',Math.max(firstReadAt,binding.boundAt??firstReadAt));
          }
          this.store.set('accountInitialized',true);this.store.set('initialGroupCursors',binding.groupCursors??{});
          this.store.set('syncedGroups',groups);this.store.set('syncedPolicies',policies);this.store.set('syncedInviters',inviters);this.store.set('revokedGroups',[]);this.store.set('needsBind',false);
          return true;
        });
        if(!synced)return;
        this.bindingVerified=true;
      }
      for(const room of config.peerId?[undefined,...groups]:groups){
        if(signal?.aborted||(this.store.get<number>('groupConfigRevision')??0)!==revision)break;
        if(!room&&firstError)continue;
        try{
          const cursor=room?this.store.get<Record<string,number>>('initialGroupCursors')?.[room]:this.store.get<number>('initialPrivateCursor');
          await this.pollRoom(room,cursor,signal,room?undefined:firstPage);
        }catch(error){
          this.store.set(roomKey(room,'lastError'),error instanceof Error?error.message.slice(0,250):'会话处理失败');
          firstError??=error;
        }
      }
      if(firstError)throw firstError;
      if(!config.peerId&&!signal?.aborted){this.store.set('lastError',null);this.store.set('lastPollAt',Date.now());}
    }catch(error){this.store.set('lastError',error instanceof Error?error.message.slice(0,250):'渠道操作失败');throw error;}
    finally{this.busy=false;}
  }
}
export async function runQqChannel(dataRoot:string,id:string,signal:AbortSignal,options:{onStatus?:(value:object)=>void;env?:NodeJS.ProcessEnv}={}):Promise<void>{
  const config=loadQqChannel(dataRoot,id),root=channelRoot(dataRoot,id),release=await acquireRuntimeLock(root);
  let store:ChannelStore|undefined,library:MediaLibrary|undefined;
  try{
    const env=options.env??process.env;
    const loadConfig=()=>loadQqChannel(dataRoot,id);
    store=new ChannelStore(root);
    if(config.peerId)library=new MediaLibrary(join(resolve(dataRoot),'instances',config.instanceId));
    const bridge=new QqBridge(config,store,{rpc:(method,params)=>request(dataRoot,method,params),onebot:new HttpOneBot(config,env,()=>loadConfig().groupIds??[]),loadConfig,media:library?new ModelMediaPerceiver(root,env,library):undefined,library});
    while(!signal.aborted){try{await bridge.tick(signal);}catch{/* Durable diagnostics retain the error without dumping message bodies or tokens. */}options.onStatus?.(store.status());
      await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,config.pollMs);signal.addEventListener('abort',done,{once:true});if(signal.aborted)done();});}
  }finally{store?.close();library?.close();await release();}
}
