import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpOneBot, OneBotError, type OneBot } from '../src/channels/onebot.ts';
import { readOwnProfile, writeOwnProfile } from '../src/channels/qq-self-profile.ts';

const account = '10450';
function fixture() {
  const writes: {action:string; params:Record<string,unknown>}[] = [];
  const profile: Record<string,unknown> = {user_id:account, nickname:'旧名', long_nick:'旧签名'};
  const onebot: OneBot = {async call(action,params) {
    if (action === 'get_login_info') return {user_id:account, nickname:profile.nickname};
    if (action === 'get_stranger_info') {assert.deepEqual(params,{user_id:account,no_cache:true});return {...profile};}
    writes.push({action,params});
    if (action === 'set_self_longnick') profile.long_nick=params.longNick;
    else if (action === 'set_qq_profile') {profile.nickname=params.nickname;profile.long_nick=params.personal_note;}
    else throw new Error('unexpected action');
    return {};
  }};
  return {writes, profile, onebot};
}

test('reads the bound account and distinguishes empty, unavailable and mismatched profile evidence', async()=>{
  const {onebot,profile}=fixture();
  profile.long_nick='';
  const fetchAvatar=async(id:string)=>{assert.equal(id,account);return Buffer.from('image');};
  assert.deepEqual(await readOwnProfile(onebot,account,{fetchAvatar}),{nickname:'旧名',signature:'',avatar:Buffer.from('image')});
  delete profile.long_nick;
  assert.deepEqual(await readOwnProfile(onebot,account,{fetchAvatar:async()=>{throw Error();}}),{nickname:'旧名',signature:null,avatar:null});
  profile.user_id='25039';
  await assert.rejects(readOwnProfile(onebot,account,{fetchAvatar}),/不一致/);
  await assert.rejects(readOwnProfile(onebot,'25039',{fetchAvatar}),/不一致/);
});

test('self profile writes preserve fields the role kept, support explicitly clearing a signature, and verify each change', async()=>{
  const {onebot,profile,writes}=fixture();
  assert.equal((await writeOwnProfile(onebot,account,{nickname:'新名'})).status,'succeeded');
  assert.deepEqual(writes[0],{action:'set_qq_profile',params:{nickname:'新名',personal_note:'旧签名'}});
  assert.equal((await writeOwnProfile(onebot,account,{nickname:'新名'})).status,'succeeded');
  assert.equal(writes.length,1);
  assert.equal((await writeOwnProfile(onebot,account,{signature:''})).status,'succeeded');
  assert.deepEqual(writes[1],{action:'set_self_longnick',params:{longNick:''}});
  assert.equal(profile.nickname,'新名');
  assert.equal(profile.long_nick,'');
  delete profile.long_nick;
  assert.equal((await writeOwnProfile(onebot,account,{nickname:'不能清空未知资料'})).status,'failed');
  assert.equal(writes.length,2);
});

test('review state, signed-in identity and platform readback gate a verified receipt',async()=>{
  const {onebot,writes}=fixture();
  assert.equal((await writeOwnProfile(onebot,account,{nickname:'新名'},{expected:{nickname:'已过期'}})).status,'failed');
  assert.equal((await writeOwnProfile(onebot,'22222',{signature:'新签名'})).status,'failed');
  assert.equal((await writeOwnProfile(onebot,account,{nickname:'新名'},{beforeWrite(){throw Error('sleep');}})).status,'failed');
  assert.equal(writes.length,0);
  let dispatched=false;
  const lost:OneBot={async call(action,params){
    if(action==='set_self_longnick'){dispatched=true;return {};}
    if(dispatched)throw new OneBotError(true,'读回没能完成');
    return onebot.call(action,params);
  }};
  assert.equal((await writeOwnProfile(lost,account,{signature:'新签名'})).status,'unknown');
  const refused:OneBot={call:(action,params)=>action==='set_self_longnick'?Promise.resolve({result:12}):onebot.call(action,params)};
  assert.equal((await writeOwnProfile(refused,account,{signature:'新签名'})).status,'failed');
});

test('OneBot profile operations cannot select another account or submit unrelated fields',async t=>{
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  let dispatched=0;
  globalThis.fetch=async()=>{dispatched++;return Response.json({status:'ok',retcode:0,data:null});};
  const bot=new HttpOneBot({id:'fixture',version:1,instanceId:'r',botId:account,pollMs:2000,baseUrl:'http://127.0.0.1:3000'},{});
  await assert.rejects(bot.call('get_stranger_info',{user_id:'20450'}));
  await assert.rejects(bot.call('set_self_longnick',{user_id:'20450',longNick:'签名'}));
  await assert.rejects(bot.call('set_qq_profile',{nickname:'名字',sex:0}));
  assert.equal(dispatched,0);
  assert.deepEqual(await bot.call('set_self_longnick',{longNick:'签名'}),{});
});
