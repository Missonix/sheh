#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createQqChannel,loadQqChannel,ChannelStore,channelRoot,setQqGroups,validateQqGroups } from '../src/channels/channel-store.ts';
import { runQqChannel } from '../src/channels/qq.ts';
import { channelEnvironment } from '../src/channel-admin.ts';
import { acquireRuntimeLock } from '../src/server.ts';
const HELP=`QQ 私聊与群聊渠道
configure --id <渠道ID> --instance <角色ID> --bot <角色QQ> [--peer <私聊对象QQ>] --url http://127.0.0.1:3000 [--token-env SSAI_QQ_TOKEN]
status --id <渠道ID>
groups --id <渠道ID> --groups <逗号分隔的群号或 none> [--mentions-only <群号或 none>] [--inviters <群号=已知邀请人账号，多项用逗号分隔，清空用 none>]
run --id <渠道ID>                    前台运行；Ctrl+C 停止，持久保存队列
resolve --id <渠道ID> [--group <群号>] --message <角色消息ID> --delivered <QQ消息ID>
resolve --id <渠道ID> [--group <群号>] --message <角色消息ID> --not-sent
  只有人工核对QQ历史后才使用 resolve；--not-sent 将允许重新发送。
全局：--data <目录>（默认项目 .ssai）；--poll-ms 2000（configure）
凭证请通过本机环境变量或项目 .env 配置，不写进命令参数。
省略 --peer 即为仅群聊，可先保存角色账号，再用 groups 选择参与的群。
首次启用群聊读取最近最多 30 条可见历史用于认识成员；这些历史不会生成旧消息的回复。重新启用会话忽略停用期间的消息。
图片和表情原件保存在角色私有媒体库；视觉/ASR 模型需另行配置，未配置时不会假装看懂或听懂。`;
export async function main(args=process.argv.slice(2)):Promise<void>{
  const command=args.shift(),flags:Record<string,string|boolean>={};
  for(let i=0;i<args.length;i++){const arg=args[i];if(arg==='--help'||arg==='--not-sent'){flags[arg.slice(2)]=true;continue;}if(!arg.startsWith('--')||!['id','instance','bot','peer','url','token-env','data','poll-ms','message','delivered','groups','group','mentions-only','inviters'].includes(arg.slice(2)))throw new Error('未知选项');const value=args[++i];if(!value||value.startsWith('--'))throw new Error(`${arg} 需要一个值`);flags[arg.slice(2)]=value;}
  if(!command||command==='help'||flags.help){console.log(HELP);return;}
  try{process.loadEnvFile(resolve('.env'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('无法读取项目 .env');}
  const dataRoot=resolve(typeof flags.data==='string'?flags.data:'.ssai'),id=String(flags.id??'');
  const groupList=(arg:string|boolean|undefined)=>arg==='none'?[]:validateQqGroups(String(arg??'').split(',').map(s=>s.trim()));
  const groupIds=flags.groups===undefined?undefined:groupList(flags.groups);
  const groupReplyPolicies=flags['mentions-only']===undefined?undefined:Object.fromEntries(groupList(flags['mentions-only']).map(group=>[group,'mentions']));
  const inviters=flags.inviters===undefined?undefined:flags.inviters==='none'?{}:Object.fromEntries(String(flags.inviters).split(',').map(pair=>{
    if(!/^\d{5,20}=\d{5,20}$/.test(pair))throw new Error('邀请人须按 群号=QQ账号 填写');return pair.split('=');
  }));
  if(command==='groups'){
    if(!groupIds)throw new Error('需显式提供 --groups，清空使用 none');
    const saved=setQqGroups(dataRoot,id,groupIds,groupReplyPolicies,inviters);
    console.log(JSON.stringify({configured:true,enabledGroups:saved.groupIds?.length??0}));return;
  }
  if(command==='configure'){
    const config=createQqChannel(dataRoot,{version:1,id,instanceId:flags.instance,botId:flags.bot,peerId:flags.peer,baseUrl:flags.url??'http://127.0.0.1:3000',...(flags['token-env']?{tokenEnv:flags['token-env']}:{}),pollMs:Number(flags['poll-ms']??2000),groupIds,groupReplyPolicies,groupInviters:inviters});
    console.log(JSON.stringify({configured:true,id:config.id,instanceId:config.instanceId,note:'已保存配置。使用此角色 QQ 登录 OneBot 后运行 run。'},null,2));return;
  }
  const config=loadQqChannel(dataRoot,id);
  if(command==='status'){const store=new ChannelStore(channelRoot(dataRoot,id));try{console.log(JSON.stringify({id:config.id,instanceId:config.instanceId,...store.status()},null,2));}finally{store.close();}return;}
  if(command==='resolve'){
    const n=Number(flags.message);if(!Number.isSafeInteger(n)||n<1||Boolean(flags.delivered)===Boolean(flags['not-sent']))throw new Error('须指定消息 ID 和一种已核对结果');
    const group=flags.group===undefined?undefined:validateQqGroups([flags.group])[0];
    if(!group&&!config.peerId)throw new Error('仅群聊渠道核对投递时必须指定 --group');
    const release=await acquireRuntimeLock(channelRoot(dataRoot,id));let store:ChannelStore|undefined;
    try{store=new ChannelStore(channelRoot(dataRoot,id));store.resolveUnknown(n,flags.delivered?{delivered:String(flags.delivered)}:{notSent:true},group);console.log('已保存核对结果，下次运行渠道时继续。');}finally{store?.close();await release();}return;
  }
  if(command==='run'){
    const abort=new AbortController(),stop=()=>abort.abort();process.once('SIGINT',stop);process.once('SIGTERM',stop);let previous='';
    try{await runQqChannel(dataRoot,id,abort.signal,{env:channelEnvironment(dataRoot,id),onStatus(value){const status=value as {lastError?:string|null};const text=status.lastError??'QQ 渠道运行中';if(text!==previous){console.log(text);previous=text;}}});}finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}return;
  }
  throw new Error('未知命令；使用 help 查看帮助');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(()=>{console.error('QQ 渠道操作失败；请核对参数、配置、账号登录与本机运行端。详细状态可用 status 查看。');process.exitCode=1;});
