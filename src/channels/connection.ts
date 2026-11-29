import { existsSync,lstatSync,readFileSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelBinding } from '../channel-runtime.ts';
import { channelRoot,loadQqChannel,type QqChannelConfig } from './channel-store.ts';
import { HttpOneBot } from './onebot.ts';

export function channelEnvironment(dataRoot:string,id:string):NodeJS.ProcessEnv{
  const file=join(channelRoot(dataRoot,id),'credentials.json');
  if(!existsSync(file))return {...process.env};
  const st=lstatSync(file);if(st.isSymbolicLink()||!st.isFile()||st.size>8192)throw new Error('渠道凭证文件无效');
  const token=JSON.parse(readFileSync(file,'utf8')).accessToken;
  if(typeof token!=='string'||token.length>4096||/[\r\n]/.test(token))throw new Error('渠道凭证格式无效');
  return {...process.env,SSAI_CHANNEL_ACCESS_TOKEN:token};
}
export function instanceQqConnection(dataRoot:string,instanceId:string,binding:ChannelBinding):{config:QqChannelConfig;onebot:HttpOneBot}{
  const dir=join(dataRoot,'channels');
  const matches=existsSync(dir)?readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory()).flatMap(entry=>{
    try{const config=loadQqChannel(dataRoot,entry.name);return config.instanceId===instanceId?[config]:[];}catch{return [];}
  }):[];
  if(matches.length!==1)throw new Error('未找到此角色唯一的 QQ 连接');
  const config=matches[0]!;
  if(config.botId!==binding.botId||config.peerId!==binding.peerId)throw new Error('QQ 账号与角色绑定不一致');
  const service=join(channelRoot(dataRoot,config.id),'service.json');
  if(!existsSync(service)||lstatSync(service).isSymbolicLink()||lstatSync(service).size>8192||JSON.parse(readFileSync(service,'utf8')).enabled!==true)throw new Error('QQ 连接尚未启用');
  return {config,onebot:new HttpOneBot(config,channelEnvironment(dataRoot,config.id))};
}
