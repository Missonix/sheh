import type { NaturalEvidenceReference } from './subjective-evidence.ts';
import type { PhoneAttentionUpdate, PhoneAttentionContext } from './focus-state.ts';
import type { BehaviorChoice, PracticeUpdate, BehaviorContinuityContext, BehaviorReference } from './behavior-continuity.ts';
import type { Decision, DecisionContext, DecisionResult, Persona } from './types.ts';
import type { QqGroupContext, QqGroupDecision, QqGroupHistoryContext, QqGroupHistoryDecision } from './qq-group.ts';
import type { AttentionPlan } from './activity-attention.ts';
import type { NarrativeTimeContext, TemporalReference } from './narrative-time.ts';
import type { CharacterRestSnapshot, RestAction } from './sleep-state.ts';
import type { IntentionLink, IntentionChange, NarrativeIntentionContext } from './narrative-intentions.ts';
import type { JudgmentStep } from './jev.ts';
import type { ConversationContext, ConversationDecision, ReflectionScope } from './conversation-types.ts';
import type { NotificationEnvironment } from './message-awareness.ts';
import type { CognitionContext } from './cognition-types.ts';
import type { AffectUpdate } from './affect.ts';
import type { UnderstandingUpdate, understandingContext } from './understanding.ts';
import type { UnderstandingReviewPreparation, UnderstandingReviewResult } from './understanding-review.ts';
import type { RelationshipUpdate, RelationshipContext } from './relationship.ts';
import type { ThreadUpdate, experienceThreadsContext } from './experience-threads.ts';
import type { CommonGroundUpdate, commonGroundContext } from './common-ground.ts';
import type { PendingEmbodiedAction, NarrativeActionOutcome } from './action-outcomes.ts';

export type NovelKind = 'world' | 'npc_action' | 'npc_thought' | 'perception' | 'psychology' | 'speech' | 'embodied' | 'tool_request' | 'tool_result' | 'user_message' | 'delivery' | 'reminder' | 'dream' | 'migration';
/** IDs in knownBy are character, user, or stable NPC IDs. Never use omniscient prose as character input. */
export interface NovelEntry {
  seq: number; id: string; at: number; sourceEventId: string; author: 'narrator'|'perception'|'character'|'user'|'runtime';
  kind: NovelKind; text: string; actorId?: string; knownBy: string[]; sourceIds: string[]; details?: Record<string, unknown>;
}
export type NovelDraft = Omit<NovelEntry,'seq'|'id'> & { id: string };
export interface NarrativeNPC { id: string; name: string; description: string }
export interface NarrativeMind {
  focus: string; intentions: string[]; location: string; updatedAt: number;
  confirmedAt?: { focus?:number|null; intentions?:number|null; location?:number|null };
  drives: { curiosity: number; shareDesire: number; socialNeed: number };
}
export interface NarratorContext {
  instanceId: string; now: number; persona: Persona; sleeping: boolean; reason: string;
  chapters: NovelEntry[]; continuity: string; cast: NarrativeNPC[]; mind: NarrativeMind;
  previousError?: string;
  /** Host-only receipt for a manually requeued attempt whose event error was cleared. */
  previousOutputTruncated?: boolean;
  pendingActions?: PendingEmbodiedAction[];
  /** Host-selected attempts that require an explicit feedback decision this turn. */
  actionFocus?: string[];
  time?: NarrativeTimeContext;
  rest?: CharacterRestSnapshot;
  intentionContext?: NarrativeIntentionContext;
}
export interface NarrativeWitness { sourceId:string; sense:'sight'|'hearing'|'touch'|'smell'; quote:string; observation:string }
export interface NarratorDecision {
  summary: string; paragraphs: { witnessed?:NarrativeWitness[]; kind:'world'|'npc_action'|'npc_thought'; text:string; actorId?:string; knownBy:string[]; sourceIds:string[] }[];
  cast: NarrativeNPC[]; continuity: string; nextEventMinutes: number;
  actionOutcomes?: NarrativeActionOutcome[];
}
export interface PerceptionContext {
  instanceId: string; now: number; persona: Persona; sleeping: boolean;
  candidates: NovelEntry[]; cast: NarrativeNPC[]; mind: Pick<NarrativeMind,'focus'|'location'>;
  previousError?: string;
  time?: NarrativeTimeContext;
  rest?: CharacterRestSnapshot;
  candidateTiming?: Record<string,TemporalReference>;
  expiredCandidates?: Array<{id:string;timing:TemporalReference}>;
  intentionContext?: NarrativeIntentionContext;
}
export interface PerceptionDecision {
  summary: string; observations: { text: string; sourceIds: string[]; sense:'sight'|'hearing'|'touch'|'smell'|'taste'|'body' }[];
}
export interface CharacterContext extends DecisionContext {
  /** Confirmed private channel for this role, independent of what triggered the turn. */
  privateChatChannel?: 'qq';
  /** Host-supplied character configuration, never copied from conversation input. */
  operatorInstructions?: string;
  protocolRecovery?: boolean;
  pendingActions?:import('./action-outcomes.ts').CharacterPendingAction[];
  /** Host-only continuity from a successfully committed context, never prose. */
  activationPrevious?:import('./context-activation.ts').ContextActivationPlan['continuation'];
  episodeMemories?:Array<{key:string;text:string;receipt:import('./episode-memory.ts').EpisodeReceipt}>;
  /** Persistent, source-backed working memories; accounting never reaches the role. */
  workingMemory?: { requiredSourceIds?:string[]; revision:number; briefs:Array<{text:string;fromAt:number;throughAt:number;acquiredAt:number;sourceIds:string[]}>; attentionCue?:string;
    /** Host-only capacity snapshot, never part of subjective prose. */
    budget?: import('./context-budget.ts').ContextBudgetSnapshot };
  attentionPlan?: AttentionPlan|null;
  backgroundPerceptions?: NovelEntry[];
  understandings?: ReturnType<typeof understandingContext>;
  /** Only .context reaches the character; queue receipts stay on the host. */
  understandingReview?: UnderstandingReviewPreparation;
  relationships?: RelationshipContext;
  connection?: import('./connection-plan.ts').ConnectionPlan;
  counterpart?: string;
  /** Host-only exact provenance for the natural portrait projection. */
  qqPrivateIntroductions?:string;
  counterpartEvidence?:ReturnType<typeof import('./counterpart-portrait.ts').counterpartMaterials>['counterpartEvidence'];
  relationshipStart?: import('./relationship-start.ts').RelationshipStartContext;
  experienceThreads?: ReturnType<typeof experienceThreadsContext>;
  commonGround?: ReturnType<typeof commonGroundContext>;
  behaviorContinuity?: BehaviorContinuityContext;
  /** Host-only snapshots captured before inference; never projected as role prose. */
  behaviorReferences?: BehaviorReference[];
  phoneAttention?: PhoneAttentionContext;
  /** Host-only request for the expanded character contract when deeper revision is warranted. */
  reflection?: { mode:'shallow'|'deep'; hint?:string; extendedContract?:boolean };
  cognition?: CognitionContext;
  conversation?: ConversationContext;
  narrative: { mind: NarrativeMind; recentExperience: NovelEntry[]; cast: NarrativeNPC[]; sleeping: boolean; notificationEnvironment?:NotificationEnvironment; time?:NarrativeTimeContext; rest?:CharacterRestSnapshot; intentionContext?:NarrativeIntentionContext };
}
export type CharacterAction = {kind:'embodied'; text:string; mode:'self'|'interaction'; targetId?:string; outcome?:'attempt'|'direct'}
  | RestAction
  | {kind:'tool'; tool: NonNullable<Decision['action']>['tool']; args:Record<string,string>}
  | ({kind:'reminder'} & NonNullable<Decision['reminder']>);
