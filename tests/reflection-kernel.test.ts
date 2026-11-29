import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {Kernel} from '../src/kernel.ts';
import {reflectionConfig} from '../src/fast-reflection.ts';
import {JevError, jevConfig, type Judge, type JudgmentBatch, type JudgmentResult} from '../src/jev.ts';
import {migrateNarrative} from '../src/narrative-runtime.ts';
import {prepareCharacterPrompt, validateCharacterTurn} from '../src/character-narrative.ts';
import {commitRestAction, sleepSnapshot} from '../src/sleep-state.ts';
import {messageIsRead} from '../src/message-awareness.ts';
import {OpenClawError} from '../src/providers/openclaw.ts';
import type {CharacterContext, CharacterTurn, NarrativeProvider} from '../src/narrative-types.ts';

const MINUTE = 60_000;
const quiet = (): CharacterTurn => ({psychology: {text: '留意眼前真实发生的事情。'}, speech: [], actions: [], nextWakeMinutes: 120});
function judgment(batch: JudgmentBatch, overrides: Record<string, string> = {}): JudgmentResult {
  const defaults: Record<string, string> = {complexity: 'simple', ambiguity: 'clear', significance: 'ordinary', attention: 'attend', action: 'acknowledge'};
  return {provider: 'jev', model: 'jev-1.13.0', durationMs: 1, answers: Object.fromEntries(Object.entries(batch.questions).map(([key, question]) => {
    const choice = overrides[key] ?? defaults[key] ?? 'none';
    return [key, {type: 'choice', choice, confidence: .98, probabilities: Object.fromEntries(Object.keys(question.criteria).map(k => [k, k === choice ? 1 : 0]))}];
  }))};
}
const provider = (fn: (context: CharacterContext) => Promise<CharacterTurn> | CharacterTurn): NarrativeProvider => ({
  narrate: async () => ({decision: {summary: '没有新的世界事件。', paragraphs: [], cast: [], continuity: '环境平静。', nextEventMinutes: 120}}),
  perceive: async () => ({decision: {summary: '没有新的感知。', observations: []}}),
  decideCharacter: async context => validateCharacterTurn(await fn(context), context),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {resolve = r;});
  return {promise, resolve};
}
async function fixture(t: any, judge: Judge, mode: 'prefer'|'direct' = 'prefer') {
  const root = mkdtempSync(join(tmpdir(), 'ssai-reflection-kernel-'));
  const options = {jev: judge, jevConfig: jevConfig({SSAI_JEV_MODE: 'off'}), reflectionConfig: reflectionConfig({SSAI_REFLECTION_MODE: mode})};
  let kernel = new Kernel(root, options), p = provider(quiet);
  await kernel.init({id: 'alice', personaPath: resolve('characters/linche.json'), provider: 'demo', clock: 'test'});
  const store = kernel.store('alice'), now = kernel.now(store);
  migrateNarrative(store, now);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  store.set('next_wake_at', now + 2 * 86_400_000); store.set('next_narrative_at', now + 2 * 86_400_000);
  kernel.narrativeProviders.set('alice', p);
  t.after(() => {if (!kernel.closed) kernel.close(); rmSync(root, {recursive: true, force: true});});
  return {root, get kernel() {return kernel;}, get store() {return kernel.store('alice');},
    now: () => kernel.now(kernel.store('alice')),
    set(fn: (context: CharacterContext) => Promise<CharacterTurn> | CharacterTurn) {p = provider(fn); kernel.narrativeProviders.set('alice', p);},
    send: (text = '窗边的花开了。') => kernel.dispatch('send', {id: 'alice', text}) as Promise<any>,
    tick: () => kernel.tickInstance('alice'),
    at(at: number) {const s = kernel.store('alice'); s.set('config', {...s.config, testNow: at});},
    restart() {if (!kernel.closed) kernel.close(); kernel = new Kernel(root, options); kernel.narrativeProviders.set('alice', p);},
  };
}
const count = (store: any, table: string, where = '1=1'): number => Number(store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n);
const eventStatus = (store: any, id: string): string => store.db.prepare('SELECT status FROM events WHERE id=?').get(id).status;

