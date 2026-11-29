import {createHash} from 'node:crypto';
import sharp from 'sharp';
import type {Store} from './store.ts';
import {createProfileArtworkGenerator,StudioError} from './character-studio-model.ts';
import {readStudioImageEnv} from './studio-image-settings.ts';
import {isQwenImageProtocol} from './studio-image-protocol.ts';
import type {QqAvatarImage} from './qq-profile-avatar-options.ts';

type Result={status:'ready';image:QqAvatarImage;note:string}|{status:'unavailable'|'failed'|'unknown';note:string};
interface RecordRow {intent_hash:string;status:string;image:Uint8Array|null;note:string}
const title='按自己想法画的头像';
type ImageEnv=Record<string,string|undefined>;
function configured(env:ImageEnv) {
  const key=env.SSAI_IMAGE_MODEL_API_KEY_ENV??env.SSAI_MODEL_API_KEY_ENV??'TOKENER_API_KEY';
  return !!env[key] && isQwenImageProtocol(env.SSAI_IMAGE_MODEL_BASE_URL??'',env.SSAI_IMAGE_MODEL_ID??'');
}
export function qqProfileArtworkConfigured(dataRoot:string):boolean{
  try{return configured(readStudioImageEnv(dataRoot));}catch{return false;}
}

function artworkReceipt(record:RecordRow,intentHash:string):Result {
  if(record.intent_hash!==intentHash)return {status:'unavailable',note:'这一轮已为另一项构想登记创作。'};
  if(record.status==='ready' && record.image?.length) return {status:'ready',image:{title,bytes:Buffer.from(record.image)},note:record.note};
  if(record.status==='failed')return {status:'failed',note:record.note};
  return {status:'unknown',note:record.note||'之前的创作请求尚未确认。'};
}

/** One paid request per role/review, even after concurrent ticks or a process restart.
 * Studio images, persona text and QQ profile data are never passed to the image provider. */
export async function obtainQqProfileArtwork(store:Store,dataRoot:string,input:{round:number;direction:string},signal:AbortSignal,
  options:{beforeDispatch?:()=>void;fetcher?:typeof fetch;env?:ImageEnv}={}):Promise<Result>{
  if(!Number.isSafeInteger(input.round)||input.round<1)throw new Error('头像创作轮次无效。');
  const direction=input.direction.trim();
  if(!direction || [...direction].length>180 || /[\u0000-\u001f\u007f]|https?:\/\/|data:|[\w.+-]+@[\w.-]+\.[A-Za-z]+|\d{7,}/i.test(direction)){
    return {status:'unavailable',note:'当前构想不适合用作公开头像的画面说明。'};
  }
  const hash=createHash('sha256').update(direction).digest('hex');
  store.db.exec(`CREATE TABLE IF NOT EXISTS qq_profile_artworks(
    round INTEGER PRIMARY KEY,intent_hash TEXT NOT NULL,status TEXT NOT NULL,image BLOB,note TEXT NOT NULL
  )`);
  const row=()=>store.db.prepare('SELECT intent_hash,status,image,note FROM qq_profile_artworks WHERE round=?').get(input.round) as unknown as RecordRow|undefined;
  const existing=row();
  if(existing)return artworkReceipt(existing,hash);
  signal.throwIfAborted();
  if(!options.fetcher && (store.config.clock!=='real' || store.config.provider==='demo'))return {status:'unavailable',note:'这个角色未启用实际图像服务。'};
  const env=options.env??readStudioImageEnv(dataRoot);
  if(!configured(env))return {status:'unavailable',note:'尚未配置支持此项创作的百炼图像服务。'};
  options.beforeDispatch?.();
  // Claim before sending: a lost response must not let another tick buy the same picture.
  const claimed=store.db.prepare("INSERT OR IGNORE INTO qq_profile_artworks(round,intent_hash,status,note) VALUES(?,?,'requested','头像创作已登记，等待结果。')")
    .run(input.round,hash);
  if(!claimed.changes)return artworkReceipt(row()!,hash);
  try{
    const result=await createProfileArtworkGenerator(env,options.fetcher)(direction,signal);
    const source=sharp(result.bytes,{limitInputPixels:30_000_000});
    const meta=await source.metadata();
    if(!meta.width || !meta.height || (meta.pages??1)!==1)throw new Error('无法读取生成的图片。');
    const bytes=await source.rotate().resize(640,640,{fit:'cover',position:'centre'}).jpeg({quality:90}).toBuffer();
    const note='已取得这轮构想对应的方形候选图。';
    // Preserve a completed remote result even if the role has since gone to sleep.
    store.db.prepare("UPDATE qq_profile_artworks SET status='ready',image=?,note=? WHERE round=? AND intent_hash=?").run(bytes,note,input.round,hash);
    return {status:'ready',image:{title,bytes},note};
  }catch(error){
    const rejected=error instanceof StudioError && error.code==='provider_error' && /HTTP 4\d\d/.test(error.message);
    const status=rejected?'failed':'unknown';
    const note=rejected?'图像服务拒绝了本次请求。':'头像创作已提交，尚未取得可用图像。';
    store.db.prepare('UPDATE qq_profile_artworks SET status=?,note=? WHERE round=? AND intent_hash=?').run(status,note,input.round,hash);
    return {status,note};
  }
}
