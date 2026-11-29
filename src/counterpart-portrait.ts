import type { Store } from './store.ts';
import {qqPrivateIntroductionContext} from './qq-introductions.ts';
import { visibleMemoryItems } from './memory-store.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { understandingContext, searchUnderstandings } from './understanding.ts';
import { relationshipContext } from './relationship.ts';

const SUBJECT='正在通信的对方';
/** A projection of existing memories, not a second unsourced profile database. */
export function counterpartPortrait(store:Store,at:number,options:{currentUserEventId?:string;automatic?:boolean}={}) {
  const all=visibleMemoryItems(store,at,options.currentUserEventId).filter(m=>m.kind==='user_fact'&&
    m.layer!=='archive'&&(m.validUntil===null||m.validUntil===undefined||m.validUntil>at)&&
    (!options.automatic||m.ownerSet||m.sourceIds.every(id=>sourceAllowsAutomaticRecall(store,id,at))))
    .sort((a,b)=>b.updatedAt-a.updatedAt);
  // These are reported facts. Model confidence never makes them independently verified.
  const facts=all.slice(0,options.automatic?8:80).map(m=>({content:m.content,topic:m.topic,layer:m.layer,
    at:m.occurredAt,updatedAt:m.updatedAt,confidence:m.confidence,sourceIds:m.sourceIds,
    origin:m.ownerSet?'管理员明确提供':'对方的自述',retention:m.retention}));
  const impressions=understandingContext(store,'',at,{subject:SUBJECT,kind:'person',limit:8,maxBytes:6000,currentUserEventId:options.currentUserEventId}).subjects;
  const relationships=relationshipContext(store,SUBJECT,at,{limit:12,maxBytes:8000,currentUserEventId:options.currentUserEventId}).entries.filter(e=>e.subject===SUBJECT);
  return {subject:SUBJECT,facts,impressions,relationships,omitted:Math.max(0,all.length-facts.length),
    ...(options.automatic?{}:{history:searchUnderstandings(store,{subject:SUBJECT,kind:'person',limit:20},at,{currentUserEventId:options.currentUserEventId}).entries}),
    note:'这是角色目前知道和理解的对方；自述不等于独立证实，印象可以修正，未了解的信息保持未知。'};
}
/** Small natural snapshot. Evidence, revisions and identifiers remain in host audit. */
export function counterpartMaterials(store:Store,at:number,currentUserEventId?:string) {
  const profile=counterpartPortrait(store,at,{currentUserEventId,automatic:true});
  const reports=currentUserEventId?qqPrivateIntroductionContext(store,currentUserEventId):[];
  const privateReport=reports.length?{qqPrivateIntroductions:'以下只是邀请人在这段私聊中对群友的转述，尚未经本人证实。\n'
    +reports.map(r=>JSON.stringify(r)).join('\n')}:{};
  const lines=['关于正在通信的对方，已经知道与尚不确定的事：'];let bytes=0;
  for(const line of [
    ...profile.facts.map(f=>`${f.origin}（${f.layer==='long'?'已整理的记忆':'近期了解到'}）：${f.content}`),
    ...profile.impressions.filter(i=>i.latestContent!=='not_loaded').map(i=>`我的看法${i.aspect?' · '+i.aspect:''}（仍可改变）：${i.latest}`),
  ]) {const size=Buffer.byteLength(line);if(bytes+size>5000)continue;lines.push(line);bytes+=size;}
  if(lines.length===1)return {...privateReport,counterpart:undefined,counterpartEvidence:undefined};
  lines.push('这些只是已展开的一部分；其余按当前话题回想。没有提到不等于对方没有这些经历。');
  return {...privateReport,counterpart:lines.join('\n'),counterpartEvidence:{facts:profile.facts,impressions:profile.impressions}};
}

export function counterpartContext(store:Store,at:number,currentUserEventId?:string):string|undefined {return counterpartMaterials(store,at,currentUserEventId).counterpart;}
