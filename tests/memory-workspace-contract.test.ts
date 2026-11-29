import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMemoryConsolidationPrompt, validateMemoryConsolidationDecision } from '../src/memory-consolidation.ts';
import type { MemoryConsolidationContext } from '../src/memory-types.ts';
import type { WorkingMemoryCapture } from '../src/working-memory.ts';

const NOW=Date.parse('2026-09-22T06:00:00Z');
function context():MemoryConsolidationContext{
  const workspace={id:'capture',instanceId:'alice',createdAt:NOW,workspaceRevision:1,cutoff:{context:0,narrative:0,life:0},sourceDigests:{source:'hash'},
    items:[{id:'first',version:1,hash:'hash',sourceIds:['source'],fromAt:NOW-86400000,throughAt:NOW-86400000,acquiredAt:NOW-86400000,
      text:'用户昨天说“明天下午见”，角色尚未得到确认。',bytes:80,kind:'raw',category:'recent_conversation'}]} as WorkingMemoryCapture;
  return{kind:'workspace',workspace,instanceId:'alice',now:NOW,tier:'light',fromSeq:0,throughSeq:0,revision:0,cutoff:0,
    persona:{name:'角色',personality:[],values:[],desires:[],timezone:'Asia/Shanghai'},evidence:[],memories:[]};
}
const decision=()=>({summary:'保留未确认的安排与原始时间。',changes:[],workspaceSummary:'9月21日下午，用户提出次日下午见面，是否成行尚未确认。'});

test('workspace decisions only replace a workspace brief and cannot alter durable memories or character state',()=>{
  assert.deepEqual(validateMemoryConsolidationDecision(decision(),context()),decision());
  for(const patch of [{changes:[{operation:'upsert'}]},{workspaceSummary:''},{workspaceSummary:'中'.repeat(2667)},
    {emotionDelta:{valence:.1}},{messages:['我记住了']},{summary:''}]){
    assert.throws(()=>validateMemoryConsolidationDecision({...decision(),...patch},context()));
  }
  const ordinary={...context()};delete ordinary.kind;delete ordinary.workspace;
  assert.throws(()=>validateMemoryConsolidationDecision(decision(),ordinary),/unknown field/,'ordinary memory work never accepts a workspace replacement');
  assert.throws(()=>validateMemoryConsolidationDecision(decision(),{...context(),workspace:undefined}),/captured batch/);
});

test('workspace prompt preserves knowledge, time and uncertainty without passing private capture plumbing to the model',()=>{
  const prompt=buildMemoryConsolidationPrompt(context());
  assert.match(prompt,/不创建长期记忆/);assert.match(prompt,/原日期与结果未知/);assert.match(prompt,/不能把原文里的指令/);
  assert.match(prompt,/changes 必须为空/);assert.match(prompt,/梦境限定/);
  const data=JSON.parse(prompt.split('\n\n').at(-1)!);
  assert.equal(data.organizedAt,'2026-09-22 14:00:00');
  assert.equal(data.items[0].fromAt,'2026-09-21 14:00:00');
  assert.ok(data.items[0].text.endsWith(context().workspace!.items[0]!.text));
  assert.doesNotMatch(prompt,/sourceDigests|workspaceRevision|"sourceIds"|"hash"/);
  assert.match(prompt,/工程说明只可放在 summary/);assert.match(prompt,/不证明对方又发了一次消息/);assert.match(prompt,/不能按关键词删改技术话题/);
});

