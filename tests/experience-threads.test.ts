import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitExperienceThreads,experienceThreadsAudit,experienceThreadsContext,initializeExperienceThreads,queryExperienceThreads,resolveExperienceThreadSources,validateThreadUpdates } from '../src/experience-threads.ts';
import type { ThreadCommitContext,ThreadUpdate } from '../src/experience-threads.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z');
const concern:ThreadUpdate={kind:'concern',topic:'为什么没有提前说明改期',relatedSubject:'小岚',status:'active',why:'我在意的不是迟到，而是想先弄清楚发生了什么。',currentChoice:'先听她说明',nextCondition:'她愿意解释改期的经过'};
const activity:ThreadUpdate={kind:'activity',topic:'试一版新的照片排版',status:'planned',why:'想实际试试新的方法，再决定是否采用。',currentChoice:'先把照片放到一起比较',nextCondition:'拿到实际比较结果'};
function fixture(){const dir=mkdtempSync(join(tmpdir(),'ssai-threads-'));let store=new Store(dir);initializeExperienceThreads(store);return {get store(){return store;},reopen(){store.close();store=new Store(dir);initializeExperienceThreads(store);},close(){store.close();rmSync(dir,{recursive:true,force:true});}};}
function turn(store:Store,key:string,at=NOW,kind:'perception'|'psychology'|'dream'|'speech'|'embodied'|'tool_result'='perception',status='succeeded'):ThreadCommitContext {
  const eventId=store.enqueue('observation',{observations:[{text:`${key} 的可感知记录`}]},key,at).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const source=`evidence:${key}`;
  appendNovel(store,{id:source,at,sourceEventId:eventId,author:kind==='perception'?'perception':kind==='tool_result'?'runtime':'character',kind,text:`${key} 的实际材料`,knownBy:['character'],sourceIds:[],...(kind==='tool_result'?{details:{tool:'read_file',status,output:{result:'一份结果'}}}:{})});
  const runId=`run:${key}`;store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  return {runId,triggerEventId:eventId,sourcesByUpdate:[[source]],subjectBindings:{小岚:'npc-lan',岚:'npc-lan',小明:'npc-ming'}};
}
function finish(store:Store,ctx:ThreadCommitContext,at=NOW){store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(ctx.triggerEventId);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,ctx.runId);}
function accept(store:Store,key:string,update:ThreadUpdate,at=NOW,kind:Parameters<typeof turn>[3]='perception',sourceIds?:string[]){const ctx=turn(store,key,at,kind);if(sourceIds)ctx.sourcesByUpdate=[sourceIds];store.transaction(()=>{commitExperienceThreads(store,[update],ctx,at);finish(store,ctx,at);});return ctx;}

test('persistent concerns survive days and restart; time or calm alone never resolves them',()=>{
  const f=fixture();try{
    accept(f.store,'start',concern);accept(f.store,'waiting',{...concern,status:'waiting',why:'她说现在不方便，等她准备好再聊。'},NOW+1);
    f.reopen();const next=experienceThreadsContext(f.store,'',NOW+7*86_400_000);
    assert.equal(next.entries[0].status,'waiting');assert.equal(next.entries[0].nextCondition,concern.nextCondition);
    assert.equal(experienceThreadsAudit(f.store,{now:NOW+7*86_400_000}).length,2);
    accept(f.store,'explanation',{...concern,status:'explained',why:'她解释过了，我还想确认对以后怎样沟通的理解。'},NOW+8*86_400_000);
    assert.equal(experienceThreadsContext(f.store,'',NOW+8*86_400_000).entries[0].status,'explained','explained is not automatically resolved');
    accept(f.store,'resolve',{...concern,status:'resolved',nextCondition:undefined,why:'问题已经解释清楚，我决定把这件事放下。'},NOW+9*86_400_000,'psychology');
    assert.equal(experienceThreadsContext(f.store,'',NOW+9*86_400_000).entries.length,0);
    accept(f.store,'reopened',{...concern,status:'reopened',why:'新一次约定又出现相似问题，值得重新确认。'},NOW+10*86_400_000);
    assert.equal(experienceThreadsContext(f.store,'',NOW+10*86_400_000).entries[0].status,'reopened');
    assert.deepEqual(experienceThreadsAudit(f.store,{now:NOW+10*86_400_000}).map(x=>x.version),[5,4,3,2,1]);
  }finally{f.close();}
});

