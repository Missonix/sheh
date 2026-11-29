import test from 'node:test';
import assert from 'node:assert/strict';
import { traceLaneRows } from '../public/admin/timeline.js';

test('all trace keeps early conversation lanes when the latest page only contains life events', () => {
  const trace = {
    preset: 'all', lane: '', query: '',
    items: Array.from({ length: 100 }, (_, i) => ({ id: `life-${i}`, kind: 'world', lane: 'narrative' })),
    page: { counts: { narrative: 100, user: 10, speech: 21, perception: 0, psychology: 0, action: 0, tool: 0, system: 0 } },
  };
  const rows = traceLaneRows(trace);
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.find(row => row.lane === 'user'), { lane: 'user', label: '用户输入', total: 10, loaded: 0 });
  assert.deepEqual(rows.find(row => row.lane === 'speech'), { lane: 'speech', label: '角色语言', total: 21, loaded: 0 });

  const loaded = traceLaneRows({ ...trace, items: [
    { kind: 'user_message' }, { kind: 'delivery' }, { kind: 'speech' }, ...trace.items,
  ] });
  assert.deepEqual(loaded.map(row => row.lane), rows.map(row => row.lane), 'loading history must not add or reorder lanes');
  assert.equal(loaded.find(row => row.lane === 'user')?.loaded, 1);
  assert.equal(loaded.find(row => row.lane === 'speech')?.loaded, 2, 'both migrated replies and live speech belong to character language');
});

test('empty searches and lane filters retain the selected view categories', () => {
  const trace = { preset: 'all', lane: 'speech', query: 'unmatched', items: [], page: { counts: { user: 10, speech: 21 } } };
  const rows = traceLaneRows(trace);
  assert.equal(rows.length, 8);
  assert.equal(rows.find(row => row.lane === 'user')?.total, 10);
  assert.equal(rows.find(row => row.lane === 'speech')?.loaded, 0);
  assert.deepEqual(traceLaneRows({ ...trace, preset: 'character' }).map(row => row.lane), ['perception', 'psychology', 'speech', 'action', 'tool']);
  assert.deepEqual(traceLaneRows({ ...trace, preset: 'conversation' }).map(row => row.lane), ['user', 'speech']);
  assert.equal(traceLaneRows({ ...trace, page: null }).find(row => row.lane === 'user')?.total, null, 'pending counts must not claim zero history');
});
