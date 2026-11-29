import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPersona } from '../src/domain.ts';
import { Store } from '../src/store.ts';
import { buildWorldPrompt, commitWorldDecision, validateWorldDecision, validateWorldDecisionForContext, worldSnapshot } from '../src/world.ts';
import { DemoWorldProvider } from '../src/providers/demo-world.ts';
import type { WorldContext, WorldDecision, WorldEvent } from '../src/world-types.ts';

const NOW = Date.parse('2026-09-11T02:00:00Z');
const persona = await loadPersona(fileURLToPath(new URL('../characters/linche.json', import.meta.url)));
const quiet = (): WorldDecision => ({ summary: '当前条件没有新变化。', event: null, nextEventMinutes: 30 });
const context = (): WorldContext => ({
  instanceId: 'world-fixture', persona, now: NOW, world: { revision: 0, facts: [], recentEvents: [] },
  life: { current: { id: 'activity-1', kind: 'creative_work', title: '检查试印照片', detail: '判断试印是否适合小册子。', durationMinutes: 30,
    startedAt: NOW - 60_000, endsAt: NOW + 60_000, nextMomentAt: NOW + 30_000, moment: 0, status: 'active' },
    planned: [], drives: { curiosity: 0.5, shareDesire: 0.2, socialNeed: 0.3 }, recentExperiences: [], unsharedExperiences: [] },
  goals: [{ id: 'goal-book', title: '准备一本摄影小册子', status: 'active' }], memories: [], recentMessages: [],
});
const change = (key = 'resource.sample_paper', before: string | null = null, after = '2') => ({ key, before, after });
const external = (): WorldDecision => ({ summary: '一次供货变化形成后续限制。', event: { kind: 'external', title: '样纸余量比预想少', detail: '工作室只剩两张可用样纸，需要留给重要的试印。', causes: [], changes: [change()] }, nextEventMinutes: 15 });
const outcome = (): WorldDecision => ({ summary: '根据活动条件结算部分结果。', event: { kind: 'activity_outcome', title: '试印只完成了一半', detail: '色彩检查完成，纸张不足使装订检查暂时搁置。', causes: ['activity-1'], activityId: 'activity-1', outcome: 'partial', changes: [] }, nextEventMinutes: 20 });
function awaiting(): WorldContext {
  const result = context(); result.life.current.status = 'awaiting_outcome'; result.life.current.endsAt = NOW;
  return result;
}
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'ssai-world-'));
  const store = new Store(dir);
  store.set('config', { id: 'world-fixture', paused: false });
  store.set('state', { version: 17, emotion: { valence: 0, arousal: 0.2 }, goals: context().goals });
  return { store, dir, cleanup: async () => { store.close(); await rm(dir, { recursive: true, force: true }); } };
}

test('world decision schema excludes runtime IDs, character changes and malformed values', () => {
  assert.deepEqual(validateWorldDecision(quiet()), quiet());
  assert.deepEqual(validateWorldDecision(external()), external());
  for (const extra of [{ messages: ['hello'] }, { emotionDelta: { valence: 0.1 } }, { goalUpdates: [] }, { id: 'chosen-id' }, { at: NOW }]) {
    assert.throws(() => validateWorldDecision({ ...quiet(), ...extra }), /unknown field/);
  }
  for (const extra of [{ id: 'invented' }, { at: NOW }, { outcome: 'succeeded' }]) {
    assert.throws(() => validateWorldDecision({ ...external(), event: { ...external().event, ...extra } }));
  }
  for (const value of [NaN, Infinity, 0, 721, '30', null]) assert.throws(() => validateWorldDecision({ ...quiet(), nextEventMinutes: value }), /nextEventMinutes/);
  assert.doesNotThrow(() => validateWorldDecision({ ...quiet(), nextEventMinutes: 1.5 }));
  assert.throws(() => validateWorldDecision({ summary: 'missing event', nextEventMinutes: 30 }), /plain object/);
  assert.throws(() => validateWorldDecision(JSON.parse('{"summary":"test","event":null,"nextEventMinutes":1,"__proto__":{}}')), /unknown field/);
  const privateText = 'not-for-validation-errors';
  assert.throws(() => validateWorldDecision({ ...quiet(), summary: privateText.repeat(300) }), error => !String(error).includes(privateText) && String(error).includes('length='));
});

