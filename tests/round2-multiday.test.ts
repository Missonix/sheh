import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { validateCharacterTurn } from '../src/character-narrative.ts';
import { experienceThreadsContext } from '../src/experience-threads.ts';
import { pendingEmbodiedActions,embodiedActionRecord } from '../src/action-outcomes.ts';
import { behaviorContinuityContext } from '../src/behavior-continuity.ts';
import { messageIsRead,messageAwareness } from '../src/message-awareness.ts';
import { sleepSnapshot } from '../src/sleep-state.ts';
import { phoneAttentionContext } from '../src/focus-state.ts';
import type { CharacterContext,CharacterTurn,NarrativeProvider,NarratorDecision } from '../src/narrative-types.ts';

// Runtime contract tests, not an LLM naturalness evaluation. All people, messages,
// times, providers and stores are synthetic; no network or live instance is used.
const DAY=86_400_000,MINUTE=60_000,BASE=Date.parse('2026-09-23T02:00:00Z');
const quiet=():CharacterTurn=>({psychology:{text:'继续眼前的生活，已经发生的事按原来的时间记着。'},speech:[],actions:[],nextWakeMinutes:720,conversation:{next:'finish'}});
const calm=():NarratorDecision=>({summary:'现在没有新的外界变化。',paragraphs:[],cast:[],continuity:'当前环境平静，旧记录不能算刚发生。',nextEventMinutes:1440});
const profiles=[
  {id:'xiaoqing',name:'小青',identity:'一名住在南岸的编辑。',personality:['习惯先问清楚','说话克制'],activity:'校对散文'},
  {id:'aqiao',name:'阿乔',identity:'一名住在北街的手工艺爱好者。',personality:['愿意重试','重视实际结果'],activity:'寻找店铺号码'},
  {id:'muxi',name:'木西',identity:'一名住在河边的自由插画师。',personality:['工作时专注','认真对待答应的事'],activity:'调整画面颜色'},
  {id:'shenhe',name:'深禾',identity:'一名住在山城的音乐爱好者。',personality:['保留自己的判断','愿意从经历中学习'],activity:'整理演出感受'},
];
async function fixture(t:any,index:number){
  const profile=profiles[index]!,dir=mkdtempSync(join(tmpdir(),`ssai-seven-days-${profile.id}-`)),personaPath=join(dir,'persona.json');
  const {activity,...personaProfile}=profile;
  writeFileSync(personaPath,JSON.stringify({...personaProfile,version:1,background:'过着普通生活，有自己的安排。',values:['尊重他人','保留独立判断'],desires:['把喜欢的事持续做好'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:8},initialEmotion:{valence:.1,arousal:.3,energy:.8},initialGoals:[]}));
  let kernel=new Kernel(join(dir,'instances')),day=0,script:(context:CharacterContext)=>CharacterTurn=()=>quiet();
  await kernel.init({id:profile.id,personaPath,provider:'demo',clock:'test'});
  let world:(context:Parameters<NarrativeProvider['narrate']>[0])=>NarratorDecision=()=>calm();
  const provider:NarrativeProvider={
    decideCharacter:async context=>validateCharacterTurn(script(context),context),
    narrate:async context=>({decision:world(context)}),
    perceive:async context=>({decision:{summary:'只观察眼前能实际看到的内容。',observations:context.candidates.map(entry=>({text:entry.text,sourceIds:[entry.id],sense:'sight' as const}))}}),
  };
  const initial=kernel.store(profile.id);initial.set('config',{...initial.config,testNow:BASE});migrateNarrative(initial,BASE);
  initial.db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();initial.set('next_wake_at',BASE+DAY);initial.set('next_narrative_at',BASE+DAY);
  kernel.narrativeProviders.set(profile.id,provider);
  t.after(()=>{if(!kernel.closed)kernel.close();rmSync(dir,{recursive:true,force:true});});
  return {profile,get kernel(){return kernel;},get store(){return kernel.store(profile.id);},get day(){return day;},
    now(){return kernel.now(kernel.store(profile.id));},time(at:number){const s=kernel.store(profile.id);s.set('config',{...s.config,testNow:at});},
    nextDay(next:number){day=next;const s=kernel.store(profile.id);s.set('config',{...s.config,testNow:BASE+next*DAY});},
    script(next:typeof script){script=next;},world(next:typeof world){world=next;},
    async send(text:string){return await kernel.dispatch('send',{id:profile.id,text}) as {eventId:string};},
    wake(reason:string){const s=kernel.store(profile.id);return s.enqueue('wake',{reason},`fixture:${reason}:${kernel.now(s)}`,kernel.now(s));},
    async ticks(count=5){for(let i=0;i<count;i++)await kernel.tickInstance(profile.id);const s=kernel.store(profile.id);assert.equal(s.get('last_error')??null,null,String(s.get('last_error')));
      const failed=s.db.prepare("SELECT error FROM runs WHERE status='failed'").all();assert.deepEqual(failed,[],'scripted runtime calls must commit without hidden retry failures');},
    restart(){kernel.close();kernel=new Kernel(join(dir,'instances'));kernel.narrativeProviders.set(profile.id,provider);},
  };
}
const inputText=(context:CharacterContext)=>String(context.trigger.body.text??'');
const currentThread=(f:Awaited<ReturnType<typeof fixture>>,kind:'concern'|'activity')=>experienceThreadsContext(f.store,'',f.now(),{includeClosed:true}).entries.find(item=>item.kind===kind);

