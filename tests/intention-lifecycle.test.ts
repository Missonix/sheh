import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel,characterNarrativeContext } from '../src/narrative-store.ts';
import { buildIntentionContext,commitNarrativeIntentions,intentionHistory,validateIntentionChanges } from '../src/narrative-intentions.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import type { CharacterContext,CharacterTurn,NarrativeMind } from '../src/narrative-types.ts';
import type { IntentionChange } from '../src/narrative-intentions.ts';

const NOW=Date.parse('2026-09-23T10:00:00+08:00');
const persona=await loadPersona(resolve('characters/linche.json'));
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-intention-lifecycle-')),store=new Store(dir);
  store.set('persona',persona);store.set('config',{id:'fixture',provider:'demo'});
  store.set('state',{version:1,updatedAt:NOW,emotion:persona.initialEmotion,relationship:{trust:.1,familiarity:.1,affinity:.1},goals:[]});
  store.set('narrative_mind',{focus:'整理照片',intentions:[],location:'家',updatedAt:NOW,drives:{curiosity:.4,shareDesire:.4,socialNeed:.4}});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;
}
function perception(store:Store,id:string,text:string,at=NOW){return appendNovel(store,{id,at,sourceEventId:`source-${id}`,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[]});}
function context(store:Store,at=NOW,event='wake'):CharacterContext {
  const id=store.enqueue('wake',{},`${event}-${at}`,at).eventId;
  return {instanceId:'fixture',now:at,persona,state:store.state,trigger:{id,kind:'wake',createdAt:at,body:{}},recentMessages:[],memories:[],availableTools:[],narrative:characterNarrativeContext(store,at)} as CharacterContext;
}
function startRun(store:Store,c:CharacterContext,id:string){store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,?,?,'running','character')").run(id,c.trigger.id,c.state.version,c.now);}
function commit(store:Store,c:CharacterContext,changes:IntentionChange[],runId='change'){
  startRun(store,c,runId);
  const psychology={text:'按照实际经过调整当前的打算。',intentionChanges:changes} as CharacterTurn['psychology']&{intentionChanges:IntentionChange[]};
  store.transaction(()=>commitNarrativeIntentions(store,psychology,c,runId,c.now));
  store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(c.now,runId);
}
function seed(store:Store,text:string,at=NOW,sources?:string[]){
  const old=store.get<NarrativeMind>('narrative_mind')!,intentions=[...old.intentions,text],c=context(store,at,`seed-${text}`);
  commitNarrativeIntentions(store,{text:'确定这项打算。',intentions,intentionLinks:[{text,kind:sources?'external_commitment':'self_plan',...(sources?{sourceIds:sources}:{})}]},c,`seed-${text}`,at);
  store.set('narrative_mind',{...old,intentions,updatedAt:at});
}
function own(store:Store,text:string,at=NOW){return context(store,at).narrative.intentionContext!.selfPlans.find(item=>item.text===text)!;}

test('a completed plan leaves current focus, persists its audit, and cannot return through stale mind text',t=>{
  const store=fixture(t),plan='去另一家店印完小册子';seed(store,plan);
  store.set('narrative_mind',{...store.get<NarrativeMind>('narrative_mind')!,focus:plan});
  perception(store,'printed','店员把印好的十册小册子交到我手里。',NOW+1000);
  const c=context(store,NOW+1000);commit(store,c,[{intention:plan,action:'complete',reason:'已经拿到成品。',evidence:[{text:'店员把印好的十册小册子交到我手里。'}]}]);
  const next=characterNarrativeContext(store,NOW+1001);
  assert.ok(!next.mind.intentions.includes(plan));assert.equal(next.mind.focus,'');
  assert.ok(!next.intentionContext!.selfPlans.some(item=>item.text===plan));
  assert.equal(next.intentionContext!.closedIntentions![0]!.status,'completed');
  assert.equal(intentionHistory(store,NOW+1001)[0]!.history[0]!.action,'complete');
  assert.equal(store.get<NarrativeMind>('narrative_mind')!.focus,plan,'projection does not rewrite the original mind record');
});

