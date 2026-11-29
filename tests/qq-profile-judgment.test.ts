import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import sharp from 'sharp';
import {Store} from '../src/store.ts';
import {judgeQqProfile,validateQqProfileDecision} from '../src/qq-profile-judgment.ts';
import {describeQqProfilePictures} from '../src/qq-profile-vision.ts';
import {cognitionDirectory} from '../src/cognition-store.ts';

const env={SSAI_QQ_PROFILE_LOCAL_VISION:'off',SSAI_MODEL_ID:'role',SSAI_MODEL_BASE_URL:'https://characters.example/v1',SSAI_MODEL_API_KEY_ENV:'ROLE_KEY',ROLE_KEY:'fixture-role',
  SSAI_VISION_MODEL_ID:'eyes',SSAI_VISION_MODEL_BASE_URL:'https://pictures.example/v1',SSAI_VISION_MODEL_API_KEY_ENV:'EYES_KEY',EYES_KEY:'fixture-eyes'};
const reply=(value:unknown)=>Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(value)}}]});
const image=(background:string)=>sharp({create:{width:64,height:64,channels:3,background}}).png().toBuffer();

const self={name:'阿雨',personality:['大胆'],values:['自由'],communication:'简短',taste:['比起暖色，我更偏爱偏蓝的冷色。']};
const intentions={nickname:{proposal:'蓝调慢一步',basis:'偏爱偏蓝的冷色'},signature:{proposal:'再听一遍鼓点',basis:'大胆'},avatar:{proposal:'极简的蓝色剪影',basis:'偏爱偏蓝的冷色'}};
function setup(t:any){
  const dir=mkdtempSync(join(tmpdir(),'sheh-qq-profile-')),store=new Store(join(dir,'instance'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.set('config',{id:'local',clock:'test',provider:'demo'});store.set('persona',{id:'person',...self,communicationStyle:self.communication,identity:'街舞爱好者',background:'背景',desires:['挑战']});
  const core=cognitionDirectory(store);mkdirSync(core,{recursive:true});
  writeFileSync(join(core,'my-taste.md'),'---\n'+JSON.stringify({schemaVersion:1,id:'taste',title:'个人审美',scope:'preferences',summary:'审美',origin:'authored'})+'\n---\n'+self.taste[0]);
  return store;
}
const planReply=(context:{fields:string[];evidence:string[]})=>reply(Object.fromEntries(
  Object.entries(intentions).filter(([key])=>context.fields.includes(key)).map(([key,plan])=>[key,{proposal:plan.proposal,source:context.evidence.findIndex(x=>x.includes(plan.basis))+1}])));

test('the role proposes a grounded identity before seeing any profile, then compares real available alternatives', async t=>{
  const store=setup(t);
  const input={nickname:'旧昵称',signature:null,avatar:await image('red'),candidate:{title:'我的生活照',bytes:await image('blue')}};
  const calls:string[]=[];
  const fetcher:typeof fetch=async(url,init)=>{
    const body=JSON.parse(String(init?.body));
    if(body.model==='eyes'){
      calls.push('eyes');assert.equal(new URL(String(url)).hostname,'pictures.example');
      assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer fixture-eyes');
      const images=body.messages[1].content.filter((part:any)=>part.type==='image_url');
      assert.equal(images.length,2);assert.notEqual(images[0].image_url.url,images[1].image_url.url);
      assert.doesNotMatch(JSON.stringify(body),/旧昵称|阿雨|比起暖色/);
      return reply({current:'红色图案',candidate:'蓝色照片'});
    }
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer fixture-role');
    const ctx=JSON.parse(body.messages[1].content);
    if(ctx.fields){
      calls.push('plan');assert.deepEqual(ctx.fields,['avatar','nickname','signature']);
      assert.ok(ctx.self.taste.some((s:string)=>s.includes('更偏爱偏蓝的冷色')));
      assert.doesNotMatch(JSON.stringify(body),/旧昵称|红色图案|我的生活照|data:image|my-taste\.md/);
      return planReply(ctx);
    }
    calls.push('comparison');
    assert.deepEqual(ctx.current,{avatar:'红色图案',nickname:'旧昵称'});assert.equal(ctx.intention.avatar.proposal,intentions.avatar.proposal);
    assert.deepEqual(ctx.alternatives,[{title:'我的生活照',description:'蓝色照片'}]);
    return reply({avatar:{choice:2,reason:'比起大块红色，我还是想用这张蓝色的。'},
      nickname:{choice:1,reason:'慢一步听上去老被人落下，我更想用短名字。'}});
  };
  const result=await judgeQqProfile(store,input,new AbortController().signal,{env,fetcher});
  assert.deepEqual(calls,['plan','eyes','comparison']);assert.equal(result.avatar.action,'change');assert.equal(result.nickname.action,'keep');
  assert.equal(result.signature.action,'defer');assert.deepEqual(result.unseen,['signature']);assert.equal(result.intention?.avatar?.basis,self.taste[0]);
});

test('failed vision leaves pictures unseen while the role considers its nickname',async t=>{
  const store=setup(t),input={nickname:'旧昵称',signature:null,avatar:await image('red'),candidate:null};
  const result=await judgeQqProfile(store,input,new AbortController().signal,{env,fetcher:async(_url,init)=>{
    const b=JSON.parse(String(init?.body));if(b.model==='eyes')return new Response(null,{status:503});
    const c=JSON.parse(b.messages[1].content);
    if(c.fields){assert.deepEqual(c.fields,['avatar','nickname','signature']);return planReply(c);}
    assert.deepEqual(c.current,{nickname:'旧昵称'});
    return reply({nickname:{choice:'采用构想',reason:'蓝调有点音响发热的感觉，我想用这个。'}});
  }});
  assert.deepEqual(result.unseen,['avatar','signature']);assert.equal(result.nickname.action,'change');
  assert.equal(result.avatar.action,'defer');
});

test('forms the full intention while QQ fields are unreadable and reuses it without further model calls',async t=>{
  const store=setup(t), blank={nickname:null,signature:null,avatar:null,candidate:null};
  let saved:any, plans=0;
  const result=await judgeQqProfile(store,blank,new AbortController().signal,{env,fetcher:async(_url,init)=>{
    const ctx=JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    assert.deepEqual(ctx.fields,['avatar','nickname','signature']);plans++;return planReply(ctx);
  },onPlan:i=>{saved=i;}});
  assert.equal(plans,1);assert.equal(saved.signature.proposal,intentions.signature.proposal);
  assert.deepEqual(result.unseen,['avatar','nickname','signature']);
  const retry=await judgeQqProfile(store,{...blank,intention:saved},new AbortController().signal,{env,fetcher:async()=>assert.fail('no model call until something is visible')});
  assert.deepEqual(retry.intention,saved);
});

test('ungrounded retelling of a generic keep decision fails; a grounded deliberate choice may keep every field',()=>{
  const context={self,current:{avatar:'黑白小企鹅',nickname:'一枕清风客舟中',signature:''},intention:intentions,alternatives:[{title:'照片',description:'蓝色街舞剪影'}]};
  const keep={avatar:{action:'keep',reason:'小企鹅简单可爱又耐看。'},nickname:{action:'keep',reason:'有点意境，不动了。'},signature:{action:'keep',reason:'空着挺好。'}};
  assert.throws(()=>validateQqProfileDecision(keep,context),/choice/);
  const compared={avatar:{choice:1,reason:'不想让街舞先于我这个人被看见，还是企鹅吧。'},
    nickname:{choice:1,reason:'慢一步像在催我，清风的感觉更松。'},
    signature:{choice:1,reason:'还是留着跳起舞来再跟朋友聊这事。'}};
  assert.ok(Object.values(validateQqProfileDecision(compared,context)).every(c=>c.action==='keep'));
  assert.throws(()=>validateQqProfileDecision({...compared,nickname:{...compared.nickname,choice:'随便想的第三种'}},context),/choice/);
  assert.throws(()=>validateQqProfileDecision({...compared,avatar:{...compared.avatar,choice:'没看过的图片'}},context));
  const twoPhotos={...context,alternatives:[...context.alternatives,{title:'小物件',description:'雨滴'}]};
  assert.throws(()=>validateQqProfileDecision(compared,twoPhotos),/comparedWith/);
  const contrast=validateQqProfileDecision({...compared,avatar:{...compared.avatar,comparedWith:3}},twoPhotos);
  assert.equal(contrast.avatar.comparedWith,'小物件');assert.equal(contrast.signature.comparedWith,intentions.signature.proposal);
});

test('official GLM single-field choices receipt resolves to exactly the option it selected',()=>{
  const context={self,intention:{nickname:intentions.nickname},current:{nickname:'一叶孤舟看星星'},alternatives:[]};
  // The real provider returned this extra outer property on both tries.
  const answer={choice:2,reason:'过期蓝车票更像我自己——短、有点小幽默，还带着做拼贴那块蓝色票根的影子；孤舟看星星有点太飘了。'};
  const liveContext={...context,intention:{nickname:{proposal:'过期蓝车票',basis:'做拼贴时喜欢裁一块蓝色票根。'}}};
  for(const response of [{choices:{nickname:answer}},{nickname:answer},answer]){
    const decision=validateQqProfileDecision(response,liveContext);
    assert.deepEqual(decision.nickname,{action:'change',value:'过期蓝车票',reason:answer.reason,comparedWith:'一叶孤舟看星星'});
    assert.equal(decision.avatar.action,'defer');
  }
  assert.throws(()=>validateQqProfileDecision({choices:{nickname:answer},nickname:{choice:1,reason:'冲突'}},liveContext),/冲突/);
  assert.throws(()=>validateQqProfileDecision({choices:{nickname:{...answer,choice:99}}},liveContext),/choice/);
  assert.throws(()=>validateQqProfileDecision(answer,{...liveContext,current:{...liveContext.current,signature:''},intention:intentions}),/为键/);
});

test('a schema correction can repair missing evidence, but cannot reroll an already valid choice',async t=>{
  const store=setup(t),calls:string[]=[];
  const result=await judgeQqProfile(store,{nickname:'软木',signature:null,avatar:null,candidate:null},new AbortController().signal,{env,fetcher:async(_url,init)=>{
    const b=JSON.parse(String(init?.body)),c=JSON.parse(b.messages[1].content);
    if(c.fields){
      calls.push('plan');
      if(b.messages.length===2)return reply({nickname:{proposal:'蓝调慢一步',basis:'我所有衣服都是蓝的'}});
      return planReply(c);
    }
    calls.push('compare');return reply({nickname:{choice:1,reason:'比起蓝调，软木让我想起练舞室地板。'}});
  }});
  assert.deepEqual(calls,['plan','plan','compare']);assert.equal(result.nickname.action,'keep');
});

test('the two stages share one repair and unsupported comparison evidence never becomes a saved choice',async t=>{
  const store=setup(t),calls:string[]=[];
  await assert.rejects(judgeQqProfile(store,{nickname:'软木',signature:null,avatar:null,candidate:null},new AbortController().signal,{env,fetcher:async(_url,init)=>{
    const b=JSON.parse(String(init?.body)),c=JSON.parse(b.messages[1].content);
    if(c.fields){
      calls.push('plan');
      return b.messages.length===2?reply({}):planReply(c);
    }
    calls.push('compare');return reply({nickname:{choice:'不存在的备选',reason:'还行。'}});
  }}),/choice/);
  assert.deepEqual(calls,['plan','plan','compare']);
});
test('a saved proposal survives a failed comparison and retry never regenerates it',async t=>{
  const store=setup(t),input={nickname:'软木',signature:null,avatar:null,candidate:null};
  let saved:any,plans=0;
  const signal=new AbortController().signal;
  await assert.rejects(judgeQqProfile(store,input,signal,{env,onPlan:value=>{saved=value;},fetcher:async(_url,init)=>{
    const ctx=JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    if(ctx.fields){plans++;return planReply(ctx);}
    return new Response(null,{status:503});
  }}));
  assert.equal(saved.nickname.basis,self.taste[0]);
  const result=await judgeQqProfile(store,{...input,intention:saved},signal,{env,fetcher:async(_url,init)=>{
    const ctx=JSON.parse(JSON.parse(String(init?.body)).messages[1].content);assert.equal(ctx.fields,undefined);
    assert.equal(ctx.intention.nickname.proposal,intentions.nickname.proposal);
    return reply({choices:{nickname:{choice:2,reason:'这几个字也像我平时调侃自己的节拍。'}}});
  }});
  assert.equal(plans,1);assert.equal(result.nickname.action,'change');
});
test('commissioning requires a visible avatar, a faceless intention and available capacity; creation does not select an upload',async t=>{
  const store=setup(t),base={fields:['avatar'] as const,nickname:null,signature:null,avatar:await image('red'),candidate:null,
    intention:{avatar:{proposal:'蓝色逆光不露脸',basis:'大胆'}},canCreateAvatar:true};
  const responses=(allowed:boolean):typeof fetch=>async(_url,init)=>{
    const b=JSON.parse(String(init?.body));
    if(b.model==='eyes')return reply({current:'红色小船',candidate:null});
    const c=JSON.parse(b.messages[1].content);
    assert.equal(c.choices.avatar.some((x:any)=>x.action==='create'),allowed);
    return reply({avatar:{choice:allowed?'按自己的构想画一张':'保留现状',reason:'我更想先看到完整的蓝色剪影，再决定公开哪张。'}});
  };
  const sign=new AbortController().signal;
  const first=await judgeQqProfile(store,base,sign,{env,fetcher:responses(true)});
  assert.equal(first.avatar.action,'create');assert.equal('value' in first.avatar,false);
  await judgeQqProfile(store,{...base,canCreateAvatar:false},sign,{env,fetcher:responses(false)});
  await judgeQqProfile(store,{...base,intention:{avatar:{proposal:'正面微笑的头像',basis:'大胆',noFace:false}}},sign,{env,fetcher:responses(false)});
  const unread=await judgeQqProfile(store,{...base,avatar:null},sign,{env,fetcher:async()=>assert.fail('no comparison against an unseen current picture')});
  assert.equal(unread.avatar.action,'defer');
});

test('a commissioned design is compared using independently observed pixels; an identifiable face cannot be uploaded',async t=>{
  const store=setup(t),sign=new AbortController().signal,pixels=await image('blue');
  const base={fields:['avatar'] as const,nickname:null,signature:null,candidate:null,avatar:await image('red'),
    createdAvatar:{title:'我的新画',bytes:pixels},canCreateAvatar:true,intention:{avatar:{proposal:'我独立构思的不露脸图',basis:'大胆'}}};
  const simulate=(hasFace:boolean):typeof fetch=>async(_url,init)=>{
    const b=JSON.parse(String(init?.body));
    if(b.model==='eyes'){
      assert.doesNotMatch(JSON.stringify(b),/我独立构思|我的新画/);
      if(b.messages[0].content.includes('hasSubject'))return reply({hasSubject:true,hasFace,readableText:false,privateDetails:false,description:'画面是蓝底上的浅色鱼鳍'});
      return reply({current:'红色小船',candidate:null});
    }
    const ctx=JSON.parse(b.messages[1].content);
    assert.equal(ctx.choices.avatar.some((x:any)=>x.action==='create'),false);
    if(hasFace){assert.deepEqual(ctx.alternatives,[]);return reply({avatar:{choice:'暂缓',reason:'先用着原来的，之后再看。'}});}
    assert.deepEqual(ctx.alternatives,[{title:'我的新画',description:'画面是蓝底上的浅色鱼鳍'}]);
    return reply({avatar:{choice:'我的新画',reason:'这个蓝调的轻薄形状比红色的船更松弛。'}});
  };
  const reviewed=await judgeQqProfile(store,base,sign,{env,fetcher:simulate(false)});
  assert.equal(reviewed.avatar.action,'change');assert.equal(reviewed.avatar.action==='change'&&reviewed.avatar.value,'我的新画');
  const rejected=await judgeQqProfile(store,base,sign,{env,fetcher:simulate(true)});
  assert.equal(rejected.avatar.action,'defer');assert.ok(rejected.visionNote?.includes('核对'));
  const outage=await judgeQqProfile(store,base,sign,{env,fetcher:async(_url,init)=>{
    const body=JSON.parse(String(init?.body));
    assert.equal(body.model,'eyes');
    return body.messages[0].content.includes('hasSubject')?new Response(null,{status:503}):reply({current:'红色小船',candidate:null});
  }});
  assert.deepEqual(outage.unseen,['avatar']);assert.equal(outage.avatar.action,'defer');
});

test('visual route does not forward a role key to another host when no separate credential is configured',async()=>{
  let calls=0;
  const result=await describeQqProfilePictures(await image('red'),null,new AbortController().signal,{...env,SSAI_VISION_MODEL_API_KEY_ENV:''},async()=>{calls++;throw Error();});
  assert.equal(calls,0);assert.equal(result.current,null);
});
