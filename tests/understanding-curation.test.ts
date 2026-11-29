import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitUnderstandings, type UnderstandingUpdate } from '../src/understanding.ts';
import { getUnderstandingCuration, initializeUnderstandingCuration, isUnderstandingRetired, retireUnderstandingEntries, type UnderstandingRetirementItem } from '../src/understanding-curation.ts';

const NOW = Date.parse('2026-09-23T02:00:00Z');
const DREAM = '我反复梦见印刷店，觉得自己还惦记着那次未确认的安排，想先去问清楚。';
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-understanding-curation-'));
  let store = new Store(dir); initializeUnderstandingCuration(store);
  store.set('state', { version: 7, emotion: { valence: .2 }, relationship: { trust: .3 } });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get store() { return store; }, restart() { store.close(); store = new Store(dir); initializeUnderstandingCuration(store); } };
}
function record(store: Store, key: string, update: Partial<UnderstandingUpdate> = {}, at = NOW, completed = true, sources = 1) {
  const eventId = store.enqueue('observation', { observations: [] }, key, at).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const sourceIds = Array.from({ length: sources }, (_, index) => {
    const id = `perception:${key}:${index}`;
    appendNovel(store, { id, at, sourceEventId: eventId, author: 'perception', kind: 'perception', text: `无关来源正文${index}：` + '街边的灯光暂时没有变化。'.repeat(40), knownBy: ['character'], sourceIds: [] });
    return id;
  });
  const runId = `run:${key}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId, eventId, at);
  commitUnderstandings(store, [{ subject: '自己', kind: 'self', text: DREAM, ...update }], { runId, triggerEventId: eventId, sourceIds }, at);
  if (completed) {
    store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at, runId);
    store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
  }
  const row = store.db.prepare('SELECT * FROM understanding_journal WHERE run_id=?').get(runId)!;
  return { seq: Number(row.seq), at, passage: String(row.text), sourceIds, eventId, runId };
}
const item = (record: { at: number; passage: string }, override: Partial<UnderstandingRetirementItem> = {}): UnderstandingRetirementItem => ({ at: record.at, passage: record.passage, reason: '这段是在解释梦和牵挂，不能作为当前的自我认识。', category: 'dream_reflection', ...override });
const auditCount = (store: Store) => Number(store.db.prepare('SELECT count(*) n FROM understanding_curation').get()!.n);

test('retirement is an auditable classification, preserves originals and state, and survives restart idempotently', t => {
  const f = fixture(t), original = record(f.store, '旧梦');
  const journal = JSON.stringify(f.store.db.prepare('SELECT * FROM understanding_journal').all());
  const narrative = JSON.stringify(f.store.db.prepare('SELECT * FROM narrative_entries').all());
  const state = JSON.stringify(f.store.get('state'));
  const request = { subject: '自己', kind: 'self' as const, items: [item(original)] };
  const generation = f.store.get<number>('semantic_generation') ?? 0;
  f.store.set('semantic_dirty_at', null);
  assert.equal(retireUnderstandingEntries(f.store, request, NOW + 1), 1);
  assert.equal(f.store.get('semantic_generation'), generation + 1);
  assert.equal(f.store.get('semantic_dirty_at'), NOW + 1);
  assert.equal(isUnderstandingRetired(f.store, original.seq), true);
  assert.equal(retireUnderstandingEntries(f.store, request, NOW + 2), 0);
  assert.equal(f.store.get('semantic_generation'), generation + 1, 'idempotent retries do not schedule redundant index work');
  f.restart(); assert.equal(isUnderstandingRetired(f.store, original.seq), true);
  assert.equal(retireUnderstandingEntries(f.store, request, NOW + 3), 0);
  assert.equal(auditCount(f.store), 1);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM understanding_journal').all()), journal);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM narrative_entries').all()), narrative);
  assert.equal(JSON.stringify(f.store.get('state')), state);
  assert.deepEqual(getUnderstandingCuration(f.store, '自己', 'self', NOW + 3), [{ ...item(original), seq: original.seq, subject: '自己', kind: 'self', retiredAt: NOW + 1 }]);
  assert.deepEqual(getUnderstandingCuration(f.store, '自己', 'self', NOW), []);
});

test('only exact complete paragraphs at the exact time and same object may be retired', t => {
  const f = fixture(t), original = record(f.store, '准确原段');
  for (const request of [
    { subject: '自己', kind: 'self' as const, items: [item(original, { passage: '我反复梦见印刷店' })] },
    { subject: '自己', kind: 'self' as const, items: [item(original, { passage: `${DREAM} ` })] },
    { subject: '自己', kind: 'self' as const, items: [item(original, { at: NOW - 1 })] },
    { subject: '对方', kind: 'person' as const, items: [item(original)] },
    { subject: '自己', kind: 'person' as const, items: [item(original)] },
  ]) assert.throws(() => retireUnderstandingEntries(f.store, request, NOW + 1), /完整原段唯一定位/);
  assert.equal(auditCount(f.store), 0);
  record(f.store, '同刻同段不同经历');
  assert.throws(() => retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(original)] }, NOW + 1), /唯一定位/);
});

test('unfinished, unread-derived, suppressed and reset history cannot authorize a new retirement', t => {
  for (const variant of ['unfinished', 'unread', 'suppressed', 'narrative_context_cutoff', 'context_cutoff', 'life_context_cutoff'] as const) {
    const f = fixture(t), original = record(f.store, variant, {}, NOW, variant !== 'unfinished');
    if (variant === 'unread') {
      const event = f.store.enqueue('user_message', { text: '尚未看见的消息' }, 'unread-input', NOW).eventId;
      const message = f.store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in','尚未看见的消息',?,?)").run(event, NOW, event);
      f.store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,'deep','deep_sleep')").run(event, message.lastInsertRowid, NOW);
      f.store.db.prepare('UPDATE understanding_journal SET source_ids=? WHERE seq=?').run(JSON.stringify([`event:${event}`]), original.seq);
    }
    else if (variant === 'suppressed') f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(original.sourceIds[0], 'removed', NOW + 1);
    else if (variant !== 'unfinished') f.store.set(variant, 1);
    assert.throws(() => retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(original)] }, NOW + 1), /已经完成且当前仍可见/);
    assert.equal(auditCount(f.store), 0);
  }
});

test('batch validation and an enclosing transaction cannot leave a partially retired object', t => {
  const f = fixture(t), first = record(f.store, '第一段'), second = record(f.store, '第二段', { text: '我想明天去店里问问，但这只是打算。' }, NOW + 1);
  const generation = f.store.get('semantic_generation');
  f.store.set('semantic_dirty_at', null);
  assert.throws(() => retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(first), item(second, { passage: '不存在的完整原文' })] }, NOW + 2), /唯一定位/);
  assert.equal(auditCount(f.store), 0);
  assert.throws(() => f.store.transaction(() => {
    assert.equal(retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(first), item(second, { category: 'action_plan' })] }, NOW + 2), 2);
    throw new Error('outer rollback');
  }), /outer rollback/);
  assert.equal(auditCount(f.store), 0);
  assert.equal(f.store.get('semantic_generation'), generation);
  assert.equal(f.store.get('semantic_dirty_at'), null, 'a rolled-back retirement must not leave background work scheduled');
});

test('new legitimate understandings of the same subject are not blocked by an old retirement', t => {
  const f = fixture(t), old = record(f.store, '不当旧条目');
  retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old)] }, NOW + 1);
  const current = record(f.store, '新的具体自我认识', { aspect: '表达需要', text: '这次谈话让我注意到，难以解释时我需要一点整理的时间。', conclusion: '解释复杂想法时，我可以先整理再说，不必急着回应。' }, NOW + 2);
  assert.equal(isUnderstandingRetired(f.store, old.seq), true);
  assert.equal(isUnderstandingRetired(f.store, current.seq), false);
  assert.equal(getUnderstandingCuration(f.store, '自己', 'self', NOW + 2).length, 1);
});

test('retirement binds the original row hash and does not suppress different prose reusing that sequence', t => {
  const f = fixture(t), old = record(f.store, '受版本约束');
  retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old)] }, NOW + 1);
  f.store.db.prepare('UPDATE understanding_journal SET text=? WHERE seq=?').run('这是一段内容完全不同的新认识。', old.seq);
  assert.equal(isUnderstandingRetired(f.store, old.seq), false);
  assert.equal(getUnderstandingCuration(f.store, '自己', 'self', NOW + 2)[0].passage, DREAM, 'administrator audit retains the reviewed original, never silently rewrites it');
});

test('hundreds of source dependencies are checked without copying their unrelated prose into the curation table', t => {
  const f = fixture(t), old = record(f.store, '大量上下文', {}, NOW, true, 140);
  retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old)] }, NOW + 1);
  const serialized = JSON.stringify(f.store.db.prepare('SELECT * FROM understanding_curation').all());
  assert.ok(serialized.length < 1800);
  assert.ok(!serialized.includes('无关来源正文'));
  assert.ok(!serialized.includes('街边的灯光'));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM narrative_entries').get()!.n, 140);
  f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(old.sourceIds[50], 'removed later', NOW + 2);
  assert.equal(isUnderstandingRetired(f.store, old.seq), true, 'forgetting a source does not revive a retired old judgment');
  assert.equal(retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old)] }, NOW + 3), 0, 'an exact accepted retry stays idempotent after source forgetting');
});

test('unsupported classifications, duplicate items and changed retry reasons are rejected', t => {
  const f = fixture(t), old = record(f.store, '请求范围');
  assert.throws(() => retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [] }, NOW), /1–32/);
  assert.throws(() => retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old), item(old)] }, NOW), /重复/);
  assert.throws(() => retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old, { category: 'invented' as any })] }, NOW), /分类无效/);
  retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old)] }, NOW);
  assert.throws(() => retireUnderstandingEntries(f.store, { subject: '自己', kind: 'self', items: [item(old, { reason: '换了一个理由' })] }, NOW + 1), /不能以重试改写/);
  assert.equal(auditCount(f.store), 1);
  assert.equal(isUnderstandingRetired(f.store, -1), false);
  assert.equal(isUnderstandingRetired(f.store, 99), false);
});
