import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { createInitialState } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { prepareCharacterPrompt,validateCharacterModelTurn } from '../src/character-narrative.ts';
import { characterRetryGuidance } from '../src/character-retry-guidance.ts';
import { executeMemoryTool } from '../src/memory-tools.ts';
import type { CharacterContext,NovelEntry } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';

const NOW=Date.parse('2026-09-23T04:00:00Z');
const persona:Persona={id:'test',version:1,name:'小桥',identity:'喜欢摄影',background:'住在河边',personality:['谨慎'],values:['诚实'],desires:['拍好照片'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:0,arousal:.4,energy:.8}};
function context(entries:NovelEntry[]=[]):CharacterContext{return {instanceId:'test',now:NOW,persona,state:createInitialState(persona,NOW),trigger:{id:'wake',kind:'wake',createdAt:NOW,body:{reason:'继续手边的事情。'}},availableTools:['search_experiences','read_experience'],memories:[],recentMessages:[],narrative:{mind:{focus:'照片',location:'家里',intentions:[],updatedAt:NOW,drives:{curiosity:.5,shareDesire:.4,socialNeed:.3}},recentExperience:entries,cast:[],sleeping:false}};}
const turn=(actions:unknown[])=>({psychology:{text:'先回想实际看见过的照片，再决定怎么说。'},speech:[],actions,nextWakeMinutes:30});

test('model sleep accepts quoted canonical minutes without guessing missing duration or treating zero as wake',()=>{
  const ctx = context(), rest = {kind:'rest',action:'sleep',reason:'本次选择休息。'};
  for (const durationMinutes of ['30', '0.5', String(1/60), '1440']) {
    const output = validateCharacterModelTurn(turn([{...rest,durationMinutes}]),ctx);
    assert.deepEqual(output.turn.actions,[{...rest,durationMinutes:Number(durationMinutes)}]);
    assert.deepEqual(output.adjustments,[{code:'SLEEP_MINUTES_STRING_NORMALIZED',path:'actions[0].durationMinutes',applied:Number(durationMinutes)}]);
  }
  for (const [durationMinutes,category] of [[undefined,'received undefined'],[null,'received null'],['','received string'],[false,'received boolean'],
    ['private-duration','received string'],['1440.00000000000000001','received string'],[0,'zero'],['0','zero'],[0.016,'below minimum'],[-3,'below minimum'],['1441','above maximum']]) {
    assert.throws(()=>validateCharacterModelTurn(turn([{...rest,durationMinutes}]),ctx),(error: Error)=>{
      assert.equal(error.message.includes(String(category)),true);
      assert.match(characterRetryGuidance(error.message),/durationMinutes/);
      assert.doesNotMatch(error.message,/private-duration/);
      return true;
    });
  }
  assert.deepEqual(validateCharacterModelTurn(turn([]),ctx).turn.actions,[]);
  assert.throws(()=>validateCharacterModelTurn(turn([{...rest,action:'wake',durationMinutes:0}]),ctx),/wake without durationMinutes/);
});

test('an authorized flat tool request retains all arguments, normalizes finite numbers and records the repair',()=>{
  const input=turn([{kind:'search_experiences',query:'照片',limit:5}]),before=structuredClone(input);
  const result=validateCharacterModelTurn(input,context());
  assert.deepEqual(result.decision.action,{tool:'search_experiences',args:{query:'照片',limit:'5'}});
  assert.deepEqual(result.turn.actions,[{kind:'tool',...result.decision.action}]);
  assert.deepEqual(result.adjustments,[{code:'CHARACTER_TOOL_SHORTHAND_NORMALIZED',path:'actions[0]',tool:'search_experiences',numericArguments:['limit']}]);
  assert.deepEqual(input,before);
  const regular=validateCharacterModelTurn(turn([{kind:'tool',tool:'search_experiences',args:{query:'照片',limit:'5'}}]),context());
  assert.deepEqual(regular.decision,result.decision);assert.deepEqual(regular.adjustments,[]);
});

