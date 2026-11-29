import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel, narrativeModelTimeoutMs } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { novelEntries, characterNarrativeContext, narratorContext } from '../src/narrative-store.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider, NarratorDecision } from '../src/narrative-types.ts';
import { OpenClawError } from '../src/providers/openclaw.ts';

const MINUTE=60_000;
test('foreground narrative model deadline defaults to 120s and accepts bounded integer milliseconds',()=>{
  assert.equal(narrativeModelTimeoutMs({}),120_000);
  for (const ms of ['1000','240000','600000']) {
    assert.equal(narrativeModelTimeoutMs({SSAI_NARRATIVE_MODEL_TIMEOUT_MS:ms}),Number(ms));
  }
  for (const ms of ['0','999','600001','240000.5','2.4e5','NaN','-1000']) {
    assert.throws(()=>narrativeModelTimeoutMs({SSAI_NARRATIVE_MODEL_TIMEOUT_MS:ms}),/SSAI_NARRATIVE_MODEL_TIMEOUT_MS/);
  }
});
const quietTurn=():CharacterTurn=>({psychology:{text:'先记住刚才的经历，暂时继续眼前的事情。'},speech:[],actions:[],nextWakeMinutes:120});
const quietWorld=():NarratorDecision=>({summary:'当前没有新的外部变化。',paragraphs:[],cast:[],continuity:'环境暂时平静。',nextEventMinutes:120});
function provider(overrides:Partial<NarrativeProvider>={}):NarrativeProvider{return {
  narrate:async()=>({decision:quietWorld()}),perceive:async()=>({decision:{summary:'没有新的感知。',observations:[]}}),
  decideCharacter:async context=>validateCharacterTurn(quietTurn(),context),...overrides};}
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-narrative-runtime-'));let kernel=new Kernel(root);
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('alice');assert.equal(store.config.lifeEngine,'narrative');migrateNarrative(store,kernel.now(store));
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  store.set('next_wake_at',kernel.now(store)+120*MINUTE);store.set('next_narrative_at',kernel.now(store)+120*MINUTE);
  kernel.narrativeProviders.set('alice',provider());
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(root,{recursive:true,force:true});});
  return {root,get kernel(){return kernel;},get store(){return kernel.store('alice');},restart(p:NarrativeProvider){kernel.close();kernel=new Kernel(root);kernel.narrativeProviders.set('alice',p);}};
}
async function ticks(kernel:Kernel,count:number){for(let i=0;i<count;i++)await kernel.tickInstance('alice');}
const row=(store:any,sql:string,...args:any[])=>store.db.prepare(sql).get(...args) as any;

test('QQ inbox and the novel reference the same ordered speech after a long model item is phrased into bubbles',async t=>{
  const f=await fixture(t), id={id:'alice',channel:'qq',botId:'7654321',peerId:'7654320'};
  const config=f.store.config;
  f.store.set('config',{...config,clock:'real'});
  await f.kernel.dispatch('channel_bind',id);
  f.store.set('config',config);
  const source=['终于给我练成了','第一遍我还以为今天肯定接不上音乐，后来我把难的那段单拎出来重练了。结果我居然一次也没停，从头跳到了最后一个拍子。','现在挺开心的','回家了再给你看'];
  let calls=0;
  f.kernel.narrativeProviders.set('alice',provider({decideCharacter:async ctx=>{
    calls++;assert.equal(ctx.privateChatChannel,'qq');
    return validateCharacterTurn({...quietTurn(),speech:source.map(text=>({to:'user',text}))},ctx);
  }}));
  const incoming={...id,text:'今天过得怎么样',key:'fixture-private-bubbles',sentAt:f.kernel.now(f.store)};
  const {eventId}=await f.kernel.dispatch('channel_receive',incoming) as {eventId:string};
  await ticks(f.kernel,1);
  const read=async()=>{
    const result=await f.kernel.dispatch('inbox',{...id,after:0}) as {messages:{id:number;text:string;direction:string;ordinal:number}[]};
    return result.messages.filter(m=>m.direction==='out');
  };
  const messages=await read(),entries=novelEntries(f.store).filter(e=>e.kind==='speech'&&e.sourceEventId===eventId);
  assert.equal(messages.length,5);assert.equal(messages.map(x=>x.text).join(''),source.join(''));
  assert.deepEqual(messages.map(x=>x.ordinal),[0,1,2,3,4]);
  assert.deepEqual(entries.map(e=>[e.details?.messageId,e.text]),messages.map(m=>[m.id,m.text]));
  await f.kernel.dispatch('channel_receive',incoming);
  assert.deepEqual(await read(),messages);assert.equal(calls,1);
});

