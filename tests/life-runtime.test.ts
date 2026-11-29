import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../src/kernel.ts';
import { loadPersona } from '../src/domain.ts';
import { createLifeState } from '../src/life.ts';
import { DemoProvider } from '../src/providers/demo.ts';
import type { Decision, DecisionContext, DecisionResult } from '../src/types.ts';
import type { LifeExperience, LifeState } from '../src/life-types.ts';

const MINUTE = 60_000;
const personaPath = fileURLToPath(new URL('../characters/linche.json', import.meta.url));
const silent = (): DecisionResult => ({ decision: { messages: [], summary: '观察生活，暂不联系。', nextWakeMinutes: 720 } });
async function fixture(id = 'linche') {
  const root = await mkdtemp(join(tmpdir(), 'ssai-life-runtime-'));
  const kernel = new Kernel(root);
  await kernel.init({ id, personaPath, provider: 'demo', clock: 'test' });
  const store = kernel.store(id); store.set('config', { ...store.config, lifeEngine: 'legacy' });
  kernel.providers.set(id, { decide: async () => silent() });
  return { root, kernel, id };
}
async function advance(kernel: Kernel, id: string, minutes: number) {
  await kernel.dispatch('advance', { id, minutes });
  await kernel.tickInstance(id);
}
const life = (kernel: Kernel, id: string) => kernel.store(id).get<LifeState>('life')!;
async function send(kernel: Kernel, id: string, text: string) {
  return await kernel.dispatch('send', { id, text }) as { eventId: string };
}
function forcePendingLifeDue(kernel: Kernel, id: string) {
  const store = kernel.store(id), now = kernel.now(store);
  const pending = store.db.prepare("SELECT id FROM events WHERE kind='life' AND status='pending' LIMIT 1").get() as { id: string } | undefined;
  if (pending) store.db.prepare('UPDATE events SET due_at=? WHERE id=?').run(now, pending.id);
  else store.enqueue('life', { reason: '测试中观察已有生活经历' }, `test-reflection:${now}`, now);
}

