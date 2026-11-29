import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona, createInitialState } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitUnderstandings } from '../src/understanding.ts';
import { repairSelfUnderstanding, SELF_UNDERSTANDING_REPAIR } from '../scripts/repair-self-understanding.ts';

const persona = await loadPersona(resolve('characters/linche.json'));
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-repair-self-cli-')), directory = join(root, 'instances', 'test');
  mkdirSync(directory, { recursive: true });
  const store = new Store(directory);
  try {
    store.set('persona', persona); store.set('config', { id: 'test', provider: 'demo', clock: 'real' });
    store.set('state', createInitialState(persona, SELF_UNDERSTANDING_REPAIR.items[0]!.at));
    for (const [index, item] of SELF_UNDERSTANDING_REPAIR.items.entries()) {
      const eventId = store.enqueue('wake', { reason: '回想' }, `test-${index}`, item.at).eventId;
      store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
      const runId = `test-run-${index}`;
      store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId, eventId, item.at);
      appendNovel(store, { id: `${runId}:0`, at: item.at, sourceEventId: eventId, author: 'character', kind: 'psychology', text: item.passage, knownBy: ['character'], sourceIds: [] });
      commitUnderstandings(store, [{ subject: '自己', kind: 'self', text: item.passage }], { runId, triggerEventId: eventId, sourceIds: [`${runId}:0`] }, item.at);
      store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(item.at, runId);
      store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(eventId);
    }
  } finally { store.close(); }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const database = join(directory, 'state.sqlite');
  const inspect = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return { count: Number(db.prepare('SELECT count(*) n FROM understanding_curation').get()!.n), journal: JSON.stringify(db.prepare('SELECT * FROM understanding_journal').all()) }; }
    finally { db.close(); }
  };
  const args = ['--data', root, '--instance', 'test', '--report', join(root, 'report.json')];
  return { root, directory, database, args, inspect };
}

test('repair default validates an isolated copy and leaves source rows and files untouched', async t => {
  const f = fixture(t), before = f.inspect();
  const report = await repairSelfUnderstanding(f.args);
  assert.equal(report.liveWrites, 0); assert.equal(report.verification.retired, 3);
  assert.equal(report.verification.originalRecordsUnchanged, true);
  assert.equal(report.verification.retiredOriginalsRetainedInDatabase, true);
  assert.equal(report.verification.files.absentFromCharacterFiles, true);
  assert.equal(report.verification.files.naturalEmptyState, true);
  assert.equal(report.verification.files.emptyHistoryRemoved, true);
  assert.deepEqual(f.inspect(), before);
  assert.equal(existsSync(join(f.directory, 'understandings')), false);
});

test('repair refuses a modified full passage rather than matching a substring or guessed replacement', async t => {
  const f = fixture(t), db = new DatabaseSync(f.database);
  try { db.prepare('UPDATE understanding_journal SET text=text||? WHERE seq=2').run('后来增加的新认识。'); } finally { db.close(); }
  const before = f.inspect();
  await assert.rejects(repairSelfUnderstanding(f.args), /no longer matches exactly once/);
  assert.deepEqual(f.inspect(), before);
});

test('repair --apply refuses a live runtime lock without creating an instance backup or writing curation', async t => {
  const f = fixture(t), before = f.inspect(), lock = join(f.root, 'runtime.lock');
  mkdirSync(lock); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'test-owner', createdAt: Date.now() }));
  await assert.rejects(repairSelfUnderstanding([...f.args, '--apply']), /正由进程/);
  assert.deepEqual(f.inspect(), before);
  assert.equal(existsSync(join(f.root, 'backups')), false);
});

test('explicit repair of a stopped temporary instance backs up originals and is idempotent', async t => {
  const f = fixture(t), before = f.inspect();
  const first = await repairSelfUnderstanding([...f.args, '--apply']);
  assert.equal(first.liveWrites, 3); assert.equal(f.inspect().journal, before.journal); assert.equal(f.inspect().count, 3);
  assert.ok(first.backupDirectory && existsSync(join(first.backupDirectory, 'test.sqlite')));
  const backup = new DatabaseSync(join(first.backupDirectory!, 'test.sqlite'), { readOnly: true });
  try { assert.equal(Number(backup.prepare('SELECT count(*) n FROM understanding_curation').get()!.n), 0); }
  finally { backup.close(); }
  // An existing instance may still carry the earlier administration projection.
  // Reapplying the reviewed repair must refresh files without another retirement.
  const mainPath=join(f.directory,first.verification.files.mainFiles[0]!);
  writeFileSync(mainPath,'# 已移出有效认识\n\n'+SELF_UNDERSTANDING_REPAIR.items[0]!.passage);
  const historyDirectory=join(f.directory,'understandings','history');mkdirSync(historyDirectory);
  writeFileSync(join(historyDirectory,mainPath.split('/').at(-1)!),'# 认识退出记录\n\n'+SELF_UNDERSTANDING_REPAIR.items.map(item=>item.passage).join('\n\n'));
  const second = await repairSelfUnderstanding([...f.args, '--apply']);
  assert.equal(second.liveWrites, 0); assert.equal(f.inspect().count, 3); assert.equal(f.inspect().journal, before.journal);
  assert.equal(existsSync(join(f.root, 'runtime.lock')), false);
  assert.equal(existsSync(join(f.directory, 'understandings', 'history')), false);
  assert.equal(readFileSync(join(f.directory, first.verification.files.mainFiles[0]!), 'utf8'), '# 对自己的理解与感受\n\n还没有整理出新的自我认识。\n');
  assert.equal(second.verification.retiredOriginalsRetainedInDatabase, true);
});