test('a physical fallback is audited before dispatch and commits only the final character decision; memory stays independent',async t=>{
  const env={
    SSAI_JEV_MODE:'off',SSAI_REFLECTION_MODE:'direct',SSAI_MODEL_ID:'glm-5',SSAI_MODEL_BASE_URL:'https://api.tokener.ai/v1',SSAI_MODEL_API_KEY_ENV:'PRIMARY_FIXTURE',
    SSAI_MODEL_CONTEXT_WINDOW:'200000',PRIMARY_FIXTURE:'test-primary',SECONDARY_FIXTURE:'test-secondary',MEMORY_FIXTURE:'test-memory',
    SSAI_FALLBACK_MODEL_ID:'glm-5.3',SSAI_FALLBACK_MODEL_BASE_URL:'https://open.bigmodel.cn/api/paas/v4',SSAI_FALLBACK_MODEL_API_KEY_ENV:'SECONDARY_FIXTURE',
    SSAI_FALLBACK_MODEL_CONTEXT_WINDOW:'1000000',SSAI_MEMORY_MODEL_ID:'deepseek-flash',SSAI_MEMORY_MODEL_BASE_URL:'https://api.tokener.ai/v1',SSAI_MEMORY_MODEL_API_KEY_ENV:'MEMORY_FIXTURE',
  };
  const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);t.after(()=>{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const f=await fixture(t);
  f.store.set('config',{...f.store.config,provider:'openclaw'});
  f.kernel.narrativeProviders.delete('alice');
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'记一下这句话。'}) as any;
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (url: string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));calls.push(body.model);
    if(body.model==='deepseek-flash'){
      assert.equal(new Headers(init.headers).get('Authorization'),'Bearer test-memory');
      return new Response(null,{status:503});
    }
    if(body.model==='glm-5')return Response.json({error:{code:'insufficient_credits'}},{status:402});
    const recorded=row(f.store,'SELECT usage FROM runs WHERE event_id=?',sent.eventId);
    assert.deepEqual(JSON.parse(recorded.usage).routeAttempts.map((a:any)=>a.status),['failed','running']);
    assert.equal(row(f.store,"SELECT count(*) n FROM actions WHERE source_event_id=?",sent.eventId).n,0);
    const turn={psychology:{text:'我想先记下来。'},speech:[{to:'user',text:'我记一下。'}],
      actions:[{kind:'tool',tool:'write_note',args:{path:'fixture.md',content:'试记。'}}],nextWakeMinutes:30};
    return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(turn)}}],usage:{prompt_tokens:240,completion_tokens:18}});
  });
  await f.kernel.tickInstance('alice');
  assert.deepEqual(calls,['glm-5','glm-5.3']);
  const finished=row(f.store,'SELECT status,usage FROM runs WHERE event_id=?',sent.eventId);
  assert.equal(finished.status,'completed');
  assert.deepEqual(JSON.parse(finished.usage).routeAttempts.map((a:any)=>a.status),['failed','completed']);
  assert.equal(row(f.store,"SELECT count(*) n FROM messages WHERE source_event_id=? AND direction='out'",sent.eventId).n,1);
  assert.equal(row(f.store,"SELECT count(*) n FROM actions WHERE source_event_id=? AND tool='write_note'",sent.eventId).n,1);
  await assert.rejects(f.kernel.memoryProvider('alice',f.store).consolidateMemory({instanceId:'alice',now:f.kernel.now(f.store),
    fromSeq:0,throughSeq:1,cutoff:0,revision:0,persona:{name:'测试',personality:[],values:[],desires:[]},evidence:[],memories:[]}));
  assert.deepEqual(calls,['glm-5','glm-5.3','deepseek-flash']);
});

