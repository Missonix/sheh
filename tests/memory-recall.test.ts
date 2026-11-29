import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { memoryEvidence, readExperiences, resolveFullMemoryEvidence, searchExperiences, searchExperiencesPage, readExperiencePage, syncMemoryEvidence } from '../src/memory-evidence.ts';
import { executeMemoryTool, validateMemoryToolArgs } from '../src/memory-tools.ts';
import { acquireMessage } from '../src/message-awareness.ts';

const NOW = Date.parse('2026-09-20T03:00:00Z');
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'ssai-memory-recall-'));
  const store = new Store(dir);
  return { store, cleanup: async () => { store.close(); await rm(dir, { recursive: true, force: true }); } };
}
function experience(store: Store, id: string, text: string, at = NOW) {
  return appendNovel(store, { id, at, sourceEventId: id, author: 'character', kind: 'psychology', text, knownBy: ['character'], sourceIds: [] });
}
function input(store: Store, id: string, text: string, status = 'done', at = NOW) {
  const eventId = store.enqueue('user_message', { text }, id, at).eventId;
  store.db.prepare('UPDATE events SET status=? WHERE id=?').run(status, eventId);
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(eventId, text, at, eventId);
  const entry = appendNovel(store, { id: `input:${eventId}`, at, sourceEventId: eventId, author: 'user', kind: 'user_message', text, knownBy: ['character', 'user'], sourceIds: [] });
  return { eventId, entry };
}
function suppress(store: Store, id: string) { store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(id, 'test-suppression', NOW); }

test('search finds text past the 8k preview and original chunks reconstruct the complete source', async () => {
  const f = await fixture(); try {
    const original = '散步时看到的普通景物。'.repeat(950) + '尾部线索：蓝色信封里写着明天下午在桥边见面。' + '后来我继续走回家。'.repeat(700);
    experience(f.store, 'long-experience', original);
    const preview = readExperiences(f.store, ['long-experience'], NOW)[0];
    assert.equal(preview.truncated, true);
    assert.ok(!preview.text.includes('蓝色信封'));
    const page = searchExperiencesPage(f.store, '蓝色信封', NOW);
    assert.equal(page.entries.length, 1);
    const match = page.entries[0];
    assert.ok(match.offset! > 8000);
    assert.ok(match.text.includes('蓝色信封'));
    assert.equal(match.excerpt, true);
    assert.equal(match.text, original.slice(match.offset, match.offset! + match.text.length));
    assert.equal(resolveFullMemoryEvidence(f.store, 'long-experience', NOW)?.text, original);
    assert.equal(searchExperiences(f.store, '蓝色信封', NOW)[0].id, 'long-experience');
    let offset = 0, restored = '';
    do {
      const read = readExperiencePage(f.store, 'long-experience', NOW, { offset, limit: 3000 });
      assert.equal(read.entries.length, 1);
      assert.equal(read.entries[0].role, 'target');
      assert.equal(read.originalChars, original.length);
      assert.equal(read.entries[0].offset, offset);
      restored += read.entries[0].text;
      if (!read.hasMore) break;
      assert.ok(read.nextOffset! > offset);
      offset = read.nextOffset!;
    } while (true);
    assert.equal(restored, original);
    assert.equal(readExperiencePage(f.store, 'long-experience', NOW, { offset: original.length }).hasMore, false);
    assert.throws(() => readExperiencePage(f.store, 'long-experience', NOW, { offset: original.length + 1 }), /offset/);
  } finally { await f.cleanup(); }
});

test('search cursors keep a stable eligible watermark without duplicated or newly inserted results', async () => {
  const f = await fixture(); try {
    for (let i = 0; i < 7; i++) experience(f.store, `source-${i}`, '照片集的一段经历', NOW - i);
    const pending = input(f.store, 'pending', '照片集的新输入', 'pending');
    const first = searchExperiencesPage(f.store, '照片集', NOW, { limit: 2 });
    assert.equal(first.total, 7);
    assert.equal(first.hasMore, true);
    const ids = first.entries.map(entry => entry.id);
    experience(f.store, 'inserted-later', '照片集新增回写', NOW - 3);
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(pending.eventId);
    let cursor = first.nextCursor;
    while (cursor) {
      const page = searchExperiencesPage(f.store, '照片集', NOW + 1, { limit: 2, cursor });
      assert.equal(page.asOf, NOW);
      assert.equal(page.total, 7);
      ids.push(...page.entries.map(entry => entry.id));
      cursor = page.nextCursor;
    }
    assert.equal(ids.length, 7);
    assert.equal(new Set(ids).size, 7);
    assert.deepEqual(ids, Array.from({ length: 7 }, (_, i) => `source-${i}`));
    assert.equal(searchExperiencesPage(f.store, '照片集', NOW + 1).total, 9);
  } finally { await f.cleanup(); }
});

