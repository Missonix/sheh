import { createHash } from 'node:crypto';
import { validateNaturalEvidence } from './subjective-evidence.ts';
import type { NaturalEvidenceReference } from './subjective-evidence.ts';

/**
 * Character-authored feelings. The runtime evolves their intensity, never their
 * meaning, target, relationships, or the body's energy. All updates are absolute.
 */
export type AffectBasis = 'new_event' | 'reappraisal' | 'rumination' | 'settling';

/** A natural reference to an existing feeling; runtime identities stay private. */
export interface AffectContinuation { topic: string; target: string; label: string }

export interface AffectEpisodeUpdate {
  topic: string;
  target: string;
  label: string;
  cause: string;
  feeling: string;
  intensity: number;
  valence: number;
  arousal: number;
  halfLifeMinutes: number;
  basis: AffectBasis;
  reason: string;
  continues?: AffectContinuation;
  evidence?: NaturalEvidenceReference[];
}

export interface AffectEpisode extends AffectEpisodeUpdate {
  /** Last semantic change, not the last time this state was read or evolved. */
  updatedAt: number;
  /** Host-only continuity and causal receipts. Optional for historical states. */
  identity?: string;
  occurredAt?: number;
  occurrenceEstimated?: boolean;
  sourceIds?: string[];
  lastSourceIds?: string[];
  appliedChanges?: string[];
  aliases?: AffectContinuation[];
}

export interface AffectHostContext {
  /** Transaction identity alone must never qualify as newly perceived evidence. */
  eventId?: string;
  sourceIds?: string[];
  /** Resolved, actually perceived evidence for each update in the same order. */
  episodeSources?: Array<{ sourceIds: string[]; occurredAt?: number }>;
  /** Source-visible prior feelings, independent of this turn's attention limit.
   * Omission preserves legacy callers; an empty list permits no inheritance. */
  continuableEpisodes?: AffectContinuation[];
  conditionSources?: string[];
  expressionSources?: string[];
  /** False prevents a new report from inheriting a source-hidden old report. */
  continuableCondition?: boolean;
  continuableExpression?: boolean;
}

export interface AffectConditionUpdate {
  stress?: number;
  tension?: number;
  rumination?: number;
  attentionLoad?: number;
  /** Empty text explicitly clears the previous focus. */
  focus?: string;
  reason: string;
  evidence?: NaturalEvidenceReference[];
}

export interface AffectCondition {
  stress: number;
  tension: number;
  rumination: number;
  attentionLoad: number;
  focus?: string;
  reason: string;
  updatedAt: number;
  /** Host-only receipts prevent an identical retry from resetting tension. */
  sourceIds?: string[];
  lastSourceIds?: string[];
  appliedChanges?: string[];
}

export interface AffectExpression {
  purpose: string;
  manner: string;
  disclosure: string;
  impulse?: string;
}

export interface AffectUpdate {
  episodes?: AffectEpisodeUpdate[];
  condition?: AffectConditionUpdate;
  expression?: AffectExpression;
}

export interface AffectState {
  /** Intensity projection time. Re-reading never changes this clock. */
  updatedAt: number;
  episodes: AffectEpisode[];
  condition?: AffectCondition;
  expression?: AffectExpression & { updatedAt: number; sourceIds?: string[] };
  /** Host-only residual mood for a legacy state without authored episodes. */
  carryover?: { valenceOffset: number; arousalOffset: number };
}

export const AFFECT_MAX_UPDATES = 8;
export const AFFECT_MAX_EPISODES = 64;
export const SETTLED_AFFECT_INTENSITY = 0.01;
const MINUTE = 60_000;
const CONDITION_FIELDS = ['stress', 'tension', 'rumination', 'attentionLoad'] as const;
const TENSION_HALF_LIFE_MINUTES = 45;
const EPISODE_FIELDS = ['topic', 'target', 'label', 'cause', 'feeling', 'intensity', 'valence', 'arousal', 'halfLifeMinutes', 'basis', 'reason', 'continues', 'evidence'];

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error(`${path} must be a plain object`);
  return value as Record<string, unknown>;
}

