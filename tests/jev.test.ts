import test from 'node:test';
import assert from 'node:assert/strict';
import {JevClient,JevError,jevConfig,validateJudgmentAnswers,type JudgmentBatch} from '../src/jev.ts';
const batch:JudgmentBatch={state:{text:'中文'},questions:{q:{type:'choice',instructions:'选择',criteria:{yes:'是',no:'否'}}}};
const answer={type:'choice',choice:'yes',confidence:.99,probabilities:{yes:.99,no:.01}};
const payload=()=>({model:'jev-1.13.0',answers:{q:answer},usage:{input_tokens:10,output_tokens:2}});
const code=(expected:string)=>(e:any)=>e instanceof JevError&&e.code===expected;
test('Jev posts one bounded batch with pinned model and strict complete answers',async()=>{
 let calls=0;const client=new JevClient({apiKey:'fixture',fetch:async(url,options)=>{calls++;assert.equal(url,'https://api.typesafe.ai/v1/systemone');assert.equal(options?.redirect,'error');assert.equal(JSON.parse(String(options?.body)).model,'jev-1.13.0');assert.equal((options?.headers as any).Authorization,'Bearer fixture');return Response.json(payload());}});
 const result=await client.judge(batch);assert.equal(calls,1);assert.equal(result.provider,'jev');assert.equal(result.answers.q.choice,'yes');assert.equal(jevConfig({SSAI_JEV_MODEL:'unvalidated-model'}).model,'jev-1.13.0');
});
test('malformed, partial, invented and conflicting probability answers fail closed',()=>{
 for(const answers of [{},{q:answer,extra:answer},{q:{...answer,choice:'invented'}},{q:{...answer,confidence:NaN}},{q:{...answer,probabilities:{yes:.1,no:.9}}},{q:{...answer,probabilities:{yes:.99}}}])assert.throws(()=>validateJudgmentAnswers(answers,batch),code('invalid_response'));
});
test('timeout covers response body, cancels request and never retries',async()=>{
 let calls=0,signal:AbortSignal|undefined;const client=new JevClient({apiKey:'fixture',fetch:async(_url,opts)=>{calls++;signal=opts?.signal as AbortSignal;return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{'));}}));}});
 await assert.rejects(client.judge(batch,{timeoutMs:20}),code('timeout'));assert.equal(calls,1);assert.equal(signal?.aborted,true);
});
test('three failures open a 60s circuit and only one half-open probe runs',async()=>{
 let now=100,calls=0,release:()=>void=()=>{};const client=new JevClient({apiKey:'fixture',now:()=>now,fetch:async()=>{calls++;if(calls<=3)return new Response('',{status:503});await new Promise<void>(r=>release=r);return Response.json(payload());}});
 for(let i=0;i<3;i++)await assert.rejects(client.judge(batch),code('service'));
 await assert.rejects(client.judge(batch),code('circuit_open'));assert.equal(calls,3);now+=60001;
 const probe=client.judge(batch);await assert.rejects(client.judge(batch),code('circuit_open'));release();await probe;assert.equal(client.status().blockedUntil,null);
});
test('authentication pauses five minutes; rate limit honors retry-after; errors contain no upstream secrets',async()=>{
 let now=10,calls=0;const client=new JevClient({apiKey:'never-echo',now:()=>now,fetch:async()=>{calls++;return new Response('never-echo upstream details',{status:401});}});
 await assert.rejects(client.judge(batch),e=>code('auth')(e)&&!String(e).includes('never-echo'));now+=299999;await assert.rejects(client.judge(batch),code('circuit_open'));assert.equal(calls,1);
 const limited=new JevClient({apiKey:'fixture',now:()=>now,fetch:async()=>new Response('',{status:429,headers:{'retry-after':'2'}})});
 await assert.rejects(limited.judge(batch),code('rate_limit'));assert.equal(limited.status().blockedUntil,now+2000);
});
test('low confidence is a successful transport response and never trips circuit',async()=>{
 const client=new JevClient({apiKey:'fixture',fetch:async()=>Response.json({...payload(),answers:{q:{...answer,confidence:.3}}})});for(let i=0;i<4;i++)await client.judge(batch);assert.equal(client.status().failures,0);
});
test('shutdown aborts ongoing request, missing credentials make no request, oversized input is not sent',async()=>{
 let calls=0;const pending=new JevClient({apiKey:'fixture',fetch:async()=>{calls++;return new Promise(()=>{});}});const work=pending.judge(batch);pending.close();await assert.rejects(work,code('cancelled'));assert.equal(calls,1);
 const empty=new JevClient({apiKey:'',fetch:async()=>{throw Error('must not run');}});await assert.rejects(empty.judge(batch),code('not_configured'));
 const full=new JevClient({apiKey:'fixture',fetch:async()=>{throw Error('must not run');}});await assert.rejects(full.judge({...batch,state:'字'.repeat(20000)}),code('request_limit'));
});
test('an older successful request cannot reopen a circuit after a concurrent authentication failure',async()=>{
 let release!:()=>void,calls=0;const client=new JevClient({apiKey:'fixture',now:()=>100,fetch:async()=>{if(++calls===1){await new Promise<void>(r=>release=r);return Response.json(payload());}return new Response('',{status:401});}});
 const older=client.judge(batch);await assert.rejects(client.judge(batch),code('auth'));release();await older;assert.equal(client.status().blockedUntil,300100);await assert.rejects(client.judge(batch),code('circuit_open'));
});
test('local setup preserves other providers, replaces only Jev keys and cannot enable before verification',async()=>{
 const {updateJevEnvironment}=await import('../scripts/configure-jev.ts');const existing="TOKENER_API_KEY='fixture-other-provider'\nSSAI_MEMORY_MODEL_ID=claude-sonnet-5\nSSAI_JEV_MODE=prefer\nTYPESAFE_API_KEY=old_fixture_only\n";
 const output=updateJevEnvironment(existing,'fixture_new_local_key');assert.ok(output.includes("TOKENER_API_KEY='fixture-other-provider'"));assert.match(output,/SSAI_MEMORY_MODEL_ID=claude-sonnet-5/);assert.match(output,/SSAI_JEV_MODE=off/);assert.equal(output.match(/TYPESAFE_API_KEY=/g)?.length,1);assert.throws(()=>updateJevEnvironment(existing,'bad\nkey'));
});
