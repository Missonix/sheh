import { channelEnvironment } from './channels/connection.ts';
import { existsSync, readdirSync, readFileSync, writeFileSync, renameSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { channelRoot, createQqChannel, loadQqChannel, setQqGroups, validateQqConfig, validateQqGroups, validateGroupPolicies, validateGroupInviters, ChannelStore, type QqChannelConfig } from './channels/channel-store.ts';
import { HttpOneBot } from './channels/onebot.ts';
import { runQqChannel } from './channels/qq.ts';
import { qqGroupCapability } from './qq-group-capability.ts';

const TOKEN_ENV='SSAI_CHANNEL_ACCESS_TOKEN';
export class ChannelSetupError extends Error {}
function privateJson(path:string,value:unknown):void {
  if(existsSync(path)&&lstatSync(path).isSymbolicLink())throw new Error('配置不能是符号链接');
  const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,path);
}
function secret(raw:unknown):string {
  if(raw===undefined||raw==='')return '';
  if(typeof raw!=='string'||raw.length>4096||/[\r\n]/.test(raw))throw new Error('访问令牌格式无效');return raw;
}
export { channelEnvironment } from './channels/connection.ts';

type Running={controller:AbortController;promise:Promise<void>;status?:object;error?:string};
/** Admin is a local service, independent of browser tabs. Enabled bridges resume on service restart. */
export class ChannelAdmin {
  private root:string;private running=new Map<string,Running>();private busy=false;private closing=false;
  constructor(dataRoot:string){this.root=dataRoot;}
  configs():QqChannelConfig[]{
    const dir=join(this.root,'channels');if(!existsSync(dir))return [];
    return readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()).flatMap(e=>{try{return [loadQqChannel(this.root,e.name)];}catch{return [];}});
  }
  list():object[] {return this.configs().map(c=>{
    const path=channelRoot(this.root,c.id),live=this.running.get(c.id);let status:object={};
    if(existsSync(join(path,'channel.sqlite'))){const store=new ChannelStore(path);try{status=store.status();}finally{store.close();}}
    return {...c,tokenEnv:undefined,hasToken:!!channelEnvironment(this.root,c.id)[c.tokenEnv??''],enabled:this.enabled(c.id),running:!!live&&!live.error,processError:live?.error??null,...status};
  });}
  private enabled(id:string):boolean {try{return JSON.parse(readFileSync(join(channelRoot(this.root,id),'service.json'),'utf8')).enabled===true;}catch{return false;}}
  restore():void {for(const c of this.configs())if(this.enabled(c.id))this.launch(c.id);}
  async probe(raw:Record<string,unknown>):Promise<{botId:string;nickname:string}> {
    const config=validateQqConfig({version:1,id:'probe',instanceId:'probe',botId:'10000',peerId:'10001',baseUrl:raw.baseUrl,pollMs:2000,tokenEnv:TOKEN_ENV});
    const token=secret(raw.accessToken);
    const result=await new HttpOneBot({...config,...(!token?{tokenEnv:undefined}:{})},{[TOKEN_ENV]:token}).call('get_login_info',{});
    const botId=String(result.user_id??'');if(!/^\d{5,20}$/.test(botId))throw new Error('QQ 尚未返回有效的登录账号');
    return {botId,nickname:typeof result.nickname==='string'?result.nickname.slice(0,80):'QQ 账号'};
  }
  async configure(raw:Record<string,unknown>):Promise<{id:string}> {
    return this.exclusive(async()=>{
      if(Object.keys(raw).some(k=>!['instanceId','botId','peerId','baseUrl','accessToken','groupIds','groupReplyPolicies','groupInviters'].includes(k)))throw new Error('QQ 配置包含未知字段');
      const id='qq-'+createHash('sha256').update(String(raw.instanceId)).digest('hex').slice(0,20),token=secret(raw.accessToken);
      const config=validateQqConfig({version:1,id,instanceId:raw.instanceId,botId:raw.botId,peerId:raw.peerId,baseUrl:raw.baseUrl,pollMs:2000,groupIds:raw.groupIds,groupReplyPolicies:raw.groupReplyPolicies,groupInviters:raw.groupInviters,...(token?{tokenEnv:TOKEN_ENV}:{})});
      const old=this.configs();
      if(old.some(c=>c.instanceId===config.instanceId))throw new ChannelSetupError('此角色已有 QQ 配置，请使用已有连接。');
      if(old.some(c=>c.botId===config.botId))throw new ChannelSetupError('这个 QQ 已用于其他角色，请使用独立账号。');
      const logged=await this.probe(raw);if(logged.botId!==config.botId)throw new ChannelSetupError('实际登录的 QQ 与填写的角色 QQ 不一致，未绑定。');
      const dbPath=join(this.root,'instances',config.instanceId,'state.sqlite');
      if(!existsSync(dbPath))throw new Error('角色不存在');
      const db=new DatabaseSync(dbPath,{readOnly:true});
      try{
        const row=db.prepare("SELECT value FROM meta WHERE key='config'").get() as {value:string}|undefined;
        if(!row||!qqGroupCapability(JSON.parse(row.value).clock).available)throw new ChannelSetupError('QQ 连接需要使用真实时间的角色。');
        if(db.prepare("SELECT 1 FROM meta WHERE key='channel_binding_v1'").get())throw new ChannelSetupError('角色已有渠道绑定，不能替换连接。');
        if(config.peerId&&db.prepare('SELECT 1 FROM messages LIMIT 1').get())throw new ChannelSetupError('已有聊天记录的角色可以直接接入群聊。首次绑定新的 QQ 私聊对象需要尚未开始聊天的角色。');
      }finally{db.close();}
      createQqChannel(this.root,config);
      if(token)privateJson(join(channelRoot(this.root,id),'credentials.json'),{accessToken:token});
      privateJson(join(channelRoot(this.root,id),'service.json'),{enabled:false});
      return {id};
    });
  }
  async joinedGroups(id:string):Promise<unknown> {
    const config=loadQqChannel(this.root,id);
    const api=new HttpOneBot(config,channelEnvironment(this.root,id));
    const account=await api.call('get_login_info',{});
    if(String(account.user_id)!==config.botId)throw new ChannelSetupError('当前登录的 QQ 与角色绑定不一致。');
    return api.call('get_group_list',{});
  }
  async updateGroups(id:string,ids:unknown,policies:unknown,inviters?:unknown):Promise<object>{
    return this.exclusive(async()=>{
      let groups:string[];
      try {
        groups=validateQqGroups(ids);
        validateGroupPolicies(policies,groups);
        validateGroupInviters(inviters,groups,loadQqChannel(this.root,id).botId);
      } catch {
        throw new ChannelSetupError('请检查群号、邀请人和发言方式。群号须为 5 至 20 位数字且不能重复。');
      }
      const config=setQqGroups(this.root,id,groups,policies,inviters);
      return {groupIds:config.groupIds??[],groupReplyPolicies:config.groupReplyPolicies??{},groupInviters:config.groupInviters??{}};
    });
  }
  private launch(id:string):void {
    if(this.closing||this.running.has(id))return;
    const controller=new AbortController(),entry:Running={controller,promise:Promise.resolve()};this.running.set(id,entry);
    entry.promise=runQqChannel(this.root,id,controller.signal,{env:channelEnvironment(this.root,id),onStatus:status=>{entry.status=status;}})
      .catch(()=>{entry.error='渠道进程未能启动，请检查是否已由另一进程运行。';});
  }
  async start(id:string):Promise<void>{await this.exclusive(async()=>{
    const config=loadQqChannel(this.root,id),env=channelEnvironment(this.root,id);
    const info=await new HttpOneBot(config,env).call('get_login_info',{});
    if(String(info.user_id)!==config.botId)throw new ChannelSetupError('当前登录 QQ 与已绑定账号不一致，未启动。');
    const prior=this.running.get(id);if(prior?.error){await prior.promise;this.running.delete(id);}
    privateJson(join(channelRoot(this.root,id),'service.json'),{enabled:true});this.launch(id);
  });}
  async stop(id:string):Promise<void>{await this.exclusive(async()=>{
    loadQqChannel(this.root,id);privateJson(join(channelRoot(this.root,id),'service.json'),{enabled:false});
    const live=this.running.get(id);live?.controller.abort();await live?.promise;this.running.delete(id);
  });}
  private async exclusive<T>(fn:()=>Promise<T>):Promise<T>{
    if(this.busy||this.closing)throw new Error('正在处理另一个渠道操作，请稍后重试');this.busy=true;try{return await fn();}finally{this.busy=false;}
  }
  async close():Promise<void>{this.closing=true;for(const run of this.running.values())run.controller.abort();await Promise.all([...this.running.values()].map(r=>r.promise));this.running.clear();}
}
