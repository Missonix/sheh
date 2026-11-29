import type { NovelEntry } from './narrative-types.ts';
import type { Message } from './types.ts';
import type { ContextBudgetSnapshot } from './context-budget.ts';
export interface WorkingMemoryItem {
  id:string;kind:'raw'|'brief';category:string;version:number;hash:string;sourceIds:string[];
  sourceDigests:Record<string,string>;fromAt:number;throughAt:number;acquiredAt:number;
  text:string;bytes:number;entry?:NovelEntry;
}
export interface WorkingMemoryCapture {
  id:string;instanceId:string;createdAt:number;workspaceRevision:number;
  cutoff:{context:number;narrative:number;life:number};
  items:WorkingMemoryItem[];sourceDigests:Record<string,string>;
  beforeBytes:number;
  budgetSnapshot?:ContextBudgetSnapshot;beforeTokens?:number;
}
export interface WorkingMemoryCommit {
  committed:boolean;reason?:string;beforeBytes:number;afterBytes:number;releasedBytes:number;briefId?:string;revision:number;
  beforeTokens?:number;afterTokens?:number;releasedTokens?:number;
}
export interface WorkingMemorySection {
  id:string;label:string;bytes:number;estimatedTokens:number;percentOfUsed:number;items:number;text?:string;
  tokens:number;selectedTokens:number;percentOfWindow:number;
}
export interface WorkingMemoryOverview {
  available:boolean;initialized:boolean;version:number;revision:number;updatedAt:number|null;
  budgetBytes:number;capacityBytes:number;usedBytes:number;remainingBytes:number;freeBytes:number;
  overflowBytes:number;protectedBytes:number;usedPercent:number;estimatedTokens:number;
  accountingVersion:2;byteCapacityDeprecated:true;budgetSnapshot:ContextBudgetSnapshot;
  windowTokens:number;capacityTokens:number;usedTokens:number;freeTokens:number;overflowTokens:number;
  protectedTokens:number;selectedTokens:number;materialUsedPercent:number;
  reservedTokens:{protocol:number;output:number;safety:number;total:number};
  attention:{selectedAt:number|null;containerRevision:number|null;selectedTokens:number;attentionBudgetTokens:number|null;requiredOverflowTokens:number;basis:'last_assembly'};
  sections:WorkingMemorySection[];items?:WorkingMemoryItem[];
  pressure:{level:'normal'|'organizing'|'high';since:number|null;message:string};
  maintenance:{status:'idle'|'requested'|'high_load'|'running'|'failed'|'pending'|'disabled';lastFreedBytes:number;lastFreedTokens:number;lastFinishedAt:number|null;requestedAt:number|null;error:string|null;nextAttemptAt:number|null;
    budget:{used:number;limit:null;lightUsed:number;lightLimit:null;resetsAt:null}};
  compaction:{requested:boolean;requestedAt:number|null;highSince:number|null;lastCompactedAt:number|null;lastReleasedBytes:number;status:'idle'|'requested'|'high_load';candidateCount:number;reasons:string[]};
  counts:{raw:number;brief:number;retired:number;inactive:number};modelContextWindow:number|null;
  migration:{at:number;seededItems:number;seededBytes:number;skippedHistorical:number;note:string}|null;
}
export interface WorkingMemoryProjection {
  revision:number;rawEntries:NovelEntry[];recentMessages:Message[];
  briefs:Array<{text:string;fromAt:number;throughAt:number;acquiredAt:number;sourceIds:string[]}>;
  sourceIds:string[];hiddenCount:number;omittedCount:number;omittedBytes:number;projectedBytes:number;
  selectedTokens:number;attentionBudgetTokens:number;requiredOverflowTokens:number;budgetSnapshot:ContextBudgetSnapshot;
  selection:Array<{itemId:string;sourceIds:string[];reason:'current'|'required'|'recent_dialogue'|'relevant'|'recent'|'summary';tokens:number}>;
}
export interface WorkingMemoryAttentionOptions {
  query?:string;attentionTokens?:number;currentSourceIds?:string[];excludeSourceIds?:string[];
}