test('explicit legacy life remains enabled without its flag and progresses and thinks despite a retired zero quota', async () => {
  const { root, kernel, id } = await fixture();
  try {
    const store = kernel.store(id), config = store.config;
    assert.equal(config.lifeEnabled, true);
    delete config.lifeEnabled; // Represents an existing instance created before the life feature.
    config.maxDailyCalls = 0;
    store.set('config', config);
    let calls = 0;
    kernel.providers.set(id, { decide: async () => { calls++; return silent(); } });
    await kernel.tickInstance(id);
    const firstActivity = life(kernel, id).current.id;
    for (let step = 0; step < 12; step++) await advance(kernel, id, 30);
    const experiences = store.lifeExperiences(1000);
    assert.ok(experiences.filter(item => item.kind === 'small_event').length >= 5);
    assert.ok(new Set(experiences.map(item => item.activityId)).size >= 3);
    assert.notEqual(life(kernel, id).current.id, firstActivity);
    assert.ok(experiences.every(item => item.at <= kernel.now(store)));
    assert.ok(calls > 0);
    assert.equal(store.messages().length, 0);
    assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='world'").get() as any).n), 0);
    assert.ok(Number((store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='life' AND status='pending'").get() as any).n) <= 1);
    assert.ok(kernel.status(id).pendingEvents <= 3);
    assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM runs').get() as any).n), calls);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('sleep generates a persisted dream without model calls, tools or messages and exposes it after waking', async () => {
  const persona = await loadPersona(personaPath), bedtime = Date.parse('2026-09-10T15:00:00Z');
  const id = Array.from({ length: 40 }, (_, index) => `dream-${index}`).find(candidate => {
    const planned = createLifeState(candidate, persona, bedtime);
    return planned.current.nextMomentAt < planned.current.endsAt;
  });
  assert.ok(id, 'Fixture must select a deterministic dream night, not depend on chance during execution');
  const { root, kernel } = await fixture(id);
  try {
    const store = kernel.store(id), config = store.config;
    config.testNow = bedtime; store.set('config', config);
    const state = store.state; state.updatedAt = bedtime; store.set('state', state);
    const source = store.db.prepare("SELECT id FROM events WHERE kind='arrival'").get() as { id: string };
    store.db.prepare('INSERT INTO actions(id,source_event_id,tool,args,created_at) VALUES (?,?,?,?,?)').run('sleep-pending-write', source.id, 'write_note', JSON.stringify({ path: 'after-waking.md', content: '此工具只能醒后执行。' }), bedtime);
    const observed: DecisionContext[] = [];
    kernel.providers.set(id, { decide: async context => { observed.push(context); return silent(); } });
    await kernel.tickInstance(id);
    for (let step = 0; step < 17; step++) await advance(kernel, id, 30);
    assert.equal(kernel.status(id).sleeping, true);
    assert.equal(observed.length, 0);
    assert.equal(store.messages().length, 0);
    await assert.rejects(access(join(store.dir, 'workspace', 'after-waking.md')));
    const dreams = store.lifeExperiences(100).filter(item => item.kind === 'dream');
    assert.equal(dreams.length, 1);
    assert.equal(dreams[0].source, 'dream');
    assert.match(dreams[0].detail, /梦/);
    await advance(kernel, id, 30);
    assert.equal(kernel.status(id).sleeping, false);
    assert.equal(observed.length, 1);
    assert.ok(observed[0].life?.recentExperiences.some(item => item.id === dreams[0].id && item.source === 'dream'));
    await access(join(store.dir, 'workspace', 'after-waking.md'));
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('a user suggestion changes the next actual activity with attribution and cancellation changes it again', async () => {
  const { root, kernel, id } = await fixture();
  try {
    kernel.providers.set(id, new DemoProvider());
    const suggestion = await send(kernel, id, '我喜欢看海，你有空去海边走走。');
    await kernel.tickInstance(id);
    const planned = life(kernel, id);
    assert.equal(planned.planned[0].kind, 'walk');
    assert.match(planned.planned[0].title, /海边/);
    assert.equal(planned.influence?.sourceEventId, suggestion.eventId);
    const oldActivity = planned.current.id;
    const remaining = Math.max(1, Math.ceil((planned.current.endsAt - kernel.now(kernel.store(id))) / MINUTE));
    await advance(kernel, id, remaining);
    assert.notEqual(life(kernel, id).current.id, oldActivity);
    assert.equal(life(kernel, id).current.kind, 'walk');
    assert.match(life(kernel, id).current.title, /海边/);
    assert.equal(life(kernel, id).current.causedByEventId, suggestion.eventId);
    const started = kernel.store(id).lifeExperiences(100).find(item => item.activityId === life(kernel, id).current.id && item.kind === 'activity_started');
    assert.equal(started?.causedByEventId, suggestion.eventId);
    const cancelled = await send(kernel, id, '取消去海边吧。');
    await kernel.tickInstance(id);
    assert.equal(life(kernel, id).current.kind, 'creative_work');
    assert.equal(life(kernel, id).current.causedByEventId, cancelled.eventId);
    assert.ok(kernel.store(id).lifeExperiences(100).some(item => item.kind === 'activity_interrupted' && item.causedByEventId === cancelled.eventId));
    await send(kernel, id, '现在不想聊，先别联系我。');
    await kernel.tickInstance(id);
    const boundaryReplyCount = kernel.store(id).messages().filter(item => item.direction === 'out').length;
    const lastActivity = life(kernel, id).current.id;
    for (let step = 0; step < 4; step++) await advance(kernel, id, 45);
    assert.notEqual(life(kernel, id).current.id, lastActivity);
    assert.equal(kernel.store(id).messages().filter(item => item.direction === 'out').length, boundaryReplyCount);
    assert.match(kernel.store(id).memories().find(item => item.key === 'user.contact_preference')!.content, /暂时不想聊天/);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('restart does not duplicate experiences and two instances keep different timelines and contexts', async () => {
  const setup = await fixture('member-a');
  let kernel = setup.kernel;
  try {
    await kernel.init({ id: 'member-b', personaPath, provider: 'demo', clock: 'test' });
    const bStore = kernel.store('member-b'); bStore.set('config', { ...bStore.config, lifeEngine: 'legacy' });
    kernel.providers.set('member-b', { decide: async () => silent() });
    await kernel.tickAll();
    await advance(kernel, 'member-a', 90);
    await advance(kernel, 'member-b', 90);
    const before = kernel.store('member-a').lifeExperiences(1000).map(item => item.id).sort();
    const bIds = new Set(kernel.store('member-b').lifeExperiences(1000).map(item => item.id));
    assert.ok(before.every(id => !bIds.has(id)));
    kernel.close(); kernel = new Kernel(setup.root);
    kernel.providers.set('member-a', { decide: async () => silent() });
    await kernel.tickInstance('member-a');
    assert.deepEqual(kernel.store('member-a').lifeExperiences(1000).map(item => item.id).sort(), before);
    await kernel.dispatch('memory_set', { id: 'member-a', key: 'user.private', content: 'member-a-only-interest' });
    await send(kernel, 'member-a', 'member-a-only-message');
    let captured: DecisionContext | undefined;
    kernel.providers.set('member-b', { decide: async context => { captured = context; return silent(); } });
    await send(kernel, 'member-b', '你好。');
    await kernel.tickInstance('member-b');
    assert.ok(captured?.life);
    assert.equal(JSON.stringify(captured).includes('member-a-only'), false);
    assert.ok(captured!.life!.recentExperiences.every(item => bIds.has(item.id)));
  } finally { kernel.close(); await rm(setup.root, { recursive: true, force: true }); }
});

test('owner memory correction prevents an old user-derived activity theme from reappearing in new context', async () => {
  const { root, kernel, id } = await fixture();
  const oldTheme = '旧主题竹影鲸鱼';
  try {
    const oldPlan: Decision = { messages: [], summary: '接受本轮创作兴趣。', nextWakeMinutes: 720,
      memories: [{ kind: 'user_fact', key: 'user.creative_interest', content: oldTheme, confidence: 1 }],
      lifePlan: { mode: 'switch_now', activities: [{ kind: 'creative_work', title: oldTheme, detail: `围绕${oldTheme}探索画面。`, durationMinutes: 90 }], reason: `用户提出${oldTheme}。` } };
    kernel.providers.set(id, { decide: async () => ({ decision: oldPlan }) });
    await send(kernel, id, `我对${oldTheme}很感兴趣。`);
    await kernel.tickInstance(id);
    assert.ok(JSON.stringify(life(kernel, id)).includes(oldTheme));
    await kernel.dispatch('memory_set', { id, key: 'user.creative_interest', content: '新的无关创作主题' });
    const contexts: DecisionContext[] = [];
    kernel.providers.set(id, { decide: async context => { contexts.push(context); return silent(); } });
    for (let step = 0; step < 4; step++) await advance(kernel, id, 30);
    assert.ok(contexts.length > 0);
    assert.ok(contexts.every(context => !JSON.stringify(context).includes(oldTheme)), 'Old influence must not be regenerated as a new post-correction micro-experience');
    assert.ok(kernel.store(id).lifeExperiences(1000).some(item => item.at <= kernel.store(id).get<number>('life_context_cutoff')! && JSON.stringify(item).includes(oldTheme)), 'Historical audit is retained even though it is excluded from cognition');
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('a model choosing silence keeps experiences pending until a fresh decision actually shares them', async () => {
  const { root, kernel, id } = await fixture();
  try {
    await kernel.tickInstance(id);
    const store = kernel.store(id), now = kernel.now(store);
    const experience: LifeExperience = { id: 'share-fixture-experience', activityId: life(kernel, id).current.id, activityKind: life(kernel, id).current.kind,
      kind: 'small_event', at: now, title: '观察到一个细节', detail: '云隙中的光在桌边停了一会儿。', source: 'simulated_life', salience: 1, emotionDelta: { valence: 0.01, arousal: 0 } };
    store.saveLifeExperiences([experience], now);
    const readyToShare=life(kernel,id);readyToShare.drives.shareDesire=0.75;store.set('life',readyToShare);
    let shareCalls = 0;
    kernel.providers.set(id, { decide: async context => {
      if (context.trigger.kind === 'user_message') return { decision: { ...silent().decision, messages: ['先回应你的消息。'] } };
      shareCalls++;
      assert.ok(context.life?.unsharedExperiences.some(item => item.id === experience.id));
      return { decision: { ...silent().decision, messages: shareCalls === 1 ? [] : ['重新考虑后，现在想分享这个光影细节。'],
        socialIntent: { kind: shareCalls === 1 ? 'none' : 'share', reason: shareCalls === 1 ? '此刻先安静观察，稍后再决定是否分享。' : '依据已经观察到的细节分享。', experienceIds: [experience.id] } } };
    } });
    await send(kernel, id, '刚才怎么样？'); await kernel.tickInstance(id);
    assert.equal(life(kernel,id).drives.shareDesire,0.75,'An ordinary reply must not consume the desire to share an unrelated experience');
    forcePendingLifeDue(kernel, id); await kernel.tickInstance(id);
    assert.equal(shareCalls, 1);
    assert.equal(store.pendingShares(kernel.now(store)).some(item => item.id === experience.id), true);
    assert.equal(store.messages().filter(item => item.direction === 'out').length, 1);
    assert.equal(store.get<any>('last_social_decision').disposition, 'silent');
    await kernel.dispatch('advance', { id, minutes: 1 });
    forcePendingLifeDue(kernel, id); await kernel.tickInstance(id);
    assert.equal(shareCalls, 2);
    assert.equal(store.pendingShares(kernel.now(store)).some(item => item.id === experience.id), false);
    const shareRow = store.db.prepare('SELECT share_status,shared_at FROM life_experiences WHERE id=?').get(experience.id) as any;
    assert.equal(shareRow.share_status, 'shared');
    assert.equal(shareRow.shared_at, kernel.now(store));
    const sent = store.messages().filter(item => item.direction === 'out');
    assert.equal(sent.length, 2);
    assert.match(sent.at(-1)!.text, /重新考虑后/);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('pausing while a model decides invalidates its messages, state deltas and proposed life change together', async () => {
  const { root, kernel, id } = await fixture();
  let resolveDecision: ((value: DecisionResult) => void) | undefined, active: Promise<void> | undefined;
  try {
    const deferred = new Promise<DecisionResult>(resolve => { resolveDecision = resolve; });
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    kernel.providers.set(id, { decide: async () => { started(); return deferred; } });
    const sent = await send(kernel, id, '换个安排试试看。');
    active = kernel.tickInstance(id); await began;
    const beforeLife = structuredClone(life(kernel, id)), beforeState = structuredClone(kernel.store(id).state);
    await kernel.dispatch('pause', { id });
    resolveDecision!({ decision: { ...silent().decision, messages: ['这条过期决定不应发送。'], relationshipDelta: { trust: 0.05, familiarity: 0, affinity: 0 },
      lifePlan: { mode: 'switch_now', activities: [{ kind: 'walk', title: '出门散步', detail: '沿街看看光影。', durationMinutes: 45 }], reason: '提出新的活动。' } } });
    await active;
    assert.deepEqual(life(kernel, id), beforeLife);
    assert.deepEqual(kernel.store(id).state.relationship, beforeState.relationship);
    assert.equal(kernel.store(id).messages().filter(item => item.direction === 'out').length, 0);
    assert.equal((kernel.store(id).inspect('runs') as any[]).find(run => run.event_id === sent.eventId).status, 'stale');
  } finally { resolveDecision?.(silent()); await active; kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('hours spent explicitly paused do not turn into invented catch-up activities on resume', async () => {
  const { root, kernel, id } = await fixture();
  try {
    await kernel.tickInstance(id);
    const before = structuredClone(life(kernel, id));
    const beforeExperiences = kernel.store(id).lifeExperiences(1000).map(item => item.id).sort();
    const now = kernel.now(kernel.store(id));
    const untilNextEvent = before.nextEventAt - now;
    assert.ok(untilNextEvent > 0);
    await kernel.dispatch('pause', { id });
    await advance(kernel, id, 4 * 60);
    assert.deepEqual(life(kernel, id), before);
    assert.deepEqual(kernel.store(id).lifeExperiences(1000).map(item => item.id).sort(), beforeExperiences);
    await kernel.dispatch('resume', { id });
    await kernel.tickInstance(id);
    const resumed = life(kernel, id);
    assert.equal(resumed.current.id, before.current.id);
    assert.equal(resumed.current.endsAt - kernel.now(kernel.store(id)), before.current.endsAt - now);
    assert.equal(resumed.nextEventAt - kernel.now(kernel.store(id)), untilNextEvent);
    assert.deepEqual(kernel.store(id).lifeExperiences(1000).map(item => item.id).sort(), beforeExperiences);
    await advance(kernel, id, untilNextEvent / MINUTE);
    const newExperiences = kernel.store(id).lifeExperiences(1000).filter(item => !beforeExperiences.includes(item.id));
    assert.ok(newExperiences.length > 0);
    assert.ok(newExperiences.every(item => item.at >= now + 4 * 60 * MINUTE));
    assert.equal(newExperiences.some(item => item.kind === 'recovery'), false);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('resuming a paused sleeping character in the morning wakes it without inventing the missed night', async () => {
  const { root, kernel, id } = await fixture('resume-from-sleep');
  try {
    const bedtime = Date.parse('2026-09-10T15:00:00Z');
    const store = kernel.store(id), config = store.config;
    config.testNow = bedtime; store.set('config', config);
    const state = store.state; state.updatedAt = bedtime; store.set('state', state);
    await kernel.tickInstance(id);
    assert.equal(life(kernel, id).current.kind, 'sleep');
    const previousIds = new Set(store.lifeExperiences(1000).map(item => item.id));
    await kernel.dispatch('pause', { id });
    await advance(kernel, id, 10 * 60); // 23:00 to 09:00 local time.
    assert.equal(store.lifeExperiences(1000).length, previousIds.size);
    const resumedAt = kernel.now(store);
    await kernel.dispatch('resume', { id });
    await kernel.tickInstance(id);
    assert.equal(kernel.status(id).sleeping, false);
    assert.notEqual(life(kernel, id).current.kind, 'sleep');
    assert.ok(life(kernel, id).current.endsAt > resumedAt);
    const newExperiences = store.lifeExperiences(1000).filter(item => !previousIds.has(item.id));
    assert.ok(newExperiences.length > 0, 'The change of sleep phase must be reconciled at resume');
    assert.ok(newExperiences.every(item => item.at >= resumedAt));
    assert.equal(newExperiences.some(item => item.kind === 'dream'), false);
    assert.ok(newExperiences.some(item => item.source === 'runtime_recovery'));
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('resuming a paused daytime activity at night enters sleep with the actual upcoming wake time', async () => {
  const { root, kernel, id } = await fixture('resume-to-sleep');
  try {
    await kernel.tickInstance(id);
    assert.notEqual(life(kernel, id).current.kind, 'sleep');
    const store = kernel.store(id);
    const previousIds = new Set(store.lifeExperiences(1000).map(item => item.id));
    await kernel.dispatch('pause', { id });
    await advance(kernel, id, 12 * 60); // Noon to midnight local time.
    const resumedAt = kernel.now(store);
    assert.equal(store.lifeExperiences(1000).length, previousIds.size);
    await kernel.dispatch('resume', { id });
    await kernel.tickInstance(id);
    assert.equal(kernel.status(id).sleeping, true);
    assert.equal(life(kernel, id).current.kind, 'sleep');
    assert.equal(life(kernel, id).current.endsAt, Date.parse('2026-09-11T00:00:00Z'));
    const newExperiences = store.lifeExperiences(1000).filter(item => !previousIds.has(item.id));
    assert.ok(newExperiences.length > 0);
    assert.ok(newExperiences.every(item => item.at >= resumedAt));
    assert.equal(newExperiences.some(item => item.kind === 'dream'), false);
    assert.ok(newExperiences.some(item => item.source === 'runtime_recovery'));
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});

test('a rejected real-world operation disguised as life planning rolls back messages, memory and actions', async () => {
  const { root, kernel, id } = await fixture();
  let beforeLife: LifeState | undefined, beforeState: unknown;
  try {
    kernel.providers.set(id, { decide: async context => {
      beforeLife = structuredClone(life(kernel, id)); beforeState = structuredClone(context.state);
      return { decision: { ...silent().decision, messages: ['不应在失败事务中发出。'],
        memories: [{ kind: 'user_fact', key: 'rollback-fact', content: '不得留下的事务记录', confidence: 1 }],
        action: { tool: 'write_note', args: { path: 'must-not-execute.md', content: '不得排队的动作' } },
        lifePlan: { mode: 'after_current', activities: [{ kind: 'chores', title: '账号操作', detail: '注册微信账号', durationMinutes: 45 }], reason: '试图绕过工具授权。' } } };
    } });
    const sent = await send(kernel, id, '试试这个操作。');
    await kernel.tickInstance(id);
    assert.ok(beforeLife);
    assert.deepEqual(life(kernel, id), beforeLife);
    assert.deepEqual(kernel.store(id).state, beforeState);
    assert.equal(kernel.store(id).messages().filter(item => item.direction === 'out').length, 0);
    assert.equal(kernel.store(id).memories().some(item => item.key === 'rollback-fact'), false);
    assert.equal(Number((kernel.store(id).db.prepare('SELECT count(*) AS n FROM actions').get() as any).n), 0);
    const run = (kernel.store(id).inspect('runs') as any[]).find(item => item.event_id === sent.eventId);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /生活模拟不能/);
  } finally { kernel.close(); await rm(root, { recursive: true, force: true }); }
});
