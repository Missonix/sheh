import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {Kernel} from '../src/kernel.ts';
import {channelDiagnostics} from '../src/channel-runtime.ts';
import {commitRestAction,sleepSnapshot} from '../src/sleep-state.ts';
import {migrateNarrative} from '../src/narrative-runtime.ts';
import {createForegroundProvider} from '../src/providers/foreground.ts';
import {validateGroupHistoryDecision,validateQqGroupDecision,type QqGroupContext,type QqGroupHistoryContext} from '../src/qq-group.ts';
import type {NarrativeProvider} from '../src/narrative-types.ts';
import {withInviterTopic} from '../src/qq-inviter-topic.ts';

const now=Date.parse('2026-09-23T04:00:00Z');
const bot='770001',peer='770002',member='770003',a='880001',b='880002';
const identity={channel:'qq',botId:bot,peerId:peer,id:'alice'};
const room=(id:string)=>({kind:'group',id});

test('only the first account binding schedules a profile review and diagnostics exposes its decisions',async t=>{
  const f=await fixture(t);
  const key='qq_profile_review_v1';
  assert.equal(f.store.get<{status:string}>(key)?.status,'pending');
  f.store.set(key,{status:'partial',updatedAt:now,attempts:1,internal:'private worker state',fields:{
    nickname:{status:'changed',reason:'这是我平时会用的称呼',value:'阿青',attemptKey:'hidden'},
    signature:{status:'unknown',reason:'还需要 QQ 确认',note:'结果待核对'},
  }});
  await f.kernel.dispatch('channel_bind',{...identity,groupIds:[a]});
  const review=channelDiagnostics(f.store)!.profileReview!;
  assert.equal(review.status,'partial');
  assert.equal(review.fields.nickname.value,'阿青');
  assert.doesNotMatch(JSON.stringify(review),/private worker state|attemptKey|hidden/);
  // An account created before review receipts existed stays as it was on reconnect.
  f.store.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  await f.kernel.dispatch('channel_bind',identity);
  assert.equal(channelDiagnostics(f.store)!.profileReview,undefined);
});

test('a real inviter can receive a private topic once, without group content or a new outgoing action',async t=>{
  const f=await fixture(t);
  const prefs={...identity,groupIds:[a,b],groupInviters:{[a]:peer,[b]:member}};
  await f.kernel.dispatch('channel_bind',prefs);
  const evidence=await f.send(a,member,'701','只属于这个群的原话',[bot]);
  f.groupProvider(async()=>({decision:{messages:[],curiosity:'how_people_met'}}));
  await f.kernel.tickInstance('alice');
  const receive=async(key:string)=>{const result=await f.kernel.dispatch('channel_receive',{...identity,
    sender:{id:peer,nickname:'邀请人'},sentAt:now,key,text:'你今天过得怎么样？'}) as {eventId:string};
    return {id:result.eventId,kind:'user_message' as const,body:{channel:'qq'},createdAt:now};};
  const dm=await receive('personal-first');
  const plan=withInviterTopic(f.store,dm,now,undefined);
  assert.match(plan?.wantToKnow.join('')??'',/怎么认识/);
  assert.doesNotMatch(JSON.stringify(plan),/只属于这个群|77000|88000/);
  assert.deepEqual(withInviterTopic(f.store,dm,now,undefined),plan);
  const later=await receive('personal-next');assert.equal(withInviterTopic(f.store,later,now,undefined),undefined);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM messages WHERE direction='out'").get()!.n,0);
  assert.equal(f.store.db.prepare('SELECT curiosity_id FROM qq_inviter_topic_offers').get()!.curiosity_id,evidence.eventId);
  await f.kernel.dispatch('channel_bind',{...prefs,groupInviters:{[a]:member}});
  assert.equal(withInviterTopic(f.store,dm,now,undefined),undefined);
});
async function fixture(t:any,policies:Record<string,'mentions'|'natural'>={}){
  const root=mkdtempSync(join(tmpdir(),'qq-groups-'));const kernel=new Kernel(root);
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:'alice',provider:'demo',clock:'real',personaPath:resolve('characters/linche.json'),relationshipStart:{kind:'online_partner'}});
  await kernel.dispatch('channel_bind',{...identity,groupIds:[a,b],groupReplyPolicies:policies});
  const store=kernel.store('alice');
  store.set('config',{...store.config,clock:'test',testNow:now});migrateNarrative(store,now);
  store.db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();
  store.set('next_narrative_at',now+86400000);store.set('next_wake_at',now+86400000);
  const base=kernel.narrativeProvider('alice',store);
  const groupProvider=(decideGroup:NonNullable<NarrativeProvider['decideGroup']>,observeGroupHistory?:NarrativeProvider['observeGroupHistory'])=>kernel.narrativeProviders.set('alice',{
    narrate:c=>base.narrate(c),perceive:c=>base.perceive(c),decideCharacter:c=>base.decideCharacter(c),decideGroup,observeGroupHistory});
  const send=async(group:string,sender:string,platformId:string,text:string,mentions:string[]=[],replyTo?:{messageId:string;senderId?:string})=>
    kernel.dispatch('channel_receive',{...identity,room:room(group),sender:{id:sender,card:'小溪'},platformId,mentions,replyTo,text,key:'p-'+platformId,sentAt:kernel.now(store)}) as Promise<{eventId:string;duplicate:boolean}>;
  const inbox=async(group:string)=>kernel.dispatch('inbox',{...identity,room:room(group),after:0}) as Promise<{messages:any[];cursor:number}>;
  const at=(time:number)=>store.set('config',{...store.config,testNow:time});
  return {kernel,store,send,inbox,groupProvider,at};
}

