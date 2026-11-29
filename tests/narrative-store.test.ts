import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel, characterNarrativeContext, commitNarrator, commitPerception, initializeNarrativeStorage, narrativeMind, narrativeSnapshot, narratorContext, novelEntries, perceptionContext, rebuildNarrativeKnowledge } from '../src/narrative-store.ts';
import type { NovelDraft, NarratorDecision } from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-11T02:00:00Z');
const persona=await loadPersona(fileURLToPath(new URL('../characters/linche.json',import.meta.url)));
const member={id:'npc_yan',name:'小颜',description:'PRIVATE AUTHOR BIO: 她准备离开茶馆，角色不知情。'};
const draft=(id:string,extra:Partial<NovelDraft>={}):NovelDraft=>({id,at:NOW,sourceEventId:'fixture',author:'narrator',kind:'world',text:`场景 ${id}`,knownBy:[],sourceIds:[],...extra});
const decision=():NarratorDecision=>({summary:'小颜端来一杯茶，心事未说出口。',paragraphs:[{kind:'npc_action',actorId:member.id,text:'小颜把茶杯放在桌上。',knownBy:[member.id],sourceIds:[]},{kind:'npc_thought',actorId:member.id,text:'SECRET NPC THOUGHT: 今天还不提辞职。',knownBy:[member.id],sourceIds:[]}],cast:[member],continuity:'茶馆中小颜刚端来茶。她的辞职打算仅作者和她本人知道。',nextEventMinutes:5});
async function fixture() {
  const dir=await mkdtemp(join(tmpdir(),'ssai-narrative-store-'));
  const store=new Store(dir);initializeNarrativeStorage(store);
  store.set('config',{id:'fixture',paused:false});store.set('persona',persona);
  store.set('state',{version:1,updatedAt:NOW,emotion:persona.initialEmotion,relationship:{trust:.1,familiarity:.1,affinity:.1},goals:[]});
  const fixture={store,dir,cleanup:async()=>{fixture.store.close();await rm(dir,{recursive:true,force:true});}};
  return fixture;
}

test('novel ledger is durable, append-only and content-idempotent with chronological cursor pages',async()=>{
  const f=await fixture();try{
    const original=appendNovel(f.store,draft('one',{details:{z:1,a:2}}));
    assert.deepEqual(appendNovel(f.store,{...draft('one'),details:{a:2,z:1}}),original);
    assert.throws(()=>appendNovel(f.store,draft('one',{text:'a different story'})),/different content/);
    appendNovel(f.store,draft('two'));appendNovel(f.store,draft('three'));
    assert.deepEqual(novelEntries(f.store,{limit:2}).map(entry=>entry.id),['two','three']);
    assert.deepEqual(novelEntries(f.store,{after:original.seq,limit:1}).map(entry=>entry.id),['two']);
    assert.deepEqual(novelEntries(f.store,{before:3,limit:2}).map(entry=>entry.id),['one','two']);
    assert.throws(()=>f.store.db.prepare('UPDATE narrative_entries SET body=? WHERE id=?').run('{}','one'),/append-only/);
    assert.throws(()=>f.store.db.prepare('DELETE FROM narrative_entries WHERE id=?').run('one'),/append-only/);
    f.store.close();f.store=new Store(f.dir);initializeNarrativeStorage(f.store);
    assert.deepEqual(novelEntries(f.store).map(entry=>entry.id),['one','two','three']);
  }finally{await f.cleanup();}
});

test('narrator, perception and character receive progressively restricted views',async()=>{
  const f=await fixture();try{
    const ids=f.store.transaction(()=>commitNarrator(f.store,decision(),'event-narration','run-narration',NOW));
    assert.equal(ids.length,1,'NPC thought is not a perception candidate');
    const scene=perceptionContext(f.store,NOW,ids);
    assert.equal(scene.candidates[0].kind,'npc_action');
    assert.equal(scene.cast[0].description,'');
    assert.ok(!JSON.stringify(scene).includes('PRIVATE AUTHOR BIO'));
    assert.ok(!JSON.stringify(scene).includes('SECRET NPC THOUGHT'));
    assert.equal(characterNarrativeContext(f.store,NOW).recentExperience.length,0,'raw narrator output never directly reaches the character');
    const observed=f.store.transaction(()=>commitPerception(f.store,{summary:'注意到送来的茶',observations:[{text:'小颜将茶杯放在你面前。',sourceIds:ids,sense:'sight'}]},'event-perception','run-perception',NOW));
    assert.equal(observed.length,1);
    const role=characterNarrativeContext(f.store,NOW);
    assert.deepEqual(role.recentExperience.map(entry=>entry.kind),['perception']);
    assert.equal(role.cast[0].name,'小颜');assert.equal(role.cast[0].description,'2026-09-11 10:00:00，当时感知到：小颜将茶杯放在你面前。');
    assert.ok(!JSON.stringify(role).includes('SECRET'));assert.ok(!JSON.stringify(role).includes('PRIVATE'));
    const author=narratorContext(f.store,NOW,'continue');
    assert.ok(JSON.stringify(author).includes('SECRET'));assert.ok(JSON.stringify(author).includes('PRIVATE'));
    assert.equal(narrativeSnapshot(f.store).entries.length,3);
  }finally{await f.cleanup();}
});

