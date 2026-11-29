import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CharacterStudio, studioCognitionFiles, validateStudioBundle, validateGeneratedStudioBundle } from '../src/character-studio.ts';
import type { StudioBundle } from '../src/character-studio.ts';
import { validateStudioLifeProfile } from '../src/studio-life-profile.ts';
import type { StudioLifeProfile } from '../src/studio-life-profile.ts';
import { Store } from '../src/store.ts';
import { cognitionDirectory, selectCognition, readCognition } from '../src/cognition-store.ts';
import { createInitialState } from '../src/domain.ts';

const NOW = Date.parse('2026-10-29T08:00:00Z');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6iUAAAAASUVORK5CYII=', 'base64');
function lifeProfile(): StudioLifeProfile {
  return JSON.parse(readFileSync(new URL('./fixtures/studio-life-profile.json', import.meta.url), 'utf8')) as StudioLifeProfile;
}
function bundle(profile = true): StudioBundle {
  return {
    persona: { id: 'yuning', version: 1, name: '余宁', identity: '26 岁，住在江湾市的旧书修复师。', background: '毕业后留在江湾，从学徒开始修旧书。', personality: ['直接但有耐心'], communicationStyle: '说具体的事，拿不准会询问。', intimacyStyle: { approach: '从日常开始', expression: '记得具体小事', uncertainty: '直接询问', conflict: '说明原因', repair: '先听对方的想法' }, values: ['尊重材料和人的时间'], desires: ['修好祖父留下的字帖'], timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 8 }, initialGoals: [{ id: 'restore-book', title: '整理本周修复订单' }], initialEmotion: { valence: 0.1, arousal: 0.3, energy: 0.8 } },
    coreSummary: '我是余宁，靠修旧书生活，愿意给重要的东西时间。',
    cognition: [
      { id: 'education', title: '旧教育主题', scope: 'identity', summary: '旧的概述', body: '不应与新档案同时保留的旧学校。' },
      { id: 'personality', title: '性格与表达', scope: 'personality', summary: '我一般直接，也会斟酌。', body: '我不喜欢猜来猜去，不知道时会问。' },
      { id: 'values', title: '在意的事', scope: 'values', summary: '我珍惜旧物，也接受改变。', body: '不是每个破损都必须恢复原样，做不到时要说清楚。' },
    ], appearance: { age: 26, description: '成年女性，短黑发，穿深蓝棉衬衫。' },
    previews: [{ scenario: '初次交流', reply: '你平时读什么？', action: '放下手中的书。' }, { scenario: '对方忙碌', reply: '先忙。', action: '继续工作。' }, { scenario: '意见不同', reply: '我有不同的想法。', action: '说明缘由。' }],
    ...(profile ? { lifeProfile: lifeProfile() } : {}),
  };
}

test('legacy bundles stay valid and generated life facts survive normalization', () => {
  const legacy = validateGeneratedStudioBundle(bundle(false));
  assert.equal(Object.hasOwn(legacy, 'lifeProfile'), false);
  assert.deepEqual(validateStudioBundle(bundle()).lifeProfile, lifeProfile());
  assert.deepEqual(validateGeneratedStudioBundle({ ...bundle(), discardedProviderMetadata: 'unused' }).lifeProfile, lifeProfile());
  assert.throws(() => validateStudioBundle({ ...bundle(), lifeProfile: null }), /生活档案/);
});

test('life profiles reject incomplete or unbounded data without echoing supplied values', () => {
  for (const profile of [
    { ...lifeProfile(), education: {} },
    { ...lifeProfile(), education: [] },
    { ...lifeProfile(), residence: { ...lifeProfile().residence, city: '' } },
    { ...lifeProfile(), occupation: { ...lifeProfile().occupation, hiddenCommand: 'SECRET_VALUE' } },
    { ...lifeProfile(), everyday: { ...lifeProfile().everyday, places: [] } },
    { ...lifeProfile(), everyday: { ...lifeProfile().everyday, commute: 'x'.repeat(1001) } },
  ]) assert.throws(() => validateStudioLifeProfile(profile), error => error instanceof Error && !error.message.includes('SECRET_VALUE'));
  const nonSchool = { ...lifeProfile(), education: [], educationNote: '我没有接受过正规的学校教育，读写和手艺是在家里学的。' };
  assert.deepEqual(validateStudioLifeProfile(nonSchool).education, []);
  const nonWorker = lifeProfile(); nonWorker.occupation = { status: '待业', organization: '目前没有工作单位', role: '正在找工作', location: '主要在家学习', schedule: '上午练手艺，下午投简历', details: '我整理作品，也考虑找一份学徒工作。' };
  assert.equal(validateStudioLifeProfile(nonWorker).occupation.status, '待业');
});