test('tool shorthand rejects unknown, unavailable and formal action names without guessing capabilities',()=>{
  for(const kind of ['shell','search_experience','Search_experiences','fetch_page'])assert.throws(()=>validateCharacterModelTurn(turn([{kind,query:'照片'}]),context()),/action.kind|tool|available/);
  const unregistered=context();unregistered.availableTools.push('invented_tool' as any);
  assert.throws(()=>validateCharacterModelTurn(turn([{kind:'invented_tool',query:'照片'}]),unregistered),/Unknown action tool/);
  const collision=context();collision.availableTools.push('rest' as any);
  assert.throws(()=>validateCharacterModelTurn(turn([{kind:'rest',query:'照片'}]),collision),/unknown field/);
  const rest=validateCharacterModelTurn(turn([{kind:'rest',action:'sleep',durationMinutes:30,reason:'准备安静休息。'}]),collision);
  assert.equal(rest.turn.actions[0]!.kind,'rest');assert.deepEqual(rest.adjustments,[]);
});

test('ambiguous shapes, nested fields, invalid parameters and multiple calls remain invalid',()=>{
  const base={kind:'search_experiences',query:'照片'};
  for(const extra of [{args:{}},{tool:'search_experiences'},{limit:{value:5}},{limit:[5]},{limit:null},{limit:true},{limit:Infinity},{limit:NaN}])
    assert.throws(()=>validateCharacterModelTurn(turn([{...base,...extra}]),context()),/简写/);
  for(const action of [{kind:'search_experiences'},{...base,limit:21},{...base,limit:1.5},{...base,unexpected:'不应被吞掉'}])
    assert.throws(()=>validateCharacterModelTurn(turn([action]),context()),/query|requires|limit|argument/);
  assert.throws(()=>validateCharacterModelTurn(turn([base,base]),context()),/Only one real tool/);
});

test('flat search and reads use the real memory pipeline and cannot read an unopened message or guessed address',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ssai-tool-shorthand-')),store=new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});store.set('persona',persona);store.set('config',{id:'test',provider:'demo'});store.set('state',createInitialState(persona,NOW));
  const event=store.enqueue('observation',{},'known-photo',NOW).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(event);
  appendNovel(store,{id:'known-photo',sourceEventId:event,at:NOW,kind:'perception',author:'perception',text:'照片里有一盏路灯。',knownBy:['character'],sourceIds:[]});
  const secret='照片里藏着尚未读到的秘密。',unread=store.enqueue('user_message',{text:secret},'unread-photo',NOW).eventId;
  const message=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(unread,secret,NOW,unread);
  store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(unread,Number(message.lastInsertRowid),NOW,'deep','deep_sleep');
  const search=validateCharacterModelTurn(turn([{kind:'search_experiences',query:'照片',limit:5}]),context()).decision.action!;
  const found=executeMemoryTool(store,search.tool,search.args,NOW);assert.equal(found.status,'succeeded');
  assert.ok(JSON.stringify(found.output).includes('照片里有一盏路灯'));assert.equal(JSON.stringify(found.output).includes(secret),false);
  const ctx=context();ctx.trigger={id:'search-result',kind:'tool_result',createdAt:NOW,body:{tool:search.tool,args:search.args,status:found.status,output:found.output}};
  const passage=prepareCharacterPrompt(ctx).references.experiences.find(item=>item.id==='known-photo')!.passage;
  const read=validateCharacterModelTurn(turn([{kind:'read_experience',passage,limit:200}]),ctx).decision.action!;
  assert.equal(read.args.id,'known-photo');assert.equal(read.args.limit,'200');
  assert.equal(executeMemoryTool(store,read.tool,read.args,NOW).status,'succeeded');
  assert.throws(()=>validateCharacterModelTurn(turn([{kind:'read_experience',passage:secret}]),ctx),/不在本轮|先查找/);
  assert.throws(()=>validateCharacterModelTurn(turn([{kind:'read_experience',id:`event:${unread}`}]),ctx),/引用已看到/);
});
