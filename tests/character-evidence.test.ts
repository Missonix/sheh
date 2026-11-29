import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona, createInitialState } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { acquireMessage } from '../src/message-awareness.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { bindSubjectiveEvidence, selectSubjectiveEvidence, validateSubjectiveRevisions } from '../src/character-evidence.ts';
import { resolveFullMemoryEvidence } from '../src/memory-evidence.ts';
import { narrativeClock } from '../src/narrative-time.ts';
import { validateNaturalEvidence } from '../src/subjective-evidence.ts';
import type { CharacterContext, CharacterTurn, NovelEntry } from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-22T08:00:00Z');
const persona=await loadPersona(resolve('characters/linche.json'));
function fixture(t:any){
  const dir=mkdtempSync(join(tmpdir(),'ssai-character-evidence-'));const store=new Store(dir);
  store.set('persona',persona);store.set('config',{id:'role',provider:'demo'});store.set('state',createInitialState(persona,NOW));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;
}
function perception(store:Store,id:string,text:string,at=NOW):NovelEntry{
  const eventId=store.enqueue('observation',{observations:[{id,text,sense:'hearing'}]},`event:${id}`,at).eventId;
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  return appendNovel(store,{id,at,sourceEventId:eventId,author:'perception',kind:'perception',text,knownBy:['character'],sourceIds:[],details:{sense:'hearing'}});
}
function context(entries:NovelEntry[]=[],now=NOW):CharacterContext{
  return {instanceId:'role',now,persona,state:createInitialState(persona,now),
    trigger:{id:'scheduled-thought',kind:'wake',createdAt:now,body:{reason:'到了自己安排的思考时间。'}},
    memories:[],recentMessages:[],availableTools:['search_experiences','read_experience','search_understandings','read_understanding'],
    narrative:{mind:{focus:'整理作品',intentions:[],location:'家里',updatedAt:now,drives:{curiosity:.4,shareDesire:.3,socialNeed:.2}},recentExperience:entries,cast:[],sleeping:false}};
}

test('an exact summary quote cannot outrank its longer literal original or add unrelated source credit',t=>{
  const store=fixture(t),quote='小岚认真听完了我的解释。';
  const direct=perception(store,'actual-explanation',`刚才在门边，小岚认真听完了我的解释。她点点头，说理解了。`);
  const unrelated=perception(store,'unrelated-weather','窗外下起了雨。');
  const ctx=context([direct,unrelated]);
  ctx.workingMemory={briefs:[{id:'mixed-summary',text:quote,sourceIds:[direct.id,unrelated.id],fromAt:NOW,throughAt:NOW}],attentionCue:''} as any;
  const prepared=prepareCharacterPrompt(ctx);
  const candidates=selectSubjectiveEvidence(prepared.evidence,[{text:quote}]);
  assert.ok(candidates.some(item=>item.derived&&item.text===quote));
  assert.ok(candidates.some(item=>!item.derived&&item.text!==quote&&item.text.includes(quote)));
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text:quote}],NOW,{requireDirect:true}).sourceIds,[direct.id]);
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text:quote}],NOW).sourceIds,[direct.id]);
  const summaryOnly=prepareCharacterPrompt({...ctx,narrative:{...ctx.narrative,recentExperience:[]}});
  assert.throws(()=>bindSubjectiveEvidence(store,summaryOnly.evidence,[{text:quote}],NOW,{requireDirect:true}),/不是新发生|实际经历/);
  assert.deepEqual(bindSubjectiveEvidence(store,summaryOnly.evidence,[{text:quote}],NOW).sourceIds,[direct.id,unrelated.id].sort(),'a reflection may use a summary but retains all its original dependencies');
});

