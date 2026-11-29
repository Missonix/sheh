import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { prepareCharacterPrompt, validateCharacterTurn } from '../src/character-narrative.ts';
import { translateCharacterModelTurn } from '../src/character-surface.ts';
import { executeUnderstandingTool } from '../src/understanding-tools.ts';
import { executeMemoryTool } from '../src/memory-tools.ts';
import { resolveUnderstandingSources, searchUnderstandings, understandingContext } from '../src/understanding.ts';
import { messageIsRead } from '../src/message-awareness.ts';
import { jevConfig } from '../src/jev.ts';
import { reflectionConfig } from '../src/fast-reflection.ts';
import type { CharacterContext, CharacterTurn, NarrativeProvider } from '../src/narrative-types.ts';

const NOW = Date.parse('2026-09-23T02:00:00Z'), MINUTE = 60_000;
const quiet = (): CharacterTurn => ({ psychology: { text: '继续眼前的事，没有把尚未了解的事当作事实。' }, speech: [], actions: [], nextWakeMinutes: 120, conversation: { next: 'finish' } });
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-understanding-review-kernel-'));
  const options = { jevConfig: jevConfig({ SSAI_JEV_MODE: 'off' }), reflectionConfig: reflectionConfig({ SSAI_REFLECTION_MODE: 'off' }), jev: { judge: async (): Promise<never> => { throw new Error('Fixture forbids network calls'); } } };
  let kernel = new Kernel(root, options), calls = 0, narrations = 0, perceptions = 0;
  let script: (context: CharacterContext) => CharacterTurn = quiet;
  let world: string[] = [];
  const contexts: CharacterContext[] = [];
  const provider: NarrativeProvider = {
    decideCharacter: async context => { calls++; contexts.push(context); return validateCharacterTurn(script(context), context); },
    narrate: async () => { narrations++; const paragraphs = world; world = []; return { decision: { summary: '眼前发生了几件能实际观察到的事。', paragraphs: paragraphs.map(text => ({ kind: 'world' as const, text, knownBy: [], sourceIds: [] })), cast: [], continuity: '只依照实际发生的事继续。', nextEventMinutes: 1440 } }; },
    perceive: async context => { perceptions++; return { decision: { summary: '实际看见与听见这些事。', observations: context.candidates.map(entry => ({ text: entry.text, sourceIds: [entry.id], sense: 'sight' as const })) } }; },
  };
  await kernel.init({ id: 'alice', personaPath: resolve('characters/linche.json'), provider: 'demo', clock: 'test' });
  const initial = kernel.store('alice'); initial.set('config', { ...initial.config, testNow: NOW }); migrateNarrative(initial, NOW);
  initial.db.prepare("UPDATE events SET status='done' WHERE status='pending'").run();
  initial.set('next_wake_at', NOW + 120 * MINUTE); initial.set('next_narrative_at', NOW + 120 * MINUTE);
  kernel.narrativeProviders.set('alice', provider);
  t.after(() => { if (!kernel.closed) kernel.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    get kernel() { return kernel; }, get store() { return kernel.store('alice'); }, get calls() { return calls; }, get narrations() { return narrations; }, get perceptions() { return perceptions; }, contexts,
    now() { return kernel.now(kernel.store('alice')); },
    time(at: number) { const store = kernel.store('alice'); store.set('config', { ...store.config, testNow: at }); },
    script(value: typeof script) { script = value; },
    world(texts: string[]) { world = texts; kernel.store('alice').set('next_narrative_at', kernel.now(kernel.store('alice'))); },
    send(text: string) { return kernel.dispatch('send', { id: 'alice', text }) as Promise<{ eventId: string }>; },
    wake(reason: string) { const store = kernel.store('alice'); store.enqueue('wake', { reason }, `fixture:${reason}`, kernel.now(store)); },
    async ticks(count = 1) { for (let i = 0; i < count; i++) await kernel.tickInstance('alice'); const errors = kernel.store('alice').db.prepare("SELECT error FROM runs WHERE status='failed'").all(); assert.deepEqual(errors, []); },
    restart() { kernel.close(); kernel = new Kernel(root, options); kernel.narrativeProviders.set('alice', provider); },
  };
}