test('seven simulated days: 小青 keeps a concern across silence, clarification, resolution and reopening',async t=>{
  const f=await fixture(t,0),texts=['你这段文字完全没抓住意思。','我不是否定内容，是觉得第二段的转折太快。','我们把第二段讨论清楚了，这个误会到这里。','又发现第三段有相同的问题，想继续谈。'];
  const statuses=['waiting','explained','resolved','reopened'] as const;
  f.script(context=>{
    if(context.trigger.kind==='notification')return {...quiet(),actions:[{kind:'tool',tool:'read_messages',args:{}}]};
    const index=texts.indexOf(inputText(context));if(index<0)return quiet();
    return {...quiet(),psychology:{text:'我只根据这次真正听到的话调整对问题的理解。',threads:[{kind:'concern',topic:'这篇散文的评价分歧',relatedSubject:'用户',status:statuses[index]!,
      why:['还没问清楚指哪里，先保留问题。','对方解释了具体指向，误会变小，但仍想讨论细节。','这次明确沟通结束，我选择放下。','原来的议题出现新反馈，需要重新展开。'][index]!,
      evidence:[{text:texts[index]!,source:'user'}]}]},speech:[{to:'user',text:['我想知道你具体指哪一段。','明白了，是转折的问题。','好，这件事我们说清楚了。','那就看看第三段这一次的具体问题。'][index]!}]};
  });
  const messages=[];
  for(let day=0;day<7;day++){
    f.nextDay(day);if(day===0||day===2||day===3||day===4){messages.push(await f.send(texts[{0:0,2:1,3:2,4:3}[day]!]!));}else f.wake('保持原来的未完事项');
    await f.ticks();assert.equal(currentThread(f,'concern')!.status,day<2?'waiting':day===2?'explained':day===3?'resolved':'reopened');
    if(day===1||day===4)f.restart();
  }
  assert.equal(f.store.messages().filter(message=>message.direction==='in').length,4);
  assert.ok(messages.every(item=>messageIsRead(f.store,item.eventId)));
  assert.equal(Number(f.store.db.prepare('SELECT count(*) AS n FROM experience_thread_journal').get()!.n),4,'silent days do not recreate the concern');
});

