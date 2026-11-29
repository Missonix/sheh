import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { tracePage, traceDetail, traceQuery, traceEntryId, traceTimeline, traceTimelineQuery } from '../src/admin-trace.ts';
import type { NovelDraft, NovelEntry } from '../src/narrative-types.ts';

async function fixture(t: any) {
  const dir = await mkdtemp(join(tmpdir(), 'ssai-admin-trace-'));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  return store;
}
const draft = (id: string, kind: NovelEntry['kind'], options: Partial<NovelDraft> = {}): NovelDraft => ({
  id, at: 1000, sourceEventId: `event-${id}`, author: 'runtime', kind, text: `record ${id}`, knownBy: [], sourceIds: [], ...options,
});

test('trace filters search the whole ledger, retain stable sequence pages and never mutate state', async t => {
  const store = await fixture(t);
  for (let n = 1; n <= 250; n++) appendNovel(store, draft(`entry-${n}`, n % 2 ? 'world' : 'psychology', { at: 1000 + n, text: n === 1 ? 'old wallet 100%_ EXACT' : `record ${n}` }));
  const changes = store.db.prepare('SELECT total_changes() AS n').get();
  const latest = tracePage(store, { limit: 2 });
  assert.deepEqual(latest.items.map(entry => entry.seq), [249, 250]);
  assert.equal(latest.total, 250); assert.equal(latest.matchedCount, 250); assert.equal(latest.nextBefore, 249); assert.equal(latest.hasMore, true);
  assert.deepEqual(tracePage(store, { before: latest.nextBefore!, limit: 2 }).items.map(entry => entry.seq), [247, 248]);
  const narrative = tracePage(store, { view: 'narrative', before: 249, limit: 2 });
  assert.deepEqual(narrative.items.map(entry => entry.seq), [245, 247]);
  assert.equal(narrative.matchedCount, 125); assert.equal(narrative.firstAt, 1001); assert.equal(narrative.lastAt, 1249);
  const old = tracePage(store, { q: 'wallet 100%_' });
  assert.equal(old.items[0].id, 'entry-1'); assert.equal(old.matchedCount, 1); assert.equal(old.hasMore, false);
  assert.equal(tracePage(store, { q: 'EVENT-entry-1', view: 'narrative' }).items.some(entry => entry.id === 'entry-1'), true);
  assert.equal(tracePage(store, { q: 'EXACT', view: 'character' }).matchedCount, 0);
  assert.equal(tracePage(store, { view: 'character', lane: 'psychology' }).matchedCount, 125);
  assert.equal(tracePage(store, { view: 'narrative', lane: 'psychology' }).matchedCount, 0);
  assert.equal(narrative.counts.psychology, 125); assert.equal(narrative.counts.narrative, 125);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(), changes);
});

test('each genuine ledger kind projects to its lane without inventing a writeback stage', async t => {
  const store = await fixture(t);
  const kinds: NovelEntry['kind'][] = ['world', 'npc_action', 'npc_thought', 'perception', 'psychology', 'dream', 'speech', 'embodied', 'tool_request', 'tool_result', 'user_message', 'delivery', 'reminder', 'migration'];
  kinds.forEach(kind => appendNovel(store, draft(kind, kind, kind === 'npc_thought' ? { actorId: 'npc_fixture', knownBy: ['npc_fixture'] } : {})));
  const all = tracePage(store);
  assert.deepEqual(all.counts, { narrative: 3, user: 1, perception: 1, psychology: 2, speech: 2, action: 2, tool: 2, system: 1 });
  assert.equal(all.items.length, kinds.length);
  assert.deepEqual(tracePage(store, { view: 'tools' }).items.map(entry => entry.kind), ['tool_request', 'tool_result']);
  assert.deepEqual(tracePage(store, { view: 'user' }).items.map(entry => entry.kind), ['user_message']);
  assert.equal(tracePage(store, { view: 'character' }).matchedCount, 9);
  assert.equal(tracePage(store, { before: 1 }).items.length, 0);
});

