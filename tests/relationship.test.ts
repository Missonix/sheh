import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import {
  claimLegacyRelationshipDelta, commitRelationships, initializeRelationshipStorage, relationshipAudit,
  relationshipContext, relationshipHistory, resolveRelationshipSources, validateRelationshipUpdates,
} from '../src/relationship.ts';
import type { RelationshipCommitContext, RelationshipUpdate } from '../src/relationship.ts';

const NOW=Date.parse('2026-09-22T08:00:00Z');
const base:RelationshipUpdate={subject:'小岚',aspect:'reliability',domain:'约定到达时间',view:'她这次没按约定到达，是否可靠还要了解。',reason:'看到了约定时间已过，她还没有到。',confidence:'tentative',basis:'experience',stance:-.2};
function fixture(){const dir=mkdtempSync(join(tmpdir(),'ssai-relationship-'));let store=new Store(dir);initializeRelationshipStorage(store);return {
  get store(){return store;},reopen(){store.close();store=new Store(dir);initializeRelationshipStorage(store);},close(){store.close();rmSync(dir,{recursive:true,force:true});},
};}
function turn(store:Store,key:string,at=NOW):RelationshipCommitContext{
  const eventId=store.enqueue('observation',{observations:[{text:`${key}：看到了朋友的行动。`,sense:'sight'}]},key,at).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const sourceId=`perception:${key}`;
  appendNovel(store,{id:sourceId,at,sourceEventId:eventId,author:'perception',kind:'perception',text:`${key}：朋友告诉我她刚才的经历。`,knownBy:['character'],sourceIds:[]});
  const runId=`run:${key}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  return {runId,triggerEventId:eventId,sourcesByUpdate:[[sourceId]],subjectBindings:{小岚:'npc-lan',岚:'npc-lan',小明:'npc-ming',用户:'current-user'}};
}
function finish(store:Store,ctx:RelationshipCommitContext,at=NOW){store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(ctx.triggerEventId);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,ctx.runId);}
function accept(store:Store,key:string,updates:RelationshipUpdate[],at=NOW,sources?:string[][]){const ctx=turn(store,key,at);ctx.sourcesByUpdate=sources??updates.map(()=>ctx.sourcesByUpdate[0]);store.transaction(()=>{commitRelationships(store,updates,ctx,at);finish(store,ctx,at);});return ctx;}

test('independent object, aspect and domain judgments survive restart without leaking host identities',()=>{
  const f=fixture();try{
    const ctx=accept(f.store,'initial',[base,{...base,subject:'小明',view:'他按时到了，我暂时愿意相信他的时间安排。',stance:.4},
      {...base,aspect:'benevolence',view:'我仍觉得她没有恶意。',stance:.6},{...base,aspect:'competence',domain:'摄影',view:'她很懂摄影。',stance:.8}]);
    f.reopen();const current=relationshipContext(f.store,'',NOW,{limit:10});assert.equal(current.entries.length,4);
    assert.equal(current.entries.find(x=>x.subject==='小岚'&&x.aspect==='competence')?.view,'她很懂摄影。');
    for(const id of [ctx.runId,ctx.triggerEventId,'npc-lan'])assert.equal(JSON.stringify(current).includes(id),false);
  }finally{f.close();}
});

test('running decisions are not accepted opinions and a rejected outer transaction leaves no relation history',()=>{
  const f=fixture();try{
    const ctx=turn(f.store,'pending');f.store.transaction(()=>{
      assert.equal(commitRelationships(f.store,[base],ctx,NOW),1);assert.equal(relationshipContext(f.store,'',NOW).entries.length,0);
      finish(f.store,ctx);
    });
    assert.equal(relationshipContext(f.store,'',NOW).entries.length,1);
    const rejected=turn(f.store,'rejected',NOW+1);
    assert.throws(()=>f.store.transaction(()=>{commitRelationships(f.store,[{...base,view:'不应留下的新看法'}],rejected,NOW+1);throw new Error('stale state');}),/stale state/);
    assert.equal(relationshipAudit(f.store,{now:NOW+1}).length,1);
  }finally{f.close();}
});

test('a correction only revises the exact current object, aspect and domain',()=>{
  const f=fixture();try{
    accept(f.store,'first',[base,{...base,aspect:'benevolence',view:'我相信她原本没有恶意。'},{...base,subject:'小明',view:'我还不熟悉他守时的习惯。'}]);
    const correction={...base,basis:'correction' as const,revises:base.view,view:'她提前发了改时间的通知，是我没看到；这次不该认定她失约。',reason:'刚刚实际看到了先前漏看的改期通知。',stance:.3};
    const ctx=turn(f.store,'explanation',NOW+1);
    for(const wrong of [{...correction,subject:'小明'},{...correction,aspect:'benevolence' as const},{...correction,domain:'摄影'}])
      assert.throws(()=>commitRelationships(f.store,[wrong],ctx,NOW+1),/修订只能/);
    f.store.transaction(()=>{assert.equal(commitRelationships(f.store,[correction],ctx,NOW+1),1);finish(f.store,ctx,NOW+1);});
    const current=relationshipContext(f.store,'',NOW+1,{limit:10});assert.equal(current.entries.length,3);
    assert.equal(current.entries.find(x=>x.subject==='小岚'&&x.aspect==='reliability')?.view,correction.view);
    assert.equal(current.entries.find(x=>x.subject==='小岚'&&x.aspect==='benevolence')?.view,'我相信她原本没有恶意。');
    const audit=relationshipAudit(f.store,{now:NOW+1});assert.equal(audit[0].previousView,base.view);assert.equal(audit[0].current,true);
    assert.equal(audit.find(x=>x.view===base.view)?.current,false);
    const sources=resolveRelationshipSources(f.store,{subject:'岚',aspect:'reliability',domain:base.domain,view:correction.view},NOW+1);
    assert.deepEqual(sources.sort(),['perception:explanation','perception:first']);
    assert.throws(()=>resolveRelationshipSources(f.store,{subject:'小岚',aspect:'reliability',domain:base.domain,view:base.view},NOW+1),/准确判断/);
  }finally{f.close();}
});

test('retries and replayed evidence cannot repeatedly improve or worsen the same relationship',()=>{
  const f=fixture();try{
    const original=accept(f.store,'one',[base]);assert.equal(commitRelationships(f.store,[base],original,NOW),0);
    const repeated=turn(f.store,'repeated',NOW+1);repeated.sourcesByUpdate=original.sourcesByUpdate;
    assert.equal(commitRelationships(f.store,[{...base,view:'同一件事又使我更不信任她。',stance:-.9}],repeated,NOW+1),0);
    const alias=`alias:one`;
    appendNovel(f.store,{id:alias,at:NOW,sourceEventId:original.triggerEventId,author:'perception',kind:'perception',text:'同一次感知的另一记录。',knownBy:['character'],sourceIds:['perception:one']});
    repeated.sourcesByUpdate=[[alias]];assert.equal(commitRelationships(f.store,[{...base,view:'把同一次感知当成又一次迟到。'}],repeated,NOW+1),0);
    accept(f.store,'genuine-feedback',[{...base,view:'第二次也没有说明，这次我更保留。',stance:-.6}],NOW+2);
    assert.equal(relationshipHistory(f.store,'小岚',NOW+2).length,2);
  }finally{f.close();}
});

test('autonomous reflection can revise old evidence without inventing a new input and repeated interpretation is idempotent',()=>{
  const f=fixture();try{
    accept(f.store,'one',[base]);
    const rethink={...base,basis:'reflection' as const,revises:base.view,view:'一次迟到不足以说明她一直不可靠，我先保留判断。',reason:'重新想了想，这份证据只能说明当时没有到。',stance:-.05};
    const ctx=turn(f.store,'quiet-reflection',NOW+1);ctx.sourcesByUpdate=[[]];
    f.store.transaction(()=>{assert.equal(commitRelationships(f.store,[rethink],ctx,NOW+1),1);finish(f.store,ctx,NOW+1);});
    assert.deepEqual(relationshipAudit(f.store,{now:NOW+1})[0].sourceIds,['perception:one']);
    const again=turn(f.store,'same-reflection',NOW+2);again.sourcesByUpdate=[['perception:one']];
    assert.equal(commitRelationships(f.store,[{...rethink,revises:rethink.view,stance:-.01,confidence:'established'}],again,NOW+2),0);
    const more={...rethink,revises:rethink.view,view:'我在意的是提前沟通，而不只是时间精确；下次会说清楚这一点。',reason:'我发现自己更在意被及时告知。',expectation:'下次有变动时希望提前说一声。'};
    again.sourcesByUpdate=[[]];f.store.transaction(()=>{assert.equal(commitRelationships(f.store,[more],again,NOW+2),1);finish(f.store,again,NOW+2);});
    assert.equal(relationshipContext(f.store,'',NOW+2).entries[0].view,more.view);
  }finally{f.close();}
});

test('the same person can have natural aliases but identities and duplicate alias updates cannot merge',()=>{
  const f=fixture();try{
    accept(f.store,'identity',[base]);const ctx=turn(f.store,'alias',NOW+1);
    f.store.transaction(()=>{assert.equal(commitRelationships(f.store,[{...base,subject:'岚',view:'后来她会提前说明了。'}],ctx,NOW+1),1);finish(f.store,ctx,NOW+1);});
    assert.equal(relationshipContext(f.store,'',NOW+1,{subjects:['岚']}).entries[0].subject,'小岚');
    const collision=turn(f.store,'collision',NOW+2);
    assert.throws(()=>commitRelationships(f.store,[base,{...base,subject:'岚'}],{...collision,sourcesByUpdate:[collision.sourcesByUpdate[0],collision.sourcesByUpdate[0]]},NOW+2),/不同别名/);
    assert.throws(()=>commitRelationships(f.store,[base],{...collision,subjectBindings:{小岚:'another-person'}},NOW+2),/另一身份/);
  }finally{f.close();}
});

test('unread messages and private NPC thoughts never become relationship evidence',()=>{
  const f=fixture();try{
    const ctx=turn(f.store,'private');
    appendNovel(f.store,{id:'npc-secret',at:NOW,sourceEventId:ctx.triggerEventId,author:'narrator',kind:'npc_thought',actorId:'npc-lan',text:'她暗中不喜欢角色。',knownBy:['npc-lan'],sourceIds:[]});
    assert.throws(()=>commitRelationships(f.store,[base],{...ctx,sourcesByUpdate:[['npc-secret']]},NOW),/未感知/);
    const unread=f.store.enqueue('user_message',{text:'尚未读到的道歉'},'unread',NOW).eventId;
    f.store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(unread);
    const message=f.store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in','尚未读到的道歉',?,?)").run(unread,NOW,unread);
    f.store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(unread,Number(message.lastInsertRowid),NOW,'deep','deep_sleep');
    assert.throws(()=>commitRelationships(f.store,[base],{...ctx,sourcesByUpdate:[[`event:${unread}`]],currentUserEventId:unread},NOW),/未感知/);
    assert.equal(relationshipAudit(f.store).length,0);
  }finally{f.close();}
});

test('own repeated thought, words and dreams are not new social feedback but can support explicit reflection',()=>{
  const f=fixture();try{
    accept(f.store,'first',[base]);const ctx=turn(f.store,'thinking',NOW+1);
    for(const kind of ['psychology','speech','dream'] as const){
      const id=`own:${kind}`;appendNovel(f.store,{id,at:NOW+1,sourceEventId:ctx.triggerEventId,author:'character',kind,text:'我又想起了先前的迟到。',knownBy:['character'],sourceIds:['perception:first']});
      assert.throws(()=>commitRelationships(f.store,[base],{...ctx,sourcesByUpdate:[[id]]},NOW+1),/不能伪装/);
      assert.equal(claimLegacyRelationshipDelta(f.store,{trust:-.03,familiarity:0,affinity:0},{runId:ctx.runId,triggerEventId:ctx.triggerEventId,sourceIds:[id]},NOW+1),undefined);
    }
    const revised={...base,basis:'reflection' as const,revises:base.view,view:'我发现自己在反复想同一件事，先不把它当成多次失约。',reason:'这是同一段已知经历，没有新反馈。'};
    f.store.transaction(()=>{assert.equal(commitRelationships(f.store,[revised],{...ctx,sourcesByUpdate:[['own:psychology']]},NOW+1),1);finish(f.store,ctx,NOW+1);});
    assert.equal(relationshipContext(f.store,'',NOW+1).entries[0].basis,'reflection');
  }finally{f.close();}
});

test('each judgment keeps only its own sources and forgetting one feedback does not erase another object',()=>{
  const f=fixture();try{
    const one=accept(f.store,'one',[base]),other=accept(f.store,'other',[{...base,subject:'小明',view:'他总会先确认我的时间。'}],NOW+1);
    assert.deepEqual(relationshipAudit(f.store,{runId:other.runId})[0].sourceIds,['perception:other']);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(one.sourcesByUpdate[0][0],'removed',NOW+2);
    const current=relationshipContext(f.store,'',NOW+2);assert.equal(current.entries.length,1);assert.equal(current.entries[0].subject,'小明');
    assert.equal(relationshipHistory(f.store,'小岚',NOW+2).length,0);
    assert.equal(relationshipAudit(f.store,{now:NOW+2}).length,2,'raw administrator audit remains');
  }finally{f.close();}
});

test('a hidden newest judgment cannot resurrect an obsolete belief, and recall-only still permits deliberate recall',()=>{
  const f=fixture();try{
    accept(f.store,'old',[base]);accept(f.store,'new',[{...base,view:'后来她解释清楚，我不再认为她故意失约。'}],NOW+1);
    f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('relation','recall_only',JSON.stringify(['perception:new']),'暂不自动想起',NOW+2,1);
    assert.equal(relationshipContext(f.store,'',NOW+2).entries.length,0);
    assert.equal(relationshipHistory(f.store,'小岚',NOW+2).length,2);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('perception:new','removed',NOW+3);
    assert.equal(relationshipContext(f.store,'',NOW+3).entries.length,0);
    assert.equal(relationshipHistory(f.store,'小岚',NOW+3).length,1,'the old statement is available only as dated history, never current truth');
  }finally{f.close();}
});

test('source content changes and inherited reflection revocation are checked at read time',()=>{
  const f=fixture();try{
    accept(f.store,'one',[base]);accept(f.store,'reflect',[{...base,basis:'reflection',revises:base.view,view:'我先不做定论。',reason:'同一件事也可能有别的原因。'}],NOW+1,[[]]);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('perception:one','removed',NOW+2);
    assert.equal(relationshipContext(f.store,'',NOW+2).entries.length,0);assert.equal(relationshipHistory(f.store,'小岚',NOW+2).length,0);
    const legacy=f.store.enqueue('observation',{observations:[{text:'一次新的见面'}]},'legacy',NOW+3).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(legacy);
    accept(f.store,'independent',[{...base,view:'新的见面让我对沟通可靠性有新的理解。'}],NOW+3,[[`event:${legacy}`]]);
    assert.throws(()=>f.store.db.prepare('UPDATE narrative_entries SET body=? WHERE id=?').run('{}','perception:independent'),/append-only/);
    f.store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify({observations:[{text:'被修改的原始材料'}]}),legacy);
    assert.equal(relationshipContext(f.store,'',NOW+3).entries.length,0);
  }finally{f.close();}
});

test('bounded context keeps complete caveated judgments and role output contains no source or run addresses',()=>{
  const f=fixture();try{
    const ctx=accept(f.store,'long',[{...base,view:'我还不确定。'.repeat(100)}]);
    const small=relationshipContext(f.store,'',NOW,{maxBytes:128});assert.deepEqual(small,{entries:[],omitted:1});assert.ok(Buffer.byteLength(JSON.stringify(small))<=128);
    const serialized=JSON.stringify(relationshipContext(f.store,'',NOW,{maxBytes:8000}));
    for(const hidden of [ctx.runId,ctx.triggerEventId,'perception:long','npc-lan','sourceIds','replaces_seq'])assert.equal(serialized.includes(hidden),false);
    assert.throws(()=>relationshipContext(f.store,'',NOW,{maxBytes:NaN}),/超出范围/);
  }finally{f.close();}
});

test('validation accepts independent stance without mandatory numbers and rejects ungrounded or ambiguous contracts',()=>{
  const {stance,...withoutStance}=base;assert.equal(validateRelationshipUpdates([withoutStance])[0].stance,undefined);
  assert.deepEqual(validateRelationshipUpdates([{...base,evidence:['朋友实际说过的话']}])[0].evidence,[{text:'朋友实际说过的话'}]);
  for(const change of [{stance:NaN},{stance:1.1},{basis:'new_event'},{confidence:'sure'},{aspect:'love_level'},{subjectId:'host-id'},{basis:'correction'}])
    assert.throws(()=>validateRelationshipUpdates([{...base,...change}]));
  const f=fixture();try{
    const ctx=turn(f.store,'none');ctx.sourcesByUpdate=[[]];assert.throws(()=>commitRelationships(f.store,[base],ctx,NOW),/真正感知/);
    assert.throws(()=>commitRelationships(f.store,[{...base,basis:'reflection'}],ctx,NOW),/实际已知/);
    assert.throws(()=>commitRelationships(f.store,[base],{...ctx,sourcesByUpdate:[]},NOW),/单独解析/);
  }finally{f.close();}
});

test('legacy deltas are evidence-backed once-only compatibility changes, not new narrated relationship facts',()=>{
  const f=fixture();try{
    const ctx=turn(f.store,'one'),delta={trust:.03,familiarity:.02,affinity:-.01};
    const commit={runId:ctx.runId,triggerEventId:ctx.triggerEventId,sourceIds:ctx.sourcesByUpdate[0]};
    assert.deepEqual(claimLegacyRelationshipDelta(f.store,delta,commit,NOW),delta);
    assert.equal(claimLegacyRelationshipDelta(f.store,delta,commit,NOW),undefined);finish(f.store,ctx);
    const repeat=turn(f.store,'repeat',NOW+1);
    assert.equal(claimLegacyRelationshipDelta(f.store,delta,{...commit,runId:repeat.runId,triggerEventId:repeat.triggerEventId},NOW+1),undefined);
    const fresh=turn(f.store,'fresh',NOW+2);
    assert.deepEqual(claimLegacyRelationshipDelta(f.store,delta,{runId:fresh.runId,triggerEventId:fresh.triggerEventId,sourceIds:fresh.sourcesByUpdate[0]},NOW+2),delta);
    assert.equal(relationshipAudit(f.store).length,0,'compatibility does not fabricate subjective paragraphs');
  }finally{f.close();}
});

test('relationship limits and independently bound counterexamples are retained and source-revalidated',()=>{
  const f=fixture();try{
    const support=turn(f.store,'support'),counter=turn(f.store,'counter',NOW+1);
    const update={...base,view:'她曾迟到，但也有提前说明变化的时候，我还不能概括所有约定。',limits:'只了解这两次安排，还不知道她的一般习惯。',counterEvidence:[{text:'另一段真实经历'}]};
    const context={...counter,sourcesByUpdate:support.sourcesByUpdate};
    assert.throws(()=>commitRelationships(f.store,[update],context,NOW+1),/独立绑定/);
    assert.equal(commitRelationships(f.store,[update],{...context,counterSourcesByUpdate:counter.sourcesByUpdate},NOW+1),1);finish(f.store,counter,NOW+1);
    const view=relationshipContext(f.store,'',NOW+1).entries[0];assert.equal(view.limits,update.limits);
    assert.match(view.evidenceOverview!.supporting[0].text,/support/);assert.match(view.evidenceOverview!.counterexamples[0].text,/counter/);
    assert.equal(JSON.stringify(view).includes(counter.triggerEventId),false);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(counter.sourcesByUpdate[0][0],'removed',NOW+2);
    assert.equal(relationshipContext(f.store,'',NOW+2).entries.length,0,'a revoked caveat cannot leave an uncaveated confident view');
  }finally{f.close();}
});

test('a genuinely new counterexample can revise a previously seen support without inflating old experience',()=>{
  const f=fixture();try{
    const old=accept(f.store,'old-support',[base]);const ctx=turn(f.store,'fresh-counter',NOW+1);
    assert.equal(commitRelationships(f.store,[{...base,view:'新看到的一次守约使我不再只以过去迟到概括她。',counterEvidence:[{text:'新的守约经历'}]}],{...ctx,sourcesByUpdate:old.sourcesByUpdate,counterSourcesByUpdate:ctx.sourcesByUpdate},NOW+1),1);
    finish(f.store,ctx,NOW+1);assert.equal(relationshipContext(f.store,'',NOW+1).entries[0].evidenceOverview?.counterexamples.length,1);
    const repeated=turn(f.store,'replay',NOW+2);
    assert.equal(commitRelationships(f.store,[{...base,view:'同一反例再一次改善了印象。',counterEvidence:[{text:'新的守约经历'}]}],{...repeated,sourcesByUpdate:old.sourcesByUpdate,counterSourcesByUpdate:ctx.sourcesByUpdate},NOW+2),0);
  }finally{f.close();}
});