test('superseding a personal step never closes an independent promise, even when the parent goal is completed',t=>{
  const store=fixture(t);perception(store,'promise','小唐说：明天把成品给我看看，我们已经约好了。');
  seed(store,'明天把成品给小唐看',NOW,['promise']);seed(store,'去旧店问是否开门');seed(store,'到新店核对样张');
  const c=context(store,NOW+1),before=c.narrative.intentionContext!.confirmedCommitments[0]!;
  commit(store,c,[{intention:'去旧店问是否开门',action:'supersede',reason:'已经选择新店，旧步骤不再需要。',replacement:'到新店核对样张'}]);
  store.set('state',{...store.state,goals:[{id:'print',title:'印完小册子',status:'completed'}]});
  const next=characterNarrativeContext(store,NOW+2).intentionContext!;
  assert.ok(next.confirmedCommitments.some(item=>item.id===before.id));
  assert.ok(!next.selfPlans.some(item=>item.text==='去旧店问是否开门'));
  assert.ok(next.selfPlans.some(item=>item.text==='到新店核对样张'));
  assert.equal(next.closedIntentions![0]!.replacementText,'到新店核对样张');
});

test('personal cancellation and later reopening use explicit history without inventing a new external agreement',t=>{
  const store=fixture(t),plan='晚上整理一组旧照片';seed(store,plan);
  commit(store,context(store,NOW+1),[{intention:plan,action:'cancel',reason:'今天更想休息，主动放下。'}],'cancel');
  let c=context(store,NOW+2);assert.ok(c.narrative.intentionContext!.closedIntentions!.some(item=>item.text===plan));
  commit(store,c,[{intention:plan,action:'reopen',reason:'现在有了精力，重新决定做这件事。'}],'reopen');
  c=context(store,NOW+3);assert.ok(c.narrative.intentionContext!.selfPlans.some(item=>item.text===plan));
  assert.equal(c.narrative.intentionContext!.closedIntentions?.length??0,0);
  assert.deepEqual(intentionHistory(store,NOW+3)[0]!.history.map(item=>item.action),['cancel','reopen']);
});

test('a character may cancel its promise autonomously, but cancellation never claims the other party agreed',t=>{
  const store=fixture(t);perception(store,'promise','小唐说：明天一起去看展，就这样约好了。');seed(store,'明天和小唐看展',NOW,['promise']);
  const c=context(store,NOW+1),promise=c.narrative.intentionContext!.confirmedCommitments[0]!;
  commit(store,c,[{intention:promise.text,action:'cancel',reason:'我决定不去了，还需要向小唐解释。'}]);
  const closed=characterNarrativeContext(store,NOW+2).intentionContext!.closedIntentions![0]!;
  assert.match(closed.note,/单方/);assert.match(closed.note,/不表示已告知对方或对方同意/);
  assert.equal(closed.status,'cancelled');
});

test('the original agreement is not completion evidence and ending a failed or unrelated run cannot alter it',t=>{
  const store=fixture(t),quote='小唐说：明天一起去看展，就这样约好了。';perception(store,'promise',quote);seed(store,'明天和小唐看展',NOW,['promise']);
  const c=context(store,NOW+1),promise=c.narrative.intentionContext!.confirmedCommitments[0]!;
  assert.throws(()=>commit(store,c,[{intention:promise.text,action:'complete',reason:'不能把原约定当完成。',evidence:[{text:quote}]}],'replay-agreement'),/原约定/);
  startRun(store,c,'failed');store.db.prepare("UPDATE runs SET status='failed',finished_at=? WHERE id='failed'").run(c.now);
  assert.throws(()=>store.transaction(()=>commitNarrativeIntentions(store,{text:'放下',intentionChanges:[{intention:promise.text,action:'cancel',reason:'不去了'}]} as any,c,'failed',c.now)),/有效提交/);
  assert.equal(intentionHistory(store,c.now)[0]!.history.length,0);
});

