import type { CharacterContext, CharacterTurn, NarrativeMind } from './narrative-types.ts';
import type { PreparedCharacterPrompt } from './character-narrative.ts';
import type { Store } from './store.ts';
import { bindSubjectiveEvidence, selectSubjectiveEvidence, type SubjectiveEvidenceCatalog } from './character-evidence.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { isFreshPerceptionSource } from './narrative-time.ts';
import { narrativeMind } from './narrative-store.ts';

const changesLocation = (psychology: CharacterTurn['psychology'], context: CharacterContext) => psychology.location !== undefined &&
  (psychology.location !== context.narrative.mind.location || psychology.confirmFields?.includes('location'));
const confirmation = (mind: NarrativeMind) => mind.confirmedAt?.location ?? null;

/** Only perception can certify the simulated body's current whereabouts. A
 * successful file/browser operation, a message or a self-authored movement is
 * not a physical-location receipt. Semantic entailment remains the role's
 * responsibility: this enforces provenance and time, not prose truth by regex. */
export function validateLocationEvidence(psychology: CharacterTurn['psychology'], context: CharacterContext,
  prepared: Pick<PreparedCharacterPrompt, 'evidence'>): SubjectiveEvidenceCatalog | undefined {
  if (psychology.locationEvidence !== undefined && psychology.location === undefined) throw new Error('locationEvidence 只能随明确的 psychology.location 提供。');
  if (!changesLocation(psychology, context) && !psychology.locationEvidence?.length) return;
  if (!psychology.locationEvidence?.length) throw new Error('改变或确认 location 需要 locationEvidence 引用实际感知到的地点依据；自己的移动、姿态或说法不能证明已经抵达。');
  const catalog: SubjectiveEvidenceCatalog = { items: prepared.evidence.items.filter(item => item.source === 'perception' && !item.derived) };
  const previous = confirmation(context.narrative.mind);
  for (const ref of psychology.locationEvidence) {
    const selected = selectSubjectiveEvidence(catalog, [ref]);
    if (!selected.length || selected.some(item => item.occurredAt === undefined || !isFreshPerceptionSource(item.occurredAt, context.now) ||
        (previous !== null && item.occurredAt <= previous))) throw new Error('地点依据必须是上次确认之后实际感知到、现在仍有效的场景；旧经历不能重新确认当前位置。');
    if (new Set(selected.map(item => [...item.sourceIds].sort().join('\n'))).size > 1) throw new Error('地点依据对应多次感知，请引用旁边显示的时间，不能猜测是哪一次。');
  }
  return catalog;
}

/** Invoke inside the same transaction BEFORE committing the character turn.
 * No migration/reinterpretation of historical location prose occurs here. */
export function validateLocationCommit(store: Store, psychology: CharacterTurn['psychology'], context: CharacterContext,
  prepared: Pick<PreparedCharacterPrompt, 'evidence'>, now: number, currentUserEventId?: string): void {
  const catalog = validateLocationEvidence(psychology, context, prepared);
  if (!catalog) return;
  const current = narrativeMind(store, now);
  if (!current || current.location !== context.narrative.mind.location || confirmation(current) !== confirmation(context.narrative.mind))
    throw new Error('位置在思考期间已变化，需要依据当前场景重新确认。');
  const bound = bindSubjectiveEvidence(store, catalog, psychology.locationEvidence, now, { currentUserEventId, requireDirect: true });
  const previous = confirmation(current);
  if (!bound.sourceIds.length || bound.sourceIds.some(id => {
    const evidence = resolveFullMemoryEvidence(store, id, now, currentUserEventId);
    return !evidence || evidence.kind !== 'perception' || !isFreshPerceptionSource(evidence.at, now) ||
      (previous !== null && evidence.at <= previous) || evidence.at > context.now || (evidence.acquiredAt ?? evidence.at) > context.now;
  })) throw new Error('地点依据已过期或不再是实际可见的感知，不能将旧回想、自己的动作或消息当作抵达。');
}