test('exhausted primary and fallback failures wait for the event retry instead of repeating both routes at another depth',async t=>{
  const f=await fixture(t);let calls=0;
  const at=f.kernel.now(f.store);
  const attempts=['tokener/glm-5','zhipu/glm-5.3'].map(model=>({model,status:'failed' as const,startedAt:at,finishedAt:at,
    contextWindow:200000,maxOutputTokens:8192,errorCode:'RUN_FAILED',category:'provider_unavailable',httpStatus:503}));
  f.kernel.narrativeProviders.set('alice',provider({decideCharacter:async()=>{
    calls++;
    throw new OpenClawError('RUN_FAILED','服务暂时不可用',{category:'provider_unavailable',httpStatus:503},
      {usage:{model:'zhipu/glm-5.3',routeAttempts:attempts}});
  }}));
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'现在方便聊吗？'}) as any;
  await f.kernel.tickInstance('alice');
  assert.equal(calls,1);
  const event=row(f.store,'SELECT status,due_at FROM events WHERE id=?',sent.eventId);
  assert.equal(event.status,'pending');assert.ok(event.due_at>at);
  assert.equal(row(f.store,"SELECT count(*) n FROM messages WHERE direction='out'").n,0);
});

test('output repair retries persist across restart, ignore retired quota and only commit a valid reply once',async t=>{
  const f=await fixture(t),at=f.kernel.now(f.store);let calls=0;
  const p=provider({decideCharacter:async context=>{
    calls++;
    if(calls===1)throw new OpenClawError('INVALID_OUTPUT','A changed location requires an embodied self action describing the chosen movement',undefined,
      {usage:{model:'fixture',inputTokens:100,outputTokens:30},raw:{durationMs:15,exposedTools:0,outputBytes:200,failureKind:'contract'}});
    assert.match(context.previousError??'',/chosen movement/);
    return validateCharacterTurn({...quietTurn(),speech:[{to:'user',text:'看到了，我在。'}]},context);
  }});
  f.kernel.narrativeProviders.set('alice',p);
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'现在方便聊吗？'}) as any;
  await ticks(f.kernel,1);
  const failed=row(f.store,'SELECT * FROM events WHERE id=?',sent.eventId);
  assert.equal(failed.status,'pending');assert.equal(failed.due_at,at+1000);
  const usage=JSON.parse(row(f.store,'SELECT usage FROM runs WHERE event_id=?',sent.eventId).usage);
  assert.equal(usage.inputTokens,100);assert.equal(usage.outputTokens,30);assert.equal(usage.failure.failureKind,'contract');
  assert.equal(f.store.messages().filter(m=>m.direction==='out').length,0);
  f.restart(p);await ticks(f.kernel,1);assert.equal(calls,1,'restart must not run before the persisted retry time');
  f.store.set('config',{...f.store.config,testNow:at+1000,maxDailyCalls:1});
  await ticks(f.kernel,1);assert.equal(calls,2,'a correction still runs after the retired cap');
  assert.equal(calls,2);assert.equal(row(f.store,'SELECT status FROM events WHERE id=?',sent.eventId).status,'done');
  assert.deepEqual(f.store.messages().filter(m=>m.direction==='out').map(m=>m.text),['看到了，我在。']);
  assert.deepEqual(f.store.db.prepare('SELECT status FROM runs WHERE event_id=? ORDER BY rowid').all(sent.eventId).map((r:any)=>r.status),['failed','completed']);
  assert.equal(f.store.get('last_error'),null);
});

