import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { prepareCharacterPrompt, validateCharacterModelTurn, validateCharacterTurn } from '../src/character-narrative.ts';
import { validateLocationCommit } from '../src/character-location.ts';
import { PERCEPTION_MAX_AGE_MS, narrativeClock } from '../src/narrative-time.ts';
import type { CharacterContext, CharacterTurn, NovelEntry } from '../src/narrative-types.ts';
const NOW = Date.UTC(2026, 8, 23, 6);
const quote = '眼前是印刷店门口的台阶和熟悉的招牌，双脚正站在门边。';
function context(): CharacterContext {
  return { instanceId: 'isolated-location', now: NOW, trigger: { id: 'observation-fixture', kind: 'observation', createdAt: NOW, body: { observations: [{ id: 'perception-fixture', text: quote }] } },
    persona: { id: 'fixture', version: 1, name: '测试角色', identity: '摄影师', background: '住在海边。', personality: ['安静'], values: ['诚实'], desires: ['创作'],
      timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialGoals: [], initialEmotion: { valence: 0, arousal: .2, energy: .8 } },
    state: { version: 1, updatedAt: NOW, emotion: { valence: 0, arousal: .2, energy: .8 }, relationship: { trust: .3, familiarity: .2, affinity: .1 }, goals: [] },
    memories: [], recentMessages: [], availableTools: ['read_note'],
    narrative: { sleeping: false, cast: [], mind: { location: '街边', focus: '散步', intentions: [], updatedAt: NOW - 60_000,
      confirmedAt: { location: NOW - 60_000 }, drives: { curiosity: .3, shareDesire: .3, socialNeed: .2 } }, recentExperience: [] } };
}
const turn = (): CharacterTurn => ({ psychology: { text: '看清楚了，已经走到门口。', location: '印刷店门口', locationEvidence: [{ text: quote }] }, speech: [], actions: [], nextWakeMinutes: 10 });
function entry(kind: NovelEntry['kind'], text = quote, at = NOW - 1000): NovelEntry {
  return { id: 'source-' + kind, seq: 1, at, author: kind === 'perception' ? 'perception' : kind === 'user_message' ? 'user' : 'character', kind,
    text, knownBy: ['character'], sourceEventId: 'event-' + kind, sourceIds: [], details: { sense: 'sight' } };
}
function fixture(t: any, at = NOW - 1000) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-location-')), store = new Store(join(root, 'instance')), ctx = context();
  store.set('config', { id: ctx.instanceId, provider: 'demo', paused: false, clock: 'test', testNow: NOW, maxDailyCalls: 80 });
  store.set('persona', ctx.persona); store.set('state', ctx.state); store.set('narrative_mind', ctx.narrative.mind);
  const { seq: _seq, ...draft } = { ...entry('perception', quote, at), id: 'perception-fixture' }; const perceived = appendNovel(store, draft);
  ctx.narrative.recentExperience = [perceived];
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, ctx, perceived };
}

test('fresh actual perception can confirm location without fabricating a same-turn embodied action or exposing IDs', () => {
  const ctx = context(), prepared = prepareCharacterPrompt(ctx), input = turn();
  assert.deepEqual(validateCharacterModelTurn(input, ctx).turn.psychology.locationEvidence, input.psychology.locationEvidence);
  assert.equal(validateCharacterTurn(input, ctx).turn.psychology.location, '印刷店门口');
  assert.doesNotMatch(prepared.prompt, /perception-fixture|observation-fixture/);
  assert.deepEqual(input.actions, []);
  ctx.reflection = { mode: 'shallow' };
  assert.equal(validateCharacterModelTurn(input, ctx).turn.psychology.location, '印刷店门口');
});

test('a direct bodily action neither proves arrival nor refreshes a stale same-location claim', () => {
  const ctx = context(), input = turn(); delete input.psychology.locationEvidence;
  input.actions = [{ kind: 'embodied', mode: 'self', outcome: 'direct', text: '走到印刷店门口，抬头微笑。' }];
  assert.throws(() => validateCharacterTurn(input, ctx), /locationEvidence/);
  input.psychology.location = ctx.narrative.mind.location; input.psychology.confirmFields = ['location'];
  assert.throws(() => validateCharacterTurn(input, ctx), /locationEvidence/);
  delete input.psychology.location; delete input.psychology.confirmFields;
  input.actions = [{ kind: 'embodied', mode: 'self', outcome: 'direct', text: '抬头微笑，换个更舒服的站姿。' }];
  assert.equal(validateCharacterTurn(input, ctx).turn.actions[0]?.kind, 'embodied');
  assert.equal(validateCharacterTurn({ ...input, psychology: { text: '仍在原处。', location: ctx.narrative.mind.location } }, ctx).turn.psychology.location, ctx.narrative.mind.location);
});

