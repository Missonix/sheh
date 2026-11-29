/**
 * Pure timeline geometry. Domains are {start,end}; null means the whole domain.
 * Sequence coordinates count records. Duration coordinates are milliseconds.
 */
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function sequenceLayout(items, fallbackReason) {
  return {
    spans: items.map((item, index) => ({ ...item, start: index, end: index + 1 })),
    bounds: { start: 0, end: items.length },
    effectiveMode: 'sequence',
    isFallback: Boolean(fallbackReason),
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

/**
 * Compressing idle time takes the union of measured activity intervals first.
 * Thus several outputs of one model call occupy the same time, rather than
 * charging that call once per record. Unknown end times remain zero-width points.
 */
export function layoutTimeline(items, mode = 'sequence', includeIdle = false) {
  const entries = Array.isArray(items) ? items : [];
  if (mode !== 'duration') return sequenceLayout(entries);
  const spans = entries.map(item => {
    const start = finite(item.startAt) ? item.startAt : finite(item.at) ? item.at : null;
    const end = start !== null && finite(item.endAt) && item.endAt > start ? item.endAt : start;
    return { ...item, start, end };
  });
  // There is no honest duration coordinate for a record with no timestamp.
  if (spans.some(span => span.start === null)) return sequenceLayout(entries, 'missing_timestamps');
  const active = spans.filter(span => span.end > span.start).sort((a, b) => a.start - b.start || a.end - b.end);
  if (!active.length) return sequenceLayout(entries, 'no_measured_duration');
  if (includeIdle) {
    let start = Infinity, end = -Infinity;
    for (const span of spans) { start = Math.min(start, span.start); end = Math.max(end, span.end); }
    return { spans, bounds: { start, end }, effectiveMode: 'duration', isFallback: false };
  }
  const intervals = [];
  for (const span of active) {
    const previous = intervals.at(-1);
    if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
    else intervals.push({ start: span.start, end: span.end, offset: 0 });
  }
  let total = 0;
  for (const interval of intervals) { interval.offset = total; total += interval.end - interval.start; }
  const project = at => {
    let left = 0, right = intervals.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (intervals[middle].start <= at) left = middle + 1;
      else right = middle;
    }
    if (left === 0) return 0;
    const interval = intervals[left - 1];
    return interval.offset + clamp(at - interval.start, 0, interval.end - interval.start);
  };
  return {
    spans: spans.map(span => ({ ...span, start: project(span.start), end: project(span.end) })),
    bounds: { start: 0, end: total },
    effectiveMode: 'duration',
    isFallback: false,
  };
}

function validDomain(domain) {
  return domain && finite(domain.start) && finite(domain.end) && domain.end > domain.start;
}

function boundedDomain(domain, full) {
  const width = full.end - full.start;
  if (!validDomain(domain) || domain.end - domain.start >= width) return { ...full };
  const size = domain.end - domain.start;
  const start = clamp(domain.start, full.start, full.end - size);
  return { start, end: start + size };
}

function allOrDomain(domain, full) {
  return domain.start <= full.start && domain.end >= full.end ? null : domain;
}

/** Frame the latest records without discarding the complete-history geometry. */
export function recentDomain(layout, count = 500, frozenIds) {
  if (layout.spans.length <= count) return null;
  const ids = frozenIds && new Set(frozenIds);
  const recent = ids ? layout.spans.filter(span => ids.has(span.id)) : layout.spans.slice(-count);
  if (!recent.length) return null;
  const start = Math.min(...recent.map(span => span.start));
  const end = Math.max(...recent.map(span => span.end));
  const minimum = layout.effectiveMode === 'duration' ? 20 : 1;
  return allOrDomain(boundedDomain({ start, end: Math.max(end, start + minimum) }, layout.bounds), layout.bounds);
}

/** Drawing excludes adjacent intervals touching an edge; range selection remains inclusive. */
export function visibleTimelineSpans(layout, domain, recentCount) {
  const spans = recentCount ? layout.spans.slice(-recentCount) : layout.spans;
  return intersectingSpans(spans, domain).filter(span => !domain || (span.start === span.end
    ? span.start >= domain.start && span.start <= domain.end
    : span.end > domain.start && span.start < domain.end));
}

/**
 * factor < 1 zooms in, > 1 zooms out. anchorFraction is measured within the
 * current viewport, so the same data position stays under the pointer unless
 * a full-domain edge prevents it. Use minSpan=4 for sequence, 20 for duration.
 * Wheel callers can use factor=Math.exp(event.deltaY * 0.0015).
 */
export function zoomDomain(domain, full, factor, anchorFraction = 0.5, minSpan = 4) {
  if (!validDomain(full)) return null;
  const current = boundedDomain(domain, full);
  if (!finite(factor) || factor <= 0) return allOrDomain(current, full);
  const fullWidth = full.end - full.start;
  const width = current.end - current.start;
  const minimum = finite(minSpan) && minSpan > 0 ? Math.min(minSpan, fullWidth) : 0;
  const targetWidth = clamp(width * factor, minimum, fullWidth);
  if (targetWidth >= fullWidth) return null;
  const fraction = finite(anchorFraction) ? clamp(anchorFraction, 0, 1) : 0.5;
  const anchor = current.start + width * fraction;
  const start = clamp(anchor - targetWidth * fraction, full.start, full.end - targetWidth);
  return allOrDomain({ start, end: start + targetWidth }, full);
}

/** Move by delta coordinate units. Positive delta moves toward later records. */
export function panDomain(domain, full, delta) {
  if (!validDomain(full)) return null;
  const current = boundedDomain(domain, full);
  const width = current.end - current.start;
  if (width >= full.end - full.start) return null;
  const start = clamp(current.start + (finite(delta) ? delta : 0), full.start, full.end - width);
  return allOrDomain({ start, end: start + width }, full);
}

/** Inclusive intersections retain point events exactly on either edge. */
export function intersectingSpans(spans, range) {
  const entries = Array.isArray(spans) ? spans : [];
  if (range === null || range === undefined) return entries.slice();
  if (!finite(range.start) || !finite(range.end)) return [];
  const start = Math.min(range.start, range.end), end = Math.max(range.start, range.end);
  return entries.filter(span => finite(span.start) && finite(span.end) && span.start <= end && span.end >= start);
}