function fields(value: Record<string, unknown>, allowed: string[], path: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${path} contains an unknown field`);
}

function text(value: unknown, path: string, maximum: number, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > maximum || value.includes('\0')) {
    throw new Error(`${path} must be ${empty ? '' : 'nonempty '}text of at most ${maximum} characters`);
  }
  return value.trim();
}

function number(value: unknown, path: string, minimum = 0, maximum = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${path} must be finite and between ${minimum} and ${maximum}`);
  }
  return value;
}

function timestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('affect time must be a nonnegative safe integer');
}

function episodeKey(value: Pick<AffectEpisodeUpdate, 'topic' | 'target' | 'label'>): string {
  // A tuple avoids collisions between names which themselves contain punctuation.
  return JSON.stringify([value.topic, value.target, value.label]);
}

function findEpisode(episodes: AffectEpisode[] | undefined, reference: AffectContinuation): AffectEpisode | undefined {
  const key = episodeKey(reference);
  const exact = episodes?.find(episode => episodeKey(episode) === key);
  if (exact) return exact;
  const matches = episodes?.filter(episode => episode.aliases?.some(alias => episodeKey(alias) === key)) ?? [];
  if (matches.length > 1) throw new Error('affect continuation is ambiguous; use the current feeling description');
  return matches[0];
}

function normalizedMeaning(value: string): string { return value.normalize('NFKC').replace(/\s+/gu, ' ').trim(); }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function uniqueSources(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).filter(value => typeof value === 'string' && value.length > 0))].sort();
}