test('a fifth gateway credit refusal stays queued across restart and recovery commits the original message once',async t=>{
  const f=await fixture(t);
  let available=false, calls=0;
  const p=provider({decideCharacter:async context=>{
    calls++;
    assert.equal(context.previousError,undefined);
    if(!available)throw new OpenClawError('RUN_FAILED','等待额度。(category=insufficient_credits, httpStatus=402, maxOutputTokens=8192)',
      {category:'insufficient_credits',httpStatus:402});
    return validateCharacterTurn({...quietTurn(),speech:[{to:'user',text:'我看见了'}]},context);
  }});
  f.kernel.narrativeProviders.set('alice',p);
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'现在方便聊吗？'}) as any;
  f.store.db.prepare("UPDATE events SET attempts=4,error=? WHERE id=?")
    .run('历史记录。(category=request_rejected, httpStatus=402, maxOutputTokens=8192)',sent.eventId);
  await ticks(f.kernel,1);
  const queued=row(f.store,'SELECT status,due_at,attempts FROM events WHERE id=?',sent.eventId);
  assert.equal(queued.status,'pending');
  assert.equal(queued.attempts,5);
  assert.equal(queued.due_at,f.kernel.now(f.store)+32*MINUTE);
  assert.equal(f.store.messages().filter(m=>m.direction==='out').length,0);
  f.restart(p);
  await ticks(f.kernel,1);
  assert.equal(calls,1);
  available=true;
  f.store.set('config',{...f.store.config,testNow:queued.due_at});
  await ticks(f.kernel,1);
  assert.equal(row(f.store,'SELECT status FROM events WHERE id=?',sent.eventId).status,'done');
  assert.deepEqual(f.store.messages().filter(m=>m.direction==='out').map(m=>m.text),['我看见了']);
});

test('repeated output failures fall back after two short corrections instead of spinning or changing state',async t=>{
  const f=await fixture(t);let calls=0;
  f.kernel.narrativeProviders.set('alice',provider({decideCharacter:async()=>{calls++;throw new OpenClawError('INVALID_OUTPUT','Decision must be strict JSON');}}));
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'你好'}) as any;
  const before=f.store.state;
  for(const delay of [1000,5000,8*MINUTE]){
    const at=f.kernel.now(f.store);await ticks(f.kernel,1);
    assert.equal(row(f.store,'SELECT due_at FROM events WHERE id=?',sent.eventId).due_at,at+delay);
    await ticks(f.kernel,1);assert.equal(calls,[1000,5000,8*MINUTE].indexOf(delay)+1);
    f.store.set('config',{...f.store.config,testNow:at+delay});
  }
  assert.deepEqual(f.store.state,before);assert.equal(f.store.messages().filter(m=>m.direction==='out').length,0);
});

test('new externally sourced plans commit with the reply, survive restart and roll back with the novel',async t=>{
  const f=await fixture(t);const intention='明天上午聊聊新的草稿';
  const p=provider({decideCharacter:async context=>validateCharacterTurn({
    psychology:{text:'这是用户刚刚提出的新安排。',intentions:[intention],intentionLinks:[{text:intention,kind:'external_commitment',sourceIds:[`event:${context.trigger.id}`]}]},
    speech:[{to:'user',text:'好，明天上午聊。'}],actions:[],nextWakeMinutes:120,
  },context)});
  f.kernel.narrativeProviders.set('alice',p);
  const first=await f.kernel.dispatch('send',{id:'alice',text:'明天上午我们聊聊新的草稿。'}) as any;
  await ticks(f.kernel,1);
  assert.equal(row(f.store,'SELECT status FROM events WHERE id=?',first.eventId).status,'done');
  const linked=characterNarrativeContext(f.store,f.kernel.now(f.store)).intentionContext!.confirmedCommitments;
  assert.equal(linked.length,1);assert.ok(linked[0].sourceIds.includes(`event:${first.eventId}`));
  f.restart(p);
  assert.deepEqual(characterNarrativeContext(f.store,f.kernel.now(f.store)).intentionContext!.confirmedCommitments.map(item=>item.id),linked.map(item=>item.id));
  const before=f.store.get('narrative_intention_records_v1'),messageCount=f.store.messages().filter(message=>message.direction==='out').length;
  const second=await f.kernel.dispatch('send',{id:'alice',text:'新的约定：明天上午再聊另外一份草稿。'}) as any;
  f.store.db.exec("CREATE TRIGGER fail_character_novel BEFORE INSERT ON narrative_entries WHEN NEW.kind='psychology' BEGIN SELECT RAISE(ABORT,'synthetic novel failure'); END;");
  await ticks(f.kernel,1);
  assert.equal(row(f.store,'SELECT status FROM events WHERE id=?',second.eventId).status,'pending');
  assert.deepEqual(f.store.get('narrative_intention_records_v1'),before,'derived commitment cannot survive a failed turn');
  assert.equal(f.store.messages().filter(message=>message.direction==='out').length,messageCount,'reply rolls back with the commitment');
});