test('seven simulated days: 阿乔 carries a failed attempt and later succeeds only through a new perceived world receipt',async t=>{
  const f=await fixture(t,1);let requests=0,outcomes=0;
  f.script(context=>{
    const reason=String(context.trigger.body.reason??'');
    if(context.trigger.kind==='wake'&&reason==='查找号码'&&(requests===0||f.day===2&&requests===1)){
      requests++;return {...quiet(),psychology:{text:'我想试着找一找，是否能找到还不知道。',threads:[{kind:'activity',topic:'查找那家店的公开号码',status:'attempting',why:'继续采取具体行动，等待实际结果。',currentChoice:requests===1?'翻看桌上的旧便条。':'换到抽屉里找那张公开名片。'}]},
        actions:[{kind:'embodied',mode:'self',outcome:'attempt',text:requests===1?'翻看桌上的旧便条，查找公开电话号码。':'在抽屉中查找那家店留下的公开名片。'}]};
    }
    if(context.trigger.kind==='observation'){
      const observation=(context.trigger.body.observations as {text:string}[])[0]!;
      const success=observation.text.includes('公开联系电话');
      return {...quiet(),psychology:{text:success?'这次实际看到了印在名片上的号码。':'便条上确实没有号码，刚才的尝试没有成功。',threads:[{kind:'activity',topic:'查找那家店的公开号码',status:success?'completed':'blocked',
        why:success?'换了查找位置后实际获得了所需信息。':'已检查的便条里没有要找的号码。',lastOutcome:observation.text,evidence:[{text:observation.text,source:'perception'}]}]}};
    }return quiet();
  });
  f.world(context=>{
    const pending=context.pendingActions?.[0];if(!pending)return calm();outcomes++;
    return {...calm(),paragraphs:[{kind:'world',text:outcomes===1?'便条上都是采购清单，没有电话号码。':'抽屉里的名片上印着店名和公开联系电话：示例号码 010-00000000。',knownBy:[],sourceIds:[pending.id]}],actionOutcomes:[{attemptId:pending.id,status:outcomes===1?'failed':'succeeded',paragraphIndexes:[0]}]};
  });
  for(let day=0;day<7;day++){
    f.nextDay(day);f.wake(day===0||day===2?'查找号码':'按实际进展继续生活');
    if(day===0){await f.ticks(1);assert.equal(pendingEmbodiedActions(f.store,f.now()).length,1);assert.equal(currentThread(f,'activity')!.status,'attempting');f.restart();}
    await f.ticks(7);assert.equal(currentThread(f,'activity')!.status,day<2?'blocked':'completed');
    if(day===3)f.restart();
  }
  assert.equal(requests,2);assert.equal(outcomes,2);
  const rows=f.store.db.prepare('SELECT id FROM embodied_action_outcomes ORDER BY started_at').all() as {id:string}[];
  assert.deepEqual(rows.map(row=>{const item=embodiedActionRecord(f.store,row.id)!;return [item.outcome,item.status];}),[['failed','perceived'],['succeeded','perceived']]);
});

test('seven simulated days: 木西 preserves unread messages during focus and sleep while an accepted alarm survives restart',async t=>{
  const f=await fixture(t,2),texts=['专注时的第一条未读内容。','专注时的第二条未读内容。','深睡中发送的未读内容。'];let notificationCalls=0;
  f.script(context=>{
    const reason=String(context.trigger.body.reason??'');
    if(context.trigger.kind==='notification'){notificationCalls++;if(f.day===0)assert.ok(texts.every(text=>!JSON.stringify(context).includes(text)));return f.day===0?quiet():{...quiet(),actions:[{kind:'tool',tool:'read_messages',args:{}}]};}
    if(reason==='专注画画')return {...quiet(),psychology:{text:'我先把这一小段画面处理好。',phoneAttention:{mode:'focused',activity:'调整画面颜色',minutes:2}}};
    if(reason==='休息')return {...quiet(),actions:[{kind:'rest',action:'sleep',durationMinutes:240,reason:'准备安静休息。'}]};
    if(reason==='查看积压消息'||context.trigger.kind==='wake'&&context.phoneAttention?.endedAt&&!context.narrative.sleeping)return {...quiet(),actions:[{kind:'tool',tool:'read_messages',args:{}}]};
    if(context.trigger.kind==='user_message'&&inputText(context).includes('60分钟后'))return {...quiet(),speech:[{to:'user',text:'好，到时提醒你收衣服。'}],actions:[{kind:'reminder',action:'schedule',reason:'履行用户明确的定时请求。',deliveryText:'约定的时间到了，记得收衣服。'}]};
    return quiet();
  });
  const stored:string[]=[];
  for(let day=0;day<7;day++){
    f.nextDay(day);
    if(day===0){
      f.wake('专注画画');await f.ticks(1);assert.equal(phoneAttentionContext(f.store,f.now()).mode,'focused');
      const first=await f.send(texts[0]!);stored.push(first.eventId);await f.ticks(1);const second=await f.send(texts[1]!);stored.push(second.eventId);f.restart();await f.ticks(1);
      assert.equal(notificationCalls,1);assert.ok(stored.every(id=>!messageIsRead(f.store,id)));
      assert.equal(f.store.get('next_wake_at'),BASE+2*MINUTE,'a no-change notification response cannot postpone the focus end');
      f.time(BASE+2*MINUTE);await f.ticks(6);assert.ok(stored.every(id=>messageIsRead(f.store,id)));
    }else if(day===1){
      const accepted=await f.send('60分钟后提醒我收衣服。');stored.push(accepted.eventId);await f.ticks(7);
      assert.equal(f.store.db.prepare('SELECT status FROM events WHERE id=?').get(accepted.eventId)!.status,'done');
      assert.equal(Number(f.store.db.prepare("SELECT count(*) AS n FROM reminders WHERE status='pending'").get()!.n),1);
      const due=f.now()+60*MINUTE;f.wake('休息');await f.ticks(3);const rest=sleepSnapshot(f.store,f.now());
      f.time(rest.asleepAt!+35*MINUTE);assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');
      const sleeping=await f.send(texts[2]!);stored.push(sleeping.eventId);assert.equal(messageAwareness(f.store,sleeping.eventId)!.decision,'deep_sleep');
      f.restart();f.store.set('config',{...f.store.config,maxDailyCalls:0});f.time(due);await f.kernel.tickReminders();f.restart();await f.kernel.tickReminders();
      assert.equal(sleepSnapshot(f.store,f.now()).stage,'awake');assert.equal(messageIsRead(f.store,sleeping.eventId),false);
      assert.equal(f.store.messages().filter(message=>message.text==='约定的时间到了，记得收衣服。').length,1);
      f.store.set('config',{...f.store.config,maxDailyCalls:100});f.wake('查看积压消息');await f.ticks(6);assert.equal(messageIsRead(f.store,sleeping.eventId),true);
    }else{f.wake('继续平常生活');await f.ticks();}
  }
  assert.equal(f.store.messages().filter(message=>message.direction==='in').length,4);assert.ok(stored.every(id=>messageIsRead(f.store,id)));
});

