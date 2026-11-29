import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Kernel } from '../src/kernel.ts';
import { cognitionDirectory, cognitionParentTitles, cognitionSnapshot, selectCognition } from '../src/cognition-store.ts';
import { COGNITION_TOOLS, executeCognitionTool } from '../src/cognition-tools.ts';
import { prepareCharacterPrompt, validateCharacterModelTurn } from '../src/character-narrative.ts';
import { counterpartPortrait } from '../src/counterpart-portrait.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { appendNovel, characterNarrativeContext, novelEntries } from '../src/narrative-store.ts';
import { listMemoryItems, memoryCatalog } from '../src/memory-store.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const exactBirthday=/1999\s*年\s*7\s*月\s*23\s*日|7\s*月\s*23(?:\s*日|号)?/;
const quiet=(actions:any[]=[])=>({psychology:{text:'只根据已经知道的事继续。'},speech:[],actions,nextWakeMinutes:15});
const tool=(name:string,args:Record<string,string>)=>quiet([{kind:'tool',tool:name,args}]);
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-identity-flow-')),kernel=new Kernel(root);
  await kernel.init({id:'identity-fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('identity-fixture'),now=kernel.now(store);
  migrateNarrative(store,now);cpSync(resolve('cognition/linche'),cognitionDirectory(store),{recursive:true});
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  const context=(text='',kind='user_message'):CharacterContext=>({instanceId:'identity-fixture',now,persona:store.persona,state:store.state,
    trigger:{id:'isolated-character-input',kind:kind as any,createdAt:now,body:text?{text}:{}},memories:[],recentMessages:[],availableTools:[...COGNITION_TOOLS],
    cognition:selectCognition(store,text,now),narrative:characterNarrativeContext(store,now)});
  function perform(ctx:CharacterContext,name:string,args:Record<string,string>){
    const checked=validateCharacterModelTurn(tool(name,args),ctx),action=checked.decision.action!;
    assert.ok(action,`expected actual ${name} action`);
    const result=executeCognitionTool(store,action.tool,action.args,now);
    assert.equal(result.status,'succeeded');
    const next:CharacterContext={...ctx,trigger:{id:'isolated-tool-receipt',kind:'tool_result',createdAt:now,body:{actionId:'host-private-action',tool:action.tool,args:action.args,...result}},cognition:selectCognition(store,'',now)};
    return {context:next,action,result,prepared:prepareCharacterPrompt(next)};
  }
  return {root,kernel,store,now,context,perform};
}

test('the actual progressive cognition package keeps exact birthday out of cold start, ordinary chat and a birthday question',async t=>{
  const f=await fixture(t),snapshot=cognitionSnapshot(f.store,f.now),authored=snapshot.entries.filter(entry=>entry.origin!=='learned');
  assert.equal(authored.length,19);
  assert.ok(authored.some(item=>item.path.includes('取舍与例外')), 'situational personality stays progressively loaded');
  const birthday=authored.find(entry=>entry.title==='基本资料与生日')!;
  assert.ok(birthday);assert.equal(birthday.kind,'detail');assert.equal(birthday.resident,false);assert.match(birthday.body,exactBirthday);assert.doesNotMatch(birthday.summary,exactBirthday);
  assert.deepEqual(authored.filter(entry=>entry.resident).map(entry=>entry.path),['CORE.md']);
  for(const [text,kind] of [['','arrival'],['今天想做点什么？','user_message'],['你的生日是几月几日？','user_message']]){
    const ctx=f.context(text,kind),prepared=prepareCharacterPrompt(ctx),input=prepared.input;
    assert.doesNotMatch(prepared.prompt,exactBirthday,`${kind}: ${text}`);assert.equal(input.cognition.resident.length,1);assert.deepEqual(input.cognition.relevant,[]);
    assert.doesNotMatch(JSON.stringify(input.cognition),/"(?:id|path|revision|sourceIds|origin|memoryKey)"/);
    assert.throws(()=>validateCharacterModelTurn(tool('read_cognition',{title:'基本资料与生日'}),ctx),/不在本轮已经看到/,'a question alone does not authorize reading a guessed child title');
  }
});

test('browse topic then read by natural title reveals birthday only after a real successful cognition receipt',async t=>{
  const f=await fixture(t),birthdayFile=join(cognitionDirectory(f.store),'身份/references/基本资料与生日.md'),original=readFileSync(birthdayFile,'utf8');
  const first=f.context('你的生日是几月几日？');
  const topics=f.perform(first,'list_cognition',{});
  const topicsInput=topics.prepared.input;assert.doesNotMatch(topics.prepared.prompt,exactBirthday);
  assert.equal(topics.result.output.parents,undefined,'the package root is not exposed as a parent topic');
  const identity=topicsInput.trigger.body.output.entries.find((entry:any)=>entry.title==='身份与生活重心');assert.ok(identity);
  const details=f.perform(topics.context,'list_cognition',{topic:identity.title});
  assert.equal(details.action.args.parentId,'self.identity');assert.doesNotMatch(details.prepared.prompt,exactBirthday);
  const detailsInput=details.prepared.input,birthday=detailsInput.trigger.body.output.entries.find((entry:any)=>entry.title==='基本资料与生日');assert.ok(birthday);
  assert.equal(birthday.body,undefined);assert.equal(birthday.id,undefined);assert.equal(birthday.path,undefined);assert.equal(birthday.topic,identity.title);
  assert.deepEqual(details.result.output.parents,[{id:'self.identity',title:identity.title}]);
  const read=f.perform(details.context,'read_cognition',{title:birthday.title,...(birthday.topic?{topic:birthday.topic}:{})});
  assert.equal(read.action.args.id,'self.identity.biography');
  assert.deepEqual(read.result.output.parents,[{id:'self.identity',title:identity.title}]);
  const visible=read.prepared.input,receipt=visible.trigger.body;
  assert.match(receipt.output.entry.body,exactBirthday);assert.equal(receipt.output.hasMore,false);
  assert.doesNotMatch(JSON.stringify(receipt),/host-private-action|self\.identity|"(?:id|path|revision|sourceIds|origin|memoryKey)"|references\/|基本资料与生日\.md/);
  const response=validateCharacterModelTurn({...quiet(),speech:[{to:'user',text:'我生日是7月23日。'}]},read.context);
  assert.equal(response.decision.messages[0],'我生日是7月23日。');
  assert.equal(readFileSync(birthdayFile,'utf8'),original,'recalling identity never rewrites the authored document');
});

test('search reveals only identity summaries and failed reads do not grant birthday knowledge',async t=>{
  const f=await fixture(t),searched=f.perform(f.context('你什么时候出生的？'),'search_cognition',{query:'出生日期'});
  assert.doesNotMatch(searched.prepared.prompt,exactBirthday);
  const titles=searched.prepared.input.trigger.body.output.entries.map((entry:any)=>entry.title);assert.ok(titles.includes('基本资料与生日'));
  const failed:CharacterContext={...searched.context,trigger:{id:'failed-private-action',kind:'tool_result',createdAt:f.now,body:{tool:'read_cognition',args:{id:'self.identity.biography'},status:'failed',error:'PRIVATE_ENGINEERING_ERROR',output:{error:'PRIVATE_ENGINEERING_ERROR'}}}};
  const prompt=prepareCharacterPrompt(failed).prompt;assert.doesNotMatch(prompt,exactBirthday);assert.doesNotMatch(prompt,/PRIVATE_ENGINEERING_ERROR|failed-private-action/);
});

test('old birthday claims remain quoted history, never identity or independent proof of a celebration',async t=>{
  const f=await fixture(t),old='我今年7月23日自己过的生日，没什么仪式。';
  appendNovel(f.store,{id:'old-unverified-birthday-speech',at:f.now-1000,sourceEventId:'old-character-turn',author:'character',kind:'speech',text:old,actorId:'character',knownBy:['character'],sourceIds:[],details:{to:'user'}});
  const before=JSON.stringify(novelEntries(f.store,{limit:50})),ctx=f.context('你去年怎么过生日的？'),prepared=prepareCharacterPrompt(ctx),input=prepared.input;
  assert.ok(input.recentExperience.some((entry:any)=>entry.kind==='speech'&&entry.text===old));
  assert.match(prepared.prompt,/自己曾说过或想过一件事，不是独立事实证明/);
  assert.match(prepared.prompt,/愿望、习惯或梦不是经历/);
  assert.match(prepared.prompt,/精确信息在谈到时先回想具体资料/);
  assert.doesNotMatch(JSON.stringify(input.cognition),exactBirthday);assert.equal(memoryCatalog(f.store,f.now).counts.visible,0);
  assert.equal(JSON.stringify(novelEntries(f.store,{limit:50})),before,'projection does not edit or erase old inaccurate records');
});

test('natural candidate topics survive a real Kernel commit and can be reused without exposing stored keys',async t=>{
  const f=await fixture(t),topic='对方的生日',contexts:CharacterContext[]=[],keys:string[]=[];
  f.store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  f.store.set('next_wake_at',f.now+86_400_000);f.store.set('next_narrative_at',f.now+86_400_000);
  f.kernel.narrativeProviders.set('identity-fixture',{
    narrate:async()=>({decision:{summary:'没有新的变化。',paragraphs:[],cast:[],continuity:'环境平静。',nextEventMinutes:120}}),
    perceive:async()=>({decision:{summary:'没有新的感知。',observations:[]}}),
    decideCharacter:async ctx=>{
      contexts.push(ctx);
      const result=validateCharacterModelTurn({...quiet(),psychology:{text:'对方明确说了自己的生日。',memories:[{kind:'user_fact',topic,content:'对方的生日是11月2日。',confidence:1}]}},ctx);
      const key=result.decision.memories![0].key;keys.push(key);assert.equal(result.memoryTopics![key],topic);return result;
    },
  });
  await f.kernel.dispatch('send',{id:'identity-fixture',text:'我的生日是11月2日。'});await f.kernel.tickInstance('identity-fixture');
  const first=listMemoryItems(f.store).find(item=>item.topic===topic);assert.ok(first,'validated topic sidecar is persisted in the existing memory item');
  assert.equal(first.kind,'user_fact');assert.equal(first.layer,'recent');assert.equal(first.key,keys[0]);
  const portrait=counterpartPortrait(f.store,f.now);
  assert.equal(portrait.facts.length,1,'an accepted conversation becomes a source-backed portrait without a second write path');
  assert.equal(portrait.facts[0].content,first.content);assert.equal(portrait.facts[0].origin,'对方的自述');
  assert.ok(portrait.facts[0].sourceIds.length);
  assert.ok(memoryCatalog(f.store,f.now).topics.some(item=>item.topic===topic));
  await f.kernel.dispatch('send',{id:'identity-fixture',text:'对，还是11月2日，我刚才没说错。'});await f.kernel.tickInstance('identity-fixture');
  assert.equal(contexts.length,2);assert.equal(keys[1],keys[0],'the same natural topic and category reuse the original private key');
  const next=prepareCharacterPrompt(contexts[1]),actual=next.input;
  assert.match(JSON.stringify(actual.memoryContext),/对方的生日/);assert.doesNotMatch(next.prompt,new RegExp(first.key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  assert.equal(listMemoryItems(f.store).filter(item=>item.topic===topic).length,1);
  assert.equal(counterpartPortrait(f.store,f.now).facts.length,1,'repeated confirmation is not a new profile fact');
});

test('parent metadata is limited to actual page topics and cannot cross a file revision',async t=>{
  const f=await fixture(t),page=executeCognitionTool(f.store,'list_cognition',{parentId:'self.identity'},f.now);assert.equal(page.status,'succeeded');
  assert.deepEqual(page.output.parents,[{id:'self.identity',title:'身份与生活重心'}]);
  for(const parent of page.output.parents as any[])assert.deepEqual(Object.keys(parent).sort(),['id','title']);
  const revision=String(page.output.revision);
  assert.deepEqual(cognitionParentTitles(f.store,['self.identity.biography','self.core','unknown'],revision,f.now),[],'a parent must actually be a valid topic');
  const path=join(cognitionDirectory(f.store),'身份/INDEX.md');writeFileSync(path,readFileSync(path,'utf8')+'\n隔离测试中的文件更新。\n');
  assert.throws(()=>cognitionParentTitles(f.store,['self.identity'],revision,f.now),/changed while resolving/);
});
