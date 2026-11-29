import type { LifeContext, LifeDrives, LifePlanChange, SocialIntent } from './life-types.ts';
import type { Reminder, ReminderRequest } from './reminder-types.ts';
import type { WorldContext } from './world-types.ts';
import type { MemorySelection, MemoryConsolidationPolicy } from './memory-types.ts';
import type { AffectState } from './affect.ts';

export type GoalCompletion = { kind: 'world_fact'; key: string; value: string }
  | { kind: 'tool_result'; tool: ToolName; path?: string }
  | { kind: 'reflection' };
export interface Goal {
  id: string;
  title: string;
  status: 'active' | 'completed' | 'paused' | 'abandoned';
  note?: string;
  evidenceEventId?: string;
  completionEvidence?: { tool: ToolName; path?: string };
  origin?: 'persona' | 'self_generated';
  reason?: string;
  successCriteria?: string;
  completionRule?: GoalCompletion;
  sourceIds?: string[];
  createdAt?: number;
  sourceEventId?: string;
}
export interface GoalCreation {
  id: string;
  title: string;
  reason: string;
  successCriteria: string;
  sourceIds: string[];
  completion: GoalCompletion;
}

export interface Persona {
  id: string;
  version: number;
  name: string;
  identity: string;
  background: string;
  personality: string[];
  communicationStyle?: string;
  /** Stable tendencies in close relationships, not feelings about a particular person. */
  intimacyStyle?: { approach: string; expression: string; uncertainty: string; conflict: string; repair: string };
  /** Host policy; never injected as character identity or an intelligence score. */
  cognitiveProfile?: { attentionTokens?: number; memoryRetention?: number; deliberation?: number };
  values: string[];
  desires: string[];
  timezone: string;
  sleep: { startHour: number; endHour: number };
  initialGoals: { id: string; title: string; completionEvidence?: { tool: ToolName; path?: string } }[];
  initialEmotion: { valence: number; arousal: number; energy: number };
}

export interface CharacterState {
  version: number;
  updatedAt: number;
  emotion: { valence: number; arousal: number; energy: number };
  affect?: AffectState;
  relationship: { trust: number; familiarity: number; affinity: number };
  goals: Goal[];
  lastSummary?: string;
}

