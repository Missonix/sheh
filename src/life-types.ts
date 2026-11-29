import type { CharacterState, Memory, Persona } from './types.ts';

export type LifeActivityKind = 'rest' | 'meal' | 'walk' | 'creative_work' | 'reading' | 'chores' | 'social';
export interface LifeActivityPlan {
  kind: LifeActivityKind;
  title: string;
  detail: string;
  durationMinutes: number;
  goalIds?: string[];
  successCriteria?: string;
}
export interface LifeActivity extends Omit<LifeActivityPlan, 'kind'> {
  id: string;
  kind: LifeActivityKind | 'sleep';
  startedAt: number;
  endsAt: number;
  nextMomentAt: number;
  moment: number;
  causedByEventId?: string;
  status?: 'active' | 'awaiting_outcome' | 'idle' | 'sleeping';
}
export interface LifeDrives { curiosity: number; shareDesire: number; socialNeed: number }
export interface LifeState {
  schemaVersion: 1 | 2;
  revision: number;
  updatedAt: number;
  nextEventAt: number;
  current: LifeActivity;
  planned: LifeActivityPlan[];
  drives: LifeDrives;
  lastDreamNight?: string;
  influence?: { sourceEventId: string; reason: string; at: number };
}
export interface LifeExperience {
  id: string;
  activityId: string;
  activityKind: LifeActivity['kind'];
  kind: 'activity_started' | 'small_event' | 'activity_completed' | 'activity_interrupted' | 'dream' | 'recovery' | 'external' | 'activity_outcome';
  at: number;
  title: string;
  detail: string;
  source: 'simulated_life' | 'dream' | 'runtime_recovery' | 'world_generation';
  salience: number;
  emotionDelta: { valence: number; arousal: number };
  causedByEventId?: string;
  causes?: string[];
  goalIds?: string[];
  outcome?: 'succeeded' | 'partial' | 'setback';
}
export interface LifePlanChange {
  mode: 'after_current' | 'switch_now';
  activities: LifeActivityPlan[];
  reason: string;
}
export interface SocialIntent {
  kind: 'share' | 'ask' | 'check_in' | 'none';
  reason: string;
  experienceIds: string[];
}
export interface LifeContext {
  current: LifeActivity;
  planned: LifeActivityPlan[];
  drives: LifeDrives;
  recentExperiences: LifeExperience[];
  unsharedExperiences: LifeExperience[];
  influence?: LifeState['influence'];
  engine?: 'causal' | 'legacy';
  reflectionNeeds?: string[];
  contact?: { canSend: boolean; reason?: string; unansweredBatches: number; lastContactAt?: number };
}
export interface LifeAdvanceContext {
  instanceId: string;
  persona: Persona;
  character: CharacterState;
  memories: Memory[];
  now: number;
}
export interface LifeAdvanceResult { life: LifeState; experiences: LifeExperience[] }
