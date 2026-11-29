import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { behaviorContinuityAudit,behaviorContinuityContext,captureBehaviorReferences,commitBehaviorContinuity,initializeBehaviorContinuity,procedureRecallStatus,queryPractices,resolveBehaviorSources,resolvePracticeCandidateSources,validateBehaviorChoice,validatePracticeUpdates } from '../src/behavior-continuity.ts';
import type { BehaviorChoice,BehaviorCommitContext,PracticeUpdate } from '../src/behavior-continuity.ts';
import type { MemoryItem } from '../src/memory-types.ts';
const NOW=Date.parse('2026-09-23T08:00:00Z');
const choice:BehaviorChoice={wants:['想认真听完她说的事','想把手上的作品完成'],concerns:['同时做两件事容易都顾不好'],chooses:'先听她说完眼前这一段，再继续处理作品。',revisitWhen:'她的事情告一段落时，再决定是不是继续聊'};
const candidate='遇到听起来刺耳的评价，可以先问清楚指的是哪个细节，再决定是否采纳。';
function fixture(){const dir=mkdtempSync(join(tmpdir(),'ssai-behavior-'));let store=new Store(dir);initializeBehaviorContinuity(store);return {get store(){return store;},reopen(){store.close();store=new Store(dir);initializeBehaviorContinuity(store);},close(){store.close();rmSync(dir,{recursive:true,force:true});}};}
function turn(store:Store,key:string,at=NOW):BehaviorCommitContext {
  const eventId=store.enqueue('observation',{observations:[{text:'实际听到了一句评价。'}]},key,at).eventId;store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const id=`thought:${key}`;appendNovel(store,{id,at,sourceEventId:eventId,author:'character',kind:'psychology',text:'我正在认真考虑自己的选择。',knownBy:['character'],sourceIds:[]});
  const runId=`run:${key}`;store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  return {runId,triggerEventId:eventId,choiceSourceIds:[id],sourcesByPracticeUpdate:[[id]],shownCandidates:[candidate],shownCandidateReferences:captureBehaviorReferences(store,behaviorContinuityContext(store,'',at,{automatic:false,includeDeferred:true}),at)};
}
function finish(store:Store,ctx:BehaviorCommitContext,at=NOW){store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(ctx.triggerEventId);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,ctx.runId);}
function seed(store:Store,key='practice.ask-first',content=candidate,at=NOW):MemoryItem {
  const ctx=turn(store,`seed:${key}:${at}`,at);finish(store,ctx,at);
  const memory:MemoryItem={id:key,key,layer:'long',kind:'procedure',content,reason:'回想先前真正发生的沟通后整理出的待考虑做法。',sourceIds:ctx.choiceSourceIds!,confidence:.7,retention:'stable',validUntil:null,occurredAt:at,createdAt:at,updatedAt:at,revision:1,status:'active',ownerSet:false,core:true,topic:'面对批评'};
  write(store,memory);return memory;
}
function write(store:Store,memory:MemoryItem){store.db.prepare('INSERT OR REPLACE INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(memory.key,memory.id,memory.layer,memory.status,0,memory.validUntil,memory.retention,memory.updatedAt,JSON.stringify(memory));}
function accept(store:Store,key:string,at:number,choice?:BehaviorChoice,updates:PracticeUpdate[]=[]){const ctx=turn(store,key,at);ctx.sourcesByPracticeUpdate=updates.map(()=>ctx.choiceSourceIds!);ctx.shownCandidates=updates.map(x=>x.candidate);store.transaction(()=>{commitBehaviorContinuity(store,choice,updates,ctx,at);finish(store,ctx,at);});return ctx;}

test('optional important choices persist across restart without requiring a report every ordinary turn',()=>{
  const f=fixture();try{
    assert.deepEqual(commitBehaviorContinuity(f.store,undefined,[],{runId:'none',triggerEventId:'none'},NOW),{choices:0,practices:0});
    const ctx=accept(f.store,'decision',NOW,choice);f.reopen();assert.deepEqual(behaviorContinuityContext(f.store,'',NOW+86400_000).choice,{...choice,at:NOW});
    assert.deepEqual(commitBehaviorContinuity(f.store,choice,[],ctx,NOW),{choices:0,practices:0});assert.equal(behaviorContinuityAudit(f.store,{now:NOW}).choices.length,1);
    const content=JSON.stringify(behaviorContinuityContext(f.store,'',NOW));for(const value of [ctx.runId,ctx.triggerEventId,ctx.choiceSourceIds![0],'sourceIds'])assert.equal(content.includes(value),false);
  }finally{f.close();}
});

test('new important choice supersedes old, while revoked newest choice cannot revive obsolete priorities',()=>{
  const f=fixture();try{
    accept(f.store,'first',NOW,choice);const next=accept(f.store,'second',NOW+1,{...choice,chooses:'她已经说完，我现在继续处理作品。'});
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(next.choiceSourceIds![0],'removed',NOW+2);
    assert.equal(behaviorContinuityContext(f.store,'',NOW+2).choice,undefined);
    const audit=behaviorContinuityAudit(f.store,{now:NOW+2});assert.equal(audit.choices.length,2);assert.equal(audit.choices[0].current,true);assert.equal(audit.choices[0].available,false);
  }finally{f.close();}
});

test('background procedure remains a candidate until an actual character turn accepts it',()=>{
  const f=fixture();try{
    const memory=seed(f.store);let current=behaviorContinuityContext(f.store,'批评',NOW);assert.equal(current.practiceCandidates[0].candidate,candidate);assert.deepEqual(current.adoptedPractices,[]);
    assert.equal(procedureRecallStatus(f.store,memory,NOW),'candidate');
    const update:PracticeUpdate={candidate,action:'accept',reason:'这和我想保留判断又避免误会的做法相符。'};
    const background=turn(f.store,'background',NOW+1);f.store.db.prepare("UPDATE runs SET purpose='memory' WHERE id=?").run(background.runId);
    assert.throws(()=>commitBehaviorContinuity(f.store,undefined,[update],background,NOW+1),/后台整理不能/);
    accept(f.store,'own-decision',NOW+2,undefined,[update]);f.reopen();current=behaviorContinuityContext(f.store,'',NOW+2);
    assert.deepEqual(current.practiceCandidates,[]);assert.equal(current.adoptedPractices[0].practice,candidate);assert.equal(procedureRecallStatus(f.store,memory,NOW+2),'accepted');
    assert.deepEqual(resolvePracticeCandidateSources(f.store,candidate,NOW+2),memory.sourceIds);
  }finally{f.close();}
});

test('character may adapt or defer a candidate; deferred suggestions are not repeatedly imposed',()=>{
  const f=fixture();try{
    const memory=seed(f.store);accept(f.store,'defer',NOW+1,undefined,[{candidate,action:'defer',reason:'目前的经历还少，我暂时不把它当固定办法。',revisitWhen:'再遇到类似评价时看看是否适用'}]);
    assert.equal(behaviorContinuityContext(f.store,'',NOW+1).practiceCandidates.length,0);assert.equal(behaviorContinuityContext(f.store,'',NOW+1).adoptedPractices.length,0);
    assert.equal(behaviorContinuityContext(f.store,'',NOW+1,{includeDeferred:true}).practiceCandidates.length,1);assert.equal(procedureRecallStatus(f.store,memory,NOW+1),'deferred');
    const adapted='遇到具体而诚恳的评价时先问清楚；只有轻率否定时不必急着说服对方。';
    accept(f.store,'adapt',NOW+2,undefined,[{candidate,action:'adapt',practice:adapted,reason:'我想保留选择，不把每次冒犯都变成追问的义务。'}]);
    assert.equal(behaviorContinuityContext(f.store,'',NOW+2).adoptedPractices[0].practice,adapted);assert.equal(procedureRecallStatus(f.store,memory,NOW+2),'adapted');
  }finally{f.close();}
});

test('a later background rewrite cannot silently replace the practice a character adopted',()=>{
  const f=fixture();try{
    const memory=seed(f.store);accept(f.store,'accept',NOW+1,undefined,[{candidate,action:'accept',reason:'我愿意以后这样试试。'}]);
    const revised={...memory,content:'任何评价都先照单全收，不要有自己的判断。',updatedAt:NOW+2,revision:2};write(f.store,revised);
    const current=behaviorContinuityContext(f.store,'',NOW+2);assert.equal(current.adoptedPractices[0].practice,candidate);assert.equal(current.practiceCandidates[0].candidate,revised.content);
    assert.equal(procedureRecallStatus(f.store,revised,NOW+2),'candidate');
    const old=turn(f.store,'old-accept',NOW+3);assert.throws(()=>commitBehaviorContinuity(f.store,undefined,[{candidate,action:'accept',reason:'还按旧候选处理'}],old,NOW+3),/已变化|实际展开/);
  }finally{f.close();}
});

test('unshown or ambiguous candidates are rejected without committing an otherwise valid choice',()=>{
  const f=fixture();try{
    seed(f.store);const ctx=turn(f.store,'hidden',NOW+1);ctx.shownCandidates=[];ctx.shownCandidateReferences=[];
    assert.throws(()=>commitBehaviorContinuity(f.store,choice,[{candidate,action:'accept',reason:'凭空猜中了原文'}],ctx,NOW+1),/实际展开/);
    assert.equal(behaviorContinuityAudit(f.store,{now:NOW+1}).choices.length,0);
    seed(f.store,'another-key',candidate,NOW+2);const ambiguous=turn(f.store,'ambiguous',NOW+3);
    assert.throws(()=>commitBehaviorContinuity(f.store,undefined,[{candidate,action:'accept',reason:'分不清是哪份来源'}],ambiguous,NOW+3),/实际展开|歧义/);
  }finally{f.close();}
});

test('practice source revocation hides both candidate and adopted rule while retaining administrative evidence',()=>{
  const f=fixture();try{
    const memory=seed(f.store);accept(f.store,'accept',NOW+1,undefined,[{candidate,action:'accept',reason:'这个做法值得尝试。'}]);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(memory.sourceIds[0],'removed',NOW+2);
    const current=behaviorContinuityContext(f.store,'',NOW+2);assert.deepEqual(current.practiceCandidates,[]);assert.deepEqual(current.adoptedPractices,[]);
    assert.equal(behaviorContinuityAudit(f.store,{now:NOW+2}).practices[0].available,false);
  }finally{f.close();}
});

test('recall-only sources do not automatically enter behavior context but remain deliberately retrievable',()=>{
  const f=fixture();try{
    const memory=seed(f.store);const ctx=accept(f.store,'choice',NOW+1,choice);
    f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('hidden','recall_only',JSON.stringify([...memory.sourceIds,...ctx.choiceSourceIds!]),'按需回想',NOW+2,1);
    assert.equal(behaviorContinuityContext(f.store,'',NOW+2).choice,undefined);assert.equal(behaviorContinuityContext(f.store,'',NOW+2).practiceCandidates.length,0);
    const explicit=behaviorContinuityContext(f.store,'',NOW+2,{automatic:false});assert.ok(explicit.choice);assert.equal(explicit.practiceCandidates.length,1);
    assert.deepEqual(resolvePracticeCandidateSources(f.store,candidate,NOW+2),memory.sourceIds);
  }finally{f.close();}
});

test('pending decisions stay hidden and transaction rejection rolls back choice and adoption together',()=>{
  const f=fixture();try{
    seed(f.store);const ctx=turn(f.store,'pending',NOW+1);
    assert.throws(()=>f.store.transaction(()=>{commitBehaviorContinuity(f.store,choice,[{candidate,action:'accept',reason:'我选择这样试试'}],ctx,NOW+1);assert.equal(behaviorContinuityContext(f.store,'',NOW+1).choice,undefined);throw new Error('stale');}),/stale/);
    assert.deepEqual(behaviorContinuityAudit(f.store,{now:NOW+1}),{choices:[],practices:[]});
    accept(f.store,'accepted',NOW+2,choice,[{candidate,action:'accept',reason:'我选择这样试试'}]);
    assert.throws(()=>f.store.db.prepare('UPDATE behavior_choice_journal SET body=?').run('{}'),/append-only/);
    assert.throws(()=>f.store.db.prepare('DELETE FROM behavior_practice_journal').run(),/append-only/);
  }finally{f.close();}
});

test('budgets omit whole choices or practices rather than cutting off their exception clauses',()=>{
  const f=fixture();try{
    seed(f.store);accept(f.store,'choice',NOW+1,choice);
    const small=behaviorContinuityContext(f.store,'',NOW+1,{maxBytes:128});assert.equal(small.choice,undefined);assert.equal(small.practiceCandidates.length,0);assert.ok(small.omitted.choices>0);assert.ok(small.omitted.candidates>0);
    const current=behaviorContinuityContext(f.store,'',NOW+1);assert.equal(current.choice?.chooses,choice.chooses);assert.equal(current.practiceCandidates[0].candidate,candidate);
  }finally{f.close();}
});

test('choice and practice contracts preserve optionality and reject disguised automatic adoption',()=>{
  assert.equal(validateBehaviorChoice(undefined),undefined);assert.deepEqual(validatePracticeUpdates(undefined),[]);
  assert.throws(()=>validateBehaviorChoice({chooses:'每轮机械打卡'}),/普通回合不必/);
  assert.throws(()=>validateBehaviorChoice({...choice,goalId:'engineering'}),/不支持/);
  assert.throws(()=>validatePracticeUpdates([{candidate,action:'adapt',reason:'没有写具体做法'}]),/具体做法/);
  assert.throws(()=>validatePracticeUpdates([{candidate,action:'defer',reason:'暂缓',practice:'已经采用'}]),/已采用/);
  assert.throws(()=>validatePracticeUpdates([{candidate,action:'accept',reason:'直接改掉',practice:'完全不同的做法'}]),/adapt/);
});

test('a candidate source edited after display is rejected even when the candidate text and timestamp are identical',()=>{
  const f=fixture();try{
    const memory=seed(f.store);
    const event=f.store.enqueue('observation',{observations:[{text:'确实先询问了评价含义，误会得到澄清。'}]},'legacy-source',NOW).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(event);write(f.store,{...memory,sourceIds:[`event:${event}`]});
    const ctx=turn(f.store,'prepared',NOW+1),reference=ctx.shownCandidateReferences!.find(ref=>ref.kind==='candidate')!;
    f.store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify({observations:[{text:'原始记录已经被改成别的内容。'}]}),event);
    assert.throws(()=>resolveBehaviorSources(f.store,reference,NOW+2),/来源已经变化/);
    assert.throws(()=>commitBehaviorContinuity(f.store,undefined,[{candidate,action:'accept',reason:'沿用旧快照'}],ctx,NOW+2),/来源已经变化/);
    assert.equal(behaviorContinuityAudit(f.store,{now:NOW+2}).practices.length,0);
  }finally{f.close();}
});

test('a same-text background revision cannot silently replace sources captured before inference',()=>{
  const f=fixture();try{
    const memory=seed(f.store),ctx=turn(f.store,'prepared',NOW+1),other=turn(f.store,'other-source',NOW+1);
    write(f.store,{...memory,sourceIds:other.choiceSourceIds!,revision:2});
    assert.throws(()=>commitBehaviorContinuity(f.store,undefined,[{candidate,action:'adapt',practice:'保留这个思路，但不要求每次都追問。',reason:'新的选择'}],ctx,NOW+2),/来源已经变化/);
    assert.throws(()=>commitBehaviorContinuity(f.store,undefined,[{candidate,action:'accept',reason:'只猜中原文'}],{...ctx,shownCandidateReferences:undefined},NOW+2),/来源快照/);
  }finally{f.close();}
});

test('deferred practice recall is paginated and a real recalled snapshot can later be accepted',()=>{
  const f=fixture();try{
    const first=seed(f.store);accept(f.store,'defer',NOW+1,undefined,[{candidate,action:'defer',reason:'先留作候选'}]);
    for(let i=0;i<4;i++)seed(f.store,`practice.other${i}`,`面对批评可以考虑的第${i}个做法。`,NOW+2+i);
    f.store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('practice-recall','recall_only',JSON.stringify(first.sourceIds),'按需回想',NOW+6,1);
    const one=queryPractices(f.store,'批评',NOW+6,{limit:2}),two=queryPractices(f.store,'批评',NOW+6,{offset:one.nextOffset,limit:2}),last=queryPractices(f.store,'批评',NOW+6,{offset:two.nextOffset,limit:2});
    assert.equal(one.total,5);assert.equal(last.hasMore,false);const reference=[...one.entries,...two.entries,...last.entries].find(ref=>ref.kind==='candidate'&&ref.entry.candidate===candidate)!;assert.ok(reference);
    const ctx=turn(f.store,'read-then-accept',NOW+7);ctx.shownCandidateReferences=[reference];
    const update:PracticeUpdate={candidate,action:'accept',reason:'仔细回想之后愿意这样试试。'};
    f.store.transaction(()=>{assert.equal(commitBehaviorContinuity(f.store,undefined,[update],ctx,NOW+7).practices,1);finish(f.store,ctx,NOW+7);});
    assert.throws(()=>resolveBehaviorSources(f.store,reference,NOW+7),/已经变化/,'adoption changes the candidate state even within the same millisecond');
    assert.equal(commitBehaviorContinuity(f.store,undefined,[update],ctx,NOW+7).practices,0,'committed retry stays idempotent despite its now stale pre-call candidate');
    assert.equal(behaviorContinuityContext(f.store,'',NOW+7,{automatic:false}).adoptedPractices[0].practice,candidate);
  }finally{f.close();}
});

test('unchanged self-rumination cannot duplicate or resurrect a choice with revoked original evidence',()=>{
  const f=fixture();try{
    const initial=accept(f.store,'choice',NOW,choice);accept(f.store,'ruminate',NOW+1,choice);
    assert.equal(behaviorContinuityAudit(f.store,{now:NOW+1}).choices.length,1);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(initial.choiceSourceIds![0],'removed',NOW+2);
    const ctx=turn(f.store,'resurrect',NOW+3);assert.throws(()=>commitBehaviorContinuity(f.store,choice,[],ctx,NOW+3),/重建已不可回想/);
  }finally{f.close();}
});

test('duplicate background candidate surfaces are omitted with counts and cannot break an ordinary context build',()=>{
  const f=fixture();try{
    seed(f.store,'first');seed(f.store,'second');
    const context=behaviorContinuityContext(f.store,'',NOW);assert.deepEqual(context.practiceCandidates,[]);assert.equal(context.omitted.candidates,2);
    assert.deepEqual(captureBehaviorReferences(f.store,context,NOW),[]);
    assert.equal(queryPractices(f.store,'批评',NOW).entries.length,0);
    assert.throws(()=>resolvePracticeCandidateSources(f.store,candidate,NOW),/准确的经验候选/);
    const ctx=turn(f.store,'safe-chat',NOW+1);accept(f.store,'choose-other',NOW+1,choice);
    assert.equal(behaviorContinuityContext(f.store,'',NOW+1).choice?.chooses,choice.chooses);
    assert.throws(()=>commitBehaviorContinuity(f.store,undefined,[{candidate,action:'accept',reason:'任选一份'}],ctx,NOW+1),/来源快照/);
  }finally{f.close();}
});
