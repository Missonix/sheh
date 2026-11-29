import test from 'node:test';
import assert from 'node:assert/strict';
import {collectTokenerStream} from '../src/providers/tokener-stream.ts';
import {parseCharacterCompletion} from '../src/providers/openclaw.ts';

const frame=(delta:object,finish_reason:string|null=null)=>({choices:[{index:0,delta,finish_reason}]});
function stream(events:(string|object)[]) {
  const wire=events.map(event=>'data: '+(typeof event==='string'?event:JSON.stringify(event))+'\r\n\r\n').join('');
  const bytes=new TextEncoder().encode(wire);
  return new Response(new ReadableStream({start(controller){
    for(let pos=0;pos<bytes.length;pos+=3)controller.enqueue(bytes.slice(pos,pos+3));
    controller.close();
  }}),{headers:{'Content-Type':'text/event-stream'}});
}
test('stream collects one complete UTF-8 assistant turn and the usage after finish',async()=>{
  const response=await collectTokenerStream(stream([frame({role:'assistant',reasoning_content:'PRIVATE_REASONING'}),
    frame({content:'我记得'}),frame({content:'是周五'},'stop'),{usage:{prompt_tokens:23,completion_tokens:8}},'[DONE]']));
  const body=await response.json();
  assert.doesNotMatch(JSON.stringify(body),/PRIVATE_REASONING/);
  const accepted=parseCharacterCompletion(body,'fixture',1);
  assert.equal(accepted.text,'我记得是周五');assert.equal(accepted.usage.inputTokens,23);
});
test('stream preserves output limits and fails closed on truncation, native calls and ambiguous choices',async()=>{
  const partial=await collectTokenerStream(stream([frame({role:'assistant',content:'{'},'length'),'[DONE]']));
  const body=await partial.json();
  assert.throws(()=>parseCharacterCompletion(body,'fixture',1),{code:'INCOMPLETE_RUN'});
  await assert.rejects(collectTokenerStream(stream([frame({content:'text'},'stop')])));
  await assert.rejects(collectTokenerStream(stream([frame({tool_calls:[{}]},'stop'),'[DONE]'])));
  await assert.rejects(collectTokenerStream(stream([{choices:[{index:0},{index:1}]}])));
});
