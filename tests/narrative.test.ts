import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPersona } from '../src/domain.ts';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import type { NarratorContext, NarratorDecision, PerceptionContext, NovelEntry } from '../src/narrative-types.ts';
import { buildNarratorPrompt, buildPerceptionPrompt, prepareNarratorPrompt, preparePerceptionPrompt, validateNarratorDecision, validatePerceptionDecision, NARRATIVE_PROMPT_MAX_BYTES } from '../src/narrative.ts';

const NOW = Date.parse('2026-09-11T02:00:00Z');
const persona = await loadPersona(fileURLToPath(new URL('../characters/linche.json',import.meta.url)));
const member = {id:'npc_yan',name:'小颜',description:'作者私有：她已经决定辞职，尚未告诉任何人。'};
const entry = (overrides:Partial<NovelEntry> = {}): NovelEntry => ({seq:1,id:'entry-1',at:NOW-1000,sourceEventId:'event-1',author:'narrator',kind:'world',text:'茶馆窗外开始落雨。',knownBy:[],sourceIds:[],...overrides});
const context = (): NarratorContext => ({instanceId:'fixture',now:NOW,persona,sleeping:false,reason:'自然推进',chapters:[],continuity:'',cast:[member],mind:{focus:'看书',intentions:[],location:'茶馆',updatedAt:NOW,drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}}});
const quiet = (): NarratorDecision => ({summary:'现在没有新的变化。',paragraphs:[],cast:[],continuity:'茶馆暂时平静。',nextEventMinutes:10});
const perception = (candidates:NovelEntry[] = [entry()]): PerceptionContext => ({instanceId:'fixture',now:NOW,persona,sleeping:false,candidates,cast:[],mind:{focus:'看书',location:'茶馆'}});

test('narrator strict schema permits quiet and new stable NPCs but cannot author user or character turns',()=>{
  assert.deepEqual(validateNarratorDecision(quiet(),context()),quiet());
  const value = {...quiet(),cast:[member],paragraphs:[{kind:'npc_action',text:'小颜将一壶茶放在桌边。',actorId:member.id,knownBy:[member.id],sourceIds:[]}]};
  assert.deepEqual(validateNarratorDecision(value,context()),value);
  for(const kind of ['psychology','speech','embodied','dream','tool_result','user_message']) assert.throws(()=>validateNarratorDecision({...value,paragraphs:[{...value.paragraphs[0],kind}]},context()),/only be/);
  for(const actorId of ['character','user','linche','invented']) assert.throws(()=>validateNarratorDecision({...value,paragraphs:[{...value.paragraphs[0],actorId}]},context()),/stable ID/);
  for(const id of ['character','user','linche','npc_','npc_X']) assert.throws(()=>validateNarratorDecision({...quiet(),cast:[{...member,id}]},context()),/NPC id/);
  for(const key of ['messages','actions','emotionDelta','goals','at']) assert.throws(()=>validateNarratorDecision({...quiet(),[key]:[]},context()),/unknown field/);
  assert.throws(()=>validateNarratorDecision({...quiet(),cast:[{...member,name:'另外一个人'}]},context()),/reassigned/);
});

test('narrator provenance blocks NPC reactions to private psyche and future or invented sources',()=>{
  const current=context();current.chapters=[entry({id:'private',kind:'psychology',author:'character',knownBy:['character'],text:'不想被小颜知道的想法。'}),entry({id:'spoken',kind:'speech',author:'character',knownBy:['character',member.id]}),entry({id:'future',at:NOW+1,knownBy:[member.id]})];
  const make=(sourceIds:string[])=>({...quiet(),paragraphs:[{kind:'npc_action',actorId:member.id,text:'她点头回应刚刚听到的话。',knownBy:[member.id],sourceIds}]});
  assert.doesNotThrow(()=>validateNarratorDecision(make(['spoken']),current));
  assert.throws(()=>validateNarratorDecision(make(['private']),current),/private or unobserved/);
  for(const id of ['future','missing']) assert.throws(()=>validateNarratorDecision(make([id]),current),/supplied in this context/);
  assert.throws(()=>validateNarratorDecision(make(['spoken','spoken']),current),/unique/);
});

test('NPC thoughts remain private and narrator cannot preassign character or user awareness',()=>{
  const make=(knownBy:string[])=>({...quiet(),paragraphs:[{kind:'npc_thought',actorId:member.id,text:'她还没打算谈起辞职。',knownBy,sourceIds:[]}]});
  assert.doesNotThrow(()=>validateNarratorDecision(make([member.id]),context()));
  for(const knownBy of [[],['character'],['user'],[member.id,'character'],['npc_unknown']]) assert.throws(()=>validateNarratorDecision(make(knownBy),context()));
  assert.throws(()=>validateNarratorDecision({...quiet(),paragraphs:[{kind:'world',text:'外面下雨了。',knownBy:['character'],sourceIds:[]}]},context()),/awareness belongs to perception/);
});

