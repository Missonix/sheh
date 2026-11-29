import {createHash} from 'node:crypto';
import type {Store} from './store.ts';
import {channelBinding} from './channel-runtime.ts';
import {instanceQqConnection} from './channels/connection.ts';
import {readOwnProfile,writeOwnProfile} from './channels/qq-self-profile.ts';
import {OneBotError,submitOwnQqAvatar,type OneBot} from './channels/onebot.ts';
import {captureQqAvatarReview,assertQqAvatarReviewCurrent,withReviewedQqAvatarWrite,QqAvatarSuperseded} from './qq-avatar-write.ts';
import type {QqProfileReview} from './qq-profile-review.ts';

type Field='avatar'|'nickname';
type Status='queued'|'sending'|'changed'|'failed'|'unknown'|'superseded';
interface Receipt {id:string;round:number;field:Field;status:Status;desired:string;expected:string;boundAt:number;botId:string;context:string;note:string;nextAt:number;updatedAt:number}
const reviewKey='qq_profile_review_v1', queueKey='qq_profile_redelivery_queue_v1';
const hash=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const context=(store:Store)=>JSON.stringify([store.get('context_cutoff'),store.get('narrative_context_cutoff')]);
const selectedArtwork='按自己想法画的头像';
function artwork(store:Store,review:QqProfileReview):Buffer|undefined{
  if(review.artwork?.status!=='ready'||review.fields.avatar?.value!==selectedArtwork)return;
  if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qq_profile_artworks'").get())return;
  const row=store.db.prepare("SELECT image,intent_hash FROM qq_profile_artworks WHERE round=? AND status='ready'")
    .get(review.round??1) as {image?:Uint8Array;intent_hash:string}|undefined;
  if(row?.image?.length && row.intent_hash===hash(review.artwork.direction))return Buffer.from(row.image);
}

/** Explicit operator recovery. Keep the original role choice immutable and let
 * the single runtime owner deliver it under its normal profile lock. Older
 * receipts need a separately verified current avatar hash at operator handoff. */
export function queueQqProfileRedelivery(store:Store,fields:readonly Field[],options:{expectedAvatarHash?:string;now?:number}={}):Receipt[]{
  const now=options.now??Date.now();
  return store.transaction(()=>{
    const binding=channelBinding(store),review=store.get<QqProfileReview>(reviewKey);
    if(!binding||!review||review.status==='reviewing'||store.config.paused)throw Error('当前角色或资料状态不支持登记恢复。');
    const round=review.round??1,ids=store.get<string[]>(queueKey)??[],receipts:Receipt[]=[];
    for(const field of new Set(fields)){
      if(field!=='avatar'&&field!=='nickname')throw Error('仅支持角色已选的头像或昵称');
      const id='qq_profile_redelivery:'+hash(JSON.stringify([binding.botId,binding.boundAt,round,field]));
      const previous=store.get<Receipt>(id);
      if(previous){receipts.push(previous);continue;}
      const prior=review.fields[field];let desired:string,expected:string;
      if(field==='avatar'){
        const bytes=artwork(store,review);
        if(prior?.status!=='failed'||!bytes||captureQqAvatarReview(store).manualChoice)throw Error('没有可恢复的已选头像，或已有手动头像选择');
        expected=options.expectedAvatarHash??prior.observedAvatarHash??'';
        if(!/^[a-f0-9]{64}$/.test(expected)||(prior.observedAvatarHash && prior.observedAvatarHash!==expected))
          throw Error('需要核对原头像和当前头像是否一致。');
        desired=hash(bytes);
      }else{
        if(prior?.status!=='deferred'||prior.settled||!prior.value||!prior.retryObservedText||prior.value!==review.intention?.nickname?.proposal)
          throw Error('没有可以安全恢复的昵称选择。');
        desired=prior.value;expected=prior.retryObservedText;
      }
      const receipt:Receipt={id,round,field,status:'queued',desired,expected,botId:binding.botId,boundAt:binding.boundAt,context:context(store),note:'等待确认账号后提交已有选择。',nextAt:now,updatedAt:now};
      store.set(id,receipt);ids.push(id);receipts.push(receipt);
    }
    store.set(queueKey,[...new Set(ids)]);return receipts;
  });
}
export function qqProfileRedeliveryReceipts(store:Store):Receipt[]{
  return (store.get<string[]>(queueKey)??[]).flatMap(id=>store.get<Receipt>(id)??[]);
}

const running=new Set<string>();
type Dependencies={connect?:()=>OneBot;read?:typeof readOwnProfile;write?:typeof writeOwnProfile};
/** Call only from the kernel profile lane. No model call or perception is
 * started here. If the process died after the durable sending edge, this owner
 * may record an unknown receipt but can never start another public mutation. */
