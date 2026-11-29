import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Kernel} from '../src/kernel.ts';
import {reviewQqProfile,type QqProfileReview} from '../src/qq-profile-review.ts';
import type {OneBot} from '../src/channels/onebot.ts';
import type {QqProfileDecision} from '../src/qq-profile-judgment.ts';

const key='qq_profile_review_v1';
const unchanged={action:'keep',reason:'我喜欢留白。'} as const;
const change={action:'change',reason:'这个叫法更自在。',value:'小树'} as const;
const source={nickname:'以前的昵称',signature:'',avatar:Buffer.from('old')};
async function setup(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'sheh-qq-review-')),kernel=new Kernel(root);
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:'tester',provider:'demo',clock:'real',personaPath:resolve('characters/linche.json')});
  const store=kernel.store('tester');
  await kernel.dispatch('channel_bind',{id:'tester',channel:'qq',botId:'330001'});
  const onebot:OneBot={call:async name=>{assert.equal(name,'get_login_info');return {user_id:'330001'};}};
  const base={connect:()=>onebot,read:async()=>source,candidate:async()=>({title:'生活照',bytes:Buffer.from('portrait')})};
  const run=(extra:Partial<NonNullable<Parameters<typeof reviewQqProfile>[4]>>)=>reviewQqProfile(store,root,Date.now,new AbortController().signal,{...base,...extra});
  const state=()=>store.get<QqProfileReview>(key)!;
  return {store,run,state};
}

test('first account review preserves preferred fields, confirms the selected edit and runs once',async t=>{
  const {run,state,store}=await setup(t);
  let judgments=0,writes=0;
  const judge=async():Promise<QqProfileDecision>=>{judgments++;return {avatar:unchanged,signature:unchanged,nickname:change};};
  const write:NonNullable<NonNullable<Parameters<typeof reviewQqProfile>[4]>['write']>=async (_bot,_id,patch,options)=>{
    assert.deepEqual(options?.expected,{nickname:source.nickname});assert.deepEqual(patch,{nickname:change.value});
    await options!.beforeWrite!();assert.equal(state().fields.nickname?.status,'sending');
    writes++;return {status:'succeeded',note:'已回读'};
  };
  await run({judge,write});await run({judge,write});
  assert.deepEqual([judgments,writes,state().status,state().fields.nickname?.status,state().fields.avatar?.status],[1,1,'completed','changed','kept']);
  const visits=store.db.prepare("SELECT body FROM narrative_entries WHERE id LIKE 'qq-profile-%'").all();
  assert.equal(visits.length,1);
  const visit=JSON.parse(String(visits[0].body));assert.equal(visit.kind,'embodied');assert.match(visit.text,/小树/);
});

test('on restart an unconfirmed public write is never submitted again; unseen avatar waits for actual evidence',async t=>{
  const {run,state,store}=await setup(t), saved=state();
  saved.fields.nickname={status:'sending',reason:'喜欢新称呼',value:'小树'};store.set(key,saved);
  const judge=async(_store:unknown,input:{fields?:readonly string[]})=>{
    assert.deepEqual(input.fields,['signature','avatar']);
    return {avatar:change,signature:unchanged,nickname:change};
  };
  await run({judge,read:async()=>({...source,avatar:null}),write:async()=>assert.fail('no public writes')});
  assert.equal(state().fields.nickname?.status,'unknown');
  assert.equal(state().fields.avatar?.status,'deferred');
  assert.equal(state().fields.signature?.status,'kept');
  assert.ok(state().nextAt>Date.now());
});

test('pausing while the role is thinking blocks its proposed public edits',async t=>{
  const {run,state,store}=await setup(t);
  await run({judge:async()=>{store.set('config',{...store.config,paused:true});return {avatar:change,signature:change,nickname:change};},
    write:async()=>assert.fail('no public writes')});
  assert.deepEqual(state().fields,{});
});

test('choosing to wait for a different picture does not repeatedly ask the model',async t=>{
  const {run,state}=await setup(t);
  await run({judge:async()=>({avatar:{action:'defer',reason:'我想等自己下次拍张风景照'},nickname:unchanged,signature:unchanged,unseen:[]})});
  assert.equal(state().fields.avatar?.settled,true);
  await run({judge:async()=>assert.fail('the preference was already expressed')});
  assert.equal(state().attempts,1);
});

test('a fresh considered preference can keep all three fields as one thought without replaying a public edit',async t=>{
  const {run,state,store}=await setup(t);
  const judge=async()=>({avatar:unchanged,signature:unchanged,nickname:unchanged});
  await run({judge,write:async()=>assert.fail('no changes chosen')});
  store.set(key,{status:'pending',attempts:0,nextAt:0,updatedAt:0,fields:{},round:2});
  await run({judge,write:async()=>assert.fail('no changes chosen')});
  const rows=store.db.prepare("SELECT body FROM narrative_entries WHERE id LIKE 'qq-profile-visit-%'").all();
  assert.deepEqual(rows.map(row=>JSON.parse(String(row.body)).kind),['psychology','psychology']);
  assert.equal(state().status,'completed');
});