test('all-history user and speech lane counts survive a latest page containing only continuous life', async t => {
  const store = await fixture(t);
  appendNovel(store, draft('early-user', 'user_message', { author: 'user', at: 1000 }));
  appendNovel(store, draft('early-delivery', 'delivery', { author: 'runtime', at: 1001 }));
  appendNovel(store, draft('early-speech', 'speech', { author: 'character', at: 1002 }));
  const lifeKinds: NovelEntry['kind'][] = ['world', 'perception', 'psychology', 'embodied'];
  for (let n = 0; n < 100; n++) appendNovel(store, draft(`life-${n}`, lifeKinds[n % lifeKinds.length], { at: 2000 + n }));

  const latest = tracePage(store, { view: 'all', limit: 100 });
  assert.equal(latest.items.length, 100);
  assert.equal(latest.total, 103);
  assert.equal(latest.items.some(entry => entry.lane === 'user' || entry.lane === 'speech'), false, 'the latest page legitimately has no recent conversations');
  assert.equal(latest.counts.user, 1, 'the UI must retain this lane using full-history counts');
  assert.equal(latest.counts.speech, 2, 'both stored deliveries and direct speech contribute to the speech lane');
  assert.equal(latest.hasMore, true);

  const users = tracePage(store, { view: 'all', lane: 'user' });
  assert.deepEqual(users.items.map(entry => entry.id), ['early-user']);
  assert.equal(users.matchedCount, 1);
  const speech = tracePage(store, { view: 'all', lane: 'speech' });
  assert.deepEqual(speech.items.map(entry => [entry.id, entry.kind, entry.lane]), [
    ['early-delivery', 'delivery', 'speech'], ['early-speech', 'speech', 'speech'],
  ]);
  assert.equal(speech.matchedCount, 2);
  assert.equal(speech.hasMore, false);
  const older = tracePage(store, { before: latest.nextBefore! });
  assert.deepEqual(older.items.map(entry => entry.id), ['early-user', 'early-delivery', 'early-speech']);
});

test('conversation includes only user input and actual outgoing user messages across full history', async t => {
  const store = await fixture(t);
  const received = store.enqueue('user_message', { text: '双向交流' }, 'conversation-input', 1000).eventId;
  appendNovel(store, draft('conversation-user', 'user_message', { author: 'user', sourceEventId: received, at: 1000, text: '双向交流：你好' }));
  function outgoing(id: string, kind: 'delivery' | 'speech', at: number, details: Record<string, unknown>, direction = 'out') {
    const event = store.enqueue('user_message', { text: id }, id, at).eventId;
    const result = store.db.prepare('INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,?,?,?,?)').run(id, direction, `双向交流：${id}`, at, event);
    appendNovel(store, draft(id, kind, { sourceEventId: event, at, text: `双向交流：${id}`, details: { messageId: Number(result.lastInsertRowid), disposition: 'stored', ...details } }));
  }
  outgoing('conversation-legacy', 'delivery', 1001, { imported: true });
  outgoing('conversation-reminder', 'delivery', 1002, { reminderId: 'real-reminder' });
  outgoing('conversation-reply', 'speech', 1003, { to: 'user' });
  outgoing('npc-stored-speech', 'speech', 1004, { to: 'npc_other' });
  outgoing('user-fictional-speech', 'speech', 1005, { to: 'user', disposition: 'fictional' });
  outgoing('fictional-delivery', 'delivery', 1006, { disposition: 'fictional' });
  outgoing('unknown-target', 'speech', 1007, {});
  outgoing('incoming-is-not-delivery', 'delivery', 1008, {}, 'in');
  appendNovel(store, draft('delivery-without-receipt', 'delivery', { at: 1009, details: { disposition: 'stored' } }));
  appendNovel(store, draft('mismatched-receipt', 'speech', { at: 1010, details: { to: 'user', disposition: 'stored', messageId: 1 } }));
  store.transaction(() => {
    for (let n = 0; n < 105; n++) appendNovel(store, draft(`conversation-later-life-${n}`, 'world', { at: 2000 + n }));
  });
  const changes = store.db.prepare('SELECT total_changes() AS n').get();
  const expected = ['conversation-user', 'conversation-legacy', 'conversation-reminder', 'conversation-reply'];
  const full = tracePage(store, { view: 'conversation' });
  assert.deepEqual(full.items.map(entry => entry.id), expected);
  assert.equal(full.matchedCount, 4); assert.equal(full.firstAt, 1000); assert.equal(full.lastAt, 1003);
  assert.deepEqual(full.counts, tracePage(store).counts, 'global lane counts remain independent of the preset');
  const latest = tracePage(store, { view: 'conversation', limit: 2 });
  assert.deepEqual(latest.items.map(entry => entry.id), expected.slice(2)); assert.equal(latest.hasMore, true);
  assert.deepEqual(tracePage(store, { view: 'conversation', before: latest.nextBefore!, limit: 2 }).items.map(entry => entry.id), expected.slice(0, 2));
  assert.deepEqual(tracePage(store, { view: 'conversation', lane: 'speech', q: '双向交流' }).items.map(entry => entry.id), expected.slice(1));
  assert.equal(tracePage(store, { view: 'conversation', lane: 'tool' }).matchedCount, 0);
  const timeline = traceTimeline(store, { view: 'conversation' });
  assert.deepEqual(timeline.items.map(entry => entry.id), expected);
  assert.equal(timeline.matchedCount, 4); assert.equal(timeline.bounds.startAt, 1000); assert.equal(timeline.bounds.endAt, 1003);
  assert.deepEqual(traceTimeline(store, { view: 'conversation', lane: 'user' }).items.map(entry => entry.id), [expected[0]]);
  assert.equal(traceTimeline(store, { view: 'conversation', q: 'npc-stored' }).matchedCount, 0);
  assert.equal(tracePage(store, { view: 'user' }).matchedCount, 1, 'the legacy user API remains compatible');
  assert.equal(tracePage(store, { view: 'tools' }).matchedCount, 0, 'the legacy tools API remains compatible');
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(), changes);
});

