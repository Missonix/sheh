import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
import {appendNovel} from '../src/narrative-store.ts';
import {commitUnderstandings} from '../src/understanding.ts';
import type {SubjectiveEvidenceCatalog,SubjectiveEvidenceItem} from '../src/character-evidence.ts';
import {assertUnderstandingReviewCurrent,buildUnderstandingReview,commitUnderstandingReview,fitUnderstandingReview,initializeUnderstandingReviewStorage,UnderstandingReviewStaleError,validateUnderstandingReviewResult} from '../src/understanding-review.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z');
const MINUTE=60_000;
function fixture(){const dir=mkdtempSync(join(tmpdir(),'ssai-understanding-review-'));let store=new Store(dir);initializeUnderstandingReviewStorage(store);return {get store(){return store;},reopen(){store.close();store=new Store(dir);initializeUnderstandingReviewStorage(store);},close(){store.close();rmSync(dir,{recursive:true,force:true});}};}
function turn(store:Store,key:string,at=NOW){
  const eventId=store.enqueue('observation',{observations:[]},key,at).eventId;store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const runId='run:'+key;store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  return {runId,eventId};
}
function perception(store:Store,key:string,text='店里的阿姨发现我落下了零钱，特意走出来还给我。',at=NOW):SubjectiveEvidenceItem {
  const {eventId}=turn(store,key,at),id='perception:'+key;
  appendNovel(store,{id,at,sourceEventId:eventId,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[]});
  return {text,source:'perception',sourceIds:[id],current:true};
}
function message(store:Store,key:string,text='我不太喜欢被突然开玩笑，之前有过不舒服的经历。',read=true,at=NOW):SubjectiveEvidenceItem {
  const eventId=store.enqueue('user_message',{text},key,at).eventId;
  const receipt=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run('batch:'+key,text,at,eventId);
  store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,read_at,stage_at_arrival,decision) VALUES (?,?,?,?,'awake',?)").run(eventId,receipt.lastInsertRowid,at,read?at:null,read?'direct_read':'awaiting_inspection');
  return {text,source:'user',sourceIds:['event:'+eventId],current:true};
}
const catalog=(...items:SubjectiveEvidenceItem[]):SubjectiveEvidenceCatalog=>({items});
function queued(store:Store,items:SubjectiveEvidenceItem[]){return buildUnderstandingReview(store,NOW,undefined,{evidence:catalog(...items),minPerceptionBatch:1});}

test('current external experiences queue once and survive restart without creating a model event',()=>{
  const f=fixture();try{
    const item=message(f.store,'first'),events=Number(f.store.db.prepare('SELECT count(*) n FROM events').get()!.n);
    const prepared=queued(f.store,[item])!;assert.equal(prepared.context.experiences[0].text,item.text);
    assert.equal(prepared.context.experiences[0].at,'2026-09-23 16:00:00');
    for(const value of ['sourceIds',item.sourceIds[0],'receipt','run:'])assert.ok(!JSON.stringify(prepared.context).includes(value));
    queued(f.store,[item]);f.reopen();const again=queued(f.store,[item])!;
    assert.equal(again.receipt.key,prepared.receipt.key);assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_queue').get()!.n,1);
    assert.equal(Number(f.store.db.prepare('SELECT count(*) n FROM events').get()!.n),events);
  }finally{f.close();}
});

test('unread, historical, derived, dream and omniscient material cannot enter review',()=>{
  const f=fixture();try{
    const unread=message(f.store,'unread','未读的秘密',false),historical=perception(f.store,'historical');historical.current=false;
    const derived={...perception(f.store,'derived'),derived:true};
    const {eventId}=turn(f.store,'dream');appendNovel(f.store,{id:'dream-source',at:NOW,sourceEventId:eventId,author:'character',kind:'dream',text:'我梦见对方答应和我见面。',knownBy:['character'],sourceIds:[]});
    const fakeDream:SubjectiveEvidenceItem={source:'perception',sourceIds:['dream-source'],text:'我梦见对方答应和我见面。',current:true};
    appendNovel(f.store,{id:'world-hidden',at:NOW,sourceEventId:eventId,author:'narrator',kind:'world',text:'别人内心其实在欺骗我。',knownBy:['narrator'],sourceIds:[]});
    const omniscient:SubjectiveEvidenceItem={source:'perception',sourceIds:['world-hidden'],text:'别人内心其实在欺骗我。',current:true};
    assert.equal(queued(f.store,[unread,historical,derived,fakeDream,omniscient]),undefined);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_queue').get()!.n,0);
  }finally{f.close();}
});