test('activity plans and attempts cannot manufacture successful outcomes from psychology, speech, dreams, or embodied intent',()=>{
  const f=fixture();try{
    accept(f.store,'plan',activity,NOW,'psychology');
    for(const [index,kind] of (['psychology','speech','dream','embodied'] as const).entries()){
      const ctx=turn(f.store,`wrong-${kind}`,NOW+index+1,kind);
      assert.throws(()=>commitExperienceThreads(f.store,[{...activity,status:'completed',nextCondition:undefined,lastOutcome:'排版已经完成',why:'我觉得应该已经做完了'}],ctx,NOW+index+1),/实际观察/);
    }
    accept(f.store,'attempt',{...activity,status:'attempting',why:'决定现在着手比较。'},NOW+10,'psychology');
    accept(f.store,'result',{...activity,status:'completed',nextCondition:undefined,lastOutcome:'实际打开了排版文件，确认改动已经保存。',why:'刚查看的文件显示改动已写入。'},NOW+11,'tool_result');
    const current=experienceThreadsContext(f.store,'',NOW+11,{includeClosed:true});assert.equal(current.entries[0].status,'completed');assert.equal(current.entries[0].nextCondition,undefined);
    assert.equal(experienceThreadsContext(f.store,'',NOW+11).entries.length,0);
  }finally{f.close();}
});

test('failed tools support a blocked outcome but never completion, and retry recovery requires an actual new result',()=>{
  const f=fixture();try{
    accept(f.store,'plan',activity,NOW,'psychology');const failed=turn(f.store,'failure',NOW+1,'tool_result','failed');
    const blocked={...activity,status:'blocked' as const,why:'刚才实际保存失败，需要检查原因。',lastOutcome:'保存失败，当前修改尚未写入。'};
    f.store.transaction(()=>{assert.equal(commitExperienceThreads(f.store,[blocked],failed,NOW+1),1);finish(f.store,failed,NOW+1);});
    const wrong=turn(f.store,'false-complete',NOW+2);wrong.sourcesByUpdate=failed.sourcesByUpdate;
    assert.throws(()=>commitExperienceThreads(f.store,[{...activity,status:'completed',nextCondition:undefined,lastOutcome:'保存成功',why:'想把失败算作完成'}],wrong,NOW+2),/实际观察/);
    accept(f.store,'retry',{...activity,status:'attempting',why:'重新检查之后再试一次。'},NOW+3,'psychology');
    accept(f.store,'success',{...activity,status:'completed',nextCondition:undefined,lastOutcome:'重新保存成功，读回内容正确。',why:'读回检查通过。'},NOW+4,'tool_result');
    assert.equal(experienceThreadsContext(f.store,'',NOW+4,{includeClosed:true}).entries[0].status,'completed');
  }finally{f.close();}
});

test('completion cannot reuse observations from before the choice as a newly obtained result',()=>{
  const f=fixture();try{
    const seen=accept(f.store,'old-result',activity);
    const ctx=turn(f.store,'pretend-result',NOW+1);ctx.sourcesByUpdate=seen.sourcesByUpdate;
    assert.throws(()=>commitExperienceThreads(f.store,[{...activity,status:'completed',nextCondition:undefined,lastOutcome:'同一份老观察又出现了',why:'没有真正再尝试'}],ctx,NOW+1),/新结果/);
    assert.equal(experienceThreadsContext(f.store,'',NOW+1).entries[0].status,'planned');
  }finally{f.close();}
});

