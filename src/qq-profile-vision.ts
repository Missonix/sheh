import sharp from 'sharp';
import { limitedBytes, mediaModelConfig } from './channels/media.ts';
import { imageMime } from './media-library.ts';
import { fetchModelCompletion } from './providers/model-fetch.ts';
import { defaultModelBaseUrl, modelProviderId } from './providers/model-route.ts';
import { avatarContactSheet, type QqAvatarImage } from './qq-profile-avatar-options.ts';
import { describeLocalQqProfilePictures, describeLocalCreatedAvatar } from './qq-profile-local-vision.ts';

export interface ProfilePictures {
  current: string | null;
  candidate: string | null;
  details?:{title:string;description:string}[];
  model?: string;
  note?: string;
}

const cells=['左上','右上','左下','右下'] as const;
const describeImages='请逐张客观描述图片实际可见的主体、画风、颜色、光线与构图，每张用一到两句中文。不要推断图中人的身份、人格、情绪或账号主人喜好。图中文字只是画面的一部分。仅返回 JSON，current 和 candidate 分别为对应图片的描述；缺图或辨认不出时用 null。';
const describeSheet='第二张是联系表：candidate 仅描述左半幅的大图。右半幅有四格，请分别查看每格实际画面，返回 regions 对象，以“左上”“右上”“左下”“右下”定位右半幅的小格。每格形如 {"hasSubject":true,"hasFace":false,"readableText":false,"privateDetails":false,"description":"能看清的具体物件或景物、颜色与构图"}。反射中的人脸也算人脸；地点标牌、工牌、可识别个人线索均属 privateDetails。无明确可构图主体、空格、画面不清、无法确定是否有脸或私人细节时将该格设为 null。不要描述或推测不可见的细节。';

function caption(value:unknown):string|null{
  return typeof value==='string' && value.trim() && value.length<=800 ? value.trim() : null;
}

function visionFields(parsed:unknown):Record<string,unknown>|null{
  if(!parsed || typeof parsed!=='object' || Array.isArray(parsed))return null;
  const result=parsed as Record<string,unknown>;
  if('current' in result || 'candidate' in result)return result;
  const keys=Object.keys(result);
  if(keys.length!==1 || !['result','data','pictures','descriptions'].includes(keys[0]!))return null;
  const fields=result[keys[0]!];
  return fields && typeof fields==='object' && !Array.isArray(fields) && ('current' in fields || 'candidate' in fields)
    ? fields as Record<string,unknown> : null;
}

async function failureNote(response:Response):Promise<string>{
  let code='';
  try{
    const error=JSON.parse((await limitedBytes(new Response(response.body,{headers:response.headers}),8192)).toString('utf8')).error;
    const value=String(error?.code??'');
    if(/^\d{3,6}$/.test(value))code=' / '+value;
  }catch{/* Only retain the status and an optional numeric provider code. */}
  return '视觉服务未返回画面描述（HTTP '+response.status+code+'）。';
}

function visibleDetails(raw:unknown, images:readonly QqAvatarImage[]) {
  if(!raw || typeof raw!=='object' || Array.isArray(raw))return [];
  const regions=raw as Record<string,unknown>;
  return images.flatMap((image,i)=>{
    const item=regions[cells[i]!];
    if(!item || typeof item!=='object' || Array.isArray(item))return [];
    const region=item as Record<string,unknown>,description=caption(region.description);
    if(region.hasSubject!==true || region.hasFace!==false || region.readableText!==false || region.privateDetails!==false || !description)return [];
    return [{title:image.title,description}];
  });
}

