import type { Store } from './store.ts';
import type { Observation } from './types.ts';
import type { ConnectionPlan } from './connection-plan.ts';
import { channelBinding } from './channel-runtime.ts';
import { canAttend } from './sleep-state.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';

const day=86_400_000;
const thoughts = {
  how_people_met:'有点好奇，邀请我进群的这个人当初是怎么认识大家的',
  shared_interests:'有点好奇，当初是什么共同爱好让邀请我的这个人和群里的人玩到了一起',
  group_customs:'有点好奇，邀请我进群的这个人自己最喜欢群里的什么'
};

/** A private conversation may surface a curiosity the character actually formed.
 * Nothing is scheduled or sent. The same retry gets the same thought. */
export function withInviterTopic(store:Store,trigger:Observation,now:number,plan:ConnectionPlan|undefined):ConnectionPlan|undefined {
  const privateInput=trigger.kind==='user_message' && trigger.body.channel==='qq';
  const relationshipReview=trigger.kind==='wake' && Object.hasOwn(trigger.body,'connectionReview');
  if ((!privateInput && !relationshipReview) || !canAttend(store,now)) return plan;
  const binding=channelBinding(store);
  if (!binding?.peerId || !binding.groupIds?.some(id=>binding.groupInviters?.[id]===binding.peerId)) return plan;
  if(privateInput && !store.db.prepare("SELECT 1 FROM qq_person_messages WHERE event_id=? AND bot_id=? AND account_id=? AND group_id='' AND seen_at<=?")
    .get(trigger.id,binding.botId,binding.peerId,now))return plan;

  const topics=store.db.prepare(`SELECT c.event_id,c.group_id,c.kind,p.private_event_id
    FROM qq_group_curiosities c LEFT JOIN qq_inviter_topic_offers p ON p.curiosity_id=c.event_id
    WHERE c.inviter_id=? AND c.created_at BETWEEN ? AND ? AND (p.private_event_id IS NULL OR p.private_event_id=?)
    ORDER BY (p.private_event_id IS NOT NULL) DESC,c.created_at DESC`).all(binding.peerId,now-3*day,now,trigger.id) as
    {event_id:string;group_id:string;kind:string;private_event_id:string|null}[];
  const next=topics.find(c=>binding.groupIds!.includes(c.group_id)&&binding.groupInviters?.[c.group_id]===binding.peerId
    &&Object.hasOwn(thoughts,c.kind)&&sourceAllowsAutomaticRecall(store,c.event_id,now));
  if(!next)return plan;
  if(!next.private_event_id){
    // Leave space for their own relationship. Merely receiving more group
    // messages must not turn each private reply into another interview.
    if(store.db.prepare('SELECT 1 FROM qq_inviter_topic_offers WHERE offered_at>? LIMIT 1').get(now-day))return plan;
    store.db.prepare('INSERT INTO qq_inviter_topic_offers(curiosity_id,private_event_id,offered_at) VALUES(?,?,?)').run(next.event_id,trigger.id,now);
  }
  const thought=thoughts[next.kind as keyof typeof thoughts]+'。聊得顺时可以顺口聊到；眼下更想聊别的，就先放着。';
  const base=plan??{wish:'',wantToKnow:[],wantToShare:[],anticipation:'',nextReviewMinutes:null};
  return {...base,wantToKnow:[...base.wantToKnow.slice(0,2),thought]};
}