test('observation cannot silently reveal an unknown NPC name from private cast data',async()=>{
  const f=await fixture();try{
    f.store.set('narrative_cast',[member]);
    appendNovel(f.store,draft('anonymous',{kind:'npc_action',actorId:member.id,text:'柜台后的一位女子抬头看了一眼。',knownBy:[member.id]}));
    const ctx=perceptionContext(f.store,NOW,['anonymous']);
    assert.equal(ctx.cast[0].name,'尚未得知姓名的人');
    commitPerception(f.store,{summary:'注意到柜台后的动静',observations:[{text:'柜台后的一位女子抬起头。',sourceIds:['anonymous'],sense:'sight'}]},'perception','run',NOW);
    assert.equal(characterNarrativeContext(f.store,NOW).cast[0].name,'尚未得知姓名的人');
  }finally{await f.cleanup();}
});

test('perception commit is exactly once and rejects private, unprovided or future source IDs',async()=>{
  const f=await fixture();try{
    const ids=commitNarrator(f.store,decision(),'event','narrator',NOW);
    assert.deepEqual(commitNarrator(f.store,decision(),'event','narrator',NOW+1000),ids);
    assert.throws(()=>commitNarrator(f.store,{...decision(),summary:'changed'},'event','narrator',NOW),/different content/);
    const value={summary:'茶杯是可见的',observations:[{text:'看见一只茶杯。',sourceIds:ids,sense:'sight' as const}]};
    const first=commitPerception(f.store,value,'sense','perception',NOW);
    assert.deepEqual(commitPerception(f.store,value,'sense','perception',NOW+1000),first);
    assert.equal(novelEntries(f.store).length,3);
    const privateId=novelEntries(f.store).find(entry=>entry.kind==='npc_thought')!.id;
    assert.throws(()=>commitPerception(f.store,{...value,observations:[{...value.observations[0],sourceIds:[privateId]}]},'sense','bad',NOW),/supplied in this context/);
    appendNovel(f.store,draft('future',{at:NOW+1}));
    assert.throws(()=>commitPerception(f.store,{...value,observations:[{...value.observations[0],sourceIds:['future']}]},'sense','future',NOW),/supplied in this context/);
    assert.throws(()=>perceptionContext(f.store,NOW,['missing']),/does not exist/);
  }finally{await f.cleanup();}
});

test('pending user input cannot leak through the novel into background or earlier input contexts',async()=>{
  const f=await fixture();try{
    const add=(name:string,status:string)=>{
      const event=f.store.enqueue('user_message',{text:name},name,NOW).eventId;
      f.store.db.prepare('UPDATE events SET status=? WHERE id=?').run(status,event);
      f.store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(name,name,NOW,event);
      appendNovel(f.store,draft(name,{sourceEventId:event,author:'user',kind:'user_message',knownBy:['character','user'],text:name}));return event;
    };
    add('old-done','done');const current=add('current-running','running');add('later-pending','pending');add('later-already-done','done');
    assert.deepEqual(characterNarrativeContext(f.store,NOW,current).recentExperience.map(entry=>entry.text),['old-done'],'current event does not bypass awareness');
    assert.deepEqual(characterNarrativeContext(f.store,NOW).recentExperience.map(entry=>entry.text),['old-done','later-already-done']);
    assert.deepEqual(narratorContext(f.store,NOW,'background').chapters.map(entry=>entry.text),['old-done','later-already-done']);
  }finally{await f.cleanup();}
});

test('context cutoff hides history from every model without altering the append-only ledger',async()=>{
  const f=await fixture();try{
    const old=appendNovel(f.store,draft('old',{kind:'psychology',author:'character',knownBy:['character'],text:'旧私密记忆'}));
    f.store.set('narrative_context_cutoff',old.seq);
    appendNovel(f.store,draft('new',{kind:'world',text:'新场景'}));
    assert.deepEqual(narratorContext(f.store,NOW,'new context').chapters.map(entry=>entry.id),['new']);
    assert.equal(characterNarrativeContext(f.store,NOW).recentExperience.length,0);
    assert.equal(perceptionContext(f.store,NOW,['old']).candidates.length,0);
    assert.equal(novelEntries(f.store).length,2);
  }finally{await f.cleanup();}
});

