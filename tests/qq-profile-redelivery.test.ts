import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {Kernel} from '../src/kernel.ts';
import {OneBotError,type OneBot} from '../src/channels/onebot.ts';
import {queueQqProfileRedelivery,deliverQueuedQqProfile,qqProfileRedeliveryReceipts} from '../src/qq-profile-redelivery.ts';
import type {QqProfileReview} from '../src/qq-profile-review.ts';
import {commitRestAction,sleepSnapshot} from '../src/sleep-state.ts';

const key='qq_profile_review_v1',portrait='按自己想法画的头像';
const previous=Buffer.from('observed original'),chosen=Buffer.from('already selected jpeg');
const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex');
async function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'qq-redelivery-')),kernel=new Kernel(root);
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:'test',provider:'demo',clock:'real',personaPath:resolve('characters/linche.json')});
  const store=kernel.store('test');await kernel.dispatch('channel_bind',{id:'test',channel:'qq',botId:'222221'});
  const read=()=>store.get<QqProfileReview>(key)!;
  store.set(key,{round:2,status:'partial',updatedAt:0,attempts:3,nextAt:0,artwork:{direction:'跳舞',status:'ready'},
    intention:{nickname:{proposal:'听雨',basis:'喜欢雨'}},fields:{
      avatar:{status:'failed',reason:'想用街灯的图',value:portrait},
      nickname:{status:'deferred',reason:'喜欢这个名字',value:'听雨',retryObservedText:'旧名'},
      signature:{status:'kept',reason:'留白'},
    }});
  store.db.exec('CREATE TABLE qq_profile_artworks(round INTEGER PRIMARY KEY,intent_hash TEXT,status TEXT,image BLOB)');
  store.db.prepare('INSERT INTO qq_profile_artworks VALUES(2,?,?,?)').run(hash('跳舞'),'ready',chosen);
  const sig=new AbortController().signal;let now=Date.now(),writes=0;
  const normal:OneBot={call:async(a,p)=>{
    if(a==='get_status')return {online:true};
    if(a==='get_login_info')return {user_id:'222221'};
    assert.equal(a,'set_qq_avatar');assert.deepEqual(Buffer.from(String(p.file).slice(9),'base64'),chosen);writes++;return {};
  }};
  const run=(extra:Partial<NonNullable<Parameters<typeof deliverQueuedQqProfile>[4]>>={})=>
    deliverQueuedQqProfile(store,root,()=>now,sig,{connect:()=>normal,read:async()=>({nickname:'旧名',signature:'',avatar:previous}),...extra});
  const queue=(fields:readonly ('avatar'|'nickname')[])=>queueQqProfileRedelivery(store,fields,{expectedAvatarHash:hash(previous),now});
  return {store,read,run,queue,writes:()=>writes,setNow:(at:number)=>{now=at;}};
}

test('operator queues the saved choice once and delivery while asleep records its receipt without a new thought',async t=>{
  const f=await fixture(t);
  const p=commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'入睡'},'evening','turn',Date.now());
  const at=p.asleepAt!+30*60_000;assert.equal(sleepSnapshot(f.store,at).sleeping,true);f.setNow(at);
  f.queue(['avatar','nickname']);assert.equal(f.writes(),0);
  const nickname:NonNullable<NonNullable<Parameters<typeof deliverQueuedQqProfile>[4]>['write']>=async(_b,_id,patch,options)=>{
    assert.deepEqual(patch,{nickname:'听雨'});assert.deepEqual(options?.expected,{nickname:'旧名'});
    await options?.beforeWrite?.();assert.equal(f.read().fields.nickname?.status,'sending');
    const latest=f.read();latest.fields.signature!.note='concurrent unrelated update';f.store.set(key,latest);
    return {status:'succeeded',note:'重新读取确认'};
  };
  await f.run({write:nickname});await f.run({write:nickname});f.queue(['avatar','nickname']);await f.run({write:nickname});
  assert.equal(f.writes(),1);assert.equal(f.read().status,'completed');assert.equal(f.read().fields.signature?.note,'concurrent unrelated update');
  assert.deepEqual(qqProfileRedeliveryReceipts(f.store).map(r=>r.status),['changed','changed']);
});

test('unknown submission or restart after sending never triggers another upload',async t=>{
  const f=await fixture(t);f.queue(['avatar']);
  let attempts=0;await f.run({connect:()=>({call:async a=>{if(a==='get_status')return {online:true};if(a==='get_login_info')return {user_id:'222221'};attempts++;throw new OneBotError(false,'断开');}})});
  f.queue(['avatar']);await f.run();assert.equal(f.read().fields.avatar?.status,'unknown');assert.equal(attempts,1);assert.equal(f.writes(),0);
  const r=qqProfileRedeliveryReceipts(f.store)[0];f.store.set(r.id,{...r,status:'sending'});
  const review=f.read();review.fields.avatar!.status='sending';f.store.set(key,review);
  await f.run();assert.equal(f.read().fields.avatar?.status,'unknown');assert.equal(f.writes(),0);
});

test('pre-existing manual or externally changed avatar cancels a pending recovery',async t=>{
  const f=await fixture(t);f.queue(['avatar']);
  await f.run({read:async()=>({nickname:'旧名',signature:'',avatar:Buffer.from('a different picture')})});
  assert.equal(qqProfileRedeliveryReceipts(f.store)[0].status,'superseded');assert.equal(f.writes(),0);
  const g=await fixture(t);g.queue(['avatar']);g.store.set('qq_avatar_current',{assetId:'manual-choice'});
  await g.run();assert.equal(qqProfileRedeliveryReceipts(g.store)[0].status,'superseded');assert.equal(g.writes(),0);
});

test('a failed staging check stays queued and can submit exactly once when online',async t=>{
  const f=await fixture(t);f.queue(['avatar']);
  await f.run({connect:()=>({call:async()=>({online:true}),submitOwnAvatar:async()=>{throw new OneBotError(true,'尚未暂存');}})});
  assert.equal(qqProfileRedeliveryReceipts(f.store)[0].status,'queued');assert.equal(f.read().fields.avatar?.status,'failed');
  await f.run();assert.equal(f.writes(),0);f.setNow(Date.now()+65_000);await f.run();assert.equal(f.writes(),1);
});
