import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { OpenClawProvider, parseOpenClawOutput, runOpenClawCommand, cleanupAbandonedTurns } from '../src/providers/openclaw.ts';
import { createForegroundProvider } from '../src/providers/foreground.ts';
import type { CommandRequest } from '../src/providers/openclaw.ts';
import type { DecisionContext } from '../src/types.ts';
import type { WorldContext, WorldDecision } from '../src/world-types.ts';
import type { CharacterContext, CharacterTurn, NarratorContext, NarratorDecision, NovelEntry, PerceptionContext, PerceptionDecision } from '../src/narrative-types.ts';

const decision = { messages: ['我先整理一下笔记。'], summary: '选择整理笔记，尚未执行。', nextWakeMinutes: 30 };
const envelope = (text = JSON.stringify(decision)) => ({
  payloads: [{ text, mediaUrl: null }],
  meta: { durationMs: 15, stopReason: 'stop',
    agentMeta: { provider: 'tokener', model: 'fixture-model', usage: { input: 12, output: 9 } },
    systemPromptReport: { tools: { entries: [] } },
  },
});
const context: DecisionContext = {
  instanceId: 'member-test', now: Date.UTC(2026, 8, 10, 2),
  trigger: { id: 'event-1', kind: 'user_message', body: { text: '你好' }, createdAt: Date.UTC(2026, 8, 10, 2) },
  persona: {
    id: 'test', version: 1, name: '林舟', identity: '虚构平行世界中的写作者',
    background: '住在海边。', personality: ['安静'], values: ['诚实'], desires: ['写作'],
    timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialGoals: [],
    initialEmotion: { valence: 0, arousal: 0.2, energy: 1 },
  },
  state: { version: 1, updatedAt: Date.UTC(2026, 8, 10, 2), emotion: { valence: 0, arousal: 0.2, energy: 1 },
    relationship: { trust: 0.3, familiarity: 0, affinity: 0 }, goals: [] },
  memories: [], recentMessages: [], availableTools: ['write_note', 'read_note'],
};
const worldContext: WorldContext = {
  instanceId: context.instanceId, now: context.now, persona: context.persona,
  world: { revision: 0, facts: [], recentEvents: [] },
  life: {
    engine: 'causal',
    current: { id: 'activity-1', kind: 'reading', status: 'active', title: '阅读', detail: '翻书', durationMinutes: 30,
      startedAt: context.now - 60_000, endsAt: context.now + 60_000, nextMomentAt: context.now + 60_000, moment: 0 },
    planned: [], drives: { curiosity: 0.5, shareDesire: 0.3, socialNeed: 0.2 }, recentExperiences: [], unsharedExperiences: [],
  },
  goals: [], memories: [], recentMessages: [],
};
const quietWorld: WorldDecision = { summary: '当前没有新变化。', event: null, nextEventMinutes: 30 };
const progressWorld: WorldDecision = {
  summary: '阅读中遇到一个尚待核对的问题。', nextEventMinutes: 30,
  event: { kind: 'activity_progress', title: '留意一段不同的解释', detail: '阅读时发现一处与先前设想不同的说明。',
    activityId: 'activity-1', causes: ['activity-1'],
    changes: [{ key: 'library.current_question', before: null, after: '需要再核对一段说明' }] },
};
const narrativeMind = { focus: '留意身边的变化', intentions: ['读完手中的一页'], location: '窗边', updatedAt: context.now,
  drives: { curiosity: 0.5, shareDesire: 0.3, socialNeed: 0.2 } };
const observedScene: NovelEntry = { seq: 1, id: 'novel-scene-1', at: context.now - 1, sourceEventId: 'scene-event-1',
  author: 'narrator', kind: 'world', text: '窗外一束光照在桌上。', knownBy: [], sourceIds: [] };
const observedPerception: NovelEntry = { seq: 2, id: 'novel-perception-1', at: context.now, sourceEventId: 'perception-event-1',
  author: 'perception', kind: 'perception', text: '我看见桌面上的亮光。', knownBy: ['character'], sourceIds: [observedScene.id] };
const narratorContext: NarratorContext = { instanceId: context.instanceId, now: context.now, persona: context.persona, sleeping: false,
  reason: '测试独立叙事', chapters: [observedScene], continuity: '叙事专有的幕后连续性，不可透传角色。', cast: [], mind: narrativeMind };
const perceptionContext: PerceptionContext = { instanceId: context.instanceId, now: context.now, persona: context.persona, sleeping: false,
  candidates: [observedScene], cast: [], mind: { focus: narrativeMind.focus, location: narrativeMind.location } };
const characterContext: CharacterContext = { ...context, narrative: { mind: narrativeMind, recentExperience: [observedScene, observedPerception], cast: [], sleeping: false } };
const narratorDecision: NarratorDecision = { summary: '延续当前窗边场景。', paragraphs: [{ kind: 'world', text: '薄云缓缓遮住了日光。', knownBy: [], sourceIds: [observedScene.id] }], cast: [], continuity: '窗边日光变暗，尚无角色回应。', nextEventMinutes: 20 };
const perceptionDecision: PerceptionDecision = { summary: '只能看见窗边的光。', observations: [{ text: '桌上的光亮很明显。', sourceIds: [observedScene.id], sense: 'sight' }] };
const characterTurn: CharacterTurn = { psychology: { text: '我注意到桌上的光，想把这一页看完。' }, speech: [{ to: 'user', text: '你好，我刚在窗边看书。' }], actions: [], nextWakeMinutes: 20 };

const failoverEnv = {SSAI_MODEL_BASE_URL:'https://api.tokener.ai/v1',SSAI_MODEL_API_KEY_ENV:'TOKENER_API_KEY',SSAI_MODEL_ID:'glm-5',
  SSAI_MODEL_CONTEXT_WINDOW:'200000',TOKENER_API_KEY:'primary-fixture',ZHIPU_API_KEY:'secondary-fixture',
  SSAI_FALLBACK_MODEL_BASE_URL:'https://open.bigmodel.cn/api/paas/v4',SSAI_FALLBACK_MODEL_API_KEY_ENV:'ZHIPU_API_KEY',
  SSAI_FALLBACK_MODEL_ID:'glm-5.3',SSAI_FALLBACK_MODEL_CONTEXT_WINDOW:'1000000'};
const completed = (result:unknown) => Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(result)}}],
  usage:{prompt_tokens:24,completion_tokens:8}});