test('ordinary perceptions batch or wait for an existing later turn; no history scanning',()=>{
  const f=fixture();try{
    const first=perception(f.store,'first');assert.equal(buildUnderstandingReview(f.store,NOW,undefined,{evidence:catalog(first)}),undefined);
    assert.equal(buildUnderstandingReview(f.store,NOW+29*MINUTE),undefined);
    assert.equal(buildUnderstandingReview(f.store,NOW+30*MINUTE)!.context.experiences.length,1);
    const second=perception(f.store,'second','公交车按新公布的时间准时到站。'),third=perception(f.store,'third','街角的小店贴了暂停营业的通知。');
    assert.equal(buildUnderstandingReview(f.store,NOW,undefined,{evidence:catalog(second,third)})!.context.experiences.length,3);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_receipts').get()!.n,0);
  }finally{f.close();}
});

test('unchanged is explicit and durable, not forced positive understanding',()=>{
  const f=fixture();try{
    const item=message(f.store,'input'),prepared=queued(f.store,[item])!,ctx=turn(f.store,'review');
    assert.deepEqual(commitUnderstandingReview(f.store,prepared,{outcome:'unchanged',reason:'这次只是重复说明，没有改变之前对她边界的理解。'},ctx,NOW),{outcome:'unchanged',duplicate:false});
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_journal').get()!.n,0);
    f.reopen();assert.equal(queued(f.store,[item]),undefined);
    assert.deepEqual(commitUnderstandingReview(f.store,prepared,{outcome:'unchanged',reason:'重复回执'},ctx,NOW),{outcome:'unchanged',duplicate:true});
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_receipts').get()!.n,1);
  }finally{f.close();}
});

test('missing and deferred response retain a bounded pending review without interrupting the reply',()=>{
  const f=fixture();try{
    const prepared=queued(f.store,[message(f.store,'input')])!,ctx=turn(f.store,'first-review');
    assert.equal(commitUnderstandingReview(f.store,prepared,undefined,ctx,NOW)!.outcome,'deferred');
    assert.equal(buildUnderstandingReview(f.store,NOW+14*MINUTE),undefined);
    const retry=buildUnderstandingReview(f.store,NOW+15*MINUTE)!;assert.ok(retry);
    assert.equal(commitUnderstandingReview(f.store,retry,{outcome:'deferred',reason:'还需要实际相处才能判断。'},turn(f.store,'next-review',NOW+15*MINUTE),NOW+15*MINUTE)!.outcome,'deferred');
    assert.equal(buildUnderstandingReview(f.store,NOW+44*MINUTE),undefined);assert.ok(buildUnderstandingReview(f.store,NOW+45*MINUTE));
    assert.equal(f.store.db.prepare('SELECT explicit FROM understanding_review_receipts ORDER BY seq LIMIT 1').get()!.explicit,0);
  }finally{f.close();}
});

test('changed requires a genuinely committed understanding of a reviewed source',()=>{
  const f=fixture();try{
    const item=perception(f.store,'input'),prepared=queued(f.store,[item])!,ctx=turn(f.store,'review');
    assert.throws(()=>commitUnderstandingReview(f.store,prepared,{outcome:'changed',reason:'我觉得她很善意。'},ctx,NOW),/实际留下/);
    const unrelated=perception(f.store,'unrelated','隔壁来了一个陌生人。');
    commitUnderstandings(f.store,[{subject:'陌生人',kind:'person',text:'我还不了解这个人。'}],{runId:ctx.runId,triggerEventId:ctx.eventId,sourceIds:unrelated.sourceIds},NOW);
    assert.throws(()=>commitUnderstandingReview(f.store,prepared,{outcome:'changed',reason:'我改了别的认识。'},ctx,NOW),/实际留下/);
    commitUnderstandings(f.store,[{subject:'小店阿姨',kind:'person',text:'她特意把零钱还给我，这次举动让我感到她待人善意，但我还不熟悉她。'}],{runId:ctx.runId,triggerEventId:ctx.eventId,sourceIds:item.sourceIds},NOW);
    assert.equal(commitUnderstandingReview(f.store,prepared,{outcome:'changed',reason:'这次还零钱的举动让我更愿意信任她。'},ctx,NOW)!.outcome,'changed');
  }finally{f.close();}
});

