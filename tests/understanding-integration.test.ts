import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { Kernel } from '../src/kernel.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { validateCharacterTurn, prepareCharacterPrompt } from '../src/character-narrative.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { projectCharacterInput, translateCharacterModelTurn } from '../src/character-surface.ts';
import { executeMemoryTool } from '../src/memory-tools.ts';
import { memoryEvidence, resolveFullMemoryEvidence } from '../src/memory-evidence.ts';
import { commitUnderstandings, searchUnderstandings, understandingContext, resolveUnderstandingSources } from '../src/understanding.ts';
import { executeUnderstandingTool, validateUnderstandingToolArgs } from '../src/understanding-tools.ts';
import type { NarrativeProvider } from '../src/narrative-types.ts';
import type { UnderstandingKind } from '../src/understanding.ts';

const NOW = Date.parse('2026-09-21T08:00:00.123Z');
const zone = 'Asia/Shanghai';
const persona = await loadPersona(resolve('characters/linche.json'));
function fixture(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'ssai-understanding-integration-'));const store=new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return{dir,store};
}
function accepted(store:Store,key:string,text:string,at=NOW,kind:UnderstandingKind='person'){
  const eventId=store.enqueue('user_message',{text:'我愿意认真听你解释。'},key,at).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in','我愿意认真听你解释。',?,?)").run(key,at,eventId);
  const runId=`run:${key}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES (?,?,0,?,?,'completed','character')").run(runId,eventId,at,at);
  appendNovel(store,{id:`${runId}:0`,at,sourceEventId:eventId,author:'character',kind:'psychology',text:'她愿意听我说完，我稍微放松了一些。',knownBy:['character'],sourceIds:[eventId]});
  store.transaction(()=>commitUnderstandings(store,[{subject:'小岚',kind,text}],{runId,triggerEventId:eventId,sourceIds:[`${runId}:0`]},at));
  return{eventId,runId};
}
function receipt(tool:string,result:any,args:Record<string,string>,now=NOW){return projectCharacterInput({now,persona:{name:'林澈',timezone:zone},trigger:{kind:'tool_result',body:{tool,status:result.status,output:result.output,args}},recentExperience:[]},zone);}
function translated(tool:string,args:Record<string,string>,refs:any){const value:any=translateCharacterModelTurn({psychology:{text:'回想一下。'},speech:[],actions:[{kind:'tool',tool,args}],nextWakeMinutes:120},refs);return value.actions[0].args;}
function completePromptReceipt(tool:string,result:any,args:Record<string,string>,now=NOW){
  const prepared=prepareCharacterPrompt({instanceId:'fixture',now,persona,state:createInitialState(persona,now),
    trigger:{id:'receipt-fixture',kind:'tool_result',createdAt:now,body:{tool,status:result.status,output:result.output,args}},
    memories:[],recentMessages:[],availableTools:['search_understandings','read_understanding','read_experience'],
    narrative:{mind:{focus:'回想刚才的经历',intentions:[],location:'家中',updatedAt:now,drives:{curiosity:.4,shareDesire:.4,socialNeed:.4}},recentExperience:[],cast:[],sleeping:false}});
  return prepared;
}

test('natural shown time and sanitized passage round-trip to exact underlying milliseconds and original prose',t=>{
  const f=fixture(t);const original='我想起 message 90 里的那次交流。她听完解释，让我愿意重新了解她。';accepted(f.store,'millisecond',original);
  const result=executeUnderstandingTool(f.store,'search_understandings',{subject:'小岚'},NOW);
  const {input,references}=receipt('search_understandings',result,{subject:'小岚'});const item=input.trigger.body.output.entries[0];
  assert.equal(item.at,'2026-09-21 16:00:00');assert.ok(!item.passage.includes('message 90'));
  const args=translated('read_understanding',{subject:item.subject,passage:item.passage,at:item.at},references);
  assert.equal(args.at,String(NOW));assert.equal(args.passage,original);
  const read=executeUnderstandingTool(f.store,'read_understanding',args,NOW);
  assert.equal(read.status,'succeeded');assert.equal((read.output as any).text,original);
  assert.ok(!JSON.stringify(input).includes('run:millisecond'));
});

test('long paragraphs can be quoted and paged through real validator without contract limit disagreement',t=>{
  const f=fixture(t);const text='她的解释让我重新理解了上次的误会。'.repeat(180);assert.ok(text.length>2400&&text.length<=4000);accepted(f.store,'long',text);
  const first=executeUnderstandingTool(f.store,'read_understanding',{subject:'小岚',limit:'4000'},NOW);assert.equal(first.status,'succeeded');
  const {input,references}=receipt('read_understanding',first,{subject:'小岚'});
  const args=translated('read_understanding',{subject:'小岚',passage:input.trigger.body.output.text,at:input.trigger.body.output.at,offset:'1700',limit:'4000'},references);
  assert.doesNotThrow(()=>validateUnderstandingToolArgs('read_understanding',args));
  const next=executeUnderstandingTool(f.store,'read_understanding',args,NOW);assert.equal(next.status,'succeeded');assert.equal((next.output as any).text,text.slice(1700));
  assert.throws(()=>validateUnderstandingToolArgs('read_understanding',{subject:'小岚',limit:'4001'}),/范围/);
  assert.ok(Buffer.byteLength(JSON.stringify(first.output))<30_000);
});

test('understanding search continuation keeps its original window when newer experiences arrive',t=>{
  const f=fixture(t);for(let i=0;i<5;i++)accepted(f.store,`page-${i}`,`第${i}次交流后，我多了解了她一些。`,NOW+i);
  const searchArgs={subject:'小岚',limit:'2'};const first=executeUnderstandingTool(f.store,'search_understandings',searchArgs,NOW+4);
  const view=receipt('search_understandings',first,searchArgs,NOW+4);assert.equal(view.input.trigger.body.output.canContinue,true);
  assert.ok(!JSON.stringify(view.input).includes('asOf'));
  accepted(f.store,'new-page','这次是分页开始以后才发生的相遇。',NOW+5);
  const nextArgs=translated('search_understandings',{...searchArgs,continue:'true'},view.references);
  assert.equal(nextArgs.asOf,String(NOW+4));assert.equal(nextArgs.offset,'2');assert.ok(!('continue'in nextArgs));
  const next=executeUnderstandingTool(f.store,'search_understandings',nextArgs,NOW+5);assert.equal(next.status,'succeeded');
  const all=[...(first.output as any).entries,...(next.output as any).entries];assert.equal(new Set(all.map((entry:any)=>entry.text)).size,4);
  assert.equal((next.output as any).total,5);assert.ok(!(next.output as any).entries.some((entry:any)=>entry.text.includes('分页开始以后')));
  assert.throws(()=>translated('search_understandings',{subject:'小岚',asOf:String(NOW)},view.references),/内部时间/);
  assert.throws(()=>translated('search_understandings',{query:'不同搜索',continue:'true'},view.references),/重新查找/);
  f.store.set('narrative_context_cutoff',9999);
  assert.equal(executeUnderstandingTool(f.store,'search_understandings',nextArgs,NOW+5).status,'failed');
});

test('an unquoted single-source understanding shows its recorded thought without inventing a cited message',t=>{
  const f=fixture(t);const acceptedTurn=accepted(f.store,'source','那次对话中，她认真听了我的解释。我感到被尊重，但仍想慢慢认识她。');
  const read=executeUnderstandingTool(f.store,'read_understanding',{subject:'小岚'},NOW);assert.equal(read.status,'succeeded');
  assert.equal((read.output as any).sourceEvidence[0].kind,'psychology');
  const {input,references}=receipt('read_understanding',read,{subject:'小岚'});const sources=input.trigger.body.output.sourceEvidence;
  assert.equal(sources[0].text,'她愿意听我说完，我稍微放松了一些。');assert.equal(sources.length,1);
  assert.match(input.trigger.body.output.sourceEvidenceNote,/没有记下究竟哪句话/);
  const args=translated('read_experience',{passage:sources[0].text,at:sources[0].at},references);
  const expanded=executeMemoryTool(f.store,'read_experience',args,NOW);assert.equal(expanded.status,'succeeded');
  assert.equal((expanded.output as any).entries[0].text,'她愿意听我说完，我稍微放松了一些。');
  assert.ok(!JSON.stringify(input).includes(acceptedTurn.runId));assert.ok(!JSON.stringify(input).includes(acceptedTurn.eventId));
});

test('understanding recall receipts cannot become fresh memory evidence',t=>{
  const f=fixture(t);
  for(const tool of ['search_understandings','read_understanding']){
    const eventId=f.store.enqueue('tool_result',{tool,status:'succeeded',output:{text:'旧的认识副本。'}},tool,NOW).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
    appendNovel(f.store,{id:`receipt:${tool}`,at:NOW,sourceEventId:eventId,author:'runtime',kind:'tool_result',text:'查询旧理解。',knownBy:['character'],sourceIds:[],details:{tool,status:'succeeded',output:{text:'旧的认识副本。'}}});
    assert.equal(resolveFullMemoryEvidence(f.store,`event:${eventId}`,NOW),undefined);
    assert.equal(resolveFullMemoryEvidence(f.store,`receipt:${tool}`,NOW),undefined);
  }
  assert.equal(memoryEvidence(f.store,NOW).length,0);
});

test('natural kind distinguishes same-named people and things and contextual excerpts can be expanded',t=>{
  const f=fixture(t);accepted(f.store,'person','她乐意听我说完，让我放松了一些。',NOW,'person');accepted(f.store,'thing','这幅画让我想起安静的海边。',NOW,'thing');
  const result=executeUnderstandingTool(f.store,'search_understandings',{subject:'小岚',kind:'thing'},NOW);assert.equal(result.status,'succeeded');assert.equal((result.output as any).total,1);
  const context=understandingContext(f.store,'海边',NOW);const {input,references}=projectCharacterInput({understandings:context,persona:{timezone:zone}},zone);
  const item=input.understandings.subjects[0];
  const args=translated('read_understanding',{subject:item.subject,kind:item.kind,passage:item.latest,at:item.latestAt},references);
  assert.equal(executeUnderstandingTool(f.store,'read_understanding',args,NOW).status,'succeeded');
});

test('complete role prompt preserves a large Chinese read receipt and its true character offsets',t=>{
  const f=fixture(t);const text='这次她愿意把误会说清楚，我开始理解她的顾虑，但仍然想慢慢相处。'.repeat(115);
  assert.ok(text.length>3000&&text.length<=4000);accepted(f.store,'prompt-read',text);
  const result=executeUnderstandingTool(f.store,'read_understanding',{subject:'小岚',limit:'4000'},NOW);assert.equal(result.status,'succeeded');
  assert.ok(Buffer.byteLength(JSON.stringify(result.output))>8000);
  const prepared=completePromptReceipt('read_understanding',result,{subject:'小岚',limit:'4000'});
  const shown=prepared.input.trigger.body.output;
  assert.equal(shown.text,text);assert.equal(shown.originalChars,text.length);assert.equal(shown.hasMore,false);assert.equal(shown.nextOffset,undefined);
  assert.equal(shown.passage,(result.output as any).passage);assert.equal(shown.sourceEvidence.length,(result.output as any).sourceEvidence.length);
  const args=translated('read_understanding',{subject:'小岚',passage:shown.passage,at:shown.at,offset:'2000',limit:'1000'},prepared.references);
  const next=executeUnderstandingTool(f.store,'read_understanding',args,NOW);assert.equal(next.status,'succeeded');
  const nextShown=completePromptReceipt('read_understanding',next,args).input.trigger.body.output;
  assert.equal(nextShown.text,text.slice(2000,3000));assert.equal(nextShown.nextOffset,3000);assert.equal(nextShown.hasMore,true);
});

test('complete role prompt preserves every large Chinese search result before following its actual next page',t=>{
  const f=fixture(t);
  for(let i=0;i<9;i++)accepted(f.store,`prompt-search-${i}`,`这是第${i}次相遇。`+'我愿意了解她的看法，也仍然保留自己的判断。'.repeat(60),NOW+i);
  const args={subject:'小岚',limit:'8'};const first=executeUnderstandingTool(f.store,'search_understandings',args,NOW+8);assert.equal(first.status,'succeeded');
  const page:any=first.output;assert.ok(page.hasMore);assert.ok(page.entries.length>1);assert.ok(Buffer.byteLength(JSON.stringify(page))>8000);
  const prepared=completePromptReceipt('search_understandings',first,args,NOW+8);const shown=prepared.input.trigger.body.output;
  assert.equal(shown.entries.length,page.entries.length);assert.deepEqual(shown.entries.map((entry:any)=>entry.text),page.entries.map((entry:any)=>entry.text));
  assert.equal(shown.nextOffset,page.nextOffset);assert.equal(shown.canContinue,true);
  const nextArgs=translated('search_understandings',{...args,continue:'true'},prepared.references);
  const second=executeUnderstandingTool(f.store,'search_understandings',nextArgs,NOW+8);assert.equal(second.status,'succeeded');
  const nextShown=completePromptReceipt('search_understandings',second,nextArgs,NOW+8).input.trigger.body.output;
  assert.equal(new Set([...shown.entries,...nextShown.entries].map((entry:any)=>entry.text)).size,shown.entries.length+nextShown.entries.length);
  assert.ok(!JSON.stringify(prepared.input).includes('asOf'));
});

test('more than 128 real dependencies remain complete and any suppressed dependency invalidates the derived paragraph',t=>{
  const f=fixture(t);const current=accepted(f.store,'many-dependencies','这一轮先写了一段理解。');
  const sourceIds=[`${current.runId}:0`];
  for(let i=0;i<140;i++){
    const id=`visible-dependency-${i}`;
    appendNovel(f.store,{id,at:NOW-1,sourceEventId:current.eventId,author:'perception',kind:'perception',text:`曾经感知过的第${i}个细节。`,knownBy:['character'],sourceIds:[]});sourceIds.push(id);
  }
  const text='结合当时实际读到的经历，我仍然愿意与她相处，也知道这些只是自己的理解。';
  const written=f.store.transaction(()=>commitUnderstandings(f.store,[{subject:'小岚',kind:'person',text}],{runId:current.runId,triggerEventId:current.eventId,sourceIds},NOW));
  assert.equal(written,1);
  const kept=resolveUnderstandingSources(f.store,{subject:'小岚',passage:text},NOW);assert.equal(kept.length,141);assert.deepEqual(new Set(kept),new Set(sourceIds));
  assert.equal(executeUnderstandingTool(f.store,'read_understanding',{subject:'小岚',passage:text},NOW).status,'succeeded');
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(sourceIds.at(-1)!,'hidden-dependency',NOW+1);
  assert.equal(executeUnderstandingTool(f.store,'read_understanding',{subject:'小岚',passage:text},NOW+1).status,'failed');
  assert.throws(()=>resolveUnderstandingSources(f.store,{subject:'小岚',passage:text},NOW+1),/没有找到/);
});

test('coarse historical provenance is preserved without presenting an entire old context as direct evidence',t=>{
  const f=fixture(t);const old=Array.from({length:10},(_,i)=>accepted(f.store,`a-history-${i}`,`之前第${i}次相处时的理解。`,NOW+i));
  const at=NOW+1000;const current=accepted(f.store,'z-current','这次新的认识。',at);
  const sourceIds=[...old.map(item=>`${item.runId}:0`),`${current.runId}:0`];
  const text='这次她认真回应了我的疑问，我感到被理解，也想起以往相处时的细节。';
  f.store.transaction(()=>commitUnderstandings(f.store,[{subject:'小岚',kind:'person',text}],{runId:current.runId,triggerEventId:current.eventId,sourceIds},at));
  const result=executeUnderstandingTool(f.store,'read_understanding',{subject:'小岚',passage:text},at);assert.equal(result.status,'succeeded');const output:any=result.output;
  assert.deepEqual(output.sourceEvidence,[]);assert.equal(output.sourceEvidenceOmitted,0);assert.match(output.sourceEvidenceNote,/没有记下究竟哪句话/);
  assert.equal(resolveUnderstandingSources(f.store,{subject:'小岚',passage:text},at).length,11,'precise citation presentation does not remove historical dependencies');
});

test('one real kernel turn atomically writes the subjective file, survives restart, and forget removes every retrieval route',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-understanding-kernel-'));let kernel=new Kernel(root);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  let store=kernel.store('alice');store.set('config',{...store.config,testNow:kernel.now(store)+123});const now=kernel.now(store);
  migrateNarrative(store,now);store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();store.set('next_wake_at',now+7200000);store.set('next_narrative_at',now+7200000);
  const provider:NarrativeProvider={narrate:async()=>({decision:{summary:'没有新事。',paragraphs:[],cast:[],continuity:'平静。',nextEventMinutes:120}}),perceive:async()=>({decision:{summary:'没有新感知。',observations:[]}}),decideCharacter:async context=>validateCharacterTurn({psychology:{text:'对方愿意聊自己的爱好，我稍微放松了，但仍想慢慢了解。',understandings:[{subject:'用户',kind:'person',text:'这次对方告诉我喜欢摄影。我觉得有共同话题，愿意多聊一些，但这不等于已经很熟悉。'}]},speech:[{to:'user',text:'你比较喜欢拍什么？'}],actions:[],nextWakeMinutes:120},context)};
  kernel.narrativeProviders.set('alice',provider);
  const sent:any=await kernel.dispatch('send',{id:'alice',text:'我很喜欢摄影。'});await kernel.tickInstance('alice');
  const event:any=store.db.prepare('SELECT status,error FROM events WHERE id=?').get(sent.eventId);assert.equal(event.status,'done',event.error);
  assert.equal(searchUnderstandings(store,{subject:'用户'},now).total,1);
  const directory=join(store.dir,'understandings'),documents=readdirSync(directory).filter(name=>name.endsWith('.md')&&name!=='README.md');assert.equal(documents.length,1);assert.match(readFileSync(join(directory,documents[0]),'utf8'),/共同话题/);assert.equal(readdirSync(join(directory,'history')).filter(name=>name.endsWith('.md')).length,1);
  kernel.close();kernel=new Kernel(root);kernel.narrativeProviders.set('alice',provider);store=kernel.store('alice');
  assert.equal(executeUnderstandingTool(store,'read_understanding',{subject:'用户'},now).status,'succeeded');
  await kernel.dispatch('memory_forget',{id:'alice',key:'user.photography'});
  assert.equal(searchUnderstandings(store,{subject:'用户'},now).total,0);assert.equal(understandingContext(store,'摄影',now).subjects.length,0);
  assert.equal(executeUnderstandingTool(store,'read_understanding',{subject:'用户'},now).status,'failed');assert.deepEqual(readdirSync(directory),['README.md']);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM understanding_journal').get()!.n,1,'historical audit is retained');
});