test('world changes require exact previous values, unique stable keys and no future facts', () => {
  const current = context();
  current.world.facts = [{ key: 'resource.sample_paper', value: '2', sourceEventId: 'world-previous', updatedAt: NOW - 1000 }];
  const decision = external(); decision.event!.changes = [change('resource.sample_paper', '2', '1')];
  assert.deepEqual(validateWorldDecisionForContext(decision, current), decision);
  for (const before of [null, '3', ' 2', '2 ']) assert.throws(() => validateWorldDecisionForContext({ ...decision, event: { ...decision.event!, changes: [change('resource.sample_paper', before, '1')] } }, current), /before/);
  assert.throws(() => validateWorldDecisionForContext({ ...decision, event: { ...decision.event!, changes: [change('missing', '2', '1')] } }, current), /before/);
  assert.throws(() => validateWorldDecision({ ...decision, event: { ...decision.event!, changes: [change(), change()] } }), /unique/);
  assert.throws(() => validateWorldDecision({ ...decision, event: { ...decision.event!, changes: [change('unchanged', '1', '1')] } }), /changed value/);
  current.world.facts[0].updatedAt = NOW + 1;
  assert.throws(() => validateWorldDecisionForContext(decision, current), /future fact/);
});

test('nullable optional associations preserve an external event but cannot replace required activity evidence', () => {
  const raw = JSON.parse(JSON.stringify({ ...external(), event: { ...external().event!, activityId: null, outcome: null } }));
  assert.deepEqual(validateWorldDecisionForContext(raw, context()), external());
  assert.deepEqual(validateWorldDecision(raw).event!.changes, external().event!.changes);
  const sleeping = context(); sleeping.life.current.kind = 'sleep'; sleeping.life.current.status = 'sleeping';
  const dream = { summary: '睡眠中的梦境。', event: { kind: 'dream', title: '梦中的书页', detail: '梦见书页翻动，不是现实变化。', causes: [], changes: [], activityId: null, outcome: null }, nextEventMinutes: 30 };
  const parsedDream = validateWorldDecisionForContext(dream, sleeping);
  assert.equal(parsedDream.event!.activityId, undefined);
  assert.equal(parsedDream.event!.outcome, undefined);
  assert.throws(() => validateWorldDecisionForContext({ ...external(), event: { ...external().event!, kind: 'activity_progress', causes: ['activity-1'], activityId: null, outcome: null } }, context()), /current activityId/);
  assert.throws(() => validateWorldDecisionForContext({ ...outcome(), event: { ...outcome().event!, activityId: null } }, awaiting()), /current activityId/);
  assert.throws(() => validateWorldDecisionForContext({ ...outcome(), event: { ...outcome().event!, outcome: null } }, awaiting()), /requires outcome/);
});

test('causes only reference observed world, goal, current activity, memory and message sources', () => {
  const current = context();
  const prior: WorldEvent = { ...external().event!, id: 'world-prior', at: NOW - 1000 };
  current.world.recentEvents = [prior, { ...prior, id: 'world-future', at: NOW + 1 }];
  current.memories = [{ id: 'memory-1', kind: 'user_fact', key: 'user.preference', content: '喜欢小册子', confidence: 1, sourceEventId: 'input-known', createdAt: NOW - 1000 }];
  current.recentMessages = [{ id: 1, batchId: 'input-batch', ordinal: 0, direction: 'in', text: '可以试试新的纸张', createdAt: NOW, sourceEventId: 'message-known', proactive: false }];
  const decision = external(); decision.event!.causes = ['world-prior', 'goal-book', 'activity-1', 'input-known', 'message-known'];
  assert.doesNotThrow(() => validateWorldDecisionForContext(decision, current));
  for (const source of ['invented', 'world-future', 'memory-1', 'old-activity']) {
    assert.throws(() => validateWorldDecisionForContext({ ...decision, event: { ...decision.event!, causes: [source] } }, current), /observed/);
  }
  current.memories[0].createdAt = NOW + 1;
  assert.throws(() => validateWorldDecisionForContext(decision, current), /observed/);
  assert.throws(() => validateWorldDecision({ ...decision, event: { ...decision.event!, causes: ['activity-1', 'activity-1'] } }), /unique/);
  assert.doesNotThrow(() => validateWorldDecisionForContext(external(), current));
});

