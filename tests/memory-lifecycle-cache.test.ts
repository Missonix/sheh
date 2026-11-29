import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { initializeMemoryAccessEpoch, memorySourceIsRevoked, sourceAllowsAutomaticRecall } from '../src/memory-lifecycle.ts';
import { commitUnderstandings } from '../src/understanding.ts';
import { retireUnderstandingEntries } from '../src/understanding-curation.ts';

const NOW = 1_790_000_000_000;
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-source-cache-')), store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.set('config', { id: 'fixture' });
  return store;
}
function source(store: Store, id: string, sources: string[] = []) {
  return appendNovel(store, { id, sourceEventId: `trigger:${id}`, at: NOW, author: 'character', kind: 'psychology', text: '想起了以前的经历。', knownBy: ['character'], sourceIds: sources });
}
function retiredCandidate(store: Store) {
  const eventId = store.enqueue('observation', { observations: [] }, 'reflection', NOW).eventId;
  source(store, 'origin');
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES ('reflection',?,0,?,'running','character')").run(eventId, NOW);
  const text = '还不能把梦里的担心当成对自己的长期认识。';
  commitUnderstandings(store, [{ subject: '自己', kind: 'self', text }], { runId: 'reflection', triggerEventId: eventId, sourceIds: ['origin'] }, NOW);
  store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id='reflection'").run(NOW);
  const seq = Number(store.db.prepare('SELECT max(seq) AS seq FROM understanding_journal').get()!.seq);
  return { id: `interpretation:understanding:${seq}`, retire: () => retireUnderstandingEntries(store, { subject: '自己', kind: 'self', items: [{ at: NOW, passage: text, category: 'dream_reflection', reason: '这是一次梦境反思。' }] }, NOW + 1) };
}

test('source access cache notices same-connection and other-connection writes, including new provenance', t => {
  const store = fixture(t); source(store, 'root'); source(store, 'leaf', ['root']);
  assert.equal(memorySourceIsRevoked(store, 'leaf'), false);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('root', 'fixture', NOW);
  assert.equal(memorySourceIsRevoked(store, 'leaf'), true);
  store.db.exec('DELETE FROM memory_suppressed_sources');
  assert.equal(memorySourceIsRevoked(store, 'leaf'), false);
  const second = new DatabaseSync(join(store.dir, 'state.sqlite'));
  try {
    second.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('root', 'fixture', NOW);
    assert.equal(memorySourceIsRevoked(store, 'leaf'), true);
    second.exec('DELETE FROM memory_suppressed_sources');
    assert.equal(memorySourceIsRevoked(store, 'leaf'), false);
  } finally { second.close(); }
  assert.equal(memorySourceIsRevoked(store, 'future'), false);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('root', 'fixture', NOW);
  source(store, 'future', ['root']);
  assert.equal(memorySourceIsRevoked(store, 'future'), true);
  store.db.exec('DELETE FROM memory_suppressed_sources');
  assert.equal(sourceAllowsAutomaticRecall(store, 'leaf', NOW), true);
  store.db.prepare('INSERT INTO memory_access VALUES (?,?,?,?,?,?)').run('key', 'recall_only', '["root"]', 'fixture', NOW, 1);
  assert.equal(sourceAllowsAutomaticRecall(store, 'leaf', NOW), false);
  store.db.exec("UPDATE memory_access SET mode='automatic'");
  assert.equal(sourceAllowsAutomaticRecall(store, 'leaf', NOW), true);
});

test('retirement propagates through exact descendants and cycles; savepoint/full rollback cannot retain cached permission', t => {
  const store = fixture(t), candidate = retiredCandidate(store);
  source(store, 'cycle-a', ['cycle-b', candidate.id]); source(store, 'cycle-b', ['cycle-a']); source(store, 'unrelated');
  assert.equal(memorySourceIsRevoked(store, 'cycle-b'), false);
  store.db.exec('BEGIN; SAVEPOINT trial'); candidate.retire();
  assert.equal(memorySourceIsRevoked(store, 'cycle-b'), true);
  assert.equal(memorySourceIsRevoked(store, 'unrelated'), false);
  store.db.exec('ROLLBACK TO trial');
  assert.equal(memorySourceIsRevoked(store, 'cycle-b'), false);
  candidate.retire(); assert.equal(memorySourceIsRevoked(store, 'cycle-b'), true);
  store.db.exec('ROLLBACK');
  assert.equal(memorySourceIsRevoked(store, 'cycle-b'), false);
  candidate.retire();
  assert.equal(memorySourceIsRevoked(store, 'cycle-b'), true);
  assert.equal(memorySourceIsRevoked(store, 'unrelated'), false);
  assert.equal(memorySourceIsRevoked(store, 'origin'), false, 'retiring a derived judgment does not erase its actual experience');
});

