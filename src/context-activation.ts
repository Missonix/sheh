/** Pure selection over already-visible material. This module neither retrieves
 * knowledge nor changes memory, feelings, attention, sleep, or task scheduling.
 * All identifiers, purposes and scores below are host-side receipts, not prose
 * to be copied into a character's experience. */
import { createHash } from 'node:crypto';
import { evidenceTerms } from './memory-evidence.ts';

export type ContextActivationPlacement = 'background' | 'focus';
export type ContextActivationPurpose = 'fact_check' | 'relationship_background' | 'behavior_guidance' | 'recollection' | 'orientation';
export type ContextActivationReason = 'current' | 'required' | 'current_input' | 'current_problem' | 'intention' | 'situation' | 'continuation' | 'background' | 'recent' | 'available' | 'attention_budget' | 'hard_budget';
export interface ContextActivationAnchors {
  currentInput?: string;
  currentProblem?: string;
  intentions?: string | readonly string[];
  situation?: string;
}
export interface ContextActivationCandidate {
  /** Stable address supplied by the collector; never an index into a sorted list. */
  id: string;
  /** The readable material itself, without its engineering envelope. */
  text: string;
  tokens: number;
  placement: ContextActivationPlacement;
  required?: boolean;
  current?: boolean;
  /** When this material was acquired; does not grant knowledge or access. */
  at?: number;
  /** Include source versions here when the same text can have changed authority. */
  version?: string;
  purpose?: ContextActivationPurpose;
  sourceIds?: readonly string[];
}
export interface ContextActivationPrevious {
  id: string;
  version: string;
  /** Start of an uninterrupted selection, not refreshed on every invocation. */
  selectedAt: number;
  placement: ContextActivationPlacement;
}
export interface ContextActivationRequest {
  now: number;
  anchors: ContextActivationAnchors;
  candidates: readonly ContextActivationCandidate[];
  previous?: readonly ContextActivationPrevious[];
  /** Soft allowance for the complete material, including fixedTokens. */
  attentionTokens: number;
  /** Hard material allowance after the caller's protocol/output reserves. */
  hardInputTokens: number;
  /** Mandatory text outside the selectable candidates. Count it exactly once. */
  fixedTokens?: number;
}
export interface ContextActivationReceipt {
  id: string;
  placement: ContextActivationPlacement | 'dormant';
  reason: ContextActivationReason;
  reasons: ContextActivationReason[];
  tokens: number;
  /** Deterministic lexical ranking, never a calibrated relevance probability. */
  score: number;
  version: string;
  purpose?: ContextActivationPurpose;
  sourceIds?: string[];
}
export interface ContextActivationPlan {
  background: string[];
  focus: string[];
  dormant: string[];
  receipts: ContextActivationReceipt[];
  /** Candidate tokens only; fixedTokens are included in totalTokens. */
  selectedTokens: number;
  totalTokens: number;
  /** All mandatory material, including fixedTokens. */
  requiredTokens: number;
  softOverflowTokens: number;
  hardOverflowTokens: number;
  continuation: ContextActivationPrevious[];
}

const MINUTE = 60_000;
const CONTINUATION_LIMIT = 30 * MINUTE;
const PLACEMENTS = new Set(['background', 'focus']);
const PURPOSES = new Set(['fact_check', 'relationship_background', 'behavior_guidance', 'recollection', 'orientation']);
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function integer(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`${field} must be a nonnegative safe integer`);
}
function anchor(value: unknown, field: string): string {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw new Error(`${field} must be text`);
  return value;
}
function fingerprint(candidate: ContextActivationCandidate): string {
  return createHash('sha256').update(JSON.stringify([
    candidate.version ?? null, candidate.text, candidate.placement,
    [...new Set(candidate.sourceIds ?? [])].sort(compareId),
  ])).digest('hex');
}
function lexical(text: string, terms: readonly string[]): number {
  return terms.reduce((sum, term) => sum + (text.includes(term) ? Math.min(term.length, 6) : 0), 0);
}
const bounded = (score: number) => score / (1 + score);

/** Required candidates always survive soft selection. If they exceed the hard
 * allowance, hardOverflowTokens is nonzero: the caller MUST stop or obtain a
 * larger valid budget, rather than quietly omitting or truncating those inputs.
 * Optional entries are selected whole; a large skipped entry does not prevent
 * a later small one fitting. No new prose or factual interpretation is made. */
