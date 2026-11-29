import test from 'node:test';
import assert from 'node:assert/strict';
import {reflectionInput} from '../src/reflection-runtime.ts';
import {fastReflection, reflectionConfig} from '../src/fast-reflection.ts';
import {projectCharacterInput} from '../src/character-surface.ts';
import type {CharacterContext} from '../src/narrative-types.ts';

const now=Date.parse('2026-09-22T09:00:00Z');
const context={trigger:{kind:'user_message',body:{text:'那你答应我的，今天还来得及吗？'}},
  now,instanceId:'HOST_INSTANCE',intentionContext:{secret:'HOST_INTENTION_CONTEXT'},
  notificationEnvironment:{mode:'silent',revision:'HOST_ENVIRONMENT'}} as unknown as CharacterContext;
const config=reflectionConfig({SSAI_REFLECTION_MODE:'prefer'});

test('routing gets projected time, commitments and notification setting without host identity or unconfirmed completion',()=>{
  const {input:surface}=projectCharacterInput({
    localTime:'2026-09-22 17:00:00',
    time:{clock:{now,timezone:'Asia/Shanghai',localDateTime:'2026-09-22 17:00:00',localDate:'2026-09-22',weekday:'星期二',dayPeriod:'下午'}},
    trigger:{id:'HOST_EVENT',createdAt:now,kind:'user_message',body:context.trigger.body},
    notificationEnvironment:{mode:'vibrate',placement:'near',revision:'HOST_REVISION'},
    intentionContext:{confirmedCommitments:[{id:'HOST_COMMITMENT',text:'今天把照片寄出去。',kind:'promise',status:'confirmed',localDate:'2026-09-22',
      sourceIds:['HOST_SOURCE'],evidence:[{kind:'speech',text:'我今天寄给你。'}]}],selfPlans:[],unverifiedCommitments:[]},
  },'Asia/Shanghai');
  const routed=reflectionInput(context,surface),working=routed.surface as any;
  assert.equal(working.localTime,'2026-09-22 17:00:00');
  assert.deepEqual(working.time,surface.time);
  assert.deepEqual(working.notificationEnvironment,{mode:'vibrate',placement:'near'});
  assert.deepEqual(working.intentionContext,surface.intentionContext);
  assert.equal(working.intentionContext.confirmedCommitments[0].status,'confirmed');
  assert.equal(working.intentionContext.confirmedCommitments[0].localDate,'2026-09-22');
  assert.equal(working.intentionContext.confirmedCommitments[0].evidence[0].text,'我今天寄给你。');
  assert.doesNotMatch(JSON.stringify(working),/HOST_|sourceIds|revision/);
  assert.equal(routed.safeguards?.incompleteContext,false);
});

test('recent recall is explicitly a window and does not change the full character material',()=>{
  const surface={trigger:{body:context.trigger.body},recentMessages:Array.from({length:9},(_,i)=>({text:`消息${i}`})),
    recentExperience:Array.from({length:7},(_,i)=>({text:`经历${i}`}))};
  const before=structuredClone(surface),working=reflectionInput(context,surface).surface as any;
  assert.deepEqual(working.recentMessages,surface.recentMessages.slice(-6));
  assert.deepEqual(working.recentExperience,surface.recentExperience.slice(-4));
  assert.match(working.recollectionNote,/不代表更早没有发生过/);
  assert.match(working.recollectionNote,/进一步回想和思考/);
  assert.deepEqual(surface,before);
});

test('added commitment material stays within the shared limit or returns to depth without clipping current input',async()=>{
  const text='那你答应我的，今天还来得及吗？';
  const surface={trigger:{body:{text}},intentionContext:{confirmedCommitments:[{text:'承诺'.repeat(5000)}]}};
  const routed=reflectionInput(context,surface);
  assert.equal(routed.safeguards?.incompleteContext,true);
  assert.equal((routed.surface as any).trigger.body.text,text);
  assert.equal((routed.surface as any).intentionContext.confirmedCommitments[0].text,surface.intentionContext.confirmedCommitments[0].text);
  let calls=0;
  const result=await fastReflection(routed,{judge:async()=>{calls++;throw Error('must not call');}},config);
  assert.equal(calls,0);assert.equal(result.route,'deep');assert.equal(result.reason,'guard:incompleteContext');
});

test('explicitly incomplete projected material cannot qualify for shallow routing',async()=>{
  for(const addition of [{time:{scene:{truncated:true}}},{intentionContext:{confirmedCommitments:[{text:'还有未展开的约定',bodyTruncated:true}]}}]){
    const routed=reflectionInput(context,{trigger:{body:context.trigger.body},...addition});
    assert.equal(routed.safeguards?.incompleteContext,true);
    const result=await fastReflection(routed,{judge:async()=>{throw Error('must not call');}},config);
    assert.equal(result.route,'deep');assert.equal(result.reason,'guard:incompleteContext');
  }
});