export async function deliverQueuedQqProfile(store:Store,dataRoot:string,now:()=>number,signal:AbortSignal,deps:Dependencies={}):Promise<boolean>{
  const pending=qqProfileRedeliveryReceipts(store).filter(r=>r.status==='queued'||r.status==='sending');
  if(!pending.length)return false;
  if(running.has(store.dir)||signal.aborted||store.config.paused)return true;
  running.add(store.dir);
  try{
    for(const job of pending){
      if(signal.aborted||store.config.paused)break;
      const latest=()=>store.get<Receipt>(job.id);
      const valid=(review:QqProfileReview|undefined)=>!!review&&(review.round??1)===job.round
        && (job.field==='avatar'?review.fields.avatar?.value===selectedArtwork:
          review.fields.nickname?.value===job.desired && review.fields.nickname.retryObservedText===job.expected);
      const connect=()=>{
        const binding=channelBinding(store);
        if(signal.aborted||store.config.paused||!binding||binding.botId!==job.botId||binding.boundAt!==job.boundAt||context(store)!==job.context)throw Error('角色或绑定已变更。');
        return deps.connect?.()??instanceQqConnection(dataRoot,store.config.id,binding).onebot;
      };
      const finish=(status:Status,note:string,verifiedCurrent=false)=>store.transaction(()=>{
        const row=latest();
        if(!row||!['queued','sending'].includes(row.status))return;
        store.set(job.id,{...row,status,note,nextAt:now()+60_000,updatedAt:now()});
        const review=store.get<QqProfileReview>(reviewKey);
        if(!valid(review))return;
        const field=review!.fields[job.field]!;
        if((row.status==='sending' && field.status==='sending')||
            (verifiedCurrent && row.status==='queued' && (field.status==='failed'||field.status==='deferred'))){
          field.status=status==='changed'?'changed':status==='failed'?'failed':'unknown';field.note=note;
          review!.updatedAt=now();review!.status=Object.values(review!.fields).length===3
            && Object.values(review!.fields).every(f=>f.status==='kept'||f.status==='changed')?'completed':'partial';
          store.set(reviewKey,review);
          if(status==='changed'&&job.field==='avatar')store.set('qq_avatar_current',{title:selectedArtwork,uploadHash:job.desired,changedAt:now()});
        }
      });
      if(job.status==='sending'){finish('unknown','上次提交已开始，未取得最终回执。');continue;}
      if(job.nextAt>now())continue;
      const review=store.get<QqProfileReview>(reviewKey);
      const originalStatus=job.field==='avatar'?'failed':'deferred';
      if(!valid(review)||review!.fields[job.field]!.status!==originalStatus||context(store)!==job.context){finish('superseded','原资料选择已变化。');continue;}
      let sent=false;
      try{
        const bot=connect();
        const status=await bot.call('get_status',{});
        if(status.online!==true){finish('queued','QQ 账号当前未在线，等恢复后核对。');continue;}
        const beforeSubmit=()=>store.transaction(()=>{
          connect();const current=store.get<QqProfileReview>(reviewKey),row=latest();
          if(!valid(current)||current!.status==='reviewing'||current!.fields[job.field]!.status!==originalStatus||row?.status!=='queued')throw Error('原资料选择已变化。');
          const currentField=current!.fields[job.field]!;
          currentField.status='sending';currentField.note='正在提交已确认的资料选择。';current!.updatedAt=now();
          store.set(reviewKey,current);store.set(job.id,{...row,status:'sending',updatedAt:now()});sent=true;
        });
        if(job.field==='avatar'){
          const checkpoint=captureQqAvatarReview(store),bytes=artwork(store,review!);
          if(checkpoint.manualChoice||!bytes||hash(bytes)!==job.desired){finish('superseded','头像或候选图片已经变化。');continue;}
          const current=await (deps.read??readOwnProfile)(bot,job.botId);
          if(!current.avatar){finish('queued','暂时无法核对当前头像，等待 QQ 在线。');continue;}
          const currentHash=hash(current.avatar);
          if(currentHash===job.desired){finish('changed','QQ 当前头像与选中的图片一致，已回读确认。',true);continue;}
          if(currentHash!==job.expected){finish('superseded','当前头像已变化，未覆盖。');continue;}
          await withReviewedQqAvatarWrite(store,checkpoint,()=>submitOwnQqAvatar(bot,job.botId,bytes,()=>{
            assertQqAvatarReviewCurrent(store,checkpoint);beforeSubmit();
          }));
          finish('changed','QQ 已确认接收已选头像。');
        }else{
          const result=await (deps.write??writeOwnProfile)(bot,job.botId,{nickname:job.desired},{expected:{nickname:job.expected},beforeWrite:beforeSubmit});
          if(result.status==='succeeded'&&!sent){finish('superseded','当前资料已变化，未重复提交。');continue;}
          if(!sent && result.note==='QQ 资料已变化，请重新查看后再决定。'){finish('superseded',result.note);continue;}
          finish(sent?(result.status==='succeeded'?'changed':result.status):'queued',result.note);
        }
      }catch(error){
        if(error instanceof QqAvatarSuperseded)finish('superseded','角色已有另一项头像选择。');
        else if(!sent)finish('queued','账号、暂存文件或连接尚未确认，等待恢复。');
        else if(error instanceof OneBotError&&error.definite)finish('failed',error.reason==='avatar_rejected_1004022'?error.message:'QQ 明确拒绝了这次变更。');
        else finish('unknown','提交后没有取得确定回执，未再次发送。');
      }
    }
    return true;
  }finally{running.delete(store.dir);}
}