export function planContextActivation(request: ContextActivationRequest): ContextActivationPlan {
  integer(request.now, 'now');
  integer(request.attentionTokens, 'attentionTokens');
  integer(request.hardInputTokens, 'hardInputTokens');
  const fixedTokens = request.fixedTokens ?? 0;
  integer(fixedTokens, 'fixedTokens');
  if (!request.anchors || typeof request.anchors !== 'object' || Array.isArray(request.anchors)) throw new Error('anchors must be an object');
  if (!Array.isArray(request.candidates)) throw new Error('candidates must be an array');
  const intentions = request.anchors.intentions;
  if (intentions !== undefined && typeof intentions !== 'string' && (!Array.isArray(intentions) || intentions.some(item => typeof item !== 'string'))) throw new Error('intentions must be text or an array of text');
  const queries = [
    anchor(request.anchors.currentInput, 'currentInput'),
    anchor(request.anchors.currentProblem, 'currentProblem'),
    typeof intentions === 'string' ? intentions : intentions?.join('\n') ?? '',
    anchor(request.anchors.situation, 'situation'),
  ].map(text => evidenceTerms(text));
  const previous = new Map<string, ContextActivationPrevious>();
  if (request.previous !== undefined && !Array.isArray(request.previous)) throw new Error('previous must be an array');
  for (const item of request.previous ?? []) {
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.version !== 'string' || !item.version || !PLACEMENTS.has(item.placement)) throw new Error('invalid previous activation');
    integer(item.selectedAt, 'previous.selectedAt');
    if (previous.has(item.id)) throw new Error('duplicate previous activation id');
    previous.set(item.id, item);
  }
  const seen = new Set<string>();
  const ranked = request.candidates.map((candidate: ContextActivationCandidate) => {
    if (!candidate || typeof candidate.id !== 'string' || !candidate.id || typeof candidate.text !== 'string' || !PLACEMENTS.has(candidate.placement)) throw new Error('invalid activation candidate');
    if (seen.has(candidate.id)) throw new Error('duplicate activation candidate id');
    seen.add(candidate.id);
    integer(candidate.tokens, 'candidate.tokens');
    if (candidate.at !== undefined) integer(candidate.at, 'candidate.at');
    for (const field of ['required', 'current'] as const) if (candidate[field] !== undefined && typeof candidate[field] !== 'boolean') throw new Error(`candidate.${field} must be boolean`);
    if (candidate.version !== undefined && (typeof candidate.version !== 'string' || !candidate.version)) throw new Error('candidate.version must be nonempty text');
    if (candidate.purpose !== undefined && !PURPOSES.has(candidate.purpose)) throw new Error('invalid activation purpose');
    if (candidate.sourceIds !== undefined && (!Array.isArray(candidate.sourceIds) || candidate.sourceIds.some((id: unknown) => typeof id !== 'string' || !id))) throw new Error('candidate.sourceIds must contain source names');
    const version = fingerprint(candidate), prior = previous.get(candidate.id);
    const same = prior?.version === version && prior.placement === candidate.placement && prior.selectedAt <= request.now ? prior : undefined;
    const age = same ? request.now - same.selectedAt : CONTINUATION_LIMIT;
    // Bounded inertia expires from the first selection, even after many turns.
    const continuation = same && age < CONTINUATION_LIMIT ? .6 * (1 - age / CONTINUATION_LIMIT) : 0;
    const recency = candidate.at === undefined ? 0 : .2 / (1 + Math.max(0, request.now - candidate.at) / (30 * MINUTE));
    const matches = queries.map(terms => lexical(candidate.text.toLocaleLowerCase('en-US'), terms));
    const matched = matches.findIndex(value => value > 0);
    const tier = candidate.current ? 6 : candidate.required ? 5 : matched < 0 ? 0 : 4 - matched;
    const reasons: ContextActivationReason[] = [];
    if (candidate.current) reasons.push('current');
    if (candidate.required) reasons.push('required');
    const anchorReasons: ContextActivationReason[] = ['current_input', 'current_problem', 'intention', 'situation'];
    matches.forEach((value, index) => { if (value > 0) reasons.push(anchorReasons[index]); });
    if (continuation) reasons.push('continuation');
    if (candidate.placement === 'background') reasons.push('background');
    if (recency) reasons.push('recent');
    if (!reasons.length) reasons.push('available');
    // Explicit relevance tiers always outrank inertia or freshness. Their bounded
    // fractional tie-breakers cannot turn a zero-hit detail into current evidence.
    const score = tier * 10 + (matched < 0 ? 0 : bounded(matches[matched])) * 3
      + continuation + recency + (candidate.placement === 'background' ? .3 : 0);
    return { candidate, version, same, score, reasons, mandatory: candidate.current === true || candidate.required === true };
  }).sort((a, b) => b.score - a.score || compareId(a.candidate.id, b.candidate.id));

  const plan: ContextActivationPlan = { background: [], focus: [], dormant: [], receipts: [], selectedTokens: 0,
    totalTokens: fixedTokens, requiredTokens: fixedTokens, softOverflowTokens: 0, hardOverflowTokens: 0, continuation: [] };
  for (const row of ranked) if (row.mandatory) plan.requiredTokens += row.candidate.tokens;
  if (!Number.isSafeInteger(plan.requiredTokens)) throw new Error('required token total exceeds safe integer range');
  const softLimit = Math.min(request.attentionTokens, request.hardInputTokens);
  for (const { candidate, version, same, score, reasons, mandatory } of ranked) {
    const fits = plan.totalTokens + candidate.tokens <= softLimit;
    const selected = mandatory || fits;
    const placement = selected ? candidate.placement : 'dormant';
    const omittedReason = plan.totalTokens + candidate.tokens > request.hardInputTokens ? 'hard_budget' : 'attention_budget';
    const receipt: ContextActivationReceipt = { id: candidate.id, placement, reason: selected ? reasons[0] : omittedReason,
      reasons: selected ? [...reasons] : [...reasons, omittedReason], tokens: candidate.tokens, score, version,
      ...(candidate.purpose ? { purpose: candidate.purpose } : {}),
      ...(candidate.sourceIds ? { sourceIds: [...candidate.sourceIds] } : {}) };
    plan.receipts.push(receipt);
    if (selected) {
      plan[candidate.placement].push(candidate.id);
      plan.selectedTokens += candidate.tokens;
      plan.totalTokens += candidate.tokens;
      plan.continuation.push({ id: candidate.id, version, selectedAt: same?.selectedAt ?? request.now, placement: candidate.placement });
    } else plan.dormant.push(candidate.id);
  }
  if (!Number.isSafeInteger(plan.totalTokens)) throw new Error('selected token total exceeds safe integer range');
  plan.softOverflowTokens = Math.max(0, plan.totalTokens - request.attentionTokens);
  plan.hardOverflowTokens = Math.max(0, plan.totalTokens - request.hardInputTokens);
  return plan;
}