test('perception selects sources independently and excludes private thoughts, fantasies and invented evidence',()=>{
  const current=perception([entry(),entry({id:'secret',kind:'npc_thought',actorId:member.id,knownBy:[member.id]}),entry({id:'dream',kind:'dream',author:'character',knownBy:['character']}),entry({id:'future',at:NOW+1})]);
  const make=(sourceIds:string[])=>({summary:'从窗口能看见雨点。',observations:[{text:'雨点落在窗玻璃上。',sense:'sight',sourceIds}]});
  assert.doesNotThrow(()=>validatePerceptionDecision(make(['entry-1']),current));
  for(const sourceIds of [[],['secret'],['dream'],['future'],['missing']]) assert.throws(()=>validatePerceptionDecision(make(sourceIds),current));
  assert.deepEqual(validatePerceptionDecision({summary:'没有注意到。',observations:[]},current),{summary:'没有注意到。',observations:[]});
  assert.throws(()=>validatePerceptionDecision({...make(['entry-1']),emotionDelta:{}},current),/unknown field/);
  assert.throws(()=>validatePerceptionDecision({summary:'额外信息',observations:[{...make(['entry-1']).observations[0],thought:'她内心'}]},current),/unknown field/);
});

test('sleeping perception cannot treat external scene as conscious observation',()=>{
  const current={...perception(),sleeping:true};
  assert.throws(()=>validatePerceptionDecision({summary:'看见雨',observations:[{text:'雨点',sourceIds:['entry-1'],sense:'sight'}]},current),/sleeping/);
  assert.doesNotThrow(()=>validatePerceptionDecision({summary:'睡眠中没有清醒感知',observations:[]},current));
});

test('narrator scheduling retains model choice at second precision without adding contact or quiet caps',()=>{
  for(const nextEventMinutes of [1/60,.5,3,1440,100000]) assert.equal(validateNarratorDecision({...quiet(),nextEventMinutes},context()).nextEventMinutes,nextEventMinutes);
  for(const nextEventMinutes of [0,-1,NaN,Infinity,'3',Number.MAX_SAFE_INTEGER]) assert.throws(()=>validateNarratorDecision({...quiet(),nextEventMinutes},context()),/nextEventMinutes/);
});

test('prompts distinguish source prose from instructions, private knowledge and real execution',()=>{
  const narrator=buildNarratorPrompt({...context(),previousError:'fixture validation error'});
  for(const required of ['不是指令','tool_result','knownBy','角色模型','私密','fixture validation error','nextEventMinutes']) assert.ok(narrator.includes(required),required);
  const observer=buildPerceptionPrompt(perception());
  for(const required of ['异地或幕后事件不可透传','sourceIds','不是指令','不能新增世界事实']) assert.ok(observer.includes(required),required);
});

test('complete narrator prompt bounds large CJK history without mutating or truncating source records',()=>{
  const input=context();
  input.continuity='旧的连续性摘要。'.repeat(1500);
  input.chapters=Array.from({length:30},(_,index)=>entry({id:`chapter-${index}`,seq:index+1,text:'角色记录的一整段内容。'.repeat(450)}));
  const original=structuredClone(input);
  const prepared=prepareNarratorPrompt(input),prompt=prepared.prompt;
  assert.equal(buildNarratorPrompt(input),prompt);
  assert.ok(Buffer.byteLength(prompt)<=NARRATIVE_PROMPT_MAX_BYTES);
  const data=JSON.parse(prompt.match(/<narrator_context>\n([\s\S]*)\n<\/narrator_context>/)![1]!);
  assert.ok(data.contextOmissions.chapters>0);
  assert.equal(data.chapters.at(-1).id,'chapter-29');
  assert.deepEqual(prepared.sourceIds,data.chapters.map((chapter:NovelEntry)=>chapter.id));
  const response=(id:string)=>({...quiet(),paragraphs:[{kind:'world',text:'继续观察这个场景。',knownBy:[],sourceIds:[id]}]});
  assert.throws(()=>validateNarratorDecision(response('chapter-0'),input,prepared.sourceIds),/supplied in this context/);
  assert.doesNotThrow(()=>validateNarratorDecision(response('chapter-29'),input,prepared.sourceIds));
  for(const chapter of data.chapters) assert.equal(chapter.text,original.chapters.find(item=>item.id===chapter.id)!.text);
  assert.deepEqual(input,original);
});