test('valid explanations require received feedback rather than imagined answers',()=>{
  const f=fixture();try{
    accept(f.store,'question',concern);const ctx=turn(f.store,'guess',NOW+1,'psychology');
    assert.throws(()=>commitExperienceThreads(f.store,[{...concern,status:'explained',why:'我猜她可能是忘记了。'}],ctx,NOW+1),/自己猜测/);
    assert.equal(experienceThreadsContext(f.store,'',NOW+1).entries[0].status,'active');
    const absent=turn(f.store,'absent',NOW+2);assert.throws(()=>commitExperienceThreads(f.store,[{...concern,topic:'从未出现的问题',status:'reopened'}],absent,NOW+2),/没有旧事项/);
  }finally{f.close();}
});

test('retries, repeated unchanged interpretations, and event aliases do not manufacture additional revisions',()=>{
  const f=fixture();try{
    const ctx=accept(f.store,'first',concern);assert.equal(commitExperienceThreads(f.store,[concern],ctx,NOW),0);
    const again=turn(f.store,'again',NOW+1);again.sourcesByUpdate=ctx.sourcesByUpdate;
    assert.equal(commitExperienceThreads(f.store,[concern],again,NOW+1),0);
    appendNovel(f.store,{id:'same-event-alias',at:NOW,sourceEventId:ctx.triggerEventId,author:'perception',kind:'perception',text:'同一经历的另一份视图',knownBy:['character'],sourceIds:ctx.sourcesByUpdate[0]});
    again.sourcesByUpdate=[['same-event-alias']];assert.equal(commitExperienceThreads(f.store,[concern],again,NOW+1),0);
    accept(f.store,'new-choice',{...concern,status:'shelved',why:'我决定先专心做作品，之后有新情况再谈。'},NOW+2,'psychology');
    assert.equal(experienceThreadsAudit(f.store,{now:NOW+2}).length,2);
  }finally{f.close();}
});

test('current status is selected before revocation or recall filtering; hidden closure never resurrects old concern',()=>{
  const f=fixture();try{
    accept(f.store,'one',concern);const final=accept(f.store,'finish',{...concern,status:'resolved',nextCondition:undefined,why:'她解释清楚之后，我们也确认了以后的做法。'},NOW+1);
    f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('threads','recall_only',JSON.stringify(final.sourcesByUpdate[0]),'不再自动带入',NOW+2,1);
    assert.equal(experienceThreadsContext(f.store,'',NOW+2,{includeClosed:true}).entries.length,0);
    assert.equal(experienceThreadsContext(f.store,'',NOW+2,{includeClosed:true,automatic:false}).entries[0].status,'resolved');
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(final.sourcesByUpdate[0][0],'removed',NOW+3);
    assert.equal(experienceThreadsContext(f.store,'',NOW+3,{includeClosed:true,automatic:false}).entries.length,0);
    const audit=experienceThreadsAudit(f.store,{now:NOW+3});assert.equal(audit.length,2);assert.equal(audit[0].current,true);assert.equal(audit[0].available,false);assert.equal(audit[1].current,false);
    const update=turn(f.store,'rewrite',NOW+4);assert.throws(()=>commitExperienceThreads(f.store,[{...concern,status:'reopened'}],update,NOW+4),/不可回想/);
  }finally{f.close();}
});

test('revisions retain provenance so an earlier revoked cause cannot leak through a fresh paraphrase',()=>{
  const f=fixture();try{
    const first=accept(f.store,'first',concern);accept(f.store,'thought',{...concern,status:'waiting',why:'想清楚之后，决定等一个合适时机。'},NOW+1,'psychology');
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(first.sourcesByUpdate[0][0],'removed',NOW+2);
    assert.equal(experienceThreadsContext(f.store,'',NOW+2).entries.length,0);
    assert.equal(experienceThreadsAudit(f.store,{now:NOW+2})[0].available,false);
  }finally{f.close();}
});

