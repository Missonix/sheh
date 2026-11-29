import { validateQqConfig,type QqChannelConfig,type QqGroupInput } from './channel-store.ts';
import { createHash } from 'node:crypto';
import { posix,win32 } from 'node:path';
export interface QqSegment {type:string;data:Record<string,unknown>}
export interface QqMessage {message_id:string;user_id:string;time:number;message:QqSegment[];group?:QqGroupInput;sender?:{id:string;nickname?:string};skipIdentity?:true}
const displayName=(v:unknown)=>typeof v==='string'?v.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,128):'';
/** OneBot accepts decimal strings. After JSON parsing, an unsafe numeric ID has already lost its identity. */
export function exactOneBotId(value:unknown):string{
  return typeof value==='string'?value:typeof value==='number'&&Number.isSafeInteger(value)?String(value):'';
}
const unsafeNumber=(value:unknown)=>typeof value==='number'&&!Number.isSafeInteger(value);
export interface OneBot {
  call(action:string,params:Record<string,unknown>):Promise<Record<string,unknown>>;
  submitOwnAvatar?(botId:string,bytes:Buffer,beforeSubmit:()=>void):Promise<void>;
}
export class OneBotError extends Error {
  definite:boolean;
  readonly reason?:'unsupported_action'|'avatar_rejected_1004022'|'avatar_rejected';
  constructor(definite:boolean,message:string,reason?:OneBotError['reason']){super(message);this.definite=definite;this.reason=reason;}
}

/** An adapter can report failure after NTQQ wrote a local message. Retry only
 * explicit pre-dispatch refusals; an upstream timeout does not prove non-delivery. */
function sendRejection(value:Record<string,unknown>):OneBotError {
  const refusal=/^(?:Error: )?(?:对方不是你的好友|非好友无法发送|需要先添加好友|尚未添加好友|not (?:a |your )?friend|未知操作|不支持的操作)[。.!！]?$/i;
  if(value.status==='failed' && ([1400,1401,1403,1404].includes(Number(value.retcode)) ||
    [value.message,value.wording].some(detail=>typeof detail==='string' && refusal.test(detail.trim())))){
    return new OneBotError(true,'QQ 未受理这条消息，请检查好友关系、发送权限或参数');
  }
  return new OneBotError(false,'QQ 未给出可核实的发送回执，请核对会话后处理');
}

async function checkAvatarAccount(onebot:OneBot,botId:string):Promise<void>{
  const login=await onebot.call('get_login_info',{});
  if(exactOneBotId(login.user_id)!==botId)throw new OneBotError(true,'当前登录 QQ 与角色绑定不一致，头像未提交');
}

/** The input comes from a selected local asset, never a filename supplied by the role. */
export async function submitOwnQqAvatar(onebot:OneBot,botId:string,bytes:Buffer,beforeSubmit:()=>void):Promise<void>{
  if(onebot.submitOwnAvatar){await onebot.submitOwnAvatar(botId,bytes,beforeSubmit);return;}
  await checkAvatarAccount(onebot,botId);
  beforeSubmit();
  await onebot.call('set_qq_avatar',{file:'base64://'+bytes.toString('base64')});
}