test('an unrelated retired judgment does not retraverse every shared ancestor for every evidence read', t => {
  const store = fixture(t), candidate = retiredCandidate(store); candidate.retire();
  for (let i = 0; i < 150; i++) source(store, `chain:${i}`, i ? [`chain:${i - 1}`] : []);
  const prepare = store.db.prepare.bind(store.db); let parentQueries = 0;
  store.db.prepare = ((sql: string) => { if (sql === 'SELECT body FROM narrative_entries WHERE id=?') parentQueries++; return prepare(sql); }) as typeof store.db.prepare;
  for (let repeat = 0; repeat < 3; repeat++) for (let i = 149; i >= 0; i--) assert.equal(memorySourceIsRevoked(store, `chain:${i}`), false);
  assert.ok(parentQueries < 350, `shared provenance should be inspected once, observed ${parentQueries} parent reads`);
});

test('transactional epochs are idempotent, ignore workspace writes, and distinguish rollback branches', t => {
  const store = fixture(t), candidate = retiredCandidate(store); candidate.retire();
  for (let i = 0; i < 100; i++) source(store, `node:${i}`, i ? [`node:${i - 1}`] : []);
  const receipt = () => ({ schema: store.db.prepare('PRAGMA schema_version').get(), epoch: store.db.prepare('SELECT * FROM memory_access_epoch').get() });
  const installed = receipt(); initializeMemoryAccessEpoch(store); assert.deepEqual(receipt(), installed);
  const prepare = store.db.prepare.bind(store.db); let parentQueries = 0;
  store.db.prepare = ((sql: string) => { if (sql === 'SELECT body FROM narrative_entries WHERE id=?') parentQueries++; return prepare(sql); }) as typeof store.db.prepare;
  store.db.exec('BEGIN');
  for (let i = 0; i < 50; i++) { store.set('working_memory_state', { revision: i }); assert.equal(memorySourceIsRevoked(store, 'node:99'), false); }
  assert.ok(parentQueries < 250, `unrelated transactional writes must not retraverse provenance: ${parentQueries}`);
  store.db.exec('SAVEPOINT branch');
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('node:0', 'first branch', NOW);
  const first = receipt(); assert.equal(memorySourceIsRevoked(store, 'node:99'), true);
  // No visibility read between rollback and this different branch: a simple
  // incrementing counter could reach the same value and reuse the wrong answer.
  store.db.exec('ROLLBACK TO branch');
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('another-source', 'second branch', NOW);
  assert.notDeepEqual(receipt().epoch, first.epoch);
  assert.equal(memorySourceIsRevoked(store, 'node:99'), false);
  store.db.exec('ROLLBACK'); assert.equal(memorySourceIsRevoked(store, 'node:99'), false);
});

test('legacy read-only databases use conservative invalidation without installing schema', t => {
  const store = fixture(t); source(store, 'root'); source(store, 'leaf', ['root']);
  for (const row of store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'memory_access_epoch_%'").all() as { name: string }[])
    store.db.exec(`DROP TRIGGER ${row.name}`);
  store.db.exec('DROP TABLE memory_access_epoch');
  const db = new DatabaseSync(join(store.dir, 'state.sqlite'), { readOnly: true }), reader = { db } as Store;
  try {
    const schema = db.prepare('PRAGMA schema_version').get();
    assert.equal(memorySourceIsRevoked(reader, 'leaf'), false);
    store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('root', 'fixture', NOW);
    assert.equal(memorySourceIsRevoked(reader, 'leaf'), true);
    store.db.exec('DELETE FROM memory_suppressed_sources');
    assert.equal(memorySourceIsRevoked(reader, 'leaf'), false);
    assert.deepEqual(db.prepare('PRAGMA schema_version').get(), schema);
    assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, 0);
  } finally { db.close(); }
});
