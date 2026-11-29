import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelMediaPerceiver,normalizeQqMessage,normalizeQqInput} from '../src/channels/media.ts';
import {MediaLibrary} from '../src/media-library.ts';
import {HttpOneBot,OneBotError} from '../src/channels/onebot.ts';
const png=Buffer.from([137,80,78,71,13,10,26,10,0,0,0]);
test('configured vision stores private asset and sends only image to provider, not role history',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-media-')),original=globalThis.fetch,calls:{url:string;init?:RequestInit}[]=[];
  t.after(()=>{globalThis.fetch=original;rmSync(root,{recursive:true,force:true});});
  globalThis.fetch=async(url,init)=>{calls.push({url:String(url),init});return calls.length===1?new Response(png):Response.json({choices:[{finish_reason:'stop',message:{content:'一只猫抱着枕头。'}}]});};
  const reader=new ModelMediaPerceiver(root,{SSAI_VISION_MODEL_ID:'vision-fixture',SSAI_MODEL_BASE_URL:'https://model.example/v1',TOKENER_API_KEY:'fixture-only'});
  assert.equal(await reader.describe({type:'image',data:{url:'https://gchat.qpic.cn/fake.png'}}),'（图片可见内容：一只猫抱着枕头。）');
  assert.equal(calls.length,2);assert.equal(calls[0].init?.redirect,'error');assert.equal(calls[1].url,'https://model.example/v1/chat/completions');
  const body=JSON.parse(String(calls[1].init?.body));assert.equal(body.messages.length,1);assert.equal(body.model,'vision-fixture');assert.match(body.messages[0].content[1].image_url.url,/^data:image\/png;base64,/);assert.equal(readdirSync(join(root,'media')).length,1);
});
test('unconfigured media and non-Tencent URL never call network; animated GIF is not falsely treated as a full video',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-media-')),original=globalThis.fetch;let calls=0;t.after(()=>{globalThis.fetch=original;rmSync(root,{recursive:true,force:true});});
  globalThis.fetch=async()=>{calls++;return new Response(Buffer.from('GIF89a'));};
  await assert.rejects(()=>new ModelMediaPerceiver(root,{}).describe({type:'image',data:{url:'https://gchat.qpic.cn/fake.png'}}));assert.equal(calls,0);
  const reader=new ModelMediaPerceiver(root,{SSAI_VISION_MODEL_ID:'fixture',TOKENER_API_KEY:'fixture-only'});
  await assert.rejects(()=>reader.describe({type:'image',data:{url:'http://127.0.0.1/secret'}}));assert.equal(calls,0);
  await assert.rejects(()=>reader.describe({type:'image',data:{url:'https://gchat.qpic.cn/fake.gif'}}),/动图/);assert.equal(calls,1);
});
test('truncated vision output remains unread and is never injected as complete knowledge',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-media-')),original=globalThis.fetch;let calls=0;t.after(()=>{globalThis.fetch=original;rmSync(root,{recursive:true,force:true});});
  globalThis.fetch=async()=>++calls===1?new Response(png):Response.json({choices:[{finish_reason:'length',message:{content:'invented unfinished'}}]});
  const reader=new ModelMediaPerceiver(root,{SSAI_VISION_MODEL_ID:'fixture',TOKENER_API_KEY:'fixture-only'});
  const text=await normalizeQqMessage({message_id:'1',user_id:'123456',time:1,message:[{type:'image',data:{url:'https://gchat.qpic.cn/fake.png'}}]},reader);
  assert.match(text,/尚未读取/);assert.doesNotMatch(text,/invented/);
});
test('OneBot response distinguishes definite rejection and ambiguous transport failure without returning sensitive body',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const config={version:1 as const,id:'test',instanceId:'character',botId:'12345678',peerId:'87654321',baseUrl:'http://127.0.0.1:3000',pollMs:2000};
  const bot=new HttpOneBot(config,{});
  globalThis.fetch=async()=>Response.json({status:'failed',retcode:100,data:null,message:'private body'});
  const payload={user_id:config.peerId,message:[{type:'text',data:{text:'fixture'}}]};
  await assert.rejects(()=>bot.call('send_private_msg',payload),(e:unknown)=>e instanceof OneBotError&&!e.definite&&!e.message.includes('private'));
  globalThis.fetch=async()=>Response.json({status:'failed',retcode:1400,data:null,message:'private body'});
  await assert.rejects(()=>bot.call('send_private_msg',payload),(e:unknown)=>e instanceof OneBotError&&e.definite&&!e.message.includes('private'));
  globalThis.fetch=async()=>{throw new Error('Bearer fixture-secret');};
  await assert.rejects(()=>bot.call('send_private_msg',payload),(e:unknown)=>e instanceof OneBotError&&!e.definite&&!e.message.includes('fixture-secret'));
});