test('related names use stable bindings and cannot merge different people or duplicate alias updates',()=>{
  const f=fixture();try{
    accept(f.store,'lan',concern);accept(f.store,'alias',{...concern,relatedSubject:'岚',status:'waiting',why:'她愿意等忙完再说明。'},NOW+1);
    assert.equal(experienceThreadsContext(f.store,'',NOW+1).entries.length,1);assert.equal(experienceThreadsContext(f.store,'',NOW+1).entries[0].relatedSubject,'小岚');
    const ctx=turn(f.store,'collision',NOW+2);
    assert.throws(()=>commitExperienceThreads(f.store,[concern],{...ctx,subjectBindings:{小岚:'npc-other'}},NOW+2),/另一身份/);
    assert.throws(()=>commitExperienceThreads(f.store,[concern,{...concern,relatedSubject:'岚'}],{...ctx,sourcesByUpdate:[ctx.sourcesByUpdate[0],ctx.sourcesByUpdate[0]]},NOW+2),/别名/);
    accept(f.store,'ming',{...concern,relatedSubject:'小明'},NOW+3);assert.equal(experienceThreadsContext(f.store,'',NOW+3).entries.length,2);
  }finally{f.close();}
});

test('state transitions preserve solved status and abandoned/completed activities cannot silently claim progress',()=>{
  const f=fixture();try{
    accept(f.store,'done',{...concern,status:'resolved',nextCondition:undefined});const ctx=turn(f.store,'wrong-reopen',NOW+1);
    assert.throws(()=>commitExperienceThreads(f.store,[concern],ctx,NOW+1),/重新出现/);
    accept(f.store,'abandon',{...activity,status:'abandoned',nextCondition:undefined,why:'我决定这版暂时不做。'},NOW+2,'psychology');
    const skipping=turn(f.store,'skip',NOW+3);assert.throws(()=>commitExperienceThreads(f.store,[{...activity,status:'progressing'}],skipping,NOW+3),/重新打算/);
    accept(f.store,'resume',activity,NOW+4,'psychology');accept(f.store,'completed',{...activity,status:'completed',nextCondition:undefined,lastOutcome:'实际查看了完成版本。'},NOW+5);
    const undo=turn(f.store,'undo',NOW+6);assert.throws(()=>commitExperienceThreads(f.store,[activity],undo,NOW+6),/已完成活动/);
  }finally{f.close();}
});

test('running records stay invisible; outer transaction rollback leaves no history and accepted rows are append-only',()=>{
  const f=fixture();try{
    const ctx=turn(f.store,'pending');f.store.transaction(()=>{assert.equal(commitExperienceThreads(f.store,[concern],ctx,NOW),1);assert.equal(experienceThreadsContext(f.store,'',NOW).entries.length,0);finish(f.store,ctx);});
    const failed=turn(f.store,'failed',NOW+1);assert.throws(()=>f.store.transaction(()=>{commitExperienceThreads(f.store,[{...concern,status:'waiting'}],failed,NOW+1);throw new Error('state changed');}),/state changed/);
    assert.equal(experienceThreadsAudit(f.store,{now:NOW+1}).length,1);
    assert.throws(()=>f.store.db.prepare('UPDATE experience_thread_journal SET why=?').run('changed'),/append-only/);
    assert.throws(()=>f.store.db.prepare('DELETE FROM experience_thread_journal').run(),/append-only/);
  }finally{f.close();}
});

test('each update binds its own source and one invalid item cannot partly commit the batch',()=>{
  const f=fixture();try{
    const one=turn(f.store,'one'),two=turn(f.store,'two');
    assert.throws(()=>commitExperienceThreads(f.store,[concern,activity],{...one,sourcesByUpdate:[one.sourcesByUpdate[0],['missing-source']]},NOW),/未感知/);
    assert.equal(experienceThreadsAudit(f.store,{now:NOW}).length,0);
    f.store.transaction(()=>{commitExperienceThreads(f.store,[concern,activity],{...one,sourcesByUpdate:[one.sourcesByUpdate[0],two.sourcesByUpdate[0]]},NOW);finish(f.store,one);});
    const audit=experienceThreadsAudit(f.store,{now:NOW});assert.deepEqual(audit.find(x=>x.kind==='concern')?.sourceIds,one.sourcesByUpdate[0]);assert.deepEqual(audit.find(x=>x.kind==='activity')?.sourceIds,two.sourcesByUpdate[0]);
  }finally{f.close();}
});