export interface CharacterTurn {
  psychology: { text:string; scope?:ReflectionScope; focus?:string; intentions?:string[]; location?:string; locationEvidence?:NaturalEvidenceReference[]; dream?:string;
    understandingReview?:UnderstandingReviewResult;
    connection?:import('./connection-plan.ts').ConnectionPlan;
    affect?:AffectUpdate; understandings?:UnderstandingUpdate[]; relationships?:RelationshipUpdate[]; threads?:ThreadUpdate[]; commonGround?:CommonGroundUpdate[]; choice?:BehaviorChoice; practiceUpdates?:PracticeUpdate[]; phoneAttention?:PhoneAttentionUpdate; deepen?:boolean; attentionPlan?:AttentionPlan|null;
    confirmFields?:Array<'focus'|'intentions'|'location'>;
    intentionLinks?:IntentionLink[];
    intentionChanges?:IntentionChange[];
    emotionDelta?:Decision['emotionDelta']; relationshipDelta?:Decision['relationshipDelta']; driveDelta?:Decision['driveDelta']; memories?:Decision['memories'] };
  speech: {to:string; text:string}[];
  actions: CharacterAction[];
  nextWakeMinutes: number;
  conversation?: ConversationDecision;
}
export interface NarrativeResult<T> { decision:T; usage?:DecisionResult['usage']; adjustments?:DecisionResult['adjustments']; raw?:unknown; inferenceSteps?:JudgmentStep[] }
export interface CharacterTurnResult extends DecisionResult { turn: CharacterTurn; /** Host-only validated natural catalog labels. */ memoryTopics?:Record<string,string> }
export interface NarrativeProvider {
  /** Effective request settings, captured before a call; no secrets or host paths. */
  getCharacterContextConfiguration?(): { version:1; modelId:string|null; contextWindow:number|null; maxOutputTokens:number|null };
  narrate(context:NarratorContext):Promise<NarrativeResult<NarratorDecision>>;
  perceive(context:PerceptionContext):Promise<NarrativeResult<PerceptionDecision>>;
  decideCharacter(context:CharacterContext):Promise<CharacterTurnResult>;
  decideGroup?(context:QqGroupContext):Promise<NarrativeResult<QqGroupDecision>>;
  observeGroupHistory?(context:QqGroupHistoryContext):Promise<NarrativeResult<QqGroupHistoryDecision>>;
}
