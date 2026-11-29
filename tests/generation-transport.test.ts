import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { OpenClawProvider, type OpenClawOptions, parseOpenClawEnvelope, runOpenClawCommand } from '../src/providers/openclaw.ts';
import type { NarratorContext, NarratorDecision, PerceptionContext } from '../src/narrative-types.ts';
import type { MemoryConsolidationContext } from '../src/memory-types.ts';

const now = Date.UTC(2026, 8, 23, 12);
const scene = { id: 'scene', seq: 1, at: now - 1000, sourceEventId: 'source-event', author: 'narrator' as const,
  kind: 'world' as const, text: '窗边的光线很亮。', knownBy: [], sourceIds: [] };
const narrator: NarratorContext = { instanceId: 'isolated-fixture', now, sleeping: false, reason: '光线变化',
  persona: { id: 'fixture', version: 1, name: '测试角色', identity: '摄影师', background: '住在海边。', personality: ['安静'], values: ['诚实'], desires: ['创作'],
    timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: 0, arousal: .2, energy: .8 } },
  mind: { location: '窗边', focus: '看书', intentions: [], updatedAt: now, drives: { curiosity: .3, shareDesire: .3, socialNeed: .2 } },
  chapters: [scene], cast: [], continuity: '独立的世界连续性。' };
const perception: PerceptionContext = { instanceId: narrator.instanceId, now, sleeping: false, persona: narrator.persona,
  mind: { location: '窗边', focus: '看书' }, cast: [], candidates: [scene] };
const memory: MemoryConsolidationContext = { instanceId: narrator.instanceId, now, fromSeq: 0, throughSeq: 2, revision: 0, cutoff: 0,
  persona: { name: '测试角色', personality: ['安静'], values: ['诚实'], desires: ['创作'] }, memories: [],
  evidence: [{ id: 'message-source', seq: 2, at: now - 100, kind: 'user_message', sourceEventId: 'message-event', sourceIds: [], text: '我生日是十一月四日。' }] };
const quiet: NarratorDecision = { summary: '世界暂无新的变化。', paragraphs: [], cast: [], continuity: '窗边仍然安静。', nextEventMinutes: 20 };
const unchanged = { summary: '已核对当前材料，没有需要新增的认识。', changes: [] };
const observed = { summary: '光线可以被看见。', observations: [{ text: '窗边的光线很亮。', sourceIds: ['scene'], sense: 'sight' }] };
function completion(content: unknown, extra: Record<string, unknown> = {}) {
  return { choices: [{ message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 120, completion_tokens: 30 }, ...extra };
}
function fixture(t: any, answer: (request: any) => unknown, options: Partial<OpenClawOptions> = {}) {
  const requests: any[] = [];
  const provider = new OpenClawProvider({ stateRoot: '/tmp/ssai-generation-unused', modelId: 'deepseek-v4-flash', contextWindow: 1_000_000,
    env: { TOKENER_API_KEY: 'test-key', HOME: '/private/host-home', UNRELATED_API_KEY: 'unrelated-secret' }, ...options,
    runCommand: async () => { throw Error('Pure generation must not start the native agent'); },
    requestCompletion: async (_url, init) => { const request = JSON.parse(String(init!.body)); requests.push(request); return Response.json(answer(request)); } });
  return { provider, requests };
}

test('custom narrator and perception use exact task data in independent plain requests without native host identity or tools', async t => {
  const { provider, requests } = fixture(t, request => completion(request.messages[1].content.includes('<narrator_context>') ? quiet : observed));
  assert.deepEqual((await provider.narrate(narrator)).decision, quiet);
  assert.deepEqual((await provider.perceive(perception)).decision, observed);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.model, 'deepseek-v4-flash'); assert.equal(request.stream, false);
    assert.deepEqual(request.response_format, { type: 'json_object' });
    assert.deepEqual(request.messages.map((message: any) => message.role), ['system', 'user']);
    assert.equal(request.tools, undefined); assert.equal(request.reasoning_effort, undefined);
    assert.doesNotMatch(JSON.stringify(request), /AGENTS\.md|Silent Replies|NO_REPLY|systemPromptReport|host-home|unrelated-secret/);
  }
  assert.match(requests[0].messages[1].content, /独立的世界连续性/);
  assert.doesNotMatch(requests[1].messages[1].content, /独立的世界连续性/);
});

