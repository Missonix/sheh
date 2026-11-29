import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitUnderstandings, initializeUnderstandingStorage, readUnderstanding, resolveUnderstandingCorrection, searchUnderstandings, syncUnderstandingFiles, understandingContext, validateUnderstandingUpdates, type UnderstandingCommitContext, type UnderstandingUpdate } from '../src/understanding.ts';
import { retireUnderstandingEntries } from '../src/understanding-curation.ts';
import { executeUnderstandingTool, validateUnderstandingToolArgs } from '../src/understanding-tools.ts';

const NOW = Date.parse('2026-09-23T08:00:00Z');
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-understanding-multidomain-'));
  const store = new Store(dir); initializeUnderstandingStorage(store);
  store.set('persona', { timezone: 'Asia/Shanghai' });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dir };
}
function turn(store: Store, key: string, at = NOW): UnderstandingCommitContext {
  const eventId = store.enqueue('observation', { observations: [] }, key, at).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const id = `perceived:${key}`;
  appendNovel(store, { id, at, sourceEventId: eventId, author: 'perception', kind: 'perception', text: `这次实际感知到的经历：${key}`, knownBy: ['character'], sourceIds: [] });
  const runId = `thinking:${key}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId, eventId, at);
  return { runId, triggerEventId: eventId, sourceIds: [id] };
}
function finish(store: Store, context: UnderstandingCommitContext, at = NOW) {
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(context.triggerEventId);
  store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at, context.runId);
}
function accepted(store: Store, key: string, updates: UnderstandingUpdate[], at = NOW) {
  const context = turn(store, key, at);
  store.transaction(() => { commitUnderstandings(store, updates, context, at); finish(store, context, at); });
  return context;
}
function objectFile(dir: string, kind: string): string {
  const directory = join(dir, 'understandings');
  return join(directory, readdirSync(directory).find(name => name.startsWith(`${kind}-`))!);
}

test('one person can have different current understandings without the newest aspect erasing the others', t => {
  const { store, dir } = fixture(t);
  accepted(store, '认真听完解释', [{ subject: '小岚', kind: 'person', aspect: '怎样回应我的创作', text: '她听完解释，我觉得她愿意认真理解作品。', conclusion: '我愿意和她谈创作，但还不了解她的其他方面。' }]);
  accepted(store, '临时取消约定', [{ subject: '小岚', kind: 'person', aspect: '约定是否可靠', text: '她临时取消约定，我有些失落，想知道缘由。', conclusion: '这次约定没有实现；我还不知道她平时是否守约。' }], NOW + 1);
  const context = understandingContext(store, '小岚', NOW + 1);
  assert.deepEqual(new Set(context.subjects.map(subject => subject.aspect)), new Set(['怎样回应我的创作', '约定是否可靠']));
  assert.match(context.subjects.find(item => item.aspect === '怎样回应我的创作')!.latest, /愿意和她谈创作/);
  assert.equal(searchUnderstandings(store, { subject: '小岚', aspect: '怎样回应我的创作' }, NOW + 1).total, 1);
  assert.equal(searchUnderstandings(store, { query: '约定是否可靠' }, NOW + 1).entries[0].aspect, '约定是否可靠');
  syncUnderstandingFiles(store, NOW + 1);
  assert.equal(readdirSync(join(dir, 'understandings')).filter(name => name.startsWith('person-')).length, 1);
  const text = readFileSync(objectFile(dir, 'person'), 'utf8');
  const top = text.split('## 经历与认识怎样变化')[0];
  assert.match(top, /怎样回应我的创作/); assert.match(top, /约定是否可靠/);
  assert.match(top, /我愿意和她谈创作/); assert.match(top, /这次约定没有实现/);
});

test('NPCs, concrete events and beliefs about the world share evidence based storage and exact recall', t => {
  const { store, dir } = fixture(t);
  accepted(store, '邻居说明街区规则', [
    { subject: '林阿姨', kind: 'person', aspect: '愿不愿意帮忙', text: '她主动解释街区规则，我感受到善意，但这还只是一次接触。' },
    { subject: '周三的停水', kind: 'event', aspect: '造成的影响', text: '这次停水打断了计划，我以后会先留一些备用水。' },
    { subject: '澄湾街区', kind: 'world', aspect: '邻里相处', text: '这次有人耐心帮忙，使我觉得这里有值得慢慢认识的人。' },
  ]);
  assert.equal(searchUnderstandings(store, { kind: 'world' }, NOW).total, 1);
  assert.equal(readUnderstanding(store, { subject: '周三的停水', kind: 'event', aspect: '造成的影响' }, NOW).aspect, '造成的影响');
  assert.equal(executeUnderstandingTool(store, 'search_understandings', { subject: '澄湾街区', kind: 'world', aspect: '邻里相处' }, NOW).status, 'succeeded');
  assert.equal(executeUnderstandingTool(store, 'read_understanding', { subject: '周三的停水', kind: 'event', aspect: '造成的影响' }, NOW).status, 'succeeded');
  syncUnderstandingFiles(store, NOW);
  const index = readFileSync(join(dir, 'understandings', 'README.md'), 'utf8');
  assert.match(index, /## 人物/); assert.match(index, /## 世界与环境/); assert.match(index, /## 具体事件/);
  for (const name of ['林阿姨', '周三的停水', '澄湾街区']) assert.ok(index.includes(name));
  assert.throws(() => validateUnderstandingUpdates([{ subject: '街区', kind: 'world', aspect: '', text: '有了感受。' }]), /理解方面/);
  assert.throws(() => validateUnderstandingToolArgs('read_understanding', { subject: '街区', aspect: 'a'.repeat(81) }), /有界/);
});

test('a correction stays within one aspect and old sources cannot restore a corrected belief after suppression', t => {
  const { store } = fixture(t);
  const old = { subject: '小岚', kind: 'person' as const, aspect: '创作交流', text: '她可能没有兴趣听我讲作品。' };
  accepted(store, '旧判断', [old]);
  const attempt = { ...old, aspect: '守时', text: '我重新理解她的选择。', corrects: old.text, conclusion: '她的解释让我改变了判断。' };
  assert.throws(() => resolveUnderstandingCorrection(store, attempt, NOW + 1), /同一方面/);
  const changed = accepted(store, '后来澄清', [{ ...attempt, aspect: old.aspect }], NOW + 1);
  assert.equal(readUnderstanding(store, { subject: '小岚', aspect: old.aspect, at: NOW }, NOW + 1).status, 'reconsidered');
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(changed.sourceIds[0], 'suppressed', NOW + 2);
  assert.equal(understandingContext(store, '小岚', NOW + 2).subjects.length, 0);
});

test('repeating the exact view with the same known evidence in another turn does not create a fresh experience', t => {
  const { store } = fixture(t);
  const update = { subject: '自己', kind: 'self' as const, aspect: '表达需要', text: '我发现自己需要一些时间把想法说清楚。', conclusion: '我会先慢慢整理，再表达。' };
  const first = accepted(store, '最初证据', [update]);
  const retry = turn(store, '后来又想起', NOW + 1);
  assert.equal(commitUnderstandings(store, [update], { ...retry, sourceIds: first.sourceIds }, NOW + 1), 0);
  finish(store, retry, NOW + 1);
  assert.equal(searchUnderstandings(store, { subject: '自己' }, NOW + 1).total, 1);
  assert.equal(understandingContext(store, '自己', NOW + 1).subjects[0].latestAt, NOW);
  accepted(store, '新的经历', [update], NOW + 2);
  assert.equal(searchUnderstandings(store, { subject: '自己' }, NOW + 2).total, 2, 'same judgment based on actual new evidence is retained');
  const reconsidered = turn(store, '另一个角度', NOW + 3);
  assert.equal(commitUnderstandings(store, [{ ...update, text: '这次回想，我也注意到自己有时需要当场说出来。' }], { ...reconsidered, sourceIds: first.sourceIds }, NOW + 3), 1, 'no semantic similarity deletion');
});

test('legacy paragraphs are not invented into current conclusions and dream sources stay distinguishable in readable history', t => {
  const { store, dir } = fixture(t);
  const context = turn(store, '梦醒后的感受');
  const dream = 'dream:private-host-reference';
  appendNovel(store, { id: dream, at: NOW, sourceEventId: context.triggerEventId, author: 'character', kind: 'dream', text: '我梦见排版印错了，醒来有些紧张。', knownBy: ['character'], sourceIds: [] });
  commitUnderstandings(store, [{ subject: '自己', kind: 'self', text: '梦里的失误让我不安，或许我在意作品是否完成得好，但这并不说明现实里发生了失误。' }], { ...context, sourceIds: [dream] }, NOW);
  finish(store, context);
  const original = readUnderstanding(store, {subject:'自己',kind:'self'}, NOW);
  retireUnderstandingEntries(store, {subject:'自己',kind:'self',items:[{at:NOW,passage:original.text,reason:'梦境内容和解释，没有形成自我认识。',category:'dream_reflection'}]}, NOW);
  syncUnderstandingFiles(store, NOW);
  const text = readFileSync(objectFile(dir, 'self'), 'utf8');
  const top = text.split('## 经历与认识怎样变化')[0];
  assert.match(top, /还没有整理出新的自我认识/); assert.doesNotMatch(text, /梦里的失误让我不安/);
  assert.equal(readdirSync(join(dir,'understandings')).includes('history'),false);
  assert.doesNotMatch(text,/已移出|有效认识|投影|数据库|原文|工程/);
  assert.equal(store.db.prepare('SELECT text FROM understanding_journal').get()!.text, original.text);
  assert.equal(store.db.prepare('SELECT passage FROM understanding_curation').get()!.passage, original.text);
  assert.equal(understandingContext(store,'自己',NOW).subjects.length,0);
  assert.equal(searchUnderstandings(store,{kind:'self'},NOW).total,0);
  for (const id of [dream, context.runId, context.triggerEventId]) assert.ok(!text.includes(id));
  assert.equal(statSync(join(dir, 'understandings', 'README.md')).mode & 0o777, 0o600);
  assert.equal(syncUnderstandingFiles(store, NOW).written, 0);
});

test('legacy schema migration preserves original text and filename without assigning fabricated aspects', t => {
  const { store, dir } = fixture(t);
  const update = { subject: '自己', kind: 'self' as const, text: '我还在试着理解自己的想法。' };
  accepted(store, '旧记录', [update]); syncUnderstandingFiles(store, NOW);
  const before = objectFile(dir, 'self');
  store.db.exec('DROP INDEX understanding_dimension; ALTER TABLE understanding_journal DROP COLUMN aspect');
  initializeUnderstandingStorage(store); syncUnderstandingFiles(store, NOW);
  assert.equal(objectFile(dir, 'self'), before);
  assert.equal((store.db.prepare('SELECT aspect FROM understanding_journal').get() as any).aspect, '');
  const old = readUnderstanding(store, { subject: '自己' }, NOW);
  assert.equal(old.text, update.text); assert.equal(old.aspect, undefined); assert.equal(old.conclusion, undefined);
});

test('readable sources preserve literal quoted JSON but omit host receipt metadata', t => {
  const { store, dir } = fixture(t);
  const context = turn(store, '包含引用的原话');
  const source = 'tool:private-source';
  appendNovel(store, { id: source, at: NOW, sourceEventId: context.triggerEventId, author: 'runtime', kind: 'tool_result', text: '文件里确实写着这句原文：\n{"喜欢":"摄影"}', knownBy: ['character'], sourceIds: [], details: { tool: 'read_file', status: 'succeeded', output: { internalId: 'private-id-must-not-render' } } });
  commitUnderstandings(store, [{ subject: '某份手记', kind: 'thing', aspect: '记录的偏好', text: '这份手记记录了摄影的偏好，但我还不了解作者。',evidence:[{text:'{"喜欢":"摄影"}',source:'action'}] }], { ...context, sourceIds: [source],sourcesByUpdate:[[source]] }, NOW);
  finish(store, context); syncUnderstandingFiles(store, NOW);
  const text = readFileSync(objectFile(dir, 'thing'), 'utf8');
  assert.ok(text.includes('{"喜欢":"摄影"}'));
  assert.ok(!text.includes('private-id-must-not-render'));
  assert.ok(!text.includes(source));
});

test('new index rejects symlinks before mutating object files and hidden origins disappear from it', t => {
  const { store, dir } = fixture(t);
  const context = accepted(store, '可撤回来源', [{ subject: '某条消息', kind: 'event', text: '这条消息让我开始重新考虑。' }]);
  syncUnderstandingFiles(store, NOW);
  const index = join(dir, 'understandings', 'README.md');
  const outside = join(dir, 'unmanaged.md'); writeFileSync(outside, '不得改动');
  unlinkSync(index); symlinkSync(outside, index);
  assert.throws(() => syncUnderstandingFiles(store, NOW), /符号链接/);
  assert.equal(readFileSync(outside, 'utf8'), '不得改动');
  unlinkSync(index);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(context.sourceIds[0], 'suppressed', NOW + 1);
  syncUnderstandingFiles(store, NOW + 1);
  assert.deepEqual(readdirSync(join(dir, 'understandings')), ['README.md']);
  assert.doesNotMatch(readFileSync(index, 'utf8'), /某条消息/);
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM understanding_journal').get() as any).n, 1);
});
