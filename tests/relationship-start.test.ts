import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { createInitialState, validatePersona } from '../src/domain.ts';
import { activateRelationshipStart, configureRelationshipStart, relationshipStartAudit, relationshipStartContext, validateRelationshipStart } from '../src/relationship-start.ts';
import { executeInboxTool, messageAwareness, receiveMessage } from '../src/message-awareness.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const NOW = Date.parse('2026-09-23T04:00:00Z'), MINUTE = 60_000;
const persona = validatePersona(JSON.parse(readFileSync(resolve('characters/linche.json'), 'utf8')));
const style = { approach: '愿意先大方约对方看展。', expression: '喜欢会直说，也会留意对方是否自在。', uncertainty: '没有回应时会等，不用反复追问证明喜欢。', conflict: '具体说清自己不同意什么。', repair: '先承认自己的具体问题，再商量怎样相处。' };
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-relationship-start-')); let store = new Store(dir);
  store.set('persona', persona); store.set('config', { id: 'isolated', paused: false, clock: 'test', testNow: NOW });
  store.set('state', createInitialState(persona, NOW));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get store() { return store; }, restart() { store.close(); store = new Store(dir); } };
}
function send(store: Store, at: number, key = 'incoming') {
  const text = '你好，我刚发现一个好看的展览。', eventId = store.enqueue('user_message', { text }, key, at).eventId;
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(key, text, at, eventId);
  receiveMessage(store, eventId, at); return eventId;
}
function context(store: Store, now: number): CharacterContext {
  return { instanceId: 'private-instance', now, persona: { ...store.persona, intimacyStyle: style }, state: store.state,
    trigger: { id: 'private-trigger', kind: 'user_message', createdAt: now, body: { text: '你好。' } },
    relationshipStart: relationshipStartContext(store, now), memories: [], recentMessages: [], availableTools: ['read_messages'],
    narrative: { sleeping: false, recentExperience: [], cast: [], mind: { location: '窗边', focus: '看看窗外', intentions: [], updatedAt: now, drives: { curiosity: .3, shareDesire: .3, socialNeed: .3 } } } };
}

test('an optional instance disposition never rewrites existing characters or scalar feelings', t => {
  const f = fixture(t), before = f.store.state;
  assert.equal(relationshipStartAudit(f.store).status, 'not_configured');
  assert.equal(relationshipStartContext(f.store, NOW), undefined);
  const configured = configureRelationshipStart(f.store, { kind: 'liking' }, NOW);
  assert.equal(configured.status, 'waiting_for_first_read');
  assert.deepEqual(configureRelationshipStart(f.store, { kind: 'liking' }, NOW + 1), configured);
  assert.throws(() => configureRelationshipStart(f.store, { kind: 'none' }, NOW), /不能改写/);
  assert.deepEqual(f.store.state, before);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM narrative_entries').get()!.n, 0, 'configuration is not a shared experience');
  f.restart(); assert.deepEqual(relationshipStartAudit(f.store), configured);
  for (const value of [{ kind: 'love' }, { kind: { toString: () => 'liking' } }, { kind: 'liking', affinity: 1 }]) assert.throws(() => validateRelationshipStart(value));
});

test('existing experiences cannot receive a retroactive affection setting', t => {
  const f = fixture(t); f.store.enqueue('wake', { reason: '已有自己的经历。' }, 'old', NOW);
  assert.throws(() => configureRelationshipStart(f.store, { kind: 'liking' }, NOW), /全新实例/);
  assert.equal(relationshipStartAudit(f.store).configured, false);
});