function namedTempPath(value:unknown,name:string):value is string{
  if(typeof value!=='string'||value.length>2048||/[\x00-\x1f\x7f]/.test(value))return false;
  const windows=/^[A-Za-z]:\\/.test(value);
  const path=windows?win32:posix;
  return path.isAbsolute(value) && !value.startsWith('//') && !value.startsWith('\\\\')
    && path.normalize(value)===value && path.basename(value)===name
    && path.basename(path.dirname(value)).toLowerCase()==='temp';
}
export class HttpOneBot implements OneBot {
  private config:QqChannelConfig;private env:NodeJS.ProcessEnv;private enabledGroups:()=>string[];
  constructor(config:QqChannelConfig,env:NodeJS.ProcessEnv=process.env,enabledGroups?:()=>string[]){this.config=validateQqConfig(config);this.env=env;this.enabledGroups=enabledGroups??(()=>this.config.groupIds??[]);}
  async submitOwnAvatar(botId:string,bytes:Buffer,beforeSubmit:()=>void):Promise<void>{
    if(botId!==this.config.botId)throw new OneBotError(true,'头像操作与已绑定账号不符');
    if(!Buffer.isBuffer(bytes)||bytes.length<4||bytes.length>4*1024*1024||bytes.readUInt16BE(0)!==0xffd8||bytes.readUInt16BE(bytes.length-2)!==0xffd9)
      throw new OneBotError(true,'选中的头像不是可提交的 JPEG');
    await checkAvatarAccount(this,botId);
    const base64=bytes.toString('base64');
    const name='sheh-avatar-'+createHash('sha256').update(botId).update(':').update(bytes).digest('hex')+'.jpg';
    let file:string;
    try{
      // NapCat's download_file preserves name for a base64 payload; a direct
      // base64 avatar is passed to the QQ kernel as an extensionless UUID.
      const stage=await this.post('download_file',{name,base64});
      if(!namedTempPath(stage.file,name))throw new Error();
      file=stage.file;
    }catch(error){
      if(error instanceof OneBotError&&error.reason==='unsupported_action')file='base64://'+base64;
      else throw new OneBotError(true,'OneBot 未确认暂存的 JPEG 路径，头像尚未提交。');
    }
    await checkAvatarAccount(this,botId);
    beforeSubmit();
    await this.post('set_qq_avatar',{file});
  }
  async call(action:string,params:Record<string,unknown>):Promise<Record<string,unknown>>{
    if(!['get_status','get_login_info','get_friend_msg_history','get_group_msg_history','get_group_list','send_private_msg','send_group_msg','get_image','get_record','set_qq_avatar','get_stranger_info','set_self_longnick','set_qq_profile'].includes(action))throw new Error('OneBot 操作未授权');
    if(action==='get_stranger_info' && (exactOneBotId(params.user_id)!==this.config.botId || Object.keys(params).some(k=>k!=='user_id' && k!=='no_cache')))throw new OneBotError(true,'只能读取角色自己的 QQ 资料');
    if(action==='set_qq_profile' && (typeof params.nickname!=='string' || Object.keys(params).some(k=>k!=='nickname' && k!=='personal_note')))throw new OneBotError(true,'只支持修改自己账号的昵称或签名');
    if(action==='set_self_longnick' && (typeof params.longNick!=='string' || Object.keys(params).length!==1))throw new OneBotError(true,'签名修改参数无效');
    if((action==='get_friend_msg_history'||action==='send_private_msg')&&(!this.config.peerId||exactOneBotId(params.user_id)!==this.config.peerId))throw new OneBotError(true,'目标 QQ 与绑定的私聊对象不符');
    if((action==='get_group_msg_history'||action==='send_group_msg')&&!this.enabledGroups().includes(exactOneBotId(params.group_id)))throw new OneBotError(true,'目标 QQ 群聊尚未启用');
    if(action==='set_qq_avatar'&&(typeof params.file!=='string'||!params.file.startsWith('base64://')||Object.keys(params).length!==1))
      throw new OneBotError(true,'头像只能来自已选取的图片');
    return this.post(action,params);
  }
  private async post(action:string,params:Record<string,unknown>):Promise<Record<string,unknown>>{
    const token=this.config.tokenEnv?this.env[this.config.tokenEnv]:undefined;
    if(this.config.tokenEnv&&!token)throw new OneBotError(true,'OneBot 凭证环境变量尚未设置');
    let response:Response;
    try{response=await fetch(`${this.config.baseUrl}/${action}`,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(params),redirect:'error',signal:AbortSignal.timeout(15000)});}
    catch{throw new OneBotError(false,action.startsWith('get_')?'无法读取 QQ 接口，请检查角色 QQ 是否在线':'OneBot 请求未确认；操作可能已执行');}
    // A proxy/server response cannot prove a send was not performed.
    if(!response.ok)throw new OneBotError(false,`OneBot HTTP ${response.status}，操作结果待核对`);
    let value:Record<string,unknown>;
    try{const reader=response.body?.getReader();if(!reader)throw new Error();let size=0;const chunks:Uint8Array[]=[];for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>4*1024*1024){await reader.cancel();throw new Error();}chunks.push(value);}value=JSON.parse(Buffer.concat(chunks).toString('utf8'));}
    catch{throw new OneBotError(false,'OneBot 响应无效，操作结果待核对');}
    if(value.status!=='ok'||value.retcode!==0){
      if(action==='send_private_msg'||action==='send_group_msg')throw sendRejection(value);
      if(action==='download_file'&&value.status==='failed'&&value.retcode===1404)
        throw new OneBotError(true,'OneBot 未实现图片暂存接口','unsupported_action');
      if(action==='set_qq_avatar'&&value.status==='failed'){
        // NapCat may echo the entire image, and only fixed signals should escape here.
        const known=[value.message,value.wording].some(v=>typeof v==='string'&&(/设置失败[,，]\s*文件可能不是图片格式/.test(v)||/\b1004022\b/.test(v)));
        throw new OneBotError(true,known?'QQ 内核拒绝头像（1004022）。':'QQ 拒绝了这次头像设置。',known?'avatar_rejected_1004022':'avatar_rejected');
      }
      throw new OneBotError(value.status==='failed','OneBot 未确认操作成功');
    }
    // These mutation endpoints may acknowledge with data:null; profile text is also read back.
    if(['set_qq_avatar','set_self_longnick','set_qq_profile'].includes(action)&&value.data===null)return {};
    if(action==='get_group_list'){
      if(!Array.isArray(value.data))throw new OneBotError(false,'QQ 返回群列表格式无效');
      const groups=value.data.map(group=>{
        const groupId=exactOneBotId(group?.group_id);
        if(!/^\d{5,20}$/.test(groupId))throw new OneBotError(false,'QQ 返回的群号无效');
        return {groupId,name:displayName(group.group_name)};
      });
      return {groups};
    }
    if(!value.data||typeof value.data!=='object'||Array.isArray(value.data))throw new OneBotError(false,'OneBot 返回内容无效');
    const data=value.data as Record<string,unknown>;
    if(action==='set_qq_avatar' && data.result!==undefined && data.result!==0 && data.result!=='0'){
      if(String(data.result)==='1004022')throw new OneBotError(true,'QQ 内核拒绝头像（1004022）。','avatar_rejected_1004022');
      if(Number.isSafeInteger(data.result) || typeof data.result==='string' && /^-?[1-9]\d*$/.test(data.result)) throw new OneBotError(true,'QQ 拒绝了这次头像设置');
      throw new OneBotError(false,'QQ 头像回执格式无效，更新结果待核对');
    }
    if(action==='get_login_info'){
      const account=exactOneBotId(data.user_id);
      if(!/^\d{5,20}$/.test(account))throw new OneBotError(false,'QQ 未提供可精确验证的登录账号');
      return {...data,user_id:account};
    }
    return data;
  }
}
export function parseHistory(data:Record<string,unknown>,config:QqChannelConfig,groupId?:string):QqMessage[]{
  if(!groupId&&!config.peerId)throw new Error('此渠道未启用私聊');
  if(!Array.isArray(data.messages)||data.messages.length>100)throw new Error('QQ 历史格式或数量无效');
  const seen=new Set<string>();
  const rows:QqMessage[]=data.messages.map(raw=>{
    if(!raw||typeof raw!=='object')throw new Error('QQ 历史消息无效');const v=raw as Record<string,unknown>;
    const sender=v.sender&&typeof v.sender==='object'?v.sender as Record<string,unknown>:{};
    const message_id=exactOneBotId(v.message_id),user_id=exactOneBotId(v.user_id??sender.user_id),time=Number(v.time);
    if(!/^-?\d{1,24}$/.test(message_id)||!Number.isSafeInteger(time)||time<1||time*1000>Date.now()+60000||seen.has(message_id))throw new Error('QQ 消息标识或时间无效');
    if(v.self_id!==undefined&&exactOneBotId(v.self_id)!==config.botId)throw new Error('QQ 历史属于其他登录账号');
    if(groupId){
      if(!config.groupIds?.includes(groupId)||exactOneBotId(v.group_id)!==groupId||v.message_type&&v.message_type!=='group')throw new Error('QQ 历史不属于已启用的群聊');
      if(v.sub_type==='anonymous'||(v.anonymous!=null&&v.anonymous!==false)||unsafeNumber(v.user_id)||unsafeNumber(sender.user_id)){
        // Keep only the cursor. Anonymous accounts can be shared; neither the content nor an alias may reach a person record.
        seen.add(message_id);
        return {message_id,time,user_id:'',message:[],skipIdentity:true as const};
      }
      if(!/^\d{5,20}$/.test(user_id))throw new Error('QQ群消息的发送者无效');
    }else if(v.message_type&&v.message_type!=='private'||v.group_id||![config.peerId,config.botId].includes(user_id))throw new Error('QQ 历史不属于已绑定私聊');
    if(sender.user_id!==undefined&&exactOneBotId(sender.user_id)!==user_id)throw new Error('QQ 消息的发送者身份不一致');
    if(!Array.isArray(v.message)||v.message.length>100)throw new Error('QQ 须返回消息段数组，未将 CQ 代码当作普通文本');
    seen.add(message_id);
    const message=v.message.map(raw=>{if(!raw||typeof raw!=='object')throw new Error('QQ 消息段无效');const s=raw as Record<string,unknown>;if(typeof s.type!=='string'||!s.data||typeof s.data!=='object'||Array.isArray(s.data))throw new Error('QQ 消息段无效');return {type:s.type,data:s.data as Record<string,unknown>};});
    const nickname=displayName(sender.nickname);
    if(!groupId)return {message_id,user_id,time,message,...(nickname?{sender:{id:user_id,nickname}}:{})};
    const mentions=new Set<string>();
    let replyTo:QqGroupInput['replyTo'];
    for(const segment of message){
      if(segment.type==='at'){
        if(unsafeNumber(segment.data.qq))continue;
        const target=exactOneBotId(segment.data.qq);
        if(target!=='all'&&!/^\d{5,20}$/.test(target))throw new Error('群消息的提及对象无效');
        mentions.add(target);
      }
      if(segment.type==='reply'){
        if(unsafeNumber(segment.data.id))continue;
        const id=exactOneBotId(segment.data.id);
        if(replyTo||!/^-?\d{1,24}$/.test(id))throw new Error('群消息的引用标识无效');
        replyTo={messageId:id};
      }
    }
    const card=displayName(sender.card);
    return {message_id,user_id,time,message,group:{room:{kind:'group' as const,id:groupId},sender:{id:user_id,...(nickname?{nickname}:{}),...(card?{card}:{})},mentions:[...mentions],...(replyTo?{replyTo}:{})}};
  });
  const senders=new Map(rows.filter(row=>!row.skipIdentity).map(row=>[row.message_id,row.user_id]));
  for(const row of rows){const reply=row.group?.replyTo,sender=reply&&senders.get(reply.messageId);if(reply&&sender)reply.senderId=sender;}
  return rows.sort((a,b)=>a.time-b.time);
}
