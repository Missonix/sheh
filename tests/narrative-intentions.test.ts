import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel, characterNarrativeContext, narratorContext, perceptionContext } from '../src/narrative-store.ts';
import { commitNarrativeIntentions, projectIntentionText, validateIntentionLinks } from '../src/narrative-intentions.ts';
import { commitRestAction } from '../src/sleep-state.ts';
import { buildCharacterPrompt, prepareCharacterPrompt } from '../src/character-narrative.ts';
import type { CharacterContext, NarrativeMind } from '../src/narrative-types.ts';
import type { MemoryItem } from '../src/memory-types.ts';
import { resolveContextBudget } from '../src/context-budget.ts';
const OLD=Date.parse('2026-09-11T18:11:22+08:00'),NOW=Date.parse('2026-09-20T16:49:00+08:00');
const persona=await loadPersona(new URL('../characters/linche.json',import.meta.url).pathname);
async function fixture(t:any){
  const dir=await mkdtemp(join(tmpdir(),'ssai-intentions-')),store=new Store(dir);store.set('persona',persona);store.set('config',{id:'causality',provider:'demo'});store.set('state',{version:1,updatedAt:NOW,emotion:persona.initialEmotion,relationship:{trust:.1,familiarity:.1,affinity:.1},goals:[]});
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  appendNovel(store,{id:'paper',at:OLD-1000,sourceEventId:'paper-event',author:'perception',kind:'perception',text:'印刷店说：今晚纸能提前到店，明早开印。',knownBy:['character'],sourceIds:[]});
  appendNovel(store,{id:'color',at:OLD,sourceEventId:'color-event',author:'perception',kind:'perception',text:'手机上印刷店老板追加消息：你要是明早方便，过来对一下头几页的版式颜色，省得印完才发现不对。',knownBy:['character'],sourceIds:[]});
  appendNovel(store,{id:'repeat',at:NOW,sourceEventId:'wake-repeat',author:'character',kind:'psychology',text:'今晚早点睡，明早去印刷店对色，检查头几页的版式颜色。',knownBy:['character'],sourceIds:['wake-repeat']});
  const memory:MemoryItem={id:'print',key:'event.print-schedule-moved-up-color-check-pending',kind:'experience',layer:'recent',content:'2026-09-21早上去印刷店对色。',reason:'反复整理的旧计划',sourceIds:['paper','color','repeat'],confidence:.8,retention:'ongoing',validUntil:null,occurredAt:NOW,createdAt:OLD,updatedAt:NOW,revision:1,status:'active',ownerSet:false};
  store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(memory.key,memory.id,memory.layer,memory.status,0,null,memory.retention,NOW,JSON.stringify(memory));
  const mind:NarrativeMind={focus:'攒精神应付明早印刷店对色',intentions:['明早去印刷店对色，检查头几页版式颜色','今天先问问印刷店，核实旧约定是否还算数'],location:'家里',updatedAt:NOW,confirmedAt:{focus:NOW,intentions:NOW,location:NOW},drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}};
  store.set('narrative_mind',mind);store.set('narrative_continuity','今晚早点睡，明早去印刷店对色。');
  return store;
}
function captured(store:Store,now=NOW):CharacterContext{return{instanceId:'causality',now,persona,state:store.state,trigger:{id:'wake-now',kind:'wake',createdAt:now,body:{}},recentMessages:[],memories:[],availableTools:[],narrative:characterNarrativeContext(store,now)} as CharacterContext;}

test('transactional intention submission rejects omitted source and continuation references without changing stored records',async t=>{
  const store=await fixture(t),context=captured(store),originals=structuredClone(context.narrative.recentExperience);
  // Omission is an explicit budget condition, not a dependence on which array
  // an older fitter happened to discard before current relevant evidence.
  context.workingMemory={revision:0,briefs:[],budget:resolveContextBudget({attentionTokens:256})};
  const ledgerBefore=store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all();
  context.narrative.recentExperience.push(...Array.from({length:100},(_,i)=>({...originals[0]!,id:`padding-${i}`,text:'外部场景说明。'.repeat(200)})));
  const prepared=prepareCharacterPrompt(context);
  assert.ok(!prepared.sourceIds.includes('color'));
  const before=store.get('narrative_intention_records_v1'),text='依据外部信息更新计划';
  assert.throws(()=>commitNarrativeIntentions(store,{text:'核对外部信息。',intentions:[text],intentionLinks:[{text,kind:'external_commitment',sourceIds:['color']}]},context,'omitted-source',NOW),/user or perception/);
  assert.deepEqual(store.get('narrative_intention_records_v1'),before);
  const continuation=captured(store),anchor=continuation.narrative.intentionContext!.unverifiedCommitments[0]!;
  continuation.workingMemory={revision:0,briefs:[],budget:resolveContextBudget({attentionTokens:256})};
  continuation.narrative.intentionContext!.unverifiedCommitments=[...Array.from({length:100},(_,i)=>({...anchor,id:`padding-plan-${i}`,text:'既有安排的原始说明。'.repeat(200)})),anchor];
  const pruned=prepareCharacterPrompt(continuation);
  assert.ok(!pruned.intentionIds.includes(anchor.id));
  assert.throws(()=>commitNarrativeIntentions(store,{text:'延续旧安排。',intentions:[text],intentionLinks:[{text,continues:anchor.id}]},continuation,'omitted-continuation',NOW),/existing supplied intention/);
  assert.deepEqual(store.get('narrative_intention_records_v1'),before);
  assert.deepEqual(store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),ledgerBefore,'failed reference checks never rewrite original experiences');
});

