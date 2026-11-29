import test from 'node:test';
import assert from 'node:assert/strict';
import { evolveAttention, attentionAllowance, attentionCue } from '../src/attention-state.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-22T09:00:00Z');
function context():CharacterContext{return {now:NOW,trigger:{id:'first',kind:'user_message',body:{text:'今天有些事想聊聊'},createdAt:NOW},
  state:{version:1,updatedAt:NOW,emotion:{valence:0,arousal:.3,energy:.7},relationship:{trust:.5,familiarity:.5,affinity:.5},goals:[],
    affect:{updatedAt:NOW,episodes:[],condition:{stress:.8,tension:.5,rumination:.8,attentionLoad:.8,reason:'事情尚未想清楚',updatedAt:NOW}}},
  narrative:{mind:{focus:'交流',intentions:[],location:'家中',updatedAt:NOW,drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}},recentExperience:[],cast:[],sleeping:false},
  persona:{cognitiveProfile:{deliberation:.5}}} as CharacterContext;}

test('semantic strain grows gradually and replaying the same perception does not accumulate work',()=>{
  const c=context(),initial=evolveAttention(undefined,c,true);
  assert.equal(initial.load,0);
  assert.deepEqual(evolveAttention(initial,c,true),initial);
  const later=evolveAttention(initial,{...c,now:NOW+30*60000},true);
  assert.ok(later.load>0&&later.load<.8);
  assert.equal(later.lastStimulus,'first');
  assert.ok(attentionAllowance(16000,later)<16000);
});

test('formatting, prompt volume and storage counters cannot change strain or bodily emotion',()=>{
  const c=context(),before=structuredClone(c.state),initial=evolveAttention(undefined,c,true);
  const small={...c,now:NOW+600000};
  const huge={...small,workingMemory:{revision:999,briefs:[{text:'无关格式'.repeat(5000),sourceIds:['internal'],fromAt:NOW,throughAt:NOW,acquiredAt:NOW}]},
    trigger:{...c.trigger,body:{text:'今天有些事想聊聊',unusedWrapper:'x'.repeat(50000)}}};
  assert.deepEqual(evolveAttention(initial,small),evolveAttention(initial,huge));
  assert.deepEqual(c.state,before);
});

test('sleep releases sustained strain without changing unresolved concerns or waiting for compaction',()=>{
  const c=context(),initial={...evolveAttention(undefined,c),load:.8,engagement:.8};
  const awake=evolveAttention(initial,{...c,now:NOW+60*60000});
  const asleep=evolveAttention(initial,{...c,now:NOW+60*60000,narrative:{...c.narrative,sleeping:true,rest:{stage:'deep'} as any}});
  assert.ok(asleep.load<awake.load);
  assert.ok(asleep.engagement<awake.engagement);
  assert.equal(c.state.affect!.condition!.rumination,.8);
  assert.doesNotMatch(attentionCue({...initial,reasons:['事情尚未想清楚']})!,/tokens|字节|编号|必须睡/);
});

test('deliberation changes checking guidance independently of output length and base attention',()=>{
  const state=evolveAttention(undefined,context());
  assert.equal(attentionCue(state,.3),undefined);
  assert.match(attentionCue(state,.9)!,/反例/);
  assert.equal(attentionAllowance(16000,state),16000);
  assert.equal(attentionAllowance(256,state),256,'a small configured allowance is never enlarged by the lower bound');
});