test('depth escalation runs immediately after a retired daily cap and commits once across restart', async t => {
  let jev=0,role=0;
  const f=await fixture(t,{judge:async batch=>{jev++;return judgment(batch);}});
  f.store.set('config',{...f.store.config,maxDailyCalls:1});
  const sent=await f.send();
  f.set(context=>{role++;if(role===1)return {...quiet(),psychology:{text:'需要仔细理解。',deepen:true}};assert.equal(context.reflection?.mode,'deep');assert.equal(context.reflection?.extendedContract,true);return quiet();});
  await f.tick();
  assert.equal(role,2);assert.equal(jev,1);
  assert.equal(eventStatus(f.store,sent.eventId),'done');
  assert.equal(count(f.store,'character_calls'),2);
  assert.equal(count(f.store,'narrative_entries',"kind='psychology'"),1);
  const row=f.store.db.prepare('SELECT due_at,attempts FROM events WHERE id=?').get(sent.eventId) as any;
  assert.equal(row.attempts,1);
  f.restart();
  f.at(row.due_at+1000);
  f.store.set('next_narrative_at',f.now()+2*86_400_000);
  f.set(context=>{role++;assert.equal(context.reflection?.mode,'deep');return quiet();});
  await f.tick();
  assert.equal(role,2);assert.equal(jev,1,'restart must not repeat a completed turn');
  assert.equal(eventStatus(f.store,sent.eventId),'done');
  assert.equal(f.store.get(`reflection_requires_depth:${sent.eventId}`),undefined);
});

// All model decisions are synthetic; every state lives in an isolated temporary instance.
test('one Jev route precedes one shallow role turn and only its confirmed result commits', async t => {
  const order: string[] = [], batches: JudgmentBatch[] = [];
  const f = await fixture(t, {judge: async batch => {
    order.push('jev'); batches.push(structuredClone(batch)); return judgment(batch, {joy: 'mild', curiosity: 'clear'});
  }});
  const sent = await f.send(), version = f.store.state.version;
  f.set(context => {
    order.push('character'); assert.equal(context.reflection?.mode, 'shallow');
    assert.equal(context.reflection?.hint, undefined);
    assert.doesNotMatch(context.reflection?.hint ?? '', /confidence|jev-1|reflection_route/i);
    assert.equal(prepareCharacterPrompt(context).input.firstImpression,undefined);
    return {...quiet(), speech: [{to: 'user', text: '开得真好看。'}]};
  });
  await f.tick();
  assert.deepEqual(order, ['jev', 'character']);
  assert.deepEqual(Object.keys(batches[0].questions), ['complexity', 'ambiguity', 'significance']);
  assert.equal(batches.length,1);
  assert.ok(!JSON.stringify(batches).includes(sent.eventId), 'host event IDs do not reach Jev');
  assert.equal(f.store.state.version, version + 1); assert.equal(eventStatus(f.store, sent.eventId), 'done');
  assert.deepEqual(f.store.messages().filter(m => m.direction === 'out').map(m => m.text), ['开得真好看。']);
  const run = f.store.db.prepare("SELECT decision FROM runs WHERE event_id=? AND status='completed'").get(sent.eventId) as any;
  assert.equal(JSON.parse(run.decision).reflection.route, 'shallow');
});

test('deep classification skips reaction candidates and preserves the original character model path', async t => {
  let jev = 0, role = 0;
  const f = await fixture(t, {judge: async batch => {jev++; return judgment(batch, {complexity: 'complex'});}});
  await f.send();
  f.set(context => {role++; assert.equal(context.reflection?.mode, 'deep'); assert.equal(context.reflection?.hint, undefined); return quiet();});
  await f.tick(); assert.equal(jev, 1); assert.equal(role, 1);
});