test('identical words on different occasions require the actual displayed time',t=>{
  const store=fixture(t),quote='我愿意认真听你说。';
  const earlier=perception(store,'early',quote,NOW-60_000),later=perception(store,'later',quote,NOW);
  const prepared=prepareCharacterPrompt(context([earlier,later]));
  assert.throws(()=>bindSubjectiveEvidence(store,prepared.evidence,[{text:quote}],NOW),/多次经历/);
  for(const entry of [earlier,later]){
    const at=narrativeClock(persona.timezone,entry.at).localDateTime;
    assert.ok(prepared.prompt.includes(at.slice(0,10)),'the grouped date is displayed');
    assert.ok(prepared.prompt.includes(at.slice(11)),'the occurrence time is displayed beneath that date');
    const bound=bindSubjectiveEvidence(store,prepared.evidence,[{text:quote,at}],NOW,{requireDirect:true});
    assert.deepEqual(bound.sourceIds,[entry.id]);assert.equal(bound.occurredAt,entry.at);
  }
});

test('public reading quotes accept the displayed fetch time without changing acquisition or source authority',t=>{
  const store=fixture(t),text='这次真的狠狠断章取义移花接木偷天换日了';
  const started=NOW-2000,fetched=NOW-1000,acquired=NOW-500;
  const body={tool:'read_bilibili',actionId:'reading',status:'succeeded',output:{text,fetchedAt:fetched}};
  const eventId=store.enqueue('tool_result',body,'real-reading',started).eventId;
  const entry=appendNovel(store,{id:'reading-receipt',at:acquired,sourceEventId:eventId,author:'runtime',kind:'tool_result',text:'读取完成',knownBy:['character'],sourceIds:[],details:body});
  const ctx=context([entry]);ctx.trigger={id:eventId,kind:'tool_result',createdAt:started,body};
  const prepared=prepareCharacterPrompt(ctx),fetchTime=narrativeClock(persona.timezone,fetched).localDateTime;
  assert.ok(prepared.prompt.includes(fetchTime));
  const evidence=[{text,at:fetchTime}];
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,evidence,NOW,{requireDirect:true}),{sourceIds:[entry.id],occurredAt:acquired});
  const remembered=prepareCharacterPrompt(context([entry]));
  assert.deepEqual(bindSubjectiveEvidence(store,remembered.evidence,evidence,NOW).sourceIds,[entry.id]);
  assert.throws(()=>selectSubjectiveEvidence(prepared.evidence,[{text,at:narrativeClock(persona.timezone,NOW-10000).localDateTime}]),/实际看到/);
  assert.throws(()=>selectSubjectiveEvidence(prepared.evidence,[{text:'没读到的画面',at:fetchTime}]),/实际看到/);
  delete (body.output as any).fetchedAt;
  assert.throws(()=>selectSubjectiveEvidence(prepareCharacterPrompt({...ctx,narrative:{...ctx.narrative,recentExperience:[]}}).evidence,evidence),/实际看到/,'a hidden timestamp cannot be used');
  store.db.prepare("UPDATE events SET status='superseded' WHERE id=?").run(eventId);
  assert.throws(()=>bindSubjectiveEvidence(store,prepared.evidence,evidence,NOW,{requireDirect:true}),/不可见/,'time aliases never grant access after knowledge is revoked');
});

test('displayed short clock times and date-to-minute forms bind a unique old occurrence without guessing today',t=>{
  const store=fixture(t),oldAt=NOW-86_400_000-23_000,origin=perception(store,'old-short-time','我愿意认真听你解释这件事。',oldAt);
  const prepared=prepareCharacterPrompt(context([origin])),full=narrativeClock(persona.timezone,oldAt).localDateTime;
  for(const at of [full,full.slice(0,16),full.slice(11),full.slice(11,16)]){
    const references=validateNaturalEvidence([{text:origin.text,at,source:'perception'}])!;
    assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,references,NOW,{requireDirect:true}),{sourceIds:[origin.id],occurredAt:oldAt});
  }
  for(const at of ['24:00','12:60','12:00:60','12','12:0','2026-13-22 12:00','2026-09-22','明天12:00'])assert.throws(()=>validateNaturalEvidence([{text:origin.text,at}]),/时间/);
  assert.throws(()=>bindSubjectiveEvidence(store,prepared.evidence,[{text:'这句话没有实际看见。',at:full.slice(11,16)}],NOW),/实际看到/);
  assert.throws(()=>bindSubjectiveEvidence(store,{items:[]},[{text:origin.text,at:full.slice(11,16)}],NOW),/实际看到/);
});