test('historical detail resolves exact old runs, receipts and sources outside snapshot windows', async t => {
  const store = await fixture(t);
  const event = store.enqueue('user_message', { text: 'historical source' }, 'source-key', 1000).eventId;
  const before = { version: 2, relationship: { affinity: .1 } }, after = { version: 3, relationship: { affinity: .2 } };
  const turn = { psychology: { text: '我记住了这件事。' }, speech: [], actions: [], nextWakeMinutes: 10 };
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,decision,usage) VALUES (?,?,2,1000,1100,'completed',?,?)").run('old-run', event, JSON.stringify({ stateBefore: before, stateAfter: after, turn }), JSON.stringify({ inputTokens: 12 }));
  store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES ('old-run',0,'out','收到',1100,?)").run(event);
  const messageId = Number((store.db.prepare('SELECT id FROM messages').get() as any).id);
  store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,status,result,created_at,finished_at) VALUES ('old-action',?,'write_note',?,'succeeded',?,1100,1200)").run(event, JSON.stringify({ path: 'note.md' }), JSON.stringify({ output: 'actual full result' }));
  appendNovel(store, draft('world-old', 'world', { text: '原始世界证据' }));
  appendNovel(store, draft('old-run:0', 'psychology', { sourceEventId: event, sourceIds: ['world-old'] }));
  appendNovel(store, draft('old-run:1', 'speech', { sourceEventId: event, details: { messageId } }));
  appendNovel(store, draft('old-run:2', 'tool_request', { sourceEventId: event, details: { actionId: 'old-action' } }));
  for (let n = 0; n < 130; n++) {
    const id = store.enqueue('wake', { n }, `new-${n}`, 2000 + n).eventId;
    store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status) VALUES (?,?,3,?,'completed')").run(`run-${n}`, id, 2000 + n);
    appendNovel(store, draft(`recent-${n}`, 'world'));
  }
  const changes = store.db.prepare('SELECT total_changes() AS n').get();
  const detail = traceDetail(store, 'old-run:1');
  assert.equal(detail.run?.id, 'old-run'); assert.deepEqual(detail.run?.stateBefore, before); assert.deepEqual(detail.run?.stateAfter, after); assert.deepEqual(detail.run?.turn, turn);
  assert.equal(detail.event?.body.text, 'historical source'); assert.equal(detail.message?.id, messageId); assert.equal(detail.message?.text, '收到');
  assert.equal(detail.relatedEntries.some(entry => entry.id === 'old-run:0'), true); assert.equal(detail.context, null);
  assert.equal(traceDetail(store, 'old-run:0').relatedEntries.some(entry => entry.id === 'world-old'), true);
  assert.deepEqual(traceDetail(store, 'old-run:2').action?.result, { output: 'actual full result' });
  assert.equal(traceDetail(store, 'world-old').run, null);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(), changes);
  assert.throws(() => traceDetail(store, 'missing'), (error: any) => error.code === 'TRACE_ENTRY_NOT_FOUND');
});

test('detail does not substitute present state for missing historical snapshots', async t => {
  const store = await fixture(t);
  const event = store.enqueue('narration', {}, 'narration', 1000).eventId;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose,decision) VALUES ('narration-run',?,1,1000,'completed','narrator',?)").run(event, JSON.stringify({ summary: '天气' }));
  store.set('state', { secretCurrentState: true }); store.set('narrative_continuity', 'current continuity');
  appendNovel(store, draft('narrator:narration-run:0', 'world', { sourceEventId: event }));
  const detail = traceDetail(store, 'narrator:narration-run:0');
  assert.equal(detail.run?.purpose, 'narrator');
  assert.equal(detail.run?.stateBefore, null); assert.equal(detail.run?.stateAfter, null); assert.equal(detail.run?.turn, null); assert.equal(detail.context, null);
  assert.ok(!JSON.stringify(detail).includes('secretCurrentState')); assert.ok(!JSON.stringify(detail).includes('current continuity'));
});