test('original external schedule survives mixed dates, latest summary and self-restatement without rewriting reality',async t=>{
  const store=await fixture(t),before=store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),rawMind=store.get('narrative_mind');
  commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:90,reason:'今晚早点睡，明早去印刷店对色。'},'sleep','sleep-run',NOW);
  const role=characterNarrativeContext(store,NOW),anchor=role.intentionContext!.unverifiedCommitments[0];
  assert.equal(anchor.status,'past_due_unknown');assert.equal(anchor.originalAt,OLD);assert.deepEqual(anchor.sourceIds,['paper','color']);assert.equal(anchor.relativeDates['next-day'][0],'2026-09-12');
  assert.ok(role.mind.intentions.every(text=>!text.startsWith('明早')));assert.ok(role.mind.intentions.some(text=>text.startsWith('今天先问问')));
  assert.ok(role.intentionContext!.selfPlans.some(plan=>plan.text.startsWith('今天先问问')));
  const psychology=role.recentExperience.find(entry=>entry.id==='repeat')!;assert.match(psychology.text,/今晚早点睡/);assert.match(psychology.text,/2026-09-12早上去印刷店对色/);assert.match(psychology.text,/不是新约定/);
  assert.equal(projectIntentionText(psychology.text,role.intentionContext!),psychology.text,'reusing already projected prose is idempotent');
  assert.equal(role.rest!.stage,'settling','past causal mistake does not undo the character actual rest choice');assert.match(role.rest!.reason,/今晚早点睡/);assert.match(role.rest!.reason,/2026-09-12/);
  const narrator=narratorContext(store,NOW,'continue');assert.match(narrator.continuity,/2026-09-12/);assert.equal(narrator.chapters.find(entry=>entry.id==='repeat')!.text,'今晚早点睡，明早去印刷店对色，检查头几页的版式颜色。','captured sources stay immutable for commit validation');
  assert.match(perceptionContext(store,NOW,[]).mind.focus,/2026-09-12/);
  assert.deepEqual(store.get('narrative_mind'),rawMind);assert.deepEqual(store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),before);
});

test('a false new absolute date in a restatement is unverified, while a deliberate self plan may use it',async t=>{
  const store=await fixture(t),text='2026-09-21早上去印刷店对色';
  store.set('narrative_mind',{...store.get<NarrativeMind>('narrative_mind')!,focus:text,intentions:[text]});
  const context=captured(store);assert.match(context.narrative.mind.focus,/新日期未获外部重新确认/);assert.equal(context.narrative.mind.intentions.length,0);
  const id=context.narrative.intentionContext!.unverifiedCommitments[0].id;
  commitNarrativeIntentions(store,{text:'我选择独自去询问，知道原约定已过',intentions:[text],intentionLinks:[{text,continues:id,kind:'self_plan'}]},context,'absolute-self',NOW+1);
  assert.equal(captured(store,NOW+1).narrative.mind.intentions[0],text);assert.equal(captured(store,NOW+1).narrative.intentionContext!.confirmedCommitments.length,0);
});

