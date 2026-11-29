import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Store} from '../src/store.ts';
import {appendNovel} from '../src/narrative-store.ts';
import {acquireMessage} from '../src/message-awareness.ts';
import {projectUnderstandingEvidence} from '../src/understanding-evidence.ts';
import {commitUnderstandings,resolveUnderstandingSources,resolveUnderstandingEvidenceRecord} from '../src/understanding.ts';
import {retireUnderstandingEntries} from '../src/understanding-curation.ts';
import {executeUnderstandingTool} from '../src/understanding-tools.ts';
import {executeMemoryTool} from '../src/memory-tools.ts';
import {projectCharacterInput,translateCharacterModelTurn} from '../src/character-surface.ts';
import {prepareCharacterPrompt} from '../src/character-narrative.ts';
import {createInitialState,loadPersona} from '../src/domain.ts';
import {commitSubjectiveJudgments} from '../src/subjective-runtime.ts';
import type {UnderstandingUpdate} from '../src/understanding.ts';
import type {NovelEntry,CharacterContext,CharacterTurn} from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z'),ZONE='Asia/Shanghai';
const persona=await loadPersona(resolve('characters/linche.json'));
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-understanding-evidence-')),store=new Store(dir);store.set('persona',persona);store.set('state',createInitialState(persona,NOW));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
function event(store:Store,key:string,kind='observation',body:Record<string,unknown>={observations:[]},at=NOW){
  const id=store.enqueue(kind as any,body,key,at).eventId;store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(id);return id;
}
function source(store:Store,key:string,text:string,kind:NovelEntry['kind']='perception',at=NOW,sourceEventId=event(store,key),details?:Record<string,unknown>){
  return appendNovel(store,{id:key,at,sourceEventId,author:kind==='perception'?'perception':'character',kind,text,knownBy:['character'],sourceIds:[],...(details?{details}:{})});
}
function message(store:Store,key:string,text:string,at=NOW,unread=false){
  const eventId=event(store,key,'user_message',{text},at);
  const inserted=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(key,text,at,eventId);
  if(unread){store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(eventId,Number(inserted.lastInsertRowid),at,'deep','not_noticed');store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(eventId);}
  return {eventId,id:`event:${eventId}`,at,text};
}
function record(store:Store,key:string,sourceIds:string[],update:Partial<UnderstandingUpdate>={},at=NOW+1000){
  const eventId=event(store,'turn:'+key,'wake',{reason:'整理自己的想法。'},at),runId='run:'+key;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES (?,?,0,?,?,'completed','character')").run(runId,eventId,at,at);
  const full:UnderstandingUpdate={subject:'自己',kind:'self',text:'我比较重视把事情的来龙去脉理解清楚。',...update};
  commitUnderstandings(store,[full],{runId,triggerEventId:eventId,sourceIds:[],sourcesByUpdate:[sourceIds]},at);
  return {reference:{subject:full.subject,kind:full.kind,passage:full.text,at},update:full};
}

test('legacy broad dependencies are retained without manufacturing direct quotations',t=>{
  const store=fixture(t),ids=Array.from({length:69},(_,i)=>source(store,'legacy-'+i,`路边第${i}扇窗的灯光亮着。`).id);
  const saved=record(store,'legacy',ids),before=JSON.stringify(store.db.prepare('SELECT * FROM understanding_journal').all());
  const result=executeUnderstandingTool(store,'read_understanding',{subject:'自己'},NOW+1000);assert.equal(result.status,'succeeded');
  const output:any=result.output;assert.deepEqual(output.sourceEvidence,[]);assert.equal(output.sourceEvidenceOmitted,0);assert.match(output.sourceEvidenceNote,/没有记下究竟哪句话/);
  assert.deepEqual(new Set(resolveUnderstandingSources(store,saved.reference,NOW+1000)),new Set(ids));
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM understanding_journal').all()),before);
});