test('wallet scene crosses three independent models, keeps private thoughts hidden and routes NPC speech away from user',async t=>{
  const f=await fixture(t);let worlds=0,perceptions=0,characters=0;
  const p=provider({
    narrate:async context=>{
      worlds++;
      if(worlds===1)return {decision:{summary:'路人看见钱包落下，过来提醒。',cast:[{id:'npc_passerby',name:'陈路',description:'私下准备探望生病的母亲。'}],continuity:'钱包掉在路边，路人已捡起并伸手递出；角色尚未接受。',nextEventMinutes:30,
        paragraphs:[{kind:'world',text:'钱包从外套口袋滑落到路边。',knownBy:['npc_passerby'],sourceIds:[]},
          {kind:'npc_thought',actorId:'npc_passerby',text:'可别让他找不着钱包了，我还要去医院探望母亲。',knownBy:['npc_passerby'],sourceIds:[]},
          {kind:'npc_action',actorId:'npc_passerby',text:'路人轻拍他的肩，举起钱包说：“你的钱包掉了。”',knownBy:['npc_passerby'],sourceIds:[]} ]}};
      const speech=context.chapters.find(entry=>entry.kind==='speech'&&entry.details?.to==='npc_passerby')!;
      assert.ok(context.chapters.some(entry=>entry.kind==='psychology'&&entry.text.includes('半信半疑')),'author can see private psyche, but NPC must not act on it');
      return {decision:{summary:'路人回应已经听到的感谢。',actionOutcomes:(context.actionFocus??[]).map(attemptId=>({attemptId,status:'waiting' as const,paragraphIndexes:[]})),cast:[],continuity:'双方进行了简短交流。',nextEventMinutes:120,paragraphs:[{kind:'npc_action',actorId:'npc_passerby',text:'路人说：“不客气，下次装稳一点。”',knownBy:['npc_passerby'],sourceIds:[speech.id]}]}};
    },
    perceive:async context=>{
      perceptions++;assert.ok(context.candidates.every(entry=>entry.kind!=='npc_thought'));
      assert.ok(!JSON.stringify(context).includes('探望'),'perception must not receive private NPC background');
      const observed=context.candidates.find(entry=>entry.kind==='npc_action')!;
      return {decision:{summary:'听见近处路人的话。',observations:[{text:observed.text,sourceIds:[observed.id],sense:'hearing'}]}};
    },
    decideCharacter:async context=>{
      characters++;assert.equal(context.trigger.kind,'observation');assert.equal(context.world,undefined);assert.equal(context.life,undefined);
      assert.ok(!JSON.stringify(context.narrative).includes('医院'));assert.ok(context.narrative.recentExperience.every(entry=>!['world','npc_action','npc_thought'].includes(entry.kind)));
      if(characters===1){assert.ok(context.narrative.cast.some(npc=>npc.id==='npc_passerby'));
        return validateCharacterTurn({psychology:{text:'我先有些半信半疑，看到钱包才意识到可能是自己掉了，应该感谢他。',intentions:['以后确认钱包放稳']},
          speech:[{to:'npc_passerby',text:'谢谢你，差点就弄丢了。'}],actions:[{kind:'embodied',mode:'interaction',targetId:'npc_passerby',text:'伸手去接他递来的钱包。'}],nextWakeMinutes:120},context);}
      return validateCharacterTurn(quietTurn(),context);
    },
  });
  f.kernel.narrativeProviders.set('alice',p);f.store.set('next_narrative_at',f.kernel.now(f.store));
  await ticks(f.kernel,1);
  assert.equal(row(f.store,"SELECT count(*) n FROM events WHERE kind='perception' AND status='pending'").n,1);
  f.restart(p);await ticks(f.kernel,5);
  assert.equal(worlds,2);assert.equal(perceptions,2);assert.equal(characters,2);
  assert.equal(f.store.messages().length,0,'NPC conversation is never put into the real user inbox');
  const entries=novelEntries(f.store);assert.equal(entries.filter(e=>e.kind==='npc_thought').length,1);
  assert.equal(entries.filter(e=>e.kind==='speech')[0].details?.to,'npc_passerby');
  assert.equal(entries.find(e=>e.kind==='embodied')?.details?.disposition,'attempt');
  assert.deepEqual(f.store.get<any>('narrative_mind').intentions,['以后确认钱包放稳']);
  assert.equal(row(f.store,'SELECT count(*) n FROM life_experiences').n,0);
});