test('mind stays stable across elapsed time and model contexts are byte-bounded',async()=>{
  const f=await fixture();try{
    const neutral=narrativeMind(f.store,NOW);assert.deepEqual(neutral.drives,{curiosity:.5,shareDesire:.5,socialNeed:.5});
    f.store.set('narrative_mind',{...neutral,drives:{curiosity:.9,shareDesire:.2,socialNeed:.008}});
    assert.equal(narrativeMind(f.store,NOW+30*86400000).drives.socialNeed,.008,'runtime does not decide social need by forced decay or recovery');
    for(let i=0;i<120;i++) appendNovel(f.store,draft(`record-${i}`,{text:'完整经历。'.repeat(1000),author:'character',kind:'psychology',knownBy:['character']}));
    assert.ok(Buffer.byteLength(JSON.stringify(narratorContext(f.store,NOW,'continue')))<64_000);
    assert.ok(Buffer.byteLength(JSON.stringify(characterNarrativeContext(f.store,NOW)))<40_000);
    assert.equal(novelEntries(f.store,{limit:1000}).length,120);
  }finally{await f.cleanup();}
});

test('instance stores keep cast, novel and inner state isolated',async()=>{
  const a=await fixture(),b=await fixture();try{
    commitNarrator(a.store,decision(),'event','run',NOW);
    assert.equal(narrativeSnapshot(b.store).entries.length,0);
    assert.equal(narrativeSnapshot(b.store).cast.length,0);
  }finally{await a.cleanup();await b.cleanup();}
});

test('captured narrative sources survive a moving recent window but never a memory reset',async()=>{
  const f=await fixture();try{
    const source=appendNovel(f.store,draft('source',{text:'窗外已开始下雨。'}));
    const captured=narratorContext(f.store,NOW,'continue');
    const value:NarratorDecision={summary:'雨势渐大',paragraphs:[{kind:'world',text:'窗外的雨声比刚才密了。',knownBy:[],sourceIds:[source.id]}],cast:[],continuity:'雨仍在下。',nextEventMinutes:10};
    for(let i=0;i<310;i++)appendNovel(f.store,draft(`new-${i}`,{text:'后续其他记录。'}));
    assert.ok(!narratorContext(f.store,NOW,'later').chapters.some(entry=>entry.id===source.id));
    assert.doesNotThrow(()=>commitNarrator(f.store,value,'continue','run-captured',NOW+1000,captured));
    const candidateId=novelEntries(f.store).at(-1)!.id;
    const perception=perceptionContext(f.store,NOW+1000,[candidateId]);
    f.store.set('narrative_context_cutoff',novelEntries(f.store).at(-1)!.seq);
    assert.throws(()=>commitNarrator(f.store,value,'continue','run-after-forget',NOW+2000,captured),/memory cutoff/);
    assert.throws(()=>commitPerception(f.store,{summary:'听到雨声',observations:[{text:'雨声密了',sense:'hearing',sourceIds:[candidateId]}]},'sense','sense-after-forget',NOW+2000,perception),/memory cutoff/);
  }finally{await f.cleanup();}
});

test('known NPC identity persists outside the recent novel window and its index is rebuildable',async()=>{
  const f=await fixture();try{
    const ids=commitNarrator(f.store,decision(),'narrator','narrator',NOW);
    commitPerception(f.store,{summary:'听见她介绍自己',observations:[{text:'她说：“叫我小颜就好。”',sense:'hearing',sourceIds:ids}]},'perception','perception',NOW);
    for(let i=0;i<310;i++)appendNovel(f.store,draft(`later-${i}`,{author:'character',kind:'psychology',text:'稍后的感受。',knownBy:['character']}));
    const role=characterNarrativeContext(f.store,NOW);
    assert.ok(!role.recentExperience.some(entry=>entry.kind==='perception'));
    assert.deepEqual(role.cast,[{id:member.id,name:member.name,description:'2026-09-11 10:00:00，当时感知到：她说：“叫我小颜就好。”'}]);
    f.store.db.prepare('DELETE FROM narrative_known_cast').run();
    rebuildNarrativeKnowledge(f.store);
    assert.deepEqual(characterNarrativeContext(f.store,NOW).cast,role.cast);
    const last=novelEntries(f.store).at(-1)!;f.store.set('narrative_context_cutoff',last.seq);
    assert.deepEqual(characterNarrativeContext(f.store,NOW).cast,[]);
  }finally{await f.cleanup();}
});

test('future perception records cannot leak NPC identity through the derived index',async()=>{
  const f=await fixture();try{
    f.store.set('narrative_cast',[member]);
    appendNovel(f.store,draft('future-perception',{at:NOW+1000,author:'perception',kind:'perception',text:'她说她叫小颜。',knownBy:['character'],details:{actorIds:[member.id]}}));
    assert.deepEqual(characterNarrativeContext(f.store,NOW).cast,[]);
    assert.equal(characterNarrativeContext(f.store,NOW+1000).cast[0].name,member.name);
    assert.deepEqual(characterNarrativeContext(f.store,NOW).cast,[],'captured earlier context cannot reuse a future knowledge cache');
  }finally{await f.cleanup();}
});