test('group decisions distinguish same-named speakers and references, without private conversations or facts from another group',async t=>{
  const f=await fixture(t,{[a]:'mentions',[b]:'mentions'});
  f.store.set('character_operator_instructions','private-instruction-canary');
  f.store.set('narrative_continuity','private-world-canary');
  await f.kernel.dispatch('channel_receive',{...identity,sender:{id:peer,nickname:'private-realname-canary'},
    sentAt:now,key:'dm-fixture',text:'private-dm-canary'});
  const dm=f.store.db.prepare("SELECT source_event_id FROM messages WHERE direction='in'").get()!;
  assert.ok(f.store.db.prepare('SELECT read_at FROM message_awareness WHERE event_id=?').get(dm.source_event_id)?.read_at);
  // The private turn stays queued. Its prompt/relationship does not participate in the group decision.
  await f.send(b,peer,'50','other-group-canary');
  await f.send(a,member,'50','我们可以先画草图。');
  const sent=await f.send(a,peer,'51','我更喜欢先写提纲。',[bot],{messageId:'50',senderId:member});
  assert.equal((await f.send(a,peer,'51','我更喜欢先写提纲。',[bot],{messageId:'50',senderId:member})).duplicate,true);
  await assert.rejects(f.send(a,member,'51','冒领原消息。'),/冲突/);
  const captured:QqGroupContext[]=[];
  f.groupProvider(async ctx=>{
    captured.push(ctx);
    if(ctx.current.text==='补充两条。')return {decision:{messages:[]}};
    return {decision:{messages:['那就先列两条？'],impression:{text:'本次讨论倾向先列提纲。',quote:'我更喜欢先写提纲'}}};
  });
  await f.kernel.tickInstance('alice');
  assert.equal(captured.length,1);
  const ctx=captured[0];assert.equal(ctx.speakerHistory.familiarAccount,true);
  assert.equal(ctx.current.name,ctx.recent[0].name);assert.notEqual(ctx.current.speaker,ctx.recent[0].speaker);
  assert.equal(ctx.current.reply?.speaker,ctx.recent[0].speaker);assert.equal(ctx.current.reply?.text,'我们可以先画草图。');
  assert.deepEqual(ctx.current.mentions,['自己']);
  assert.doesNotMatch(JSON.stringify(ctx),/private-|other-group-canary|qq-person-|网恋|77000|88000|[a-f0-9]{8}-[a-f0-9]{4}-/);
  const sentLines=(await f.inbox(a)).messages;assert.equal(sentLines.length,1);
  assert.deepEqual(sentLines[0].room,room(a));assert.equal(sentLines[0].replyTo.messageId,'51');
  assert.equal((await f.inbox(b)).messages.length,0);
  assert.equal((await f.kernel.dispatch('inbox',{id:'alice'}) as any).messages.length,1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM qq_person_impressions WHERE event_id=?').get(sent.eventId)?.n,1);
  await assert.rejects(f.kernel.dispatch('channel_delivered',{...identity,room:room(b),messageIds:[sentLines[0].id],externalId:'90'}),/不匹配/);
  for(const expected of [1,0])assert.deepEqual(await f.kernel.dispatch('channel_delivered',{...identity,room:room(a),messageIds:[sentLines[0].id],externalId:'90'}),{recorded:expected});
  f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(dm.source_event_id);
  await f.send(a,member,'52','补充两条。',[],{messageId:'90'});
  await f.kernel.tickInstance('alice');
  assert.equal(captured.length,2);assert.equal(captured[1].current.reply?.speaker,'自己');
  assert.deepEqual(captured[1].speakerHistory.impressions,[]);
});

test('ordinary burst coalesces per room and sleeps through incoming names, evidence and mentions',async t=>{
  const f=await fixture(t);const contexts:QqGroupContext[]=[];
  f.groupProvider(async ctx=>{contexts.push(ctx);return {decision:{messages:[]}};});
  for(let i=0;i<12;i++)await f.send(a,member,String(100+i),'本群讨论 '+i);
  await f.kernel.tickInstance('alice');assert.equal(contexts.length,0);
  f.at(now+16000);await f.kernel.tickInstance('alice');assert.equal(contexts.length,1);
  assert.equal(contexts[0].recent.length,11);
  await f.send(a,member,'130','再说一句。');await f.kernel.tickInstance('alice');assert.equal(contexts.length,1);
  const rest=f.store.transaction(()=>commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:120,reason:'午睡。'},'local','sleep',now+17000));
  f.at(rest.asleepAt!+35*60000);assert.equal(sleepSnapshot(f.store,f.kernel.now(f.store)).stage,'deep');
  const sleeping=await f.send(b,peer,'200','醒来才能读到。',[bot]);
  await f.kernel.tickInstance('alice');assert.equal(contexts.length,1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM qq_person_messages WHERE event_id=?').get(sleeping.eventId)?.n,0);
  f.at(rest.plannedWakeAt!+1000);
  for(let i=0;i<5&&contexts.length<2;i++)await f.kernel.tickInstance('alice');
  assert.equal(contexts.length,2);assert.equal(contexts[1].current.text,'醒来才能读到。');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM qq_person_messages WHERE event_id=?').get(sleeping.eventId)?.n,1);
});