test('deep-sleep receipt and notifications never activate liking; actual reading does, once, across restart', t => {
  const f = fixture(t); configureRelationshipStart(f.store, { kind: 'liking' }, NOW);
  const rest = commitRestAction(f.store, { kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '安静休息。' }, 'nap-event', 'nap-run', NOW);
  const deep = rest.asleepAt! + 35 * MINUTE;
  assert.equal(sleepSnapshot(f.store, deep).stage, 'deep');
  const eventId = send(f.store, deep);
  assert.equal(messageAwareness(f.store, eventId)!.readAt, null);
  assert.equal(activateRelationshipStart(f.store, deep), false);
  assert.equal(relationshipStartContext(f.store, deep), undefined);
  assert.equal(executeInboxTool(f.store, 'read_messages', {}, deep, 'sleep-read').status, 'failed');
  f.restart(); assert.equal(activateRelationshipStart(f.store, deep), false);
  const wake = rest.plannedWakeAt! + MINUTE;
  assert.equal(executeInboxTool(f.store, 'check_notifications', {}, wake, 'list').status, 'succeeded');
  assert.equal(activateRelationshipStart(f.store, wake), false);
  assert.equal(executeInboxTool(f.store, 'read_messages', {}, wake, 'open').status, 'succeeded');
  assert.equal(activateRelationshipStart(f.store, wake), true);
  assert.equal(activateRelationshipStart(f.store, wake + MINUTE), false);
  const activated = relationshipStartAudit(f.store);
  assert.equal(activated.firstReadEventId, eventId); assert.equal(activated.activatedAt, wake);
  assert.equal(relationshipStartContext(f.store, deep), undefined, 'an earlier snapshot cannot see a later activation');
  f.restart(); assert.deepEqual(relationshipStartAudit(f.store), activated);
  assert.equal(activateRelationshipStart(f.store, wake + MINUTE), false);
});

test('natural acquaintance stays unseeded after reading, while liking and expression style are distinct natural context', t => {
  const f = fixture(t); configureRelationshipStart(f.store, { kind: 'none' }, NOW); send(f.store, NOW);
  assert.equal(activateRelationshipStart(f.store, NOW), false);
  assert.equal(relationshipStartContext(f.store, NOW), undefined);
  const ctx = context(f.store, NOW), natural = prepareCharacterPrompt(ctx);
  assert.equal(natural.input.relationshipStart, undefined);
  assert.match(natural.prompt, /愿意先大方约对方看展/);
  assert.equal(natural.prompt.includes('private-instance'), false);
});

test('liking reaches both reflection paths without implying prior knowledge, mutual consent or resetting affection', t => {
  const f = fixture(t), before = f.store.state;
  configureRelationshipStart(f.store, { kind: 'liking' }, NOW); send(f.store, NOW); activateRelationshipStart(f.store, NOW);
  for (const mode of ['deep', 'shallow'] as const) {
    const ctx = context(f.store, NOW); ctx.reflection = { mode };
    const prepared = prepareCharacterPrompt(ctx), text = prepared.prompt;
    assert.match(text, /刚开始接触正在通信的对方时，我自然有些好感/);
    assert.match(text, /不能用自己的告白证明对方答应/);
    assert.match(text, /后来的看法优先/);
    for (const field of ['configuredAt', 'firstReadEventId', 'relationship_start', 'intimacyStyle', 'private-trigger']) assert.equal(text.includes(field), false);
    assert.ok(prepared.sections.some(section => section.id === 'self_state' && section.path === 'relationshipStart'));
  }
  assert.deepEqual(f.store.state, before);
  const direct = validatePersona({ ...persona, intimacyStyle: style });
  assert.deepEqual(direct.intimacyStyle, style);
  assert.throws(() => validatePersona({ ...persona, intimacyStyle: { approach: '直接。' } }));
  const reserved = { ...style, expression: '更习惯记住对方说过的小事，不急着说喜欢。' };
  const ctx = context(f.store, NOW); ctx.persona = validatePersona({ ...persona, intimacyStyle: reserved });
  assert.match(prepareCharacterPrompt(ctx).prompt, /更习惯记住对方说过的小事/);
  assert.equal(prepareCharacterPrompt(ctx).prompt.includes(style.expression), false);
});