test('a rejected review keeps usage, rolls back speech, and supplies actionable repair on its existing retry', async t => {
  const f = await fixture(t), provider = f.kernel.narrativeProviders.get('alice')!;
  const original = provider.decideCharacter.bind(provider);
  provider.decideCharacter = async context => ({ ...await original(context), usage: { inputTokens: 123, outputTokens: 45 } });
  f.script(() => ({ ...quiet(), psychology: { text: '暂时只想到一些新的事情。', understandingReview: { outcome: 'changed', reason: '有新想法。' } }, speech: [{to:'user',text:'这条尚未通过校验的话不能发出。'}] }));
  const sent = await f.send('我喜欢摄影。');
  await f.kernel.tickInstance('alice');
  const failed: any = f.store.db.prepare("SELECT error,usage FROM runs WHERE event_id=? AND status='failed'").get(sent.eventId);
  assert.match(failed.error, /认识审视标为 changed/);
  assert.deepEqual(JSON.parse(failed.usage), { inputTokens: 123, outputTokens: 45 });
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM messages WHERE direction='out'").get()!.n, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM understanding_review_receipts').get()!.n, 0);
  f.script(context => {
    assert.match(prepareCharacterPrompt(context).prompt, /对其他新输入形成的认识不能代替这次回顾/);
    return { ...quiet(), psychology: { text: '只听到对方介绍兴趣，目前不急着作更深判断。', understandingReview: { outcome: 'unchanged', reason: '这次没有进一步形成认识。' } } };
  });
  const due = Number(f.store.db.prepare('SELECT due_at FROM events WHERE id=?').get(sent.eventId)!.due_at);
  f.time(due); await f.kernel.tickInstance('alice');
  assert.equal(f.store.db.prepare('SELECT status FROM events WHERE id=?').get(sent.eventId)!.status,'done');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM runs WHERE event_id=? AND status='failed'").get(sent.eventId)!.n,1,'original failure remains auditable');
});

