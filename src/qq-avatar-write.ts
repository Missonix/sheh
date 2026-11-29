import type { Store } from './store.ts';

const manualIntentKey = 'qq_avatar_manual_intent';
const queues = new Map<string,Promise<void>>();
const manualPending = new Map<string,number>();

export class QqAvatarSuperseded extends Error {
  constructor(){ super('已有单独选择头像的操作，本次资料审视保留现状。'); }
}

function serialized<T>(store:Store, run:()=>Promise<T>):Promise<T> {
  const prior = queues.get(store.dir) ?? Promise.resolve();
  const result = prior.then(run);
  const settled = result.then(()=>{},()=>{});
  queues.set(store.dir,settled);
  void settled.then(()=>{
    if (queues.get(store.dir)===settled) queues.delete(store.dir);
  });
  return result;
}

/** The introduction takes one look at a new account. An explicit avatar choice
 * made for that account takes precedence, even across a worker restart. */
export function captureQqAvatarReview(store:Store) {
  const actionId = store.get<string>(manualIntentKey);
  const receipt = actionId ? store.get<{status:string}>(`qq_avatar_action:${actionId}`) : null;
  const previouslyChosen = !!store.get<{assetId?:string}>('qq_avatar_current')?.assetId ||
    !!receipt && ['sending','succeeded','unknown'].includes(receipt.status);
  const queued = !!store.db.prepare("SELECT 1 FROM actions WHERE tool='set_qq_avatar' AND status IN ('requested','running') LIMIT 1").get();
  return {actionId, manualChoice:previouslyChosen || queued || manualPending.has(store.dir)};
}

export function withReviewedQqAvatarWrite<T>(store:Store, reviewed:ReturnType<typeof captureQqAvatarReview>, submit:()=>Promise<T>):Promise<T> {
  return serialized(store,async()=>{
    assertQqAvatarReviewCurrent(store,reviewed);
    return submit();
  });
}

export function assertQqAvatarReviewCurrent(store:Store,reviewed:ReturnType<typeof captureQqAvatarReview>):void{
  const current=captureQqAvatarReview(store);
  if(reviewed.manualChoice||current.manualChoice||reviewed.actionId!==current.actionId)throw new QqAvatarSuperseded();
}

export async function withManualQqAvatarWrite<T>(store:Store,actionId:string,run:()=>Promise<T>):Promise<T> {
  store.set(manualIntentKey,actionId);
  manualPending.set(store.dir,(manualPending.get(store.dir)??0)+1);
  try {
    return await serialized(store,run);
  } finally {
    const count=manualPending.get(store.dir)!-1;
    if (count) manualPending.set(store.dir,count);
    else manualPending.delete(store.dir);
  }
}
