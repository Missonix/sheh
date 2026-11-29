import type { CharacterState, DecisionAdjustment, DecisionResult, Memory, Message, Persona } from './types.ts';
import type { LifeContext } from './life-types.ts';

export interface WorldFact {
  key: string;
  value: string;
  sourceEventId: string;
  updatedAt: number;
}

export interface WorldEvent {
  id: string;
  at: number;
  kind: 'external' | 'activity_progress' | 'activity_outcome' | 'dream';
  title: string;
  detail: string;
  causes: string[];
  changes: { key: string; before: string | null; after: string }[];
  activityId?: string;
  outcome?: 'succeeded' | 'partial' | 'setback';
}

export interface WorldDecision {
  summary: string;
  event: Omit<WorldEvent, 'id' | 'at'> | null;
  nextEventMinutes: number;
}

export interface WorldContext {
  instanceId: string;
  persona: Persona;
  now: number;
  world: { revision: number; facts: WorldFact[]; recentEvents: WorldEvent[] };
  life: LifeContext;
  goals: CharacterState['goals'];
  memories: Memory[];
  recentMessages: Message[];
  previousError?: string;
}

export interface WorldGenerationResult {
  decision: WorldDecision;
  usage?: DecisionResult['usage'];
  adjustments?: DecisionAdjustment[];
  raw?: unknown;
}

export interface WorldProvider {
  generateWorld(context: WorldContext): Promise<WorldGenerationResult>;
}