test('unconfigured vision still captures image/GIF bytes privately and returns real attachments without fake meaning',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-media-capture-')),library=new MediaLibrary(root),original=globalThis.fetch;let calls=0;
  t.after(()=>{globalThis.fetch=original;library.close();rmSync(root,{recursive:true,force:true});});
  const gif=Buffer.from('GIF89a\x01\x02\x03');globalThis.fetch=async()=>new Response(++calls===1?png:gif);
  const reader=new ModelMediaPerceiver(root,{},library),input=await normalizeQqInput({message_id:'1',user_id:'123456',time:1,message:[{type:'image',data:{url:'https://gchat.qpic.cn/fixture.png'}},{type:'mface',data:{url:'https://gchat.qpic.cn/fixture.gif'}}]},reader,{sourceKey:'qq:fixture',capturedAt:1000});
  assert.equal(calls,2);assert.equal(input.attachments.length,2);assert.match(input.text,/收到的第 1 张图片/);assert.match(input.text,/动态画面内容尚未读取/);assert.doesNotMatch(input.text,/[a-f0-9]{64}/);
  assert.deepEqual(library.readBytes(input.attachments[1].assetId),gif);assert.equal(library.get(input.attachments[1].assetId)?.understood,false);assert.equal(library.capturedFor(input.attachments[0].assetId,'qq:fixture'),true);assert.deepEqual(library.list({canRead:()=>true}),[]);
});
test('failed visual inference retains a usable attachment but never commits a truncated description',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-media-capture-')),library=new MediaLibrary(root),original=globalThis.fetch;let calls=0;
  t.after(()=>{globalThis.fetch=original;library.close();rmSync(root,{recursive:true,force:true});});
  globalThis.fetch=async()=>++calls===1?new Response(png):Response.json({choices:[{finish_reason:'length',message:{content:'not a complete image description'}}]});
  const reader=new ModelMediaPerceiver(root,{SSAI_VISION_MODEL_ID:'fixture',TOKENER_API_KEY:'fixture-only'},library),r=await reader.perceive({type:'image',data:{url:'https://gchat.qpic.cn/fixture.png'}},{sourceKey:'qq:fixture'});
  assert.ok(r.attachment);assert.match(r.text,/尚未读取/);assert.equal(library.get(r.attachment.assetId)?.understood,false);assert.equal(library.get(r.attachment.assetId)?.description,'');
});
test('invalid media address, oversize download, and excess attachments are not falsely captured',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-media-capture-')),library=new MediaLibrary(root),original=globalThis.fetch;let calls=0;
  t.after(()=>{globalThis.fetch=original;library.close();rmSync(root,{recursive:true,force:true});});
  const reader=new ModelMediaPerceiver(root,{},library);globalThis.fetch=async()=>{calls++;return new Response(png,{headers:{'content-length':String(11*1024*1024)}});};
  for(const url of ['file:///private/data','https://gchat.qpic.cn.evil.test/p.png','http://gchat.qpic.cn/p.png','https://gchat.qpic.cn:4433/p.png'])await assert.rejects(reader.perceive({type:'image',data:{url}},{}));assert.equal(calls,0);
  await assert.rejects(reader.perceive({type:'image',data:{url:'https://gchat.qpic.cn/too-large.png'}},{}),/过大/);assert.equal(calls,1);
  await assert.rejects(normalizeQqInput({message_id:'1',user_id:'123456',time:1,message:Array.from({length:9},()=>({type:'image',data:{url:'https://gchat.qpic.cn/p.png'}}))},reader),/最多接收 8/);assert.equal(calls,1);
});
test('configured audio transcription labels uncertainty and unsupported QQ voice never pretends to be transcribed',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-asr-')),original=globalThis.fetch;let calls=0;const requests:RequestInit[]=[];
  t.after(()=>{globalThis.fetch=original;rmSync(root,{recursive:true,force:true});});
  globalThis.fetch=async(_url,init)=>{requests.push(init??{});return ++calls===1?new Response(Buffer.from('OggSfixture')):Response.json({text:'我们明天见。'});};
  const reader=new ModelMediaPerceiver(root,{SSAI_ASR_MODEL_ID:'asr-fixture',TOKENER_API_KEY:'fixture-only'});
  assert.equal(await reader.describe({type:'record',data:{url:'https://gchat.qpic.cn/voice.ogg'}}),'（语音转写，可能有识别误差：我们明天见。）');
  assert.ok(requests[1].body instanceof FormData);assert.equal(requests[1].body.get('model'),'asr-fixture');
  globalThis.fetch=async()=>new Response(Buffer.from('#!SILK_V3 voice'));const text=await normalizeQqMessage({message_id:'1',user_id:'123456',time:1,message:[{type:'record',data:{url:'https://gchat.qpic.cn/voice.silk'}}]},reader);assert.match(text,/语音，内容尚未读取/);
});