test('real user input reaches only character model and two proactive messages within one minute are not gated',async t=>{
  const f=await fixture(t);let calls=0;
  f.kernel.narrativeProviders.set('alice',provider({narrate:async()=>{throw Error('unnecessary narrator call');},perceive:async()=>{throw Error('unnecessary perception call');},decideCharacter:async context=>{
    calls++;return validateCharacterTurn({psychology:{text:'想把眼前的小事分成两句话说给他。'},speech:[{to:'user',text:'刚想到一件事。'},{to:'user',text:'等会儿想听听你的看法。'}],actions:[],nextWakeMinutes:120},context);}}));
  f.store.set('config',{...f.store.config,minContactMinutes:60,maxUnansweredBatches:0});
  const sent=await f.kernel.dispatch('send',{id:'alice',text:'今天过得怎么样？',key:'one'}) as any;
  await ticks(f.kernel,1);assert.equal(calls,1);
  f.store.enqueue('wake',{reason:'自己想继续说的话'},'another-thought',f.kernel.now(f.store));await ticks(f.kernel,1);
  assert.equal(f.store.messages().filter(m=>m.direction==='out').length,4);
  assert.equal(novelEntries(f.store).filter(entry=>entry.sourceEventId===sent.eventId&&entry.kind==='user_message')[0].text,'今天过得怎么样？');
  assert.equal(row(f.store,"SELECT count(*) n FROM runs WHERE purpose!='character'").n,0);
});

test('a three-minute promise is atomic with its reminder and survives restart and an exhausted model budget',async t=>{
  const f=await fixture(t),at=f.kernel.now(f.store);
  f.kernel.narrativeProviders.set('alice',provider({decideCharacter:async context=>validateCharacterTurn({psychology:{text:'这件事有明确时间，要登记提醒。'},speech:[{to:'user',text:'好，三分钟后提醒你。'}],actions:[{kind:'reminder',action:'schedule',reason:'用户担心坐过站。',deliveryText:'三分钟到了，看一下有没有到站。'}],nextWakeMinutes:120},context)}));
  await f.kernel.dispatch('send',{id:'alice',text:'3分钟后提醒我一下，我坐地铁怕坐过站。'});await ticks(f.kernel,1);
  assert.equal(row(f.store,'SELECT due_at FROM reminders').due_at,at+3*MINUTE);
  f.restart(provider());f.store.set('config',{...f.store.config,testNow:at+3*MINUTE,maxDailyCalls:0});
  await f.kernel.tickReminders();await f.kernel.tickReminders();
  const reminder=row(f.store,'SELECT * FROM reminders');assert.equal(reminder.status,'delivered');
  assert.equal(novelEntries(f.store).filter(entry=>entry.details?.reminderId===reminder.id&&entry.kind==='delivery').length,1);
  assert.equal(f.store.messages().filter(m=>m.text.includes('三分钟到了')).length,1);
});