test('background consolidation has no authority to submit a review',()=>{
  const f=fixture();try{
    const prepared=queued(f.store,[message(f.store,'input')])!,ctx=turn(f.store,'background');f.store.db.prepare("UPDATE runs SET purpose='memory' WHERE id=?").run(ctx.runId);
    assert.throws(()=>commitUnderstandingReview(f.store,prepared,{outcome:'unchanged',reason:'后台做出了判断。'},ctx,NOW),/后台整理不能/);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_receipts').get()!.n,0);
  }finally{f.close();}
});

test('suppression, reset and same-timestamp source mutation invalidate an in-flight review',()=>{
  for(const mutation of ['suppression','reset','text'] as const){
    const f=fixture();try{
      const item=perception(f.store,'input'),prepared=queued(f.store,[item])!,ctx=turn(f.store,'review');
      if(mutation==='suppression')f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(item.sourceIds[0],'removed',NOW);
      else if(mutation==='reset')f.store.set('narrative_context_cutoff',1);
      else{const row=f.store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(item.sourceIds[0]) as {body:string};const data=JSON.parse(row.body);data.text='这段经历后来被修正。';f.store.db.exec('DROP TRIGGER novel_no_update');f.store.db.prepare('UPDATE narrative_entries SET body=? WHERE id=?').run(JSON.stringify(data),item.sourceIds[0]);}
      assert.throws(()=>assertUnderstandingReviewCurrent(f.store,prepared,NOW),UnderstandingReviewStaleError);
      assert.throws(()=>commitUnderstandingReview(f.store,prepared,{outcome:'unchanged',reason:'还是原来的认识。'},ctx,NOW),UnderstandingReviewStaleError);
      assert.equal(buildUnderstandingReview(f.store,NOW),undefined);
      assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_receipts').get()!.n,0);
    }finally{f.close();}
  }
});

test('source quote, final fit and actual-read boundary are checked rather than guessed',()=>{
  const f=fixture();try{
    const item=message(f.store,'input','第一行。\n第二行。');
    assert.equal(queued(f.store,[{...item,text:'我没有实际说过的话。'}]),undefined);
    const prepared=queued(f.store,[item])!;
    assert.equal(fitUnderstandingReview(prepared,''),undefined);
    assert.equal(fitUnderstandingReview(prepared,prepared.context.instruction),undefined);
    const shown=JSON.stringify(prepared.context).replaceAll('\\n','\n');assert.equal(fitUnderstandingReview(prepared,shown)!.receipt.key,prepared.receipt.key);
    f.store.db.prepare('UPDATE message_awareness SET read_at=NULL WHERE event_id=?').run(item.sourceIds[0].slice(6));
    assert.equal(buildUnderstandingReview(f.store,NOW),undefined);
  }finally{f.close();}
});

test('review and subject writes rollback together in an outer character transaction',()=>{
  const f=fixture();try{
    const item=perception(f.store,'input'),prepared=queued(f.store,[item])!,ctx=turn(f.store,'review');
    assert.throws(()=>f.store.transaction(()=>{
      commitUnderstandings(f.store,[{subject:'小店阿姨',kind:'person',text:'她的举动让我感到善意。'}],{runId:ctx.runId,triggerEventId:ctx.eventId,sourceIds:item.sourceIds},NOW);
      commitUnderstandingReview(f.store,prepared,{outcome:'changed',reason:'这件事改变了我的认识。'},ctx,NOW);
      throw new Error('later failure');
    }),/later failure/);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_journal').get()!.n,0);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_receipts').get()!.n,0);
    assert.ok(buildUnderstandingReview(f.store,NOW,undefined,{minPerceptionBatch:1}));
  }finally{f.close();}
});

