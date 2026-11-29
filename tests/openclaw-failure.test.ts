import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, readdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { classifyOpenClawFailure, OpenClawError, OpenClawProvider, parseOpenClawEnvelope } from '../src/providers/openclaw.ts';
import { completeFailureDiagnostic, readTurnDiagnostic } from '../src/providers/openclaw-diagnostics.ts';
import type { MemoryConsolidationContext } from '../src/memory-types.ts';

test('upstream errors expose only fixed categories and numeric HTTP status', () => {
  const cases = [
    ['', '[transport] status=504 elapsedMs=69000\nError: 504 Gateway Timeout Bearer private-token', { category: 'request_timeout', httpStatus: 504 }],
    [JSON.stringify({ error: { status_code: 400, code: 'context_length_exceeded', message: 'private conversation content' } }), '', { category: 'context_limit', httpStatus: 400 }],
    ['', 'API request timed out. Headers: Bearer private-token', { category: 'request_timeout' }],
    ['', 'Error: 429 rate limit reached', { category: 'rate_limit', httpStatus: 429 }],
    [JSON.stringify({ error: { status: 401, message: 'private key' } }), '', { category: 'authentication', httpStatus: 401 }],
    ['', 'HTTP/2 403 Forbidden private-account', { category: 'authorization', httpStatus: 403 }],
    ['', 'Error: 503 provider overloaded', { category: 'provider_unavailable', httpStatus: 503 }],
    [JSON.stringify({error:{code:'insufficient_credits',message:'private account'}}), 'HTTP 402', {category:'insufficient_credits',httpStatus:402}],
    [JSON.stringify({error:{code:'other'}}), 'HTTP 402', {category:'request_rejected',httpStatus:402}],
    ['', 'Error: 400 Invalid request.', { category: 'request_rejected', httpStatus: 400 }],
    ['', 'TypeError: fetch failed ECONNRESET private-endpoint', { category: 'network' }],
    ['', 'model input includes 400 photographs, token count 504, private data', { category: 'unknown' }],
    [JSON.stringify({ error: { status_code: 'sk-secret', code: 'private dynamic code' } }), '', { category: 'unknown' }],
  ] as const;
  for (const [stdout, stderr, expected] of cases) {
    const result = classifyOpenClawFailure(stdout, stderr);
    assert.deepEqual(result, expected);
    assert.doesNotMatch(JSON.stringify(result), /private|Bearer|sk-secret|conversation/);
  }
});

test('structured incomplete run retains safe upstream classification without private error fields', () => {
  assert.throws(() => parseOpenClawEnvelope(JSON.stringify({ payloads: [], meta: { stopReason: 'error', error: { statusCode: 504, message: 'Gateway timeout; Bearer private-secret', request: { messages: ['private conversation'] } } } })), (error: any) => {
    assert.equal(error.code, 'INCOMPLETE_RUN');
    assert.deepEqual(error.diagnostic, { category: 'request_timeout', httpStatus: 504, stopReason: 'error' });
    assert.match(error.message, /category=request_timeout, httpStatus=504/);
    assert.doesNotMatch(JSON.stringify(error), /private-secret|private conversation|Bearer/);
    return true;
  });
});

test('invalid host payloads expose bounded shape metadata without claiming unverified tool isolation', () => {
  for (const payloads of [[], [{ text: 'private-one' }, { text: 'private-two' }], [{ text: null }], [null]]) {
    assert.throws(() => parseOpenClawEnvelope(JSON.stringify({ payloads, meta: { durationMs: 18, stopReason: 'stop',
      agentMeta: { usage: { input: 30, output: 12 } }, systemPrompt: 'private-host-context' } })), (error: any) => {
      assert.equal(error.code, 'INVALID_OUTPUT');
      assert.deepEqual(error.usage, { inputTokens: 30, outputTokens: 12 });
      assert.deepEqual(error.raw, { failureKind: 'envelope', durationMs: 18, stopReason: 'stop', payloadCount: payloads.length,
        payloadTextBytes: payloads.map(item => typeof item?.text === 'string' ? Buffer.byteLength(item.text) : null) });
      assert.equal(error.raw.exposedTools, undefined);
      assert.doesNotMatch(JSON.stringify(error), /private-/);
      return true;
    });
  }
});