test('neighbor retrieval follows original message times even when messages were read out of order', async () => {
  const f = await fixture(); try {
    experience(f.store, 'target', '当时在河边散步', NOW);
    const delayed = (id: string, sentAt: number, readAt: number) => {
      const { eventId } = input(f.store, id, id, 'unread', sentAt);
      const messageId = f.store.db.prepare("SELECT id FROM messages WHERE source_event_id=?").get(eventId)!.id;
      f.store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(eventId,messageId,sentAt,'deep','deep_sleep');
      acquireMessage(f.store,eventId,readAt,`batch:${id}`);
      return `message-read:${eventId}`;
    };
    const nearBefore=delayed('near-before',NOW-1,NOW+20);
    delayed('far-before',NOW-10,NOW+30);
    const nearAfter=delayed('near-after',NOW+1,NOW+40);
    delayed('far-after',NOW+10,NOW+10);
    const read=readExperiencePage(f.store,'target',NOW+40,{before:1,after:1});
    assert.deepEqual(read.entries.map(entry=>entry.id),[nearBefore,'target',nearAfter]);
    assert.ok(read.entries[0].acquiredAt!>read.entries[0].at,'acquisition metadata remains separate');
  } finally { await f.cleanup(); }
});

test('search and neighboring context filter unknown worlds, private minds, pending inputs, future and recall receipts', async () => {
  const f = await fixture(); try {
    experience(f.store, 'before', '桥边旧事：走向桥边', NOW - 5);
    appendNovel(f.store, { id: 'world', at: NOW - 4, sourceEventId: 'world-event', author: 'narrator', kind: 'world', text: '桥边旧事：幕后世界秘密', knownBy: ['character'], sourceIds: [] });
    appendNovel(f.store, { id: 'private', at: NOW - 3, sourceEventId: 'world-event', author: 'narrator', kind: 'npc_thought', actorId: 'npc_a', text: '桥边旧事：NPC秘密', knownBy: ['npc_a'], sourceIds: [] });
    appendNovel(f.store, { id: 'unknown', at: NOW - 2, sourceEventId: 'world-event', author: 'perception', kind: 'perception', text: '桥边旧事：角色还没听见', knownBy: [], sourceIds: [] });
    const target = appendNovel(f.store, { id: 'target', at: NOW - 1, sourceEventId: 'observation', author: 'perception', kind: 'perception', text: '桥边旧事：听见有人喊我', knownBy: ['character'], sourceIds: ['world', 'private'], details: { sense: 'hearing', private: '不应返回的额外字段' } });
    const current = input(f.store, 'current', '桥边旧事：本轮输入', 'running');
    const later = input(f.store, 'later', '桥边旧事：后来的输入已处理', 'done');
    const pending = input(f.store, 'pending', '桥边旧事：未来待处理输入', 'pending');
    experience(f.store, 'after', '桥边旧事：继续散步', NOW);
    experience(f.store, 'future', '桥边旧事：未来尚未发生', NOW + 1);
    const receipt = f.store.enqueue('tool_result', { tool: 'search_experiences', output: '桥边旧事：工具找回的旧事' }, 'receipt', NOW).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(receipt);
    for (const kind of ['tool_request', 'tool_result'] as const) appendNovel(f.store, { id: `recall-${kind}`, at: NOW, sourceEventId: receipt, author: 'runtime', kind, text: '桥边旧事：重复回忆产物', knownBy: ['character'], sourceIds: [target.id], details: { tool: 'read_experience', output: target.text } });
    const options = { currentUserEventId: current.eventId };
    const found = searchExperiencesPage(f.store, '桥边旧事', NOW, options);
    assert.deepEqual(new Set(found.entries.map(entry => entry.id)), new Set(['before', 'target', 'after']));
    const read = readExperiencePage(f.store, 'target', NOW, { ...options, before: 5, after: 5 });
    assert.deepEqual(read.entries.map(entry => [entry.id, entry.role]), [['before', 'before'], ['target', 'target'], ['after', 'after']]);
    assert.ok(!JSON.stringify(read).includes('秘密'));
    assert.ok(!JSON.stringify(read).includes('private'));
    assert.deepEqual(read.entries[1].sourceIds, ['target']);
    for (const id of ['world', 'private', 'unknown', 'future', later.entry.id, pending.entry.id, `event:${receipt}`, 'recall-tool_request', 'recall-tool_result']) {
      assert.equal(readExperiencePage(f.store, id, NOW, { ...options, before: 5, after: 5 }).entries.length, 0, id);
    }
    assert.equal(readExperiencePage(f.store, current.entry.id, NOW, options).entries.length, 0, 'current processing context cannot bypass reading');
    assert.equal(memoryEvidence(f.store, NOW).some(entry => entry.kind.startsWith('tool_')), false);
    assert.deepEqual(searchExperiencesPage(f.store, '桥边旧事', NOW, { from: NOW - 5, to: NOW - 4 }).entries.map(entry => entry.id), ['before']);
  } finally { await f.cleanup(); }
});

