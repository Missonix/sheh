export type ReflectionScope = 'brief' | 'normal' | 'extended';
/** Soft character counts, not hidden reasoning tokens or a minimum output quota. */
export const REFLECTION_TARGETS: Record<ReflectionScope, number> = { brief: 120, normal: 360, extended: 1200 };
export interface ConversationDecision {
  next: 'continue' | 'wait_user' | 'wait_event' | 'finish';
  focus?: string;
  openPoints?: string[];
  draft?: string;
  reflectionScope?: ReflectionScope;
  revisitAfterSeconds?: number;
  /** 'tool' binds to the action created atomically by this turn; world waits for a new observation. */
  waitingFor?: 'tool' | 'world';
}
export interface ConversationEpisode {
  id: string; revision: number; rootEventId: string; status: ConversationDecision['next'] | 'interrupted' | 'deferred' | 'cleared';
  focus: string; openPoints: string[]; draft: string; reflectionScope: ReflectionScope;
  step: number; automaticSteps: number; inboundRevision: number;
  createdAt: number; updatedAt: number; nextAt: number | null;
  waitingFor?: 'tool' | 'world'; waitingActionId?: string;
  /** Host-only causal boundary. Never copied to character-visible prose. */
  worldWait?: WorldWait;
}
export interface WorldWait {
  sourceRunId: string;
  startedAt: number;
  /** Only actual attempts or NPC speech committed by this same role turn. */
  anchors: string[];
  /** A sequence boundary distinguishes new feedback even within one millisecond. */
  afterSeq: number;
}
/** Ownership of the ordinary inner-thought timer, not an alarm or a body clock. */
export interface NextWakeOrigin {
  runId: string;
  episodeId?: string;
  episodeRevision?: number;
}
export interface ConversationContext {
  enabled: true; inboundRevision: number; episode: ConversationEpisode | null;
  preferredScope: ReflectionScope; maxAutomaticSteps: number;
  /** Later inputs are only interruption notices; each keeps its own processing receipt. */
  newerInputs: Array<{eventId: string; at: number; text: string}>;
  newerInputCount: number;
}
