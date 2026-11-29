import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import sharp from 'sharp';
import {HttpOneBot,OneBotError,submitOwnQqAvatar} from '../src/channels/onebot.ts';

const cfg={version:1 as const,id:'portrait',instanceId:'sample',botId:'770001',baseUrl:'http://127.0.0.1:3000',pollMs:2000};
const jpeg=()=>sharp({create:{width:16,height:16,channels:3,background:'#336699'}}).jpeg().toBuffer();
const success=(data:unknown)=>Response.json({status:'ok',retcode:0,data});
function setup(t:TestContext,reply:(action:string,p:Record<string,string>)=>Response) {
  const original=globalThis.fetch,calls:string[]=[];
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url,init)=>{
    const action=new URL(String(url)).pathname.slice(1);calls.push(action);
    return reply(action,JSON.parse(String(init?.body)));
  };
  return {bot:new HttpOneBot(cfg,{}),calls};
}

test('stages the exact chosen image with a JPEG filename, checks the active account again, then writes once',async t=>{
  const image=await jpeg(); let staged='',claimed=false;
  const {bot,calls}=setup(t,(action,p)=>{
    if(action==='get_login_info')return success({user_id:cfg.botId});
    if(action==='download_file'){
      assert.deepEqual(Object.keys(p).sort(),['base64','name']);assert.match(p.name,/^sheh-avatar-[a-f0-9]{64}\.jpg$/);
      assert.deepEqual(Buffer.from(p.base64,'base64'),image);staged='/app/napcat/data/temp/'+p.name;
      return success({file:staged});
    }
    assert.ok(claimed);assert.deepEqual(p,{file:staged});return success(null);
  });
  await submitOwnQqAvatar(bot,cfg.botId,image,()=>{claimed=true;});
  assert.deepEqual(calls,['get_login_info','download_file','get_login_info','set_qq_avatar']);
  await assert.rejects(bot.call('download_file',{url:'https://example.com'}),/未授权/);
  await assert.rejects(bot.call('set_qq_avatar',{file:'/app/napcat/config/other'}),/只能来自/);
});

for(const scenario of ['switched','unexpected basename','traversal','outside temporary directory','expired approval','stage timeout']){
  test('does not send any public mutation on '+scenario,async t=>{
    const image=await jpeg();let logins=0,consumed=false;
    const {bot,calls}=setup(t,(action,p)=>{
      if(action==='get_login_info')return success({user_id:++logins===2 && scenario==='switched'?'888888':cfg.botId});
      assert.equal(action,'download_file');
      if(scenario==='stage timeout')throw Error();
      if(scenario==='unexpected basename')return success({file:'/app/temp/some-other-image.jpg'});
      if(scenario==='traversal')return success({file:'/app/config/../temp/'+p.name});
      return success({file:(scenario==='outside temporary directory'?'/app/config/':'/app/temp/')+p.name});
    });
    await assert.rejects(submitOwnQqAvatar(bot,cfg.botId,image,()=>{if(scenario==='expired approval')throw new Error('changed'); consumed=true;}));
    assert.equal(consumed,false);assert.ok(!calls.includes('set_qq_avatar'));
  });
}
test('explicit native image rejection is distinct from an uncertain result; neither resubmits the avatar',async t=>{
  const image=await jpeg();let outcome='failed';
  const {bot,calls}=setup(t,(action,p)=>{
    if(action==='get_login_info')return success({user_id:cfg.botId});
    if(action==='download_file')return success({file:'/app/temp/'+p.name});
    if(outcome==='failed')return Response.json({status:'failed',retcode:200,wording:'头像 ... 设置失败,文件可能不是图片格式'});
    throw new Error('disconnected');
  });
  await assert.rejects(submitOwnQqAvatar(bot,cfg.botId,image,()=>{}),e=>e instanceof OneBotError && e.definite && e.reason==='avatar_rejected_1004022');
  assert.equal(calls.filter(a=>a==='set_qq_avatar').length,1);
  outcome='unknown';
  await assert.rejects(submitOwnQqAvatar(bot,cfg.botId,image,()=>{}),e=>e instanceof OneBotError && !e.definite);
  assert.equal(calls.filter(a=>a==='set_qq_avatar').length,2);
});

test('an explicit unsupported staging action keeps the single inline submission for other OneBot bridges',async t=>{
  const bytes=await jpeg();
  const {bot,calls}=setup(t,(action,p)=>{
    if(action==='get_login_info')return success({user_id:cfg.botId});
    if(action==='download_file')return Response.json({status:'failed',retcode:1404});
    assert.equal(p.file,'base64://'+bytes.toString('base64'));return success(null);
  });
  await submitOwnQqAvatar(bot,cfg.botId,bytes,()=>{});
  assert.equal(calls.filter(action=>action==='set_qq_avatar').length,1);
});