test('model protocol accepts only natural explicit review outcomes',()=>{
  assert.equal(validateUnderstandingReviewResult(undefined),undefined);
  assert.deepEqual(validateUnderstandingReviewResult({outcome:'unchanged',reason:'  暂时没有新认识。  '}),{outcome:'unchanged',reason:'暂时没有新认识。'});
  for(const value of [{outcome:'changed'},{outcome:'love',reason:'更亲近了'},{outcome:'unchanged',reason:'没变化',sourceIds:['internal']}])assert.throws(()=>validateUnderstandingReviewResult(value));
});

test('long real input stays reviewable as a literal excerpt rather than vanishing at the budget limit',()=>{
  const f=fixture();try{
    const text='这是对方亲口说出的一段复杂经历。'.repeat(500)+'最后他明确澄清了先前的误解。';
    const prepared=queued(f.store,[message(f.store,'long',text)])!;
    assert.equal(prepared.context.experiences[0].text,text.slice(0,1200));
    assert.equal(prepared.context.experiences[0].excerpt,true);assert.equal(prepared.context.experiences[0].originalChars,text.length);
    assert.match(prepared.context.experiences[0].note!,/并非完整内容或摘要/);
    assert.ok(prepared.context.experiences[0].text.length<text.length);
  }finally{f.close();}
});

test('message acquisition aliases deduplicate and a current read boundary excludes later messages',()=>{
  const f=fixture();try{
    const first=message(f.store,'earlier','我喜欢慢慢了解一个人。'),eventId=first.sourceIds[0].slice(6);
    const acquired='message-read:'+eventId;
    appendNovel(f.store,{id:acquired,at:NOW,sourceEventId:eventId,author:'runtime',kind:'perception',text:first.text,knownBy:['character'],sourceIds:[eventId],details:{messageAcquisition:true,receivedAt:NOW,readAt:NOW}});
    const later=message(f.store,'later','这条不属于当前读取批次。');
    const prepared=buildUnderstandingReview(f.store,NOW,eventId,{evidence:catalog(first,{...first,sourceIds:[acquired]},later)})!;
    assert.equal(prepared.context.experiences.length,1);
    assert.deepEqual(prepared.receipt.items[0].sources.map(source=>source.id),[acquired]);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_queue').get()!.n,1);
  }finally{f.close();}
});

test('retrieval-only sources do not silently return through the automatic review queue',()=>{
  const f=fixture();try{
    const item=perception(f.store,'input'),prepared=queued(f.store,[item])!;
    f.store.db.prepare("INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,'recall_only',?,?,?,1)").run('old-experience',JSON.stringify(item.sourceIds),'暂时放下，主动回想时再展开。',NOW);
    assert.equal(buildUnderstandingReview(f.store,NOW),undefined);
    assert.throws(()=>assertUnderstandingReviewCurrent(f.store,prepared,NOW),UnderstandingReviewStaleError);
  }finally{f.close();}
});

test('only review entries actually retained by prompt fitting can be acknowledged',()=>{
  const f=fixture();try{
    const prepared=queued(f.store,[message(f.store,'one','我很重视被认真听完。'),message(f.store,'two','我希望别人提前说明改变计划。')])!;
    assert.equal(prepared.context.experiences.length,2);
    const visible=prepared.context.experiences[0];
    const fitted=fitUnderstandingReview(prepared,prepared.context.instruction+'\n'+visible.at+'\n'+visible.text)!;
    assert.equal(fitted.receipt.items.length,1);
    commitUnderstandingReview(f.store,fitted,{outcome:'unchanged',reason:'眼下这一件事没有带来新的理解。'},turn(f.store,'partial-review'),NOW);
    const remaining=buildUnderstandingReview(f.store,NOW)!;
    assert.equal(remaining.context.experiences.length,1);assert.equal(remaining.context.experiences[0].text,prepared.context.experiences[1].text);
    assert.notEqual(remaining.receipt.items[0].key,fitted.receipt.items[0].key);
  }finally{f.close();}
});