test('one short psychology source never expands the trigger or its unrelated observations',t=>{
  const store=fixture(t),eventId=event(store,'one-round','observation',{observations:[{text:'电线杆旁有人经过。'},{text:'远处传来汽车声音。'}]});
  source(store,'noise','电线杆旁有人经过。','perception',NOW,eventId);
  const thought=source(store,'only-thought','我发现被催促时更想先弄清缘由。','psychology',NOW,eventId);
  const projected=projectUnderstandingEvidence(store,{sourceIds:[thought.id],at:NOW},NOW);
  assert.deepEqual(projected.sourceEvidence.map(item=>[item.id,item.text]),[[thought.id,thought.text]]);assert.equal(projected.citations[0].nature,'subjective');
  assert.match(projected.sourceEvidenceNote,/没有记下究竟哪句话/);assert.ok(!JSON.stringify(projected).includes('电线杆'));
});

test('an actual new self fallback is linked only to its psychology despite many same-event observations',t=>{
  const store=fixture(t),at=NOW+2000,eventId=event(store,'fallback','wake',{reason:'想想最近自己的反应。'},at),runId='run:fallback';
  const entries=Array.from({length:6},(_,i)=>source(store,'fallback-noise-'+i,`附近有第${i}位行人经过。`,'perception',NOW,eventId));
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,at);
  const context:CharacterContext={instanceId:'fixture',now:at,persona,state:store.state,trigger:{id:eventId,kind:'wake',createdAt:at,body:{reason:'想想最近自己的反应。'}},memories:[],recentMessages:[],availableTools:[],narrative:{mind:{focus:'想想自己的反应',intentions:[],location:'家中',updatedAt:at,drives:{curiosity:.4,socialNeed:.4,shareDesire:.4}},recentExperience:entries,cast:[],sleeping:false}};
  const prepared=prepareCharacterPrompt(context),thought='遇到不了解的事，我更愿意弄清缘由后再表态。';
  const turn:CharacterTurn={psychology:{text:thought,understandings:[{subject:'自己',kind:'self',text:'我倾向于先了解事情的缘由，再表达自己的立场。'}]},speech:[],actions:[],nextWakeMinutes:60};
  store.transaction(()=>{source(store,runId+':0',thought,'psychology',at,eventId);commitSubjectiveJudgments(store,turn,context,prepared,runId,at);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at,runId);});
  const row=resolveUnderstandingEvidenceRecord(store,{subject:'自己'},at);assert.deepEqual(row.sourceIds,[runId+':0']);
  const projected=projectUnderstandingEvidence(store,row,at);assert.deepEqual(projected.sourceEvidence.map(item=>item.text),[thought]);assert.ok(!JSON.stringify(projected).includes('行人'));
});

test('a long single unquoted source is not reduced to an arbitrary opening paragraph',t=>{
  const store=fixture(t),text='开始我误以为他在拒绝，后来才知道他是没有听清。'.repeat(25),origin=source(store,'long',text);
  const projected=projectUnderstandingEvidence(store,{sourceIds:[origin.id],at:NOW},NOW);
  assert.deepEqual(projected.sourceEvidence,[]);assert.match(projected.sourceEvidenceNote,/回想完整经过/);assert.ok(!JSON.stringify(projected).includes(text.slice(0,30)));
});

test('explicit quotations select only the actual relevant text among broad correction dependencies',t=>{
  const store=fixture(t),noise=Array.from({length:12},(_,i)=>source(store,'old-'+i,`周围第${i}个无关声音。`).id);
  const original=record(store,'old-record',noise,{text:'我曾以为自己的想法很难被别人理解。'});
  const quote='你慢慢说，我愿意听清楚。',heard=message(store,'clarification',quote,NOW+2000);
  const revised=record(store,'revised',[heard.id],{text:'表达清楚之后，对方也可能理解我的想法。',corrects:original.update.text,evidence:[{text:quote,source:'user'}]},NOW+3000);
  const row=resolveUnderstandingEvidenceRecord(store,revised.reference,NOW+3000),projected=projectUnderstandingEvidence(store,row,NOW+3000);
  assert.equal(row.sourceIds.length,13);assert.deepEqual(projected.sourceEvidence.map(item=>[item.id,item.text]),[[heard.id,quote]]);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(noise[0],'forgotten',NOW+4000);
  assert.equal(executeUnderstandingTool(store,'read_understanding',{subject:'自己',passage:revised.update.text},NOW+4000).status,'failed','a cleaner display cannot bypass an inherited forgetting dependency');
});

