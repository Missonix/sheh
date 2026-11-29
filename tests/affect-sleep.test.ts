import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { Kernel } from '../src/kernel.ts';
import { createInitialState } from '../src/domain.ts';
import { applyAffectUpdate, seedAffect } from '../src/affect.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { prepareCharacterPrompt, validateCharacterTurn } from '../src/character-narrative.ts';
import { jevConfig } from '../src/jev.ts';
import { reflectionConfig } from '../src/fast-reflection.ts';
import type { NarrativeProvider } from '../src/narrative-types.ts';

const MINUTE = 60_000;
const at = Date.parse('2026-09-21T07:00:00Z');
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-affect-sleep-'));
  let store = new Store(root);
  store.set('persona', JSON.parse(readFileSync(resolve('characters/linche.json'), 'utf8')));
  store.set('config', { id: 'sleeper', provider: 'demo', paused: false, clock: 'test', testNow: at });
  const initial = createInitialState(store.persona, at);
  initial.emotion = { valence: -0.3, arousal: 0.75, energy: 0.65 };
  initial.affect = applyAffectUpdate(seedAffect(initial.emotion, store.persona.initialEmotion, at), {
    condition: { stress: 0.8, tension: 0.8, rumination: 0.7, attentionLoad: 0.5, focus: '想着尚未完成的作品', reason: '工作期限临近。' },
  }, at);
  store.set('state', initial);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { get store() { return store; }, restart() { store.close(); store = new Store(root); } };
}

test('new sleep uses time-evolved tension, preserved rumination and current arousal without mutating stored state', t => {
  const { store } = fixture(t), now = at + 45 * MINUTE, before = store.state;
  const resting = commitRestAction(store, { kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '把工作留到醒后再继续。' }, 'sleep-request', 'rest-run', now);
  close(resting.factors.tension, 0.4);
  close(resting.factors.rumination, 0.7);
  close(resting.factors.arousal, store.persona.initialEmotion.arousal + (0.75 - store.persona.initialEmotion.arousal) * Math.pow(0.5, 45 / 180));
  assert.deepEqual(store.state, before, 'snapshot calculation must not write a newly settled mood or invent resolution');
  assert.equal(store.state.affect!.condition!.stress, 0.8);
  assert.equal(store.state.affect!.condition!.attentionLoad, 0.5);
});

test('explicit zero sleep factors override persistent concerns while omitted factors still inherit them', t => {
  const zero = fixture(t).store, partial = fixture(t).store;
  const now = at + 45 * MINUTE;
  const clear = commitRestAction(zero, { kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '此刻已放松下来。', sleepFactors: { tension: 0, rumination: 0 } }, 'clear', 'same-curve', now);
  assert.equal(clear.factors.tension, 0); assert.equal(clear.factors.rumination, 0);
  const mixed = commitRestAction(partial, { kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '身体放松，但还在想事情。', sleepFactors: { tension: 0 } }, 'partial', 'same-curve', now);
  assert.equal(mixed.factors.tension, 0); assert.equal(mixed.factors.rumination, 0.7);
  assert.ok(mixed.settlingMinutes > clear.settlingMinutes);
  assert.equal(zero.state.affect!.condition!.rumination, 0.7, 'explicit sleep factors do not rewrite the persisted psychological state');
});

test('an existing sleep curve keeps its original seed and factors across affect changes and restart', t => {
  const f = fixture(t), now = at + 45 * MINUTE;
  const started = commitRestAction(f.store, { kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '休息。' }, 'sleep', 'frozen-curve', now);
  const inspectAt = started.asleepAt! + 35 * MINUTE;
  const snapshot = sleepSnapshot(f.store, inspectAt);
  const curve = (f.store.db.prepare('SELECT curve_json FROM character_rest WHERE id=?').get(started.periodId!) as { curve_json: string }).curve_json;
  const state = f.store.state;
  state.affect = applyAffectUpdate(state.affect, { condition: { stress: 0, tension: 0, rumination: 0, attentionLoad: 0, reason: '用于隔离验证的状态更新。' } }, inspectAt);
  state.updatedAt = inspectAt; f.store.set('state', state);
  assert.deepEqual(sleepSnapshot(f.store, inspectAt), snapshot);
  assert.equal((f.store.db.prepare('SELECT curve_json FROM character_rest WHERE id=?').get(started.periodId!) as { curve_json: string }).curve_json, curve);
  f.restart();
  assert.deepEqual(sleepSnapshot(f.store, inspectAt), snapshot);
  assert.equal((f.store.db.prepare('SELECT curve_json FROM character_rest WHERE id=?').get(started.periodId!) as { curve_json: string }).curve_json, curve);
});

test('kernel real-provider configuration seeds legacy mood once and hides carryover from the role', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ssai-affect-kernel-'));
  const kernel = new Kernel(root, {
    jevConfig: jevConfig({ SSAI_JEV_MODE: 'off' }), reflectionConfig: reflectionConfig({ SSAI_REFLECTION_MODE: 'off' }),
    jev: { judge: async () => { throw new Error('This isolated test must not call a judgment provider'); } },
  });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  // The real-provider branch is exercised with a fully injected local provider.
  // Freeze only this kernel's clock; no credentials, network, or live data is used.
  await kernel.init({ id: 'role', personaPath: resolve('characters/linche.json'), provider: 'openclaw', clock: 'real' });
  kernel.now = () => at;
  const store = kernel.store('role');
  const initial = createInitialState(store.persona, at);
  initial.emotion = { valence: -0.65, arousal: 0.85, energy: 0.55 };
  store.set('state', initial); migrateNarrative(store, at);
  store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
  store.set('next_wake_at', at + 86_400_000); store.set('next_narrative_at', at + 86_400_000);
  const seen: Array<Record<string, any>> = [];
  const provider: NarrativeProvider = {
    narrate: async () => { throw new Error('No narrator request is expected'); },
    perceive: async () => { throw new Error('No perception request is expected'); },
    decideCharacter: async context => {
      assert.ok(context.state.affect?.carryover, 'legacy residual stays in the host state');
      const projected = prepareCharacterPrompt(context).input; seen.push(projected);
      assert.equal(JSON.stringify(projected).includes('carryover'), false);
      close(projected.state.emotion.valence, initial.emotion.valence);
      close(projected.state.emotion.arousal, initial.emotion.arousal);
      return validateCharacterTurn({
        psychology: { text: '听到提醒后，仍在意手头未完成的作品。', affect: { condition: { stress: 0.7, reason: '还有作品需要完成。' } } },
        speech: [], actions: [], nextWakeMinutes: 120, conversation: { next: 'finish' },
      }, context);
    },
  };
  kernel.narrativeProviders.set('role', provider);
  for (const text of ['还有作品要完成吧。', '那先忙手上的事。']) {
    const sent = await kernel.dispatch('send', { id: 'role', text }) as { eventId: string };
    await kernel.tickInstance('role');
    assert.equal((store.db.prepare('SELECT status FROM events WHERE id=?').get(sent.eventId) as { status: string }).status, 'done');
    close(store.state.emotion.valence, initial.emotion.valence);
    close(store.state.emotion.arousal, initial.emotion.arousal);
    assert.equal(store.state.affect!.condition!.stress, 0.7);
    assert.deepEqual(store.state.affect!.episodes, [], 'legacy mood is not fabricated into authored emotional episodes');
  }
  assert.equal(seen.length, 2);
});