test('missing review outcome completes only the shown experiences actually covered by same-turn understanding writes',()=>{
  const f=fixture();try{
    const first=message(f.store,'one','我不喜欢别人突然替我改变安排。'),second=message(f.store,'two','最近开始尝试街头摄影。');
    const prepared=queued(f.store,[first,second])!,ctx=turn(f.store,'mixed-review');
    commitUnderstandings(f.store,[{subject:'正在通信的对方',kind:'person',text:'对方看重对自己的时间安排有选择权，我愿意留意这一点。'}],{runId:ctx.runId,triggerEventId:ctx.eventId,sourceIds:first.sourceIds},NOW);
    assert.deepEqual(commitUnderstandingReview(f.store,prepared,undefined,ctx,NOW),{outcome:'deferred',duplicate:false});
    const covered=prepared.receipt.items[prepared.context.experiences.findIndex(item=>item.text===first.text)];
    const pending=prepared.receipt.items[prepared.context.experiences.findIndex(item=>item.text===second.text)];
    const rows=f.store.db.prepare('SELECT key,status,due_at FROM understanding_review_queue').all() as {key:string;status:string;due_at:number}[];
    assert.equal(rows.find(row=>row.key===covered.key)!.status,'reviewed');assert.equal(rows.find(row=>row.key===pending.key)!.status,'pending');
    const receipt=f.store.db.prepare('SELECT explicit,reason,reviewed_keys FROM understanding_review_receipts').get() as {explicit:number;reason:string;reviewed_keys:string};
    assert.equal(receipt.explicit,0);assert.deepEqual(JSON.parse(receipt.reviewed_keys),[covered.key]);assert.match(receipt.reason,/工程回执.*同轮已接受的认识/);assert.match(receipt.reason,/不推断角色/);
    assert.equal(buildUnderstandingReview(f.store,NOW+14*MINUTE),undefined);
    assert.deepEqual(buildUnderstandingReview(f.store,NOW+15*MINUTE)!.context.experiences.map(item=>item.text),[second.text]);
    f.reopen();const before=f.store.db.prepare('SELECT key,status,revision,attempts,due_at FROM understanding_review_queue ORDER BY key').all();
    assert.deepEqual(commitUnderstandingReview(f.store,prepared,undefined,ctx,NOW+MINUTE),{outcome:'deferred',duplicate:true});
    assert.deepEqual(f.store.db.prepare('SELECT key,status,revision,attempts,due_at FROM understanding_review_queue ORDER BY key').all(),before);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_receipts').get()!.n,1);
  }finally{f.close();}
});

test('all shown experiences covered by actual writes complete without inventing an explicit character review',()=>{
  const f=fixture();try{
    const items=[perception(f.store,'one','路人把掉落的钱包还给我。'),perception(f.store,'two','店门口的营业时间通知改成下午开放。')];
    const prepared=queued(f.store,items)!,ctx=turn(f.store,'all-covered');
    for(const [index,item] of items.entries())commitUnderstandings(f.store,[{subject:index?'街角小店':'归还钱包的路人',kind:index?'thing':'person',text:index?'这家店现在下午开放，之后路过时再留意。':'这次归还钱包让我感到善意，但还不了解他。'}],{runId:ctx.runId,triggerEventId:ctx.eventId,sourceIds:item.sourceIds},NOW);
    assert.deepEqual(commitUnderstandingReview(f.store,prepared,undefined,ctx,NOW),{outcome:'changed',duplicate:false});
    assert.equal(buildUnderstandingReview(f.store,NOW+1440*MINUTE),undefined);
    const receipt=f.store.db.prepare('SELECT explicit,reason,reviewed_keys FROM understanding_review_receipts').get() as {explicit:number;reason:string;reviewed_keys:string};
    assert.equal(receipt.explicit,0);assert.equal(JSON.parse(receipt.reviewed_keys).length,2);assert.match(receipt.reason,/未补造角色的审视理由/);
    f.reopen();assert.deepEqual(commitUnderstandingReview(f.store,prepared,undefined,ctx,NOW+MINUTE),{outcome:'changed',duplicate:true});
  }finally{f.close();}
});

