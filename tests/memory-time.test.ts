import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { loadPersona } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { projectMemoryTime } from '../src/memory-time.ts';
import { buildMemoryReviewPrompt } from '../src/memory-research.ts';
import { buildMemoryConsolidationPrompt } from '../src/memory-consolidation.ts';
import { initializeMemoryStorage, memoryCatalog, queryMemories, selectMemories, buildMemoryConsolidationContext, commitMemoryConsolidation, listMemoryItems, listMemoryRevisions, diagnoseMemory } from '../src/memory-store.ts';
import type { MemoryItem, MemoryEvidence } from '../src/memory-types.ts';

const OLD = Date.parse('2026-09-11T10:00:00Z');
const NOW = Date.parse('2026-09-20T08:00:00Z');
const ZONE = 'Asia/Shanghai';
const persona = await loadPersona(new URL('../characters/linche.json', import.meta.url).pathname);
function source(id = 'old', text = '明早去印刷店对色。', at = OLD): MemoryEvidence { return { id, seq: 1, at, kind: 'psychology', text, sourceEventId: id, sourceIds: [] }; }
function memory(patch: Partial<MemoryItem> = {}): MemoryItem { return { id: 'print', key: 'event.print', content: '明天早上去印刷店对色。', layer: 'recent', kind: 'experience', reason: '已说出的安排', sourceIds: ['old'], confidence: .8, retention: 'ongoing', validUntil: null, occurredAt: NOW, createdAt: NOW, updatedAt: NOW, revision: 1, status: 'active', ownerSet: false, ...patch }; }
async function fixture() { const dir = await mkdtemp(join(tmpdir(), 'ssai-memory-time-')); const store = new Store(dir); initializeMemoryStorage(store); store.set('persona', persona); store.set('config', { id: 'time-test', provider: 'demo' }); store.set('state', { version: 1 }); return { store, cleanup: async () => { store.close(); await rm(dir, { recursive: true, force: true }); } }; }
function seed(store: Store, value: MemoryItem) { store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(value.key, value.id, value.layer, value.status, value.ownerSet ? 1 : 0, value.validUntil, value.retention, value.updatedAt, JSON.stringify(value)); }
function evidence(store: Store, id = 'old', text = '明早去印刷店对色。', at = OLD) { return appendNovel(store, { id, at, sourceEventId: id, author: 'character', kind: 'psychology', text, knownBy: ['character'], sourceIds: [] }); }

test('Sep 11 tomorrow remains Sep 12 after Sep 20 consolidation without rewriting storage or inventing completion', () => {
  const original = memory(), before = JSON.stringify(original), result = projectMemoryTime(original, [source()], NOW, ZONE);
  assert.match(result.content, /2026-09-12早上/); assert.doesNotMatch(result.content, /2026-09-21/);
  assert.equal(result.temporal?.organizedAt, '2026-09-20 16:00:00'); assert.deepEqual(result.temporal?.sourceDates, ['2026-09-11']);
  assert.equal(result.temporal?.status, 'past_due_unknown'); assert.match(result.temporal!.note, /结果未知/);
  assert.equal(result.retention, 'ongoing'); assert.equal(result.status, 'active'); assert.equal(result.layer, 'recent');
  assert.equal(JSON.stringify(original), before);
});

test('same-day and next-day appointments stay anchored without inventing exact morning deadlines', () => {
  const at = Date.parse('2026-09-20T00:30:00Z');
  const morning = projectMemoryTime(memory({ content: '今天早上去对色。' }), [source('same', '今天早上去对色。', at)], NOW, ZONE);
  assert.equal(morning.temporal?.status, 'anchored'); assert.match(morning.content, /2026-09-20早上/);
  const tomorrow = projectMemoryTime(memory(), [source('same', '明早去对色。', at)], NOW, ZONE);
  assert.equal(tomorrow.temporal?.status, 'anchored'); assert.match(tomorrow.content, /2026-09-21早上/);
  assert.equal(projectMemoryTime(memory(), [source('same', '明早去对色。', at)], Date.parse('2026-09-22T00:00:00+08:00'), ZONE).temporal?.status, 'past_due_unknown');
});

test('calendar references cross local midnight and DST using the source timezone, never the UTC date', () => {
  const midnight = Date.parse('2026-09-11T16:05:00Z');
  const projected = projectMemoryTime(memory({ content: '明早去印刷店，今晚先整理。' }), [source('midnight', '明早去印刷店，今晚先整理。', midnight)], NOW, ZONE);
  assert.match(projected.content, /2026-09-13早上/); assert.match(projected.content, /2026-09-12晚上/);
  const dst = Date.parse('2026-03-08T06:30:00Z');
  const newYork = projectMemoryTime(memory({ content: '明天再谈。' }), [source('dst', '明天再谈。', dst)], dst, 'America/New_York');
  assert.match(newYork.content, /2026-03-09/);
});