test('an actual original quote takes precedence over a character thought repeating it',t=>{
  const store=fixture(t),quote='你慢慢说，我愿意听清楚。',heard=message(store,'actual',quote),thought=source(store,'copy','她说“'+quote+'”，我松了口气。','psychology');
  const projected=projectUnderstandingEvidence(store,{sourceIds:[thought.id,heard.id],at:NOW,evidence:[{text:quote}]},NOW);
  assert.deepEqual(projected.sourceEvidence.map(item=>item.id),[heard.id]);assert.equal(projected.citations[0].nature,'experience');
});

test('message acquisition aliases resolve to one occurrence with original sending time',t=>{
  const store=fixture(t),heard=message(store,'delayed','我想重新解释之前那句话。',NOW-60_000,true);
  acquireMessage(store,heard.eventId,NOW,'read-once');
  const projected=projectUnderstandingEvidence(store,{sourceIds:[heard.id,'message-read:'+heard.eventId],at:NOW,evidence:[{text:heard.text,source:'user'}]},NOW);
  assert.equal(projected.sourceEvidence.length,1);assert.equal(projected.sourceEvidence[0].id,'message-read:'+heard.eventId);assert.equal(projected.sourceEvidence[0].at,heard.at);assert.equal(projected.sourceEvidence[0].acquiredAt,NOW);
});

test('ambiguous repeated quotations need an occurrence time and still reject same-second ambiguity',t=>{
  const store=fixture(t),text='这件事我愿意再想想。',first=source(store,'repeat-a',text,'perception',NOW-60_000),second=source(store,'repeat-b',text);
  const base={sourceIds:[first.id,second.id],at:NOW};
  const ambiguous=projectUnderstandingEvidence(store,{...base,evidence:[{text}]},NOW);assert.deepEqual(ambiguous.sourceEvidence,[]);assert.equal(ambiguous.sourceEvidenceOmitted,1);
  const exact=projectUnderstandingEvidence(store,{...base,evidence:[{text,at:'2026-09-23 15:59:00',source:'perception'}]},NOW);assert.deepEqual(exact.sourceEvidence.map(item=>item.id),[first.id]);
  const sameSecond=source(store,'repeat-c',text,'perception',first.at+100);
  const stillAmbiguous=projectUnderstandingEvidence(store,{...base,sourceIds:[first.id,sameSecond.id],evidence:[{text,at:'15:59:00'}]},NOW);assert.deepEqual(stillAmbiguous.sourceEvidence,[]);
});

test('tool quotes have strict count, per-quote and total natural-text budgets without truncating meaning',t=>{
  const store=fixture(t),entries=Array.from({length:5},(_,i)=>source(store,'bounded-'+i,`${i}：`+'这是一段完整的原话。'.repeat(20)));
  const projected=projectUnderstandingEvidence(store,{sourceIds:entries.map(item=>item.id),at:NOW,evidence:entries.map(item=>({text:item.text}))},NOW);
  assert.equal(projected.sourceEvidence.length,3);assert.equal(projected.sourceEvidenceOmitted,2);assert.ok(projected.sourceEvidence.every(item=>item.text.length<=240));assert.ok(projected.sourceEvidence.reduce((n,item)=>n+item.text.length,0)+projected.sourceEvidenceNote.length<=900);
  const long=source(store,'long-quote','他说不愿意继续做这件事。'.repeat(26)),omitted=projectUnderstandingEvidence(store,{sourceIds:[long.id],at:NOW,evidence:[{text:long.text}]},NOW);
  assert.deepEqual(omitted.sourceEvidence,[]);assert.equal(omitted.sourceEvidenceOmitted,1);assert.match(omitted.sourceEvidenceNote,/回想完整意思/);
});

