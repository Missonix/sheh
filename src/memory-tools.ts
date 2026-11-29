import type { Store } from './store.ts';
import type { ToolResult } from './tools.ts';
import { searchExperiencesPage, readExperiencePage } from './memory-evidence.ts';
import { localMemoryTime } from './memory-time.ts';

export const MEMORY_TOOLS = ['search_experiences', 'read_experience'] as const;
export function isMemoryTool(tool: string): boolean { return (MEMORY_TOOLS as readonly string[]).includes(tool); }

export function validateMemoryToolArgs(tool: string, value: Record<string, unknown>): Record<string, string> {
  if (!isMemoryTool(tool)) throw new Error('Unknown memory tool');
  const fields = tool === 'search_experiences' ? ['query', 'from', 'to', 'limit', 'cursor'] : ['id', 'offset', 'limit', 'before', 'after'];
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('Unknown memory tool argument');
  const required = tool === 'search_experiences' ? 'query' : 'id';
  const result: Record<string, string> = {};
  for (const key of Object.keys(value)) {
    const content = value[key];
    if (typeof content !== 'string' || !content.trim() || content.length > (key === 'query' ? 500 : key === 'cursor' ? 2048 : 240) || /[\x00-\x1f\x7f]/.test(content)) throw new Error(`Invalid memory argument ${key}`);
    result[key] = content.trim();
  }
  if (!result[required]) throw new Error(`Memory tool requires ${required}`);
  for (const key of ['from', 'to', 'limit', 'offset', 'before', 'after']) if (result[key] !== undefined && (!/^\d+$/.test(result[key]) || !Number.isSafeInteger(Number(result[key])))) throw new Error(`${key} requires an integer string`);
  const maxLimit = tool === 'search_experiences' ? 20 : 8000;
  if (result.limit && (Number(result.limit) < 1 || Number(result.limit) > maxLimit)) throw new Error(`Memory ${tool === 'search_experiences' ? 'search' : 'read'} limit must be 1–${maxLimit}`);
  for (const key of ['before', 'after']) if (result[key] && Number(result[key]) > 5) throw new Error(`${key} must be 0–5`);
  if (result.from && result.to && Number(result.from) > Number(result.to)) throw new Error('Memory time range is reversed');
  return result;
}

export function executeMemoryTool(store: Store, tool: string, args: Record<string, unknown>, now: number, currentUserEventId?: string): ToolResult {
  try {
    if (!isMemoryTool(tool)) throw new Error('Unknown memory tool');
    const clean = validateMemoryToolArgs(tool, args);
    let limit = Number(clean.limit ?? (tool === 'search_experiences' ? 8 : 8000));
    let before = Number(clean.before ?? 0), after = Number(clean.after ?? 0), budgetLimited = false;
    // Keep the whole tool receipt valid JSON inside the runtime's 32k evidence envelope.
    // Rebuilding a smaller search page preserves its actual continuation cursor.
    while (true) {
      const page = tool === 'search_experiences'
        ? searchExperiencesPage(store, clean.query, now, { limit, currentUserEventId, ...(clean.cursor ? { cursor: clean.cursor } : {}), ...(clean.from ? { from: Number(clean.from) } : {}), ...(clean.to ? { to: Number(clean.to) } : {}) })
        : readExperiencePage(store, clean.id, now, { currentUserEventId, offset: Number(clean.offset ?? 0), limit, before, after });
      const timezone=store.persona?.timezone??'UTC';
      const time_reference={timezone,recalledAt:localMemoryTime(now,timezone),sourceTimes:Object.fromEntries(page.entries.map(entry=>[entry.id,localMemoryTime(entry.at,timezone)])),note:'原文里的明天/今晚以各自sourceTimes为参照，不按本次检索时间起算。'};
      const output = { ...page, recalledAt: now, time_reference, evidence: '角色过去已知的经历；检索不是新事件，不重复计算原事件的情绪或关系影响。offset / nextOffset 是原文字符位置；hasMore 为真时可继续读取或搜索。', ...(budgetLimited ? { budgetLimited: true, budgetNote: '本次工具结果按上下文预算缩小；可用返回的游标或字符位置继续读取。前后文仅返回预算内的相邻条目。' } : {}), ...(page.entries.length ? {} : { note: '没有找到当前可读取的经历，不能据此补造事实。' }) };
      if (Buffer.byteLength(JSON.stringify(output)) <= 30_000) return { status: 'succeeded', output };
      budgetLimited = true;
      if (tool === 'search_experiences') {
        if (page.entries.length <= 1) throw new Error('Experience search result exceeds the tool context budget');
        limit = Math.max(1, Math.floor(page.entries.length / 2));
      } else if (before || after) {
        before = Math.floor(before / 2); after = Math.floor(after / 2);
      } else {
        if (limit === 1) throw new Error('Experience text exceeds the tool context budget');
        limit = Math.max(1, Math.floor(limit / 2));
      }
    }
  } catch (error) { const code = (error as Error & { code?: string }).code; return { status: 'failed', output: { error: (error as Error).message, ...(code ? { code } : {}) } }; }
}