export function validateAffectUpdate(value: unknown, current?: AffectState): AffectUpdate {
  const input = object(value, 'affect');
  fields(input, ['episodes', 'condition', 'expression'], 'affect');
  const result: AffectUpdate = {};
  if (Object.hasOwn(input, 'episodes')) {
    if (!Array.isArray(input.episodes) || input.episodes.length > AFFECT_MAX_UPDATES) throw new Error(`affect.episodes must contain at most ${AFFECT_MAX_UPDATES} updates`);
    const seen = new Set<string>();
    const continued = new Set<string>();
    const claimed = new Set<string>();
    result.episodes = input.episodes.map((value, index) => {
      const path = `affect.episodes[${index}]`;
      let item = object(value, path);
      fields(item, EPISODE_FIELDS, path);
      const basis = item.basis;
      if (basis !== 'new_event' && basis !== 'reappraisal' && basis !== 'rumination' && basis !== 'settling') throw new Error(`${path}.basis must be new_event, reappraisal, rumination or settling`);
      let continues: AffectContinuation | undefined;
      if (Object.hasOwn(item, 'continues')) {
        const reference = object(item.continues, `${path}.continues`);
        fields(reference, ['topic', 'target', 'label'], `${path}.continues`);
        continues = { topic: text(reference.topic, `${path}.continues.topic`, 160), target: text(reference.target, `${path}.continues.target`, 160), label: text(reference.label, `${path}.continues.label`, 60) };
        const key = episodeKey(continues);
        if (continued.has(key)) throw new Error('affect.episodes cannot continue the same feeling twice');
        continued.add(key);
        if (current && !findEpisode(current.episodes, continues)) throw new Error(`${path}.continues must identify an existing feeling`);
      }
      // A named, already known feeling may be reassessed without asking the
      // model to retell its origin. No fuzzy match or invented missing cause.
      if(basis!=='new_event'){
        const reference = continues ?? { topic: item.topic as string, target: item.target as string, label: item.label as string };
        const previous = findEpisode(current?.episodes, reference);
        if(previous)item={...item,cause:item.cause??previous.cause,halfLifeMinutes:item.halfLifeMinutes??previous.halfLifeMinutes,feeling:item.feeling??item.reason};
        else if(item.cause===undefined)throw new Error(`${path}.cause is required: no existing feeling matches topic/target/label. To continue a feeling, preserve all three names or specify its exact continues reference; otherwise include cause, feeling and halfLifeMinutes.`);
      }
      const episode: AffectEpisodeUpdate = {
        topic: text(item.topic, `${path}.topic`, 160), target: text(item.target, `${path}.target`, 160),
        label: text(item.label, `${path}.label`, 60), cause: text(item.cause, `${path}.cause`, 600),
        feeling: text(item.feeling, `${path}.feeling`, 600), intensity: number(item.intensity, `${path}.intensity`),
        valence: number(item.valence, `${path}.valence`, -1, 1), arousal: number(item.arousal, `${path}.arousal`),
        halfLifeMinutes: number(item.halfLifeMinutes, `${path}.halfLifeMinutes`, 1, 10_080),
        basis, reason: text(item.reason===undefined&&basis==='new_event'?item.cause:item.reason, `${path}.reason`, 600),
        ...(continues ? { continues } : {}),
        ...(item.evidence !== undefined ? { evidence: validateNaturalEvidence(item.evidence, `${path}.evidence`) } : {}),
      };
      const key = episodeKey(episode);
      if (seen.has(key)) throw new Error('affect.episodes must have unique topic, target and label combinations');
      const previous = continues ? findEpisode(current?.episodes, continues) : undefined;
      const referenceKey = previous ? episodeKey(previous) : continues ? episodeKey(continues) : key;
      if (claimed.has(referenceKey)) throw new Error('affect.episodes cannot update the same feeling twice');
      claimed.add(referenceKey);
      const collision = current?.episodes.find(existing => episodeKey(existing) === key && episodeKey(existing) !== referenceKey);
      if (collision && continues) throw new Error(`${path}.continues cannot overwrite another feeling`);
      seen.add(key);
      return episode;
    });
  }
  if (Object.hasOwn(input, 'condition')) {
    const condition = object(input.condition, 'affect.condition');
    fields(condition, [...CONDITION_FIELDS, 'focus', 'reason', 'evidence'], 'affect.condition');
    result.condition = { reason: text(condition.reason, 'affect.condition.reason', 600) };
    if (condition.evidence !== undefined) result.condition.evidence = validateNaturalEvidence(condition.evidence, 'affect.condition.evidence');
    for (const key of CONDITION_FIELDS) if (Object.hasOwn(condition, key)) result.condition[key] = number(condition[key], `affect.condition.${key}`);
    if (Object.hasOwn(condition, 'focus')) result.condition.focus = text(condition.focus, 'affect.condition.focus', 240, true);
  }
  if (Object.hasOwn(input, 'expression')) {
    const expression = object(input.expression, 'affect.expression');
    fields(expression, ['purpose', 'manner', 'disclosure', 'impulse'], 'affect.expression');
    result.expression = {
      purpose: text(expression.purpose, 'affect.expression.purpose', 400),
      manner: text(expression.manner, 'affect.expression.manner', 400),
      // Some models express disclosure as an explicit 0–1 amount. Preserve that
      // meaning rather than fail an otherwise valid turn or invent a motive.
      disclosure: typeof expression.disclosure === 'number'
        ? `表露程度约 ${Math.round(number(expression.disclosure, 'affect.expression.disclosure') * 100)}%`
        : text(expression.disclosure, 'affect.expression.disclosure', 400),
      ...(Object.hasOwn(expression, 'impulse') ? { impulse: text(expression.impulse, 'affect.expression.impulse', 400) } : {}),
    };
  }
  return result;
}

function decay(value: number, elapsed: number, halfLifeMinutes: number): number {
  return value * Math.pow(0.5, Math.max(0, elapsed) / (halfLifeMinutes * MINUTE));
}

/**
 * Preserve a legacy mood on first adoption without inventing an emotional cause
 * or experience. Call only when the character has no AffectState yet. Offsets
 * are relative to the stable persona baseline, not a previous summary result.
 */
export function seedAffect(
  currentEmotion: { valence: number; arousal: number },
  baselineEmotion: { valence: number; arousal: number },
  at: number,
): AffectState {
  timestamp(at);
  const valenceOffset = number(currentEmotion.valence, 'currentEmotion.valence', -1, 1)
    - number(baselineEmotion.valence, 'baselineEmotion.valence', -1, 1);
  const arousalOffset = number(currentEmotion.arousal, 'currentEmotion.arousal')
    - number(baselineEmotion.arousal, 'baselineEmotion.arousal');
  return { updatedAt: at, episodes: [], carryover: { valenceOffset, arousalOffset } };
}