test('removing and re-adding a room cannot commit an in-flight reply or impression from the original grant',async t=>{
  const f=await fixture(t);
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});
  f.groupProvider(async()=>{entered();await gate;return {decision:{messages:['旧授权回复。'],impression:{text:'旧印象',quote:'旧话题'}}};});
  const source=await f.send(a,peer,'401','旧话题',[bot]);
  const turn=f.kernel.tickInstance('alice');await started;
  await f.kernel.dispatch('channel_bind',{...identity,groupIds:[b]});await assert.rejects(f.inbox(a),/未启用/);
  await f.kernel.dispatch('channel_bind',{...identity,groupIds:[a,b]});release();await turn;
  assert.equal((await f.inbox(a)).messages.length,0);
  assert.equal(f.store.db.prepare('SELECT status FROM events WHERE id=?').get(source.eventId)?.status,'superseded');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM qq_person_impressions').get()?.n,0);
});

test('a first-join history batch is observed once on waking, with attributed evidence and no old replies',async t=>{
  const f=await fixture(t,{[a]:'mentions'});
  await f.kernel.dispatch('channel_bind',{...identity,groupIds:[a,b],groupReplyPolicies:{[a]:'mentions'},groupInviters:{[a]:peer}});
  const rest=f.store.transaction(()=>commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:120,reason:'小睡。'},'local','sleep',now));
  f.at(rest.asleepAt!+35*60000);
  let normal=0;
  const observed:QqGroupHistoryContext[]=[];
  f.groupProvider(async()=>{normal++;return {decision:{messages:['实时回复。']}};},async ctx=>{
    observed.push(ctx);
    return {decision:{impressions:[{line:1,quote:'我在学陶艺',text:'这位成员说自己正在学陶艺。'}],curiosity:'group_customs'}};
  });
  const rows=[
    {sender:{id:member,card:'陶友'},text:'我在学陶艺。',platformId:'600',mentions:[bot]},
    {sender:{id:peer,card:'陶友'},text:'我记下了。',platformId:'601',replyTo:{messageId:'600',senderId:member}},
    {sender:{id:bot,card:'自己'},text:'以前的发言。',platformId:'602',groupHistoryEnd:true}
  ];
  const batch=rows.map((r,i)=>({...identity,mentions:[],...r,room:room(a),key:'p-'+r.platformId,groupHistory:true,sentAt:now-86400000+i*1000}));
  const first=await f.kernel.dispatch('channel_receive',batch[0]) as {eventId:string};
  await f.kernel.dispatch('channel_receive',batch[1]);await f.kernel.dispatch('channel_receive',batch[2]);
  await f.kernel.tickInstance('alice');
  assert.equal(observed.length,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM qq_person_messages').get()?.n,0);
  f.at(rest.plannedWakeAt!+1000);
  for(let i=0;i<5&&!observed.length;i++)await f.kernel.tickInstance('alice');
  assert.equal(observed.length,1);assert.equal(normal,0);assert.equal((await f.inbox(a)).messages.length,0);
  const ctx=observed[0];assert.equal(ctx.lines.length,3);assert.equal(ctx.lines[2].speaker,'自己');
  assert.equal(ctx.lines[1].reply?.speaker,ctx.lines[0].speaker);assert.notEqual(ctx.lines[0].speaker,ctx.lines[1].speaker);assert.equal(ctx.inviter,ctx.lines[1].speaker);
  assert.ok(ctx.lines.every(line=>line.source==='入群历史'&&line.at!==ctx.now));
  assert.deepEqual({...f.store.db.prepare('SELECT event_id,text,quote FROM qq_person_impressions').get()},{event_id:first.eventId,text:'这位成员说自己正在学陶艺。',quote:'我在学陶艺'});
  assert.deepEqual({...f.store.db.prepare('SELECT group_id,inviter_id,kind FROM qq_group_curiosities').get()},{group_id:a,inviter_id:peer,kind:'group_customs'});
  assert.equal(f.store.db.prepare('SELECT min(at) at FROM qq_group_messages').get()?.at,batch[0].sentAt);
  assert.equal(f.store.db.prepare('SELECT min(read_at) at FROM qq_group_messages').get()?.at,f.kernel.now(f.store));
  for(const item of batch)assert.equal((await f.kernel.dispatch('channel_receive',item) as any).duplicate,true);
  await f.kernel.tickInstance('alice');assert.equal(observed.length,1);assert.equal(normal,0);
  for(const value of [{messages:['旧消息回信。'],impressions:[]},{impressions:[{line:2,quote:'我在学陶艺',text:'他学陶艺。'}]},
    {impressions:[{line:3,quote:'以前的发言',text:'角色说的。'}]},{impressions:[],curiosity:'原封不动带到私聊'}])
    assert.throws(()=>validateGroupHistoryDecision(value,ctx));
});