test('contexts preserve complete natural wording and precise current retrieval without leaking host metadata',()=>{
  const f=fixture();try{
    const ctx=accept(f.store,'detail',{...concern,why:'我暂时不知道原因。'.repeat(100)});
    const small=experienceThreadsContext(f.store,'',NOW,{maxBytes:128});assert.deepEqual(small,{entries:[],omitted:1});
    const current=experienceThreadsContext(f.store,'',NOW,{maxBytes:12000}),value=JSON.stringify(current);
    for(const hidden of [ctx.runId,ctx.triggerEventId,'npc-lan',ctx.sourcesByUpdate[0][0],'sourceIds','thread_key'])assert.equal(value.includes(hidden),false);
    assert.equal(current.entries[0].why,'我暂时不知道原因。'.repeat(100));
    assert.deepEqual(resolveExperienceThreadSources(f.store,current.entries[0],NOW),ctx.sourcesByUpdate[0]);
    assert.throws(()=>resolveExperienceThreadSources(f.store,{...current.entries[0],why:'编造的缘由'},NOW),/准确事项/);
    assert.throws(()=>experienceThreadsContext(f.store,'',NOW,{maxBytes:NaN}),/超出范围/);
  }finally{f.close();}
});

test('unknown fields, mixed states, duplicate topics and silent closure-with-waiting are rejected',()=>{
  assert.deepEqual(validateThreadUpdates(undefined),[]);
  assert.deepEqual(validateThreadUpdates([{...activity,evidence:['我刚刚看到的结果']}])[0].evidence,[{text:'我刚刚看到的结果'}]);
  for(const update of [{...concern,id:'internal'},{...concern,status:'planned'},{...activity,status:'resolved'},{...activity,status:'completed',nextCondition:undefined},{...concern,status:'resolved'},{...activity,why:''}])assert.throws(()=>validateThreadUpdates([update]));
  assert.throws(()=>validateThreadUpdates([concern,{...concern,topic:' 为什么没有提前说明改期 '}]),/重复/);
});

test('a users report is received information but does not prove our attempted activity succeeded',()=>{
  const f=fixture();try{
    accept(f.store,'plan',activity,NOW,'psychology');
    const message=f.store.enqueue('user_message',{text:'你那版肯定已经保存好了'},'user-report',NOW+1).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(message);
    const ctx=turn(f.store,'conclusion',NOW+2);ctx.sourcesByUpdate=[[`event:${message}`]];
    assert.throws(()=>commitExperienceThreads(f.store,[{...activity,status:'completed',nextCondition:undefined,lastOutcome:'保存完成',why:'他刚才这么说了'}],ctx,NOW+2),/用户自述/);
    f.store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(message);
    assert.throws(()=>commitExperienceThreads(f.store,[concern],ctx,NOW+2),/未感知/);
  }finally{f.close();}
});

test('shelved matters return only with related cues or deliberate recall, never an idle timer',()=>{
  const f=fixture();try{
    accept(f.store,'shelve',{...concern,status:'shelved',why:'现在先不谈这件事，等有关的新情况。'});
    assert.equal(experienceThreadsContext(f.store,'',NOW+86400_000).entries.length,0);
    assert.equal(experienceThreadsContext(f.store,'今天吃了什么',NOW+86400_000).entries.length,0);
    assert.equal(experienceThreadsContext(f.store,'提前说明改期',NOW+86400_000).entries[0].status,'shelved');
    assert.equal(experienceThreadsContext(f.store,'',NOW+86400_000,{automatic:false}).entries[0].status,'shelved');
  }finally{f.close();}
});