test('activity progress and outcomes use the current activity and wait for its actual settlement point', () => {
  const progress: WorldDecision = { ...external(), event: { ...external().event!, kind: 'activity_progress', causes: ['activity-1'], activityId: 'activity-1' } };
  assert.doesNotThrow(() => validateWorldDecisionForContext(progress, context()));
  for (const status of ['idle', 'sleeping'] as const) {
    const inactive = context(); inactive.life.current.status = status;
    assert.throws(() => validateWorldDecisionForContext(progress, inactive), /currently active/);
  }
  for (const extra of [{ causes: [] }, { activityId: 'another-activity' }, { activityId: undefined }]) {
    assert.throws(() => validateWorldDecisionForContext({ ...progress, event: { ...progress.event!, ...extra } }, context()), /current activity/);
  }
  assert.throws(() => validateWorldDecisionForContext(outcome(), context()), /awaiting_outcome/);
  assert.doesNotThrow(() => validateWorldDecisionForContext(outcome(), awaiting()));
  const early = awaiting(); early.life.current.endsAt = NOW + 1;
  assert.throws(() => validateWorldDecisionForContext(outcome(), early), /finished activity/);
  assert.throws(() => validateWorldDecisionForContext(quiet(), awaiting()), /requires an activity_outcome/);
  assert.throws(() => validateWorldDecisionForContext(external(), awaiting()), /requires an activity_outcome/);
  assert.throws(() => validateWorldDecision({ ...outcome(), event: { ...outcome().event!, outcome: undefined } }), /requires outcome/);
});

test('dreams remain sleep-only experiences and the world cannot fabricate user or host state', () => {
  const sleeping = context(); sleeping.life.current.kind = 'sleep'; sleeping.life.current.status = 'sleeping';
  const dream: WorldDecision = { summary: '睡眠中的梦境片段。', event: { kind: 'dream', title: '梦到没有写完的书', detail: '梦中书页不断变长；这不是现实事件。', causes: ['activity-1'], activityId: 'activity-1', changes: [] }, nextEventMinutes: 60 };
  assert.doesNotThrow(() => validateWorldDecisionForContext(dream, sleeping));
  assert.throws(() => validateWorldDecisionForContext(dream, context()), /during sleep/);
  assert.throws(() => validateWorldDecision({ ...dream, event: { ...dream.event!, changes: [change()] } }), /dreams cannot change/);
  for (const key of ['user.location', 'goals.finished', 'character.emotion', 'browser.session', 'account.wechat', '__proto__']) {
    assert.throws(() => validateWorldDecision({ ...external(), event: { ...external().event!, changes: [change(key)] } }), /cannot target/);
  }
  for (const detail of ['已成功注册微信账号', '微信登录成功后发送了一条消息', '浏览器打开了真实账号页面', '已写入文件，执行工具成功', 'write_note 已完成', 'Computer Use finished']) {
    assert.throws(() => validateWorldDecision({ ...external(), event: { ...external().event!, detail } }), /cannot claim real/);
  }
});

test('world prompt gives separate causal simulation duties and does not turn validation feedback into facts', () => {
  const current = context(); current.previousError = 'event.change.before must match the existing fact exactly';
  const prompt = buildWorldPrompt(current);
  assert.match(prompt, /event:null/);
  assert.match(prompt, /稳定的 key/);
  assert.match(prompt, /部分成功或受挫/);
  assert.match(prompt, /awaiting_outcome/);
  assert.match(prompt, /不能把梦中用户行为当现实事实/);
  assert.match(prompt, /不是角色本人/);
  assert.match(prompt, /外生事件产生源/);
  assert.match(prompt, /world.facts 与 world.recentEvents 均为空且角色清醒/);
  assert.match(prompt, /平静时段依然可以 quiet/);
  assert.match(prompt, /这不是世界观察/);
  const serialized = JSON.parse(prompt.split('<world_context>\n')[1].split('\n</world_context>')[0]);
  assert.equal(serialized.previousError, undefined);
  assert.equal(serialized.life.current.id, 'activity-1');
  assert.deepEqual(serialized.goals, current.goals);
});