test('only the next official GLM-5 narration after a confirmed truncation requests disabled thinking',async t=>{
  const official={modelId:'glm-5',baseUrl:'https://open.bigmodel.cn/api/paas/v4',env:{ZHIPU_API_KEY:'test-key'}};
  let calls=0;
  const {provider,requests}=fixture(t,request=>{
    if(++calls===1)return {choices:[{finish_reason:'length',message:{role:'assistant',content:'{'}}],usage:{completion_tokens:8192}};
    return completion(request.messages[1].content.includes('<perception_context>')?observed:quiet);
  },official);
  let previousError='';
  await assert.rejects(provider.narrate(narrator),(error:any)=>{
    assert.equal(error.diagnostic.category,'output_limit');previousError=error.message;return true;
  });
  assert.equal(calls,1);
  const next={...narrator,previousError};
  assert.deepEqual((await provider.narrate(next)).decision,quiet);
  assert.deepEqual(requests[1].thinking,{type:'disabled'});
  assert.match(requests[1].messages[0].content,/优先精简 continuity/);
  assert.deepEqual(requests[1].response_format,{type:'json_object'});
  assert.equal(requests[1].max_tokens,8192);
  await provider.perceive({...perception,previousError});
  await provider.narrate({...narrator,previousError:'sourceIds invalid: '+previousError});
  for(const wire of [requests[0],requests[2],requests[3]]){
    assert.equal(wire.thinking,undefined);assert.doesNotMatch(wire.messages[0].content,/优先精简 continuity/);
  }
  await provider.narrate({...narrator,previousOutputTruncated:true});
  assert.deepEqual(requests[4].thinking,{type:'disabled'});
  assert.doesNotMatch(requests[4].messages[1].content,/previousOutputTruncated/);
  for(const options of [{modelId:'glm-5'},{...official,modelId:'glm-5.1'}]){
    const other=fixture(t,()=>completion(quiet),options);
    await other.provider.narrate({...narrator,previousOutputTruncated:true});
    assert.equal(other.requests[0].thinking,undefined);
    assert.doesNotMatch(other.requests[0].messages[1].content,/previousOutputTruncated/);
    assert.doesNotMatch(other.requests[0].messages[0].content,/优先精简 continuity/);
  }
  const invalid=fixture(t,()=>completion({...quiet,nextEventMinutes:0}),official);
  await assert.rejects(invalid.provider.narrate(next),/nextEventMinutes/);
  assert.equal(invalid.requests.length,1);
});

test('Sonnet memory and independent review preserve configured reasoning, output limits and usage', async t => {
  const { provider, requests } = fixture(t, () => completion(unchanged), { modelId: 'claude-sonnet-5', reasoning: true, thinking: 'high', maxTokens: 8192 });
  assert.deepEqual(await provider.consolidateMemory(memory), { decision: unchanged, usage: { model: 'tokener/claude-sonnet-5', inputTokens: 120, outputTokens: 30 } });
  assert.deepEqual((await provider.reviewMemory(memory, unchanged)).decision, unchanged);
  for (const request of requests) {
    assert.equal(request.model, 'claude-sonnet-5'); assert.equal(request.reasoning_effort, 'high'); assert.equal(request.max_tokens, 8192);
    assert.equal(request.thinking, undefined); assert.equal(request.tools, undefined);
  }
  assert.match(requests[0].messages[1].content, /后台记忆巩固模块/);
  assert.match(requests[1].messages[1].content, /后台复核模型/);
});

test('strict generation fails closed on empty output, native calls, truncated output and unsupported protocol with one request each', async t => {
  const cases = [
    completion(''), completion('NO_REPLY'), completion(quiet, { choices: [] }),
    completion(quiet, { choices: [null] }), completion(quiet, { choices: [{ message: null, finish_reason: 'stop' }] }),
    completion(quiet, { choices: [{ message: { role: 'assistant', content: JSON.stringify(quiet) }, finish_reason: 'length' }] }),
    completion(quiet, { choices: [{ message: { role: 'assistant', content: JSON.stringify(quiet), tool_calls: [{ function: { name: 'browser' } }] }, finish_reason: 'stop' }] }),
  ];
  for (const value of cases) {
    const { provider, requests } = fixture(t, () => value);
    await assert.rejects(provider.narrate(narrator), (error: any) => {
      assert.ok(['INVALID_OUTPUT', 'INCOMPLETE_RUN'].includes(error.code));
      assert.equal(error.usage?.inputTokens, 120); assert.equal(error.usage?.outputTokens, 30);
      if (error.raw?.failureKind === 'envelope') assert.equal(error.raw?.exposedTools, undefined, 'unvalidated envelopes never claim tool isolation');
      return true;
    });
    assert.equal(requests.length, 1, 'no hidden retry or native-agent fallback');
  }
});

test('memory permits one exact JSON fence but rejects surrounding prose and preserves safe failure evidence', async t => {
  let output = '```json\n' + JSON.stringify(unchanged) + '\n```';
  const { provider, requests } = fixture(t, () => completion(output));
  assert.deepEqual((await provider.consolidateMemory(memory)).decision, unchanged);
  for (const text of ['private-prefix\n' + JSON.stringify(unchanged), JSON.stringify(unchanged) + '\n{}', JSON.stringify({ ...unchanged, emotionDelta: { energy: 1 } })]) {
    output = text;
    await assert.rejects(provider.consolidateMemory(memory), (error: any) => {
      assert.equal(error.code, 'INVALID_OUTPUT'); assert.equal(error.usage.inputTokens, 120);
      assert.ok(['json_syntax', 'contract'].includes(error.raw.failureKind)); assert.equal(error.raw.outputBytes, Buffer.byteLength(output));
      assert.doesNotMatch(JSON.stringify(error), /private-prefix|test-key/); return true;
    });
  }
  assert.equal(requests.length, 4);
});