test('generated life metadata is projected away while direct edits stay strict and missing fields are actionable', () => {
  const raw = bundle() as StudioBundle & { lifeProfile: Record<string, unknown> };
  const decorated = {
    ...raw, lifeProfile: {
      ...lifeProfile(), metadata: 'DO_NOT_COPY_THIS',
      education: lifeProfile().education.map(item => ({ ...item, gpa: 'DO_NOT_COPY_THIS' })),
      residence: { ...lifeProfile().residence, postcode: 'DO_NOT_COPY_THIS' },
      occupation: { ...lifeProfile().occupation, salary: 'DO_NOT_COPY_THIS' },
      everyday: { ...lifeProfile().everyday, notes: 'DO_NOT_COPY_THIS' },
    },
  };
  const normalized = validateGeneratedStudioBundle(decorated);
  assert.deepEqual(normalized.lifeProfile, lifeProfile());
  assert.doesNotMatch(JSON.stringify(normalized), /DO_NOT_COPY_THIS|salary|postcode|gpa|metadata/);
  assert.doesNotMatch(studioCognitionFiles(normalized).map(file => file.content).join('\n'), /DO_NOT_COPY_THIS/);

  const extra = { ...bundle(), lifeProfile: { ...lifeProfile(), occupation: { ...lifeProfile().occupation, salary: 'PRIVATE_SALARY_VALUE' } } };
  assert.throws(() => validateStudioBundle(extra), error => error instanceof Error && /职业或当前身份.*未支持.*salary/.test(error.message) && !error.message.includes('PRIVATE_SALARY_VALUE'));
  const missing = structuredClone(extra) as { lifeProfile: { occupation: Record<string, unknown> } };
  delete missing.lifeProfile.occupation.schedule;
  assert.throws(() => validateGeneratedStudioBundle(missing), error => error instanceof Error && /职业或当前身份.*缺少必要字段.*schedule/.test(error.message) && !error.message.includes('PRIVATE_SALARY_VALUE'));
  const unsafeKey = { ...bundle(), lifeProfile: { ...lifeProfile(), occupation: { ...lifeProfile().occupation, ['PRIVATE_NAME_VALUE'.repeat(20)]: 'PRIVATE_VALUE' } } };
  assert.throws(() => validateStudioBundle(unsafeKey), error => error instanceof Error && /非标准字段名/.test(error.message) && !/PRIVATE/.test(error.message));
  const tooLarge = { ...bundle(), lifeProfile: { ...lifeProfile(), occupation: { ...lifeProfile().occupation, salary: 'x'.repeat(100_001) } } };
  assert.throws(() => validateGeneratedStudioBundle(tooLarge), /超过 100 KB/);
});

test('the complete trailing profile block can be recovered from model JSON without guessing missing or ambiguous fields', () => {
  const { cognition, appearance, previews, ...header } = bundle();
  const nested = { ...header, lifeProfile: { ...header.lifeProfile, cognition, appearance, previews } };
  const original = structuredClone(nested);
  assert.deepEqual(validateGeneratedStudioBundle(nested), validateGeneratedStudioBundle(bundle()));
  assert.deepEqual(nested, original);
  assert.throws(() => validateStudioBundle(nested));
  assert.throws(() => validateGeneratedStudioBundle({ ...nested, appearance: { ...appearance, age: 51 } }), /缺少必要字段/);
  assert.throws(() => validateGeneratedStudioBundle({ ...header, lifeProfile: { ...header.lifeProfile, cognition, appearance } }), /缺少必要字段/);
  assert.throws(() => validateGeneratedStudioBundle({ ...nested, lifeProfile: { ...nested.lifeProfile, cognition: [] } }), /核心认知/);
});

test('concrete life facts become unique recalled details, not resident prompt text or JSON', () => {
  const files = studioCognitionFiles(bundle());
  const core = files.find(file => file.path === 'CORE.md')!.content;
  assert.doesNotMatch(core, /江湾工艺职业学校|青石巷|2019/);
  assert.match(core, /我的求学经历|我的住处|我的工作与学业|我的日常生活/);
  assert.equal(files.filter(file => file.path === 'education/references/detail.md').length, 1);
  const education = files.find(file => file.path === 'education/references/detail.md')!.content;
  assert.match(education, /"resident": false/);
  assert.match(education, /江湾工艺职业学校|2019–2022/);
  assert.doesNotMatch(education, /旧学校|"school"|管理员|虚构/);
  assert.match(files.find(file => file.path === 'residence/references/detail.md')!.content, /青石巷|两盆薄荷/);
});

