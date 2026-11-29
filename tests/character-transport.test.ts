import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OpenClawProvider, parseCharacterCompletion } from '../src/providers/openclaw.ts';
import { buildCharacterPrompt, prepareCharacterPrompt } from '../src/character-narrative.ts';
import { estimateContextTokens, resolveContextBudget } from '../src/context-budget.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const now = Date.UTC(2026, 8, 21, 8);
const context: CharacterContext = {
  instanceId: 'hidden-instance-id', now,
  persona: { id: 'hidden-persona-id', version: 1, name: '林澈', identity: '自由摄影师', background: '住在海边。', personality: ['安静'], values: ['诚实'], desires: ['摄影'], timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: 0, arousal: .2, energy: .8 } },
  trigger: { id: 'hidden-event-id', kind: 'user_message', createdAt: now, body: { text: '今天怎么样？' } },
  state: { version: 1, updatedAt: now, emotion: { valence: 0, arousal: .2, energy: .8 }, relationship: { trust: .3, familiarity: .2, affinity: .1 }, goals: [] },
  memories: [], recentMessages: [], availableTools: ['read_note'],
  narrative: { sleeping: false, cast: [], recentExperience: [], mind: { location: '窗边', focus: '休息', intentions: [], updatedAt: now, drives: { curiosity: .3, shareDesire: .3, socialNeed: .2 } } },
};
const turn = { psychology: { text: '窗边很安静。' }, speech: [{ to: 'user', text: '还不错。' }], actions: [], nextWakeMinutes: 15 };
const completion = (content = JSON.stringify(turn), finish_reason: unknown = 'stop') => ({
  choices: [{ message: { role: 'assistant', content }, finish_reason }], usage: { prompt_tokens: 14, completion_tokens: 8, total_tokens: 22 },
});
const options = { stateRoot: '/tmp/ssai-unused-character-transport', modelId: 'fixture-model', env: { TOKENER_API_KEY: 'fixture-key', ANTHROPIC_API_KEY: 'unrelated-secret', HOME: '/private/host-home' } };

function assertCharacterMessages(messages: Array<{role: string; content: string}>, ctx: CharacterContext): void {
  assert.deepEqual(messages.map(message => message.role), ['system', 'user']);
  const prepared = prepareCharacterPrompt(ctx), consumed = [0, 0], original: string[] = [];
  let previousEnd = 0;
  for (const section of prepared.sections) {
    assert.equal(section.start, previousEnd, 'trusted sections cover the complete audit prompt');
    const index = section.id === 'rules' || section.authority==='persona' ? 0 : 1, size = section.end - section.start;
    const actual = messages[index].content.slice(consumed[index], consumed[index] + size);
    assert.equal(actual, prepared.prompt.slice(section.start, section.end), `${section.path} stays in its trusted role without changes`);
    original.push(actual); consumed[index] += size; previousEnd = section.end;
  }
  assert.equal(original.join(''), prepared.prompt, 'reinterleaving the role slices reconstructs the complete prompt byte-for-byte');
  assert.deepEqual(consumed, messages.map(message => message.content.length), 'neither role appends duplicate text');
  assert.equal(previousEnd, prepared.prompt.length);
  assert.equal(messages[0].content.includes(String(ctx.trigger.body.text)), false, 'user input never becomes system rules');
  assert.equal(messages[1].content.includes(String(ctx.trigger.body.text)), true);
  assert.ok(messages[0].content.startsWith('【你的身份】\n你是'+ctx.persona.name+'。'), 'the authored identity opens the system message');
}

