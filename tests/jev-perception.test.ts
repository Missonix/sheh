import test from 'node:test';
import assert from 'node:assert/strict';
import {perceptionScenes,sceneContext} from '../scripts/fixtures/jev-perception-scenes.ts';
import {perceiveWithJev,prepareJevPerception,perceptionFragments} from '../src/jev-perception.ts';
import {jevConfig,JevError,type JudgmentBatch,type JudgmentResult} from '../src/jev.ts';
const config=jevConfig({SSAI_JEV_MODE:'prefer'});
export function judgment(batch:JudgmentBatch,choices:string[],confidence=.99):JudgmentResult{return{provider:'jev',model:'jev-1.13.0',durationMs:12,answers:Object.fromEntries(Object.entries(batch.questions).map(([id,q],i)=>[id,{type:'choice',choice:choices[i],confidence,probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k===choices[i]?1:0]))}]))};}
for(const scene of perceptionScenes)test(`fixed scene transport and boundaries: ${scene.id}`,async()=>{
 const context=sceneContext(scene);let jev=0,llm=0;
 const result=await perceiveWithJev(context,async input=>{llm++;assert.deepEqual(input,context);return{decision:{summary:'原感知模型结果',observations:(scene.expected??[]).map(text=>({text,sourceIds:[context.candidates[0].id],sense:'hearing' as const}))}};},{judge:async batch=>{jev++;return judgment(batch,scene.choices);}},config);
 assert.equal(jev,scene.choices.length?1:0);assert.equal(llm,scene.fallback?1:0);
 if(!scene.fallback){const fragments=perceptionFragments(context);assert.deepEqual(result.decision.observations.map(o=>o.text),fragments.filter((_,i)=>!['none'].includes(scene.choices[i])).map(f=>f.text));}
});
test('full source, offsets, quotations and negative conditions survive splitting',()=>{
 const ctx=sceneContext({...perceptionScenes[0],text:'他没有拿走钱包，如果下雨，就先等等。路人说：“不是我！真的。你看？”'});const p=prepareJevPerception(ctx);assert.equal(p.fragments.length,2);for(const f of p.fragments)assert.equal(ctx.candidates[0].text.slice(f.start,f.end),f.text);assert.equal((p.batch.state as any).sources[0].text,ctx.candidates[0].text);
});
test('a single uncertain or malformed answer falls back once for the whole batch',async()=>{
 const context=sceneContext({...perceptionScenes[0],text:'眼前桌上有钱包。耳边有人说话。'});
 for(const reason of ['uncertain','rewrite','low','partial','timeout']){let llm=0;const out=await perceiveWithJev(context,async()=>{llm++;return{decision:{summary:'完整旧路径',observations:[]}};},{judge:async b=>{if(reason==='timeout')throw new JevError('timeout');const result=judgment(b,['sight',reason==='low'||reason==='partial'?'hearing':reason],reason==='low'?.94:.99);if(reason==='partial')delete result.answers.fragment_1;return result;}},config);assert.equal(llm,1);assert.equal(out.decision.summary,'完整旧路径');assert.equal(out.inferenceSteps!.at(-1)!.provider,'llm');}
});
test('overflow uses untouched original path; zero calls after cancellation; shadow never adopts Jev',async()=>{
 for(const text of ['短句。'.repeat(49),'超长内容'.repeat(5000)]){let calls=0;const ctx=sceneContext({...perceptionScenes[0],text});await perceiveWithJev(ctx,async c=>{calls++;assert.equal(c.candidates[0].text,text);return{decision:{summary:'旧路径',observations:[]}};},{judge:async()=>{throw Error('must not run');}},config);assert.equal(calls,1);}
 const ctx=sceneContext(perceptionScenes[0]);let llm=0;const judge={judge:async(b:JudgmentBatch)=>judgment(b,['sight'])};
 const shadow=await perceiveWithJev(ctx,async()=>{llm++;return{decision:{summary:'shadow original',observations:[]}};},judge,{...config,mode:'shadow'});assert.equal(shadow.decision.summary,'shadow original');assert.equal(llm,1);
 await assert.rejects(perceiveWithJev(ctx,async()=>{throw Error('must not run');},{judge:async()=>{throw new JevError('cancelled');}},config,AbortSignal.abort()));
});
test('contiguous same-sense observations preserve exact original text without spending a perception LLM call',async()=>{
 const text=Array.from({length:16},(_,i)=>`眼前桌上第${i+1}本书的封面是蓝色。`).join('');
 const context=sceneContext({...perceptionScenes[0],text});let llm=0;
 const result=await perceiveWithJev(context,async()=>{llm++;throw Error('must not run');},{judge:async b=>judgment(b,Array(16).fill('sight'))},config);
 assert.equal(llm,0);assert.equal(result.decision.observations.length,1);assert.equal(result.decision.observations[0].text,text);
 assert.equal(result.inferenceSteps!.length,1);assert.equal(result.inferenceSteps![0].adopted,true);
 assert.equal(Object.keys(result.inferenceSteps![0].references!).length,16);
});
test('coalescing cannot join across hidden material, source boundaries, senses or the text bound',async()=>{
 const context=sceneContext({...perceptionScenes[0],text:'眼前门开着。隔壁卧室有一封信，角色看不到。窗边摆着盆花。耳边传来一声铃响。'});
 context.candidates.push({...context.candidates[0],id:'other-source',text:'桌上有一只杯子。'});
 const result=await perceiveWithJev(context,async()=>{throw Error('must not run');},{judge:async b=>judgment(b,['sight','none','sight','hearing','sight'])},config);
 assert.deepEqual(result.decision.observations.map(o=>o.text),['眼前门开着。','窗边摆着盆花。','耳边传来一声铃响。','桌上有一只杯子。']);
 assert.equal(result.decision.observations.at(-1)!.sourceIds[0],'other-source');
 const long=sceneContext({...perceptionScenes[0],text:'红'.repeat(2100)+'。'+'蓝'.repeat(2100)+'。'});
 const bounded=await perceiveWithJev(long,async()=>{throw Error('must not run');},{judge:async b=>judgment(b,['sight','sight'])},config);
 assert.equal(bounded.decision.observations.length,2);
});
test('provider identity and configured model are mandatory before adopting any judgment',async()=>{
 for(const wrong of [{provider:'llm' as const},{model:'another-model'}]){
  let llm=0;const result=await perceiveWithJev(sceneContext(perceptionScenes[0]),async()=>{llm++;return{decision:{summary:'原路径',observations:[]}};},{judge:async b=>({...judgment(b,['sight']),...wrong})},config);
  assert.equal(llm,1);assert.equal(result.inferenceSteps![0].reason,'invalid_response');assert.equal(result.inferenceSteps![0].adopted,false);
 }
});
test('shutdown cancellation is checked before requesting, after judgment, and after fallback',async()=>{
 const context=sceneContext(perceptionScenes[0]);let calls=0;
 await assert.rejects(perceiveWithJev(context,async()=>{calls++;throw Error('must not run');},{judge:async b=>{calls++;return judgment(b,['sight']);}},config,AbortSignal.abort()),{code:'cancelled'});
 assert.equal(calls,0);
 for(const phase of ['judgment','fallback']){
  const controller=new AbortController();let llm=0;
  await assert.rejects(perceiveWithJev(context,async()=>{llm++;controller.abort();return{decision:{summary:'未采用',observations:[]}};},{judge:async b=>{if(phase==='judgment')controller.abort();return judgment(b,[phase==='judgment'?'sight':'rewrite']);}},config,controller.signal),{code:'cancelled'});
  assert.equal(llm,phase==='judgment'?0:1);
 }
});
test('fresh source allowlist excludes private thoughts, unread user input and stale or future source text from the request',()=>{
 const context=sceneContext(perceptionScenes[0]);
 const entry=context.candidates[0];context.candidates.push(
  {...entry,id:'private',kind:'npc_thought',text:'秘密打算'},
  {...entry,id:'unread',kind:'user_message',text:'角色还未读到的消息'},
  {...entry,id:'expired',at:context.now-31*60000,text:'过期场景'},
  {...entry,id:'future',at:context.now+60000,text:'未来场景'});
 const {batch,fragments}=prepareJevPerception(context);assert.equal(fragments.length,1);
 for(const hidden of ['秘密打算','角色还未读到的消息','过期场景','未来场景'])assert.equal(JSON.stringify(batch).includes(hidden),false);
});
test('one rewrite preserves all original conditions and identities for one whole-batch fallback',async()=>{
 const context=sceneContext({...perceptionScenes[0],text:'如果明天门打开，角色才能看见院子。现在窗边的路人说：“听说他走了，我没确认。”陌生人张明想起童年，嘴上什么也没说。'});
 let llm=0;await perceiveWithJev(context,async c=>{llm++;assert.deepEqual(c,context);return{decision:{summary:'完整上下文判断',observations:[]}};},{judge:async b=>judgment(b,['none','rewrite'])},config);
 assert.equal(llm,1);
});
