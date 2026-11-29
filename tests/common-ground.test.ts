import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { acquireMessage } from '../src/message-awareness.ts';
import { commonGroundAudit,commonGroundContext,commitCommonGround,initializeCommonGround,recordCommonGroundDelivery,resolveCommonGroundSources,validateCommonGroundUpdates,queryCommonGround } from '../src/common-ground.ts';
import type { CommonGroundCommitContext, CommonGroundUpdate } from '../src/common-ground.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z');
const base:CommonGroundUpdate={subject:'用户',topic:'明天的作品展',fact:'我已经告诉对方明天下午去看作品展，但还不知道对方是否理解或有兴趣。',status:'shared',reason:'这句话已经实际发送给对方。'};
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-common-ground-'));let store=new Store(dir);initializeCommonGround(store);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return{get store(){return store;},reopen(){store.close();store=new Store(dir);initializeCommonGround(store);}};}
function turn(store:Store,key:string,at=NOW):CommonGroundCommitContext{
  const eventId=store.enqueue('wake',{reason:'想起正在讨论的事。'},key,at).eventId,runId=`run:${key}`;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,3,?,'running','character')").run(runId,eventId,at);
  return {runId,triggerEventId:eventId,sourcesByUpdate:[[]],subjectBindings:{用户:'user',对方:'user',小岚:'npc-lan',岚:'npc-lan',小明:'npc-ming'},expectedStateVersion:3};
}
function finish(store:Store,ctx:CommonGroundCommitContext,at=NOW){store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(ctx.triggerEventId);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,ctx.runId);}
function speech(store:Store,ctx:CommonGroundCommitContext,at=NOW,to='user',text='我明天下午去看作品展。'){
  let id:number|undefined;
  if(to==='user')id=Number(store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'out',?,?,?)").run(ctx.runId,text,at,ctx.triggerEventId).lastInsertRowid);
  const source=`speech:${ctx.runId}`;appendNovel(store,{id:source,at,sourceEventId:ctx.triggerEventId,author:'character',kind:'speech',text,knownBy:['character',to],sourceIds:[],details:{to,disposition:to==='user'?'stored':'fictional',...(id?{messageId:id}:{})}});return {id,source};
}
function input(store:Store,key:string,at=NOW,read=false,text='你说的是明天下午的作品展吧，我知道了。'){
  const eventId=store.enqueue('user_message',{text},key,at).eventId;
  const id=Number(store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(key,text,at,eventId).lastInsertRowid);
  store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(eventId,id,at,'deep','deep_sleep');
  if(read){acquireMessage(store,eventId,at,`read:${key}`);store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);}
  return{eventId,id,source:`event:${eventId}`};
}
function initial(store:Store){const ctx=turn(store,'initial');const sent=speech(store,ctx);recordCommonGroundDelivery(store,[sent.id!],NOW);ctx.sourcesByUpdate=[[sent.source]];store.transaction(()=>{commitCommonGround(store,[base],ctx,NOW);finish(store,ctx);});return{ctx,sent};}

test('outbox is not delivery and delivery does not establish reading, understanding or agreement',t=>{
  const f=fixture(t),ctx=turn(f.store,'first'),sent=speech(f.store,ctx);ctx.sourcesByUpdate=[[sent.source]];
  assert.throws(()=>commitCommonGround(f.store,[base],ctx,NOW),/入箱不等于送达/);
  assert.equal(recordCommonGroundDelivery(f.store,[sent.id!],NOW),1);assert.equal(recordCommonGroundDelivery(f.store,[sent.id!],NOW),0);
  assert.throws(()=>commitCommonGround(f.store,[{...base,status:'acknowledged'}],ctx,NOW),/对方回应/);
  assert.equal(commitCommonGround(f.store,[base],ctx,NOW),1);assert.equal(commonGroundContext(f.store,'',NOW).entries.length,0,'running turn is not accepted');finish(f.store,ctx);
  assert.equal(commitCommonGround(f.store,[base],ctx,NOW),0);f.reopen();
  assert.deepEqual(commonGroundContext(f.store,'作品展',NOW).entries,[{...Object.fromEntries(Object.entries(base).filter(([key])=>key!=='evidence')),at:NOW}]);
  for(const host of [ctx.runId,ctx.triggerEventId,sent.source,'source_ids'])assert.equal(JSON.stringify(commonGroundContext(f.store,'',NOW)).includes(host),false);
});