test('character decisions and their context use Flash; narration, perception and world events use the configured world route',async()=>{
  const env = {...failoverEnv,SSAI_MODEL_ID:'glm-5.3-flash',SSAI_MODEL_BASE_URL:failoverEnv.SSAI_FALLBACK_MODEL_BASE_URL,
    SSAI_MODEL_API_KEY_ENV:'ZHIPU_API_KEY',SSAI_MODEL_CONTEXT_WINDOW:'1000000',SSAI_WORLD_MODEL_ID:'glm-5',
    SSAI_WORLD_MODEL_BASE_URL:failoverEnv.SSAI_MODEL_BASE_URL,SSAI_WORLD_MODEL_API_KEY_ENV:'TOKENER_API_KEY',SSAI_WORLD_MODEL_CONTEXT_WINDOW:'200000'};
  let next:unknown,failWorld=false;
  const provider=createForegroundProvider({stateRoot:'/unused',env,requestCompletion:async(url,init)=>{
    const {model}=JSON.parse(String(init?.body));
    const isWorld=model==='glm-5';
    assert.equal(url,(isWorld?env.SSAI_WORLD_MODEL_BASE_URL:env.SSAI_MODEL_BASE_URL)+'/chat/completions');
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer '+(isWorld?env.TOKENER_API_KEY:env.ZHIPU_API_KEY));
    return isWorld&&failWorld ? new Response(null,{status:503}) : completed(next);
  }});
  assert.equal(provider.getCharacterContextConfiguration?.().modelId,'zhipu/glm-5.3-flash');
  assert.equal(provider.getCharacterContextConfiguration?.().contextWindow,1000000);
  for (const [payload,run,route] of [
    [decision,()=>provider.decide(context),'zhipu/glm-5.3-flash'],
    [characterTurn,()=>provider.decideCharacter(characterContext),'zhipu/glm-5.3-flash'],
    [narratorDecision,()=>provider.narrate(narratorContext),'tokener/glm-5'],
    [perceptionDecision,()=>provider.perceive(perceptionContext),'tokener/glm-5'],
    [quietWorld,()=>provider.generateWorld(worldContext),'tokener/glm-5'],
  ] as const){
    next=payload;
    const result=await run();
    assert.equal(result.usage?.model,route);
    assert.equal(result.usage?.routeAttempts?.[0].contextWindow,route.startsWith('zhipu/')?1000000:200000);
  }
  failWorld=true;next=narratorDecision;
  assert.deepEqual((await provider.narrate(narratorContext)).usage?.routeAttempts?.map(a=>a.model),['tokener/glm-5','zhipu/glm-5.3']);
  for(const override of [{SSAI_WORLD_MODEL_API_KEY_ENV:'ZHIPU_API_KEY'},{SSAI_WORLD_MODEL_ID:''},{SSAI_WORLD_MODEL_BASE_URL:''}]){
    assert.throws(()=>createForegroundProvider({stateRoot:'/unused',env:{...env,...override}}));
  }
  let calls=0;
  const duplicate=createForegroundProvider({stateRoot:'/unused',env:{...env,SSAI_WORLD_MODEL_ID:env.SSAI_FALLBACK_MODEL_ID,
    SSAI_WORLD_MODEL_BASE_URL:env.SSAI_FALLBACK_MODEL_BASE_URL,SSAI_WORLD_MODEL_API_KEY_ENV:env.SSAI_FALLBACK_MODEL_API_KEY_ENV},
    requestCompletion:async()=>{calls++;return new Response(null,{status:503});}});
  await assert.rejects(duplicate.narrate(narratorContext));
  assert.equal(calls,1);
});

test('all five foreground entry points retain the primary refusal and use the independent GLM-5.3 route once',async()=>{
  let result:unknown, primaryAvailable=false;
  const calls:Array<{model:string;messages:unknown}>=[];
  const provider=createForegroundProvider({stateRoot:'/unused',env:failoverEnv,requestCompletion:async(url,init)=>{
    const body=JSON.parse(String(init?.body)),auth=new Headers(init?.headers).get('Authorization');
    calls.push({model:body.model,messages:body.messages});
    assert.equal(init?.redirect,'error');assert.equal(body.max_tokens,8192);
    if(body.model==='glm-5'){
      assert.equal(url,'https://api.tokener.ai/v1/chat/completions');assert.equal(auth,'Bearer primary-fixture');
      if(!primaryAvailable)return Response.json({error:{code:'insufficient_credits',message:'private upstream message'},usage:{prompt_tokens:4,completion_tokens:0}},{status:402});
    } else {
      assert.equal(body.model,'glm-5.3');assert.equal(body.thinking,undefined);
      assert.equal(url,'https://open.bigmodel.cn/api/paas/v4/chat/completions');assert.equal(auth,'Bearer secondary-fixture');
    }
    return completed(result);
  }});
  const checks=[
    [characterTurn,()=>provider.decideCharacter(characterContext)], [narratorDecision,()=>provider.narrate(narratorContext)],
    [perceptionDecision,()=>provider.perceive(perceptionContext)], [quietWorld,()=>provider.generateWorld(worldContext)],
    [decision,()=>provider.decide(context)],
  ] as const;
  for(const [output,operation] of checks){
    result=output;
    const answer=await operation(), trace=answer.usage!.routeAttempts!;
    assert.equal(answer.usage!.model,'zhipu/glm-5.3');assert.equal(answer.usage!.inputTokens,24);
    assert.deepEqual(trace.map(row=>[row.model,row.status,row.category,row.contextWindow,row.inputTokens]),[
      ['tokener/glm-5','failed','insufficient_credits',200000,4],['zhipu/glm-5.3','completed',undefined,1000000,24]]);
    assert.equal(trace[0].outputTokens,0);assert.equal(trace[0].httpStatus,402);
    assert.deepEqual(calls.at(-1)!.messages,calls.at(-2)!.messages);
    assert.doesNotMatch(JSON.stringify([answer.usage,calls.at(-1)]),/private upstream message|primary-fixture|secondary-fixture/);
  }
  assert.equal(calls.length,10);
  primaryAvailable=true;result=quietWorld;
  const success=await provider.generateWorld(worldContext);
  assert.equal(calls.length,11);assert.equal(success.usage?.model,'tokener/glm-5');assert.equal(success.usage?.routeAttempts?.length,1);
});