test('watermarks constrain direct original reading and every neighbor, including backdated late records', async () => {
  const f = await fixture(); try {
    experience(f.store, 'early', '施工计划旧记录', NOW - 2);
    experience(f.store, 'target', '施工计划当前记录', NOW - 1);
    syncMemoryEvidence(f.store, NOW);
    const throughSeq = Number(f.store.db.prepare('SELECT max(seq) n FROM memory_evidence_index').get()!.n);
    experience(f.store, 'backdated', '施工计划后来录入的过去记录', NOW - 2);
    experience(f.store, 'late', '施工计划后来录入的同时间记录', NOW - 1);
    const read = readExperiencePage(f.store, 'target', NOW, { before: 5, after: 5, throughSeq });
    assert.deepEqual(read.entries.map(entry => entry.id), ['early', 'target']);
    assert.equal(readExperiencePage(f.store, 'backdated', NOW, { throughSeq }).entries.length, 0);
    const first = searchExperiencesPage(f.store, '施工计划', NOW, { limit: 1, throughSeq });
    assert.equal(first.total, 2);
    assert.throws(() => searchExperiencesPage(f.store, '施工计划', NOW, { cursor: first.nextCursor, throughSeq: throughSeq + 1 }), /scope/);
    const next = searchExperiencesPage(f.store, '施工计划', NOW, { cursor: first.nextCursor, throughSeq });
    assert.deepEqual([...first.entries, ...next.entries].map(entry => entry.id), ['target', 'early']);
  } finally { await f.cleanup(); }
});

test('suppression, cutoffs, altered scopes and expiry invalidate recall cursors and subsequent chunks', async () => {
  const f = await fixture(), other = await fixture(); try {
    const source = input(f.store, 'source', '回信地址' + '很长的原文。'.repeat(1600));
    experience(f.store, 'second', '回信地址第二条');
    const first = searchExperiencesPage(f.store, '回信地址', NOW, { limit: 1 });
    assert.ok(first.nextCursor);
    assert.throws(() => searchExperiencesPage(f.store, '其他词语', NOW, { cursor: first.nextCursor }), /scope/);
    assert.throws(() => searchExperiencesPage(other.store, '回信地址', NOW, { cursor: first.nextCursor }), /scope/);
    assert.throws(() => searchExperiencesPage(f.store, '回信地址', NOW + 15 * 60_000 + 1, { cursor: first.nextCursor }), { code: 'MEMORY_CURSOR_EXPIRED' });
    assert.throws(() => searchExperiencesPage(f.store, '回信地址', NOW, { cursor: first.nextCursor!.slice(0, -3) + 'xxx' }), { code: 'MEMORY_CURSOR_INVALID' });
    suppress(f.store, `event:${source.eventId}`);
    assert.throws(() => searchExperiencesPage(f.store, '回信地址', NOW, { cursor: first.nextCursor }), /visibility/);
    assert.equal(readExperiencePage(f.store, source.entry.id, NOW, { offset: 8000 }).entries.length, 0);
    assert.equal(readExperiencePage(f.store, `event:${source.eventId}`, NOW).entries.length, 0);
    const second = searchExperiencesPage(f.store, '回信地址', NOW, { limit: 1 });
    assert.deepEqual(second.entries.map(entry => entry.id), ['second']);
    f.store.set('narrative_context_cutoff', 2);
    assert.equal(readExperiencePage(f.store, 'second', NOW).entries.length, 0);
    assert.equal(searchExperiencesPage(f.store, '回信地址', NOW).total, 0);
  } finally { await f.cleanup(); await other.cleanup(); }
});