/**
 * Pure, elapsed-time evolution. Unresolved concerns remain readable as causes,
 * but do not impose an eternal intensity floor. This is a product curve, not a
 * physiological measurement. Reappraisal and renewed stimuli belong to the role.
 */
export function evolveAffect(state: AffectState | undefined, at: number): AffectState | undefined {
  timestamp(at);
  if (!state) return undefined;
  const next = structuredClone(state);
  if (at <= state.updatedAt) return next;
  if (next.carryover) {
    next.carryover.valenceOffset = decay(next.carryover.valenceOffset, at - state.updatedAt, 6 * 60);
    next.carryover.arousalOffset = decay(next.carryover.arousalOffset, at - state.updatedAt, 3 * 60);
  }
  for (const episode of next.episodes) episode.intensity = decay(episode.intensity, at - Math.max(state.updatedAt, episode.updatedAt), episode.halfLifeMinutes);
  if (next.condition) {
    const elapsed = at - Math.max(state.updatedAt, next.condition.updatedAt);
    // The passage of time can ease acute tension, but does not prove a deadline,
    // ongoing task or recurring concern has ended. Their changes need the role's
    // actual perception/reappraisal, not a timer silently inventing resolution.
    next.condition.tension = decay(next.condition.tension, elapsed, TENSION_HALF_LIFE_MINUTES);
  }
  next.updatedAt = at;
  return next;
}

/**
 * Absolute updates with source receipts: replaying an injury or an unchanged
 * interpretation does not restart its cooling curve. A genuinely new appraisal
 * may increase intensity even without any fresh external stimulus.
 */
