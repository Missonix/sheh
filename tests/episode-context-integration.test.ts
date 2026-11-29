import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
import {appendNovel} from '../src/narrative-store.ts';
import {commitExperienceThreads,type ThreadUpdate} from '../src/experience-threads.ts';
import {commitUnderstandings} from '../src/understanding.ts';
import {queryEpisodeMemories,renderEpisodeMemory,episodeReceiptIsCurrent} from '../src/episode-memory.ts';
import {executeContinuityTool,continuityReceiptIsCurrent} from '../src/continuity-tools.ts';
import {createInitialState} from '../src/domain.ts';
import {prepareCharacterPrompt} from '../src/character-narrative.ts';
import {translateCharacterModelTurn} from '../src/character-surface.ts';
import {selectSubjectiveEvidence} from '../src/character-evidence.ts';
import {resolveContextBudget} from '../src/context-budget.ts';
import {renderCharacterContext} from '../src/character-context-render.ts';
import type {CharacterContext} from '../src/narrative-types.ts';
import type {Persona} from '../src/types.ts';

const NOW=Date.parse('2026-09-23T08:00:00.123Z');
const persona:Persona={id:'episode-private-persona',version:1,name:'小澄',identity:'住在海边。',background:'喜欢摄影。',personality:['愿意核实'],values:['尊重彼此'],desires:['把手边事情做好'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.1,arousal:.2,energy:.8}};
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-episode-context-')),store=new Store(dir);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});store.set('persona',persona);return store;}
function source(store:Store,key:string,text:string,at:number,user=false){
  const id=store.enqueue(user?'user_message':'observation',user?{text}:{observations:[{text}]},key,at).eventId;store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(id);
  if(user){store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(key,text,at,id);return {id:`event:${id}`,eventId:id,text,at};}
  appendNovel(store,{id:key,at,sourceEventId:id,kind:'perception',author:'perception',text,knownBy:['character'],sourceIds:[]});return{id:key,eventId:id,text,at};
}
function accept(store:Store,key:string,update:ThreadUpdate,sourceId:string,at:number){const e=store.enqueue('wake',{reason:'回想刚才'},key,at).eventId,runId='run:'+key;store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(e);store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES (?,?,0,?,?,'completed','character')").run(runId,e,at,at);commitExperienceThreads(store,[update],{runId,triggerEventId:e,sourcesByUpdate:[[sourceId]]},at);return{runId,eventId:e};}
function history(store:Store){
  const before=source(store,'before','那次约定她没有按时到。',NOW);
  accept(store,'misunderstanding',{kind:'concern',topic:'约定的误会',status:'active',why:'我当时以为她不把约定放在心上。'},before.id,NOW+1000);
  const after=source(store,'after','那天家里突发情况，我在医院，没来得及说。',NOW+2000,true);
  const turn=accept(store,'clarification',{kind:'concern',topic:'约定的误会',status:'explained',why:'听了说明后，我愿意重新理解这次缺席。'},after.id,NOW+3000);
  commitUnderstandings(store,[{subject:'小岚',kind:'person',aspect:'约定',text:'我不再把这次缺席直接理解成不重视我。',conclusion:'发生紧急情况可以理解，以后仍希望提前告诉我。',evidence:[{text:after.text}]}],{runId:turn.runId,triggerEventId:turn.eventId,sourceIds:[],sourcesByUpdate:[[after.id]]},NOW+3000);
  return {before,after};
}
function context(now=NOW+10_000):CharacterContext{return{instanceId:'episode-private-instance',persona,now,state:createInitialState(persona,now),trigger:{id:'current-private-event',kind:'wake',createdAt:now,body:{reason:'想起约定的误会'}},memories:[],recentMessages:[],availableTools:['recall_continuity','search_experiences','read_experience'],workingMemory:{revision:1,briefs:[],budget:resolveContextBudget({contextWindow:120000,outputReserveTokens:8192,incomingReserveTokens:1024,attentionTokens:16000},{})},narrative:{sleeping:false,cast:[],recentExperience:[],mind:{focus:'约定的误会',intentions:[],location:'家里',updatedAt:now,drives:{curiosity:.4,shareDesire:.3,socialNeed:.4}}}};}
function toolPrepared(output:unknown,args:Record<string,string>){const ctx=context();ctx.trigger={id:'tool-current',kind:'tool_result',createdAt:ctx.now,body:{tool:'recall_continuity',status:'succeeded',output,args}};return prepareCharacterPrompt(ctx);}
function translate(args:Record<string,string>,prepared:ReturnType<typeof prepareCharacterPrompt>):Record<string,string>{return (translateCharacterModelTurn({psychology:{text:'回想当时的完整经过。'},speech:[],actions:[{kind:'tool',tool:'recall_continuity',args}],nextWakeMinutes:60},prepared.references) as any).actions[0].args;}

test('automatic episode projection preserves old misunderstanding and clarification together, with precise historical evidence',t=>{
  const store=fixture(t),{before,after}=history(store),ctx=context();const page=queryEpisodeMemories(store,'约定',ctx.now,{automatic:true,maxBytes:24000});
  ctx.episodeMemories=page.receipts.map(receipt=>({key:receipt.key,text:renderEpisodeMemory(receipt.entry),receipt}));
  const prepared=prepareCharacterPrompt(ctx),shown=renderCharacterContext(prepared.input).text;
  assert.match(shown,/我当时以为她不把约定放在心上/);assert.match(shown,/听了说明后/);assert.match(shown,/发生紧急情况可以理解/);
  assert.equal(prepared.references.episodes?.length,1);assert.ok(!shown.includes(before.id));assert.ok(!shown.includes(after.eventId));assert.ok(!shown.includes('sourceVersions'));
  const raw=selectSubjectiveEvidence(prepared.evidence,[{text:after.text,source:'memory'}]);assert.deepEqual(raw[0].sourceIds,[after.id]);assert.equal(raw[0].occurredAt,after.at);assert.notEqual(raw[0].current,true);
  const meaning=selectSubjectiveEvidence(prepared.evidence,[{text:'发生紧急情况可以理解，以后仍希望提前告诉我。',source:'reflection'}]);assert.equal(meaning[0].derived,true);assert.notEqual(meaning[0].current,true);
});

test('episode tool natural title and timestamp round-trip to exact milliseconds and page through final clarification',t=>{
  const store=fixture(t);history(store);const args={kind:'episodes',query:'约定'};const found=executeContinuityTool(store,'recall_continuity',args,NOW+10_000);assert.equal(found.status,'succeeded');
  const prepared=toolPrepared(found.output,args),shown=prepared.input.trigger.body.output.entries[0];
  assert.ok(shown.title);assert.equal(shown.from,'2026-09-23 16:00:00');
  const readArgs=translate({kind:'episodes',query:'约定',title:shown.title,startedAt:shown.from,partLimit:'2'},prepared);
  assert.equal(readArgs.startedAt,String(NOW));
  const read=executeContinuityTool(store,'recall_continuity',readArgs,NOW+10_000);assert.equal(read.status,'succeeded');assert.equal((read.output as any).hasMore,true);
  const page=toolPrepared(read.output,readArgs);assert.ok(page.input.trigger.body.output.nextPartOffset>0);
  const nextArgs=translate({...readArgs,startedAt:page.input.trigger.body.output.entries[0].from,partOffset:String(page.input.trigger.body.output.nextPartOffset),partLimit:'20'},page);
  const next=executeContinuityTool(store,'recall_continuity',nextArgs,NOW+10_000);assert.equal(next.status,'succeeded');assert.match(toolPrepared(next.output,nextArgs).prompt,/发生紧急情况可以理解/);
  assert.equal(continuityReceiptIsCurrent(store,next.output,NOW+10_000),true);
});

test('actual technical user quotations remain literal in automatic and tool episode projections',t=>{
  const store=fixture(t);const input=source(store,'tech','message 90 是我的程序日志，不是你的记忆编号。',NOW,true);
  const turn=accept(store,'tech-turn',{kind:'concern',topic:'讨论程序日志',status:'explained',why:'对方在解释程序中的记录。'},input.id,NOW+1000);
  const ctx=context();ctx.narrative.mind.focus='程序日志';const page=queryEpisodeMemories(store,'程序日志',ctx.now,{automatic:true});ctx.episodeMemories=page.receipts.map(receipt=>({key:receipt.key,text:renderEpisodeMemory(receipt.entry),receipt}));
  assert.ok(prepareCharacterPrompt(ctx).prompt.includes(input.text));
  const result=executeContinuityTool(store,'recall_continuity',{query:'程序日志',kind:'episodes'},ctx.now);assert.equal(result.status,'succeeded');assert.ok(toolPrepared(result.output,{query:'程序日志',kind:'episodes'}).prompt.includes(input.text));
  assert.ok(!prepareCharacterPrompt(ctx).prompt.includes(turn.runId));
});

test('new progress and revoked evidence invalidate real tool receipts without creating new thought or model calls',t=>{
  const store=fixture(t),{after}=history(store);const counts=()=>Object.fromEntries(['runs','events','narrative_entries','memory_jobs','memory_evidence_index'].map(table=>[table,Number(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n)]));
  const before=counts(),result=executeContinuityTool(store,'recall_continuity',{kind:'episodes',query:'约定'},NOW+10_000);
  const prepared=toolPrepared(result.output,{kind:'episodes',query:'约定'});assert.equal(continuityReceiptIsCurrent(store,result.output,NOW+10_000),true);assert.deepEqual(counts(),before);
  const further=source(store,'new','我们一起确认，下次临时有事就先发一句消息。',NOW+11_000,true);
  accept(store,'done',{kind:'concern',topic:'约定的误会',status:'resolved',why:'我们现在已确认以后怎样沟通。'},further.id,NOW+12_000);
  assert.equal(continuityReceiptIsCurrent(store,result.output,NOW+13_000),false);assert.equal(episodeReceiptIsCurrent(store,prepared.references.episodes![0],NOW+13_000),false);
  const fresh=executeContinuityTool(store,'recall_continuity',{kind:'episodes',query:'约定'},NOW+14_000);store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(after.id,'forgotten',NOW+15_000);
  assert.equal(continuityReceiptIsCurrent(store,fresh.output,NOW+16_000),false);
});

test('final prompt fitting removes whole episodes and cannot authorize citations from discarded memory',t=>{
  const store=fixture(t);history(store);const ctx=context();const page=queryEpisodeMemories(store,'约定',ctx.now,{automatic:true});ctx.episodeMemories=page.receipts.map(receipt=>({key:receipt.key,text:renderEpisodeMemory(receipt.entry),receipt}));
  ctx.workingMemory!.budget=resolveContextBudget({contextWindow:120000,outputReserveTokens:8192,incomingReserveTokens:1024,attentionTokens:256},{});
  const prepared=prepareCharacterPrompt(ctx);assert.equal(prepared.input.episodeMemories?.length??0,0);assert.equal(prepared.references.episodes?.length??0,0);
  assert.throws(()=>selectSubjectiveEvidence(prepared.evidence,[{text:'发生紧急情况可以理解，以后仍希望提前告诉我。'}]),/实际看到/);
});