test('tool intention is followed by real execution receipt, and only the receipt confirms success',async t=>{
  const f=await fixture(t);let calls=0;
  const p=provider({decideCharacter:async context=>{
    calls++;return validateCharacterTurn(calls===1?{psychology:{text:'想留下今天的想法，先试着写入。',intentions:['检查笔记是否写入成功']},speech:[],actions:[{kind:'tool',tool:'write_note',args:{path:'novel/test.md',content:'一个新的想法。'}}],nextWakeMinutes:120}
      :{psychology:{text:`收到 ${context.trigger.body.status} 回执，现在可以确认这个文件已写入。`,intentions:[]},speech:[{to:'user',text:'笔记写好了。'}],actions:[],nextWakeMinutes:120},context);
  }});
  f.kernel.narrativeProviders.set('alice',p);await f.kernel.dispatch('send',{id:'alice',text:'记一下今天的想法。'});await ticks(f.kernel,1);
  assert.equal(row(f.store,'SELECT status FROM actions').status,'requested');assert.equal(novelEntries(f.store).some(e=>e.kind==='tool_result'),false);
  f.restart(p);await ticks(f.kernel,1);
  assert.equal(readFileSync(join(f.store.dir,'workspace/novel/test.md'),'utf8'),'一个新的想法。');
  const actual=novelEntries(f.store).find(e=>e.kind==='tool_result')!;assert.equal(actual.author,'runtime');assert.equal(actual.details?.status,'succeeded');
  assert.equal(row(f.store,'SELECT status FROM actions').status,'succeeded');
  await ticks(f.kernel,2);assert.equal(novelEntries(f.store).filter(e=>e.kind==='tool_result').length,1);
});

test('failed perception retries after restart without repeating an already authored world event',async t=>{
  const f=await fixture(t);let worlds=0,perceive=0;
  const p=provider({narrate:async()=>{worlds++;return {decision:{...quietWorld(),paragraphs:[{kind:'world',text:'窗外下起细雨。',knownBy:[],sourceIds:[]}]}};},perceive:async context=>{
    if(++perceive===1)throw Error('temporary network error');
    return {decision:{summary:'看到窗外有雨。',observations:[{text:'窗外有细雨落下。',sense:'sight',sourceIds:[context.candidates[0].id]}]}};
  }});
  f.kernel.narrativeProviders.set('alice',p);f.store.set('next_narrative_at',f.kernel.now(f.store));await ticks(f.kernel,2);
  assert.equal(worlds,1);assert.match(f.store.get<string>('last_error')!,/network/);
  f.restart(p);await f.kernel.dispatch('retry',{id:'alice'});await ticks(f.kernel,2);
  assert.equal(worlds,1);assert.equal(perceive,2);assert.equal(novelEntries(f.store).filter(e=>e.kind==='world').length,1);
  assert.equal(novelEntries(f.store).filter(e=>e.kind==='perception').length,1);
});

test('pause invalidates in-flight narration but old daily caps do not block perception',async t=>{
  const f=await fixture(t);let release!:(value:any)=>void,entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  f.kernel.narrativeProviders.set('alice',provider({narrate:async()=>{entered();return new Promise(resolve=>{release=resolve;});}}));
  f.store.set('next_narrative_at',f.kernel.now(f.store));const running=f.kernel.tickInstance('alice');await started;
  await f.kernel.dispatch('pause',{id:'alice'});release({decision:{...quietWorld(),paragraphs:[{kind:'world',text:'不得提交的场景。',knownBy:[],sourceIds:[]}]}});await running;
  assert.equal(novelEntries(f.store).filter(e=>e.kind==='world').length,0);assert.equal(row(f.store,'SELECT status FROM runs').status,'stale');
  await f.kernel.dispatch('resume',{id:'alice'});
  f.store.set('config',{...f.store.config,maxDailyCalls:2});
  f.kernel.narrativeProviders.set('alice',provider({narrate:async()=>({decision:{...quietWorld(),paragraphs:[{kind:'world',text:'真实提交的虚构场景。',knownBy:[],sourceIds:[]}]}})}));
  await ticks(f.kernel,2);
  assert.equal(novelEntries(f.store).filter(e=>e.kind==='world').length,1);
  assert.equal(row(f.store,"SELECT status FROM events WHERE kind='perception'").status,'done');
  assert.equal(row(f.store,'SELECT count(*) n FROM runs').n,3);
});