export type EventKind = 'arrival' | 'user_message' | 'qq_group_message' | 'notification' | 'dream' | 'wake' | 'world' | 'tool_result' | 'life' | 'reminder' | 'world_generation' | 'narration' | 'perception' | 'observation' | 'conversation';
export interface Observation {
  id: string;
  kind: EventKind;
  body: Record<string, unknown>;
  createdAt: number;
}
export interface Memory {
  id: string;
  kind: 'user_fact' | 'impression' | 'experience';
  key: string;
  content: string;
  confidence: number;
  sourceEventId: string;
  createdAt: number;
}
export interface Message {
  id: number;
  batchId: string;
  ordinal: number;
  direction: 'in' | 'out';
  text: string;
  createdAt: number;
  sourceEventId: string;
  proactive: boolean;
  reminderId?: string;
  attachments?: {kind:'image';assetId:string}[];
  room?: {kind:'group';id:string};
  replyTo?: {messageId:string;senderId?:string};
}
export type ToolName = 'write_note' | 'read_note' | 'fetch_page' | 'search_experiences' | 'read_experience' | 'check_notifications' | 'read_messages' | 'configure_notifications' | 'list_cognition' | 'search_cognition' | 'read_cognition' | 'search_understandings' | 'read_understanding' | 'recall_relationships' | 'recall_continuity' | 'search_bilibili' | 'read_bilibili' | 'browse_topics' | 'plan_browsing' | 'search_media' | 'save_media' | 'send_media' | 'search_stickers' | 'list_avatar_images' | 'set_qq_avatar';
export interface Decision {
  messages: string[];
  summary: string;
  emotionDelta?: { valence: number; arousal: number };
  relationshipDelta?: { trust: number; familiarity: number; affinity: number };
  memories?: { kind: Memory['kind']; key: string; content: string; confidence: number }[];
  goalCreations?: GoalCreation[];
  goalUpdates?: { id: string; status: Goal['status']; note: string }[];
  action?: { tool: ToolName; args: Record<string, string> };
  lifePlan?: LifePlanChange;
  driveDelta?: Partial<LifeDrives>;
  socialIntent?: SocialIntent;
  reminder?: { action: 'schedule' | 'decline' | 'cancel'; reason: string; deliveryText?: string; expiresAt?: number | null };
  nextWakeMinutes: number;
}
export interface DecisionContext {
  instanceId: string;
  trigger: Observation;
  persona: Persona;
  state: CharacterState;
  memories: Memory[];
  memoryContext?: MemorySelection;
  recentMessages: Message[];
  availableTools: ToolName[];
  now: number;
  /** Bounded runtime validation feedback, not a new world observation. */
  previousError?: string;
  life?: LifeContext;
  reminderRequest?: ReminderRequest | null;
  reminders?: Reminder[];
  world?: WorldContext['world'];
}
export type DecisionDeltaPath = 'emotionDelta.valence' | 'emotionDelta.arousal' | 'relationshipDelta.trust' | 'relationshipDelta.familiarity' | 'relationshipDelta.affinity' | 'driveDelta.curiosity' | 'driveDelta.shareDesire' | 'driveDelta.socialNeed';
export type DecisionAdjustment = {
  code: 'DELTA_CLAMPED';
  path: DecisionDeltaPath;
  original: number;
  applied: number;
  min: number;
  max: number;
} | {
  code: 'DELTA_DEFAULTED';
  path: DecisionDeltaPath;
  applied: 0;
} | {
  code: 'JSON_FENCE_REMOVED';
  path: 'decision';
} | {
  code: 'CHARACTER_FIELD_RELOCATED';
  from: 'location' | 'psychology.condition' | 'psychology.expression';
  path: 'psychology.location' | 'psychology.affect.condition' | 'psychology.affect.expression';
} | {
  code: 'EMPTY_SELF_TARGET_OMITTED';
  path: `actions[${number}].targetId`;
  original: null | '';
} | {
  code: 'CHARACTER_TOOL_SHORTHAND_NORMALIZED';
  path: `actions[${number}]`;
  tool: string;
  numericArguments: string[];
} | {
  code: 'SLEEP_MINUTES_STRING_NORMALIZED';
  path: `actions[${number}].durationMinutes`;
  applied: number;
};
export interface ModelTokenUsage { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; cachedInputTokens?: number }
export interface ModelRouteAttempt extends ModelTokenUsage {
  model: string;
  status: 'running' | 'completed' | 'failed' | 'not_sent';
  startedAt: number; finishedAt?: number;
  contextWindow: number; maxOutputTokens: number;
  errorCode?: string; category?: string; httpStatus?: number;
}
export interface DecisionResult {
  decision: Decision;
  usage?: ModelTokenUsage & { model?: string; routeAttempts?: ModelRouteAttempt[] };
  /** Narrow model-output repairs applied before strict domain validation. */
  adjustments?: DecisionAdjustment[];
  raw?: unknown;
}
export interface CognitionProvider {
  decide(context: DecisionContext): Promise<DecisionResult>;
}
export interface InstanceConfig {
  id: string;
  provider: 'demo' | 'openclaw';
  clock: 'real' | 'test';
  testNow: number;
  paused: boolean;
  allowedHosts: string[];
  allowedTools: ToolName[];
  /** Legacy persisted fields, no longer used to gate contact. */
  quietHours?: { startHour: number; endHour: number };
  minContactMinutes?: number;
  maxUnansweredBatches?: number;
  conversation?: { enabled?: boolean; maxAutomaticSteps?: number };
  memoryConsolidation?: Partial<MemoryConsolidationPolicy>;
  lifeEnabled?: boolean;
  /** Legacy template engine is retained only for explicit offline regression fixtures. */
  lifeEngine?: 'narrative' | 'causal' | 'legacy';
  openclaw?: { command?: string; profile?: string; agent?: string; timeoutMs?: number };
}

export interface RuntimeStatus {
  qqGroupCapability?: ReturnType<typeof import('./qq-group-capability.ts').qqGroupCapability>;
  id: string;
  name: string;
  provider: string;
  clock: string;
  now: number;
  paused: boolean;
  sleeping: boolean;
  version: number;
  pendingEvents: number;
  pendingActions: number;
  nextWakeAt?: number;
  pendingReminders?: number;
  nextReminderAt?: number;
  lastError?: string;
}
