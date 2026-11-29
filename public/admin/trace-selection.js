/** Keep one return location while inspecting or switching between records. */
export function rememberTraceSelection(trace, scrollTop = trace.scrollTop) {
  if (trace.selectionOrigin) return;
  trace.selectionOrigin = {
    items: [...trace.items], page: trace.page, windowBefore: trace.windowBefore,
    scrollTop, follow: trace.follow, mode: trace.mode,
    timeline: {
      viewport: trace.timeline.viewport && { ...trace.timeline.viewport },
      range: trace.timeline.range && { ...trace.timeline.range },
      focusIds: [...trace.timeline.focusIds], scale: trace.timeline.scale,
      includeIdle: trace.timeline.includeIdle, coordinates: trace.timeline.coordinates,
      scopeMode: trace.timeline.scopeMode,
      recentIds: trace.timeline.recentIds && [...trace.timeline.recentIds],
    },
  };
}

export function restoreTraceSelection(trace) {
  const origin = trace.selectionOrigin;
  trace.selectedId = null;
  trace.detail = null;
  trace.detailError = '';
  trace.detailLoading = false;
  trace.revealId = null;
  trace.navigationVersion = (trace.navigationVersion || 0) + 1;
  trace.selectionOrigin = null;
  if (!origin) return null;
  const { timeline, ...body } = origin;
  Object.assign(trace, body);
  Object.assign(trace.timeline, timeline);
  return origin.scrollTop;
}