test('direct generation still rejects invisible and invented evidence without weakening role validators', async t => {
  const { provider, requests } = fixture(t, request => completion(request.messages[1].content.includes('<perception_context>')
    ? { ...observed, observations: [{ ...observed.observations[0], sourceIds: ['not-provided'] }] }
    : { summary: '未经核对的生日', changes: [{ operation: 'upsert', key: 'person.birthday', layer: 'long', kind: 'user_fact', content: '生日是七月一日。', sourceIds: ['not-provided'], reason: '日期', confidence: 1, retention: 'stable', validUntil: null }] }));
  await assert.rejects(provider.perceive(perception), /supplied|source/);
  await assert.rejects(provider.consolidateMemory(memory), /character-visible evidence/);
  assert.equal(requests.length, 2);
});

test('direct JSON-mode rejection is surfaced safely rather than silently spending another request', async () => {
  let calls = 0;
  const provider = new OpenClawProvider({ stateRoot: '/tmp/ssai-generation-unused', modelId: 'claude-sonnet-5', env: { TOKENER_API_KEY: 'test-key' },
    requestCompletion: async () => { calls++; return Response.json({ error: { message: 'response_format unsupported; private request and test-key' } }, { status: 400 }); },
    runCommand: async () => { throw Error('must not fall back'); } });
  await assert.rejects(provider.consolidateMemory(memory), (error: any) => {
    assert.equal(error.diagnostic.category, 'request_rejected'); assert.equal(error.diagnostic.httpStatus, 400);
    assert.doesNotMatch(JSON.stringify(error), /private request|test-key/); return true;
  });
  assert.equal(calls, 1);
});

test('plain generation enforces its own configured input and output reserves before sending', async t => {
  const { provider, requests } = fixture(t, () => completion(quiet), { contextWindow: 9000, maxTokens: 8192 });
  await assert.rejects(provider.narrate(narrator), (error: any) => error.code === 'CONTEXT_LIMIT');
  assert.equal(requests.length, 0);
});

test('explicit CLI selection retains isolation and does not accept a successful but empty host payload as a quiet decision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-explicit-generation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const empty = { payloads: [], meta: { stopReason: 'stop', durationMs: 15, agentMeta: { usage: { input: 120, output: 30 } }, systemPromptReport: { tools: { entries: [] } } } };
  let calls = 0;
  const provider = new OpenClawProvider({ stateRoot: root, modelId: 'fixture', env: { TOKENER_API_KEY: 'test-key' }, generationTransport: 'openclaw',
    requestCompletion: async () => { throw Error('Explicit CLI selection must not use direct transport'); },
    runCommand: async () => { calls++; return { code: 0, stdout: JSON.stringify(empty), stderr: '' }; } });
  await assert.rejects(provider.narrate(narrator), (error: any) => {
    assert.equal(error.raw.failureKind, 'envelope'); assert.equal(error.raw.payloadCount, 0); assert.equal(error.raw.stopReason, 'stop'); return true;
  });
  assert.equal(calls, 1); assert.deepEqual(await readdir(root), []);
  assert.throws(() => parseOpenClawEnvelope(JSON.stringify(empty)), /exactly one OpenClaw text payload/);
});

// Actual installed CLI against a local synthetic provider; no credentials or
// external model service. This proves a mechanism, not the lost historical text.
test('installed agent filters a synthetic NO_REPLY into an empty successful payload',
  { skip: process.env.SSAI_TEST_OPENCLAW !== '1', timeout: 60_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'ssai-silent-payload-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    let requests = 0;
    const server = createServer(async (req, res) => {
      let body = ''; for await (const part of req) body += part;
      const wire = JSON.parse(body); requests++;
      assert.match(JSON.stringify(wire.messages), /Silent Replies/);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: wire.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'NO_REPLY' }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: wire.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const provider = new OpenClawProvider({ stateRoot: root, generationTransport: 'openclaw', modelId: 'fixture-model',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, timeoutMs: 45_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TOKENER_API_KEY: 'local-test-only' }, runCommand: runOpenClawCommand });
    await assert.rejects(provider.narrate(narrator), (error: any) => {
      assert.equal(error.raw?.failureKind, 'envelope'); assert.equal(error.raw?.payloadCount, 0);
      assert.equal(error.raw?.stopReason, 'stop'); assert.equal(error.usage?.outputTokens, 30); return true;
    });
    assert.equal(requests, 1);
    assert.deepEqual(await readdir(root), []);
  });