test('multiple paraphrases and confirmFields keep the original external anchor while explicit new self plans remain free',async t=>{
  const store=await fixture(t);let context=captured(store),anchor=context.narrative.intentionContext!.unverifiedCommitments[0];
  for(const [i,text] of ['明早得去看看头几页的版式颜色','等明天精神足了去印刷店核对样张','明早去印刷店确认版式颜色'].entries()){
    commitNarrativeIntentions(store,{text:'又想起来了',intentions:[text],confirmFields:['intentions'],intentionLinks:[{text,continues:anchor.id}]},context,`repeat-${i}`,NOW+i+1);
    store.set('narrative_mind',{...store.get<NarrativeMind>('narrative_mind')!,intentions:[text],updatedAt:NOW+i+1,confirmedAt:{focus:NOW+i+1,intentions:NOW+i+1,location:NOW}});
    context=captured(store,NOW+i+1);anchor=context.narrative.intentionContext!.unverifiedCommitments[0];assert.equal(anchor.status,'past_due_unknown');assert.equal(anchor.originalAt,OLD);assert.deepEqual(anchor.sourceIds,['paper','color']);
  }
  const own='我明天自己去印刷店询问是否还能安排';
  commitNarrativeIntentions(store,{text:'自己重新考虑',intentions:[own],intentionLinks:[{text:own,continues:anchor.id,kind:'self_plan'}]},context,'new-self',NOW+10);
  store.set('narrative_mind',{...store.get<NarrativeMind>('narrative_mind')!,intentions:[own]});
  const next=captured(store,NOW+10).narrative;assert.ok(next.intentionContext!.selfPlans.some(plan=>plan.text===own&&plan.evidenceKind==='self'));assert.equal(next.intentionContext!.confirmedCommitments.length,0);assert.equal(next.mind.intentions[0],own);assert.equal(projectIntentionText(own,next.intentionContext!),own);
  commitNarrativeIntentions(store,{text:'现在放下这件事',intentions:[]},{...context,now:NOW+10,narrative:next},'drop-self',NOW+11);
  store.set('narrative_mind',{...store.get<NarrativeMind>('narrative_mind')!,intentions:[]});
  assert.ok(!captured(store,NOW+11).narrative.intentionContext!.selfPlans.some(plan=>plan.text===own),'removed self plans must not feed back into current intent');
});

test('only genuine newly received user/perception sources can renew the external schedule',async t=>{
  const store=await fixture(t),context=captured(store),anchor=context.narrative.intentionContext!.unverifiedCommitments[0];
  const text='明早按新约定去印刷店对色';
  assert.throws(()=>validateIntentionLinks({text:'x',intentions:[text],intentionLinks:[{text,continues:anchor.id,sourceIds:['repeat'],kind:'external_commitment'}]},context),/user or perception/);
  appendNovel(store,{id:'new-npc',at:NOW+1,sourceEventId:'new-npc-event',author:'perception',kind:'perception',text:'收到印刷店老板新消息：之前那次没安排上，我们重新约明早，你过来核对头几页的版式颜色。',knownBy:['character'],sourceIds:[]});
  const next=captured(store,NOW+1);commitNarrativeIntentions(store,{text:'收到了新的日期',intentions:[text],intentionLinks:[{text,continues:anchor.id,sourceIds:['new-npc'],kind:'external_commitment'}]},next,'renewed',NOW+2);
  const renewed=captured(store,NOW+2).narrative.intentionContext!;assert.equal(renewed.confirmedCommitments.length,1);assert.equal(renewed.confirmedCommitments[0].originalAt,NOW+1);assert.equal(renewed.confirmedCommitments[0].localDate,'2026-09-21');assert.deepEqual(renewed.confirmedCommitments[0].sourceIds,['new-npc']);
  const eventId=store.enqueue('user_message',{text:'我重新约你后天去印刷店对色。'},'user-new',NOW+3).eventId;store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  const userContext={...captured(store,NOW+3),trigger:{id:eventId,kind:'user_message' as const,createdAt:NOW+3,body:{text:'我重新约你后天去印刷店对色。'}}};
  const userText='后天按新消息安排';commitNarrativeIntentions(store,{text:'收到新的用户约定',intentions:[userText],intentionLinks:[{text:userText,continues:anchor.id,sourceIds:[`event:${eventId}`],kind:'external_commitment'}]},userContext,'new-user',NOW+4);
  assert.equal(captured(store,NOW+4).narrative.intentionContext!.confirmedCommitments[0].localDate,'2026-09-22');
});

test('context reset, hidden and future sources cannot resurrect an old intention anchor',async t=>{
  const store=await fixture(t),context=captured(store),anchor=context.narrative.intentionContext!.unverifiedCommitments[0],text='明早去对色';
  commitNarrativeIntentions(store,{text:'重复',intentions:[text],intentionLinks:[{text,continues:anchor.id}]},context,'record-before-reset',NOW);
  const tail=Number(store.db.prepare('SELECT max(seq) n FROM narrative_entries').get()!.n);store.set('narrative_context_cutoff',tail);
  const after=captured(store,NOW+1).narrative.intentionContext!;assert.equal(after.unverifiedCommitments.length,0);assert.equal(after.confirmedCommitments.length,0);
  assert.ok(Buffer.byteLength(JSON.stringify(after))<16_000);
  const raw=captured(store,NOW+1);
  for(const entry of [{id:'future',at:NOW+1000,knownBy:['character']},{id:'private',at:NOW,knownBy:['npc_secret']}]){
    const supplied={...raw,narrative:{...raw.narrative,recentExperience:[{...entry,seq:999,sourceEventId:'source',author:'perception' as const,kind:'perception' as const,text:'明天去印刷店。',sourceIds:[]}]}};
    assert.throws(()=>validateIntentionLinks({text:'测试来源边界',intentions:[text],intentionLinks:[{text,kind:'external_commitment',sourceIds:[entry.id]}]},supplied),/user or perception/);
  }
});

