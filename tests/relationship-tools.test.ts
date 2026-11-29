import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitRelationships, initializeRelationshipStorage, relationshipContext } from '../src/relationship.ts';
import { executeRelationshipTool, isRelationshipTool, validateRelationshipToolArgs } from '../src/relationship-tools.ts';
import { readExperiencePage } from '../src/memory-evidence.ts';
import type { RelationshipUpdate } from '../src/relationship.ts';

const NOW=Date.parse('2026-09-22T08:00:00Z'), TOOL='recall_relationships';
const base:RelationshipUpdate={subject:'小岚',aspect:'competence',domain:'摄影',view:'她也许不太理解我的摄影风格，还需要多聊聊。',reason:'她的评价还没有谈到照片里的具体内容。',confidence:'tentative',basis:'experience'};
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-relationship-tools-')),store=new Store(dir);initializeRelationshipStorage(store);store.set('persona',{timezone:'Asia/Shanghai'});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
function accept(store:Store,key:string,updates:RelationshipUpdate[],at=NOW){
  const eventId=store.enqueue('observation',{observations:[{text:`${key}的外部感知。`}]},key,at).eventId,runId=`run:${key}`,source=`perception:${key}`;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  appendNovel(store,{id:source,at,sourceEventId:eventId,author:'perception',kind:'perception',text:`${key}：小岚向我解释了她对照片的看法。`,knownBy:['character'],sourceIds:[]});
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  store.transaction(()=>{commitRelationships(store,updates,{runId,triggerEventId:eventId,sourcesByUpdate:updates.map(()=>[source]),subjectBindings:{小岚:'npc-lan',岚:'npc-lan',小明:'npc-ming'}},at);
    store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,runId);});
  return {source,eventId,runId};
}
function output(store:Store,args:Record<string,string>,now=NOW){const result=executeRelationshipTool(store,TOOL,args,now);assert.equal(result.status,'succeeded',String(result.output.error));return result.output as any;}

test('natural subject, aspect and domain independently filter complete current judgments',t=>{
  const store=fixture(t);accept(store,'first',[base,{...base,aspect:'benevolence',domain:'日常相处',view:'她愿意听我解释，我觉得她有善意。'},
    {...base,subject:'小明',view:'我还不了解他是否擅长摄影。'}]);
  const page=output(store,{subject:'岚',aspect:'competence',domain:'摄影'});assert.equal(page.entries.length,1);assert.equal(page.entries[0].view,base.view);assert.equal(page.entries[0].current,true);
  assert.equal(output(store,{query:'善意'}).entries[0].aspect,'benevolence');
  assert.equal(output(store,{subject:'陌生人'}).total,0);assert.equal(output(store,{subject:'小明',query:'善意'}).total,0);
});

test('history labels old judgments as historical and exposes latest correction without rewriting the past',t=>{
  const store=fixture(t);accept(store,'old',[base]);const newView='她后来谈得很具体，我理解先前那句话不代表否定整个作品。';
  accept(store,'clarified',[{...base,basis:'correction',revises:base.view,view:newView,reason:'她后来解释了具体喜欢和不喜欢的地方。'}],NOW+1);
  const current=output(store,{subject:'小岚'},NOW+1);assert.equal(current.total,1);assert.equal(current.entries[0].view,newView);
  const history=output(store,{subject:'小岚',mode:'history'},NOW+1);assert.equal(history.total,2);assert.equal(history.entries[0].current,true);assert.equal(history.entries[1].current,false);assert.equal(history.entries[1].view,base.view);
  assert.match(history.note,/不代表现在仍/);assert.equal(history.entries[0].sourceIds.length,2);
});

test('precise original sources accompany the judgment and existing experience reading can expand them',t=>{
  const store=fixture(t);const first=accept(store,'old',[base]);accept(store,'new',[{...base,basis:'correction',revises:base.view,view:'我愿意重新听听她的意见。'}],NOW+1);
  const entry=output(store,{subject:'小岚'},NOW+1).entries[0];assert.equal(entry.sourceEvidence.length,2);
  assert.equal(entry.sourceEvidence[0].id,'perception:new','most recent clarifying evidence comes first');
  assert.ok(entry.sourceIds.includes(first.source));
  for(const source of entry.sourceEvidence){const expanded=readExperiencePage(store,source.id,NOW+1,{limit:4000});assert.ok(expanded.entries.find(item=>item.role==='target')?.text.includes('小岚向我解释'));}
  assert.equal(entry.sourceEvidenceOmitted,0);
});

