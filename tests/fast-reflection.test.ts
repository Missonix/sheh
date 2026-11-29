import test from 'node:test';
import assert from 'node:assert/strict';
import {fastReflection, reflectionConfig, type ReflectionConfig, type ReflectionInput} from '../src/fast-reflection.ts';
import {JevError, type Judge, type JudgmentBatch, type JudgmentResult} from '../src/jev.ts';

const config = reflectionConfig({SSAI_REFLECTION_MODE: 'prefer'});
const input: ReflectionInput = {surface: {identity: '重视真诚，也喜欢观察日常小事。', input: '窗边的花开了。', currentFeeling: '刚忙完，有点疲倦。'}};
function result(batch: JudgmentBatch, overrides: Record<string, string> = {}, confidence = .97): JudgmentResult {
  const choices: Record<string, string> = {complexity: 'simple', ambiguity: 'clear', significance: 'ordinary', attention: 'attend', action: 'acknowledge'};
  return {provider: 'jev', model: config.model, durationMs: 2, answers: Object.fromEntries(Object.entries(batch.questions).map(([key, q]) => {
    const choice = overrides[key] ?? choices[key] ?? 'none';
    return [key, {type: 'choice', choice, confidence, probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === choice ? 1 : 0]))}];
  }))};
}

test('reflection routing has an independent off/shadow/prefer configuration', async () => {
  assert.equal(reflectionConfig({SSAI_JEV_MODE: 'prefer'}).mode, 'off');
  assert.equal(reflectionConfig({SSAI_REFLECTION_MODE: 'shadow'}).mode, 'shadow');
  assert.equal(reflectionConfig({SSAI_REFLECTION_MODE: 'invalid'}).mode, 'off');
  let calls = 0;
  const r = await fastReflection(input, {judge: async b => {calls++; return result(b);}}, reflectionConfig({}));
  assert.equal(calls, 0); assert.equal(r.route, 'deep'); assert.equal(r.characterHint, undefined);
});

test('optional routing uses one focused batch and never prescribes an emotion', async () => {
  const captured: JudgmentBatch[]=[];
  const before=structuredClone(input);
  const out=await fastReflection(input,{judge:async b=>{captured.push(structuredClone(b));return result(b);}},config);
  assert.equal(out.route,'shallow');assert.equal(captured.length,1);
  assert.deepEqual(captured[0].state,input.surface);assert.deepEqual(input,before);
  assert.deepEqual(Object.keys(captured[0].questions),['complexity','ambiguity','significance']);
  assert.equal(out.characterHint,undefined);assert.equal(out.diagnostics.length,1);
  assert.equal(out.diagnostics[0].adopted,true);
});

test('direct character path skips Jev entirely but preserves guard and context boundaries',async()=>{
  const direct=reflectionConfig({SSAI_REFLECTION_MODE:'direct'});
  let calls=0;const judge:Judge={judge:async b=>{calls++;return result(b);}};
  const r=await fastReflection(input,judge,direct);
  assert.equal(r.route,'shallow');assert.equal(r.reason,'direct_character');assert.equal(r.characterHint,undefined);
  for(const safeguards of [{reminder:true},{dream:true},{incompleteContext:true},{importantUnresolvedConversation:true},{newToolError:true}]){
    assert.equal((await fastReflection({...input,safeguards},judge,direct)).route,'deep');
  }
  assert.equal((await fastReflection({surface:{}},judge,direct)).route,'deep');
  assert.equal(calls,0);
});

test('unknown, non-simple or low-confidence routing never invokes shallow decisions', async () => {
  for (const [overrides, confidence] of [
    [{complexity: 'unknown'}, .99], [{complexity: 'complex'}, .99], [{ambiguity: 'ambiguous'}, .99],
    [{significance: 'consequential'}, .99], [{}, .84],
  ] as Array<[Record<string, string>, number]>) {
    let calls = 0;
    const r = await fastReflection(input, {judge: async b => {calls++; return result(b, overrides, confidence);}}, config);
    assert.equal(calls, 1); assert.equal(r.route, 'deep'); assert.equal(r.characterHint, undefined);
  }
});