test('acknowledgment requires actually read speech from that person, never an unread input or our thought',t=>{
  const f=fixture(t),ctx=turn(f.store,'ack',NOW+1),received=input(f.store,'incoming');ctx.sourcesByUpdate=[[received.source]];
  const update={...base,status:'acknowledged' as const,fact:'对方回复说知道了明天下午的作品展，是否赞同和参加仍未知。'};
  assert.throws(()=>commitCommonGround(f.store,[update],ctx,NOW+1),/未读/);
  acquireMessage(f.store,received.eventId,NOW+1,'actual-read');f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(received.eventId);
  assert.throws(()=>commitCommonGround(f.store,[{...update,subject:'小岚'}],ctx,NOW+1),/该对象/);
  assert.equal(commitCommonGround(f.store,[update],ctx,NOW+1),1);finish(f.store,ctx,NOW+1);
  const own=turn(f.store,'own',NOW+2);appendNovel(f.store,{id:'my-imagination',at:NOW+2,sourceEventId:own.triggerEventId,author:'character',kind:'psychology',text:'我猜他大概知道了。',knownBy:['character'],sourceIds:[]});own.sourcesByUpdate=[['my-imagination']];
  assert.throws(()=>commitCommonGround(f.store,[{...update,topic:'另一件事'}],own,NOW+2),/对方回应/);
  assert.equal(commitCommonGround(f.store,[{...update,topic:'另一件事',status:'uncertain'}],own,NOW+2),1,'private uncertainty is not promoted to their knowledge');
});

test('NPC direct hearing identifies one speaker and rejects omniscient or ambiguous scenes',t=>{
  const f=fixture(t),ctx=turn(f.store,'npc');
  const make=(id:string,actors:string[],sense:string,knownBy=['character'])=>appendNovel(f.store,{id,at:NOW,sourceEventId:ctx.triggerEventId,author:'perception',kind:'perception',text:'小岚说她听说过这个展览。',knownBy,sourceIds:[],details:{actorIds:actors,sense}});
  const update={...base,subject:'小岚',status:'claimed' as const,fact:'小岚自称听说过展览，我还不知道她具体了解哪些内容。'};
  for(const [id,actors,sense,known] of [['many',['npc-lan','npc-ming'],'hearing',['character']],['sight',['npc-lan'],'sight',['character']],['private',['npc-lan'],'hearing',['npc-lan']]] as const){make(id,[...actors],sense,[...known]);assert.throws(()=>commitCommonGround(f.store,[update],{...ctx,sourcesByUpdate:[[id]]},NOW));}
  make('heard',['npc-lan'],'hearing');assert.equal(commitCommonGround(f.store,[update],{...ctx,sourcesByUpdate:[['heard']]},NOW),1);finish(f.store,ctx);
  assert.equal(commonGroundContext(f.store,'',NOW).entries[0].status,'claimed');
});