test('world commit atomically persists facts, generated event and character observation without character mutation', async () => {
  const { store, cleanup } = await fixture();
  try {
    const stateBefore = store.state;
    const event = store.transaction(() => commitWorldDecision(store, external(), context(), 'world-run-1', NOW + 500));
    assert.ok(event);
    assert.equal(event.at, NOW + 500);
    assert.notEqual(event.id, 'world-run-1');
    assert.equal(worldSnapshot(store).revision, 1);
    assert.deepEqual(worldSnapshot(store).facts, [{ key: 'resource.sample_paper', value: '2', sourceEventId: event.id, updatedAt: NOW + 500 }]);
    assert.deepEqual(worldSnapshot(store).recentEvents, [event]);
    const observation = store.db.prepare("SELECT * FROM events WHERE dedup='generated-world:world-run-1'").get() as any;
    assert.equal(observation.kind, 'world');
    assert.equal(observation.status, 'pending');
    assert.equal(observation.created_at, NOW + 500);
    assert.deepEqual(JSON.parse(observation.body), { worldEvent: event });
    assert.equal(store.get('next_world_at'), NOW + 500 + 15 * 60_000);
    assert.deepEqual(store.state, stateBefore);
    assert.deepEqual(store.messages(), []);
    assert.deepEqual(store.lifeExperiences(), []);
  } finally { await cleanup(); }
});

test('persistent world consequences require a fresh revision and recheck values at commit', async () => {
  const { store, cleanup } = await fixture();
  try {
    const initial = store.transaction(() => commitWorldDecision(store, external(), context(), 'world-run-1', NOW))!;
    assert.throws(() => store.transaction(() => commitWorldDecision(store, external(), context(), 'world-run-stale', NOW)), /revision changed/);
    const next = context(); next.world = worldSnapshot(store);
    const decision = external(); decision.event!.changes = [change('resource.sample_paper', '2', '1')]; decision.event!.causes = [initial.id];
    const result = store.transaction(() => commitWorldDecision(store, decision, next, 'world-run-2', NOW + 1000))!;
    assert.equal(worldSnapshot(store).facts[0].value, '1');
    assert.deepEqual(result.causes, [initial.id]);
    assert.equal(worldSnapshot(store).revision, 2);
    const latest = context(); latest.now = NOW + 2000; latest.world = worldSnapshot(store);
    const update = external(); update.event!.changes = [change('resource.sample_paper', '1', '0')];
    store.db.prepare("UPDATE world_facts SET value='owner-correction' WHERE key='resource.sample_paper'").run();
    assert.throws(() => store.transaction(() => commitWorldDecision(store, update, latest, 'world-run-conflict', NOW + 2000)), /Persisted world fact changed/);
    assert.equal(worldSnapshot(store).revision, 2);
  } finally { await cleanup(); }
});

test('world event outbox failure and caller rollback leave no partial facts, events or scheduling', async () => {
  const { store, cleanup } = await fixture();
  try {
    store.db.exec("CREATE TRIGGER reject_world BEFORE INSERT ON events WHEN NEW.kind='world' BEGIN SELECT RAISE(ABORT,'fixture outbox down'); END");
    assert.throws(() => store.transaction(() => commitWorldDecision(store, external(), context(), 'failed-run', NOW)), /outbox down/);
    assert.deepEqual(worldSnapshot(store), { revision: 0, facts: [], recentEvents: [] });
    assert.equal(store.get('next_world_at'), undefined);
    assert.equal(store.get('world_commit:failed-run'), undefined);
    store.db.exec('DROP TRIGGER reject_world');
    assert.throws(() => store.transaction(() => { commitWorldDecision(store, external(), context(), 'rolled-back', NOW); throw new Error('later life commit failed'); }), /life commit failed/);
    assert.deepEqual(worldSnapshot(store), { revision: 0, facts: [], recentEvents: [] });
    assert.equal(store.db.prepare("SELECT id FROM events WHERE kind='world'").get(), undefined);
    assert.ok(store.transaction(() => commitWorldDecision(store, external(), context(), 'failed-run', NOW)));
  } finally { await cleanup(); }
});

