import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CharacterStudio} from '../src/character-studio.ts';
import {studioModelStatus,studioTextTimeoutMs} from '../src/character-studio-model.ts';

// Explicit paid text-provider smoke check. Image generation is disabled for this
// isolated verifier; it never publishes, starts a role or sends messages.
// A successful backup is useful for availability tests, but cannot verify the selected primary.
const primaryOnly=process.argv.includes('--primary-only');
const env=primaryOnly?{...process.env,SSAI_FALLBACK_MODEL_ID:''}:process.env;
const model=studioModelStatus(env).text;
if(!model.configured)throw new Error('请先在本机配置角色创作模型和凭证');
const root=mkdtempSync(join(tmpdir(),'ssai-studio-live-')),studio=new CharacterStudio(root,{env,imageEnv:()=>({})});
try{
  const draft=studio.create('创建一位28岁的成年女性原创角色，名叫沈月安，经营小小的植物店，喜欢散步和看老电影。她有自己的工作目标和朋友，表达喜欢比较含蓄，会用记得小事和分享生活来靠近，也敢表达分歧。不要给她预设与通信者的过去或关系。请写出具体性格、生活、价值取舍和相处预演。');
  const job=studio.generate(draft.id,draft.revision);
  let complete=false;
  const deadline=Date.now()+studioTextTimeoutMs(env)*(model.fallbackModelRoute?2:1)+60_000;
  while(Date.now()<deadline){
    const current=studio.get(draft.id),status=current.jobs.find(item=>item.kind==='generate'&&item.id===job.id);
    if(status?.status==='succeeded'){
      if(!current.bundle?.lifeProfile||!current.bundle?.cognition.length||!current.bundle?.previews.length)throw new Error('请求完成，但没有生成完整角色档案。');
      if(primaryOnly&&(status.modelRoute!==model.modelRoute||status.attemptedModelRoutes?.length!==1))throw new Error('首选模型没有独立完成整份角色档案。');
      console.log(JSON.stringify({verified:true,model:status.modelRoute,attempts:status.modelAttempts,hasLifeProfile:true,cognitionTopics:current.bundle.cognition.length,previews:current.bundle.previews.length,published:false}));complete=true;break;
    }
    if(status&&['failed','stale'].includes(status.status))throw new Error(`${status.errorCode}: ${status.error}`);
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  if(!complete)throw new Error('角色创作验证超过等待时间');
}finally{studio.close();rmSync(root,{recursive:true,force:true});}
