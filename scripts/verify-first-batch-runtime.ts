/** Read-only consistent live backups, then isolated Store migration and prompt
 * assembly. No model/provider, message delivery, scheduler, or live Store. */
import assert from 'node:assert/strict';
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Store } from '../src/store.ts';
import { applyWorkingContext } from '../src/working-context.ts';
import { characterNarrativeContext } from '../src/narrative-store.ts';
import { selectMemories } from '../src/memory-store.ts';
import { selectCognition } from '../src/cognition-store.ts';
import { understandingContext } from '../src/understanding.ts';
import { relationshipContext } from '../src/relationship.ts';
import { experienceThreadsContext } from '../src/experience-threads.ts';
import { commonGroundContext } from '../src/common-ground.ts';
import { behaviorContinuityContext } from '../src/behavior-continuity.ts';
import { phoneAttentionContext } from '../src/focus-state.ts';
import { evolveNarrativeState } from '../src/sleep-state.ts';
import { visibleAffect } from '../src/subjective-runtime.ts';
import { currentConversation } from '../src/conversation.ts';
import { listReminders } from '../src/reminders.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { currentExchangeSources } from '../src/current-situation.ts';
import { characterPendingActions, assertPendingActionReceiptsCurrent } from '../src/action-outcomes.ts';
import { resolveFullMemoryEvidence } from '../src/memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from '../src/memory-lifecycle.ts';
import { captureKnowledgeRevisionSignature, assertKnowledgeRevisionSignatureCurrent } from '../src/knowledge-revisions.ts';
import { messageIsRead } from '../src/message-awareness.ts';
import type { CharacterContext, NovelEntry } from '../src/narrative-types.ts';

const protectedTables = ['messages', 'narrative_entries', 'reminders', 'reminder_requests', 'events', 'runs', 'actions',
  'character_calls', 'memories', 'memory_items', 'understanding_journal', 'relationship_journal',
  'experience_thread_journal', 'common_ground_journal', 'behavior_journal', 'embodied_action_outcomes', 'life_experiences'];
