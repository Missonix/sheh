import type { Store } from './store.ts';
import type { Observation } from './types.ts';
import { relationshipStartAudit } from './relationship-start.ts';
import { canAttend, sleepSnapshot } from './sleep-state.ts';
import { phoneAttentionContext } from './focus-state.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';

export interface ConnectionPlan {
  wish: string; wantToKnow: string[]; wantToShare: string[]; anticipation: string;
  nextReviewMinutes: number | null;
}
interface SavedPlan { revision:number; value:ConnectionPlan; at:number; dueAt:number|null; sourceId?:string; cutoff:number; messageCutoff:number }
const KEY='connection_plan';
export function validateConnectionPlan(value:unknown):ConnectionPlan {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('connection 须为自己的相处打算');
  const v=value as Record<string,unknown>;
  if(Object.keys(v).some(k=>!['wish','wantToKnow','wantToShare','anticipation','nextReviewMinutes'].includes(k)))throw new Error('相处打算包含未知字段');
  const text=(x:unknown,limit:number)=>{if(typeof x!=='string'||x.length>limit||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(x))throw new Error('相处打算须为简短自然文字');return x.trim();};
  const list=(x:unknown)=>{if(!Array.isArray(x)||x.length>3)throw new Error('每类相处念头最多三项');return [...new Set(x.map(t=>text(t,300)).filter(Boolean))];};
  if(v.nextReviewMinutes!==null&&(typeof v.nextReviewMinutes!=='number'||!Number.isFinite(v.nextReviewMinutes)||v.nextReviewMinutes<1||v.nextReviewMinutes>1440))throw new Error('相处复想间隔须为1至1440分钟或null');
  return {wish:text(v.wish,600),wantToKnow:list(v.wantToKnow),wantToShare:list(v.wantToShare),anticipation:text(v.anticipation,600),nextReviewMinutes:v.nextReviewMinutes as number|null};
}
function saved(store:Store,at:number):SavedPlan|undefined {
  const p=store.get<SavedPlan>(KEY);
  if(!p||p.at>at||p.cutoff!==(store.get<number>('narrative_context_cutoff')??0)||p.messageCutoff!==(store.get<number>('context_cutoff')??0))return;
  if(p.sourceId&&(!resolveFullMemoryEvidence(store,p.sourceId,at)||!sourceAllowsAutomaticRecall(store,p.sourceId,at)))return;
  return p;
}
/** One starting motive. Neither an emotion increment nor a promise to send. */
export function ensureConnectionPlan(store:Store,at:number):void {
  if(store.get(KEY)!==undefined&&store.get(KEY)!==null)return;
  const start=relationshipStartAudit(store);if(start.status!=='active'||start.kind==='none')return;
  store.set(KEY,{revision:at,value:{wish:'想更了解正在通信的对方，也让对方认识真实的我',
    wantToKnow:['对方平时喜欢把时间花在哪些事上'],wantToShare:['自己真正在意的兴趣，以及它对自己的意义'],
    anticipation:'有些期待下一次聊天；还不了解的事，慢慢从相处中认识',nextReviewMinutes:30},
    at,dueAt:at+30*60_000,cutoff:store.get<number>('narrative_context_cutoff')??0,messageCutoff:store.get<number>('context_cutoff')??0} satisfies SavedPlan);
}
export function connectionPlanContext(store:Store,at:number):ConnectionPlan|undefined {return saved(store,at)?.value;}
export function connectionPlanAudit(store:Store,at:number) {const p=saved(store,at);return p?{...p.value,updatedAt:p.at,nextReviewAt:p.dueAt}:null;}
/** Called only inside the accepted, awake character transaction. */
export function commitConnectionPlan(store:Store,value:ConnectionPlan,at:number,sourceId:string):void {
  const old=store.get<SavedPlan>(KEY);if(old?.sourceId===sourceId)return;
  const plan=validateConnectionPlan(value);
  store.set(KEY,{revision:Math.max(at,(old?.revision??0)+1),value:plan,at,sourceId,
    dueAt:plan.nextReviewMinutes===null?null:at+plan.nextReviewMinutes*60_000,
    cutoff:store.get<number>('narrative_context_cutoff')??0,messageCutoff:store.get<number>('context_cutoff')??0} satisfies SavedPlan);
}
const ready=(store:Store,at:number)=>!store.config.paused&&canAttend(store,at)&&sleepSnapshot(store,at).stage==='awake'&&phoneAttentionContext(store,at).mode!=='focused';
export function queueConnectionReview(store:Store,at:number):string|undefined {
  if(!ready(store,at))return;
  const p=saved(store,at);if(!p||p.dueAt===null||p.dueAt>at)return;
  const key=`connection-review:${p.revision}`;
  const prior=store.db.prepare('SELECT id,status FROM events WHERE dedup=?').get(key) as {id:string;status:string}|undefined;
  if(prior)return ['pending','running'].includes(prior.status)?prior.id:undefined;
  return store.enqueue('wake',{reason:'想起了自己对这段相处的期待，可以重新想想想聊什么、要不要联系，也可以继续自己的事。这不是收到新消息，也不证明对方此刻是否有空或如何看待自己。',connectionReview:p.revision},key,at).eventId;
}
export function connectionReviewStatus(store:Store,trigger:Observation,at:number):'none'|'ready'|'waiting'|'obsolete' {
  if(trigger.kind!=='wake'||!Object.hasOwn(trigger.body,'connectionReview'))return 'none';
  const p=saved(store,at);if(!p||p.revision!==trigger.body.connectionReview||p.dueAt===null||p.dueAt>at)return 'obsolete';
  const row=store.db.prepare('SELECT dedup,status FROM events WHERE id=?').get(trigger.id) as {dedup:string;status:string}|undefined;
  if(!row||row.dedup!==`connection-review:${p.revision}`||!['pending','running'].includes(row.status))return 'obsolete';
  return ready(store,at)?'ready':'waiting';
}
export const CONNECTION_INSTRUCTIONS=`
输出结构仍是四个同层字段：{"psychology":{"text":"此刻所想"},"speech":[],"actions":[],"nextWakeMinutes":30}。可选connection、memories、affect放在psychology内；condition和expression只能在affect内出现一次。speech、actions、nextWakeMinutes不放进psychology。
相处动机：喜欢、想念、想被了解本身就能让人想开口，不必伪装成工作进度汇报。含蓄是怎样靠近，不是总在结束聊天；可以接住亲近、好奇对方、分享自己，也可以请求一点安慰或直接说想聊。不要每次都用“你先忙”“不用回我”“回头说”替对方结束交流；只有实际知道需要空间、忙碌、睡觉，或自己确实要离开时才自然收尾。没有新事实也能谈已知兴趣、偏好、旧经历或当下感受，不需要编造素材。
当前明确的关系前提与彼此熟悉程度分开：网恋伴侣可以喜欢却还不了解，不能因为不熟便反复否认关系，也不能因为喜欢就假装了解对方。关系前提不证明任何从前的共同经历。亲近方式随性格与真实反馈变化：开始可能害羞、想展现好的一面；渐渐安心可表露笨拙、烦心和小脾气，但不是按聊天次数自动升级的阶段。直白、含蓄、自卑、幽默都可有温度，不能一律端着或套甜话模板。
没收到回复时可以期待、失落、胡思乱想，也能选择表达想念、轻轻撒娇或暂时放下；自己的担忧不等于对方已读、故意冷落或不喜欢。未知状态不能变成关系惩罚或自动累积生气，不用责备、测试忠诚、制造内疚、要求随时回应来换取亲近。想被哄可以诚实表达愿望，而非迫使对方负责。真实冲突按已知事实表达，修复后也保留个性。
可以用psychology.connection保存自己的持续相处打算：{wish:"此刻想怎样相处",wantToKnow:["还想自然了解的一方面"],wantToShare:["自己愿意分享的真实一面"],anticipation:"此刻主观期待或顾虑",nextReviewMinutes:30}。两类念头各0至3项，不是调查问卷、固定台词或关于对方的事实。只在确实改变时更新；nextReviewMinutes为1至1440或null，表示何时再想想，不是必发消息或要求对方回复的期限。一次复想后若还想以后再考虑，更新计划；想暂时放下可null。兴趣可延续也可改变，实际忙碌和睡眠优先。一次交流只挑自然相关的问题，已经知道的不重复问，适度分享自己，不连环盘问。
聊到作品和兴趣时，不为了亲近而声称自己也看过、去过、做过。只有实际已展开的资料或经历支持才这样说；不了解也能坦率好奇。未得知性别时在心理里也用对方，不猜他或她。
`;
export const PORTRAIT_INSTRUCTIONS=`
对方画像来自实际已读的交流：稳定且有意义的自述（称呼、生活背景、兴趣、偏好、边界等）用psychology.memories的user_fact记录，保留“对方说”的限定与自然主题，先进入近期记忆，由后台巩固按重要性归纳长期记忆；已经有的信息不反复写。临时吃饭、刚醒、暂时忙和逐步操作不变成永久性格。对同一方面的澄清要交代变化，不能把旧误解当事实；没有信息就留白，不推断性别、年龄、职业、作息等。印象与感受用understandings的person类型或relationships记录，使用正在通信的对方为稳定对象，写明具体方面、经历依据和暂时判断；它们不等于已证实的事实。重要或复杂认识在仔细思考时形成，轻松接话不必强行归纳。回想时按当下话题提取相关信息，不整份背诵、不曝光记录行为，也不每轮重问身份。
`;
