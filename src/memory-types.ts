/** Memory is a projection of character-visible evidence, never the omniscient ledger. */
import type { MemoryResearchSession } from './memory-research.ts';
import type { WorkingMemoryCapture } from './working-memory.ts';
export type MemoryLayer = 'recent' | 'long' | 'archive';
export type MemoryKind = 'user_fact' | 'impression' | 'experience' | 'self_knowledge' | 'procedure';
/** Derived at recall time; never rewrites the durable memory or its evidence. */
export interface MemoryTimeProjection {
  timezone: string; sourceDates: string[]; sourceTimes: string[]; organizedAt: string;
  status: 'anchored' | 'past_due_unknown' | 'needs_verification';
  references: Array<{ phrase: string; date?: string; sourceDates: string[] }>;
  note: string;
}
export interface MemoryItem {
  id: string; key: string; layer: MemoryLayer; kind: MemoryKind; content: string;
  reason: string; sourceIds: string[]; confidence: number;
  retention: 'ongoing' | 'dated' | 'stable'; validUntil: number | null;
  occurredAt: number; createdAt: number; updatedAt: number; revision: number;
  status: 'active' | 'superseded' | 'suppressed'; ownerSet: boolean;
  /** Core is an explicit attention allocation, not a claim of objective truth. */
  core?: boolean; topic?: string; recallCue?: string;
  temporal?: MemoryTimeProjection;
}
export interface MemoryEvidence {
  id: string; seq: number; at: number; kind: string; text: string;
  /** Original message/scene time and actual acquisition are separate boundaries. */
  acquiredAt?: number;
  /** Direct legacy/source-ID lookup only; aliases are never a second indexed experience. */
  aliasOf?: string;
  sourceEventId: string; sourceIds: string[];
  truncated?: boolean; originalChars?: number;
  offset?: number; nextOffset?: number; excerpt?: boolean; role?: 'target' | 'before' | 'after';
}
export interface MemoryChange {
  operation: 'upsert' | 'archive' | 'supersede';
  key: string; reason: string;
  layer?: MemoryLayer; kind?: MemoryKind; content?: string; sourceIds: string[];
  confidence?: number; retention?: MemoryItem['retention']; validUntil?: number | null;
  core?: boolean; topic?: string; recallCue?: string;
}
export interface MemoryConsolidationContext {
  instanceId: string; now: number; fromSeq: number; throughSeq: number;
  /** Workspace compression is separate from both durable-memory cursors. */
  kind?: 'workspace';
  /** Host-selected repair hint; raw error text is never supplied as instructions. */
  retryAdvice?: 'select_supporting_sources';
  workspace?: WorkingMemoryCapture;
  /** Missing on pre-sleep-engine jobs means the original deep consolidation tier. */
  tier?: 'light' | 'deep';
  revision: number; cutoff: number;
  persona: { name: string; personality: string[]; values: string[]; desires: string[]; timezone?: string };
  /** Current self-understanding is context, never independent evidence for a new memory. */
  cognition?: { revision:string; resident:Array<{id:string;summary:string}>; related:Array<{id:string;summary:string}>; omitted:number };
  evidence: MemoryEvidence[]; memories: MemoryItem[];
  /** Original, visible historical sources used to verify existing memories; not new batch work. */
  sourceEvidence?: MemoryEvidence[];
  /** Derived associations only; these are not new facts or additional source evidence. */
  semanticHints?: Array<{sourceId:string;memoryKey:string;relation:string;sourceIds:string[]}>;
  /** Sources arriving after this snapshot cannot join an in-flight research task. */
  evidenceCeiling?: number;
  /** Honest context omissions; evidence fragments carry their own original offsets. */
  budget?: {
    maxContextBytes: number; maxEvidenceBytes: number; maxMemoriesBytes: number; maxSourceEvidenceBytes: number;
    omitted: { batchEvidence: number; memories: number; historicalSources: number; personaEntries: number };
    personaNameTruncated: boolean;
  };
}
export interface MemoryConsolidationPolicy { enabled?: boolean; minEvents?: number; maxWaitMinutes?: number }
export interface MemoryConsolidationDecision {
  summary: string; changes: MemoryChange[];
  /** Only workspace jobs accept this; they must return no durable-memory changes. */
  workspaceSummary?: string;
}
export interface MemoryConsolidationResult {
  decision: MemoryConsolidationDecision;
  usage?: { inputTokens?: number; outputTokens?: number; model?: string };
}
export interface MemoryProvider {
  supportsMemoryResearch?: boolean;
  /** Offline fixtures may explicitly decline lossy compression. */
  supportsWorkspaceCompaction?: boolean;
  consolidateMemory(context: MemoryConsolidationContext, research?: MemoryResearchSession): Promise<MemoryConsolidationResult>;
  reviewMemory?(context: MemoryConsolidationContext, decision: MemoryConsolidationDecision): Promise<MemoryConsolidationResult>;
}
export interface MemoryTopic {
  topic: string; count: number; coreCount: number; keys: string[]; recallCues: string[]; sourceIds: string[];
  temporalNotes?: string[];
}
export interface MemoryCatalog {
  revision: number; core: MemoryItem[]; topics: MemoryTopic[];
  counts: { visible: number; coreCandidates: number; coreLoaded: number; topicCount: number };
  omitted: { core: number; topics: number };
  budget: { coreMaxItems: number; coreMaxBytes: number; coreBytes: number };
}
export interface MemoryDiagnostic {
  code: 'duplicate_content' | 'ongoing_past_deadline' | 'ongoing_needs_review' | 'unavailable_source' | 'invalid_core' | 'core_budget';
  severity: 'info' | 'warning'; keys: string[]; message: string; sourceIds?: string[];
}
export interface MemorySelection {
  revision: number; recent: MemoryItem[]; long: MemoryItem[];
  index: Array<{ key: string; content: string; sourceIds: string[]; temporal?: MemoryTimeProjection }>;
  core?: MemoryItem[]; topics?: MemoryTopic[];
  reasons?: Array<{ key: string; reason: 'core' | 'legacy_core' | 'owner' | 'ongoing' | 'recent' | 'related' | 'semantic_related'; score?: number }>;
  omitted?: { core: number; recent: number; long: number; topics: number; index: number };
}