test('routing distinguishes unavailable services from invalid output, configuration, and stale work',async()=>{
  const errors=[
    [()=>new Response(null,{status:503}),true],
    [()=>Response.json({error:{code:'rate_limit_exceeded'}},{status:429}),true],
    [()=>new Response(null,{status:504}),true],
    [()=>{throw new TypeError('fetch failed');},true],
    [()=>Response.json({error:{code:'invalid_api_key'}},{status:401}),false],
    [()=>new Response(null,{status:403}),false],
    [()=>Response.json({error:{code:'context_length_exceeded'}},{status:400}),false],
    [()=>Response.json({choices:[{finish_reason:'length',message:{role:'assistant',content:'{'}}]}),false],
    [()=>Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:'{'}}]}),false],
    [()=>completed({...quietWorld,nextEventMinutes:-1}),false],
    [()=>{throw new Error('unexpected internal formatter failure');},false],
  ] as const;
  for(const [fail,switchRoute] of errors){
    let calls=0;
    const provider=createForegroundProvider({stateRoot:'/unused',env:failoverEnv,requestCompletion:async()=>++calls===1?fail():completed(quietWorld)});
    if(switchRoute) assert.deepEqual((await provider.generateWorld(worldContext)).decision,quietWorld);
    else await assert.rejects(provider.generateWorld(worldContext));
    assert.equal(calls,switchRoute?2:1);
  }
  for(const fallbackKey of ['TOKENER_API_KEY','']){
    assert.throws(()=>createForegroundProvider({stateRoot:'/unused',env:{...failoverEnv,SSAI_FALLBACK_MODEL_API_KEY_ENV:fallbackKey}}));
  }
  let calls=0,rev='same';
  const stale=createForegroundProvider({stateRoot:'/unused',env:failoverEnv,requestCompletion:async()=>{calls++;rev='changed';return new Response(null,{status:503});}},
    {currentRevision:()=>rev});
  await assert.rejects(stale.generateWorld(worldContext));assert.equal(calls,1);
});

test('two failures preserve both receipts while a missing secondary credential never sends a request',async()=>{
  for(const secondaryKey of ['secondary-fixture','']){
    let calls=0;
    const provider=createForegroundProvider({stateRoot:'/unused',env:{...failoverEnv,ZHIPU_API_KEY:secondaryKey},requestCompletion:async()=>{
      calls++;return calls===1?new Response(null,{status:503}):Response.json({error:{code:'1113',message:'private reply'}},{status:429});
    }});
    await assert.rejects(provider.narrate(narratorContext),(error:any)=>{
      const [primary,secondary]=error.usage.routeAttempts;
      assert.equal(primary.httpStatus,503);assert.equal(primary.category,'provider_unavailable');
      assert.equal(secondary.model,'zhipu/glm-5.3');
      assert.equal(secondary.status,secondaryKey?'failed':'not_sent');
      assert.equal(secondary.category,secondaryKey?'insufficient_credits':undefined);
      assert.equal(error.usage.inputTokens,undefined);
      assert.doesNotMatch(JSON.stringify(error),/private reply|secondary-fixture|primary-fixture/);
      return true;
    });
    assert.equal(calls,secondaryKey?2:1);
  }
});

test('parses the embedded OpenClaw envelope and actual usage field names', () => {
  const result = parseOpenClawOutput(JSON.stringify(envelope()));
  assert.deepEqual(result.decision, decision);
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 9, model: 'tokener/fixture-model' });
});

test('retains only narrow scalar host audit metadata', () => {
  const output = envelope();
  Object.assign(output.meta, { durationMs: { private: 'do-not-retain' }, systemPrompt: 'private host context' });
  const result = parseOpenClawOutput(JSON.stringify(output));
  assert.deepEqual(result.raw, { durationMs: undefined, stopReason: 'stop', exposedTools: 0 });
  assert.equal(JSON.stringify(result).includes('do-not-retain'), false);
  assert.equal(JSON.stringify(result).includes('private host context'), false);
});

test('rejects prose, multiple JSON objects, malformed decisions and incomplete host turns', () => {
  for (const text of ['```json\n{}\n```', '{}\n{}', '{"messages":[]}']) {
    assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope(text))));
  }
  assert.throws(() => parseOpenClawOutput('warning\n' + JSON.stringify(envelope())));
  const aborted = envelope();
  Object.assign(aborted.meta, { aborted: true });
  assert.throws(() => parseOpenClawOutput(JSON.stringify(aborted)), /did not complete/);
  for (const stopReason of ['length', 'max_tokens', 'toolUse', 'tool_calls', 'error', 'aborted']) {
    const incomplete = envelope();
    incomplete.meta.stopReason = stopReason;
    assert.throws(() => parseOpenClawOutput(JSON.stringify(incomplete)), /did not complete/);
  }
  const unknownField = { ...decision, executeShell: 'touch /tmp/test' };
  assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify(unknownField)))), /unknown field/);
});