function snapshot(db: DatabaseSync) {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name: string}[]).map(row => row.name));
  const protectedHistory = Object.fromEntries(protectedTables.filter(table => tables.has(table)).map(table => {
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
    return [table, {count: rows.length, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex')}];
  }));
  const intentions = db.prepare("SELECT key,value FROM meta WHERE key='narrative_intention_records_v1'").all();
  return {...protectedHistory, intention_lifecycle: {count: intentions.length,
    hash: createHash('sha256').update(JSON.stringify(intentions)).digest('hex')}};
}
function contextFor(store: Store, now: number): CharacterContext {
  const narrative = characterNarrativeContext(store, now);
  const query = JSON.stringify({focus: narrative.mind.focus, intentions: narrative.mind.intentions, location: narrative.mind.location});
  const reminders = listReminders(store, 1000), episode = currentConversation(store);
  const context: CharacterContext = {
    instanceId: store.config.id, now, persona: store.persona, state: evolveNarrativeState(store, store.state, now),
    trigger: {id: 'workspace-projection', kind: 'wake', body: {}, createdAt: now}, narrative,
    memories: [], recentMessages: [], availableTools: [],
    conversation: {enabled: true, inboundRevision: store.get<number>('conversation_inbound_revision') ?? 0,
      episode: episode ?? null, preferredScope: episode?.reflectionScope ?? 'normal', maxAutomaticSteps: 8,
      newerInputs: [], newerInputCount: 0},
    memoryContext: selectMemories(store, query, now), cognition: selectCognition(store, query, now),
    understandings: understandingContext(store, query, now), relationships: relationshipContext(store, query, now),
    experienceThreads: experienceThreadsContext(store, query, now), commonGround: commonGroundContext(store, query, now),
    behaviorContinuity: behaviorContinuityContext(store, query, now), phoneAttention: phoneAttentionContext(store, now),
    reminders: [...reminders.filter(item => item.status === 'pending'), ...reminders.filter(item => item.status !== 'pending').slice(0, 8)],
  };
  context.state.affect = visibleAffect(store, context.state.affect, now);
  return context;
}
function eligibleExchange(store: Store, now: number): NovelEntry[] {
  const rows = store.db.prepare("SELECT seq,body FROM narrative_entries WHERE kind IN ('user_message','perception','speech') ORDER BY seq").all() as {seq: number; body: string}[];
  return rows.map(row => ({...JSON.parse(row.body), seq: row.seq}) as NovelEntry).filter(entry => {
    if (!(entry.kind === 'user_message' || entry.kind === 'perception' && entry.details?.messageAcquisition === true ||
      entry.kind === 'speech' && entry.details?.to === 'user' && entry.details?.disposition === 'stored')) return false;
    const event = store.db.prepare('SELECT kind,status FROM events WHERE id=?').get(entry.sourceEventId) as {kind: string; status: string} | undefined;
    // Passive projection does not adopt a currently processing direct message.
    if (event?.kind === 'user_message' && event.status !== 'done') return false;
    return sourceAllowsAutomaticRecall(store, entry.id, now) && !!resolveFullMemoryEvidence(store, entry.id, now);
  });
}

const temporary = mkdtempSync(join(tmpdir(), 'ssai-first-batch-runtime-'));
const root = resolve('.ssai/instances'), results: Record<string, unknown>[] = [];
try {
  for (const id of readdirSync(root).sort()) {
    const original = join(root, id, 'state.sqlite'); if (!existsSync(original)) continue;
    const destination = join(temporary, id); mkdirSync(destination, {mode: 0o700});
    const live = new DatabaseSync(original, {readOnly: true});
    try { await backup(live, join(destination, 'state.sqlite')); } finally { live.close(); }
    const cognition = resolve('cognition', id);
    if (existsSync(cognition)) cpSync(cognition, join(destination, 'cognition'), {recursive: true});
    const read = new DatabaseSync(join(destination, 'state.sqlite'), {readOnly: true});
    const before = snapshot(read); read.close();
    const store = new Store(destination), now = Date.now();
    try {
      const signature = captureKnowledgeRevisionSignature(store, now), started = performance.now();
      const context = contextFor(store, now);
      const latestAvailableExchange = currentExchangeSources(eligibleExchange(store, now));
      applyWorkingContext(store, context);
      const prepared = prepareCharacterPrompt(context);
      const assemblyMs = Math.round((performance.now() - started) * 100) / 100;
      const selected = new Set(prepared.materialSelection.experienceIds);
      const pinnedExchange = currentExchangeSources(context.narrative.recentExperience);
      assert(pinnedExchange.every(source => selected.has(source)), `${id}: final fitting dropped the selected latest exchange`);
      assert(latestAvailableExchange.every(source => selected.has(source)), `${id}: current workspace omitted the latest eligible known exchange: ${JSON.stringify(latestAvailableExchange.filter(source => !selected.has(source)).map(source => {
        const row = store.db.prepare('SELECT seq,occurred_at,kind FROM narrative_entries WHERE id=?').get(source);
        const workspace = store.db.prepare('SELECT i.id,i.status,i.kind,i.category,l.reason FROM working_memory_sources s JOIN working_memory_items i ON i.id=s.item_id LEFT JOIN working_memory_lifecycle l ON l.item_id=i.id WHERE s.source_id=?').get(source);
        return {id: source, ...row, inWorkspace: context.narrative.recentExperience.some(entry => entry.id === source), workspace};
      }))}`);
      const pending = characterPendingActions(store, now);
      assert(prepared.pendingActionReceipts, `${id}: prepared prompt omitted pending action receipt capture`);
      assert.equal(prepared.pendingActionReceipts.length, pending.length, `${id}: pending receipt count differs from supplied context`);
      assertPendingActionReceiptsCurrent(store, prepared.pendingActionReceipts, now);
      for (const item of pending) {
        const row = store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(item.id) as {body: string};
        const entry = JSON.parse(row.body) as NovelEntry;
        assert.equal(entry.kind, 'embodied'); assert.equal(entry.author, 'character');
        assert.equal(entry.details?.disposition, 'attempt'); assert(entry.knownBy.includes('character'));
        assert(resolveFullMemoryEvidence(store, item.id, now)); assert(sourceAllowsAutomaticRecall(store, item.id, now));
        assert.equal(item.text, entry.details?.attemptText ?? entry.text);
      }
      const visiblePending = (prepared.input.pendingActions ?? []) as Record<string, unknown>[];
      assert.equal(visiblePending.length, pending.length);
      assert(visiblePending.every(item => Object.keys(item).every(key => ['text', 'note', 'startedAt', 'feedback', 'feedbackOmitted'].includes(key))), `${id}: pending actions expose host metadata`);
      for(const item of visiblePending)for(const feedback of (item.feedback??[]) as Record<string,unknown>[])assert(Object.keys(feedback).every(key=>['text','at','acquiredAt','sense'].includes(key)),`${id}: feedback exposes host metadata`);
      const unreadEvents = new Set((store.db.prepare("SELECT id FROM events WHERE kind='user_message'").all() as {id: string}[])
        .filter(row => !messageIsRead(store, row.id, now)).map(row => row.id));
      assert(context.narrative.recentExperience.every(entry => !unreadEvents.has(entry.sourceEventId)), `${id}: unread input entered workspace`);
      for (const source of selected) {
        const row = store.db.prepare('SELECT source_event_id FROM narrative_entries WHERE id=?').get(source) as {source_event_id: string} | undefined;
        assert(!row || !unreadEvents.has(row.source_event_id), `${id}: unread input entered final material`);
      }
      assertKnowledgeRevisionSignatureCurrent(store, signature, now);
      assert.deepEqual(snapshot(store.db), before, `${id}: migration or passive assembly changed protected history`);
      const integrity = Object.values(store.db.prepare('PRAGMA integrity_check').get() ?? {})[0];
      assert.equal(integrity, 'ok', `${id}: database integrity failed`);
      results.push({id, historyUnchanged: true, integrity, protected: before, assemblyMs,
        context: {sleeping: context.narrative.sleeping, projectedExperienceCount: context.narrative.recentExperience.length,
          selectedExperienceCount: selected.size, latestEligibleExchangeCount: latestAvailableExchange.length,
          latestExchangeRetained: true, unreadEventCount: unreadEvents.size, unreadSourcesExcluded: true},
        pendingActions: {count: pending.length, visibleAttemptSourcesOnly: true, hostMetadataOmitted: true,
          capturedReceiptsCurrent: true, note: pending.length ? 'Verified on existing real attempt records.' : 'No real pending attempts in this snapshot; rejection paths are covered by isolated unit tests.'}});
    } finally { store.close(); }
  }
  assert(results.length > 0, 'No instance databases found for rehearsal');
  const report = {at: new Date().toISOString(), scope: 'Consistent isolated copies; passive runtime context assembly only.',
    liveStoreOpened: false, liveWrites: 0, modelCalls: 0, messagesDelivered: 0, actionsExecuted: 0, runtimeRestarted: false,
    results};
  mkdirSync(resolve('outputs'), {recursive: true});
  const output=process.argv[2]??'outputs/first-batch-runtime-verification.json';
  writeFileSync(resolve(output), JSON.stringify(report, null, 2), {mode: 0o600});
  console.log(JSON.stringify(report, null, 2));
} finally { rmSync(temporary, {recursive: true, force: true}); }