test('revisions require the exact actually expanded current background and preserve its dependencies',t=>{
  const f=fixture(t),first=initial(f.store),ctx=turn(f.store,'respond',NOW+1),received=input(f.store,'response',NOW+1,true);
  ctx.sourcesByUpdate=[[received.source]];const next={...base,revises:base.fact,status:'acknowledged' as const,fact:'对方明确回应了展览时间，但没有表示会一起去。',reason:'对方复述了明天下午的安排。'};
  assert.throws(()=>commitCommonGround(f.store,[next],ctx,NOW+1),/实际展开/);
  const shown=commonGroundContext(f.store,'',NOW).entries;ctx.visibleRevisions=shown;
  next.subject='对方'; // Same known person, natural alias must not prevent revision.
  assert.equal(commitCommonGround(f.store,[next],ctx,NOW+1),1);finish(f.store,ctx,NOW+1);
  const current=commonGroundContext(f.store,'',NOW+1).entries[0];assert.equal(current.fact,next.fact);
  assert.deepEqual(resolveCommonGroundSources(f.store,current,NOW+1).sort(),[first.sent.source,received.source].sort());
  const audit=commonGroundAudit(f.store,{now:NOW+1});assert.equal(audit[0].previousFact,base.fact);assert.equal(audit[1].current,false);
  assert.throws(()=>resolveCommonGroundSources(f.store,shown[0],NOW+1),/改变/);
});

test('recall-only and revoked corrections never resurrect obsolete common background',t=>{
  const f=fixture(t);initial(f.store);const ctx=turn(f.store,'new',NOW+1),received=input(f.store,'new-input',NOW+1,true);ctx.sourcesByUpdate=[[received.source]];ctx.visibleRevisions=commonGroundContext(f.store,'',NOW).entries;
  commitCommonGround(f.store,[{...base,revises:base.fact,status:'acknowledged',fact:'对方已回应作品展时间。'}],ctx,NOW+1);finish(f.store,ctx,NOW+1);
  f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('private','recall_only',JSON.stringify([received.source]),'暂不自动想起',NOW+2,1);
  assert.equal(commonGroundContext(f.store,'',NOW+2).entries.length,0);assert.equal(commonGroundContext(f.store,'',NOW+2,{automatic:false}).entries.length,1);
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(received.source,'removed',NOW+3);
  assert.equal(commonGroundContext(f.store,'',NOW+3,{automatic:false}).entries.length,0);assert.equal(commonGroundAudit(f.store,{now:NOW+3})[0].available,false);
});

test('stale source hashes, unaccepted run and failed transaction cannot establish common knowledge',t=>{
  const f=fixture(t),ctx=turn(f.store,'stale'),received=input(f.store,'legacy',NOW,true);ctx.sourcesByUpdate=[[received.source]];
  const update={...base,status:'claimed' as const};
  assert.throws(()=>commitCommonGround(f.store,[update],{...ctx,expectedStateVersion:4},NOW),/版本/);
  assert.throws(()=>f.store.transaction(()=>{commitCommonGround(f.store,[update],ctx,NOW);throw new Error('stale state');}),/stale state/);assert.equal(commonGroundAudit(f.store).length,0);
  commitCommonGround(f.store,[update],ctx,NOW);finish(f.store,ctx);
  f.store.db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(ctx.runId);assert.equal(commonGroundContext(f.store,'',NOW).entries.length,0);
  f.store.db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(ctx.runId);
  // Legacy event evidence is mutable; preserve the exact version rather than accepting replacement text.
  const legacy=f.store.enqueue('user_message',{text:'我听过这个展。'},'raw-legacy',NOW+1).eventId;f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(legacy);
  const next=turn(f.store,'legacy-version',NOW+1);next.sourcesByUpdate=[[`event:${legacy}`]];
  commitCommonGround(f.store,[{...update,topic:'另一次展览'}],next,NOW+1);finish(f.store,next,NOW+1);
  f.store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify({text:'我从没听过这个展。'}),legacy);
  assert.equal(commonGroundContext(f.store,'',NOW+1).entries.length,1);
});