test('the shallow role can request deeper thought without committing its preliminary turn', async t => {
  let jev = 0, role = 0;
  const enteredDeep = deferred<void>(), finishDeep = deferred<void>();
  const f = await fixture(t, {judge: async batch => {jev++; return judgment(batch);}});
  const sent = await f.send(), before = structuredClone(f.store.state);
  f.set(async context => {
    role++;
    if (role === 1) {
      assert.equal(context.reflection?.mode, 'shallow');
      return {...quiet(), psychology: {text: '这件事还牵涉之前的感受，需要仔细想。', deepen: true}};
    }
    assert.equal(context.reflection?.mode, 'deep'); assert.equal(context.reflection?.hint, undefined);
    assert.deepEqual(f.store.state, before); assert.equal(count(f.store, 'messages', "direction='out'"), 0);
    enteredDeep.resolve(); await finishDeep.promise;
    return {...quiet(), psychology: {text: '想清楚了，慢一点说。', affect: {condition: {stress: .2, reason: '经过思考，知道自己需要一点时间。'}}}, speech: [{to: 'user', text: '我想了一下，还是慢慢来。'}]};
  });
  const ticking = f.tick(); await enteredDeep.promise;
  assert.equal(eventStatus(f.store, sent.eventId), 'running'); assert.equal(count(f.store, 'narrative_entries', "kind='psychology'"), 0);
  finishDeep.resolve(); await ticking;
  assert.equal(jev, 1); assert.equal(role, 2); assert.equal(f.store.state.version, before.version + 1);
  assert.equal(f.store.state.affect?.condition?.stress, .2); assert.equal(count(f.store, 'narrative_entries', "kind='psychology'"), 1);
  assert.deepEqual(f.store.messages().filter(m => m.direction === 'out').map(m => m.text), ['我想了一下，还是慢慢来。']);
  const run = f.store.db.prepare("SELECT decision FROM runs WHERE event_id=? AND status='completed'").get(sent.eventId) as any;
  assert.equal(JSON.parse(run.decision).reflection.reason, 'character_requested_depth');
  assert.equal(JSON.parse(run.decision).reflection.characterCalls, 2);
  const calls = f.store.db.prepare('SELECT ordinal,mode,status,prompt FROM character_calls ORDER BY ordinal').all() as any[];
  assert.deepEqual(calls.map(c => [c.ordinal, c.mode, c.status]), [[1, 'shallow', 'completed'], [2, 'deep', 'completed']]);
  assert.doesNotMatch(calls[0].prompt,/【最初的留意】/);
  assert.doesNotMatch(calls[1].prompt,/【最初的留意】/);
});

test('an invalid escalation cannot submit a message or partial state before a retry', async t => {
  const f = await fixture(t, {judge: async batch => judgment(batch)});
  const sent = await f.send(), before = structuredClone(f.store.state);
  f.set(() => ({...quiet(), psychology: {text: '还想继续想。', deepen: true}, speech: [{to: 'user', text: '这句不应该先发出。'}]}));
  await f.tick();
  assert.equal(eventStatus(f.store, sent.eventId), 'pending'); assert.deepEqual(f.store.state, before);
  assert.equal(count(f.store, 'messages', "direction='out'"), 0); assert.equal(count(f.store, 'narrative_entries', "kind='psychology'"), 0);
});

test('Jev transport failure returns to the role model and consumes the input once', async t => {
  let jev = 0, role = 0;
  const f = await fixture(t, {judge: async () => {jev++; throw new JevError('network');}});
  const sent = await f.send();
  f.set(context => {role++; assert.equal(context.reflection?.mode, 'deep'); return {...quiet(), speech: [{to: 'user', text: '我看到啦。'}]};});
  await f.tick(); assert.equal(jev, 1); assert.equal(role, 1); assert.equal(eventStatus(f.store, sent.eventId), 'done');
  assert.equal(count(f.store, 'messages', "direction='out'"), 1);
});