test('decision syntax and schema failures retain safe metadata for separately counted correction runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-invalid-decision-'));
  let text = '', calls = 0;
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'fixture-only' },
    runCommand: async () => { calls++; return { code: 0, stdout: JSON.stringify(envelope(text)), stderr: '' }; } });
  const methods = [
    { invoke: () => provider.decide(context), valid: decision },
    { invoke: () => provider.generateWorld(worldContext), valid: quietWorld },
    { invoke: () => provider.narrate(narratorContext), valid: narratorDecision },
    { invoke: () => provider.perceive(perceptionContext), valid: perceptionDecision },
  ];
  try {
    for (const { invoke, valid } of methods) {
      for (const failureKind of ['json_syntax', 'contract'] as const) {
        text = failureKind === 'json_syntax' ? 'private-model-output\n' + JSON.stringify(valid)
          : JSON.stringify({ ...valid, unexpectedField: 'private-model-output' });
        const before = calls;
        await assert.rejects(invoke(), (error: any) => {
          assert.equal(error.code, 'INVALID_OUTPUT');
          assert.deepEqual(error.usage, { inputTokens: 12, outputTokens: 9, model: 'tokener/fixture-model' });
          assert.deepEqual(error.raw, { durationMs: 15, stopReason: 'stop', exposedTools: 0, outputBytes: Buffer.byteLength(text), failureKind });
          assert.doesNotMatch(JSON.stringify(error), /private-model-output/);
          assert.doesNotMatch(error.message, /private-model-output/);
          return true;
        });
        assert.equal(calls, before + 1, 'the provider must not hide an uncounted retry');
        assert.deepEqual(await readdir(root), []);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('incomplete host diagnostics expose only allowlisted stop reasons and boolean status flags', () => {
  const cases = [
    { meta: { stopReason: 'length', aborted: false }, expected: 'stopReason=length, aborted=false, hasError=false' },
    { meta: { stopReason: 'aborted', aborted: true }, expected: 'stopReason=aborted, aborted=true, hasError=false' },
    { meta: { stopReason: 'stop', error: { message: 'Bearer private-token', apiKey: 'secret-key' } }, expected: 'stopReason=stop, aborted=false, hasError=true' },
    { meta: { stopReason: 'private request containing secret-key', aborted: false }, expected: 'stopReason=unknown, aborted=false, hasError=false' },
    { meta: { stopReason: { private: 'secret-key' }, error: 'private-token' }, expected: 'stopReason=unknown, aborted=false, hasError=true' },
    { meta: { stopReason: undefined, aborted: true }, expected: 'stopReason=missing, aborted=true, hasError=false' },
  ];
  for (const item of cases) {
    const output = envelope();
    Object.assign(output.meta, item.meta);
    assert.throws(() => parseOpenClawOutput(JSON.stringify(output)), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'INCOMPLETE_RUN');
      assert.ok(error.message.includes(item.expected));
      assert.doesNotMatch(error.message, /private-token|secret-key|private request|Bearer/);
      return true;
    });
  }
});

test('preserves valid replies when finite emotional and relationship deltas exceed domain limits', () => {
  const modelDecision = {
    ...decision,
    relationshipDelta: { trust: 0.12, familiarity: 0.01, affinity: -0.15 },
    emotionDelta: { valence: 0.4, arousal: 0.1 },
  };
  const result = parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify(modelDecision))));
  assert.deepEqual(result.decision.messages, decision.messages);
  assert.deepEqual(result.decision.relationshipDelta, { trust: 0.05, familiarity: 0.01, affinity: -0.05 });
  assert.deepEqual(result.decision.emotionDelta, { valence: 0.2, arousal: 0.1 });
  assert.equal(result.adjustments?.length, 3);
  assert.deepEqual(result.adjustments?.find(item => item.path === 'relationshipDelta.trust'), {
    code: 'DELTA_CLAMPED', path: 'relationshipDelta.trust', original: 0.12, applied: 0.05, min: -0.05, max: 0.05,
  });
  assert.equal(parseOpenClawOutput(JSON.stringify(envelope())).adjustments, undefined);
  for (const invalid of [
    { ...modelDecision, relationshipDelta: { trust: '0.12', familiarity: 0, affinity: 0 } },
    { ...modelDecision, action: { tool: 'shell', args: { command: 'bad' } } },
    { ...modelDecision, messages: [{ text: '不得把对象消息转成字符串' }] },
    { ...modelDecision, messages: ['x'.repeat(1201)] },
    { ...modelDecision, messages: [''] },
  ]) assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify(invalid)))));
  assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope('{"messages":[],"summary":"bad","nextWakeMinutes":30,"relationshipDelta":{"trust":1e999,"familiarity":0,"affinity":0}}'))));
});

test('OpenClaw accepts partial numeric deltas as unchanged omitted dimensions with an audit trail', () => {
  const partial = { ...decision, relationshipDelta: { familiarity: 0.02 } };
  const parsed = parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify(partial))));
  assert.deepEqual(parsed.decision.messages, decision.messages);
  assert.deepEqual(parsed.decision.relationshipDelta, { trust: 0, familiarity: 0.02, affinity: 0 });
  assert.deepEqual(parsed.adjustments, [
    { code: 'DELTA_DEFAULTED', path: 'relationshipDelta.trust', applied: 0 },
    { code: 'DELTA_DEFAULTED', path: 'relationshipDelta.affinity', applied: 0 },
  ]);
  assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify({ ...partial, relationshipDelta: { familiarity: '0.02' } })))), /received string \(length=4\)/);
  assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify({ ...partial, relationshipDelta: { unknown: 0 } })))), /unknown field/);
});

test('OpenClaw preserves future life plans and social intent while bounding only supplied drive changes', () => {
  const lifePlan = { mode: 'after_current', activities: [{ kind: 'walk', title: '去海边散步', detail: '留意沿岸的光线。', durationMinutes: 45 }], reason: '用户的兴趣与自己的摄影安排相符。' };
  const socialIntent = { kind: 'ask', reason: '想进一步了解用户的摄影兴趣。', experienceIds: [] };
  const parsed = parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify({ ...decision, lifePlan, socialIntent, driveDelta: { curiosity: 0.4 } }))));
  assert.deepEqual(parsed.decision.lifePlan, lifePlan);
  assert.deepEqual(parsed.decision.socialIntent, socialIntent);
  assert.deepEqual(parsed.decision.driveDelta, { curiosity: 0.15 });
  assert.deepEqual(parsed.adjustments, [{ code: 'DELTA_CLAMPED', path: 'driveDelta.curiosity', original: 0.4, applied: 0.15, min: -0.15, max: 0.15 }]);
  assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope(JSON.stringify({ ...decision, lifePlan: { ...lifePlan, activities: [{ ...lifePlan.activities[0], kind: 'register_account' }] } })))), /allowed simulated activity/);
});

test('accepts only a single whole-document JSON fence and records its removal', () => {
  const json = JSON.stringify(decision);
  for (const wrapped of [`\`\`\`json\n${json}\n\`\`\``, ` \n\`\`\`JSON\r\n${json}\r\n\`\`\`\n `]) {
    const parsed = parseOpenClawOutput(JSON.stringify(envelope(wrapped)));
    assert.deepEqual(parsed.decision, decision);
    assert.deepEqual(parsed.adjustments, [{ code: 'JSON_FENCE_REMOVED', path: 'decision' }]);
  }
  for (const invalid of [
    `Here is your reply:\n\`\`\`json\n${json}\n\`\`\``,
    `\`\`\`json\n${json}\n\`\`\`\nDone.`,
    `\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``,
    `\`\`\`javascript\n${json}\n\`\`\``,
    `\`\`\`json\n${json}\n${json}\n\`\`\``,
    `\`\`\`json\n{"messages":[{"text":"invalid"}]}\n\`\`\``,
  ]) assert.throws(() => parseOpenClawOutput(JSON.stringify(envelope(invalid))));
});