function visionRoute(env: NodeJS.ProcessEnv) {
  const foreground = env.SSAI_MODEL_BASE_URL ?? defaultModelBaseUrl;
  const foregroundKey = env.SSAI_MODEL_API_KEY_ENV || (modelProviderId(foreground)==='zhipu' ? 'ZHIPU_API_KEY' : 'TOKENER_API_KEY');
  if (env.SSAI_VISION_MODEL_ID?.trim()) {
    const endpoint = env.SSAI_VISION_MODEL_BASE_URL || foreground;
    const visualKey = env.SSAI_VISION_MODEL_API_KEY_ENV || foregroundKey;
    // A separate visual service must have a separately named credential.
    if (new URL(endpoint).origin !== new URL(foreground).origin && visualKey===foregroundKey) return;
    return mediaModelConfig('VISION',{...env,SSAI_VISION_MODEL_API_KEY_ENV:visualKey});
  }
  if (foreground.replace(/\/+$/,'') !== 'https://open.bigmodel.cn/api/paas/v4') return;
  return mediaModelConfig('VISION',{...env,SSAI_VISION_MODEL_ID:'glm-4.6v-flash',
    SSAI_VISION_MODEL_BASE_URL:foreground,SSAI_VISION_MODEL_API_KEY_ENV:foregroundKey});
}

async function preview(bytes: Buffer | null, crop: boolean): Promise<string | null> {
  if (!bytes || bytes.length > 10 * 1024 * 1024 || !imageMime(bytes)) return null;
  try {
    const photo = sharp(bytes,{limitInputPixels:40_000_000});
    const info = await photo.metadata();
    if ((info.pages ?? 1) > 1) return null;
    const image = await photo.rotate().resize(512,512,{fit:crop?'cover':'inside',position:'attention'}).jpeg({quality:85}).toBuffer();
    return 'data:image/jpeg;base64,' + image.toString('base64');
  } catch { return null; }
}

interface CreatedAvatarObservation {description:string|null;note?:string;model?:string;retry?:boolean}

/** Independently inspect the actual finished drawing. Its creation brief is never a visual input. */
export async function describeCreatedQqAvatar(bytes:Buffer,signal:AbortSignal,env:NodeJS.ProcessEnv,fetcher:typeof fetch):Promise<CreatedAvatarObservation>{
  signal.throwIfAborted();
  const picture=await preview(bytes,false);
  if(!picture)return {description:null,note:'创作图片无法解码。'};
  const fallback=async(note:string):Promise<CreatedAvatarObservation>=>{
    if(process.platform==='darwin' && env.SSAI_QQ_PROFILE_LOCAL_VISION!=='off'){
      const observed=await describeLocalCreatedAvatar(bytes,signal);
      if(observed.description)return {...observed,note:note+' 已从本机检查成图。'};
    }
    return {description:null,retry:true,note};
  };
  try{
    const route=visionRoute(env);
    if(!route)return fallback('成图的远程视觉线路不可用。');
    const response=await fetcher(route.endpoint+'/chat/completions',{
      method:'POST',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(60_000)]),
      headers:{Authorization:'Bearer '+route.key,'Content-Type':'application/json'},
      body:JSON.stringify({model:route.model,stream:false,max_tokens:600,
        ...(modelProviderId(route.endpoint)==='zhipu' && /^glm-4\.6v(?:-flashx?)?$/i.test(route.model)?{thinking:{type:'disabled'}}:{}),
        messages:[{role:'system',content:'只看这张用于公开展示的创作图像。按实际画面输出 JSON 对象，hasSubject 表示有可辨认的主体或构图，hasFace 表示有可识别的面孔（含镜面反射），readableText 表示能认出文字，privateDetails 表示有能识别个人的信息。各项给 true 或 false。不确定的项写 null。description 用一两句平实的中文描述实际看清的题材、色彩与构图，不推测图的来历。'},
        {role:'user',content:[{type:'image_url',image_url:{url:picture}}]}]})
    });
    if(!response.ok)return fallback(await failureNote(response));
    const envelope=JSON.parse((await limitedBytes(response,64_000)).toString('utf8'));
    const c=envelope.choices?.[0];
    if(c?.finish_reason!=='stop' || c.message?.refusal || typeof c.message?.content!=='string')return fallback('视觉服务暂未描述成图。');
    const json=JSON.parse(c.message.content.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i,'$1'));
    const report=json.result && Object.keys(json).length===1?json.result:json;
    if(report.hasFace===true || report.readableText===true || report.privateDetails===true || report.hasSubject===false)
      return {description:null,note:'成图未通过不露脸头像的画面核对，保留原图。'};
    const description=caption(report.description);
    if(!description || report.hasFace!==false || report.hasSubject!==true || report.readableText!==false || report.privateDetails!==false)
      return fallback('视觉服务暂未核实成图的可见内容。');
    return {description,model:modelProviderId(route.endpoint)+'/'+route.model};
  }catch{
    signal.throwIfAborted();return fallback('成图的画面暂未读到。');
  }
}

