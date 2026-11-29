import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutTimeline, zoomDomain, panDomain, intersectingSpans } from '../public/admin/timeline-layout.js';

function span(id: string, startAt: number, endAt: number | null, extra = {}) {
  return { id, seq: Number(id.replace(/\D/g, '')) || 0, lane: 'psychology', kind: 'psychology', at: startAt, startAt, endAt, durationMs: endAt === null ? null : endAt - startAt, durationSource: endAt === null ? 'unknown' : 'model_run', runId: `run-${id}`, actionId: null, status: 'completed', ...extra };
}
const coordinates = (items: any[]) => items.map(({ id, start, end }) => ({ id, start, end }));

test('sequence layout preserves record order and metadata without mutating its input', () => {
  const input = [span('2', 900, 1000), span('1', 100, null)];
  const original = structuredClone(input);
  const value = layoutTimeline(input);
  assert.deepEqual(coordinates(value.spans), [{ id: '2', start: 0, end: 1 }, { id: '1', start: 1, end: 2 }]);
  assert.deepEqual(value.bounds, { start: 0, end: 2 });
  assert.equal(value.effectiveMode, 'sequence');
  assert.equal(value.isFallback, false);
  assert.equal(value.spans[0].runId, 'run-2');
  assert.deepEqual(input, original);
});

test('duration layout compresses idle gaps using the union of overlapping measured calls', () => {
  const input = [
    span('1', 1000, 1100, { runId: 'shared' }),
    span('2', 1000, 1100, { runId: 'shared', lane: 'speech' }),
    span('3', 1050, 1200, { lane: 'tool' }),
    span('4', 1500, 1600),
  ];
  const value = layoutTimeline(input, 'duration');
  assert.deepEqual(coordinates(value.spans), [
    { id: '1', start: 0, end: 100 }, { id: '2', start: 0, end: 100 },
    { id: '3', start: 50, end: 200 }, { id: '4', start: 200, end: 300 },
  ]);
  assert.deepEqual(value.bounds, { start: 0, end: 300 });
  assert.equal(value.effectiveMode, 'duration');
  assert.equal(value.isFallback, false);
  assert.equal(value.spans[0].durationMs, 100);
});

test('point events remain points before, inside, between and after measured activity', () => {
  const input = [span('1', 100, 200), span('2', 400, 500), span('3', 50, null), span('4', 150, null), span('5', 350, null), span('6', 700, null)];
  const value = layoutTimeline(input, 'duration');
  assert.deepEqual(coordinates(value.spans).slice(2), [
    { id: '3', start: 0, end: 0 }, { id: '4', start: 50, end: 50 },
    { id: '5', start: 100, end: 100 }, { id: '6', start: 200, end: 200 },
  ]);
  assert.deepEqual(value.bounds, { start: 0, end: 200 });
});

test('includeIdle preserves real timestamps, gaps and point-event boundaries', () => {
  const value = layoutTimeline([span('1', 100, 200), span('2', 400, 500), span('3', 50, null), span('4', 700, null)], 'duration', true);
  assert.deepEqual(coordinates(value.spans), [
    { id: '1', start: 100, end: 200 }, { id: '2', start: 400, end: 500 },
    { id: '3', start: 50, end: 50 }, { id: '4', start: 700, end: 700 },
  ]);
  assert.deepEqual(value.bounds, { start: 50, end: 700 });
});

test('duration falls back explicitly for points only, missing time, and no records', () => {
  for (const includeIdle of [false, true]) {
    const value = layoutTimeline([span('1', 100, null), span('2', 1000, null)], 'duration', includeIdle);
    assert.equal(value.effectiveMode, 'sequence');
    assert.equal(value.isFallback, true);
    assert.equal(value.fallbackReason, 'no_measured_duration');
    assert.deepEqual(value.bounds, { start: 0, end: 2 });
  }
  const missing = layoutTimeline([span('1', 100, 200), { id: '2', at: null, startAt: null, endAt: null }], 'duration');
  assert.equal(missing.fallbackReason, 'missing_timestamps');
  assert.deepEqual(layoutTimeline([], 'duration').bounds, { start: 0, end: 0 });
});