test('critical events and incomplete material skip judging without publishing guard metadata', async () => {
  for (const key of ['reminder', 'dream', 'newToolError', 'importantUnresolvedConversation', 'incompleteContext']) {
    const r = await fastReflection({...input, safeguards: {[key]: true}}, {judge: async () => {throw Error('must not run');}}, config);
    assert.equal(r.route, 'deep'); assert.equal(r.reason, `guard:${key}`);
  }
  for (const surface of [null, {}, [], {memories: [{text: '局部内容', truncated: true}]}]) {
    const r = await fastReflection({surface}, {judge: async () => {throw Error('must not run');}}, config);
    assert.equal(r.reason, 'incomplete_surface');
  }
  let calls = 0;
  const oversized = await fastReflection({surface: {text: '字'.repeat(17000)}}, {judge: async b => {calls++; return result(b);}}, config);
  assert.equal(oversized.route, 'deep'); assert.equal(calls, 0); assert.equal(oversized.reason, 'request_limit');
});

test('shadow measures the routing call without changing the full character path', async () => {
  let calls = 0;
  const r = await fastReflection(input, {judge: async b => {calls++; return result(b);}}, {...config, mode: 'shadow'});
  assert.equal(calls, 1); assert.equal(r.route, 'deep'); assert.equal(r.reason, 'shadow');
  assert.equal(r.characterHint, undefined); assert.ok(r.diagnostics.every(d => !d.adopted));
});

test('missing, invalid or failed results fall back to deep without retrying or leaking errors', async () => {
  for (const failure of ['partial', 'invented', 'provider', 'network']) {
    let calls = 0;
    const r = await fastReflection(input, {judge: async b => {
      calls++;
      if (failure === 'network') throw new Error('upstream-secret-must-stay-private');
      const reply = result(b);
      if (failure === 'partial') delete reply.answers.ambiguity;
      if (failure === 'invented') reply.answers.ambiguity.choice = 'invented';
      if (failure === 'provider') reply.provider = 'llm';
      return reply;
    }}, config);
    assert.equal(calls, 1); assert.equal(r.route, 'deep'); assert.equal(r.characterHint, undefined);
    assert.doesNotMatch(JSON.stringify(r), /upstream-secret/);
  }
});

test('the wrapper bounds a judge that ignores deadlines and has no retry', async () => {
  let calls = 0, childSignal: AbortSignal | undefined;
  const r = await fastReflection(input, {judge: async (_b, options) => {
    calls++; childSignal = options?.signal; return await new Promise<JudgmentResult>(() => {});
  }}, {...config, timeoutMs: 10, totalBudgetMs: 20});
  assert.equal(calls, 1); assert.equal(r.reason, 'timeout'); assert.equal(childSignal?.aborted, true);
});

test('one request is bounded by the total budget', async () => {
  const budgets:number[]=[];
  const r=await fastReflection(input,{judge:async(_b,options)=>{
    budgets.push(options!.timeoutMs!);return new Promise<JudgmentResult>(()=>{});
  }},{...config,timeoutMs:500,totalBudgetMs:30});
  assert.equal(r.reason,'timeout');assert.equal(budgets.length,1);assert.ok(budgets[0]<=30);
});

test('abort is propagated and does not silently start a deep model after cancellation', async () => {
  const controller = new AbortController(); let child: AbortSignal | undefined;
  const pending = fastReflection(input, {judge: async (_b, options) => {
    child = options?.signal; controller.abort(); return await new Promise<JudgmentResult>(() => {});
  }}, config, controller.signal);
  await assert.rejects(pending, (e: unknown) => e instanceof JevError && e.code === 'cancelled');
  assert.equal(child?.aborted, true);
  let calls = 0;
  await assert.rejects(fastReflection(input, {judge: async b => {calls++; return result(b);}}, config, AbortSignal.abort()));
  assert.equal(calls, 0);
});

test('no implicit cache reuses a previous turn and routing snapshots are isolated from mutation', async () => {
  const mutable = structuredClone(input); let calls = 0;
  const judge: Judge = {judge: async b => {
    calls++;
    assert.equal((b.state as any).input, '窗边的花开了。');
    (mutable.surface as any).input = '后来发生的另一件事';
    return result(b);
  }};
  await fastReflection(mutable, judge, config);
  await fastReflection(input, judge, config);
  assert.equal(calls, 2);
});