test('the backup does not receive a group prompt after its grant is removed during a failed primary call',async t=>{
  const f=await fixture(t);const models:string[]=[];
  const p=createForegroundProvider({stateRoot:'/unused',env:{SSAI_MODEL_ID:'glm-5',TOKENER_API_KEY:'fixture',
    SSAI_FALLBACK_MODEL_ID:'glm-5.3',SSAI_FALLBACK_MODEL_BASE_URL:'https://open.bigmodel.cn/api/paas/v4',
    SSAI_FALLBACK_MODEL_API_KEY_ENV:'ZHIPU_API_KEY',ZHIPU_API_KEY:'fixture-alt',SSAI_FALLBACK_MODEL_CONTEXT_WINDOW:'1000000'},
    requestCompletion:async(_url,init)=>{
      models.push(JSON.parse(String(init?.body)).model);
      await f.kernel.dispatch('channel_bind',{...identity,groupIds:[b]});
      await f.kernel.dispatch('channel_bind',{...identity,groupIds:[a,b]});
      return new Response(null,{status:503});
    }});
  f.groupProvider(ctx=>p.decideGroup!(ctx));const sent=await f.send(a,peer,'550','点名的群消息。',[bot]);
  await f.kernel.tickInstance('alice');assert.deepEqual(models,['glm-5']);
  assert.equal(f.store.db.prepare('SELECT status FROM events WHERE id=?').get(sent.eventId)?.status,'superseded');
  assert.equal((await f.inbox(a)).messages.length,0);
});