test('failed shallow generation retries through deep thought and records both calls with separate prompts and usage', async t => {
  let role = 0, jev = 0;
  const f = await fixture(t, {judge: async b => {jev++; return judgment(b, {joy: 'mild'});}});
  const sent = await f.send(), before = structuredClone(f.store.state);
  f.kernel.narrativeProviders.set('alice', {
    ...provider(quiet),
    decideCharacter: async context => {
      role++;
      if (role === 1) {
        assert.equal(context.reflection?.mode, 'shallow'); assert.equal(context.reflection?.hint, undefined);
        throw new OpenClawError('inference_failed', 'synthetic shallow generation failure', undefined,
          {usage: {inputTokens: 23, outputTokens: 7, model: 'fixture-character'}});
      }
      assert.equal(context.reflection?.mode, 'deep'); assert.equal(context.reflection?.hint, undefined);
      assert.deepEqual(f.store.state, before); assert.equal(count(f.store, 'messages', "direction='out'"), 0);
      return {...validateCharacterTurn({...quiet(), speech: [{to: 'user', text: '仔细看了，确实开了。'}]}, context), usage: {inputTokens: 31, outputTokens: 11, model: 'fixture-character'}};
    },
  });
  await f.tick();
  assert.equal(jev, 1); assert.equal(role, 2); assert.equal(eventStatus(f.store, sent.eventId), 'done');
  assert.equal(f.store.state.version, before.version + 1); assert.equal(count(f.store, 'messages', "direction='out'"), 1);
  const calls = f.store.db.prepare('SELECT ordinal,mode,status,prompt,usage FROM character_calls ORDER BY ordinal').all() as any[];
  assert.deepEqual(calls.map(c => [c.ordinal, c.mode, c.status]), [[1, 'shallow', 'failed'], [2, 'deep', 'completed']]);
  assert.doesNotMatch(calls[0].prompt,/【最初的留意】/);
  assert.doesNotMatch(calls[1].prompt,/【最初的留意】/);
  assert.equal(JSON.parse(calls[0].usage).inputTokens, 23); assert.equal(JSON.parse(calls[1].usage).inputTokens, 31);
  const run = f.store.db.prepare("SELECT decision,usage FROM runs WHERE event_id=? AND status='completed'").get(sent.eventId) as any;
  assert.equal(JSON.parse(run.decision).reflection.reason, 'shallow_generation_failed');
  assert.equal(JSON.parse(run.decision).reflection.characterCalls, 2);
  assert.equal(JSON.parse(run.usage).inputTokens, 54); assert.equal(JSON.parse(run.usage).outputTokens, 18);
});

test('deep-sleep unread messages cause neither Jev reflection nor a character call', async t => {
  let jev = 0, role = 0;
  const f = await fixture(t, {judge: async b => {jev++; return judgment(b);}});
  f.set(() => {role++; return quiet();});
  const rest = f.store.transaction(() => commitRestAction(f.store, {kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '好好休息。'}, 'sleep', 'isolated-sleep', f.now()));
  f.at(rest.asleepAt! + 35 * MINUTE); assert.equal(sleepSnapshot(f.store, f.now()).stage, 'deep');
  const sent = await f.send('深睡时尚未读到的秘密。'); await f.tick(); await f.tick();
  assert.equal(jev, 0); assert.equal(role, 0); assert.equal(messageIsRead(f.store, sent.eventId), false);
  assert.equal(eventStatus(f.store, sent.eventId), 'unread'); assert.equal(count(f.store, 'messages', "direction='out'"), 0);
});

test('new input arriving during routing makes the old turn stale before any character output', async t => {
  const started = deferred<void>(), release = deferred<void>(); let jev = 0, role = 0;
  const f = await fixture(t, {judge: async b => {
    jev++; if (jev === 1) {started.resolve(); await release.promise;} return judgment(b);
  }});
  f.set(() => {role++; return {...quiet(), speech: [{to: 'user', text: '不应提交旧回应。'}]};});
  const first = await f.send('第一句话。'), version = f.store.state.version;
  const ticking = f.tick(); await started.promise;
  const second = await f.send('等一下，我想更正前面的话。'); release.resolve(); await ticking;
  assert.equal(role, 0); assert.equal(count(f.store, 'messages', "direction='out'"), 0);
  assert.equal(f.store.state.version, version); assert.equal(eventStatus(f.store, first.eventId), 'pending');
  assert.equal(eventStatus(f.store, second.eventId), 'pending'); assert.equal(count(f.store, 'runs', "status='stale'"), 1);
});