test('real kernel links an actually read conversation and perceived NPC/world/events to separate aspects and exact recall', async t => {
  const f = await fixture(t), userText = '我平时喜欢摄影，但不喜欢别人没问我就翻看相册。';
  const sights = ['邻居陈阿姨看见林澈落下零钱，走过来把零钱还给他。', '公告栏贴出水管检修结束、已经恢复供水的通知。', '街口司机看见行人准备过路，停下车让行。'];
  f.script(context => {
    const base = quiet();
    if (context.trigger.kind === 'user_message') {
      assert.ok(context.understandingReview?.context.experiences.some(item => item.text === userText));
      const prepared = prepareCharacterPrompt(context);
      assert.ok(prepared.prompt.includes(userText)); assert.ok(prepared.prompt.includes('值得重新想一想的已知经历'));
      assert.ok(!JSON.stringify(prepared.input).includes('receipt'));
      const conditional = '本轮会回顾“值得重新想一想的已知经历”';
      const rules = prepared.sections.find(section => section.id === 'rules')!;
      assert.ok(prepared.prompt.slice(rules.start, rules.end).includes(conditional));
      assert.ok(!JSON.stringify(prepared.input).includes('psychology.understandingReview'), 'protocol instructions remain outside natural character input');
      assert.ok(!prepareCharacterPrompt({ ...context, understandingReview: undefined }).prompt.includes(conditional));
      assert.ok(!prepareCharacterPrompt({ ...context, understandingReview: { ...context.understandingReview!, context: { ...context.understandingReview!.context, experiences: [] } } }).prompt.includes(conditional), 'a host receipt without actually rendered review material cannot request a review result');
      return { ...base, psychology: { text: '对方愿意介绍爱好，也明确说出了相册的边界。我愿意聊摄影，但应先征得同意。', understandingReview: { outcome: 'changed', reason: '了解了一项明确的兴趣和相处边界，分别保留。' }, understandings: [
        { subject: '正在通信的对方', kind: 'person', aspect: '摄影兴趣', text: '对方告诉我平时喜欢摄影，我觉得多了一个可聊的话题，但还不知道喜欢拍什么。', conclusion: '对方自述喜欢摄影，具体偏好仍待了解。', evidence: [{ text: userText, source: 'user' }] },
        { subject: '正在通信的对方', kind: 'person', aspect: '相册边界', text: '对方明确不喜欢别人没询问就翻看相册，我会先问是否愿意分享。', conclusion: '看对方相册前先征求同意。', evidence: [{ text: userText, source: 'user' }] },
      ] }, speech: [{ to: 'user', text: '明白，想看之前我会先问你。你平时喜欢拍什么？' }] };
    }
    if (context.trigger.kind === 'observation') {
      assert.equal(context.understandingReview?.context.experiences.length, 3);
      return { ...base, psychology: { text: '陈阿姨这次帮了忙，我感受到善意。恢复供水与街口让行是不同的见闻，只按各自依据保留理解。', understandingReview: { outcome: 'changed', reason: '这些实际见闻让我分别认识到邻居的善意、停水已结束和这次交通中的礼让。' }, understandings: [
        { subject: '陈阿姨', kind: 'person', aspect: '这次给予的帮助', text: '陈阿姨主动归还零钱，让我对她多了一点好感，但还不足以了解她全部为人。', conclusion: '这次归还零钱的举动让我感到善意。', evidence: [{ text: sights[0], source: 'perception' }] },
        { subject: '这次街区停水', kind: 'event', aspect: '对接下来的安排', text: '我看见恢复供水的通知，觉得可以继续原先的安排，实际用水时再确认。', conclusion: '通知称已经恢复供水，我尚未亲自试水。', evidence: [{ text: sights[1], source: 'perception' }] },
        { subject: '街区交通', kind: 'world', aspect: '行人与司机相处', text: '这位司机主动让行，让我觉得这次过路比较安心，但不能据此概括所有司机。', conclusion: '我这次看见了主动让行，整体情况仍需继续了解。', evidence: [{ text: sights[2], source: 'perception' }] },
      ] } };
    }
    return base;
  });
  const sent = await f.send(userText); await f.ticks();
  assert.equal(messageIsRead(f.store, sent.eventId, f.now()), true);
  assert.equal(f.calls, 1);
  assert.deepEqual(f.store.db.prepare('SELECT outcome,explicit FROM understanding_review_receipts').all().map(row => ({ ...row })), [{ outcome: 'changed', explicit: 1 }]);
  assert.deepEqual(new Set(searchUnderstandings(f.store, { kind: 'person' }, f.now()).entries.map(item => item.aspect)), new Set(['摄影兴趣', '相册边界']));
  const directory = join(f.store.dir, 'understandings'), personFile = readdirSync(directory).find(name => name.startsWith('person-'))!;
  const file = readFileSync(join(directory, personFile), 'utf8'); assert.match(file, /摄影兴趣/); assert.match(file, /相册边界/); assert.ok(file.includes(userText));
  f.time(NOW + MINUTE); f.world(sights); await f.ticks(5);
  assert.equal(f.narrations, 1); assert.equal(f.perceptions, 1); assert.equal(f.calls, 2, 'no extra understanding model turn');
  assert.equal(searchUnderstandings(f.store, {}, f.now()).total, 5);
  assert.equal(searchUnderstandings(f.store, { subject: '陈阿姨' }, f.now()).entries[0].kind, 'person');
  assert.equal(searchUnderstandings(f.store, { kind: 'event' }, f.now()).total, 1);
  assert.equal(searchUnderstandings(f.store, { kind: 'world' }, f.now()).total, 1);
  assert.equal(understandingContext(f.store, '陈阿姨', f.now()).subjects[0].aspect, '这次给予的帮助');
  const domainSources = ['陈阿姨', '这次街区停水', '街区交通'].map(subject => resolveUnderstandingSources(f.store, { subject }, f.now()));
  assert.ok(domainSources.every(sources => sources.length === 1));
  assert.equal(new Set(domainSources.flat()).size, 3, 'each understanding retains only its own perceived origin');
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM understanding_review_queue WHERE status='pending'").get()!.n, 0);

  const args = { subject: '陈阿姨', kind: 'person', aspect: '这次给予的帮助' };
  const result = executeUnderstandingTool(f.store, 'search_understandings', args, f.now()); assert.equal(result.status, 'succeeded');
  const original = f.contexts.at(-1)!;
  const receipt = (tool: string, output: any, toolArgs: Record<string, string>) => prepareCharacterPrompt({ ...original, now: f.now(), trigger: { id: 'fixture-recall', kind: 'tool_result', createdAt: f.now(), body: { tool, status: output.status, output: output.output, args: toolArgs } }, understandingReview: undefined });
  const shown = receipt('search_understandings', result, args), found = shown.input.trigger.body.output.entries[0];
  assert.equal(found.aspect, '这次给予的帮助');
  const translated: any = translateCharacterModelTurn({ ...quiet(), actions: [{ kind: 'tool', tool: 'read_understanding', args: { ...args, passage: found.passage, at: found.at } }] }, shown.references);
  const read = executeUnderstandingTool(f.store, 'read_understanding', translated.actions[0].args, f.now()); assert.equal(read.status, 'succeeded');
  const readShown = receipt('read_understanding', read, translated.actions[0].args);
  assert.equal(readShown.input.trigger.body.output.aspect, '这次给予的帮助');
  const source = readShown.input.trigger.body.output.sourceEvidence.find((item: any) => item.text === sights[0]); assert.ok(source);
  const origin: any = translateCharacterModelTurn({ ...quiet(), actions: [{ kind: 'tool', tool: 'read_experience', args: { passage: source.text, at: source.at } }] }, readShown.references);
  const full = executeMemoryTool(f.store, 'read_experience', origin.actions[0].args, f.now()); assert.equal(full.status, 'succeeded');
  assert.ok(JSON.stringify(full.output).includes(sights[0]));
});