test('a quoted old understanding stays subjective and never expands its ancestral experiences',t=>{
  const store=fixture(t),sources=Array.from({length:8},(_,i)=>source(store,'ancestors-'+i,`当时第${i}条街景。`).id),quote='我在关系紧张时会先谨慎地观察。';
  const previous=record(store,'old-view',sources,{text:quote},NOW+1000),later=record(store,'new-view',sources,{text:'我愿意区分谨慎和一概退缩。',evidence:[{text:quote,source:'memory'}]},NOW+2000);
  const projected=projectUnderstandingEvidence(store,resolveUnderstandingEvidenceRecord(store,later.reference,NOW+2000),NOW+2000);
  assert.deepEqual(projected.sourceEvidence,[]);assert.equal(projected.citations.length,1);assert.equal(projected.citations[0].kind,'understanding');assert.equal(projected.citations[0].nature,'subjective');assert.equal(projected.citations[0].understanding?.at,previous.reference.at);assert.ok(!JSON.stringify(projected).includes('街景'));
  assert.match(projected.sourceEvidenceNote,/按对象与时间回想/);
  retireUnderstandingEntries(store,{subject:'自己',kind:'self',items:[{at:previous.reference.at,passage:previous.update.text,reason:'旧段仅是暂时的挂念，尚不构成自我认识。',category:'event_concern'}]},NOW+3000);
  const retired=projectUnderstandingEvidence(store,resolveUnderstandingEvidenceRecord(store,later.reference,NOW+3000),NOW+3000);assert.deepEqual(retired.citations,[]);assert.equal(retired.sourceEvidenceOmitted,1,'an exited understanding cannot reappear through quotation lookup');
});

test('a hidden or unread dependency cannot contribute a quote or validate the remainder',t=>{
  const store=fixture(t),known=source(store,'known','我听见有人说愿意帮忙。'),unread=message(store,'unread','未经查看的秘密内容。',NOW,true);
  const projected=projectUnderstandingEvidence(store,{sourceIds:[known.id,unread.id],at:NOW,evidence:[{text:known.text},{text:unread.text}]},NOW);
  assert.deepEqual(projected.sourceEvidence,[]);assert.deepEqual(projected.citations,[]);assert.ok(!JSON.stringify(projected).includes(unread.text));assert.match(projected.sourceEvidenceNote,/不能完整回想/);
});

test('a matched tool output quote survives the natural role surface and expands via read_experience',t=>{
  const store=fixture(t),quote='已确认这家店今天开放。',receipt=source(store,'external-receipt','查询已完成。','tool_result',NOW,undefined,{tool:'browser_read',status:'succeeded',output:{text:'前面还有页面内容。'+quote+'后面还有其他内容。'}});
  record(store,'tool-view',[receipt.id],{text:'出门前确认开放情况比较稳妥。',evidence:[{text:quote,source:'action'}]});
  const result=executeUnderstandingTool(store,'read_understanding',{subject:'自己'},NOW+1000);assert.equal(result.status,'succeeded');assert.equal((result.output as any).sourceEvidence[0].kind,'tool_result');
  const projected=projectCharacterInput({now:NOW+1000,persona:{name:'林澈',timezone:ZONE},trigger:{kind:'tool_result',body:{tool:'read_understanding',status:result.status,output:result.output,args:{subject:'自己'}}},recentExperience:[]},ZONE);
  const shown=projected.input.trigger.body.output.sourceEvidence[0];assert.equal(shown.text,quote);assert.ok(!JSON.stringify(projected.input).includes(receipt.id));assert.ok(!JSON.stringify(projected.input).includes('understandingQuote'));
  const translated:any=translateCharacterModelTurn({psychology:{text:'再看看那次查询的完整结果。'},speech:[],actions:[{kind:'tool',tool:'read_experience',args:{passage:shown.text,at:shown.at}}],nextWakeMinutes:60},projected.references);
  const full=executeMemoryTool(store,'read_experience',translated.actions[0].args,NOW+1000);assert.equal(full.status,'succeeded');assert.match((full.output as any).entries[0].text,/前面还有页面内容/);
});

test('raw narrator content, sibling observations and arbitrary guesses are never substituted for a missing quote',t=>{
  const store=fixture(t),eventId=event(store,'world','observation',{observations:[{text:'邻居真实说的是别的话。'}]}),thought=source(store,'guess','我猜邻居欣赏我。','psychology',NOW,eventId);
  const projected=projectUnderstandingEvidence(store,{sourceIds:[thought.id],at:NOW,evidence:[{text:'邻居真实说的是别的话。',source:'perception'}]},NOW);
  assert.deepEqual(projected.citations,[]);assert.equal(projected.sourceEvidenceOmitted,1);assert.ok(!JSON.stringify(projected).includes('邻居真实说的是别的话'));
});