test('a failed deeper character request preserves the queue and retries without duplicate publication', async t => {
  let role = 0;
  const f = await fixture(t, {judge: async b => judgment(b)});
  const sent = await f.send(), version = f.store.state.version;
  f.set(context => {
    role++;
    if (context.reflection?.mode === 'shallow') return {...quiet(), psychology: {text: '需要仔细想。', deepen: true}};
    throw Error('synthetic deep-provider failure');
  });
  await f.tick(); assert.equal(role, 2); assert.equal(eventStatus(f.store, sent.eventId), 'pending');
  assert.equal(f.store.state.version, version); assert.equal(count(f.store, 'messages', "direction='out'"), 0);
  f.restart(); f.set(() => ({...quiet(), speech: [{to: 'user', text: '现在想清楚了。'}]}));
  await f.kernel.dispatch('retry', {id: 'alice'}); await f.tick();
  assert.equal(eventStatus(f.store, sent.eventId), 'done'); assert.equal(f.store.state.version, version + 1);
  assert.equal(count(f.store, 'messages', "direction='out'"), 1); assert.equal(count(f.store, 'runs', "status='failed'"), 1);
});

test('cancellation during routing retains the input for a restart and never calls the role on an aborted turn', async t => {
  const started = deferred<void>(); let block = true, role = 0;
  const f = await fixture(t, {judge: async b => {
    if (block) {started.resolve(); return await new Promise<JudgmentResult>(() => {});}
    return judgment(b);
  }});
  f.set(() => {role++; return {...quiet(), speech: [{to: 'user', text: '重新读到了。'}]};});
  const sent = await f.send(), version = f.store.state.version;
  const ticking = f.tick(); await started.promise; f.kernel.stopJudgments(); await ticking;
  assert.equal(role, 0); assert.equal(eventStatus(f.store, sent.eventId), 'pending');
  assert.equal(f.store.state.version, version); assert.equal(count(f.store, 'messages', "direction='out'"), 0);
  block = false; f.restart(); await f.kernel.dispatch('retry', {id: 'alice'}); await f.tick();
  assert.equal(role, 1); assert.equal(eventStatus(f.store, sent.eventId), 'done');
  assert.equal(count(f.store, 'messages', "direction='out'"), 1);
});


test('direct mode processes user input with zero Jev calls and records the real character attempt',async t=>{
  let jev=0,role=0;
  const f=await fixture(t,{judge:async batch=>{jev++;return judgment(batch);}},'direct');
  const sent=await f.send('我去倒杯水，一会儿回来。');
  f.set(c=>{role++;assert.equal(c.reflection?.mode,'shallow');return {...quiet(),speech:[{to:'user',text:'好，一会儿聊。'}]};});
  await f.tick();assert.equal(jev,0);assert.equal(role,1);assert.equal(eventStatus(f.store,sent.eventId),'done');
  assert.equal(count(f.store,'semantic_calls',"task='reflection'"),0);
  assert.equal(count(f.store,'character_calls',"mode='shallow' AND status='completed'"),1);
});

test('direct mode preserves character-requested deepening and submits only the final state',async t=>{
  let jev=0,role=0;
  const f=await fixture(t,{judge:async b=>{jev++;return judgment(b);}},'direct');
  const sent=await f.send('你为什么总是这样说？'),before=f.store.state.version;
  f.set(c=>{role++;if(role===1)return {...quiet(),psychology:{text:'需要回想前面的经过。',deepen:true}};
    assert.equal(c.reflection?.mode,'deep');assert.equal(f.store.state.version,before);
    return {...quiet(),speech:[{to:'user',text:'我想想刚才哪里没说清楚。'}]};});
  await f.tick();assert.equal(jev,0);assert.equal(role,2);assert.equal(f.store.state.version,before+1);
  assert.equal(eventStatus(f.store,sent.eventId),'done');assert.equal(count(f.store,'messages',"direction='out'"),1);
});