test('the picture selected after visual comparison is exactly the picture submitted',async t=>{
  const {run,state}=await setup(t);
  let sent='';
  const title='相片局部 B',bytes=Buffer.from('verified crop');
  const bot:OneBot={call:async(name,args)=>{
    if(name==='get_login_info')return {user_id:'330001'};
    assert.equal(name,'set_qq_avatar');sent=String(args.file);return {};
  }};
  await run({connect:()=>bot,candidate:async()=>({title:'我的生活照',bytes:Buffer.from('original'),details:[{title,bytes}]}),
    judge:async()=>({nickname:unchanged,signature:unchanged,avatar:{action:'change',value:title,reason:'我想用里面那束光。'}})});
  assert.equal(sent,'base64://'+bytes.toString('base64'));assert.equal(state().fields.avatar?.value,title);
});

test('a failed comparison retains the independently chosen proposal for the next attempt',async t=>{
  const {run,state,store}=await setup(t);
  const idea={nickname:{proposal:'小树',basis:'喜欢树'}};
  await run({judge:async(_s,_input,_signal,options)=>{
    await options?.onPlan?.(idea);
    throw new Error('comparison interrupted');
  }});
  assert.deepEqual(state().intention,idea);
  assert.deepEqual(state().fields,{});
  store.set(key,{...state(),nextAt:0});
  await run({judge:async(_s,input)=>{
    assert.deepEqual(input.intention,idea);
    return {avatar:unchanged,signature:unchanged,nickname:unchanged,intention:idea};
  }});
  assert.equal(state().status,'completed');
});

test('retrying a preflight failure uses the same chosen nickname while the observed name is unchanged',async t=>{
  const {run,state,store}=await setup(t);
  const judge=async()=>({avatar:unchanged,signature:unchanged,nickname:change});
  await run({judge,write:async()=>({status:'failed',note:'暂时无法核对原签名'})});
  assert.equal(state().fields.nickname?.retryObservedText,source.nickname);
  store.set(key,{...state(),nextAt:0});
  await run({judge:async()=>assert.fail('the comparison is already saved'),
    write:async(_bot,_id,patch,options)=>{
      assert.equal(patch.nickname,change.value);
      await options!.beforeWrite!();
      return {status:'succeeded',note:'已核对'};
    }});
  assert.equal(state().fields.nickname?.status,'changed');
});

test('a late confirmed write is audited but does not restore a discarded character context',async t=>{
  const {run,state,store}=await setup(t);
  await run({judge:async()=>({avatar:unchanged,signature:unchanged,nickname:change}),
    write:async (_bot,_id,_patch,options)=>{
      await options!.beforeWrite!();
      store.set('narrative_context_cutoff',Date.now());
      return {status:'succeeded',note:'已重新读取'};
    }});
  assert.equal(state().fields.nickname?.status,'changed');
  assert.equal(store.db.prepare("SELECT count(*) n FROM narrative_entries WHERE id LIKE 'qq-profile-%'").get()!.n,0);
});

test('commissioning a candidate does not upload it; a later viewing can choose the actual cached bytes',async t=>{
  const {run,state,store}=await setup(t);
  const image={title:'按自己想法画的头像',bytes:Buffer.from('actual drawing')};
  const idea={avatar:{proposal:'不露脸的舞姿剪影',basis:'跳舞'}};
  let made=false,observed=false,posted=0;
  const bot:OneBot={call:async(name,params)=>{
    if(name==='get_login_info')return {user_id:'330001'};
    assert.equal(name,'set_qq_avatar');assert.ok(observed);posted++;
    assert.equal(params.file,'base64://'+image.bytes.toString('base64'));return {};
  }};
  const deps={connect:()=>bot,artworkConfigured:true,artwork:async()=>{
    made=true;return {status:'ready' as const,image,note:'候选图已保存'};
  }};
  await run({...deps,judge:async(_s,input)=>{
    assert.equal(input.canCreateAvatar,true);
    return {nickname:unchanged,signature:unchanged,avatar:{action:'create',reason:'我想先看看自己的设计'},intention:idea};
  }});
  assert.ok(made);assert.equal(posted,0);assert.equal(state().artwork?.status,'ready');assert.equal(state().fields.avatar?.status,'deferred');
  await run({...deps,judge:async(_s,input)=>{
    assert.deepEqual(input.createdAvatar?.bytes,image.bytes);
    assert.equal(input.canCreateAvatar,false);observed=true;
    return {nickname:unchanged,signature:unchanged,avatar:{action:'change',value:image.title,reason:'画里的剪影是我想用的'},intention:idea};
  }});
  assert.equal(posted,1);assert.equal(state().fields.avatar?.status,'changed');
  const visits=store.db.prepare("SELECT body FROM narrative_entries WHERE id LIKE 'qq-profile-visit-%' ORDER BY seq").all();
  assert.equal(visits.length,2);assert.doesNotMatch(String(visits[0].body),/把头像换成/);
});