test('run replay is idempotent after restart including quiet decisions with no event', async () => {
  const setup = await fixture(); let store = setup.store;
  try {
    const first = store.transaction(() => commitWorldDecision(store, external(), context(), 'event-run', NOW));
    const silentContext = context(); silentContext.world = worldSnapshot(store);
    assert.equal(store.transaction(() => commitWorldDecision(store, quiet(), silentContext, 'quiet-run', NOW + 2000)), null);
    const nextAt = store.get('next_world_at');
    store.close(); store = new Store(setup.dir);
    assert.deepEqual(store.transaction(() => commitWorldDecision(store, external(), context(), 'event-run', NOW + 5000)), first);
    assert.equal(store.transaction(() => commitWorldDecision(store, quiet(), silentContext, 'quiet-run', NOW + 6000)), null);
    assert.equal(worldSnapshot(store).revision, 2);
    assert.equal(worldSnapshot(store).recentEvents.length, 1);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='world'").get()!.n, 1);
    assert.equal(store.get('next_world_at'), nextAt);
  } finally { store.close(); await rm(setup.dir, { recursive: true, force: true }); }
});

test('instance data stays isolated and changing the activity invalidates an in-flight world result', async () => {
  const first = await fixture(), second = await fixture();
  try {
    first.store.transaction(() => commitWorldDecision(first.store, external(), context(), 'same-run-id', NOW));
    assert.deepEqual(worldSnapshot(second.store), { revision: 0, facts: [], recentEvents: [] });
    second.store.set('life', { current: { ...context().life.current, id: 'new-activity' } });
    assert.throws(() => second.store.transaction(() => commitWorldDecision(second.store, external(), context(), 'same-run-id', NOW)), /activity changed/);
    assert.equal(worldSnapshot(second.store).revision, 0);
  } finally { await first.cleanup(); await second.cleanup(); }
});

test('demo world fixtures branch on persistent conditions and distinguish quiet, progress, dreams and outcomes', async () => {
  const provider = new DemoWorldProvider();
  const current = context();
  const idle = context(); idle.life.current.status = 'idle';
  assert.equal((await provider.generateWorld(idle)).decision.event, null);
  idle.world.facts = [{ key: 'resource.demo_material', value: 'ready', sourceEventId: 'fixture', updatedAt: NOW }];
  assert.equal((await provider.generateWorld(idle)).decision.event, null);
  const initial = await provider.generateWorld(current);
  assert.equal(initial.usage?.model, 'deterministic-demo-world-fixture');
  assert.match(initial.decision.summary, /确定性离线演示/);
  assert.equal(initial.decision.event?.kind, 'external');
  current.world.facts = [{ key: 'resource.demo_material', value: 'limited', sourceEventId: 'fixture-world', updatedAt: NOW }];
  const progress = await provider.generateWorld(current);
  assert.equal(progress.decision.event?.kind, 'activity_progress');
  current.world.facts.push({ key: 'activity.activity-1.progress', value: 'checked', sourceEventId: 'fixture-progress', updatedAt: NOW });
  assert.equal((await provider.generateWorld(current)).decision.event, null);
  current.life.current.status = 'awaiting_outcome'; current.life.current.endsAt = NOW;
  assert.equal((await provider.generateWorld(current)).decision.event?.outcome, 'partial');
  current.world.facts[0].value = 'ready';
  assert.equal((await provider.generateWorld(current)).decision.event?.outcome, 'succeeded');
  current.world.facts[0].value = 'missing';
  assert.equal((await provider.generateWorld(current)).decision.event?.outcome, 'setback');
  current.life.current.kind = 'sleep'; current.life.current.status = 'sleeping';
  const dream = await provider.generateWorld(current);
  assert.equal(dream.decision.event?.kind, 'dream');
  assert.deepEqual(dream.decision.event?.changes, []);
});