test('actual progressive cognition reader can retrieve a school without loading its full biography by default', () => {
  const root = mkdtempSync(join(tmpdir(), 'ssai-life-cognition-'));
  const store = new Store(join(root, 'instances', 'reader'));
  try {
    const b = bundle(); store.set('persona', b.persona); store.set('state', createInitialState(b.persona, NOW));
    store.set('config', { id: 'reader', provider: 'demo', clock: 'test', testNow: NOW, paused: true, allowedTools: [], allowedHosts: [], maxDailyCalls: 0 });
    for (const file of studioCognitionFiles(b)) { const path = join(cognitionDirectory(store), file.path); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, file.content); }
    const context = selectCognition(store, '学校', NOW);
    assert.equal(context.issues.length, 0); assert.equal(context.resident.length, 1);
    assert.match(readCognition(store, 'self.education.detail', NOW).entry!.body, /江湾工艺职业学校/);
    assert.match(readCognition(store, 'self.occupation.detail', NOW).entry!.body, /留页旧书修复室/);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('life details persist across reopen and older generator refinements cannot silently erase them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ssai-life-persist-')); let includeProfile = true;
  const studio = new CharacterStudio(root, { env: {}, now: () => NOW, generateText: async () => ({ reply: '人物资料已更新。', bundle: bundle(includeProfile) }) });
  try {
    let draft = studio.create('一个成年旧书修复师'); studio.generate(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
    assert.deepEqual(draft.bundle!.lifeProfile, lifeProfile()); assert.equal(draft.jobs.filter(job => job.kind === 'image').length, 0);
    includeProfile = false; studio.generate(draft.id, draft.revision, '只调整表达方式'); await studio.waitForIdle();
    assert.deepEqual(studio.get(draft.id).bundle!.lifeProfile, lifeProfile());
    const reader = new CharacterStudio(root, { env: {}, now: () => NOW });
    try { assert.deepEqual(reader.get(draft.id).bundle!.lifeProfile, lifeProfile()); } finally { reader.close(); }
  } finally { studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('education edits preserve images while changing the living scene invalidates only lifestyle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ssai-life-images-'));
  const calls: string[] = [];
  const studio = new CharacterStudio(root, { env: {}, now: () => NOW, generateText: async () => bundle(), generateImage: async request => { calls.push(request.kind!); return { bytes: PNG, mime: 'image/png' }; } });
  try {
    let draft = studio.create('一个成年旧书修复师'); studio.generate(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
    studio.confirmCharacter(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
    const original = draft.images; assert.ok(original.turnaround && original.lifestyle);
    const schoolEdit = structuredClone(draft.bundle!); schoolEdit.lifeProfile!.education[0].school = '江湾工艺美术学校';
    draft = studio.update(draft.id, draft.revision, { bundle: schoolEdit }); assert.deepEqual(draft.images, original);
    const moved = structuredClone(draft.bundle!); moved.lifeProfile!.residence.neighborhood = '东河街';
    draft = studio.update(draft.id, draft.revision, { bundle: moved }); assert.deepEqual(draft.images.turnaround, original.turnaround); assert.equal(draft.images.lifestyle, null);
    assert.deepEqual(calls, ['turnaround', 'lifestyle']);
    studio.confirmCharacter(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
    assert.deepEqual(calls, ['turnaround', 'lifestyle', 'lifestyle']); assert.ok(draft.images.lifestyle);
    assert.deepEqual(draft.images.turnaround, original.turnaround);
    const published = studio.preparePublish(draft.id, draft.revision, 'concrete-person');
    assert.match(published.cognitionFiles.find(file => file.path === 'residence/references/detail.md')!.content, /东河街/);
  } finally { studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('older client style edits retain life facts and images, while null deletion and oversized merges roll back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ssai-life-old-client-'));
  const studio = new CharacterStudio(root, { env: {}, now: () => NOW, generateText: async () => bundle(), generateImage: async () => ({ bytes: PNG, mime: 'image/png' }) });
  try {
    let draft = studio.create('一个成年旧书修复师'); studio.generate(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
    studio.confirmCharacter(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
    const originalImages = draft.images;
    const oldClientBundle = structuredClone(draft.bundle!); delete oldClientBundle.lifeProfile;
    oldClientBundle.persona.communicationStyle = '想清楚后再开口，不确定时直接询问。';
    draft = studio.update(draft.id, draft.revision, { bundle: oldClientBundle });
    assert.deepEqual(draft.bundle!.lifeProfile, lifeProfile()); assert.deepEqual(draft.images, originalImages);
    assert.equal(draft.bundle!.persona.communicationStyle, oldClientBundle.persona.communicationStyle);

    const before = studio.get(draft.id);
    const invalid = { ...oldClientBundle, lifeProfile: null } as unknown as StudioBundle;
    assert.throws(() => studio.update(draft.id, draft.revision, { bundle: invalid }), /生活档案/);
    assert.deepEqual(studio.get(draft.id), before);

    const large = structuredClone(oldClientBundle);
    large.cognition = Array.from({ length: 9 }, (_, i) => ({ id: `topic-${i}`, title: '具体认识', scope: 'identity' as const, summary: '我的经历。', body: '文'.repeat(3300) }));
    for (const topic of large.cognition) {
      const remaining = 99_900 - Buffer.byteLength(JSON.stringify(large));
      if (remaining <= 0) break;
      topic.body += 'x'.repeat(Math.min(remaining, 6000 - topic.body.length));
    }
    assert.equal(Buffer.byteLength(JSON.stringify(large)), 99_900);
    assert.doesNotThrow(() => validateStudioBundle(large));
    assert.throws(() => studio.update(draft.id, draft.revision, { bundle: large }), /超过 100 KB/);
    assert.deepEqual(studio.get(draft.id), before);
  } finally { studio.close(); rmSync(root, { recursive: true, force: true }); }
});