test('missing review result keeps durable work after restart and waits for an existing awake turn', async t => {
  const f = await fixture(t), text = '我需要想一会儿再回答，这不表示我不愿意和你交流。';
  f.script(context => { assert.ok(context.understandingReview); return { ...quiet(), speech: [{ to: 'user', text: '好，你慢慢想。' }] }; });
  await f.send(text); await f.ticks();
  assert.equal(f.calls, 1);
  const pending: any = f.store.db.prepare('SELECT status,due_at,attempts FROM understanding_review_queue').get();
  assert.equal(pending.status, 'pending'); assert.equal(pending.attempts, 1); assert.equal(pending.due_at, NOW + 15 * MINUTE);
  assert.equal(searchUnderstandings(f.store, {}, f.now()).total, 0);
  const receipt: any = f.store.db.prepare('SELECT outcome,explicit FROM understanding_review_receipts').get(); assert.equal(receipt.outcome, 'deferred'); assert.equal(receipt.explicit, 0);
  const wakeAt = f.store.get('next_wake_at'), eventCount = f.store.db.prepare('SELECT count(*) n FROM events').get()!.n;
  f.restart(); f.time(NOW + 16 * MINUTE); await f.ticks(3);
  assert.equal(f.calls, 1, 'the pending review does not schedule its own model call');
  assert.equal(f.store.get('next_wake_at'), wakeAt);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM events').get()!.n, eventCount, 'no wake event is created for the deferred review');
  f.script(context => {
    assert.ok(context.understandingReview?.context.experiences.some(item => item.text === text));
    return { ...quiet(), psychology: { text: '回想那次解释，我仍认为需要时间不等于不愿交流，但还需要实际相处。', understandingReview: { outcome: 'unchanged', reason: '这次回想没有进一步改变认识，不额外下结论。' } } };
  });
  f.wake('已经安排好的思考'); await f.ticks();
  assert.equal(f.calls, 2); assert.equal(searchUnderstandings(f.store, {}, f.now()).total, 0);
  assert.equal(f.store.db.prepare('SELECT status FROM understanding_review_queue').get()!.status, 'reviewed');
  assert.deepEqual(f.store.db.prepare('SELECT outcome FROM understanding_review_receipts ORDER BY seq').all().map(item => item.outcome), ['deferred', 'unchanged']);
});