test('character transport sends only the exact projected prompt and never starts a native agent', async () => {
  let calls = 0;
  const provider = new OpenClawProvider({ ...options, maxTokens: 1234, runCommand: async () => { throw new Error('Native host must not start'); },
    requestCharacter: async (url, init) => {
      calls++;
      assert.equal(url, 'https://api.tokener.ai/v1/chat/completions');
      assert.deepEqual(init!.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer fixture-key' });
      assert.equal(init!.redirect, 'error');
      const body = JSON.parse(String(init!.body));
      const {messages, ...settings} = body;
      assert.deepEqual(settings, { model: 'fixture-model', max_tokens: 1234, stream: false, response_format: { type: 'json_object' } });
      assertCharacterMessages(messages, context);
      assert.doesNotMatch(String(init!.body), /unrelated-secret|fixture-key|private\/host-home|AGENTS\.md|systemPromptReport/);
      return Response.json(completion());
    } });
  const result = await provider.decideCharacter(context);
  assert.deepEqual(result.turn, turn);
  assert.deepEqual(result.usage, { model: 'tokener/fixture-model', inputTokens: 14, outputTokens: 8 });
  assert.equal((result.raw as any).exposedTools, 0);
  assert.equal(calls, 1);
});

test('character transport accepts an exact prompt above the former byte cap when its model token budget fits', async () => {
  const budget = resolveContextBudget({ contextWindow: 262144, maxOutputTokens: 1234, incomingReserveTokens: 1024 }, {});
  const large: CharacterContext = { ...context,
    trigger: { ...context.trigger, body: { text: '我看到的景色。'.repeat(6000) } },
    workingMemory: { revision: 1, briefs: [], budget },
  };
  const prompt = buildCharacterPrompt(large);
  assert.ok(Buffer.byteLength(prompt) > 96 * 1024);
  assert.ok(estimateContextTokens(prompt) <= budget.inputCapacityTokens);
  let calls = 0;
  const provider = new OpenClawProvider({ ...options, contextWindow: budget.windowTokens, maxTokens: 1234,
    runCommand: async () => { throw new Error('Native host must not start'); },
    requestCharacter: async (_url, init) => {
      calls++;
      assertCharacterMessages(JSON.parse(String(init!.body)).messages, large);
      assert.doesNotMatch(String(init!.body), /unrelated-secret|fixture-key|private\/host-home|hidden-instance-id|hidden-persona-id|hidden-event-id/);
      return Response.json(completion());
    },
  });
  assert.deepEqual((await provider.decideCharacter(large)).turn, turn);
  assert.equal(calls, 1);
});

test('character transport rejects a prompt beyond the actual model window after output and safety reserves', async () => {
  // A larger assembly snapshot must not override the adapter's real capacity.
  const budget = resolveContextBudget({ contextWindow: 262144, maxOutputTokens: 1234, incomingReserveTokens: 1024 }, {});
  const large: CharacterContext = { ...context,
    trigger: { ...context.trigger, body: { text: '我看到的景色。'.repeat(6000) } },
    workingMemory: { revision: 1, briefs: [], budget },
  };
  let calls = 0;
  const promptTokens = estimateContextTokens(buildCharacterPrompt(large));
  // The raw prompt fits the window; its requested output and safety reserve
  // make it exactly one estimated token too large to send.
  const window = promptTokens + 8192 + budget.safetyTokens - 1;
  const provider = new OpenClawProvider({ ...options, contextWindow: window, maxTokens: 8192,
    requestCharacter: async () => { calls++; return Response.json(completion()); },
  });
  await assert.rejects(provider.decideCharacter(large), (error: any) => {
    assert.equal(error.code, 'CONTEXT_LIMIT');
    assert.match(error.message, /token budget.*output and safety/);
    assert.doesNotMatch(JSON.stringify(error), /我看到|fixture-key/);
    return true;
  });
  assert.equal(calls, 0);
  const exact = new OpenClawProvider({ ...options, contextWindow: window + 1, maxTokens: 8192,
    requestCharacter: async () => { calls++; return Response.json(completion()); },
  });
  await exact.decideCharacter(large);
  assert.equal(calls, 1);
});

test('character completion rejects truncation, unknown stops and native tool/media responses', () => {
  for (const reason of ['length', 'max_tokens', 'tool_calls', 'error', null, 'private-stop']) {
    assert.throws(() => parseCharacterCompletion(completion(JSON.stringify(turn), reason), 'tokener/fixture-model', 12), (error: any) => {
      assert.equal(error.code, 'INCOMPLETE_RUN');
      assert.deepEqual(error.usage, { model: 'tokener/fixture-model', inputTokens: 14, outputTokens: 8 });
      if (reason === 'length' || reason === 'max_tokens') assert.equal(error.diagnostic.category, 'output_limit');
      assert.doesNotMatch(JSON.stringify(error), /private-stop/);
      return true;
    });
  }
  for (const extra of [{ tool_calls: [{ id: 'native-tool' }] }, { function_call: {} }, { audio: {} }, { images: [] }, { refusal: 'cannot' }, { content: [{ type: 'text', text: '{}' }] }]) {
    const data = completion(); Object.assign(data.choices[0].message, extra);
    assert.throws(() => parseCharacterCompletion(data, 'fixture-model', 1));
  }
  assert.throws(() => parseCharacterCompletion({ ...completion(), choices: [] }, 'fixture-model', 1));
  assert.throws(() => parseCharacterCompletion({ ...completion(), choices: [completion().choices[0], completion().choices[0]] }, 'fixture-model', 1));
});

test('reasoning and cache token detail preserves reported zero and missing remains unknown',()=>{
  const raw=completion();
  const reported={...raw,usage:{...raw.usage,completion_tokens_details:{reasoning_tokens:0},prompt_tokens_details:{cached_tokens:10}}};
  const parsed=parseCharacterCompletion(reported,'fixture',1);
  assert.equal(parsed.usage?.reasoningTokens,0);assert.equal(parsed.usage?.cachedInputTokens,10);
  assert.equal(parseCharacterCompletion(raw,'fixture',1).usage?.reasoningTokens,undefined);
  const invalid={...raw,usage:{...raw.usage,completion_tokens_details:{reasoning_tokens:-1},prompt_tokens_details:{cached_tokens:'10'}}};
  assert.equal(parseCharacterCompletion(invalid,'fixture',1).usage?.reasoningTokens,undefined);
  assert.equal(parseCharacterCompletion(invalid,'fixture',1).usage?.cachedInputTokens,undefined);
});

test('character JSON and contract failures keep usage without returning model content', async () => {
  for (const [text, failureKind] of [['private-output\n{}', 'json_syntax'], [JSON.stringify({ ...turn, notAllowed: 'private-output' }), 'contract']]) {
    const provider = new OpenClawProvider({ ...options, requestCharacter: async () => Response.json(completion(text)) });
    await assert.rejects(provider.decideCharacter(context), (error: any) => {
      assert.equal(error.code, 'INVALID_OUTPUT');
      assert.equal(error.raw.failureKind, failureKind);
      assert.equal(error.usage.inputTokens, 14);
      assert.doesNotMatch(JSON.stringify(error), /private-output/);
      return true;
    });
  }
});

test('character request errors and oversized bodies retain no credentials or request text', async () => {
  for (const [status, category] of [[401, 'authentication'], [429, 'rate_limit'], [520, 'provider_unavailable']] as const) {
    const provider = new OpenClawProvider({ ...options, requestCharacter: async () => Response.json({ error: { message: 'Bearer fixture-key private-request' } }, { status }) });
    await assert.rejects(provider.decideCharacter(context), (error: any) => {
      assert.equal(error.diagnostic.category, category);
      assert.equal(error.diagnostic.httpStatus, status);
      assert.doesNotMatch(JSON.stringify(error), /fixture-key|private-request/);
      return true;
    });
  }
  const provider = new OpenClawProvider({ ...options, maxOutputBytes: 16, requestCharacter: async () => new Response('x'.repeat(17)) });
  await assert.rejects(provider.decideCharacter(context), (error: any) => error.code === 'OUTPUT_LIMIT');
});

test('unconfigured native provider cannot fall back to a host prompt for character cognition', async () => {
  let calls = 0;
  const provider = new OpenClawProvider({ stateRoot: options.stateRoot, model: 'anthropic/test', env: { ANTHROPIC_API_KEY: 'fixture-only' }, runCommand: async () => { calls++; throw new Error('Host must not run'); } });
  await assert.rejects(provider.decideCharacter(context), /explicitly configured OpenAI-compatible model/);
  assert.equal(calls, 0);
});

test('loopback wire preserves host system and user partitions and deadline covers response-body streaming',
  { skip: process.env.SSAI_TEST_CHARACTER_WIRE !== '1', timeout: 15_000 }, async () => {
    let stall = false, requests = 0;
    const wire: any[] = [];
    const server = createServer(async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      requests++; wire.push(JSON.parse(body));
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer fixture-key');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (stall) { res.write('{'); return; }
      res.end(JSON.stringify(completion()));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    try {
      const provider = new OpenClawProvider({ ...options, baseUrl: `http://127.0.0.1:${address.port}/v1`, timeoutMs: 800 });
      const result = await provider.decideCharacter(context);
      assert.deepEqual(result.turn, turn);
      assertCharacterMessages(wire[0].messages, context);
      assert.equal(wire[0].tools, undefined); assert.equal(wire[0].stream, false);
      assert.equal(wire[0].max_tokens, 8192);
      assert.doesNotMatch(JSON.stringify(wire), /AGENTS\.md|Runtime Context|\/private\/host-home|unrelated-secret/);
      stall = true;
      await assert.rejects(provider.decideCharacter(context), (error: any) => error.code === 'TIMEOUT' && error.diagnostic.category === 'request_timeout');
      assert.equal(requests, 2);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

test('selected role keeps every dispatched attempt, the exact messages and only the public answer', async t => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {Store} = await import('../src/store.ts');
  const {createForegroundProvider, withForegroundRouteAudit} = await import('../src/providers/foreground.ts');
  const dir = mkdtempSync(join(tmpdir(), 'sheh-trace-test-'));
  const store = new Store(dir);
  const previous = process.env.SSAI_MODEL_TRACE_INSTANCES;
  t.after(() => {
    if (previous === undefined) delete process.env.SSAI_MODEL_TRACE_INSTANCES;
    else process.env.SSAI_MODEL_TRACE_INSTANCES = previous;
    store.close();
    rmSync(dir, {recursive:true, force:true});
  });
  process.env.SSAI_MODEL_TRACE_INSTANCES = 'selected-role, other';
  store.set('config', {id:'selected-role'});
  store.db.exec(`INSERT INTO events(id,dedup,kind,body,created_at,due_at) VALUES ('test-event','test-event','user_message','{}',1,1);
    INSERT INTO runs(id,event_id,state_version,started_at,status) VALUES ('test-run','test-event',1,1,'running');
    INSERT INTO character_calls(run_id,ordinal,mode,started_at,status,prompt) VALUES ('test-run',1,'shallow',1,'running','fixture');`);

  const sent: string[] = [];
  const provider = createForegroundProvider({
    ...options,
    env: {...options.env, SSAI_FALLBACK_MODEL_ID:'glm-5.3', SSAI_FALLBACK_MODEL_BASE_URL:'https://open.bigmodel.cn/api/paas/v4',
      SSAI_FALLBACK_MODEL_API_KEY_ENV:'BACKUP_KEY', SSAI_FALLBACK_MODEL_CONTEXT_WINDOW:'65536', BACKUP_KEY:'backup-credential'},
    requestCompletion: async (_url, init) => {
      sent.push(String(init?.body));
      if (sent.length === 1) return Response.json({error:{code:'insufficient_credits',type:'insufficient_credits',message:'private gateway hint'}}, {status:402});
      const result = completion(sent.length === 2 ? JSON.stringify(turn, null, 2) : 'unfinished model text', sent.length === 2 ? 'stop' : 'length');
      Object.assign(result.choices[0].message, {reasoning_content:'internal reasoning'});
      return Response.json(result);
    },
  });
  const review = () => withForegroundRouteAudit(store,'test-run',() => provider.decideCharacter(context),1);
  await review();
  await assert.rejects(review());
  const records = store.db.prepare('SELECT * FROM model_exchanges ORDER BY id').all() as any[];
  assert.equal(records.length,3);
  assert.deepEqual(records.map(r => r.status), ['failed','received','failed']);
  assert.deepEqual(records.map(r => r.http_status), [402,200,200]);
  assert.deepEqual(records.map(r => r.request_json), sent);
  assert.deepEqual(records.map(r => r.model), ['fixture-model','glm-5.3','fixture-model']);
  for (const record of records) {
    assert.equal(record.run_id, 'test-run');
    assert.equal(record.call_ordinal,1);
    assert.deepEqual(JSON.parse(record.request_json).messages.map((m:any)=>m.role),['system','user']);
  }
  assert.equal(JSON.parse(records[1].response_json).choices[0].message.content, JSON.stringify(turn,null,2));
  assert.equal(JSON.parse(records[2].response_json).choices[0].message.content,'unfinished model text');
  assert.doesNotMatch(JSON.stringify(records), /fixture-key|backup-credential|private gateway hint|internal reasoning/);
  store.set('config', {id:'selected'});
  await assert.rejects(review());
  assert.equal((store.db.prepare('SELECT count(*) n FROM model_exchanges').get() as any).n, 3);
});