test('message and life cutoffs apply to full reads and neighboring entries', async () => {
  const f = await fixture(); try {
    const old = input(f.store, 'old', '原来的收信地址');
    f.store.set('context_cutoff', 1);
    experience(f.store, 'target', '今天翻出明信片');
    const legacy = f.store.enqueue('observation', { observations: ['旧的环境声音'] }, 'legacy-observation', NOW - 10).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(legacy);
    f.store.set('life_context_cutoff', NOW - 5);
    assert.equal(readExperiencePage(f.store, old.entry.id, NOW).entries.length, 0);
    assert.equal(readExperiencePage(f.store, `event:${old.eventId}`, NOW).entries.length, 0);
    assert.equal(readExperiencePage(f.store, `event:${legacy}`, NOW).entries.length, 0);
    assert.deepEqual(readExperiencePage(f.store, 'target', NOW, { before: 5, after: 5 }).entries.map(entry => entry.id), ['target']);
  } finally { await f.cleanup(); }
});

test('recall tools expose pagination, chunk navigation and origin isolation without writable arguments', async () => {
  const f = await fixture(); try {
    experience(f.store, 'one', '旧胶片卷里的故事'.repeat(1400), NOW - 1);
    experience(f.store, 'two', '旧胶片卷的冲印结果');
    const current = input(f.store, 'current', '先前输入', 'running');
    const later = input(f.store, 'later', '旧胶片卷的后续秘密', 'done');
    const before = f.store.db.prepare('SELECT count(*) n FROM narrative_entries').get()!.n;
    const result = executeMemoryTool(f.store, 'search_experiences', { query: '旧胶片卷', limit: '1' }, NOW, current.eventId);
    assert.equal(result.status, 'succeeded');
    const page = result.output as any;
    assert.equal(page.total, 2);
    assert.ok(page.nextCursor);
    const next = executeMemoryTool(f.store, 'search_experiences', { query: '旧胶片卷', limit: '1', cursor: page.nextCursor }, NOW, current.eventId);
    assert.equal(next.status, 'succeeded');
    assert.notEqual((next.output as any).entries[0].id, page.entries[0].id);
    const chunk = executeMemoryTool(f.store, 'read_experience', { id: 'one', offset: '8000', limit: '1500', before: '1', after: '1' }, NOW, current.eventId);
    assert.equal(chunk.status, 'succeeded');
    assert.equal((chunk.output as any).entries.find((entry: any) => entry.role === 'target').offset, 8000);
    assert.equal((chunk.output as any).entries.some((entry: any) => entry.id === later.entry.id), false);
    assert.equal(executeMemoryTool(f.store, 'search_experiences', { query: '旧胶片卷', cursor: 'bad' }, NOW).status, 'failed');
    assert.throws(() => validateMemoryToolArgs('read_experience', { id: 'one', throughSeq: '100' }), /Unknown/);
    assert.throws(() => validateMemoryToolArgs('read_experience', { id: 'one', offset: '-1' }), /integer/);
    assert.throws(() => validateMemoryToolArgs('read_experience', { id: 'one', after: '6' }), /0–5/);
    assert.throws(() => validateMemoryToolArgs('read_experience', { id: 'one', limit: '8001' }), /1–8000/);
    assert.throws(() => validateMemoryToolArgs('search_experiences', { query: '旧胶片卷', limit: '21' }), /1–20/);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM narrative_entries').get()!.n, before);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_items').get()!.n, 0);
  } finally { await f.cleanup(); }
});

