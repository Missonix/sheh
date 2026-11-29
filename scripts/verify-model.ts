import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';

async function main(): Promise<void> {
  if(existsSync('.env'))process.loadEnvFile('.env');
  const provider=new OpenClawProvider({stateRoot:resolve('.ssai/model-verification'),timeoutMs:90_000});
  const diagnostic=await provider.doctor() as {ready?:boolean};
  if(!diagnostic.ready){console.log(JSON.stringify({verified:false,diagnostic},null,2));process.exitCode=1;return;}
  const persona=await loadPersona(resolve('characters/linche.json')),now=Date.now();
  console.log('正在通过 OpenClaw 向已配置的模型发送一次真实测试请求；不会执行工具或向社交平台发消息。');
  const result=await provider.decide({instanceId:'model-verification',persona,state:createInitialState(persona,now),memories:[],recentMessages:[],availableTools:[],now,
    trigger:{id:randomUUID(),kind:'user_message',createdAt:now,body:{text:'你好，初次见面。请用一句话介绍你现在想做的事情。'}}});
  console.log(JSON.stringify({verified:true,through:'installed OpenClaw CLI',toolsExposed:0,usage:result.usage,messages:result.decision.messages,note:'仅验证一次实际推理与结构化决定；不代表长期自然度或全部平台能力已通过'},null,2));
}
main().catch(error=>{console.error(JSON.stringify({verified:false,error:error instanceof Error?error.message:'模型验证失败'}));process.exitCode=1;});