test('clock-only references cannot choose the same words across dates, but the displayed date can disambiguate',t=>{
  const store=fixture(t),quote='我会认真考虑。',older=perception(store,'same-clock-old',quote,NOW-86_400_000),newer=perception(store,'same-clock-new',quote,NOW);
  const prepared=prepareCharacterPrompt(context([older,newer])),full=narrativeClock(persona.timezone,older.at).localDateTime;
  for(const at of [full.slice(11),full.slice(11,16)])assert.throws(()=>selectSubjectiveEvidence(prepared.evidence,[{text:quote,at}]),/简写时间|多次经历/);
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text:quote,at:full.slice(0,16)}],NOW).sourceIds,[older.id]);
});

test('minute abbreviations reject multiple actual times and one displayed second never authorizes two sources',t=>{
  const store=fixture(t),quote='我现在还没想好。',first=perception(store,'minute-one',quote,NOW-50_000),second=perception(store,'minute-two',quote,NOW-20_000);
  const prepared=prepareCharacterPrompt(context([first,second])),full=narrativeClock(persona.timezone,first.at).localDateTime;
  for(const at of [full.slice(11,16),full.slice(0,16)])assert.throws(()=>selectSubjectiveEvidence(prepared.evidence,[{text:quote,at}]),/简写时间|多次经历/);
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text:quote,at:full.slice(11)}],NOW).sourceIds,[first.id]);
  const sameSecond=perception(store,'same-second-other',quote,first.at+100),ambiguous=prepareCharacterPrompt(context([first,sameSecond]));
  for(const at of [full.slice(11),full.slice(11,16),full.slice(0,16)])assert.throws(()=>bindSubjectiveEvidence(store,ambiguous.evidence,[{text:quote,at}],NOW),/多次经历/);
});

test('a currently read message and its acquisition alias bind one original occurrence',t=>{
  const store=fixture(t),text='我刚才没有解释清楚。',receivedAt=NOW-120_000;
  const eventId=store.enqueue('user_message',{text},'arrived-before-reading',receivedAt).eventId;
  const inserted=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run('input',text,receivedAt,eventId);
  store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(eventId,Number(inserted.lastInsertRowid),receivedAt,'light','not_noticed');
  assert.equal(resolveFullMemoryEvidence(store,`event:${eventId}`,NOW),undefined,'arrival alone is not knowledge');
  acquireMessage(store,eventId,NOW,'actual-read');store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(`message-read:${eventId}`) as {seq:number;body:string};
  const acquired={...JSON.parse(row.body),seq:row.seq} as NovelEntry;
  const ctx=context([acquired]);ctx.trigger={id:eventId,kind:'user_message',body:{text},createdAt:receivedAt};
  const prepared=prepareCharacterPrompt(ctx);
  const candidates=selectSubjectiveEvidence(prepared.evidence,[{text}]);
  assert.ok(candidates.some(item=>item.sourceIds.includes(`event:${eventId}`)));
  assert.ok(candidates.some(item=>item.sourceIds.includes(acquired.id)));
  const bound=bindSubjectiveEvidence(store,prepared.evidence,[{text}],NOW,{currentUserEventId:eventId,requireDirect:true});
  assert.deepEqual(bound.sourceIds,[acquired.id]);assert.equal(bound.occurredAt,receivedAt);
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,undefined,NOW,{currentUserEventId:eventId,allowSingleCurrent:true}),bound);
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text,at:narrativeClock(persona.timezone,receivedAt).localDateTime.slice(11,16)}],NOW,{currentUserEventId:eventId,requireDirect:true}),bound,'one acquired message and its host aliases remain one occurrence');
});