test('ambiguous cross-date sources and imprecise relative phrases require verification rather than choosing the newest source', () => {
  const sources = [source('first'), source('second', '明早去印刷店对色。', NOW)];
  const ambiguous = projectMemoryTime(memory(), sources, NOW, ZONE);
  assert.equal(ambiguous.temporal?.status, 'needs_verification'); assert.match(ambiguous.content, /具体所指待核验/); assert.doesNotMatch(ambiguous.content, /2026-09-21早上/);
  const resolvable = projectMemoryTime(memory(), [source('first'), source('other', '又想起印刷店的地址。', NOW)], NOW, ZONE);
  assert.match(resolvable.content, /2026-09-12早上/); assert.equal(resolvable.temporal?.status, 'past_due_unknown');
  for (const phrase of ['刚才', '最近', '下周末', '大后天', '等会儿']) {
    const result = projectMemoryTime(memory({ content: `${phrase}去印刷店。` }), [source()], NOW, ZONE);
    assert.equal(result.temporal?.status, 'needs_verification'); assert.match(result.content, /历史描述，具体所指时间待核验/);
  }
  const reported = projectMemoryTime(memory(), [source('reported', '想起上次说过明天早上去印刷店。', NOW)], NOW, ZONE);
  assert.equal(reported.temporal?.status, 'needs_verification'); assert.doesNotMatch(reported.content, /2026-09-21早上/);
});

test('historical sleep descriptions stay dated and noncontiguous source slices never reset their time anchor', () => {
  const at = Date.parse('2026-09-19T03:46:00+08:00');
  const sleeping = projectMemoryTime(memory({ content: '半夜醒了一下，现在想接着睡。' }), [source('sleep', '半夜醒了一下，现在想接着睡。', at)], NOW, ZONE);
  assert.equal(sleeping.temporal?.status, 'needs_verification'); assert.deepEqual(sleeping.temporal?.sourceTimes, ['2026-09-19 03:46:00']);
  assert.match(sleeping.content, /半夜〔历史描述/); assert.match(sleeping.content, /现在〔历史描述/); assert.ok(!sleeping.content.includes('2026-09-20'));
  assert.equal(projectMemoryTime(sleeping, [source('sleep', '半夜醒了一下，现在想接着睡。', at)], NOW, ZONE).content, sleeping.content, 'quoted projection annotations cannot grow recursively');
  const initial = { ...source('shared', '想起上次说过明天要早起。', OLD), offset: 0, nextOffset: 14 };
  const later = { ...source('shared', '明天要早起。', OLD), offset: 9000, nextOffset: 9007 };
  for (const fragments of [[initial, later], [later, initial]]) {
    const projected = projectMemoryTime(memory({ content: '明天要早起。' }), fragments, NOW, ZONE);
    assert.equal(projected.temporal?.status, 'needs_verification'); assert.equal(projected.temporal?.sourceTimes.length, 1);
    assert.match(projected.content, /具体所指待核验/); assert.doesNotMatch(projected.content, /2026-09-21/);
    assert.equal(projectMemoryTime(projected, fragments, NOW, ZONE).content, projected.content);
  }
  const anchored = projectMemoryTime(memory(), [source()], NOW, ZONE);
  assert.equal(projectMemoryTime(anchored, [source()], NOW, ZONE).content, anchored.content);
});

test('absolute past appointments, explicit deadlines, and plans with no date preserve unknown outcomes', () => {
  const absolute = projectMemoryTime(memory({ content: '2026年9月12日去印刷店。' }), [source()], NOW, ZONE);
  assert.equal(absolute.temporal?.status, 'past_due_unknown');
  const deadline = projectMemoryTime(memory({ content: '等印刷店的答复。', validUntil: OLD }), [source()], NOW, ZONE);
  assert.equal(deadline.temporal?.status, 'past_due_unknown');
  const noDate = projectMemoryTime(memory({ content: '仍在准备摄影展。', recallCue: '聊起今天做的事时' }), [source('ongoing', '摄影展还没准备完。')], NOW, ZONE);
  assert.equal(noDate.temporal?.status, 'anchored'); assert.equal(noDate.content, '仍在准备摄影展。'); assert.equal(noDate.retention, 'ongoing');
  assert.equal(projectMemoryTime(memory(), [], NOW, ZONE).temporal?.status, 'needs_verification');
});