export function applyAffectUpdate(current: AffectState | undefined, update: AffectUpdate, at: number, host: AffectHostContext = {}): AffectState {
  timestamp(at);
  const continuable = host.continuableEpisodes === undefined ? undefined
    : new Set(host.continuableEpisodes.map(episodeKey));
  const canContinue = (episode: AffectEpisode) => continuable === undefined || continuable.has(episodeKey(episode));
  // Do not let validation fill omitted causes/curves from an inaccessible old
  // feeling. The host uses source visibility here, not prompt-fitting choices.
  const visibleCurrent = current && continuable !== undefined
    ? { ...current, episodes: current.episodes.filter(canContinue) } : current;
  const validated = validateAffectUpdate(update, visibleCurrent);
  // The caller also checks the enclosing character version. A late pure update
  // must never roll the state back or revive an already cooled feeling.
  if (current && at < current.updatedAt) return structuredClone(current);
  const next = evolveAffect(current, at) ?? { updatedAt: at, episodes: [] };
  const byKey = new Map(next.episodes.map(episode => [episodeKey(episode), episode]));
  const touched = new Set<string>();
  for (const [index, update] of (validated.episodes ?? []).entries()) {
    const key = episodeKey(update);
    const matched = update.continues ? findEpisode([...byKey.values()].filter(canContinue), update.continues) : byKey.get(key);
    const reference = matched && canContinue(matched) ? matched : undefined;
    const referenceKey = reference ? episodeKey(reference) : update.continues ? episodeKey(update.continues) : key;
    const previous = reference;
    if (update.continues && !previous) throw new Error('affect.episodes.continues must identify an existing feeling');
    if (update.continues && referenceKey !== key && byKey.has(key)) {
      throw new Error('affect.episodes.continues cannot overwrite another feeling');
    }
    // Evidence must have been resolved by the host from the character's actual
    // perception. A wake/run identifier alone is not a fresh emotional injury.
    const provenance = host.episodeSources?.[index];
    const incoming = uniqueSources(provenance?.sourceIds ?? host.sourceIds);
    if (matched && !reference) {
      // A newly witnessed occurrence may reuse the same human description, but
      // is a separate current feeling. Historical runs retain the old cause.
      if (update.basis !== 'new_event' || !incoming.some(source => !matched.sourceIds?.includes(source))) {
        throw new Error('affect cannot continue an unavailable feeling; a replacement needs a new event with fresh perceived evidence');
      }
    }
    const evidence = incoming.length ? incoming : uniqueSources(previous?.lastSourceIds ?? previous?.sourceIds);
    const reasonKey = digest(['interpretation', evidence, normalizedMeaning(update.reason)]);
    const eventKey = digest(['event', incoming, normalizedMeaning(update.cause)]);
    const fingerprint = update.basis === 'new_event' ? eventKey : reasonKey;
    const priorReceipts = new Set(previous?.appliedChanges ?? []);
    const sources = new Set(previous?.sourceIds ?? []);
    const sameEvidence = !!previous && incoming.length > 0 && incoming.every(source => sources.has(source));
    // Legacy episodes have no source receipts. Only an exact unchanged claim is
    // safely recognizable; do not fabricate a historical evidence association.
    const legacyRepeat = !!previous && !previous.appliedChanges && incoming.length === 0
      && normalizedMeaning(previous.reason) === normalizedMeaning(update.reason)
      && normalizedMeaning(previous.cause) === normalizedMeaning(update.cause);
    const duplicate = !!previous && (priorReceipts.has(fingerprint) || legacyRepeat
      || (update.basis === 'new_event' && sameEvidence));
    if (duplicate) {
      touched.add(referenceKey);
      continue;
    }
    const { continues: _reference, evidence: _evidence, ...authored } = update;
    const occurrence = provenance?.occurredAt;
    if (occurrence !== undefined) timestamp(occurrence);
    if (occurrence !== undefined && occurrence > at) throw new Error('affect evidence time cannot be in the future');
    const occurredAt = previous?.occurredAt ?? (previous ? previous.updatedAt : occurrence ?? at);
    const receipts = [...priorReceipts, fingerprint];
    // Also recognize an unchanged interpretation if the next turn merely
    // switches from new_event to reappraisal/rumination without learning more.
    if (!receipts.includes(reasonKey)) receipts.push(reasonKey);
    const episode: AffectEpisode = {
      ...authored, updatedAt: at,
      identity: previous?.identity ?? digest(['feeling', referenceKey, occurredAt, uniqueSources(previous?.sourceIds ?? incoming)]),
      occurredAt,
      ...(previous?.occurrenceEstimated || (previous && previous.occurredAt === undefined) || (!previous && occurrence === undefined) ? { occurrenceEstimated: true } : {}),
      sourceIds: uniqueSources([...sources, ...incoming]), lastSourceIds: evidence, appliedChanges: receipts,
      ...(previous?.aliases || referenceKey !== key ? { aliases: [...(previous?.aliases ?? []),
        ...(referenceKey !== key && previous && !previous.aliases?.some(alias => episodeKey(alias) === referenceKey)
          ? [{ topic: previous.topic, target: previous.target, label: previous.label }] : [])] } : {}),
    };
    if (referenceKey !== key) byKey.delete(referenceKey);
    byKey.set(key, episode);
    touched.add(key);
  }
  if (byKey.size > AFFECT_MAX_EPISODES) {
    // Only retire settled, untouched working-state entries. The caller retains
    // their original causes and changes in the append-only experience ledger.
    const retired = [...byKey.entries()].filter(([key, episode]) => !touched.has(key) && episode.intensity <= SETTLED_AFFECT_INTENSITY)
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [key] of retired) {
      if (byKey.size <= AFFECT_MAX_EPISODES) break;
      byKey.delete(key);
    }
    if (byKey.size > AFFECT_MAX_EPISODES) throw new Error(`affect has more than ${AFFECT_MAX_EPISODES} active episodes; settle existing feelings before adding more`);
  }
  next.episodes = [...byKey.values()];
  if (validated.condition) {
    const previous = host.continuableCondition === false ? undefined : next.condition;
    // A forgotten explanation is not instant relief from bodily/cognitive
    // load. Retain the scalar state while dropping inaccessible claims/receipts.
    const retainedLoad = host.continuableCondition === false && next.condition
      ? Object.fromEntries(CONDITION_FIELDS.map(field => [field, next.condition![field]])) : {};
    const incoming = uniqueSources(host.conditionSources ?? host.sourceIds);
    const evidence = incoming.length ? incoming : uniqueSources(previous?.lastSourceIds ?? previous?.sourceIds);
    const { reason, evidence: _references, ...authored } = validated.condition;
    const fingerprint = digest(['condition', evidence, normalizedMeaning(reason),
      Object.entries(authored).sort(([left], [right]) => left.localeCompare(right))]);
    if (!previous?.appliedChanges?.includes(fingerprint)) {
      next.condition = {
        stress: 0, tension: 0, rumination: 0, attentionLoad: 0,
        ...retainedLoad, ...previous, ...authored, reason, updatedAt: at,
        sourceIds: uniqueSources([...(previous?.sourceIds ?? []), ...incoming]),
        lastSourceIds: evidence,
        appliedChanges: [...(previous?.appliedChanges ?? []), fingerprint],
      };
      if (next.condition.focus === '') delete next.condition.focus;
    }
  }
  if (validated.expression) next.expression = { ...validated.expression, updatedAt: at,
    sourceIds: uniqueSources(host.expressionSources ?? host.sourceIds
      ?? (host.continuableExpression === false ? undefined : next.expression?.sourceIds)) };
  return next;
}