test('the dedicated group wire contract uses the foreground fallback and cannot override destination or borrow quoted evidence',async()=>{
  const ctx:QqGroupContext={self:{name:'林澈',personality:['安静'],communicationStyle:'简短'},room:'QQ群聊 1',now:'今天',
    participation:{disposition:'精力还可以。',recentActivity:'最近五分钟看到本群 1 人发了 1 条消息。'},
    recent:[],current:{speaker:'发言人1',name:'小溪',text:'我正在读这本书。',at:'今天',source:'群内实况',mentions:['自己'],reply:{speaker:'发言人2',text:'我在学琴。'}},
    speakerHistory:{aliases:[],familiarAccount:false,recentMessages:[],impressions:[]}};
  const models:string[]=[];
  const options={stateRoot:'/unused',env:{SSAI_MODEL_ID:'glm-5',TOKENER_API_KEY:'fixture',SSAI_FALLBACK_MODEL_ID:'glm-5.3',
    SSAI_FALLBACK_MODEL_BASE_URL:'https://open.bigmodel.cn/api/paas/v4',SSAI_FALLBACK_MODEL_API_KEY_ENV:'ZHIPU_API_KEY',ZHIPU_API_KEY:'other',
    SSAI_FALLBACK_MODEL_CONTEXT_WINDOW:'1000000'}, requestCompletion:async(_url:unknown,init?:RequestInit)=>{
      const body=JSON.parse(String(init?.body));models.push(body.model);
      const {self,...observed}=ctx;
      assert.ok(body.messages[0].content.startsWith(`你是${self.name}。`));
      assert.ok(!body.messages[0].content.includes(ctx.current.text));
      assert.deepEqual(JSON.parse(body.messages[1].content),observed);
      return models.length===1?new Response(null,{status:503}):Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:'{"messages":[]}'}}]});
    }};
  assert.deepEqual((await createForegroundProvider(options).decideGroup!(ctx)).decision,{messages:[]});
  assert.deepEqual(models,['glm-5','glm-5.3']);
  for(const value of [{room:'other',messages:['换个群']},{to:'private',messages:[]},{messages:[],sender:'他人'},
    {messages:['发言人2：我同意她的说法。']},
    {messages:[],impression:{text:'他学琴',quote:'我在学琴。'}}])assert.throws(()=>validateQqGroupDecision(value,ctx.current.text));
});

test('the live group request reflects current drives, energy and only recent visible conversation in its own room',async t=>{
  const f=await fixture(t,{[a]:'mentions',[b]:'mentions'});const requests:QqGroupContext[]=[];
  const p=createForegroundProvider({stateRoot:'/unused',env:{SSAI_MODEL_ID:'glm-5',TOKENER_API_KEY:'fixture'},
    requestCompletion:async(_url,init)=>{
      const prompt=JSON.parse(String(init?.body)).messages[1].content;
      assert.doesNotMatch(prompt,/private-thought-canary|other-room-canary/);
      requests.push(JSON.parse(prompt));
      return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:'{"messages":[]}'}}]});
    }});
  f.groupProvider(ctx=>p.decideGroup!(ctx));
  const configure=(level:number,at:number)=>{
    f.at(at);
    f.store.set('narrative_mind',{...f.store.get<Record<string,unknown>>('narrative_mind'),focus:'private-thought-canary',drives:{curiosity:level,shareDesire:level,socialNeed:level}});
    const state=f.store.state;f.store.set('state',{...state,updatedAt:at,emotion:{...state.emotion,energy:level}});
  };
  configure(.1,now);await f.send(a,member,'820','看看这个。',[bot]);await f.kernel.tickInstance('alice');
  configure(.9,now+6*60_000);
  await f.send(b,'770009','820','other-room-canary');
  await f.kernel.dispatch('channel_receive',{...identity,room:room(a),sender:{id:'770010'},mentions:[],key:'historical-only',
    text:'刚入群时能翻到的记录。',platformId:'821',groupHistory:true,sentAt:now+6*60_000});
  await f.send(a,peer,'822','想一起挑颜色吗？');f.at(now+6*60_000+5000);
  await f.send(a,member,'823','我们可以先挑两种。');f.at(now+6*60_000+10000);
  await f.send(a,peer,'824','你觉得呢？',[bot]);await f.kernel.tickInstance('alice');
  assert.equal(requests.length,2);
  assert.match(requests[0].participation.disposition,/没什么想追问的，更想听别人说，精力不太够/);
  assert.match(requests[1].participation.disposition,/很想弄明白.*挺想和人分享.*精力充足/);
  assert.equal(requests[0].participation.recentActivity,'最近五分钟看到本群 1 人发了 1 条消息。');
  assert.match(requests[1].participation.recentActivity,/2 人发了 3 条.*换过 2 次/);
});