test('adapter preserves adjustment metadata without extra model calls and still rejects invalid goal updates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-adjustments-'));
  let calls = 0;
  let modelDecision: Record<string, unknown> = { ...decision, relationshipDelta: { trust: 0.1, familiarity: 0, affinity: 0 } };
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'fixture-only' },
    runCommand: async request => {
      calls++;
      const prompt = request.args[request.args.indexOf('--message') + 1];
      assert.match(prompt, /messages 必须是纯字符串数组/);
      assert.match(prompt, /relationshipDelta 每项 -0\.05\.\.0\.05/);
      assert.match(prompt, /delta 是本轮变化量/);
      return { stdout: JSON.stringify(envelope(`\`\`\`json\n${JSON.stringify(modelDecision)}\n\`\`\``)), stderr: '', code: 0 };
    },
  });
  try {
    const result = await provider.decide(context);
    assert.equal(calls, 1);
    assert.deepEqual(result.decision.messages, decision.messages);
    assert.deepEqual(result.adjustments, [
      { code: 'JSON_FENCE_REMOVED', path: 'decision' },
      { code: 'DELTA_CLAMPED', path: 'relationshipDelta.trust', original: 0.1, applied: 0.05, min: -0.05, max: 0.05 },
    ]);
    modelDecision = { ...modelDecision, goalUpdates: [{ id: 'invented', status: 'completed', note: '不可接受的目标' }] };
    await assert.rejects(provider.decide(context), /Unknown goal/);
    assert.equal(calls, 2);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('requires proof that the OpenClaw cognition runner exposed zero tools', () => {
  const exposed = envelope();
  Object.assign(exposed.meta.systemPromptReport.tools, { entries: [{ name: 'exec' }] });
  assert.throws(() => parseOpenClawOutput(JSON.stringify(exposed)), /exposed tools/);
  const missing = envelope();
  delete (missing.meta as Record<string, unknown>).systemPromptReport;
  assert.throws(() => parseOpenClawOutput(JSON.stringify(missing)), /system prompt report/);
});

test('each decision uses clean state and a new session; never loads caller plugins or stores the API key in config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-test-'));
  const calls: CommandRequest[] = [];
  const provider = new OpenClawProvider({ generationTransport: 'openclaw',
    stateRoot: root, modelId: 'fixture-model', env: { PATH: process.env.PATH, HOME: process.env.HOME,
      TOKENER_API_KEY: 'fixture-only-secret', UNRELATED_SECRET: 'must-not-forward', OPENCLAW_CONFIG_PATH: '/wrong-profile' },
    runCommand: async (request) => {
      calls.push(request);
      const raw = await readFile(request.env.OPENCLAW_CONFIG_PATH!, 'utf8');
      assert.equal(raw.includes('fixture-only-secret'), false);
      const config = JSON.parse(raw);
      assert.deepEqual(config.tools.deny, ['*']);
      assert.equal(config.plugins.enabled, false);
      assert.deepEqual(config.models.providers.tokener.apiKey, {source:'env',provider:'default',id:'TOKENER_API_KEY'});
      assert.deepEqual(config.agents.defaults.models['tokener/fixture-model'].agentRuntime, {id:'openclaw'});
      assert.equal(config.agents.defaults.models['tokener/fixture-model'].codeMode, false);
      assert.equal(config.memory.search.enabled, false);
      assert.equal(config.models.providers.tokener.api, 'openai-completions');
      assert.equal(request.env.UNRELATED_SECRET, undefined);
      assert.equal(request.env.OPENCLAW_PROFILE, undefined);
      assert.equal(request.args.includes('--deliver'), false);
      assert.equal(request.args.includes('--local'), true);
      assert.equal(request.args[request.args.indexOf('--message') + 1].includes('林舟'), true);
      return { stdout: JSON.stringify(envelope()), stderr: '', code: 0 };
    },
  });
  try {
    await provider.decide(context);
    await provider.decide({ ...context, trigger: { ...context.trigger, id: 'event-2' } });
    assert.notEqual(calls[0].env.OPENCLAW_STATE_DIR, calls[1].env.OPENCLAW_STATE_DIR);
    assert.notEqual(calls[0].args[calls[0].args.indexOf('--session-id') + 1], calls[1].args[calls[1].args.indexOf('--session-id') + 1]);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects missing credentials and unsupported native CLI runtimes before invoking OpenClaw', async () => {
  for (const env of [{ SSAI_MODEL_ID: 'some-model' }, { SSAI_OPENCLAW_MODEL: 'codex-cli/model' }]) {
    const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: '/unused', env,
      runCommand: async () => { throw new Error('must not run'); } });
    await assert.rejects(provider.decide(context), /Set TOKENER_API_KEY|CLI\/OAuth runtimes/);
  }
});

