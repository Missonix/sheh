import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isReachable, request } from '../src/client.ts';
import { withOfflineKernel } from '../src/server.ts';
import type { RuntimeStatus } from '../src/types.ts';

const projectRoot=fileURLToPath(new URL('../',import.meta.url));
const dataRoot=join(projectRoot,'.ssai');
const statusFile=join(dataRoot,'model-connection.json');
const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));

async function status(stage:string,details:Record<string,unknown>={}):Promise<void>{
  await mkdir(dataRoot,{recursive:true,mode:0o700});
  const temporary=`${statusFile}.${randomUUID()}.tmp`;
  await writeFile(temporary,JSON.stringify({stage,updatedAt:Date.now(),...details},null,2),{mode:0o600,flag:'wx'});
  await rename(temporary,statusFile);
}
function run(script:string,args:string[]=[]):Promise<void>{
  return new Promise((resolveRun,reject)=>{
    const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',join(projectRoot,script),...args],{cwd:projectRoot,stdio:'inherit',shell:false});
    child.once('error',()=>reject(new Error('无法启动项目程序，请检查 Node 安装。')));
    child.once('exit',(code,signal)=>code===0?resolveRun():reject(new Error(signal?'操作已中断。':'上一步未成功，未继续重启或创建角色。请修正终端中提示的问题后重新运行本入口。')));
  });
}

export async function connectModel(args:string[]=[]):Promise<void>{
  if(args.includes('--help')){
    console.log('连接 Tokener：本地隐藏输入密钥 → 选择模型 → 真实推理验证 → 启动真实角色 → 进入聊天。\n使用项目固定的 Node，现有 .env 直接验证，不覆盖。支持将 --base-url 和 --model 传给首次配置向导。');return;
  }
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('请双击 setup-model.command 或在交互式终端执行 npm run model:connect。密钥只在本机隐藏输入。');
  process.chdir(projectRoot);
  await status('awaiting_configuration');
  console.log('SSAI · 接入真实模型\n密钥不会显示在终端或聊天里。验证会调用一次模型；通过后启动角色的实时生活。');
  if(!existsSync(join(projectRoot,'.env')))await run('scripts/configure-model.ts',args);
  else console.log('检测到项目已有 .env，将验证现有配置，不覆盖密钥。');
  await status('verifying');
  await run('scripts/verify-model.ts');
  await status('verified');

  // A running daemon caches its environment and provider. Restart only after
  // real inference succeeds, so failed setup leaves an existing demo usable.
  const wasRunning=await isReachable(dataRoot);
  if(wasRunning){
    console.log('模型验证成功，正在重启运行端以加载新配置；已有经历保留。');
    await request(dataRoot,'shutdown');
  }
  const deadline=Date.now()+90_000;
  while(wasRunning&&existsSync(join(dataRoot,'runtime.lock'))){
    if(Date.now()>=deadline)throw new Error('运行端仍持有锁，没有强制终止。待当前调用退出后重新运行本入口。');
    await delay(250);
  }

  const id=await withOfflineKernel(dataRoot,async kernel=>{
    const ids=await kernel.list();
    // Search every prior real instance before filling an earlier free name.
    for(const candidate of ids.filter(value=>/^linche(?:-real(?:-\d+)?)?$/.test(value))){
      const store=kernel.store(candidate);
      if(store.config.provider==='openclaw'&&store.config.clock==='real'&&store.persona.id==='linche')return candidate;
    }
    for(let index=0;index<100;index++){
      const candidate=index===0?'linche':index===1?'linche-real':`linche-real-${index}`;
      if(ids.includes(candidate))continue;
      await kernel.init({id:candidate,personaPath:join(projectRoot,'characters/linche.json'),provider:'openclaw',clock:'real'});
      return candidate;
    }
    throw new Error('没有可用的实例 ID，请先检查现有角色。');
  });
  await run('bin/club.ts',['runtime','start']);
  const diagnostic=await request<{openclaw:{ready:boolean;model:string|null}}>(dataRoot,'doctor',{},30_000);
  if(!diagnostic.openclaw.ready)throw new Error('运行端未能加载已验证的模型配置，请查看 doctor 后重新运行本入口。');
  const snapshot=await request<{instances:RuntimeStatus[]}>(dataRoot,'status',{id});
  const instance=snapshot.instances.find(item=>item.id===id);
  if(!instance||instance.provider!=='openclaw'||instance.clock!=='real')throw new Error('真实角色实例未正确启动。');
  await status('connected',{instanceId:id,model:diagnostic.openclaw.model,paused:instance.paused,sleeping:instance.sleeping});
  console.log(`\n模型已接通，进入 ${instance.name}（${id}）的真实模型聊天。`);
  if(instance.paused)console.log('该实例原先处于暂停状态，已保留。需要恢复时在另一终端执行 club resume --id '+id);
  else if(instance.sleeping)console.log('角色当前处于睡眠时段，消息会在醒来后处理。');
  await run('bin/club.ts',['chat','--id',id]);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  connectModel(process.argv.slice(2)).catch(async error=>{
    console.error(error instanceof Error?error.message:'接入未完成，请检查上一步提示。');
    await status('failed',{message:'接入未完成，请查看本机配置终端的提示；没有记录密钥或供应商响应。'}).catch(()=>{});
    process.exitCode=1;
  });
}
