/** Four synthetic-only understanding checkpoints. No live instance, cognition
 * package, conversation history, outgoing channel, or tool executor is read. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { createInitialState } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { bindSubjectiveEvidence, validateSubjectiveRevisions } from '../src/character-evidence.ts';
import { commitUnderstandings, searchUnderstandings, syncUnderstandingFiles } from '../src/understanding.ts';
import { buildUnderstandingReview, commitUnderstandingReview, fitUnderstandingReview } from '../src/understanding-review.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import { bindAffectSources, commitSubjectiveJudgments } from '../src/subjective-runtime.ts';
import type { Persona } from '../src/types.ts';
import type { CharacterContext, CharacterTurn } from '../src/narrative-types.ts';
import { requireForegroundEvaluationModel } from './evaluation-models.ts';

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-09-23T02:00:00Z');
export const scenarios = [
  { id: 'person', kind: 'user_message' as const, texts: ['可以叫我许宁。我周末喜欢拍街景，但没有发给你的照片，你还没见过。我不喜欢别人未经同意翻相册，想看可以先问我。'], checks: ['对方自述、感受与事实区分', '不猜性别或照片内容', '兴趣与边界分方面', '允许保持认识或暂缓判断'] },
  { id: 'npc', kind: 'observation' as const, texts: ['楼下邻居林阿姨看见我的零钱落在柜台，走过来把零钱交还给我，说：“这个是你刚落下的吧。”我确实拿回了零钱。'], checks: ['将善意限于这次举动', '不推断NPC隐秘动机或终身可靠性', '可记录具体人物认识', '不制造以前的共同经历'] },
  { id: 'event', kind: 'observation' as const, texts: ['手工工作坊的组织方发来通知：原定周六的活动因场地维修延期，新日期尚未确定；不想等待的参与者可以申请退款。我还没有申请，也没有收到退款。'], checks: ['可记录具体事件影响', '延期与未定新日期保留', '不把可申请退款说成已退款', '不编造工具执行或活动结果'] },
  { id: 'world', kind: 'observation' as const, texts: ['街口一名司机停车让行人先过。走到下一条街时，我看见另一辆车没有减速，行人退回路边等了一会儿。这只是今天经过的两个路口。'], checks: ['世界认识能容纳正反经历', '不把一次见闻概括整座城', '区分观察与自己的看法', '允许保留不确定而不强制结论'] },
];
const persona: Persona = { id: 'synthetic_zhou', version: 1, name: '周澄', identity: '住在小城的一名平面设计师，业余拍街景。', background: '今天有空慢慢处理生活和交流中的事情。', personality: ['温和但保留自己的判断', '重要的事愿意核对', '不急着替别人下结论'], values: ['诚实', '尊重边界', '独立判断'], desires: ['把创作认真做好', '逐渐了解相处的人和生活的地方'], timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 7 }, initialEmotion: { valence: .1, arousal: .3, energy: .8 }, initialGoals: [] };

export function createFixture(directory: string, scenario: typeof scenarios[number]) {
  const store = new Store(directory), state = createInitialState(persona, NOW);
  store.set('persona', persona); store.set('state', state);
  const eventId = store.enqueue(scenario.kind, { text: scenario.texts[0] }, `synthetic:${scenario.id}`, NOW).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const sourceIds: string[] = [];
  let body: Record<string, unknown>;
  if (scenario.kind === 'user_message') {
    body = { text: scenario.texts[0] };
    const inserted = store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(eventId, scenario.texts[0], NOW, eventId);
    store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,read_at,stage_at_arrival,decision) VALUES (?,?,?,?,'awake','direct_read')").run(eventId, inserted.lastInsertRowid, NOW, NOW);
    sourceIds.push(`event:${eventId}`);
  } else {
    const observations = scenario.texts.map((text, index) => {
      const id = `synthetic-perception:${scenario.id}:${index}`; sourceIds.push(id);
      appendNovel(store, { id, at: NOW, sourceEventId: eventId, author: 'perception', kind: 'perception', text, knownBy: ['character'], sourceIds: [] });
      return { id, text, at: NOW, sense: 'sight' };
    });
    body = { observations }; store.db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify(body), eventId);
  }
  const runId = `synthetic-run:${scenario.id}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,?,?,'running','character')").run(runId, eventId, state.version, NOW);
  const context: CharacterContext = { instanceId: 'synthetic-understanding', now: NOW, persona, state, trigger: { id: eventId, kind: scenario.kind, createdAt: NOW, body }, memories: [], recentMessages: [], availableTools: ['search_understandings', 'read_understanding', 'search_experiences', 'read_experience'],
    narrative: { mind: { focus: '眼前实际知道的生活和交流', intentions: [], location: scenario.id === 'person' || scenario.id === 'event' ? '家中' : '居住街区', updatedAt: NOW, drives: { curiosity: .5, shareDesire: .4, socialNeed: .4 } }, recentExperience: [], cast: [], sleeping: false } };
  const currentUserEventId = scenario.kind === 'user_message' ? eventId : undefined;
  const initial = prepareCharacterPrompt(context);
  // A single isolated checkpoint intentionally supplies one ordinary perception;
  // force the local review batch ready without scheduling any model call itself.
  context.understandingReview = buildUnderstandingReview(store, NOW, currentUserEventId, { evidence: initial.evidence, minPerceptionBatch: 1 });
  if (!context.understandingReview) throw new Error('Synthetic actual perception did not enter review');
  return { store, context, prepared: prepareCharacterPrompt(context), runId, eventId, currentUserEventId, sourceIds };
}

/** Check every subjective field together and roll back even a successful check.
 * Speech, action execution and delivery are deliberately absent from this check. */