test('seven simulated days: 深禾 treats background procedure consolidation as a candidate until an explicit character choice',async t=>{
  const f=await fixture(t,3),candidate='遇到刺耳的评价时，可以先问清楚具体指向，再决定是否调整。';let memoryCalls=0,adopted=false;
  f.script(context=>{
    const reason=String(context.trigger.body.reason??'');
    if(reason==='睡觉整理')return {...quiet(),actions:[{kind:'rest',action:'sleep',durationMinutes:180,reason:'结束今天的活动，准备休息。'}]};
    if(f.day===6&&!adopted&&context.behaviorContinuity?.practiceCandidates.some(item=>item.candidate===candidate)){
      adopted=true;return {...quiet(),psychology:{text:'这个候选做法与我实际的经历相符，我选择以后在类似情境试用。',practiceUpdates:[{candidate,action:'accept',reason:'问清楚比急着推断对方的意思更适合我，但仍保留自己的判断。'}]}};
    }return quiet();
  });
  const memoryProvider={consolidateMemory:async(context:any)=>{
    memoryCalls++;assert.equal(context.tier,'deep');
    return {decision:{summary:'从实际已知的交流中提出有条件的经验候选，未替角色决定采用。',changes:[{operation:'upsert' as const,key:'practice.ask-first',kind:'procedure' as const,layer:'long' as const,content:candidate,reason:'此前实际交流里出现过先询问具体含义再判断的做法。',sourceIds:[context.evidence[0]!.id],confidence:.7,retention:'stable' as const,validUntil:null}]}};
  }};
  for(let day=0;day<7;day++){
    f.nextDay(day);
    if(day===0){
      await f.send('那天先问我到底指哪里，确实帮助我们把误会讲清楚了。');await f.ticks(2);
      f.wake('睡觉整理');await f.ticks(1);const rest=sleepSnapshot(f.store,f.now());f.time(rest.asleepAt!+35*MINUTE);
      assert.equal(sleepSnapshot(f.store,f.now()).stage,'deep');f.store.set('config',{...f.store.config,memoryConsolidation:{minEvents:1,maxDailyCalls:12}});
      f.kernel.memoryProviders.set(f.profile.id,memoryProvider);await f.kernel.tickMemoryMaintenance();
      assert.equal(memoryCalls,1);assert.equal(behaviorContinuityContext(f.store,'',f.now()).practiceCandidates[0]!.candidate,candidate);
      assert.deepEqual(behaviorContinuityContext(f.store,'',f.now()).adoptedPractices,[]);f.restart();
    }else{f.wake('回看经历，继续生活');await f.ticks(4);}
    const view=behaviorContinuityContext(f.store,'',f.now());assert.equal(view.adoptedPractices.length,day===6?1:0);
    if(day>0&&day<6)assert.equal(view.practiceCandidates[0]!.candidate,candidate);
  }
  assert.equal(behaviorContinuityContext(f.store,'',f.now()).adoptedPractices[0]!.practice,candidate);
  assert.equal(Number(f.store.db.prepare('SELECT count(*) AS n FROM behavior_practice_journal').get()!.n),1);
});