test('unseen target or evidence cannot change plans and retrying the accepted lifecycle does not duplicate history',t=>{
  const store=fixture(t),plan='核对纸张';seed(store,plan);perception(store,'result','我实际摸到这批纸比之前更厚。',NOW+1);
  const c=context(store,NOW+1),prepared=prepareCharacterPrompt(c),change:IntentionChange={intention:plan,action:'complete',reason:'已经检查。',evidence:[{text:'我实际摸到这批纸比之前更厚。'}]};
  assert.throws(()=>validateIntentionChanges([change],c,{...prepared,references:{...prepared.references,intentions:[]}}),/已展开/);
  assert.throws(()=>validateIntentionChanges([change],c,{...prepared,evidence:{items:[]}}),/原文|展开|依据/);
  const before=store.get('narrative_intention_records_v1');
  assert.throws(()=>commit(store,c,[{...change,evidence:[{text:'藏在后台而没有看到的结果。'}]}],'bad'),/原文|展开|依据/);
  assert.deepEqual(store.get('narrative_intention_records_v1'),before);
  commit(store,c,[change],'good');
  store.transaction(()=>commitNarrativeIntentions(store,{text:'重试同一结果。',intentionChanges:[change]} as any,c,'good',c.now));
  assert.equal(intentionHistory(store,c.now)[0]!.history.length,1);
});

test('a thought or attempted action is not completion and source revocation does not resurrect the obsolete plan',t=>{
  const store=fixture(t),plan='核对纸张';seed(store,plan);
  appendNovel(store,{id:'thought',at:NOW+1,sourceEventId:'thought-event',author:'character',kind:'psychology',text:'我想这批纸应该已经核对完了。',knownBy:['character'],sourceIds:[]});
  let c=context(store,NOW+1);
  assert.throws(()=>commit(store,c,[{intention:plan,action:'complete',reason:'我觉得完成了。',evidence:[{text:'我想这批纸应该已经核对完了。'}]}],'imagined'),/实际感知的新结果/);
  perception(store,'result','纸张的厚度已经逐一比对过。',NOW+2);c=context(store,NOW+2);
  commit(store,c,[{intention:plan,action:'complete',reason:'已经逐一检查。',evidence:[{text:'纸张的厚度已经逐一比对过。'}]}],'actual');
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('result','hide-result',NOW+3);
  const next=characterNarrativeContext(store,NOW+4);
  assert.ok(!next.intentionContext!.selfPlans.some(item=>item.text===plan));assert.ok(!next.mind.intentions.includes(plan));
  assert.equal(next.intentionContext!.closedIntentions?.length??0,0,'the forgotten closure cannot expose its reason, nor revive the obsolete plan');
  assert.equal(intentionHistory(store,NOW+4)[0]!.history.length,1);
});

test('free-form direct bodily prose cannot certify printing or environmental completion',t=>{
  const store=fixture(t),plan='把小册子印出来';seed(store,plan);
  appendNovel(store,{id:'direct-claim',at:NOW+1,sourceEventId:'self-claim',author:'character',kind:'embodied',text:'店门已锁，我把小册子都印好了。',knownBy:['character'],sourceIds:[],details:{mode:'self',disposition:'direct'}});
  const c=context(store,NOW+1);
  assert.throws(()=>commit(store,c,[{intention:plan,action:'complete',reason:'声称已经印完。',evidence:[{text:'店门已锁，我把小册子都印好了。'}]}],'self-completion'),/实际感知的新结果/);
  assert.equal(intentionHistory(store,c.now)[0]!.history.length,0);
  assert.ok(characterNarrativeContext(store,c.now).intentionContext!.selfPlans.some(item=>item.text===plan));
});

test('closed plans survive context reset for audit without re-entering the new context',t=>{
  const store=fixture(t),plan='今晚整理照片';seed(store,plan);commit(store,context(store,NOW+1),[{intention:plan,action:'cancel',reason:'先放下。'}]);
  store.set('narrative_context_cutoff',9999);store.set('narrative_mind',{...store.get<NarrativeMind>('narrative_mind')!,focus:'休息',intentions:[]});
  seed(store,'明天散步',NOW+2);
  const view=buildIntentionContext(store,NOW+3,store.get('narrative_mind')!,[]);
  assert.equal(view.closedIntentions?.length??0,0);
  assert.ok(intentionHistory(store,NOW+3).some(item=>item.text===plan&&item.history.length===1));
});