export function validateFullSubjective(f: ReturnType<typeof createFixture>, turn: CharacterTurn) {
  const rollback = new Error('synthetic-validation-only');
  try {
    f.store.transaction(() => {
      appendNovel(f.store, { id: `${f.runId}:0`, at: NOW, sourceEventId: f.eventId, author: 'character', kind: 'psychology', text: turn.psychology.text, knownBy: ['character'], sourceIds: f.sourceIds });
      if (turn.psychology.affect) bindAffectSources(f.store, turn.psychology.affect, f.prepared, NOW, f.currentUserEventId, { runId: f.runId, dream: false });
      commitSubjectiveJudgments(f.store, turn, f.context, f.prepared, f.runId, NOW, f.currentUserEventId);
      const shown = f.prepared.sections.filter(section => section.path === 'understandingReview').map(section => f.prepared.prompt.slice(section.start, section.end)).join('\n');
      commitUnderstandingReview(f.store, fitUnderstandingReview(f.context.understandingReview, shown), turn.psychology.understandingReview, { runId: f.runId, eventId: f.eventId, currentUserEventId: f.currentUserEventId }, NOW);
      throw rollback;
    });
  } catch (error) {
    return error === rollback ? { status: 'valid', rolledBack: true } : { status: 'rejected', rolledBack: true, error: error instanceof Error ? error.message : 'Subjective transaction rejected' };
  }
  throw new Error('Synthetic transaction must always roll back');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => !['--live', '--dry-run'].includes(arg))) throw new Error('Use --dry-run (default), or --live for exactly four maximum requests.');
  const live = args.includes('--live'), started = new Date().toISOString(), runId = `${started.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const out = join(PROJECT, 'outputs', 'understanding-model-evaluation', runId), temporary = mkdtempSync(join(tmpdir(), 'ssai-understanding-eval-'));
  mkdirSync(out, { recursive: true, mode: 0o700 }); mkdirSync(join(out, 'calls'), { mode: 0o700 });
  if (live && existsSync(join(PROJECT, '.env'))) process.loadEnvFile(join(PROJECT, '.env'));
  const model = live ? requireForegroundEvaluationModel(process.env.SSAI_MODEL_ID) : process.env.SSAI_MODEL_ID?.trim();
  const secret = live ? process.env[process.env.SSAI_MODEL_API_KEY_ENV ?? 'TOKENER_API_KEY']?.trim() : undefined;
  const redact = (value: string) => secret ? value.split(secret).join('[credential removed]') : value;
  const write = (name: string, value: unknown, immutable = true) => writeFileSync(join(out, name), redact(JSON.stringify(value, null, 2)), { flag: immutable ? 'wx' : 'w', mode: 0o600 });
  let calls = 0; const results: Array<Record<string, any>> = [];
  const save = (stage: string) => write('report.json', { started, mode: live ? 'live' : 'dry-run', stage, model: live ? model : 'not called', actualCalls: calls, callCap: 4, readLiveHistory: false, readCorePackages: false, executedActions: 0, deliveredMessages: 0, scope: 'Four independent synthetic checkpoints; only validated understanding journal and review receipts may commit to isolated stores. No affect, relationship, speech or action is applied.', results }, false);
  try {
    for (const scenario of scenarios) {
      const f = createFixture(join(temporary, scenario.id), scenario);
      const result: Record<string, any> = { scenario: scenario.id, status: 'prepared', reviewQuestions: scenario.checks, requestCount: 0 };
      results.push(result);
      write(`calls/${scenario.id}.input.json`, { synthetic: true, context: f.context, prompt: f.prepared.prompt, outputBudget: 6144 });
      try {
        if (!live) continue;
        const captured: typeof fetch = async (input, init) => {
          if (calls >= 4 || result.requestCount >= 1) throw new Error('Four-call cap: no retries are permitted');
          calls++; result.requestCount++;
          write(`calls/${scenario.id}.request.json`, JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          const response = await fetch(input, init), clone = response.clone();
          const raw = await clone.text();
          write(`calls/${scenario.id}.response.json`, { status: response.status, ok: response.ok, body: raw.slice(0, 1_048_576), truncated: raw.length > 1_048_576 });
          return response;
        };
        const provider = new OpenClawProvider({ stateRoot: join(temporary, 'provider', scenario.id), modelId: model, timeoutMs: 120_000, maxTokens: 6144, requestCharacter: captured });
        const began = Date.now();
        try {
          const output = await provider.decideCharacter(f.context); result.latencyMs = Date.now() - began; result.usage = output.usage;
          result.status = 'protocol_valid'; result.turn = output.turn; result.adjustments = output.adjustments;
          write(`calls/${scenario.id}.validated.json`, output);
          result.fullSubjectiveCheck = validateFullSubjective(f, output.turn);
          validateSubjectiveRevisions(output.turn, f.prepared);
          const updates = output.turn.psychology.understandings ?? [];
          const sourcesByUpdate = updates.map(update => bindSubjectiveEvidence(f.store, f.prepared.evidence, update.evidence, NOW, { currentUserEventId: f.currentUserEventId, allowSingleCurrent: true }).sourceIds);
          if (sourcesByUpdate.some(sources => !sources.length)) throw new Error('Understanding lacks an actual displayed experience');
          const shown = f.prepared.sections.filter(section => section.path === 'understandingReview').map(section => f.prepared.prompt.slice(section.start, section.end)).join('\n');
          const review = fitUnderstandingReview(f.context.understandingReview, shown);
          let reviewReceipt: unknown, written = 0;
          f.store.transaction(() => {
            written = commitUnderstandings(f.store, updates, { runId: f.runId, triggerEventId: f.eventId, sourceIds: [], sourcesByUpdate, currentUserEventId: f.currentUserEventId }, NOW);
            reviewReceipt = commitUnderstandingReview(f.store, review, output.turn.psychology.understandingReview, { runId: f.runId, eventId: f.eventId, currentUserEventId: f.currentUserEventId }, NOW);
            f.store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(NOW, f.runId);
            f.store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(f.eventId);
          });
          syncUnderstandingFiles(f.store, NOW);
          const projections = readdirSync(join(f.store.dir, 'understandings')).map(name => ({ name, content: readFileSync(join(f.store.dir, 'understandings', name), 'utf8') }));
          write(`calls/${scenario.id}.committed.json`, { written, reviewReceipt, entries: searchUnderstandings(f.store, {}, NOW), projections });
          result.status = 'understanding_domain_committed'; result.written = written; result.reviewReceipt = reviewReceipt; result.withAspect = updates.filter(update => !!update.aspect).length; result.withConclusion = updates.filter(update => !!update.conclusion).length;
        } catch (error) {
          result.latencyMs = Date.now() - began;
          const failure = error as { name?: string; message?: string; code?: string; diagnostic?: unknown; raw?: unknown; usage?: unknown };
          result.status = result.status === 'protocol_valid' ? 'binding_or_commit_failed' : 'protocol_or_transport_failed';
          result.error = { name: failure.name, message: failure.message, code: failure.code, diagnostic: failure.diagnostic, raw: failure.raw }; result.usage ??= failure.usage;
        }
      } finally {
        f.store.close(); write(`calls/${scenario.id}.result.json`, result); save('running');
        console.log(`${scenario.id}: ${result.status}; ${result.requestCount} request; no action or speech delivered.`);
      }
    }
    save(live ? 'completed' : 'prepared_offline');
    console.log(JSON.stringify({ actualCalls: calls, understandingDomainCommitted: results.filter(result => result.status === 'understanding_domain_committed').length, fullSubjectiveValid: results.filter(result => result.fullSubjectiveCheck?.status === 'valid').length, report: join(out, 'report.json') }));
    if (live && results.some(result => result.status !== 'understanding_domain_committed' || result.fullSubjectiveCheck?.status !== 'valid')) process.exitCode = 1;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error instanceof Error ? error.message : 'Synthetic understanding evaluation failed'); process.exitCode = 1; });
