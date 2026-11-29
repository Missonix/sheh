import {promises as fs} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
export function updateJevEnvironment(existing:string,key:string):string{
 if(!/^[A-Za-z0-9_-]{16,1024}$/.test(key))throw Error('密钥格式无效，没有保存。');
 const updates:Record<string,string>={TYPESAFE_API_KEY:`'${key}'`,SSAI_JEV_MODE:'off',SSAI_JEV_MODEL:'jev-1.13.0'};
 const lines=existing.split(/\r?\n/).filter(line=>!/^\s*(?:export\s+)?(?:TYPESAFE_API_KEY|SSAI_JEV_MODE|SSAI_JEV_MODEL)\s*=/.test(line));
 return lines.join('\n').trimEnd()+'\n\n# Jev: isolated verification required before enabling.\n'+Object.entries(updates).map(([k,v])=>`${k}=${v}`).join('\n')+'\n';
}
async function hiddenSecret():Promise<string>{
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机交互终端运行；不接受命令参数、管道或聊天中的密钥。');
 process.stdout.write('新的 Typesafe API Key（隐藏输入）：');const wasRaw=Boolean(process.stdin.isRaw);
 return new Promise((resolve,reject)=>{let value='';let done=false;
  const finish=(error?:Error)=>{if(done)return;done=true;process.stdin.off('data',data);process.stdin.off('end',end);process.stdin.setRawMode(wasRaw);process.stdin.pause();process.stdout.write('\n');if(error)reject(error);else resolve(value);value='';};
  const end=()=>finish(Error('已取消，没有保存。'));
  const data=(buffer:Buffer)=>{for(const c of buffer.toString('utf8')){if(c==='\r'||c==='\n'){finish();return;}if(c==='\u0003'||c==='\u0004'){end();return;}if(c==='\u007f'||c==='\b')value=value.slice(0,-1);else if(c>=' '&&c<='~'&&value.length<1025)value+=c;}};
  process.stdin.setRawMode(true);process.stdin.on('data',data);process.stdin.once('end',end);process.stdin.resume();
 });
}
export async function configureJev(args=process.argv.slice(2)){
 if(args.length){if(args.length===1&&args[0]==='--help'){console.log('npm run jev:configure\n隐藏输入新密钥，仅更新项目 .env 中的 Jev 配置，保留其他配置；权限 600，初始关闭。随后 npm run jev:verify -- --live。');return;}throw Error('不接受密钥参数；使用 --help 查看说明。');}
 const destination=resolve(root,'.env');const stat=await fs.lstat(destination).catch(()=>undefined);if(stat&&!stat.isFile())throw Error('.env 不是普通文件，未修改。');
 const original=stat?await fs.readFile(destination,'utf8'):'';let key=await hiddenSecret();const temporary=resolve(root,`.jev-env-${randomUUID()}.tmp`);
 try{const content=updateJevEnvironment(original,key);await fs.writeFile(temporary,content,{flag:'wx',mode:0o600});
  if((await fs.readFile(destination,'utf8').catch(()=>''))!==original)throw Error('配置文件已被其他进程修改，请重新运行。');
  await fs.rename(temporary,destination);console.log('Jev 配置已保存，当前仍为 off；未发起推理。请先运行隔离验证，再逐项启用。');
 }finally{key='';await fs.rm(temporary,{force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)configureJev().catch(()=>{console.error('Jev 配置未完成。请检查交互终端、密钥格式和文件权限；没有输出认证信息。');process.exitCode=1;});