test('failed command persists useful classification in the safe error message without forwarding stderr', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-failure-classification-'));
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture', env: { TOKENER_API_KEY: 'fixture-only' },
    runCommand: async () => ({ code: 1, stdout: '', stderr: 'transport status=504 elapsedMs=69000\nError: 504 Gateway Timeout\nAuthorization: Bearer private-secret\n{"messages":["private conversation"]}' }) });
  const context: MemoryConsolidationContext = { instanceId: 'fixture', now: 1, fromSeq: 0, throughSeq: 1, cutoff: 0, revision: 0, persona: { name: 'test', personality: [], values: [], desires: [] }, evidence: [], memories: [] };
  try {
    await assert.rejects(provider.consolidateMemory(context), (error: any) => {
      assert.equal(error.code, 'RUN_FAILED');
      assert.deepEqual(error.diagnostic, { category: 'request_timeout', httpStatus: 504, maxOutputTokens: 8192, contextWindow: 32768 });
      assert.match(error.message, /category=request_timeout, httpStatus=504/);
      assert.doesNotMatch(error.message, /private-secret|private conversation|Bearer/);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

const memoryContext: MemoryConsolidationContext = { instanceId: 'fixture', now: 1, fromSeq: 0, throughSeq: 1, cutoff: 0, revision: 0,
  persona: { name: 'test', personality: [], values: [], desires: [] }, evidence: [], memories: [] };

test('Zhipu HTTP 429 distinguishes account arrears from temporary rate limits', async () => {
  for (const [code, category] of [['1113', 'insufficient_credits'], ['1302', 'rate_limit']]) {
    const provider = new OpenClawProvider({ stateRoot: '/unused', modelId: 'glm-5', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      env: { ZHIPU_API_KEY: 'fixture' }, requestCompletion: async () => Response.json({ error: { code } }, {status: 429}) });
    await assert.rejects(provider.consolidateMemory(memoryContext), (error: OpenClawError) =>
      error.diagnostic?.category === category && error.diagnostic.httpStatus === 429);
  }
  assert.equal(classifyOpenClawFailure('{"error":{"code":"1113"}}', 'HTTP 429', 'tokener').category, 'rate_limit');
});

test('the local command watchdog is classified as a timeout before its isolated diagnostics are removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-watchdog-diagnostic-'));
  let calls = 0;
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture', maxTokens: 8192, contextWindow: 1000000,
    env: { TOKENER_API_KEY: 'fixture-only' }, runCommand: async () => {
      calls++;
      throw new OpenClawError('TIMEOUT', 'private transport diagnostic must not survive');
    } });
  try {
    await assert.rejects(provider.consolidateMemory(memoryContext), (error: any) => {
      assert.equal(error.code, 'TIMEOUT');
      assert.deepEqual(error.diagnostic, { category: 'request_timeout', stopReason: 'timeout', maxOutputTokens: 8192, contextWindow: 1000000 });
      assert.match(error.message, /模型服务请求超时/);
      assert.doesNotMatch(error.message, /private|上下文上限|输出长度上限/);
      return true;
    });
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an empty host payload with confirmed upstream failure does not become a format-correction retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-empty-envelope-'));
  try {
    for (const failed of [true, false]) {
      const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture', env: { TOKENER_API_KEY: 'fixture-only' },
        runCommand: async request => {
          const path = join(request.env.OPENCLAW_STATE_DIR!, 'agents', 'main', 'agent');
          await mkdir(path, { recursive: true });
          const db = new DatabaseSync(join(path, 'openclaw-agent.sqlite'));
          db.exec('CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT)');
          const sessionId = request.args[request.args.indexOf('--session-id') + 1];
          db.prepare('INSERT INTO transcript_events VALUES (?,?,?)').run(sessionId, 1, JSON.stringify({ message: {
            role: 'assistant', stopReason: failed ? 'error' : 'stop',
            ...(failed ? { errorMessage: 'Error: 520 provider failure; Authorization: Bearer private-token' } : {}),
            content: 'private-model-content', usage: { input: 12, output: failed ? 0 : 4 },
          } }));
          db.close();
          return { code: 0, stdout: JSON.stringify({ payloads: [], meta: { durationMs: 10, stopReason: 'stop' } }),
            stderr: failed ? '' : 'earlier transient fetch failed ECONNRESET' };
        } });
      await assert.rejects(provider.consolidateMemory(memoryContext), (error: any) => {
        assert.equal(error.code, failed ? 'INCOMPLETE_RUN' : 'INVALID_OUTPUT');
        assert.equal(error.raw.failureKind, 'envelope');
        assert.equal(error.raw.payloadCount, 0);
        if (failed) {
          assert.equal(error.diagnostic.category, 'provider_unavailable');
          assert.equal(error.diagnostic.httpStatus, 520);
          assert.equal(error.diagnostic.stopReason, 'error');
        } else assert.equal(error.diagnostic, undefined, 'an earlier retry must not erase final success evidence');
        assert.doesNotMatch(JSON.stringify(error), /private-token|private-model-content|Bearer/);
        assert.doesNotMatch(error.message, /private-token|private-model-content|Bearer/);
        return true;
      });
      assert.deepEqual(await readdir(root), []);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('model output truncation is distinct from input pressure and arbitrary quoted stop reasons', () => {
  for (const key of ['stopReason', 'finish_reason', 'finishReason']) {
    assert.deepEqual(classifyOpenClawFailure(JSON.stringify({ meta: { [key]: 'length', agentMeta: { usage: { input: 24000, output: 8192, secret: 'not retained' } } } }), ''),
      { category: 'output_limit', stopReason: 'length', tokenUsage: { inputTokens: 24000, outputTokens: 8192 } });
  }
  assert.deepEqual(classifyOpenClawFailure('', 'incomplete turn detected: runId=fixture sessionId=fixture provider=fixture/fixture stopReason=length payloads=0'), { category: 'output_limit', stopReason: 'length' });
  assert.deepEqual(classifyOpenClawFailure('', 'admitted provider attempt route=compact_only estimatedPromptTokens=26633 promptBudgetBeforeReserve=24576'), { category: 'unknown' });
  assert.deepEqual(classifyOpenClawFailure(JSON.stringify({ payloads: [{ text: 'HTTP 504 stopReason=length private prompt' }], meta: {} }), ''), { category: 'unknown' });
  assert.deepEqual(classifyOpenClawFailure('', 'user said stopReason=length'), { category: 'unknown' });
  assert.deepEqual(classifyOpenClawFailure(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: 'private truncated output' } }], usage: { prompt_tokens: 12, completion_tokens: 8192 } }), ''),
    { category: 'output_limit', stopReason: 'length', tokenUsage: { inputTokens: 12, outputTokens: 8192 } });
  assert.deepEqual(classifyOpenClawFailure('{"meta":{"stopReason":"length"}}', '[runtime] context window limit=32768; current input=24000'), { category: 'output_limit', stopReason: 'length' });
  assert.deepEqual(classifyOpenClawFailure('', '[runtime] context window limit=32768; current input=24000'), { category: 'unknown' });
  assert.deepEqual(classifyOpenClawFailure('', '[runtime] maximum context length=32768'), { category: 'unknown' });
  assert.deepEqual(classifyOpenClawFailure('{"error":"prompt is too long"}', ''), { category: 'context_limit' });
  assert.deepEqual(completeFailureDiagnostic({ category: 'unknown', stopReason: 'error' }, { stopReason: 'length' }, { maxOutputTokens: 8192, contextWindow: 1000000 }),
    { category: 'output_limit', stopReason: 'length', maxOutputTokens: 8192, contextWindow: 1000000 });
  assert.equal(completeFailureDiagnostic({ category: 'authentication', httpStatus: 401, stopReason: 'error' }, { stopReason: 'length' }, { maxOutputTokens: 8192 }).category, 'authentication');
});

