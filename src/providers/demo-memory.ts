import type { MemoryConsolidationContext, MemoryConsolidationResult, MemoryProvider } from '../memory-types.ts';

/** Mechanism-only fixture: never presents template summaries as real memory reasoning. */
export class DemoMemoryProvider implements MemoryProvider {
  readonly supportsWorkspaceCompaction = false;
  async consolidateMemory(_context: MemoryConsolidationContext): Promise<MemoryConsolidationResult> {
    return { decision: { summary: '[确定性离线机制演示，非模型整理] 本批原始经历仍可检索；此夹具不推导新的永久记忆。', changes: [] },
      usage: { inputTokens: 0, outputTokens: 0, model: 'deterministic-demo-memory-fixture' } };
  }
}