test('recall-only views remain deliberately accessible, whereas source revocation cannot resurrect an old current view',t=>{
  const store=fixture(t);accept(store,'old',[base]);const latest=accept(store,'new',[{...base,view:'新的经历让我更愿意听她说完。'}],NOW+1);
  store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('temporary','recall_only',JSON.stringify([latest.source]),'不自动想起',NOW+2,1);
  assert.equal(relationshipContext(store,'',NOW+2).entries.length,0);assert.equal(output(store,{subject:'小岚'},NOW+2).entries.length,1);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(latest.source,'removed',NOW+3);
  assert.equal(output(store,{subject:'小岚'},NOW+3).total,0);
  const history=output(store,{subject:'小岚',mode:'history'},NOW+3);assert.equal(history.total,1);assert.equal(history.entries[0].view,base.view);assert.equal(history.entries[0].current,false);
});

test('history and current pagination return complete distinct entries with explicit continuation',t=>{
  const store=fixture(t);for(let i=0;i<9;i++)accept(store,`item-${i}`,[{...base,domain:`摄影主题${i}`,view:`关于摄影主题${i}，我还需要更多了解。`}],NOW+i);
  const views:string[]=[];let offset=0;
  for(let page=0;page<10;page++){const result=output(store,{subject:'小岚',limit:'2',offset:String(offset)},NOW+9);views.push(...result.entries.map((item:any)=>item.view));assert.equal(result.total,9);if(!result.hasMore)break;assert.ok(result.nextOffset>offset);offset=result.nextOffset;}
  assert.equal(views.length,9);assert.equal(new Set(views).size,9);
  assert.equal(executeRelationshipTool(store,TOOL,{subject:'小岚',offset:'10'},NOW+9).status,'failed');
});

test('large judgments are never silently truncated and the receipt remains below its bounded size',t=>{
  const store=fixture(t);const view='我欣赏她愿意认真解释，但暂时还不能确定是否理解所有细节。'.repeat(45),reason='依据这次实际交流形成的暂时理解。'.repeat(45),expectation='下次愿意听她说得更具体一些。'.repeat(45);
  assert.ok(view.length<=1600);assert.ok(reason.length<=1200);assert.ok(expectation.length<=1600);
  for(let i=0;i<15;i++)accept(store,`large-${i}`,[{...base,domain:`领域${i}`,view,reason,expectation}],NOW+i);
  const first=output(store,{subject:'小岚',limit:'20'},NOW+20);assert.ok(first.hasMore);assert.ok(first.entries.length<15);assert.ok(Buffer.byteLength(JSON.stringify(first))<=64_000);
  assert.ok(first.entries.every((item:any)=>item.view===view&&item.reason===reason&&item.expectation===expectation));
  assert.equal(first.nextOffset,first.entries.length);
  const second=output(store,{subject:'小岚',limit:'20',offset:String(first.nextOffset)},NOW+20);assert.ok(second.entries.length>0);
  assert.equal(new Set([...first.entries,...second.entries].map((item:any)=>item.domain)).size,first.entries.length+second.entries.length);
});

test('unaccepted or now-invisible judgments do not leak through direct query or source excerpts',t=>{
  const store=fixture(t);const accepted=accept(store,'visible',[base]);
  store.db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(accepted.runId);
  assert.equal(output(store,{subject:'小岚',mode:'history'}).total,0);
  store.db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(accepted.runId);
  store.set('narrative_context_cutoff',Number(store.db.prepare('SELECT max(seq) AS n FROM narrative_entries').get()!.n));
  assert.equal(output(store,{query:'摄影',mode:'history'}).total,0);
});

test('validation bounds tool parameters, never accepts host identifiers or silently coerces pagination',t=>{
  assert.equal(isRelationshipTool(TOOL),true);assert.equal(isRelationshipTool('read_relationship'),false);
  assert.deepEqual(validateRelationshipToolArgs(TOOL,{subject:' 小岚 ',mode:'history',limit:'3'}),{subject:'小岚',mode:'history',limit:'3'});
  for(const args of [{},{subject:'小岚',id:'private'},{subject:'小岚',aspect:'love_level'},{subject:'小岚',mode:'raw'},{subject:'小岚',offset:'-1'},
    {subject:'小岚',limit:'0'},{subject:'小岚',limit:'21'},{subject:'小岚',limit:2},{query:'a'.repeat(501)},{subject:'x\0y'}])assert.throws(()=>validateRelationshipToolArgs(TOOL,args));
  const store=fixture(t);assert.equal(executeRelationshipTool(store,TOOL,{subject:'小岚',id:'private'},NOW).status,'failed');
});