test('recall tool receipts never become fresh actions and their original excerpts remain usable',t=>{
  const store=fixture(t),original=perception(store,'real-origin','她认真听完解释，向我道歉。',NOW-60_000);
  const evidence=resolveFullMemoryEvidence(store,original.id,NOW)!;
  const receipts:Array<{tool:string;output:Record<string,unknown>}>= [
    {tool:'search_experiences',output:{entries:[evidence],hasMore:false}},
    {tool:'read_experience',output:{entries:[{...evidence,role:'target'}],originalChars:evidence.text.length,hasMore:false}},
    {tool:'search_understandings',output:{entries:[{subject:'小岚',kind:'person',at:NOW-60_000,text:'我愿意慢慢理解她。',passage:'我愿意慢慢理解她。'}]}},
    {tool:'read_understanding',output:{subject:'小岚',kind:'person',at:NOW-60_000,text:'我愿意慢慢理解她。',passage:'我愿意慢慢理解她。'}},
    {tool:'read_messages',output:{messages:[{text:'我解释的是那张旧照片。',at:NOW-60_000}]}},
    {tool:'read_cognition',output:{entry:{id:'cognition',title:'我的边界',body:'我愿意听解释，也会坚持自己的判断。'}}},
    {tool:'search_cognition',output:{entries:[{id:'cognition',title:'我的边界',summary:'我愿意听解释。'}]}},
    {tool:'list_cognition',output:{entries:[{id:'cognition',title:'我的边界',summary:'我愿意听解释。'}]}},
  ];
  for(const {tool,output} of receipts){
    const result={tool,status:'succeeded',output,args:{}};
    const ctx=context([{id:`receipt:${tool}`,at:NOW,sourceEventId:`result:${tool}`,author:'runtime',kind:'tool_result',text:'回想的结果。',knownBy:['character'],sourceIds:[],details:result}]);
    ctx.trigger={id:`result:${tool}`,kind:'tool_result',body:result,createdAt:NOW};
    const prepared=prepareCharacterPrompt(ctx);
    assert.equal(prepared.evidence.items.some(item=>item.current||item.source==='action'),false,tool);
    assert.equal(prepared.evidence.items.some(item=>item.sourceIds.includes(`event:result:${tool}`)||item.sourceIds.includes(`receipt:${tool}`)),false,tool);
    if(['search_experiences','read_experience'].includes(tool)){
      const quoted=prepared.evidence.items.find(item=>item.sourceIds.includes(original.id))!;assert.ok(quoted,tool);
      assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text:quoted.text}],NOW,{requireDirect:true}).sourceIds,[original.id]);
    }
  }
});

test('a perceived ordinary tool result binds its actual receipt while the result event is still running',t=>{
  const store=fixture(t),text='查询显示原定活动已经取消。',actionId='check-activity';
  const body={tool:'fetch_page',status:'succeeded',output:{text},actionId,args:{url:'https://example.test/activity'}};
  const eventId=store.enqueue('tool_result',body,'received-tool-result',NOW).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const receipt=appendNovel(store,{id:`tool-result:${actionId}`,at:NOW,sourceEventId:eventId,author:'runtime',kind:'tool_result',text:'查询已经完成。',knownBy:['character'],sourceIds:[],details:{...body,sourceEventId:eventId}});
  assert.ok(resolveFullMemoryEvidence(store,receipt.id,NOW),'the actual perceived tool receipt is known');
  assert.equal(resolveFullMemoryEvidence(store,`event:${eventId}`,NOW),undefined,'a running event alone is not knowledge');
  const ctx=context([receipt]);ctx.trigger={id:eventId,kind:'tool_result',body,createdAt:NOW};
  const prepared=prepareCharacterPrompt(ctx);
  const bound=bindSubjectiveEvidence(store,prepared.evidence,[{text}],NOW,{requireDirect:true});
  assert.deepEqual(bound.sourceIds,[receipt.id]);
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,undefined,NOW,{allowSingleCurrent:true}),bound);
});