test('self prose, dreams, user claims, raw world text and successful file reads cannot authorize physical location', () => {
  for (const kind of ['embodied', 'speech', 'psychology', 'dream', 'user_message', 'world', 'tool_result'] as const) {
    const ctx = context(); ctx.trigger = { id: 'wake', kind: 'wake', body: {}, createdAt: NOW };
    ctx.narrative.recentExperience = [{ ...entry(kind), ...(kind === 'tool_result' ? { details: { tool: 'read_note', status: 'succeeded', output: { content: quote } } } : {}) }];
    assert.throws(() => validateCharacterModelTurn(turn(), ctx), /实际看到的原文/);
  }
});

test('missing, invented, old and already-confirmed perception quotes fail instead of borrowing authority from an action', () => {
  const input = turn(); input.psychology.locationEvidence = [{ text: '根本没有看见的另一地点' }];
  assert.throws(() => validateCharacterModelTurn(input, context()), /实际看到的原文/);
  for (const at of [NOW - PERCEPTION_MAX_AGE_MS - 1, NOW - 60_000]) {
    const ctx = context(); ctx.trigger = { id: 'wake', kind: 'wake', body: {}, createdAt: NOW }; ctx.narrative.recentExperience = [entry('perception', quote, at)];
    assert.throws(() => validateCharacterModelTurn(turn(), ctx), /上次确认之后/);
  }
  assert.throws(() => validateCharacterTurn({ ...turn(), psychology: { text: '没有提交位置。', locationEvidence: [{ text: quote }] } }, context()), /只能随/);
  assert.throws(() => validateCharacterTurn({ ...turn(), psychology: { ...turn().psychology, locationEvidence: [{ text: quote, id: 'hidden-engineering-id' }] } }, context()), /不填写编号/);
});

test('repeated visible passages require displayed occurrence time to select the actual perception', () => {
  const ctx = context(); ctx.trigger = { id: 'wake', kind: 'wake', body: {}, createdAt: NOW };
  ctx.narrative.recentExperience = [entry('perception', quote, NOW - 2000), { ...entry('perception', quote, NOW - 1000), id: 'second-perception', seq: 2 }];
  assert.throws(() => validateCharacterModelTurn(turn(), ctx), /多次感知/);
  const input = turn(); input.psychology.locationEvidence![0]!.at = narrativeClock(ctx.persona.timezone, NOW - 1000).localDateTime;
  assert.doesNotThrow(() => validateCharacterModelTurn(input, ctx));
});

test('commit rechecks actual visible source, original scene time and current location snapshot', t => {
  const { store, ctx, perceived } = fixture(t), prepared = prepareCharacterPrompt(ctx);
  assert.doesNotThrow(() => validateLocationCommit(store, turn().psychology, ctx, prepared, NOW));
  assert.throws(() => validateLocationCommit(store, turn().psychology, ctx, prepared, NOW + PERCEPTION_MAX_AGE_MS), /已过期/);
  store.set('narrative_mind', { ...ctx.narrative.mind, location: '其他位置' });
  assert.throws(() => validateLocationCommit(store, turn().psychology, ctx, prepared, NOW), /思考期间已变化/);
  store.set('narrative_mind', ctx.narrative.mind);
  store.db.prepare('INSERT INTO memory_suppressed_sources(source_id,key,created_at) VALUES (?,?,?)').run(perceived.id, 'location-fixture', NOW);
  assert.throws(() => validateLocationCommit(store, turn().psychology, ctx, prepared, NOW), /已不可见/);
});

test('a queued current notification cannot rejuvenate an old perception at commit', t => {
  const { store, ctx } = fixture(t, NOW - 120_000);
  ctx.narrative.recentExperience = [];
  const prepared = prepareCharacterPrompt(ctx);
  assert.doesNotThrow(() => validateCharacterModelTurn(turn(), ctx));
  assert.throws(() => validateLocationCommit(store, turn().psychology, ctx, prepared, NOW), /已过期/);
});