test('dated outcome-unknown summaries retain the old causal boundary and crowded contexts stay bounded',async t=>{
  const store=await fixture(t);
  const row=store.db.prepare('SELECT body FROM memory_items').get() as {body:string};
  const original=JSON.parse(row.body) as MemoryItem;original.retention='dated';original.content='9月12日曾约定去印刷店对色，结果未知。';
  store.db.prepare('UPDATE memory_items SET retention=?,body=? WHERE key=?').run('dated',JSON.stringify(original),original.key);
  for(let i=0;i<60;i++){
    const memory={...original,id:`extra-${i}`,key:`event.extra-${i}`,content:`另一个约定 ${i}，结果未知。`};
    store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(memory.key,memory.id,memory.layer,memory.status,0,null,memory.retention,NOW,JSON.stringify(memory));
  }
  const context=captured(store).narrative.intentionContext!;
  assert.ok(context.unverifiedCommitments.some(item=>item.status==='past_due_unknown'));assert.ok(context.omitted.unverifiedCommitments>0);
  assert.ok(context.unverifiedCommitments.length<=12);assert.ok(Buffer.byteLength(JSON.stringify(context))<16_000);
});

test('perception delivery after midnight keeps the actual observed source time and commits new evidence successfully',async t=>{
  const store=await fixture(t),originalAt=Date.parse('2026-09-20T23:59:50+08:00'),deliveredAt=Date.parse('2026-09-21T00:00:08+08:00');
  appendNovel(store,{id:'late-delivery',at:deliveredAt,sourceEventId:'new-midnight',author:'perception',kind:'perception',text:'收到老板消息：我们重新约明早核对头几页的版式颜色。',knownBy:['character'],sourceIds:[],details:{originalAt}});
  const context=captured(store,deliveredAt),anchor=context.narrative.intentionContext!.unverifiedCommitments[0],text='按老板新约定去核对版式颜色';
  assert.doesNotThrow(()=>commitNarrativeIntentions(store,{text:'新的回复明确了安排',intentions:[text],intentionLinks:[{text,continues:anchor.id,kind:'external_commitment',sourceIds:['late-delivery']}]},context,'midnight-renewal',deliveredAt+1000));
  const result=captured(store,deliveredAt+1000).narrative.intentionContext!.confirmedCommitments[0];
  assert.equal(result.originalAt,originalAt);assert.equal(result.localDate,'2026-09-21');assert.deepEqual(result.sourceTimes,['2026-09-20 23:59:50']);
});

test('non-agreement facts and incomplete evidence cannot seed external commitments',async t=>{
  const store=await fixture(t);store.db.prepare('DELETE FROM memory_items').run();store.set('narrative_mind',{...store.get<NarrativeMind>('narrative_mind')!,focus:'明天自己练吉他',intentions:['明天自己练吉他']});
  appendNovel(store,{id:'weather',at:OLD,sourceEventId:'weather-event',author:'perception',kind:'perception',text:'天气预报说明天降温，路边有人练吉他。',knownBy:['character'],sourceIds:[]});
  const base:MemoryItem={id:'non-agreement',key:'weather',kind:'experience',layer:'recent',content:'明天降温，听到有人练吉他。',reason:'日常状态',sourceIds:['weather'],confidence:.8,retention:'ongoing',validUntil:null,occurredAt:OLD,createdAt:OLD,updatedAt:NOW,revision:1,status:'active',ownerSet:false};
  const insert=(item:MemoryItem)=>store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(item.key,item.id,item.layer,item.status,0,null,item.retention,NOW,JSON.stringify(item));
  insert(base);insert({...base,key:'guitar',kind:'user_fact',sourceIds:['color'],content:'用户最近开始练吉他。'});insert({...base,key:'missing',content:'曾约好明早印刷店对色',sourceIds:['color','missing-source']});
  const result=captured(store).narrative;assert.equal(result.intentionContext!.unverifiedCommitments.length,0);assert.equal(result.intentionContext!.confirmedCommitments.length,0);assert.deepEqual(result.mind.intentions,['明天自己练吉他']);assert.ok(result.intentionContext!.selfPlans.some(item=>item.text==='明天自己练吉他'));
});
