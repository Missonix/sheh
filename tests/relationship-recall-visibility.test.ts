import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitRelationships, type RelationshipUpdate } from '../src/relationship.ts';
import { executeRelationshipTool } from '../src/relationship-tools.ts';
import { recallReceiptIsCurrent } from '../src/recall-visibility.ts';

const NOW=Date.parse('2026-09-22T08:00:00Z');
const original:RelationshipUpdate={subject:'小岚',aspect:'reliability',domain:'约定时间',view:'她这次没有按约定到，我还需要了解原因。',reason:'我看到时间已过，她还没到。',confidence:'tentative',basis:'experience'};
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-relationship-receipt-'));let store=new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {get store(){return store;},reopen(){store.close();store=new Store(dir);}};
}
function accept(store:Store,key:string,updates:RelationshipUpdate[],at=NOW,sources?:string[]){
  const eventId=store.enqueue('observation',{observations:[{text:`${key}：她告诉我发生的事情。`,sense:'hearing'}]},key,at).eventId;
  const sourceId=`perception:${key}`,runId=`run:${key}`;
  appendNovel(store,{id:sourceId,at,sourceEventId:eventId,author:'perception',kind:'perception',text:`${key}：她告诉我发生的事情。`,knownBy:['character'],sourceIds:[]});
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  store.transaction(()=>{
    commitRelationships(store,updates,{runId,triggerEventId:eventId,sourcesByUpdate:updates.map(()=>sources??[sourceId]),subjectBindings:{小岚:'npc-lan',小何:'npc-he'}},at);
    store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
    store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,runId);
  });
  return sourceId;
}
function receipt(store:Store,args:Record<string,string>,at=NOW){
  const result={tool:'recall_relationships',...executeRelationshipTool(store,'recall_relationships',args,at)};
  assert.equal(result.status,'succeeded');return result;
}

test('queued current relationship views expire after clarification while already-qualified history remains valid',t=>{
  const f=fixture(t);
  accept(f.store,'first',[original,{...original,aspect:'competence',domain:'摄影',view:'我欣赏她对光线的把握。'}]);
  const old=receipt(f.store,{subject:'小岚',aspect:'reliability'});
  const unrelated=receipt(f.store,{subject:'小岚',aspect:'competence'});
  assert.equal(recallReceiptIsCurrent(f.store,old,NOW),true);
  const correction={...original,basis:'correction' as const,revises:original.view,view:'她先发过改时间的消息，是我漏看了。',reason:'我实际看到她之前发来的改期说明。'};
  const newSource=accept(f.store,'clarification',[correction],NOW+1);
  assert.equal(recallReceiptIsCurrent(f.store,old,NOW+1),false);
  assert.equal(recallReceiptIsCurrent(f.store,unrelated,NOW+1),true,'another aspect is unaffected');
  const history=receipt(f.store,{subject:'小岚',aspect:'reliability',mode:'history',offset:'1'},NOW+1);
  assert.equal((history.output as any).entries[0].current,false);
  assert.equal(recallReceiptIsCurrent(f.store,history,NOW+1),true);
  f.reopen();assert.equal(recallReceiptIsCurrent(f.store,old,NOW+1),false);assert.equal(recallReceiptIsCurrent(f.store,history,NOW+1),true);
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(newSource,'withdrawn',NOW+2);
  assert.equal(recallReceiptIsCurrent(f.store,old,NOW+2),false,'hiding the correction does not make the old opinion current again');
  assert.equal(recallReceiptIsCurrent(f.store,history,NOW+2),true,'the explicitly historical original keeps its own valid source');
});

test('deliberate relationship recall survives recall-only demotion but rejects revoked or changed source content',t=>{
  const f=fixture(t);
  const eventId=f.store.enqueue('observation',{observations:[{text:'一次早期实际交谈。',sense:'hearing'}]},'early-observation',NOW).eventId;
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  const sourceId=`event:${eventId}`;accept(f.store,'original',[original],NOW,[sourceId]);
  const read=receipt(f.store,{subject:'小岚'});
  f.store.db.prepare('INSERT INTO memory_access VALUES (?,?,?,?,?,?)').run('old-memory','recall_only',JSON.stringify([sourceId]),'only when recalled',NOW+1,1);
  assert.equal(recallReceiptIsCurrent(f.store,read,NOW+1),true);
  const source=f.store.db.prepare('SELECT body FROM events WHERE id=?').get(eventId) as {body:string};
  f.store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify({observations:[{text:'这段来源已被纠正，原先的字句不再成立。'}]}),eventId);
  assert.equal(recallReceiptIsCurrent(f.store,read,NOW+2),false,'same address with different content is not the old evidence');
  f.store.db.prepare('UPDATE events SET body=? WHERE id=?').run(source.body,eventId);
  assert.equal(recallReceiptIsCurrent(f.store,read,NOW+2),true);
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(sourceId,'forgotten',NOW+3);
  assert.equal(recallReceiptIsCurrent(f.store,read,NOW+3),false);
  f.reopen();assert.equal(recallReceiptIsCurrent(f.store,read,NOW+3),false);
});

test('historical relationship receipts beyond the first page can be delivered without inventing current status',t=>{
  const f=fixture(t);
  for(let i=0;i<25;i++)accept(f.store,`meeting-${i}`,[{...original,view:`第${i+1}次相处后，我对她的守时习惯多了一些认识。`}],NOW+i);
  const deepPage=receipt(f.store,{subject:'小岚',aspect:'reliability',mode:'history',offset:'24',limit:'1'},NOW+24);
  assert.equal((deepPage.output as any).entries[0].current,false);
  assert.equal(recallReceiptIsCurrent(f.store,deepPage,NOW+24),true);
  accept(f.store,'unrelated',[{...original,subject:'小何',view:'他会提前确认好见面的时间。'}],NOW+25);
  assert.equal(recallReceiptIsCurrent(f.store,deepPage,NOW+25),true);
  const inaccurate=structuredClone(deepPage);(inaccurate.output as any).entries[0].current=true;
  assert.equal(recallReceiptIsCurrent(f.store,inaccurate,NOW+25),false);
});

test('relationship recall validates all displayed fields and nested excerpts before delayed delivery',t=>{
  const f=fixture(t);accept(f.store,'first',[original]);const read=receipt(f.store,{subject:'小岚'});
  for(const [field,value] of [['view','另一个判断。'],['reason','并未发生过的原因。'],['at',NOW+1],['sourceIds',[]]]){
    const altered=structuredClone(read);(altered.output as any).entries[0][field as string]=value;
    assert.equal(recallReceiptIsCurrent(f.store,altered,NOW+1),false,String(field));
  }
  const unknown=structuredClone(read);(unknown.output as any).entries[0].sourceEvidence=[{id:'not-known'}];
  assert.equal(recallReceiptIsCurrent(f.store,unknown,NOW),false);
  assert.equal(recallReceiptIsCurrent(f.store,{tool:'recall_relationships',status:'succeeded',output:{entries:[]}},NOW),true);
  assert.equal(recallReceiptIsCurrent(f.store,{tool:'recall_relationships',status:'failed',output:{error:'稍后再试'}},NOW),true);
});
