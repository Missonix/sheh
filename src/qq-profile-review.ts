import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import { channelBinding } from './channel-runtime.ts';
import { instanceQqConnection } from './channels/connection.ts';
import { OneBotError, submitOwnQqAvatar, type OneBot } from './channels/onebot.ts';
import { readOwnProfile, writeOwnProfile } from './channels/qq-self-profile.ts';
import { judgeQqProfile } from './qq-profile-judgment.ts';
import { profileAvatarCandidate } from './media-extended.ts';
import { selectedQqAvatar } from './qq-profile-avatar-options.ts';
import { obtainQqProfileArtwork, qqProfileArtworkConfigured } from './qq-profile-artwork.ts';
import { captureQqAvatarReview, assertQqAvatarReviewCurrent, withReviewedQqAvatarWrite, QqAvatarSuperseded } from './qq-avatar-write.ts';
import { canAttend } from './sleep-state.ts';
import { appendNovel } from './narrative-store.ts';

const key = 'qq_profile_review_v1';
const fields = ['nickname','signature','avatar'] as const;
type Field = typeof fields[number];
const labels = {nickname:'昵称',signature:'个性签名',avatar:'头像'};
interface Outcome {
  status:'kept'|'changed'|'deferred'|'sending'|'unknown'|'failed';
  reason:string; value?:string; note?:string; settled?:true; comparedWith?:string;
  storyScope?:string; reportedIdea?:string; retryObservedText?:string; observedAvatarHash?:string;
}
export interface QqProfileReview {
  status:'pending'|'reviewing'|'completed'|'partial';
  attempts:number; nextAt:number; updatedAt:number;
  fields:Partial<Record<Field,Outcome>>;
  round?:number;
  intention?:Partial<Record<Field,{proposal:string;basis:string}>>;
  artwork?:{direction:string;status:'requested'|'ready'|'failed'|'unknown'|'unavailable';note?:string};
  model?:string; visionModel?:string; note?:string;
}
type Dependencies = {
  connect?:()=>OneBot; read?:typeof readOwnProfile; judge?:typeof judgeQqProfile;
  candidate?:typeof profileAvatarCandidate; write?:typeof writeOwnProfile;
  artwork?:typeof obtainQqProfileArtwork; artworkConfigured?:boolean;
  reservedFields?:readonly Field[];
};
const digest = (bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const pending = (outcome?:Outcome)=>!outcome || (outcome.status==='deferred' && !outcome.settled);

/** Field receipts remain separate; the character experienced one visit to the profile. */
function recordProfileVisit(store:Store, review:QqProfileReview, scope:string, boundAt:number, at:number, visible:boolean){
  const ready=fields.filter(field=>review.fields[field]?.storyScope!==undefined);
  const seen=ready.filter(field=>visible && review.fields[field]!.storyScope===scope);
  if(seen.length){
    const changed=seen.filter(field=>review.fields[field]!.status==='changed');
    const kept=seen.filter(field=>review.fields[field]!.status==='kept');
    const parts=changed.map(field=>{
      const value=review.fields[field]!.value;
      return value?'把'+labels[field]+'换成了「'+value+'」':'清空了'+labels[field];
    });
    if(kept.length)parts.push('留下了原来的'+kept.map(field=>labels[field]).join('、'));
    const intended=seen.filter(field=>review.fields[field]?.status==='deferred');
    for(const field of intended){
      const proposal=review.fields[field]!.value??review.intention?.[field]?.proposal;
      if(proposal)parts.push((field==='avatar'?'头像想用':field==='nickname'?'网名想叫':'签名想写')+'「'+proposal+'」');
    }
    const focus=changed[0]??intended[0]??kept[0];
    const event=['qq-profile-visit',boundAt,review.round??1,review.attempts,...seen].join('-');
    appendNovel(store,{id:event,sourceEventId:event,at,author:'character',kind:changed.length?'embodied':'psychology',
      knownBy:['character'],sourceIds:[],text:parts.join('，')+'。'+review.fields[focus]!.reason});
  }
  for(const field of ready)delete review.fields[field]!.storyScope;
}

/** Only a new binding creates this record. The runtime holds one worker per role.
 * A saved 'sending' marks the point beyond which a write cannot safely be replayed. */
export async function reviewQqProfile(store:Store, dataRoot:string, now:()=>number, signal:AbortSignal, deps:Dependencies={}) {
  const review=store.get<QqProfileReview>(key);
  if (!review || review.status==='completed' || review.nextAt>now()) return;
  const binding=channelBinding(store);
  if (!binding || signal.aborted || store.config.paused || !canAttend(store,now())) return;
  const cutoff=()=>JSON.stringify([store.get('narrative_context_cutoff'),store.get('context_cutoff')]);
  const originalCutoff=cutoff();
  let readyForSelection=false;
  const save=()=>{review.updatedAt=now();store.set(key,review);};
  const finish=()=>{
    const unsettled=fields.some(f=>pending(review.fields[f]) || review.fields[f]?.status==='sending');
    review.status=fields.every(f=>['kept','changed'].includes(review.fields[f]?.status??''))?'completed':'partial';
    review.nextAt=unsettled?now()+Math.min(360,2**Math.min(review.attempts,9))*60_000:Number.MAX_SAFE_INTEGER;
    if(readyForSelection)review.nextAt=now();
    store.transaction(()=>{
      recordProfileVisit(store,review,cutoff(),binding.boundAt,now(),
        !signal.aborted && !store.config.paused && canAttend(store,now()));
      save();
    });
  };
  for(const field of fields){
    if(deps.reservedFields?.includes(field))continue;
    const entry=review.fields[field];
    if(entry?.status==='sending') review.fields[field]={...entry,status:'unknown',note:'上次提交后未取得回执。'};
  }
  const todo=fields.filter(field=>!deps.reservedFields?.includes(field)&&pending(review.fields[field]));
  if(!todo.length){if(!deps.reservedFields?.length)finish();return;}
  const connect=deps.connect??(()=>instanceQqConnection(dataRoot,store.config.id,binding).onebot);
  const check=()=>{
    const current=channelBinding(store);
    if(signal.aborted || store.config.paused || !canAttend(store,now()) || cutoff()!==originalCutoff ||
       current?.botId!==binding.botId || current?.boundAt!==binding.boundAt)throw new Error('角色或账号状态已变化，稍后再看。');
    connect(); // The connection must still be enabled after the wait for the model.
  };
  review.status='reviewing';review.attempts++;delete review.note;save();
  const read=deps.read??readOwnProfile;
  const artworkConfigured=()=>deps.artworkConfigured??qqProfileArtworkConfigured(dataRoot);
  const getDrawing=async()=>{
    const order=review.artwork!;
    const result=await (deps.artwork??obtainQqProfileArtwork)(store,dataRoot,{round:review.round??1,direction:order.direction},signal,{beforeDispatch:check});
    order.status=result.status;order.note=result.note;save();
    return result.status==='ready'?result.image:null;
  };
  let stage='读取 QQ 资料';
  try{
    const onebot=connect();
    const avatarCheckpoint=captureQqAvatarReview(store);
    const snapshot=await read(onebot,binding.botId);
    const candidate=todo.includes('avatar')?await (deps.candidate??profileAvatarCandidate)(store,dataRoot).catch(()=>null):null;
    const createdAvatar=todo.includes('avatar') && review.artwork && ['requested','ready'].includes(review.artwork.status)
      ?await getDrawing():null;
    const canCreateAvatar=todo.includes('avatar') && !review.artwork && artworkConfigured();
    check();
    stage='构思个人资料';
    // A platform precondition (for example, an unreadable signature while changing
    // a nickname) need not invalidate the role's choice about text she actually saw.
    const waitingForWrite=todo.filter(field=>{
      const prior=review.fields[field];
      return field!=='avatar' && prior?.value!==undefined && typeof prior.retryObservedText==='string'
        && snapshot[field]===prior.retryObservedText;
    });
    const toCompare=todo.filter(field=>!waitingForWrite.includes(field));
    const decision=toCompare.length?await (deps.judge??judgeQqProfile)(store,{...snapshot,candidate,fields:toCompare,intention:review.intention,canCreateAvatar,createdAvatar},signal,{
      onPlan:intention=>{
        check();
        review.intention={...review.intention,...intention};save();
        stage='比较已有资料和备选';
      },
    }):undefined;
    check();
    if(decision?.model)review.model=decision.model;
    if(decision?.intention)review.intention={...review.intention,...decision.intention};
    if(decision?.visionModel)review.visionModel=decision.visionModel;
    for(const field of todo){
      stage='处理'+labels[field];
      check();
      const prior=review.fields[field];
      const choice=waitingForWrite.includes(field)
        ? {action:'change' as const,value:prior!.value!,reason:prior!.reason,comparedWith:prior!.comparedWith}
        : decision![field];
      const outcome:Outcome={status:'deferred',reason:choice.reason,comparedWith:choice.comparedWith,reportedIdea:prior?.reportedIdea};
      const markIdea=()=>{
        const idea=outcome.value??review.intention?.[field]?.proposal;
        if(idea && idea!==outcome.reportedIdea){outcome.storyScope=originalCutoff;outcome.reportedIdea=idea;}
      };
      const currentValue=snapshot[field];
      if(choice.action==='create'){
        const direction=review.intention?.avatar?.proposal;
        if(field!=='avatar'||!canCreateAvatar||!direction||currentValue===null)throw new Error('当前无法创作头像');
        review.artwork={direction,status:'requested'};outcome.note='先按自己的构想画一张，再决定是否采用。';
        markIdea();review.fields.avatar=outcome;save();
        readyForSelection=!!await getDrawing();
        outcome.note=review.artwork.note;
        save();continue;
      }
      if(currentValue===null || choice.action==='defer'){
        if(field==='avatar' && decision?.visionNote)outcome.note=decision.visionNote;
        if(field==='signature' && currentValue===null)outcome.note='QQ 暂未返回当前签名。';
        if(currentValue!==null && choice.action==='defer' && !decision?.unseen?.includes(field)){
          outcome.settled=true;
          outcome.note='看过后决定暂时不改。';
        }
        if(currentValue!==null && choice.action==='defer' && !decision?.unseen?.includes(field))markIdea();
        review.fields[field]=outcome;save();continue;
      }
      if(choice.action!=='change' || (field!=='avatar' && choice.value===currentValue)){
        outcome.status='kept';
      }else{
        const selected=field==='avatar'?(createdAvatar?.title===choice.value?createdAvatar:selectedQqAvatar(candidate,choice.value)):null;
        if(choice.value===undefined || (field==='avatar' && !selected)){
          outcome.note='目前没有可用的替换内容。';review.fields[field]=outcome;save();continue;
        }
        outcome.value=choice.value;
        let dispatched=false;
        const beforeWrite=()=>{
          check();review.fields[field]={...outcome,status:'sending'};save();dispatched=true;
        };
        if(field==='avatar'){
          // Another device may have edited the profile during generation.
          const latest=(await read(onebot,binding.botId)).avatar;
          if(!latest || !Buffer.isBuffer(currentValue) || !latest.equals(currentValue)){
            outcome.note='头像在查看后有变化，稍后再看。';review.fields[field]=outcome;save();continue;
          }
          outcome.observedAvatarHash=digest(latest);
          try{
            await withReviewedQqAvatarWrite(store,avatarCheckpoint,
              ()=>submitOwnQqAvatar(onebot,binding.botId,selected!.bytes,()=>{
                assertQqAvatarReviewCurrent(store,avatarCheckpoint);beforeWrite();
              }));
            outcome.status='changed';outcome.note='QQ 已确认头像提交。';
            store.set('qq_avatar_current',{title:selected!.title,uploadHash:digest(selected!.bytes),changedAt:now()});
          }catch(error){
            if(error instanceof QqAvatarSuperseded){
              outcome.settled=true;outcome.note='已有另一次头像选择，本轮未覆盖。';
            }else if(dispatched){
              outcome.status=error instanceof OneBotError && error.definite?'failed':'unknown';
              outcome.note=outcome.status==='failed'?(error instanceof OneBotError&&error.reason==='avatar_rejected_1004022'?error.message:'QQ 拒绝了这张头像。'):'未收到确定的头像回执。';
            }else{outcome.note='角色或账号状态已改变，暂缓提交。';}
          }
        }else{
          const result=await (deps.write??writeOwnProfile)(onebot,binding.botId,{[field]:choice.value},{beforeWrite,expected:{[field]:currentValue}});
          outcome.status=result.status==='succeeded'?'changed':result.status==='failed'&&!dispatched?'deferred':result.status;
          outcome.note=result.note;
          if(outcome.status==='deferred' && typeof currentValue==='string'){
            outcome.retryObservedText=currentValue;markIdea();
          }
        }
      }
      if(outcome.status==='changed' || outcome.status==='kept')outcome.storyScope=originalCutoff;
      review.fields[field]=outcome;save();
    }
  }catch(error) {
    const failure=error as {code?:unknown;message?:string;diagnostic?:{category?:string;httpStatus?:number}};
    const field=fields.find(k=>failure?.message?.startsWith(k+' '));
    const reason=failure?.code==='INVALID_OUTPUT'?(field?labels[field]+'的选择无法核对':'模型没有返回可核对的选择'):
      failure?.code==='RUN_FAILED'?'模型服务调用失败'+(Number.isInteger(failure.diagnostic?.httpStatus)?'（HTTP '+failure.diagnostic!.httpStatus+'）':''):'本次未完成';
    review.note=signal.aborted?'等待运行端恢复后继续查看。':stage+'时'+reason+'，稍后继续。';
  }
  finish();
}