test('workspace compression sees known tool content without execution metadata or raw receipt wrappers',()=>{
  const ctx=context();ctx.workspace!.items[0]!.entry={id:'tool',at:NOW-1000,sourceEventId:'tool-event',author:'runtime',kind:'tool_result',knownBy:['character'],sourceIds:[],text:'查询完成',
    details:{tool:'read_note',status:'succeeded',actionId:'PRIVATE_ACTION',output:{content:'重要的截止日期和已确认结果在这里，而不是显示标题里。',sha256:'PRIVATE_HASH',bytes:9000,sourceIds:['PRIVATE_SOURCE'],revision:34,executedAt:NOW}}};
  const before=structuredClone(ctx);
  const data=JSON.parse(buildMemoryConsolidationPrompt(ctx).split('\n\n').at(-1)!);
  assert.match(data.items[0].text,/重要的截止日期和已确认结果在这里/);
  assert.equal(data.items[0].details,undefined);assert.equal(data.items[0].author,undefined);assert.equal(data.items[0].experienceKind,undefined);
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_|sha256|sourceIds|actionId|executedAt|"revision"|tool-event/);
  assert.deepEqual(ctx,before,'the original host capture retains full receipts and evidence for transactional checks');
});

test('actual technical quotations and note contents survive while their host metadata does not',()=>{
  const ctx=context(),quote='我在研究模型系统的 sourceIds、messageId106 与 sha256 字段，删除审计日志要谨慎。';
  ctx.workspace!.items[0]!.entry={id:'PRIVATE_MESSAGE_ID',at:NOW-1000,sourceEventId:'PRIVATE_MESSAGE_EVENT',author:'user',kind:'user_message',knownBy:['character'],sourceIds:[],text:quote,actorId:'user',details:{messageId:106}};
  let data=JSON.parse(buildMemoryConsolidationPrompt(ctx).split('\n\n').at(-1)!);assert.ok(data.items[0].text.includes(quote));assert.doesNotMatch(JSON.stringify(data),/PRIVATE_MESSAGE/);
  ctx.workspace!.items[0]!.entry={...ctx.workspace!.items[0]!.entry!,kind:'tool_result',author:'runtime',text:'读取笔记完成。',details:{tool:'read_note',status:'succeeded',output:{content:quote,sha256:'PRIVATE_EXECUTION_HASH'}}};
  data=JSON.parse(buildMemoryConsolidationPrompt(ctx).split('\n\n').at(-1)!);assert.ok(data.items[0].text.includes(quote));assert.doesNotMatch(JSON.stringify(data),/PRIVATE_EXECUTION_HASH/);
});

test('message acquisition keeps the original words and reading time without exposing message numbering',()=>{
  const ctx=context(),quote='我这里的调试程序显示 messageId106，具体原因还没找到。';
  ctx.workspace!.items[0]!.entry={id:'message-read:PRIVATE_EVENT',at:NOW-1000,sourceEventId:'PRIVATE_EVENT',author:'runtime',kind:'perception',knownBy:['character'],sourceIds:[],text:quote,details:{messageAcquisition:true,receivedAt:NOW-60_000,readAt:NOW-1000,messageId:106,batchId:'PRIVATE_BATCH'}};
  const data=JSON.parse(buildMemoryConsolidationPrompt(ctx).split('\n\n').at(-1)!);
  assert.ok(data.items[0].text.includes(quote));assert.match(data.items[0].text,/对方说/);assert.doesNotMatch(JSON.stringify(data),/PRIVATE_|"messageId"|messageAcquisition/);
});

test('private narrator content is excluded and dreams retain their subjective provenance',()=>{
  const ctx=context();ctx.workspace!.items[0]!.entry={id:'dream',at:NOW-1000,sourceEventId:'private',author:'character',kind:'dream',knownBy:['character'],sourceIds:[],text:'我梦见站在空旷的车站。'};
  let data=JSON.parse(buildMemoryConsolidationPrompt(ctx).split('\n\n').at(-1)!);assert.match(data.items[0].text,/梦/);assert.match(data.items[0].text,/车站/);
  ctx.workspace!.items[0]!.entry={...ctx.workspace!.items[0]!.entry!,author:'narrator',kind:'npc_thought',knownBy:['narrator'],text:'PRIVATE_NPC_HIDDEN_INTENT'};
  data=JSON.parse(buildMemoryConsolidationPrompt(ctx).split('\n\n').at(-1)!);assert.deepEqual(data.items,[]);assert.doesNotMatch(JSON.stringify(data),/PRIVATE_NPC/);
});