test('official GLM-5 sends role and world requests to Zhipu with only its dedicated credential', async () => {
  const env = { SSAI_MODEL_BASE_URL: 'https://open.bigmodel.cn/api/paas/v4', SSAI_MODEL_ID: 'glm-5',
    ZHIPU_API_KEY: 'test-zhipu', TOKENER_API_KEY: 'test-tokener' };
  const responses = [characterTurn, quietWorld, decision];
  const provider = new OpenClawProvider({ stateRoot: '/unused', env,
    runCommand: async () => { throw Error('The default Zhipu route uses direct completions'); },
    requestCompletion: async (url, init) => {
      assert.equal(url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-zhipu');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, 'glm-5'); assert.deepEqual(body.response_format, {type: 'json_object'});
      return Response.json({ choices: [{message: {role: 'assistant', content: JSON.stringify(responses.shift())}, finish_reason: 'stop'}] });
    } });
  for (const result of [await provider.decideCharacter(characterContext), await provider.generateWorld(worldContext), await provider.decide(context)]) {
    assert.equal(result.usage?.model, 'zhipu/glm-5');
  }
  assert.equal(provider.getCharacterContextConfiguration().modelId, 'zhipu/glm-5');
  assert.equal(responses.length, 0);
});

test('world generation and character decisions use independent zero-tool sessions and preserve separate schemas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-world-'));
  const calls: CommandRequest[] = [];
  const outputs = [quietWorld, decision, progressWorld];
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model',
    env: { TOKENER_API_KEY: 'world-fixture-secret', UNRELATED_SECRET: 'must-not-forward' },
    runCommand: async request => {
      const index = calls.push(request) - 1;
      const configText = await readFile(request.env.OPENCLAW_CONFIG_PATH!, 'utf8');
      const config = JSON.parse(configText);
      assert.deepEqual(config.tools.deny, ['*']);
      assert.equal(config.plugins.enabled, false);
      assert.equal(config.memory.search.enabled, false);
      assert.equal(configText.includes('world-fixture-secret'), false);
      assert.equal(request.env.UNRELATED_SECRET, undefined);
      assert.equal(request.args.includes('--deliver'), false);
      const prompt = request.args[request.args.indexOf('--message') + 1];
      if (index === 1) assert.match(prompt, /messages 必须是纯字符串数组/);
      else {
        assert.match(prompt, /你是平行世界的事件生成器/);
        assert.match(prompt, /<world_context>/);
        assert.match(prompt, /activity-1/);
        assert.doesNotMatch(prompt, /messages 必须是纯字符串数组/);
      }
      return { stdout: JSON.stringify(envelope(index === 0
        ? `\`\`\`json\n${JSON.stringify(outputs[index])}\n\`\`\`` : JSON.stringify(outputs[index]))), stderr: '', code: 0 };
    },
  });
  try {
    const quiet = await provider.generateWorld(worldContext);
    assert.deepEqual(quiet.decision, quietWorld);
    assert.deepEqual(quiet.adjustments, [{ code: 'JSON_FENCE_REMOVED', path: 'decision' }]);
    assert.deepEqual(quiet.usage, { inputTokens: 12, outputTokens: 9, model: 'tokener/fixture-model' });
    assert.deepEqual(quiet.raw, { durationMs: 15, stopReason: 'stop', exposedTools: 0 });
    assert.deepEqual((await provider.decide(context)).decision, decision);
    const progress = await provider.generateWorld(worldContext);
    assert.deepEqual(progress.decision, progressWorld);
    assert.equal(progress.adjustments, undefined);
    assert.equal(new Set(calls.map(call => call.env.OPENCLAW_STATE_DIR)).size, 3);
    assert.equal(new Set(calls.map(call => call.args[call.args.indexOf('--session-id') + 1])).size, 3);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('world generation rejects malformed output, character fields and invalid causes without repair or a second call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-world-invalid-'));
  let output = '';
  let calls = 0;
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'fixture-only' },
    runCommand: async () => { calls++; return { stdout: JSON.stringify(envelope(output)), stderr: '', code: 0 }; },
  });
  const progressEvent = progressWorld.event!;
  const invalid: unknown[] = [
    decision, {}, { ...quietWorld, nextEventMinutes: 721 }, { ...quietWorld, emotionDelta: { valence: 0.4 } },
    { ...progressWorld, event: { ...progressEvent, causes: ['invented-cause'] } },
    { ...progressWorld, event: { ...progressEvent, activityId: 'other-activity' } },
    { ...progressWorld, event: { ...progressEvent, changes: [{ key: 'library.current_question', before: 'invented old fact', after: 'new fact' }] } },
    { ...progressWorld, event: { ...progressEvent, id: 'model-supplied-id', at: context.now } },
  ];
  try {
    for (const value of invalid) {
      output = JSON.stringify(value);
      const before = calls;
      await assert.rejects(provider.generateWorld(worldContext));
      assert.equal(calls, before + 1);
      assert.deepEqual(await readdir(root), []);
    }
    for (const text of ['{}\n{}', `说明\n${JSON.stringify(quietWorld)}`, `\`\`\`json\n${JSON.stringify(quietWorld)}\n\`\`\`\n结束`]) {
      output = text;
      await assert.rejects(provider.generateWorld(worldContext), /strict JSON/);
      assert.deepEqual(await readdir(root), []);
    }
    output = JSON.stringify(quietWorld);
    await assert.rejects(provider.generateWorld({ ...worldContext, life: { ...worldContext.life,
      current: { ...worldContext.life.current, status: 'awaiting_outcome', endsAt: context.now - 1 } } }), /activity_outcome/);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('world transport enforces configuration, context and host failures with cleanup and no private diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-world-host-'));
  let calls = 0;
  const badHost = envelope(JSON.stringify(quietWorld));
  Object.assign(badHost.meta.systemPromptReport.tools, { entries: [{ name: 'exec' }] });
  let result = { stdout: JSON.stringify(badHost), stderr: '', code: 0 };
  const runner = async () => { calls++; return result; };
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'fixture-only' }, runCommand: runner });
  try {
    await assert.rejects(provider.generateWorld(worldContext), /exposed tools/);
    assert.deepEqual(await readdir(root), []);
    result = { stdout: 'private world context', stderr: 'private provider credential', code: 1 };
    await assert.rejects(provider.generateWorld(worldContext), (error: Error) =>
      !error.message.includes('private world context') && !error.message.includes('private provider credential'));
    assert.deepEqual(await readdir(root), []);
    const before = calls;
    await assert.rejects(provider.generateWorld({ ...worldContext, persona: { ...worldContext.persona, background: 'x'.repeat(100_000) } }), /context exceeds/);
    const missing = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: {}, runCommand: runner });
    await assert.rejects(missing.generateWorld(worldContext), /Set TOKENER_API_KEY/);
    assert.equal(calls, before);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('narrator, perception and character turns have isolated prompts and sessions with audited character normalization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-narrative-'));
  const calls: CommandRequest[] = [];
  const output = [narratorDecision, perceptionDecision, { ...characterTurn, psychology: { ...characterTurn.psychology, relationshipDelta: { trust: 0.2 } } }];
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'narrative-fixture-only' }, runCommand: async request => {
    const index = calls.push(request) - 1;
    const config = JSON.parse(await readFile(request.env.OPENCLAW_CONFIG_PATH!, 'utf8'));
    assert.deepEqual(config.tools.deny, ['*']);
    assert.equal(config.plugins.enabled, false);
    assert.equal(request.args.includes('--deliver'), false);
    const prompt = request.args[request.args.indexOf('--message') + 1];
    if (index === 0) { assert.match(prompt, /<narrator_context>/); assert.match(prompt, /叙事专有的幕后连续性/); }
    if (index === 1) { assert.match(prompt, /<perception_context>/); assert.doesNotMatch(prompt, /叙事专有的幕后连续性|薄云缓缓遮住/); }
    return { stdout: JSON.stringify(envelope(`\`\`\`json\n${JSON.stringify(output[index])}\n\`\`\``)), stderr: '', code: 0 };
  }, requestCharacter: async (_url, init) => {
    const wire = JSON.parse(String(init!.body));
    assert.deepEqual(wire.messages.map((message: any) => message.role), ['system', 'user']);
    assert.deepEqual(wire.response_format, { type: 'json_object' }, 'character transport requests JSON just like other generation roles');
    assert.match(wire.messages[1].content, /我看见桌面上的亮光/);
    assert.doesNotMatch(JSON.stringify(wire.messages), /叙事专有的幕后连续性|窗外一束光照在桌上|薄云缓缓遮住/);
    return Response.json({ choices: [{ message: { role: 'assistant', content: `\`\`\`json\n${JSON.stringify(output[2])}\n\`\`\`` }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 9 } });
  } });
  try {
    const narrated = await provider.narrate(narratorContext);
    assert.deepEqual(narrated.decision, narratorDecision);
    assert.deepEqual(narrated.adjustments, [{ code: 'JSON_FENCE_REMOVED', path: 'decision' }]);
    const perceived = await provider.perceive(perceptionContext);
    assert.deepEqual(perceived.decision, perceptionDecision);
    const character = await provider.decideCharacter(characterContext);
    assert.deepEqual(character.decision.messages, characterTurn.speech.map(item => item.text));
    assert.deepEqual(character.turn.psychology.relationshipDelta, { trust: 0.05, familiarity: 0, affinity: 0 });
    assert.equal(character.adjustments?.[0].code, 'JSON_FENCE_REMOVED');
    assert.ok(character.adjustments?.some(item => item.code === 'DELTA_CLAMPED' && item.path === 'relationshipDelta.trust'));
    for (const result of [narrated, perceived, character]) {
      assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 9, model: 'tokener/fixture-model' });
      assert.equal((result.raw as any).stopReason, 'stop');
      assert.equal((result.raw as any).exposedTools, 0);
      assert.ok(Number.isFinite((result.raw as any).durationMs));
    }
    assert.equal(new Set(calls.map(call => call.env.OPENCLAW_STATE_DIR)).size, 2);
    assert.equal(new Set(calls.map(call => call.args[call.args.indexOf('--session-id') + 1])).size, 2);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('narrative methods reject role crossover, impossible perceptions and exposed host tools with cleanup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-narrative-invalid-'));
  let response = envelope();
  let calls = 0;
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'fixture-only' }, runCommand: async () => {
    calls++; return { stdout: JSON.stringify(response), stderr: '', code: 0 };
  }, requestCharacter: async () => {
    calls++;
    return Response.json({ choices: [{ message: { role: 'assistant', content: response.payloads[0].text }, finish_reason: 'stop' }] });
  } });
  const cases = [
    { invoke: () => provider.narrate(narratorContext), value: characterTurn },
    { invoke: () => provider.narrate(narratorContext), value: { ...narratorDecision, paragraphs: [{ ...narratorDecision.paragraphs[0], kind: 'psychology' }] } },
    { invoke: () => provider.perceive(perceptionContext), value: { ...perceptionDecision, observations: [{ ...perceptionDecision.observations[0], sourceIds: ['private-thought-not-observed'] }] } },
    { invoke: () => provider.perceive({ ...perceptionContext, sleeping: true }), value: perceptionDecision },
    { invoke: () => provider.decideCharacter(characterContext), value: decision },
    { invoke: () => provider.decideCharacter(characterContext), value: { ...characterTurn, speech: [{ to: 'invented-npc', text: '你好' }] } },
  ];
  try {
    for (const item of cases) {
      response = envelope(JSON.stringify(item.value));
      const before = calls;
      await assert.rejects(item.invoke());
      assert.equal(calls, before + 1);
      assert.deepEqual(await readdir(root), []);
    }
    for (const invoke of [() => provider.narrate(narratorContext), () => provider.perceive(perceptionContext)]) {
      response = envelope('{}\n{}');
      await assert.rejects(invoke(), /strict JSON/);
      response = envelope();
      Object.assign(response.meta.systemPromptReport.tools, { entries: [{ name: 'browser' }] });
      await assert.rejects(invoke(), /exposed tools/);
      assert.deepEqual(await readdir(root), []);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('provider failure diagnostics do not leak returned request or credential contents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-failure-'));
  try {
    const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'dummy' },
      runCommand: async () => ({ stdout: 'private prompt', stderr: 'secret credential value', code: 1 }) });
    await assert.rejects(provider.decide(context), (error: Error) =>
      !error.message.includes('private prompt') && !error.message.includes('secret credential value'));
    assert.deepEqual(await readdir(root), []);
    const exposed = envelope();
    Object.assign(exposed.meta.systemPromptReport.tools, { entries: [{ name: 'exec' }] });
    const unexpectedTools = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env: { TOKENER_API_KEY: 'dummy' },
      runCommand: async () => ({ stdout: JSON.stringify(exposed), stderr: '', code: 0 }) });
    await assert.rejects(unexpectedTools.decide(context), /exposed tools/);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a preparation failure removes the isolated directory before any subprocess starts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-prepare-'));
  let called = false;
  const env = { TOKENER_API_KEY: 'fixture-key', get PATH(): string { throw new Error('private preparation detail'); } };
  const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model', env,
    runCommand: async () => { called = true; return { stdout: '', stderr: '', code: 0 }; } });
  try {
    await assert.rejects(provider.decide(context), (error: Error) => error.message.includes('prepare isolated') && !error.message.includes('private preparation detail'));
    assert.equal(called, false);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('only cleans expired adapter directories after both recorded processes exit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-cleanup-'));
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const lease = { owner: 'ssai-openclaw-turn-v1', parentPid: deadPid, childPid: deadPid, expiresAt: 1 };
  try {
    for (const [name, value] of [
      ['turn-dead', lease],
      ['turn-parentalive', { ...lease, parentPid: process.pid }],
      ['turn-childalive', { ...lease, childPid: process.pid }],
      ['turn-untracked', { ...lease, childPid: null }],
      ['turn-unexpired', { ...lease, expiresAt: Date.now() + 60_000 }],
      ['turn-notours', { ...lease, owner: 'other-app' }],
    ] as const) {
      await mkdir(join(root, name));
      await writeFile(join(root, name, 'ssai-turn-lease.json'), JSON.stringify(value));
    }
    assert.equal(await cleanupAbandonedTurns(root), 1);
    assert.deepEqual((await readdir(root)).sort(), ['turn-childalive', 'turn-notours', 'turn-parentalive', 'turn-unexpired', 'turn-untracked']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('subprocess runner bounds execution time and stdout size', async () => {
  const base = { executable: process.execPath, cwd: process.cwd(), env: process.env, timeoutMs: 1000, maxOutputBytes: 1000 };
  await assert.rejects(runOpenClawCommand({ ...base, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 80 }), /timeout/);
  await assert.rejects(runOpenClawCommand({ ...base, args: ['-e', 'process.stdout.write("x".repeat(2000))'] }), /output size/);
});

test('installed OpenClaw calls a local stub for five isolated cognition roles with zero tools (not model quality)',
  { skip: process.env.SSAI_TEST_OPENCLAW !== '1', timeout: 120_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ssai-openclaw-wire-'));
    const requests: Record<string, unknown>[] = [];
    const turnRequests: CommandRequest[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      requests.push(input);
      assert.equal(req.url, '/v1/chat/completions');
      const prompt = JSON.stringify(input.messages);
      const content = JSON.stringify(prompt.includes('<narrator_context>') ? narratorDecision
        : prompt.includes('<perception_context>') ? perceptionDecision
        : input.stream === false ? characterTurn
        : prompt.includes('<world_context>') ? quietWorld : decision);
      if (input.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
          model: 'fixture-model', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
          model: 'fixture-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 } }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture-model',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 } }));
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    }).catch(async (error) => { await rm(root, { recursive: true, force: true }); throw error; });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    let diagnostic = '';
    const provider = new OpenClawProvider({ generationTransport: 'openclaw', stateRoot: root, modelId: 'fixture-model',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, timeoutMs: 45_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TOKENER_API_KEY: 'local-fixture-only', SSAI_MODEL_CONTEXT_WINDOW: '1000000', SSAI_MODEL_MAX_OUTPUT_TOKENS: '8192' },
      runCommand: async (request) => {
        const config = JSON.parse(await readFile(request.env.OPENCLAW_CONFIG_PATH!, 'utf8'));
        assert.equal(config.models.providers['openai-compatible'].models[0].contextWindow, 1000000);
        assert.equal(config.models.providers['openai-compatible'].models[0].maxTokens, 8192);
        if (request.args[0] === 'agent') turnRequests.push(request);
        const result = await runOpenClawCommand(request);
        diagnostic = result.stderr;
        return result;
      },
    });
    try {
      const report = await provider.doctor() as { ready: boolean; configSchemaValid: boolean; modelCallVerified: boolean; version: string; executable: string };
      assert.match(report.version,/2026\.9\.3/);
      assert.match(report.executable,/node_modules\/\.bin\/openclaw$/);
      assert.equal(report.ready, true);
      assert.equal(report.configSchemaValid, true);
      assert.equal(report.modelCallVerified, false);
      assert.equal(requests.length, 0);
      const result = await provider.decide(context).catch((error) => { throw new Error(`${error.message}\nStub diagnostics: ${diagnostic}`); });
      assert.deepEqual(result.decision, decision);
      assert.deepEqual(result.usage, {inputTokens:12,outputTokens:9,model:'openai-compatible/fixture-model'});
      assert.equal(requests.length, 1);
      assert.match(JSON.stringify(requests[0].messages), /林舟/);
      assert.ok(!requests[0].tools || (requests[0].tools as unknown[]).length === 0);
      assert.equal(requests[0].model, 'fixture-model');
      assert.deepEqual(await readdir(root), []);
      const worldResult = await provider.generateWorld(worldContext).catch((error) => { throw new Error(`${error.message}\nStub diagnostics: ${diagnostic}`); });
      assert.deepEqual(worldResult.decision, quietWorld);
      assert.deepEqual(worldResult.usage, {inputTokens:12,outputTokens:9,model:'openai-compatible/fixture-model'});
      assert.equal(requests.length, 2);
      assert.match(JSON.stringify(requests[1].messages), /<world_context>/);
      assert.ok(!requests[1].tools || (requests[1].tools as unknown[]).length === 0);
      assert.equal(JSON.stringify(requests[1].messages).includes(decision.messages[0]), false);
      assert.deepEqual(await readdir(root), []);
      assert.deepEqual((await provider.narrate(narratorContext)).decision, narratorDecision);
      assert.deepEqual((await provider.perceive(perceptionContext)).decision, perceptionDecision);
      const characterResult = await provider.decideCharacter(characterContext);
      assert.deepEqual(characterResult.turn, characterTurn);
      assert.deepEqual(characterResult.decision.messages, characterTurn.speech.map(item => item.text));
      assert.deepEqual(characterResult.usage, {inputTokens:12,outputTokens:9,model:'openai-compatible/fixture-model'});
      assert.equal(requests.length, 5);
      assert.match(JSON.stringify(requests[2].messages), /<narrator_context>/);
      assert.match(JSON.stringify(requests[3].messages), /<perception_context>/);
      assert.deepEqual((requests[4].messages as any[]).map(message => message.role), ['system', 'user']);
      assert.doesNotMatch(JSON.stringify(requests[4].messages), /叙事专有的幕后连续性|窗外一束光照在桌上|薄云缓缓遮住/);
      for (const request of requests) {
        assert.ok(!request.tools || (request.tools as unknown[]).length === 0);
        assert.equal(request.max_tokens ?? request.max_completion_tokens, 8192);
      }
      assert.equal(new Set(turnRequests.map(call => call.env.OPENCLAW_STATE_DIR)).size, 4);
      assert.equal(new Set(turnRequests.map(call => call.args[call.args.indexOf('--session-id') + 1])).size, 4);
      assert.deepEqual(await readdir(root), []);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

test('background semantic fallback uses independent configured model and validates every supplied choice',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ssai-semantic-provider-'));let calls=0;
 const batch={state:{pairs:[{subject:{text:'不食荤腥'},target:{text:'晚餐选店'}}]},questions:{pair_0:{type:'choice' as const,instructions:'判断关系',criteria:{constraint:'约束',uncertain:'未知'}}}};
 try{const provider=new OpenClawProvider({ generationTransport: 'openclaw',stateRoot:dir,modelId:'claude-sonnet-5',env:{TOKENER_API_KEY:'fixture-only',SSAI_MODEL_CONTEXT_WINDOW:'32768'},runCommand:async request=>{calls++;assert.ok(request.args.includes('agent'));assert.match(request.args.at(-1)!,/不能调用工具/);return{code:0,stdout:JSON.stringify(envelope(JSON.stringify({answers:{pair_0:{type:'choice',choice:'constraint',confidence:.98,probabilities:{constraint:.98,uncertain:.02}}}}))),stderr:''};}});
 const answer=await provider.judge(batch);assert.equal(answer.provider,'llm');assert.equal(answer.model,'tokener/fixture-model');assert.equal(answer.answers.pair_0.choice,'constraint');assert.equal(calls,1);assert.deepEqual(await readdir(dir),[]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