test('unknown, zero and invalid negative durations never create invented span lengths', () => {
  const value = layoutTimeline([span('1', 0, 100), span('2', 20, null, { durationMs: 500 }), span('3', 40, 40), span('4', 60, 50), span('5', 70, null, { startAt: null })], 'duration');
  assert.deepEqual(coordinates(value.spans).slice(1), [
    { id: '2', start: 20, end: 20 }, { id: '3', start: 40, end: 40 },
    { id: '4', start: 60, end: 60 }, { id: '5', start: 70, end: 70 },
  ]);
});

test('zoom preserves pointer anchor and bounds while using the DSH wheel factor', () => {
  const full = { start: 0, end: 100 };
  const domain = { start: 20, end: 60 };
  assert.deepEqual(zoomDomain(domain, full, 0.5, 0.25), { start: 25, end: 45 });
  const factor = Math.exp(-100 * 0.0015);
  const zoomed = zoomDomain(domain, full, factor, 0.25)!;
  assert.ok(Math.abs(zoomed.start + (zoomed.end - zoomed.start) * 0.25 - 30) < 1e-10);
  assert.deepEqual(zoomDomain({ start: 0, end: 20 }, full, 2, 1), { start: 0, end: 40 });
  assert.deepEqual(zoomDomain({ start: 80, end: 100 }, full, 2, 0), { start: 60, end: 100 });
  assert.equal(zoomDomain(domain, full, 10), null);
});

test('zoom supports configurable minimum spans for sequence and millisecond duration', () => {
  assert.deepEqual(zoomDomain(null, { start: 0, end: 100 }, 0.0001, 0.5), { start: 48, end: 52 });
  assert.deepEqual(zoomDomain(null, { start: 1000, end: 2000 }, 0.0001, 0.5, 20), { start: 1490, end: 1510 });
  assert.equal(zoomDomain(null, { start: 0, end: 3 }, 0.1, 0.5, 4), null);
  assert.deepEqual(zoomDomain(null, { start: 0, end: 100 }, 0.5, -2), { start: 0, end: 50 });
  assert.deepEqual(zoomDomain(null, { start: 0, end: 100 }, 0.5, 2), { start: 50, end: 100 });
});

test('panning clamps at each boundary and null remains the full domain', () => {
  const full = { start: 0, end: 100 };
  assert.deepEqual(panDomain({ start: 20, end: 40 }, full, 10), { start: 30, end: 50 });
  assert.deepEqual(panDomain({ start: 20, end: 40 }, full, -99), { start: 0, end: 20 });
  assert.deepEqual(panDomain({ start: 20, end: 40 }, full, 999), { start: 80, end: 100 });
  assert.equal(panDomain(null, full, 99), null);
  assert.equal(panDomain({ start: -50, end: 150 }, full, 99), null);
});

test('invalid viewport operations stay finite and do not produce unusable domains', () => {
  const full = { start: 0, end: 100 }, domain = { start: 20, end: 40 };
  for (const factor of [0, -1, NaN, Infinity]) assert.deepEqual(zoomDomain(domain, full, factor), domain);
  assert.deepEqual(panDomain(domain, full, NaN), domain);
  assert.equal(zoomDomain(domain, { start: 0, end: 0 }, 0.5), null);
  assert.equal(panDomain(domain, { start: NaN, end: 100 }, 10), null);
  assert.deepEqual(panDomain({ start: -10, end: 10 }, full, 0), { start: 0, end: 20 });
});

test('span intersections include points at both boundaries and preserve record ordering', () => {
  const spans = [
    { id: 'early', start: 0, end: 9 }, { id: 'left-point', start: 10, end: 10 },
    { id: 'overlap', start: 5, end: 15 }, { id: 'right-point', start: 20, end: 20 },
    { id: 'late', start: 21, end: 30 },
  ];
  assert.deepEqual(intersectingSpans(spans, { start: 10, end: 20 }).map(item => item.id), ['left-point', 'overlap', 'right-point']);
  assert.deepEqual(intersectingSpans(spans, { start: 20, end: 10 }).map(item => item.id), ['left-point', 'overlap', 'right-point']);
  assert.deepEqual(intersectingSpans(spans, { start: 10, end: 10 }).map(item => item.id), ['left-point', 'overlap']);
  assert.deepEqual(intersectingSpans(spans, null), spans);
  assert.deepEqual(intersectingSpans(spans, { start: NaN, end: 10 }), []);
});