test('tool receipt budgets preserve complete JSON, exact chunk positions and all search continuation results', async () => {
  const f = await fixture(); try {
    const original = '纸质相册' + '这是一段很长的中文原文。'.repeat(1500);
    for (let i = 0; i < 20; i++) experience(f.store, `wide-${i}`, original, NOW - i);
    let cursor: string | undefined, budgetLimited = false;
    const seen: string[] = [];
    do {
      const result = executeMemoryTool(f.store, 'search_experiences', { query: '纸质相册', limit: '20', ...(cursor ? { cursor } : {}) }, NOW);
      assert.equal(result.status, 'succeeded');
      assert.ok(Buffer.byteLength(JSON.stringify(result.output)) <= 30_000);
      const output = result.output as any;
      seen.push(...output.entries.map((entry: any) => entry.id));
      budgetLimited ||= !!output.budgetLimited;
      cursor = output.nextCursor;
    } while (cursor);
    assert.equal(budgetLimited, true);
    assert.equal(seen.length, 20);
    assert.equal(new Set(seen).size, 20);
    const read = executeMemoryTool(f.store, 'read_experience', { id: 'wide-10', limit: '8000', before: '5', after: '5' }, NOW);
    assert.equal(read.status, 'succeeded');
    assert.ok(Buffer.byteLength(JSON.stringify(read.output)) <= 30_000);
    const output = read.output as any;
    const target = output.entries.find((entry: any) => entry.role === 'target');
    assert.equal(output.budgetLimited, true);
    assert.equal(target.text, original.slice(0, target.text.length));
    assert.equal(output.nextOffset, target.text.length);
    const next = executeMemoryTool(f.store, 'read_experience', { id: 'wide-10', offset: String(output.nextOffset) }, NOW).output as any;
    assert.equal(next.entries[0].text, original.slice(output.nextOffset, next.nextOffset));
  } finally { await f.cleanup(); }
});

test('derived tool receipts retain the original user ordering and suppression boundary', async () => {
  const f = await fixture(); try {
    const current = input(f.store, 'current', '之前的提问', 'running');
    const later = input(f.store, 'later', '后面才交给角色的地址', 'pending');
    f.store.db.prepare('INSERT INTO actions(id,source_event_id,tool,args,status,created_at) VALUES (?,?,?,?,?,?)').run('late-action', later.eventId, 'read_file', '{}', 'succeeded', NOW);
    const receipt = f.store.enqueue('tool_result', { actionId: 'late-action', tool: 'read_file', output: '地址资料来自后面的用户请求' }, 'late-receipt', NOW).eventId;
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(receipt);
    appendNovel(f.store, { id: 'late-tool', at: NOW, sourceEventId: receipt, author: 'runtime', kind: 'tool_result', text: '读取地址资料', knownBy: ['character'], sourceIds: [later.entry.id], details: { tool: 'read_file', output: '地址资料来自后面的用户请求' } });
    experience(f.store, 'visible-a', '原先知道的地址资料', NOW - 1);
    experience(f.store, 'visible-b', '另一份地址资料', NOW - 2);
    const cursor = searchExperiencesPage(f.store, '地址资料', NOW, { limit: 1 }).nextCursor;
    assert.ok(cursor);
    f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(later.eventId);
    assert.throws(() => searchExperiencesPage(f.store, '地址资料', NOW, { cursor }), { code: 'MEMORY_CURSOR_INVALID' });
    assert.equal(readExperiencePage(f.store, 'late-tool', NOW).entries.length, 1);
    assert.equal(readExperiencePage(f.store, 'late-tool', NOW, { currentUserEventId: current.eventId }).entries.length, 0);
    assert.deepEqual(new Set(searchExperiencesPage(f.store, '地址资料', NOW, { currentUserEventId: current.eventId }).entries.map(entry => entry.id)), new Set(['visible-a', 'visible-b']));
    suppress(f.store, `event:${later.eventId}`);
    assert.equal(readExperiencePage(f.store, 'late-tool', NOW).entries.length, 0);
    assert.equal(readExperiencePage(f.store, `event:${receipt}`, NOW).entries.length, 0);
  } finally { await f.cleanup(); }
});