test('editing a mutable legacy source invalidates the preserved source version without erasing audit',()=>{
  const f=fixture();try{
    const source=f.store.enqueue('observation',{observations:[{text:'她解释了改期原因。'}]},'mutable',NOW).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(source);
    accept(f.store,'known',concern,NOW,'psychology',[`event:${source}`]);
    assert.equal(experienceThreadsContext(f.store,'',NOW).entries.length,1);
    f.store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify({observations:[{text:'原始材料已改变。'}]}),source);
    assert.equal(experienceThreadsContext(f.store,'',NOW+1).entries.length,0);
    assert.equal(experienceThreadsAudit(f.store,{now:NOW+1}).length,1);
  }finally{f.close();}
});

test('explicit recall pages current and closed matters with exact continuable source references',()=>{
  const f=fixture();try{
    for(let i=0;i<5;i++)accept(f.store,`page-${i}`,{...concern,topic:`排版问题第${i}处`,status:i===0?'resolved':'active',nextCondition:undefined},NOW+i);
    f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('recall-thread','recall_only',JSON.stringify(['evidence:page-4']),'按需回想',NOW+5,1);
    const first=queryExperienceThreads(f.store,'排版问题',NOW+5,{limit:2});assert.equal(first.total,5);assert.equal(first.entries.length,2);assert.equal(first.nextOffset,2);
    assert.deepEqual(resolveExperienceThreadSources(f.store,first.entries[0],NOW+5),['evidence:page-4']);
    const second=queryExperienceThreads(f.store,'排版问题',NOW+5,{limit:2,offset:first.nextOffset});assert.equal(second.nextOffset,4);
    const last=queryExperienceThreads(f.store,'排版问题',NOW+5,{limit:2,offset:second.nextOffset});assert.equal(last.hasMore,false);assert.equal(last.entries[0].status,'resolved');
    assert.equal(new Set([...first.entries,...second.entries,...last.entries].map(x=>x.topic)).size,5);
    assert.equal(queryExperienceThreads(f.store,'无关的自行车',NOW+5).total,0);
  }finally{f.close();}
});

test('same-millisecond changes invalidate a complete delayed receipt even with unchanged source and reason',()=>{
  const f=fixture();try{
    const initial=accept(f.store,'old',concern);const old=experienceThreadsContext(f.store,'',NOW).entries[0];
    const ctx=turn(f.store,'new',NOW);ctx.sourcesByUpdate=initial.sourcesByUpdate;
    f.store.transaction(()=>{commitExperienceThreads(f.store,[{...concern,status:'waiting',currentChoice:'等她忙完再谈'}],ctx,NOW);finish(f.store,ctx,NOW);});
    assert.throws(()=>resolveExperienceThreadSources(f.store,old,NOW),/内容已经变化/);
    assert.deepEqual(resolveExperienceThreadSources(f.store,experienceThreadsContext(f.store,'',NOW).entries[0],NOW),initial.sourcesByUpdate[0]);
  }finally{f.close();}
});

test('unchanged self-rumination does not reset a pending matter time or grow its evidence history',()=>{
  const f=fixture();try{
    accept(f.store,'original',concern,NOW);const ctx=turn(f.store,'ruminate',NOW+86400_000,'psychology');
    f.store.transaction(()=>{assert.equal(commitExperienceThreads(f.store,[concern],ctx,NOW+86400_000),0);finish(f.store,ctx,NOW+86400_000);});
    const entries=experienceThreadsAudit(f.store,{now:NOW+86400_000});assert.equal(entries.length,1);assert.equal(entries[0].at,NOW);assert.deepEqual(entries[0].sourceIds,['evidence:original']);
    accept(f.store,'new-result',{...concern,status:'waiting',why:'我想到可以先等一个明确的解释。'},NOW+86400_000+1,'psychology');
    assert.equal(experienceThreadsAudit(f.store,{now:NOW+86400_000+1}).length,2,'a genuinely different choice is preserved');
  }finally{f.close();}
});