test('a tool completed during sleep only gains evidence authority through its later perception receipt',t=>{
  const store=fixture(t),text='售票页面显示当天已经没有余票。',actionId='check-tickets';
  const body={tool:'fetch_page',status:'succeeded',output:{text},actionId,args:{url:'https://example.test/tickets'}};
  const eventId=store.enqueue('tool_result',body,'tool-finished-during-sleep',NOW-60_000).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const unperceived=appendNovel(store,{id:`tool-result:${actionId}`,at:NOW-60_000,sourceEventId:eventId,author:'runtime',kind:'tool_result',text:'查询已经完成。',knownBy:[],sourceIds:[],details:{...body,sourceEventId:eventId}});
  const perceived=appendNovel(store,{id:`tool-perceived:${actionId}`,at:NOW,sourceEventId:eventId,author:'runtime',kind:'tool_result',text:'现在查看先前的查询结果。',knownBy:['character'],sourceIds:[eventId],details:{...body,originalAt:NOW-60_000}});
  assert.equal(resolveFullMemoryEvidence(store,unperceived.id,NOW),undefined);
  assert.ok(resolveFullMemoryEvidence(store,perceived.id,NOW));
  const ctx=context([perceived]);ctx.trigger={id:eventId,kind:'tool_result',body,createdAt:NOW-60_000};
  const prepared=prepareCharacterPrompt(ctx);
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text}],NOW,{requireDirect:true}).sourceIds,[perceived.id]);
});

test('final attention fitting removes the right to quote omitted experiences and revise omitted views',t=>{
  const store=fixture(t),hidden='只有早先那次记录才提到的蓝色纸船。';
  const entries=Array.from({length:24},(_,i)=>perception(store,`large-${i}`,(i===0?hidden:`这是后来第${i}次观察。`)+'我留意周围的光线与声音，继续手里的事情。'.repeat(90),NOW-100_000+i));
  const oldView='我原先担心她不愿意理解这件事。';
  const ctx=context(entries);
  ctx.workingMemory={briefs:[],attentionCue:'',budget:{windowTokens:64_000,outputReserveTokens:2000,safetyTokens:1000,attentionTokens:1200}} as any;
  ctx.understandings={subjects:[{subject:'小岚',kind:'person',latestAt:NOW-100_000,latest:oldView+'回顾以往的感受。'.repeat(260),latestContent:'complete',latestOriginalChars:oldView.length+2080,recent:[]}],omitted:0};
  const prepared=prepareCharacterPrompt(ctx);
  assert.equal(prepared.prompt.includes(hidden),false);assert.equal(prepared.materialSelection.experienceIds.includes(entries[0].id),false);
  assert.throws(()=>selectSubjectiveEvidence(prepared.evidence,[{text:hidden}]),/实际看到/);
  assert.equal(prepared.input.understandings.subjects.length,0,'the oversized old view is omitted as a whole');
  const turn:CharacterTurn={psychology:{text:'我要先回想。',understandings:[{subject:'小岚',kind:'person',text:'我准备重新理解她。',corrects:oldView}]},speech:[],actions:[],nextWakeMinutes:30};
  assert.throws(()=>validateSubjectiveRevisions(turn,prepared),/尚未在本轮展开/);
});

test('revoked and unread inputs cannot be rebound merely because an earlier catalog held their quotation',t=>{
  const store=fixture(t),origin=perception(store,'once-visible','她告诉我一个不想再提的细节。');
  const prepared=prepareCharacterPrompt(context([origin]));
  assert.deepEqual(bindSubjectiveEvidence(store,prepared.evidence,[{text:origin.text}],NOW).sourceIds,[origin.id]);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(origin.id,'forgotten',NOW+1);
  assert.throws(()=>bindSubjectiveEvidence(store,prepared.evidence,[{text:origin.text}],NOW+1),/不可见/);
  const unread=store.enqueue('user_message',{text:'还没有查看的秘密。'},'unread',NOW).eventId;
  const message=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in','还没有查看的秘密。',?,?)").run(unread,NOW,unread);
  store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(unread,Number(message.lastInsertRowid),NOW,'deep','deep_sleep');
  assert.throws(()=>bindSubjectiveEvidence(store,{items:[{text:'还没有查看的秘密。',source:'user',sourceIds:[`event:${unread}`],current:true}]},[{text:'还没有查看的秘密。'}],NOW,{currentUserEventId:unread}),/不可见/);
});