test('bounded selection omits complete items rather than stripping uncertainty and disallows identity collisions',t=>{
  const f=fixture(t),ctx=turn(f.store,'long'),received=input(f.store,'actual',NOW,true);ctx.sourcesByUpdate=[[received.source]];
  const update={...base,status:'claimed' as const,fact:'我暂时只知道这是对方自己的说法，不能把它当成已经理解或同意。'.repeat(30)};
  assert.throws(()=>commitCommonGround(f.store,[update],{...ctx,subjectBindings:{用户:'user', ' 用户 ':'npc-lan'}},NOW),/无歧义/);
  commitCommonGround(f.store,[update],ctx,NOW);finish(f.store,ctx);
  assert.deepEqual(commonGroundContext(f.store,'',NOW,{maxBytes:128}),{entries:[],omitted:1});
  assert.equal(commonGroundContext(f.store,'',NOW,{maxBytes:8000}).entries[0].fact,update.fact);
  const another=turn(f.store,'other',NOW+1);another.sourcesByUpdate=[[received.source]];
  assert.throws(()=>commitCommonGround(f.store,[{...base,status:'uncertain'}],{...another,subjectBindings:{用户:'npc-lan'}},NOW+1),/跨人物/);
  assert.throws(()=>recordCommonGroundDelivery(f.store,[received.id],NOW),/真实存在/);
  for(const change of [{status:'understood'},{subjectId:'user'},{evidence:[{id:'raw'}]}])assert.throws(()=>validateCommonGroundUpdates([{...base,...change}]));
});

test('deliberate recall pages complete items and preserves current versus past background with recall-only access',t=>{
  const f=fixture(t);initial(f.store);const current=commonGroundContext(f.store,'',NOW).entries[0];
  const ctx=turn(f.store,'new-view',NOW+1),received=input(f.store,'reply',NOW+1,true);ctx.sourcesByUpdate=[[received.source]];ctx.visibleRevisions=[current];
  commitCommonGround(f.store,[{...base,status:'acknowledged',revises:base.fact,fact:'对方明确回应了展览时间。'}],ctx,NOW+1);finish(f.store,ctx,NOW+1);
  f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('deliberate','recall_only',JSON.stringify([received.source]),'按需回想',NOW+2,1);
  const first=queryCommonGround(f.store,{subject:'对方',mode:'history',limit:1},NOW+2);assert.equal(first.total,2);assert.equal(first.entries[0].current,true);assert.equal(first.nextOffset,1);
  const second=queryCommonGround(f.store,{subject:'用户',mode:'history',limit:1,offset:1},NOW+2);assert.equal(second.entries[0].current,false);assert.equal(second.hasMore,false);
  assert.deepEqual(resolveCommonGroundSources(f.store,first.entries[0],NOW+2).sort(),first.entries[0].sourceIds.sort());
  assert.throws(()=>resolveCommonGroundSources(f.store,second.entries[0],NOW+2),/改变/);
  assert.equal(queryCommonGround(f.store,{subject:'小岚'},NOW+2).total,0);assert.equal(queryCommonGround(f.store,{query:'展览时间'},NOW+2).total,1);
  assert.throws(()=>queryCommonGround(f.store,{subject:'用户',offset:3},NOW+2),/结果已变化/);
});

test('same-time explanation-only revision invalidates old common-ground receipt',t=>{
  const f=fixture(t),first=initial(f.store),old=commonGroundContext(f.store,'',NOW).entries[0],ctx=turn(f.store,'same-clock');
  ctx.sourcesByUpdate=[[first.sent.source]];ctx.visibleRevisions=[old];
  commitCommonGround(f.store,[{...base,reason:'只能证明本机显示过，没有阅读和理解回执。',revises:base.fact}],ctx,NOW);finish(f.store,ctx);
  const latest=commonGroundContext(f.store,'',NOW).entries[0];assert.equal(latest.fact,old.fact);assert.equal(latest.at,old.at);
  assert.throws(()=>resolveCommonGroundSources(f.store,old,NOW),/改变/);assert.deepEqual(resolveCommonGroundSources(f.store,latest,NOW),[first.sent.source]);
});