test('memory correction preserves audit but removes old novel-derived contexts and pending scenes',async t=>{
  const f=await fixture(t);f.kernel.narrativeProviders.set('alice',provider({decideCharacter:async context=>validateCharacterTurn({psychology:{text:'他告诉我一段需要记住的事情。',focus:'讨论秘密城市',intentions:['以后再聊秘密城市'],memories:[{kind:'user_fact',key:'user.city',content:'秘密城市',confidence:1}]},speech:[],actions:[],nextWakeMinutes:120},context)}));
  await f.kernel.dispatch('send',{id:'alice',text:'我住在秘密城市。'});await ticks(f.kernel,1);
  const count=novelEntries(f.store).length;f.store.set('narrative_continuity','用户生活在秘密城市');
  f.store.enqueue('perception',{sourceIds:[]},'old-perception',f.kernel.now(f.store));
  await f.kernel.dispatch('memory_forget',{id:'alice',key:'user.city'});
  assert.equal(novelEntries(f.store).length,count,'append-only audit is retained');
  assert.ok(!JSON.stringify(characterNarrativeContext(f.store,f.kernel.now(f.store))).includes('秘密城市'));
  assert.ok(!JSON.stringify(narratorContext(f.store,f.kernel.now(f.store),'继续')).includes('秘密城市'));
  assert.equal(row(f.store,"SELECT status FROM events WHERE dedup='old-perception'").status,'superseded');
});

test('independent inner and narrator clocks cannot starve each other at second precision',async t=>{
  const f=await fixture(t),purposes:string[]=[];
  f.kernel.narrativeProviders.set('alice',provider({narrate:async()=>{purposes.push('narrator');return {decision:{...quietWorld(),nextEventMinutes:1/60}};},decideCharacter:async context=>{purposes.push('character');return validateCharacterTurn({...quietTurn(),nextWakeMinutes:1/60},context);}}));
  f.store.set('next_narrative_at',f.kernel.now(f.store));f.store.set('next_wake_at',f.kernel.now(f.store));
  for(let i=0;i<8;i++){await ticks(f.kernel,1);f.store.set('config',{...f.store.config,testNow:f.kernel.now(f.store)+2000});}
  assert.deepEqual(purposes,['narrator','character','narrator','character','narrator','character','narrator','character']);
});

test('migration preserves messages, memories, reminders and old world history, retiring failed template jobs',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-narrative-upgrade-')),kernel=new Kernel(root);
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  await kernel.init({id:'alice',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
  const store=kernel.store('alice');store.set('config',{...store.config,lifeEngine:'causal'});
  const input=await kernel.dispatch('send',{id:'alice',text:'这是一条还没处理的真实消息。'}) as any;
  store.db.prepare("INSERT INTO memories(id,kind,key,content,confidence,source_event_id,created_at) VALUES ('saved','user_fact','user.name','原来的名字',1,?,?)").run(input.eventId,kernel.now(store));
  const old=store.enqueue('world_generation',{reason:'旧任务'},'old-failed-world',kernel.now(store));store.db.prepare("UPDATE events SET status='failed' WHERE id=?").run(old.eventId);
  const before={messages:store.messages(),memories:store.memories(),events:row(store,'SELECT count(*) n FROM events').n};
  store.set('config',{...store.config,lifeEngine:'narrative'});migrateNarrative(store,kernel.now(store));migrateNarrative(store,kernel.now(store));
  assert.deepEqual(store.messages(),before.messages);assert.deepEqual(store.memories(),before.memories);assert.equal(row(store,'SELECT count(*) n FROM events').n,before.events);
  assert.equal(row(store,'SELECT status FROM events WHERE id=?',input.eventId).status,'pending');
  assert.equal(row(store,'SELECT status FROM events WHERE id=?',old.eventId).status,'superseded');
  assert.equal((await kernel.dispatch('retry',{id:'alice'} as any) as any).retried,0);
  assert.equal(novelEntries(store).filter(e=>e.kind==='user_message').length,1);
  assert.equal(row(store,'PRAGMA integrity_check').integrity_check,'ok');
});