test('trace query and entry validation reject malformed unbounded requests', () => {
  for (const query of [{ view: 'bad' }, { lane: 'bad' }, { q: 'x'.repeat(201) }, { q: '\0' }, { q: 1 }, { limit: 0 }, { limit: 101 }, { limit: 1.1 }, { before: 0 }, { before: 1.1 }, { before: Number.MAX_SAFE_INTEGER + 1 }, { method: 'send' }]) assert.throws(() => traceQuery(query));
  for (const id of ['', ' ', null, 1, 'x'.repeat(241), 'invalid\nentry']) assert.throws(() => traceEntryId(id));
  assert.equal(traceEntryId('narrator:old-run:0'), 'narrator:old-run:0');
});

test('trace keeps real pending and failed event status and the complete bounded retry history', async t => {
  const store = await fixture(t);
  const event = store.enqueue('user_message', { text: '你好' }, 'retry-event', 1000).eventId;
  appendNovel(store, draft(`user:${event}`, 'user_message', { sourceEventId: event, author: 'user' }));
  assert.equal(tracePage(store).items[0].sourceEventStatus, 'pending');
  store.db.prepare("UPDATE events SET status='failed',error='provider timeout' WHERE id=?").run(event);
  for (let n = 0; n < 205; n++) store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,error) VALUES (?,?,1,?,'failed','provider timeout')").run(`attempt-${n}`, event, 1000 + n);
  const page = tracePage(store); assert.equal(page.items[0].sourceEventStatus, 'failed'); assert.equal(page.items[0].error, 'provider timeout');
  const detail = traceDetail(store, page.items[0].id);
  assert.equal(detail.runsCount, 205); assert.equal(detail.runs.length, 200); assert.equal(detail.runsTruncated, true);
  assert.equal(detail.runs[0]?.id, 'attempt-5'); assert.equal(detail.runs.at(-1)?.id, 'attempt-204');
  assert.equal(detail.run?.id, 'attempt-204'); assert.equal(detail.run?.stateAfter, null);
});

test('timeline includes complete lightweight history, global lane counts and matching bounds', async t => {
  const store = await fixture(t);
  appendNovel(store, draft('early-user', 'user_message', { at: 1000, text: '搜索早期用户' }));
  appendNovel(store, draft('early-delivery', 'delivery', { at: 1001 }));
  appendNovel(store, draft('early-speech', 'speech', { at: 1002 }));
  store.transaction(() => {
    for (let n = 0; n < 1205; n++) appendNovel(store, draft(`later-${n}`, n % 2 ? 'psychology' : 'world', { at: 2000 + n, text: 'PRIVATE_BODY_MUST_NOT_LEAK', details: { debug: 'PRIVATE_DETAILS_MUST_NOT_LEAK' } }));
  });
  const changes = store.db.prepare('SELECT total_changes() AS n').get();
  const all = traceTimeline(store);
  assert.equal(all.items.length, 1208); assert.equal(all.matchedCount, 1208); assert.equal(all.total, 1208);
  assert.deepEqual(all.bounds, { startAt: 1000, endAt: 3204, firstSeq: 1, lastSeq: 1208 });
  assert.equal(all.counts.user, 1); assert.equal(all.counts.speech, 2);
  assert.deepEqual(all.items.slice(0, 3).map(span => span.lane), ['user', 'speech', 'speech']);
  assert.ok(!JSON.stringify(all).includes('PRIVATE_BODY_MUST_NOT_LEAK')); assert.ok(!JSON.stringify(all).includes('PRIVATE_DETAILS_MUST_NOT_LEAK'));
  const users = traceTimeline(store, { view: 'user', q: '搜索早期' });
  assert.equal(users.items[0].id, 'early-user'); assert.equal(users.matchedCount, 1); assert.equal(users.total, 1208);
  assert.deepEqual(users.bounds, { startAt: 1000, endAt: 1000, firstSeq: 1, lastSeq: 1 });
  const speech = traceTimeline(store, { view: 'character', lane: 'speech' });
  assert.deepEqual(speech.items.map(span => span.id), ['early-delivery', 'early-speech']);
  const bySource = traceTimeline(store, { q: 'event-early-user' }); assert.equal(bySource.items[0].id, 'early-user');
  const empty = traceTimeline(store, { view: 'user', lane: 'speech' });
  assert.equal(empty.matchedCount, 0); assert.deepEqual(empty.bounds, { startAt: null, endAt: null, firstSeq: null, lastSeq: null });
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(), changes);
});