test('relationship agreement requires two actual sides, including delivery and reading, and remains auditable after restart',t=>{
  const f=fixture(t),ctx=turn(f.store,'relationship'),sent=speech(f.store,ctx,NOW,'user','我喜欢你，愿意和我正式交往吗？');
  const received=input(f.store,'accept',NOW,false,'我也喜欢你，愿意和你正式交往。');
  const update:CommonGroundUpdate={subject:'对方',topic:'我们如何相处',fact:'我们明确同意正式交往。',reason:'我先提出正式交往，对方明确答应。',status:'acknowledged',agreement:'relationship'};
  for(const status of ['shared','claimed','uncertain'])assert.throws(()=>validateCommonGroundUpdates([{...update,status}]),/双方明确/);
  ctx.sourcesByUpdate=[[sent.source]];recordCommonGroundDelivery(f.store,[sent.id!],NOW);
  assert.throws(()=>commitCommonGround(f.store,[update],ctx,NOW),/对方回应/,'our delivered confession cannot stand in for their reply');
  ctx.sourcesByUpdate=[[sent.source,received.source]];
  assert.throws(()=>commitCommonGround(f.store,[update],ctx,NOW),/未读/);
  acquireMessage(f.store,received.eventId,NOW,'actually-read');
  ctx.sourcesByUpdate=[[received.source]];
  assert.throws(()=>commitCommonGround(f.store,[update],ctx,NOW),/自己已实际送达/,'their words alone cannot invent our agreement');
  ctx.sourcesByUpdate=[[sent.source,received.source]];
  f.store.db.prepare('DELETE FROM common_ground_delivery WHERE message_id=?').run(sent.id!);
  assert.throws(()=>commitCommonGround(f.store,[update],ctx,NOW),/自己已实际送达/);
  recordCommonGroundDelivery(f.store,[sent.id!],NOW);
  assert.equal(commitCommonGround(f.store,[update],ctx,NOW),1);finish(f.store,ctx);f.reopen();
  const shown=commonGroundContext(f.store,'正式交往',NOW).entries[0];
  assert.equal(shown.agreement,'relationship');
  assert.deepEqual(resolveCommonGroundSources(f.store,shown,NOW).sort(),[sent.source,received.source].sort());
  assert.equal(commonGroundAudit(f.store,{now:NOW})[0].agreement,'relationship');
});

test('nickname agreement does not imply a romantic identity and a later withdrawal revises the agreement',t=>{
  const f=fixture(t),ctx=turn(f.store,'nickname'),sent=speech(f.store,ctx,NOW,'user','我以后叫你小禾好吗？');
  recordCommonGroundDelivery(f.store,[sent.id!],NOW);
  const received=input(f.store,'nickname-yes',NOW,true,'可以，叫我小禾就好。');
  const update:CommonGroundUpdate={subject:'用户',topic:'对方希望的称呼',fact:'对方同意我叫小禾，关系身份没有因此改变。',status:'acknowledged',reason:'我询问称呼，对方明确答应。',agreement:'nickname'};
  ctx.sourcesByUpdate=[[sent.source,received.source]];commitCommonGround(f.store,[update],ctx,NOW);finish(f.store,ctx);
  const old=commonGroundContext(f.store,'',NOW).entries[0];assert.equal(old.agreement,'nickname');
  const next=turn(f.store,'withdraw',NOW+1),withdrawn=input(f.store,'withdraw-name',NOW+1,true,'以后请叫我全名，不用小禾了。');
  next.sourcesByUpdate=[[withdrawn.source]];next.visibleRevisions=[old];
  commitCommonGround(f.store,[{subject:'用户',topic:update.topic,fact:'对方现在要求使用全名，先前的小禾称呼已撤回。',status:'claimed',reason:'对方明确提出了新的称呼要求。',revises:update.fact}],next,NOW+1);finish(f.store,next,NOW+1);f.reopen();
  const current=commonGroundContext(f.store,'',NOW+1).entries[0];assert.equal(current.agreement,undefined);
  assert.match(current.fact,/已撤回/);
  assert.equal(queryCommonGround(f.store,{subject:'用户',mode:'history'},NOW+1).entries.find(item=>!item.current)?.agreement,'nickname');
});