test('an incomplete JSON envelope retains only safe stop reason and token counts', () => {
  assert.throws(() => parseOpenClawEnvelope(JSON.stringify({ payloads: [], meta: { stopReason: 'length', agentMeta: { usage: { input: 24000, output: 8192, total: 32192, prompt: 'private prompt' } } } })), (error: any) => {
    assert.equal(error.diagnostic.category, 'output_limit');
    assert.match(error.message, /输出长度上限/);
    assert.deepEqual(error.diagnostic.tokenUsage, { inputTokens: 24000, outputTokens: 8192, totalTokens: 32192 });
    assert.doesNotMatch(JSON.stringify(error), /private prompt/);
    return true;
  });
});

test('private turn log restores a swallowed length failure and is removed before returning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-turn-diagnostic-'));
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture', maxTokens: 8192, contextWindow: 1000000,
    env: { TOKENER_API_KEY: 'fixture-only' }, runCommand: async request => {
      const config = JSON.parse(await readFile(request.env.OPENCLAW_CONFIG_PATH!, 'utf8'));
      const sessionId = request.args[request.args.indexOf('--session-id') + 1];
      assert.equal(config.logging.file, join(request.env.OPENCLAW_STATE_DIR!, 'diagnostic.log'));
      await writeFile(config.logging.file, [
        { 1: 'arbitrary user text stopReason=length Authorization: Bearer private-secret' },
        { 1: `incomplete turn detected: runId=fixture sessionId=${sessionId} provider=fixture/fixture stopReason=length payloads=0 private-secret` },
        { 1: '[completions] clamp_max_tokens provider=fixture api=openai-completions model=fixture requested=8192 output=6144' },
        { 1: 'incomplete turn detected: runId=fixture sessionId=other-session provider=fixture/fixture stopReason=error payloads=0' },
      ].map(line => JSON.stringify(line)).join('\n'));
      return { code: 1, stdout: '', stderr: "Agent couldn't generate a response. private-secret" };
    } });
  try {
    await assert.rejects(provider.consolidateMemory(memoryContext), (error: any) => {
      assert.equal(error.code, 'RUN_FAILED');
      assert.deepEqual(error.diagnostic, { category: 'output_limit', maxOutputTokens: 8192, contextWindow: 1000000, stopReason: 'length', effectiveMaxOutputTokens: 6144 });
      assert.match(error.message, /输出长度上限/);
      assert.doesNotMatch(error.message, /private|Bearer|密钥|凭证/);
      return true;
    });
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('turn diagnostics refuse symlinks and never borrow a different session failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-diagnostic-scope-'));
  try {
    const other = join(root, 'other.log');
    await writeFile(other, JSON.stringify({ 1: 'incomplete turn detected: runId=fixture sessionId=fixture stopReason=length' }));
    await symlink(other, join(root, 'diagnostic.log'));
    assert.deepEqual(await readTurnDiagnostic(root, 'fixture'), {});
    await rm(join(root, 'diagnostic.log'));
    await writeFile(join(root, 'diagnostic.log'), JSON.stringify({ 1: 'incomplete turn detected: runId=fixture sessionId=other-session stopReason=length' }));
    assert.deepEqual(await readTurnDiagnostic(root, 'fixture'), {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('isolated session lookup projects only the exact assistant stop reason and numeric usage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-session-diagnostic-'));
  try {
    const directory = join(root, 'agents', 'main', 'agent'); await mkdir(directory, { recursive: true });
    const database = new DatabaseSync(join(directory, 'openclaw-agent.sqlite'));
    database.exec('CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT)');
    const insert = database.prepare('INSERT INTO transcript_events VALUES (?,?,?)');
    insert.run('fixture', 1, JSON.stringify({ message: { role: 'user', content: 'private prompt', stopReason: 'error' } }));
    insert.run('fixture', 2, JSON.stringify({ message: { role: 'assistant', stopReason: 'length', content: 'private reasoning', usage: { input: 123, output: 8192, totalTokens: 8315, secret: 'private-token' } } }));
    insert.run('other', 3, JSON.stringify({ message: { role: 'assistant', stopReason: 'error', usage: { input: 999, output: 0 } } }));
    database.close();
    assert.deepEqual(await readTurnDiagnostic(root, 'fixture'), { stopReason: 'length', tokenUsage: { inputTokens: 123, outputTokens: 8192, totalTokens: 8315 } });
    assert.deepEqual(await readTurnDiagnostic(root, 'missing'), {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('context and output budgets follow explicit option, environment and conservative fallback precedence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-model-budgets-'));
  try {
    for (const [options, env, expected] of [
      [{}, {}, [8192, 32768]],
      [{}, { SSAI_MODEL_MAX_OUTPUT_TOKENS: '12288', SSAI_MODEL_CONTEXT_WINDOW: '1000000' }, [12288, 1000000]],
      [{ maxTokens: 8192, contextWindow: 131072 }, { SSAI_MODEL_MAX_OUTPUT_TOKENS: '16384', SSAI_MODEL_CONTEXT_WINDOW: '1000000' }, [8192, 131072]],
    ] as const) {
      const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture', ...options, env: { TOKENER_API_KEY: 'fixture-only', ...env }, runCommand: async request => {
        const config = JSON.parse(await readFile(request.env.OPENCLAW_CONFIG_PATH!, 'utf8'));
        assert.equal(config.models.providers.tokener.models[0].maxTokens, expected[0]);
        assert.equal(config.models.providers.tokener.models[0].contextWindow, expected[1]);
        assert.equal(config.agents.defaults.models['tokener/fixture'].params.maxTokens, expected[0]);
        return { code: 0, stdout: request.args[0] === '--version' ? 'fixture' : '{}', stderr: '' };
      } });
      const report = await provider.doctor() as any;
      assert.equal(report.maxOutputTokens, expected[0]); assert.equal(report.contextWindow, expected[1]);
    }
    for (const value of ['0', '-1', 'NaN', '1e6', '1.5']) assert.throws(() => new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, env: { SSAI_MODEL_CONTEXT_WINDOW: value } }), /positive integer/);
    assert.throws(() => new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture', maxTokens: 8192, contextWindow: 8192 }), /smaller/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed OpenClaw length termination survives its generic CLI failure without leaking output',
  { skip: process.env.SSAI_TEST_OPENCLAW !== '1', timeout: 90_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-length-wire-'));
    const requests: any[] = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body); requests.push(input);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }) + '\n\n');
      response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 123, completion_tokens: 8192, total_tokens: 8315 } }) + '\n\n');
      response.end('data: [DONE]\n\n');
    });
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const address = server.address(); assert.ok(address && typeof address !== 'string');
      const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', baseUrl: `http://127.0.0.1:${address.port}/v1`,
        timeoutMs: 45_000, maxTokens: 8192, contextWindow: 1000000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, TOKENER_API_KEY: 'private-fixture-token' } });
      await assert.rejects(provider.consolidateMemory(memoryContext), (error: any) => {
        assert.equal(error.diagnostic?.category, 'output_limit');
        assert.equal(error.diagnostic.stopReason, 'length');
        assert.equal(error.diagnostic.maxOutputTokens, 8192);
        assert.equal(error.diagnostic.contextWindow, 1000000);
        assert.deepEqual(error.diagnostic.tokenUsage, { inputTokens: 123, outputTokens: 8192, totalTokens: 8315 });
        assert.doesNotMatch(error.message, /private-fixture-token|<memory_consolidation/);
        return true;
      });
      assert.ok(requests.length >= 1);
      for (const request of requests) assert.equal(request.max_tokens ?? request.max_completion_tokens, 8192);
      assert.deepEqual(await readdir(root), []);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