test('timeline durations use exact model or tool lifecycle records and leave unknown intervals empty', async t => {
  const store = await fixture(t);
  const event = store.enqueue('user_message', { text: 'input' }, 'duration-input', 1000).eventId;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status) VALUES ('role-duration',?,1,1100,1500,'completed')").run(event);
  appendNovel(store, draft('user-duration', 'user_message', { sourceEventId: event, at: 1000 }));
  appendNovel(store, draft('role-duration:0', 'psychology', { sourceEventId: event, at: 1500 }));
  appendNovel(store, draft('role-duration:1', 'speech', { sourceEventId: event, at: 1500 }));
  store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,created_at,finished_at,status) VALUES ('tool-duration',?,'read_note','{}',1510,1800,'succeeded')").run(event);
  appendNovel(store, draft('role-duration:2', 'tool_request', { sourceEventId: event, at: 1500, details: { actionId: 'tool-duration' } }));
  const resultEvent = store.enqueue('tool_result', { actionId: 'tool-duration' }, 'duration-result', 1800).eventId;
  appendNovel(store, draft('tool-result:tool-duration', 'tool_result', { sourceEventId: resultEvent, at: 1800 }));
  const narratorEvent = store.enqueue('narration', {}, 'duration-narrator', 500).eventId;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES ('narrator-duration',?,1,500,800,'completed','narrator')").run(narratorEvent);
  appendNovel(store, draft('narrator:narrator-duration:0', 'world', { sourceEventId: narratorEvent, at: 800 }));
  const perceptionEvent = store.enqueue('perception', {}, 'duration-perception', 800).eventId;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES ('perception-duration',?,1,800,950,'completed','perception')").run(perceptionEvent);
  appendNovel(store, draft('perception:perception-duration:0', 'perception', { sourceEventId: perceptionEvent, at: 950 }));
  store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,created_at,status) VALUES ('tool-open',?,'read_note','{}',1900,'running')").run(event);
  appendNovel(store, draft('tool-open-entry', 'tool_request', { sourceEventId: event, at: 1900, details: { actionId: 'tool-open' } }));
  appendNovel(store, draft('unknown-entry', 'world', { at: 2000 }));
  const timeline = traceTimeline(store), byId = new Map(timeline.items.map(span => [span.id, span]));
  const user = byId.get('user-duration')!;
  assert.equal(user.startAt, 1000); assert.equal(user.endAt, 1000); assert.equal(user.durationMs, null); assert.equal(user.durationSource, null); assert.equal(user.runId, null);
  const model = byId.get('role-duration:0')!;
  assert.equal(model.startAt, 1100); assert.equal(model.endAt, 1500); assert.equal(model.durationMs, 400); assert.equal(model.durationSource, 'model'); assert.equal(model.runId, 'role-duration');
  assert.equal(byId.get('role-duration:1')!.durationMs, 400, 'same-turn outputs refer to one measured run');
  assert.equal(byId.get('narrator:narrator-duration:0')!.durationMs, 300);
  assert.equal(byId.get('perception:perception-duration:0')!.durationMs, 150);
  for (const id of ['role-duration:2', 'tool-result:tool-duration']) {
    const tool = byId.get(id)!;
    assert.equal(tool.durationSource, 'tool_lifecycle'); assert.equal(tool.startAt, 1510); assert.equal(tool.endAt, 1800); assert.equal(tool.durationMs, 290); assert.equal(tool.actionId, 'tool-duration'); assert.equal(tool.status, 'succeeded');
  }
  const open = byId.get('tool-open-entry')!;
  assert.equal(open.endAt, null); assert.equal(open.durationMs, null); assert.equal(open.status, 'running');
  const unknown = byId.get('unknown-entry')!;
  assert.equal(unknown.startAt, 2000); assert.equal(unknown.endAt, 2000); assert.equal(unknown.durationMs, null); assert.equal(unknown.durationSource, null);
  assert.equal(timeline.bounds.startAt, 500); assert.equal(timeline.bounds.endAt, 2000);
});

test('complete timeline rejects pagination and unbounded or invalid filter parameters', () => {
  for (const query of [{ limit: 100 }, { before: 100 }, { view: 'bad' }, { lane: 'bad' }, { q: 'x'.repeat(201) }, { q: '\0' }, { extra: true }]) assert.throws(() => traceTimelineQuery(query));
  assert.deepEqual(traceTimelineQuery({ id: 'linche', view: 'character', lane: 'speech', q: '  回来  ' }), { view: 'character', lane: 'speech', q: '回来' });
});