interface EmotionSummary { valence: number; arousal: number; energy: number }

/**
 * Compatibility overview only. Pass a stable mood baseline (persona initial V/A)
 * and current bodily energy, not a previous projection as the new baseline.
 * Opposite feelings may cancel in this overview; their episodes are never lost.
 */
export function affectSummary(state: AffectState | undefined, baseEmotion: EmotionSummary): EmotionSummary {
  const result = { ...baseEmotion };
  if (state?.carryover) {
    result.valence = Math.max(-1, Math.min(1, result.valence + state.carryover.valenceOffset));
    result.arousal = Math.max(0, Math.min(1, result.arousal + state.carryover.arousalOffset));
  }
  if (!state?.episodes.length) return result;
  const total = state.episodes.reduce((sum, episode) => sum + episode.intensity, 0);
  if (total <= 0) return result;
  const weight = Math.min(1, total);
  const valence = state.episodes.reduce((sum, episode) => sum + episode.valence * episode.intensity, 0) / total;
  const arousal = state.episodes.reduce((sum, episode) => sum + episode.arousal * episode.intensity, 0) / total;
  result.valence = Math.max(-1, Math.min(1, result.valence * (1 - weight) + valence * weight));
  result.arousal = Math.max(0, Math.min(1, result.arousal * (1 - weight) + arousal * weight));
  return result;
}

function emotionalTime(episode: AffectEpisode, timezone: string): string {
  const format = (at: number) => new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone, year: 'numeric', month: 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(at);
  const origin = episode.occurredAt === undefined || episode.occurrenceEstimated
    ? `起因的确切发生时间未记录；这份感受最早记录于${format(episode.occurredAt ?? episode.updatedAt)}`
    : `起因发生于${format(episode.occurredAt)}`;
  return `${origin}；最近一次理解或感受变化在${format(episode.updatedAt)}。旧缘由中的“刚刚”等说法描述当时，不代表现在又发生了一次。`;
}

/** Natural time context is visible; runtime identities and causal receipts are not. */
export function affectSurface(state: AffectState | undefined, timezone = 'Asia/Shanghai') {
  if (!state) return undefined;
  return {
    episodes: state.episodes.map(episode => ({
      topic: episode.topic, target: episode.target, label: episode.label, cause: episode.cause,
      feeling: episode.feeling, intensity: episode.intensity, valence: episode.valence,
      arousal: episode.arousal, reason: episode.reason,
      timeContext: emotionalTime(episode, timezone),
    })),
    ...(state.condition ? { condition: {
      stress: state.condition.stress, tension: state.condition.tension, rumination: state.condition.rumination,
      attentionLoad: state.condition.attentionLoad, ...(state.condition.focus ? { focus: state.condition.focus } : {}),
      reason: state.condition.reason,
    } } : {}),
    ...(state.expression ? { lastExpression: {
      purpose: state.expression.purpose, manner: state.expression.manner, disclosure: state.expression.disclosure,
      ...(state.expression.impulse ? { impulse: state.expression.impulse } : {}),
    } } : {}),
  };
}