test('no matching same-turn write leaves missing reviews pending, including prior runs and unrelated new judgments',()=>{
  const f=fixture();try{
    const actual=perception(f.store,'target','小岚认真听完我的解释。'),unrelated=perception(f.store,'unrelated','窗外一直下着雨。'),prepared=queued(f.store,[actual])!;
    const old=turn(f.store,'prior-run');commitUnderstandings(f.store,[{subject:'小岚',kind:'person',text:'她这次愿意听我说完。'}],{runId:old.runId,triggerEventId:old.eventId,sourceIds:actual.sourceIds},NOW);
    const current=turn(f.store,'current-run');commitUnderstandings(f.store,[{subject:'窗外天气',kind:'world',text:'今天我实际看见窗外在下雨。'}],{runId:current.runId,triggerEventId:current.eventId,sourceIds:unrelated.sourceIds},NOW);
    assert.equal(commitUnderstandingReview(f.store,prepared,undefined,current,NOW)!.outcome,'deferred');
    const receipt=f.store.db.prepare('SELECT explicit,reason,reviewed_keys FROM understanding_review_receipts').get() as {explicit:number;reason:string;reviewed_keys:string};
    assert.equal(receipt.explicit,0);assert.deepEqual(JSON.parse(receipt.reviewed_keys),[]);assert.match(receipt.reason,/没有对应的已接受认识写入/);
    assert.equal(f.store.db.prepare('SELECT status FROM understanding_review_queue').get()!.status,'pending');
  }finally{f.close();}
});

test('an explicit deferred decision remains deferred even when the turn wrote one understanding',()=>{
  const f=fixture();try{
    const item=perception(f.store,'input'),prepared=queued(f.store,[item])!,ctx=turn(f.store,'explicit-defer');
    commitUnderstandings(f.store,[{subject:'店里的阿姨',kind:'person',text:'她这次举动让我觉得友善。'}],{runId:ctx.runId,triggerEventId:ctx.eventId,sourceIds:item.sourceIds},NOW);
    const reason='先记下这一点，但整体还没有想清楚，之后再看看。';
    assert.equal(commitUnderstandingReview(f.store,prepared,{outcome:'deferred',reason},ctx,NOW)!.outcome,'deferred');
    assert.equal(f.store.db.prepare('SELECT status FROM understanding_review_queue').get()!.status,'pending');
    const receipt=f.store.db.prepare('SELECT explicit,reason,reviewed_keys FROM understanding_review_receipts').get() as {explicit:number;reason:string;reviewed_keys:string};
    assert.equal(receipt.explicit,1);assert.equal(receipt.reason,reason);assert.deepEqual(JSON.parse(receipt.reviewed_keys),[]);
  }finally{f.close();}
});

test('an unshown queue item cannot be completed by an unrelated part of the same turn writing about its source',()=>{
  const f=fixture();try{
    const first=message(f.store,'shown','我平时喜欢写日记。'),second=message(f.store,'trimmed','我周末常去走路。'),prepared=queued(f.store,[first,second])!,ctx=turn(f.store,'fitted-missing');
    const shown=prepared.context.experiences.find(item=>item.text===first.text)!;
    const fitted=fitUnderstandingReview(prepared,prepared.context.instruction+'\n'+shown.at+'\n'+shown.text)!;
    commitUnderstandings(f.store,[{subject:'正在通信的对方',kind:'person',text:'对方说周末常去走路，我记下这个爱好。'}],{runId:ctx.runId,triggerEventId:ctx.eventId,sourceIds:second.sourceIds},NOW);
    assert.equal(commitUnderstandingReview(f.store,fitted,undefined,ctx,NOW)!.outcome,'deferred');
    const hiddenKey=prepared.receipt.items[prepared.context.experiences.findIndex(item=>item.text===second.text)].key;
    const hidden=f.store.db.prepare('SELECT status,revision,attempts FROM understanding_review_queue WHERE key=?').get(hiddenKey);
    assert.deepEqual({...hidden},{status:'pending',revision:0,attempts:0});
  }finally{f.close();}
});