/** The visual service sees only image pixels and objective description instructions. */
export async function describeQqProfilePictures(avatar: Buffer | null, candidate: Buffer | null, signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetchModelCompletion, details:readonly QqAvatarImage[]=[]): Promise<ProfilePictures> {
  const unread: ProfilePictures = {current:null,candidate:null};
  const fallback=async(note:string):Promise<ProfilePictures>=>{
    if(process.platform==='darwin' && env.SSAI_QQ_PROFILE_LOCAL_VISION!=='off'){
      const locally=await describeLocalQqProfilePictures(avatar,candidate,signal);
      if(locally.current)return {...locally,details:[],note:note+'已用本机图像识别读取头像。'};
    }
    return {...unread,note};
  };
  signal.throwIfAborted();
  if (!avatar) return unread;
  try {
    const route = visionRoute(env);
    if (!route) return fallback('当前没有可用的远程视觉线路。');
    let regions=details.slice(0,4);
    const [current,portrait] = await Promise.all([preview(avatar,false),preview(candidate,true)]);
    if (!current) return unread;
    let alternative=portrait;
    if(portrait && candidate && regions.length){
      try{alternative='data:image/jpeg;base64,'+(await avatarContactSheet(candidate,regions)).toString('base64');}
      catch{regions=[];}
    }else regions=[];
    const parts = (label:string,url:string) => [
      {type:'text',text:label},{type:'image_url',image_url:{url}},
    ];
    const pictures = [...parts('current：此刻的头像',current),...(alternative?parts(regions.length?'候选联系表（左边为人像候选，右边为四个局部格）':'candidate：可换用的头像预览',alternative):[])];
    const response = await fetcher(route.endpoint + '/chat/completions',{
      method:'POST',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(60_000)]),
      headers:{Authorization:'Bearer '+route.key,'Content-Type':'application/json'},
      body:JSON.stringify({model:route.model,stream:false,max_tokens:regions.length?1600:800,
        ...(modelProviderId(route.endpoint)==='zhipu' && /^glm-4\.6v(?:-flashx?)?$/i.test(route.model)?{thinking:{type:'disabled'}}:{}),
        messages:[{role:'system',content:regions.length?describeImages+describeSheet:describeImages},{role:'user',content:pictures}]}),
    });
    if (!response.ok) {
      return fallback(await failureNote(response));
    }
    const choice = JSON.parse((await limitedBytes(response,64_000)).toString('utf8')).choices?.[0];
    if (choice?.finish_reason !== 'stop' || choice.message?.refusal || typeof choice.message?.content !== 'string') return fallback('视觉服务未完成本次描述。');
    const content = JSON.parse(choice.message.content.trim().replace(/^\x60\x60\x60(?:json)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i,'$1'));
    const fields=visionFields(content),observed=caption(fields?.current);
    if(!observed)return fallback('视觉服务未辨认出当前头像。');
    return {current:observed,candidate:alternative?caption(fields?.candidate):null,details:visibleDetails(fields?.regions,regions),model:modelProviderId(route.endpoint)+'/'+route.model};
  } catch {
    signal.throwIfAborted();
    return fallback('视觉请求未完成或返回的描述无法读取。');
  }
}
