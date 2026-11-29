import test from 'node:test';
import assert from 'node:assert/strict';
import { rememberTraceSelection, restoreTraceSelection } from '../public/admin/trace-selection.js';

test('closing a historical marker restores the prior body window, scroll and timeline focus', () => {
  const originalItems = [{ id: 'recent', seq: 500 }];
  const trace: any = { items: originalItems, page: { total: 500 }, windowBefore: null, scrollTop: 900,
    follow: true, mode: 'list', selectedId: null,
    timeline: { viewport: { start: 20, end: 40 }, range: { start: 25, end: 30 }, focusIds: ['focused'], scale: 'duration', includeIdle: false, coordinates: 'duration:false', data: { matchedCount: 500 } } };
  rememberTraceSelection(trace, 920);
  trace.selectedId = 'old'; trace.items = [{ id: 'old', seq: 2 }]; trace.windowBefore = 28;
  trace.page = { total: 500 }; trace.follow = false; trace.scrollTop = 0;
  trace.timeline.viewport = null; trace.timeline.range = null; trace.timeline.focusIds = [];
  trace.detailLoading = true; trace.revealId = 'old';
  rememberTraceSelection(trace, 20); // Switching records must keep the first return location.
  trace.selectedId = 'another';
  trace.timeline.data = { matchedCount: 501 };
  assert.equal(restoreTraceSelection(trace), 920);
  assert.deepEqual(trace.items, originalItems);
  assert.equal(trace.windowBefore, null); assert.equal(trace.follow, true);
  assert.deepEqual(trace.timeline.viewport, { start: 20, end: 40 });
  assert.deepEqual(trace.timeline.range, { start: 25, end: 30 });
  assert.deepEqual(trace.timeline.focusIds, ['focused']);
  assert.equal(trace.timeline.data.matchedCount, 501, 'do not roll back the refreshed complete-history index');
  assert.equal(trace.selectedId, null); assert.equal(trace.revealId, null); assert.equal(trace.detailLoading, false);
  assert.equal(trace.selectionOrigin, null); assert.equal(trace.navigationVersion, 1);
});

test('closing without a return snapshot still cancels pending selection navigation', () => {
  const trace: any = { selectedId: 'old', detail: {}, revealId: 'old', navigationVersion: 3 };
  assert.equal(restoreTraceSelection(trace), null);
  assert.equal(trace.selectedId, null); assert.equal(trace.revealId, null); assert.equal(trace.navigationVersion, 4);
});