test('every model-facing memory route carries source-anchored dates while original evidence and revisions remain unchanged', async () => {
  const f = await fixture(); try {
    evidence(f.store); seed(f.store, memory({ occurredAt: OLD, topic: '明天对色', recallCue: '聊起明早对色时' }));
    seed(f.store, memory({ id: 'core', key: 'event.core', occurredAt: OLD, layer: 'long', retention: 'stable', core: true, content: '那次说明天去印刷店。' }));
    seed(f.store, memory({ id: 'archive', key: 'event.archive', occurredAt: OLD, layer: 'archive', retention: 'dated', content: '明天早上印刷的旧细节。' }));
    const original = listMemoryItems(f.store), ledger = f.store.db.prepare('SELECT * FROM narrative_entries WHERE id=?').get('old');
    const selected = selectMemories(f.store, '印刷', NOW);
    assert.match(selected.recent[0].content, /2026-09-12/); assert.equal(selected.recent[0].temporal?.status, 'past_due_unknown');
    assert.match(selected.long[0].content, /2026-09-12/); assert.match(selected.core![0].content, /2026-09-12/);
    // Faded details are now navigation cues, not an automatic excerpt of the
    // old fact. Their independently projected dates still travel with the cue.
    assert.ok(!selected.index[0].content.includes('印刷的旧细节'));
    assert.ok(selected.index[0].temporal?.references.some(reference=>reference.date==='2026-09-12'));
    assert.equal(selected.index[0].temporal?.sourceDates[0], '2026-09-11');
    const catalog = memoryCatalog(f.store, NOW); assert.match(catalog.core[0].content, /2026-09-12/);
    const topic = catalog.topics.find(topic => topic.topic === '明天对色')!; assert.match(topic.recallCues[0], /2026-09-12/); assert.match(topic.temporalNotes![0], /结果未知/);
    assert.match(queryMemories(f.store, NOW, { topic: topic.topic }).items[0].content, /2026-09-12/);
    assert.ok(!selectMemories(f.store, '完全无关的海风天气', NOW).recent.some(item => item.key === 'event.print'), 'past-due plans stay discoverable but lose automatic ongoing priority');
    const context = buildMemoryConsolidationContext(f.store, NOW)!; assert.match(context.memories.find(item => item.key === 'event.print')!.content, /2026-09-12/);
    assert.equal(diagnoseMemory(f.store, NOW).issues.find(item => item.keys.includes('event.print'))?.code, 'ongoing_past_deadline');
    assert.deepEqual(listMemoryItems(f.store), original); assert.deepEqual(f.store.db.prepare('SELECT * FROM narrative_entries WHERE id=?').get('old'), ledger); assert.equal(listMemoryRevisions(f.store).length, 0);
    const data = JSON.parse(buildMemoryConsolidationPrompt(context).split('\n\n').at(-1)!);
    assert.equal(data.time_reference.sourceTimes.old, '2026-09-11 18:00:00'); assert.equal(data.time_reference.now, '2026-09-20 16:00:00');
    const proposal = { summary: '核对原约定', changes: [{ operation: 'upsert' as const, key: 'event.print', sourceIds: ['old'], reason: '保持未知结果', content: '2026-09-12曾约定对色，结果未知。' }] };
    const review = JSON.parse(buildMemoryReviewPrompt(context, proposal).split('\n\n').at(-1)!); assert.equal(review.time_reference.sourceTimes.old, '2026-09-11 18:00:00');
  } finally { await f.cleanup(); }
});

test('committing an explicitly dated ongoing item keeps its supplied deadline and real stored before/after', async () => {
  const f = await fixture(); try {
    evidence(f.store); const original = memory({ occurredAt: OLD }); seed(f.store, original);
    const context = buildMemoryConsolidationContext(f.store, NOW)!;
    const decision = { summary: '只保留原约定和未知结果', changes: [{ operation: 'upsert' as const, key: original.key, reason: '需核对是否执行', sourceIds: ['old'], content: '2026-09-12约定对色，结果未知。', retention: 'ongoing' as const, validUntil: Date.parse('2026-09-13T00:00:00+08:00') }] };
    commitMemoryConsolidation(f.store, context, decision, 'dated-deadline', NOW);
    assert.equal(listMemoryItems(f.store)[0].validUntil, decision.changes[0].validUntil);
    const revision = listMemoryRevisions(f.store)[0]; assert.deepEqual(revision.before, original); assert.equal(revision.before?.temporal, undefined); assert.equal(revision.after.temporal, undefined);
    assert.equal(revision.after.content, decision.changes[0].content); assert.equal(revision.after.occurredAt, OLD); assert.equal(revision.after.status, 'active');
  } finally { await f.cleanup(); }
});
