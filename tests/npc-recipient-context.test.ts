import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { createInitialState, loadPersona } from '../src/domain.ts';
import { appendNovel, characterNarrativeContext, initializeNarrativeStorage, perceptionContext } from '../src/narrative-store.ts';
import { prepareCharacterPrompt, validateCharacterModelTurn } from '../src/character-narrative.ts';
import { projectCharacterInput, translateCharacterModelTurn } from '../src/character-surface.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const now=Date.parse('2026-09-24T02:00:00Z');
const persona=await loadPersona(fileURLToPath(new URL('../characters/linche.json',import.meta.url)));
const member={id:'npc_PRIVATE_CLERK',name:'PRIVATE_REAL_NAME',description:'PRIVATE_BIOGRAPHY'};
async function fixture(){
  const dir=await mkdtemp(join(tmpdir(),'ssai-npc-recipient-'));
  const store=new Store(dir);initializeNarrativeStorage(store);
  store.set('config',{id:'fixture',paused:false});store.set('persona',persona);store.set('state',createInitialState(persona,now));store.set('narrative_cast',[member]);
  return {store,close:async()=>{store.close();await rm(dir,{recursive:true,force:true});}};
}
function observe(store:Store,id:string,text:string,actorIds=[member.id],at=now){
  return appendNovel(store,{id,at,sourceEventId:`event-${id}`,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[],details:{actorIds,sense:'sight'}});
}
function context(store:Store):CharacterContext{return {instanceId:'fixture',persona,now,state:store.state,trigger:{id:'current',kind:'observation',createdAt:now,body:{observations:[]}},memories:[],recentMessages:[],availableTools:[],reflection:{mode:'shallow'},narrative:characterNarrativeContext(store,now)};}

test('an unnamed observed person remains a usable recipient distinct from the phone correspondent',async()=>{
  const f=await fixture();try{
    const text='门被拉开一条缝，穿蓝色围裙的店员看向你，说：“有什么事吗？”';
    observe(f.store,'seen-clerk',text);
    const ctx=context(f.store),prepared=prepareCharacterPrompt(ctx),person=prepared.input.cast[0];
    assert.equal(person.name,'尚未得知姓名的人');assert.ok(person.description.includes(text));
    assert.ok(person.description.includes('2026-09-24 10:00:00'));
    assert.match(prepared.prompt,/手机里的通信者/);assert.match(prepared.prompt,/实际接触过的其他人/);
    assert.ok(prepared.prompt.includes(text));assert.doesNotMatch(prepared.prompt,/PRIVATE_|npc_|seen-clerk/);
    const speech=[{to:person.name,text:'您好，请问这里可以印画册吗？'},{to:'正在通信的对方',text:'我刚到印刷店，正问问情况。'}];
    const result=validateCharacterModelTurn({psychology:{text:'先问店员，也和手机那头说声到了。'},speech,actions:[],nextWakeMinutes:15},ctx,prepared);
    assert.deepEqual(result.turn.speech.map(item=>item.to),[member.id,'user']);
    assert.deepEqual(result.decision.messages,[speech[1].text]);
  }finally{await f.close();}
});

test('different actual encounters distinguish unnamed people without guessing private identities',async()=>{
  const f=await fixture();try{
    const second={id:'npc_PRIVATE_PASSERBY',name:'PRIVATE_OTHER_NAME',description:'PRIVATE_OTHER_BIO'};
    f.store.set('narrative_cast',[member,second]);
    observe(f.store,'seen-clerk','穿蓝色围裙的人拉开了店门。');
    observe(f.store,'seen-passerby','街边抱着纸箱的人朝这边点头。',[second.id]);
    const {input,references}=projectCharacterInput({cast:characterNarrativeContext(f.store,now).cast},persona.timezone);
    assert.notEqual(input.cast[0].name,input.cast[1].name);
    for(const person of input.cast){
      const result:any=translateCharacterModelTurn({psychology:{text:'打声招呼。'},speech:[{to:person.name,text:'你好。'}],actions:[{kind:'embodied',mode:'interaction',target:person.name,text:'朝对方挥手。'}],nextWakeMinutes:15},references);
      assert.equal(result.turn,undefined);
      assert.equal(result.speech[0].to,result.actions[0].targetId);
      assert.notEqual(result.speech[0].to,'user');
    }
    assert.doesNotMatch(JSON.stringify(input),/PRIVATE_/);
  }finally{await f.close();}
});

test('revoked and recall-only encounters cannot keep names or descriptions alive through the cast index',async()=>{
  const f=await fixture();try{
    const first=observe(f.store,'first-sight','柜台后的女子递来一张样纸。',undefined,now-1000);
    const name=observe(f.store,'learned-name',`她说：“我叫${member.name}。”`);
    assert.equal(characterNarrativeContext(f.store,now).cast[0].name,member.name);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(name.id,'withdrawn',now);
    let cast=characterNarrativeContext(f.store,now).cast;
    assert.equal(cast[0].name,'尚未得知姓名的人');assert.ok(cast[0].description.includes(first.text));assert.doesNotMatch(JSON.stringify(cast),/PRIVATE_REAL_NAME/);
    f.store.db.prepare('INSERT INTO memory_access VALUES (?,?,?,?,?,?)').run('encounter','recall_only',JSON.stringify([first.id]),'不主动回想',now,1);
    assert.deepEqual(characterNarrativeContext(f.store,now).cast,[]);
  }finally{await f.close();}
});

test('perception candidates cannot promote an author name before the character encounters it',async()=>{
  const f=await fixture();try{
    const source=appendNovel(f.store,{id:'world-clerk',at:now,sourceEventId:'narration',author:'narrator',kind:'npc_action',actorId:member.id,text:`${member.name}打开店门。`,knownBy:[member.id],sourceIds:[]});
    const scene=perceptionContext(f.store,now,[source.id]);
    assert.deepEqual(scene.cast,[{id:member.id,name:'尚未得知姓名的人',description:''}]);
    assert.deepEqual(characterNarrativeContext(f.store,now).cast,[]);
    observe(f.store,'visible-clerk','戴眼镜的人拉开门朝你看过来。');
    const known=perceptionContext(f.store,now,[source.id]);
    assert.equal(known.cast[0].name,'尚未得知姓名的人');assert.ok(known.cast[0].description.includes('戴眼镜的人'));
    assert.doesNotMatch(known.cast[0].description,/PRIVATE_/);
  }finally{await f.close();}
});

test('a shared ambiguous scene does not invent an identity assignment for two anonymous people',async()=>{
  const f=await fixture();try{
    f.store.set('narrative_cast',[member,{id:'npc_second',name:'PRIVATE_SECOND',description:'PRIVATE_BIO'}]);
    observe(f.store,'shared-scene','门旁站着两个人，一人抬手，一人点头。',[member.id,'npc_second']);
    const {input,references}=projectCharacterInput({cast:characterNarrativeContext(f.store,now).cast},persona.timezone);
    assert.equal(input.cast[0].name,input.cast[1].name);
    assert.throws(()=>translateCharacterModelTurn({speech:[{to:input.cast[0].name,text:'你好。'}]},references),/重名|多|明确/);
  }finally{await f.close();}
});