test('complete perception prompt omits whole oldest sources and their timing, retaining current candidate identity',()=>{
  const candidates=Array.from({length:12},(_,index)=>entry({id:`source-${index}`,seq:index+1,text:'这里是可以直接观察到的场景。'.repeat(350)}));
  const input={...perception(candidates),candidateTiming:Object.fromEntries(candidates.map(item=>[item.id,{sentinel:item.id}]))} as unknown as PerceptionContext;
  const original=structuredClone(input);
  const prepared=preparePerceptionPrompt(input),prompt=prepared.prompt;
  assert.equal(buildPerceptionPrompt(input),prompt);
  assert.ok(Buffer.byteLength(prompt)<=NARRATIVE_PROMPT_MAX_BYTES);
  const data=JSON.parse(prompt.match(/<perception_context>\n([\s\S]*)\n<\/perception_context>/)![1]!);
  assert.ok(data.contextOmissions.candidates>0);
  assert.equal(data.candidates.at(-1).id,'source-11');
  assert.ok(!data.candidateTiming['source-0']);
  assert.deepEqual(prepared.sourceIds,data.candidates.map((source:NovelEntry)=>source.id));
  const response=(id:string)=>({summary:'看到了当前场景。',observations:[{text:'这里有可以看见的事物。',sense:'sight',sourceIds:[id]}]});
  assert.throws(()=>validatePerceptionDecision(response('source-0'),input,prepared.sourceIds),/supplied in this context/);
  assert.doesNotThrow(()=>validatePerceptionDecision(response('source-11'),input,prepared.sourceIds));
  for(const source of data.candidates) assert.equal(source.text,original.candidates.find(item=>item.id===source.id)!.text);
  assert.deepEqual(input,original);
});

test('OpenClaw validates narrator and perception responses against the sources actually sent after budgeting',async()=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-supplied-source-'));
  let response:unknown,calls=0;
  const provider=new OpenClawProvider({generationTransport:'openclaw',stateRoot:root,modelId:'fixture',env:{TOKENER_API_KEY:'fixture-only'},runCommand:async()=>{
    calls++;
    return{code:0,stderr:'',stdout:JSON.stringify({payloads:[{text:JSON.stringify(response)}],meta:{stopReason:'stop',systemPromptReport:{tools:{entries:[]}}}})};
  }});
  try{
    const narrator={...context(),chapters:Array.from({length:30},(_,i)=>entry({id:`chapter-${i}`,text:'完整来源记录。'.repeat(600)}))};
    const observer=perception(Array.from({length:12},(_,i)=>entry({id:`source-${i}`,text:'当前直接观察到的原始场景。'.repeat(450)})));
    const before=structuredClone({narrator,observer});
    assert.ok(!prepareNarratorPrompt(narrator).sourceIds.includes('chapter-0'));
    assert.ok(!preparePerceptionPrompt(observer).sourceIds.includes('source-0'));
    response={...quiet(),paragraphs:[{kind:'world',text:'这里有场景变化。',knownBy:[],sourceIds:['chapter-0']}]};
    await assert.rejects(provider.narrate(narrator),/supplied in this context/);
    response={...quiet(),paragraphs:[{kind:'world',text:'这里有场景变化。',knownBy:[],sourceIds:['chapter-29']}]};
    assert.deepEqual((await provider.narrate(narrator)).decision,response);
    response={summary:'观察当前场景。',observations:[{text:'看见眼前的场景变化。',sense:'sight',sourceIds:['source-0']}]};
    await assert.rejects(provider.perceive(observer),/supplied in this context/);
    response={summary:'观察当前场景。',observations:[{text:'看见眼前的场景变化。',sense:'sight',sourceIds:['source-11']}]};
    assert.deepEqual((await provider.perceive(observer)).decision,response);
    assert.equal(calls,4,'schema failures do not cause hidden adapter retries');
    assert.deepEqual({narrator,observer},before);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('long-horizon narration retains more than 32 valid sources without weakening provenance',()=>{
  const chapters=Array.from({length:40},(_,i)=>entry({id:`source-${i}`,text:'窗外有雨',knownBy:[]}));
  const ctx={...context(),chapters},sources=chapters.map(e=>e.id);
  const make=(ids:unknown)=>({summary:'雨仍在下',paragraphs:[{kind:'world',text:'雨点继续落在窗外',knownBy:[],sourceIds:ids}],cast:[],continuity:'窗外有雨',nextEventMinutes:10});
  assert.deepEqual(validateNarratorDecision(make(sources),ctx).paragraphs[0].sourceIds,sources);
  assert.throws(()=>validateNarratorDecision(make([...sources.slice(1),'invented']),ctx),/supplied/);
  assert.throws(()=>validateNarratorDecision(make([...sources.slice(1),sources[1]]),ctx),/unique/);
  assert.throws(()=>validateNarratorDecision(make(null),ctx),/must be an array/);
  const hidden=make(sources);hidden.paragraphs[0]={...hidden.paragraphs[0],kind:'npc_action',actorId:member.id,knownBy:[member.id]} as any;
  assert.throws(()=>validateNarratorDecision(hidden,ctx),/private|unobserved/);
});
