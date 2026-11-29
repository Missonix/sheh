import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CharacterStudio, type StudioBundle } from '../src/character-studio.ts';
import { Kernel } from '../src/kernel.ts';
import { startAdmin } from '../src/admin.ts';
import { socketPath } from '../src/client.ts';
import { cognitionDirectory, selectCognition } from '../src/cognition-store.ts';
import { jevConfig } from '../src/jev.ts';
import { saveStudioImageSettings } from '../src/studio-image-settings.ts';

function character(): StudioBundle {
  return {
    persona: { id: 'studio-fixture', version: 1, name: '余宁', identity: '28 岁的成年园艺师，住在城南。', background: '经营一个小花店。', personality: ['直接但会斟酌措辞'], communicationStyle: '喜欢用具体的事表达关心。',
      intimacyStyle: { approach: '主动了解对方。', expression: '记住对方喜欢的事。', uncertainty: '询问而不是臆测。', conflict: '有不同想法会直说。', repair: '承认问题再商量。' }, values: ['尊重自己的选择'], desires: ['照顾好植物'], timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 8 }, initialGoals: [{ id: 'garden', title: '改善花店的植物养护' }], initialEmotion: { valence: .1, arousal: .3, energy: .8 } },
    coreSummary: '我是余宁，经营自己的花店，愿意细心照顾事物，也珍惜自己的选择。',
    cognition: [
      { id: 'identity', title: '我的生活', scope: 'identity', summary: '我经营一家小花店。', body: '每天早上先检查植物，再整理柜台。' },
      { id: 'values', title: '我在意的事', scope: 'values', summary: '我重视具体的关心。', body: '照顾植物和人，都需要先观察，不要替别人决定一切。' },
      { id: 'preferences', title: '我喜欢的事', scope: 'preferences', summary: '我喜欢安静的河边。', body: '有空会去河边走一走。' },
    ], appearance: { age: 28, description: '成年女性，棕色短发，穿浅绿衬衫与深色长裤。' },
    previews: ['初次相识', '表达好感', '意见不同'].map(scenario => ({ scenario, reply: '仅用于预演的候选话语', action: '预演动作不是共同经历' })),
  };
}
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ssai-studio-integration-'));
  const studio = new CharacterStudio(root, { env: {}, generateText: async () => character(), generateImage: async () => ({ bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6iUAAAAASUVORK5CYII=', 'base64'), mime: 'image/png' }) });
  const kernel = new Kernel(root, { jevConfig: jevConfig({ SSAI_JEV_MODE: 'off' }) });
  let draft = studio.create('仅管理员可见的创作要求，不应成为角色记忆。'); studio.generate(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
  assert.equal(draft.phase, 'character'); assert.equal(draft.jobs.some(job => job.kind === 'image'), false);
  studio.confirmCharacter(draft.id, draft.revision); await studio.waitForIdle(); draft = studio.get(draft.id);
  return { root, studio, kernel, draft, close() { studio.close(); kernel.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('studio publication creates an independent paused role, installs progressive cognition and is retry-safe', async () => {
  const f = await setup();
  try {
    const prepared = f.studio.preparePublish(f.draft.id, f.draft.revision, 'new-friend', { relationshipStart: { kind: 'liking' } });
    const first = await f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId });
    const store = f.kernel.store('new-friend');
    assert.equal(store.config.paused, true); assert.equal(store.config.provider, 'openclaw'); assert.equal(store.config.clock, 'real');
    assert.deepEqual(f.kernel.status('new-friend').qqGroupCapability,{available:true,binding:'unconnected',configuredGroupCount:0});
    assert.equal(store.get('studio_publication'), prepared.reservationId);
    assert.deepEqual((store.get('studio_template') as { images: unknown }).images, prepared.images);
    assert.equal(store.persona.id, 'new-friend'); assert.equal(store.persona.name, '余宁');
    const before = store.state;
    assert.deepEqual(await f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId }), first);
    assert.deepEqual(store.state, before); assert.deepEqual(await f.kernel.list(), ['new-friend']);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get()!.n, 1, 'retry never adds a second arrival');
    for (const table of ['messages', 'memories', 'narrative_entries']) assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0, 'draft and previews are not live history');
    const cognition = selectCognition(store, '生活', Date.now());
    assert.equal(cognition.issues.length, 0);
    const surface = prepared.cognitionFiles.map(file => readFileSync(join(cognitionDirectory(store), file.path), 'utf8')).join('\n');
    assert.doesNotMatch(surface, /仅管理员可见|仅用于预演|预演动作|liking/);
    assert.match(surface, /棕色短发/);
    const second = f.studio.preparePublish(f.draft.id, f.draft.revision, 'another-friend');
    await f.kernel.dispatch('studio_publish', { reservationId: second.reservationId });
    assert.notEqual(f.kernel.store('another-friend').dir, store.dir);
    assert.equal(f.kernel.store('another-friend').db.prepare('SELECT count(*) AS n FROM messages').get()!.n, 0);
  } finally { f.close(); }
});

test('online partner publication keeps the premise separate from identity and shared memories',async()=>{
  const f=await setup();try{
    const prepared=f.studio.preparePublish(f.draft.id,f.draft.revision,'partner-fixture',{relationshipStart:{kind:'online_partner'}});
    await f.kernel.dispatch('studio_publish',{reservationId:prepared.reservationId});
    const s=f.kernel.store('partner-fixture');assert.equal(s.get<{kind:string}>('relationship_start')?.kind,'online_partner');
    assert.equal(s.config.paused,true);assert.equal(s.db.prepare('SELECT count(*) AS n FROM messages').get()!.n,0);
    assert.ok(!JSON.stringify(s.persona).includes('online_partner'));
  }finally{f.close();}
});

test('studio rejects an already used instance and cannot publish arbitrary persona paths', async () => {
  const f = await setup();
  try {
    const prepared = f.studio.preparePublish(f.draft.id, f.draft.revision, 'existing-friend');
    await f.kernel.init({ id: 'existing-friend', personaPath: prepared.personaPath, provider: 'demo', clock: 'test', paused: true });
    const store = f.kernel.store('existing-friend'), before = store.state;
    await assert.rejects(f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId }), /已被其他实例使用/);
    assert.equal(store.config.provider, 'demo'); assert.deepEqual(store.state, before); assert.equal(store.get('studio_publication'), undefined);
    await assert.rejects(f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId, personaPath: '/tmp/untrusted.json' }));
    await assert.rejects(f.kernel.dispatch('studio_publish', { reservationId: '../../escape' }));
    assert.equal(existsSync(join(f.root, 'escape')), false);
  } finally { f.close(); }
});

test('an interrupted cognition installation stays paused until retried, and completed publication never overwrites later authored edits', async () => {
  const f = await setup();
  try {
    const prepared = f.studio.preparePublish(f.draft.id, f.draft.revision, 'partial-friend');
    await f.kernel.init({ id: prepared.instanceId, personaPath: prepared.personaPath, provider: 'openclaw', clock: 'real', paused: true, publicationKey: prepared.reservationId });
    const store = f.kernel.store(prepared.instanceId), root = cognitionDirectory(store), core = join(root, 'CORE.md');
    mkdirSync(root, { recursive: true }); writeFileSync(core, 'existing draft should not be silently overwritten');
    await assert.rejects(f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId }), /未覆盖/);
    assert.equal(store.get('studio_publication_ready'), false);
    await assert.rejects(f.kernel.dispatch('resume', { id: prepared.instanceId }), /尚未安装完成/);
    assert.equal(store.config.paused, true);
    unlinkSync(core); await f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId });
    assert.equal(store.get('studio_publication_ready'), true);
    const authored = readFileSync(core, 'utf8') + '\n后来补充的一点自我认识。\n'; writeFileSync(core, authored);
    await f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId });
    assert.equal(readFileSync(core, 'utf8'), authored);
  } finally { f.close(); }
});

test('simultaneous retries of one publication converge on one instance', async () => {
  const f = await setup();
  try {
    const prepared = f.studio.preparePublish(f.draft.id, f.draft.revision, 'concurrent-friend');
    const results = await Promise.all([f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId }), f.kernel.dispatch('studio_publish', { reservationId: prepared.reservationId })]);
    assert.deepEqual(results[0], results[1]); assert.deepEqual(await f.kernel.list(), ['concurrent-friend']);
    assert.equal(f.kernel.store('concurrent-friend').db.prepare('SELECT count(*) AS n FROM events').get()!.n, 1);
  } finally { f.close(); }
});

function call(url: string, route: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; data: any; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ hostname: target.hostname, port: target.port, path: route, method: options.method ?? 'GET', headers: options.headers }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', value => { text += value; }); response.once('end', () => { let data; try { data = JSON.parse(text); } catch {} resolve({ status: response.statusCode ?? 0, data, text }); });
    });
    req.setTimeout(4000, () => req.destroy(new Error('studio HTTP timeout'))); req.once('error', reject); req.end(options.body);
  });
}

test('discard is revision-bound and retryable through the local admin API',async t=>{
  const root=mkdtempSync(join(tmpdir(),'studio-discard-http-'));
  const admin=await startAdmin(root,0);t.after(async()=>{await admin.close();rmSync(root,{recursive:true,force:true});});
  const session=await call(admin.url,'/api/session');
  const headers={Origin:admin.url,'Content-Type':'application/json','X-CSRF-Token':session.data.csrfToken};
  const post=(route:string,value:object)=>call(admin.url,'/api/studio/'+route,{method:'POST',headers,body:JSON.stringify(value)});
  const draft=(await post('create',{brief:'独立草稿'})).data;
  const keep=(await post('create',{brief:'保留的草稿'})).data;
  const payload={id:draft.id,revision:draft.revision};
  assert.equal((await call(admin.url,'/api/studio/discard',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})).status,403);
  assert.equal((await post('discard',{...payload,revision:draft.revision+1})).status,409);
  const first=await post('discard',payload);assert.equal(first.status,200);assert.equal(first.data.id,draft.id);
  assert.deepEqual((await post('discard',payload)).data,first.data);
  assert.deepEqual((await call(admin.url,'/api/studio')).data.drafts.map((d:{id:string})=>d.id),[keep.id]);
  assert.ok((await call(admin.url,'/api/studio/draft?id='+draft.id)).status>=400);
});
async function runtimeBridge(root: string, kernel: Kernel) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {});
    let buffer = '', started = false;
    socket.on('data', chunk => {
      buffer += chunk; if (started || !buffer.includes('\n')) return; started = true;
      const request = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
      void kernel.dispatch(request.method, request.params).then(result => socket.end(JSON.stringify({ id: request.id, ok: true, result }) + '\n'), error => socket.end(JSON.stringify({ id: request.id, ok: false, error: { code: 'KERNEL_ERROR', message: error.message } }) + '\n'));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath(root), resolve); });
  return { async close() { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

test('admin studio enforces CSRF and publishes prepared drafts through the runtime without a model call', { timeout: 10_000 }, async () => {
  const f = await setup(), runtime = await runtimeBridge(f.root, f.kernel), admin = await startAdmin(f.root, 0);
  try {
    const { data } = await call(admin.url, '/api/session');
    const headers = { Origin: admin.url, 'Content-Type': 'application/json', 'X-CSRF-Token': data.csrfToken };
    const body = JSON.stringify({ id: f.draft.id, revision: f.draft.revision, relationshipStart: { kind: 'none' } });
    for (const route of ['/api/studio', `/api/studio/draft?id=${f.draft.id}`]) assert.equal((await call(admin.url, route, { headers: { Origin: 'https://foreign.example' } })).status, 403);
    assert.equal((await call(admin.url, '/api/studio/publish', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })).status, 403);
    assert.equal((await call(admin.url, '/api/studio/publish', { method: 'POST', body, headers: { ...headers, 'X-CSRF-Token': 'wrong' } })).status, 403);
    assert.equal((await call(admin.url, '/api/studio/publish', { method: 'POST', body, headers: { ...headers, 'Content-Type': 'text/plain' } })).status, 415);
    const result = await call(admin.url, '/api/studio/publish', { method: 'POST', headers, body });
    assert.equal(result.status, 201); assert.match(result.data.id, /^role-[0-9a-f-]{36}$/); assert.equal(result.data.paused, true);
    const profileRoute=`/api/studio/profile?id=${result.data.id}`;
    const profile=await call(admin.url,profileRoute);
    assert.equal(profile.status,200);assert.equal(profile.data.bundle.persona.name,'余宁');
    assert.deepEqual(profile.data.images,f.draft.images);
    assert.equal(profile.data.personaPath,undefined);
    assert.equal((await call(admin.url,profileRoute,{headers:{Origin:'https://foreign.example'}})).status,403);
    assert.equal((await call(admin.url,profileRoute+'&id=other')).status,400);
    assert.equal((await call(admin.url,'/api/studio/profile?id=../other')).status,400);
    assert.equal((await call(admin.url,'/api/studio/profile?id=old-role')).data,null);
    const retries = await Promise.all([call(admin.url, '/api/studio/publish', { method: 'POST', headers, body }), call(admin.url, '/api/studio/publish', { method: 'POST', headers, body })]);
    for (const retry of retries) { assert.equal(retry.status, 201); assert.equal(retry.data.id, result.data.id); }
    assert.equal(f.studio.get(f.draft.id).publications.length, 1);
    assert.equal((await f.kernel.list()).length, 1);
    assert.equal((await call(admin.url, '/api/studio/publish', { method: 'POST', headers, body: JSON.stringify({ ...JSON.parse(body), instanceId: 'injected-id' }) })).status, 400);
    assert.equal(f.studio.get(f.draft.id).publications[0].status, 'published');
    assert.equal((await call(admin.url, '/api/studio/update', { method: 'POST', headers, body: JSON.stringify({ id: f.draft.id, revision: 1, brief: '过时修改' }) })).status, 409);
    assert.equal((await call(admin.url, '/api/studio/create', { method: 'POST', headers, body: JSON.stringify({ brief: 'x'.repeat(140_000) }) })).status, 413);
    assert.equal((await call(admin.url, '/api/studio/create', { method: 'POST', headers, body: '{' })).status, 400);
    assert.equal((await call(admin.url, '/api/studio/draft?id=invalid')).status, 400);
    assert.equal((await call(admin.url, `/api/studio/draft?id=${f.draft.id}&id=${f.draft.id}`)).status, 400);
    assert.equal((await call(admin.url, '/api/studio/create', { method: 'DELETE', headers })).status, 405);
  } finally { await admin.close(); await runtime.close(); f.close(); }
});

test('admin supplement routes enforce CSRF, preserve idempotency, expose queue state and recover reviewed conflicts without model calls', { timeout: 10_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'ssai-studio-supplement-http-'));
  const previousModel = process.env.SSAI_STUDIO_MODEL_ID, originalFetch = globalThis.fetch;
  let admin: Awaited<ReturnType<typeof startAdmin>> | undefined, seed: CharacterStudio | undefined, modelCalls = 0;
  process.env.SSAI_STUDIO_MODEL_ID = ''; // Deliberately keep the durable queue waiting in this isolated HTTP fixture.
  globalThis.fetch = (async () => { modelCalls++; throw new Error('This test must not contact a model provider.'); }) as typeof fetch;
  try {
    seed = new CharacterStudio(root, { env: {} });
    const initial = seed.create('一个成年园艺师，有自己的花店和生活。');
    const draft = seed.update(initial.id, initial.revision, { bundle: character() });
    seed.close(); seed = undefined;
    admin = await startAdmin(root, 0);
    const { data: session } = await call(admin.url, '/api/session');
    const headers = { Origin: admin.url, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken };
    const requestId = randomUUID(), instruction = '表达喜欢时含蓄一些，但愿意主动记住对方的小事。';
    const payload = { id: draft.id, revision: draft.revision, instruction, requestId };
    const post = (route: string, value: unknown, override = headers) => call(admin!.url, `/api/studio${route}`, { method: 'POST', headers: override, body: JSON.stringify(value) });
    for (const route of ['/supplement', '/supplement/retry', '/supplement/dismiss']) {
      assert.equal((await post(route, payload, { ...headers, 'X-CSRF-Token': 'wrong' })).status, 403);
    }
    assert.equal((await post('/supplement', payload, { ...headers, 'Content-Type': 'text/plain' })).status, 415);
    const accepted = await post('/supplement', payload);
    assert.equal(accepted.status, 202); assert.equal(accepted.data.id, requestId);
    assert.equal(accepted.data.status, 'queued'); assert.equal(accepted.data.instruction, instruction);
    assert.deepEqual((await post('/supplement', payload)).data, accepted.data, 'a retried request must return the same durable supplement');
    const conflict = await post('/supplement', { ...payload, instruction: '另外一种要求' });
    assert.equal(conflict.status, 409); assert.equal(conflict.data.code, 'idempotency_conflict');
    const read = await call(admin.url, `/api/studio/draft?id=${draft.id}`);
    assert.equal(read.status, 200); assert.equal(read.data.supplements.length, 1); assert.equal(read.data.supplements[0].status, 'queued');
    assert.equal(read.data.supplements[0].instruction, instruction);
    const listing = await call(admin.url, '/api/studio');
    assert.equal(listing.data.drafts.find((item: { id: string }) => item.id === draft.id).pendingSupplementCount, 1);
    assert.equal((await post('/supplement', { ...payload, requestId: randomUUID(), revision: draft.revision - 1 })).status, 409);
    assert.equal((await post('/supplement', { ...payload, requestId: 'invalid' })).status, 400);
    assert.equal((await post('/supplement/retry', { id: draft.id, revision: draft.revision, supplementId: randomUUID() })).status, 400);

    const updated = await post('/update', { id: draft.id, revision: draft.revision, brief: '同一位成年园艺师，已经核对过的新创作描述。' });
    assert.equal(updated.status, 200);
    const failed = updated.data.supplements.find((item: { id: string }) => item.id === requestId);
    assert.equal(failed.status, 'failed'); assert.equal(failed.errorCode, 'revision_conflict');
    const action = { id: draft.id, revision: updated.data.revision, supplementId: requestId };
    assert.equal((await post('/supplement/retry', { ...action, revision: draft.revision })).status, 409, 'retry requires review of the updated draft');
    const retried = await post('/supplement/retry', action);
    assert.equal(retried.status, 202); assert.equal(retried.data.status, 'queued'); assert.equal(retried.data.errorCode, undefined);
    const dismissed = await post('/supplement/dismiss', action);
    assert.equal(dismissed.status, 200); assert.equal(dismissed.data.status, 'dismissed');
    assert.deepEqual((await post('/supplement/dismiss', action)).data, dismissed.data);
    const final = await call(admin.url, `/api/studio/draft?id=${draft.id}`);
    assert.equal(final.data.supplements.length, 1); assert.equal(final.data.supplements[0].status, 'dismissed');
    assert.equal(modelCalls, 0);
  } finally {
    await admin?.close(); seed?.close(); globalThis.fetch = originalFetch;
    if (previousModel === undefined) delete process.env.SSAI_STUDIO_MODEL_ID; else process.env.SSAI_STUDIO_MODEL_ID = previousModel;
    rmSync(root, { recursive: true, force: true });
  }
});

test('admin regeneration enforces CSRF and revision, then atomically replaces the image pair through a mocked provider', { timeout: 10_000 }, async () => {
  const f = await setup(), previousFetch = globalThis.fetch;
  let admin: Awaited<ReturnType<typeof startAdmin>> | undefined, calls = 0;
  try {
    saveStudioImageSettings(f.root, { modelId: 'fixture-image', baseUrl: 'https://fixture.example/v1', apiKey: 'fixture-private-key' }, {});
    const png = f.studio.asset(f.draft.id, f.draft.images.turnaround!.assetId).bytes;
    globalThis.fetch = (async () => { calls++; return Response.json({ data: [{ b64_json: Buffer.from(png).toString('base64') }] }); }) as typeof fetch;
    admin = await startAdmin(f.root, 0);
    const { data: session } = await call(admin.url, '/api/session');
    const headers = { Origin: admin.url, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken };
    const payload = { id: f.draft.id, revision: f.draft.revision };
    const post = (value: unknown, override = headers) => call(admin!.url, '/api/studio/regenerate', { method: 'POST', headers: override, body: JSON.stringify(value) });
    assert.equal((await post(payload, { ...headers, 'X-CSRF-Token': 'wrong' })).status, 403);
    assert.equal((await post(payload, { ...headers, Origin: 'https://foreign.example' })).status, 403);
    assert.equal((await post(payload, { ...headers, 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await post({ ...payload, instruction: 'injected' })).status, 400);
    assert.equal((await post({ ...payload, kind: 'turnaround' })).status, 400);
    assert.equal((await post({ ...payload, kind: null })).status, 400);
    assert.equal((await post({ ...payload, revision: payload.revision - 1 })).status, 409);
    assert.equal(calls, 0);
    const accepted = await post(payload); assert.equal(accepted.status, 202); assert.equal(accepted.data.instruction, 'regenerate');
    let current = f.studio.get(f.draft.id);
    for (let i = 0; i < 20 && current.jobs[0].status === 'running'; i++) { await new Promise(resolve => setImmediate(resolve)); current = f.studio.get(f.draft.id); }
    assert.equal(current.jobs[0].status, 'succeeded'); assert.equal(calls, 2);
    assert.notEqual(current.images.turnaround?.assetId, f.draft.images.turnaround?.assetId);
    assert.notEqual(current.images.lifestyle?.assetId, f.draft.images.lifestyle?.assetId);
    assert.deepEqual(current.bundle, f.draft.bundle);
    const originalTurnaround = current.images.turnaround, originalLifestyle = current.images.lifestyle;
    const single = await post({ id: current.id, revision: current.revision, kind: 'lifestyle' });
    assert.equal(single.status, 202); assert.equal(single.data.instruction, 'regenerate_lifestyle');
    for (let i = 0; i < 20; i++) { await new Promise(resolve => setImmediate(resolve)); current = f.studio.get(f.draft.id); if (current.jobs[0].status === 'succeeded') break; }
    assert.equal(current.jobs[0].status, 'succeeded'); assert.equal(calls, 3, 'single-photo retry makes only one paid generation request');
    assert.deepEqual(current.images.turnaround, originalTurnaround);
    assert.notEqual(current.images.lifestyle?.assetId, originalLifestyle?.assetId);
    assert.deepEqual(current.bundle, f.draft.bundle);
  } finally { await admin?.close(); globalThis.fetch = previousFetch; f.close(); }
});

test('admin confirmation and editing enforce explicit image consent and preserve queued refinements', { timeout: 10_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'ssai-studio-confirm-http-'));
  const previousTextModel = process.env.SSAI_STUDIO_MODEL_ID, previousImageModel = process.env.SSAI_IMAGE_MODEL_ID, originalFetch = globalThis.fetch;
  let admin: Awaited<ReturnType<typeof startAdmin>> | undefined, seed: CharacterStudio | undefined, modelCalls = 0;
  process.env.SSAI_STUDIO_MODEL_ID = ''; process.env.SSAI_IMAGE_MODEL_ID = '';
  globalThis.fetch = (async () => { modelCalls++; throw new Error('This phase test must not contact a model provider.'); }) as typeof fetch;
  try {
    seed = new CharacterStudio(root, { env: {} });
    const empty = seed.create('一位经营花店的成年人物。');
    const draft = seed.update(empty.id, empty.revision, { bundle: character() });
    seed.close(); seed = undefined;
    admin = await startAdmin(root, 0);
    const { data: session } = await call(admin.url, '/api/session');
    const headers = { Origin: admin.url, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken };
    const post = (route: string, payload: unknown, override = headers) => call(admin!.url, `/api/studio${route}`, { method: 'POST', headers: override, body: JSON.stringify(payload) });
    const initial = { id: draft.id, revision: draft.revision };
    for (const route of ['/confirm', '/edit', '/regenerate']) {
      assert.equal((await post(route, initial, { ...headers, 'X-CSRF-Token': 'wrong' })).status, 403);
      assert.equal((await post(route, initial, { ...headers, Origin: 'https://foreign.example' })).status, 403);
      assert.equal((await post(route, initial, { ...headers, 'Content-Type': 'text/plain' })).status, 415);
      assert.equal((await post(route, { ...initial, unexpected: true })).status, 400);
    }
    const before = await call(admin.url, `/api/studio/draft?id=${draft.id}`);
    assert.equal(before.data.phase, 'character'); assert.equal(before.data.confirmedRevision, null);
    assert.equal((await post('/image', initial)).data.code, 'not_confirmed');
    assert.equal((await post('/regenerate', initial)).data.code, 'not_confirmed');
    assert.equal((await post('/publish', { ...initial })).data.code, 'not_confirmed');

    const requestId = randomUUID();
    assert.equal((await post('/supplement', { ...initial, instruction: '再明确一些她表达喜欢的方式。', requestId })).status, 202);
    const waiting = await post('/confirm', initial);
    assert.equal(waiting.data.code, 'pending_supplements', 'confirmation must not skip an accepted refinement');
    assert.equal((await post('/supplement/dismiss', { ...initial, supplementId: requestId })).status, 200);

    const confirmed = await post('/confirm', initial);
    assert.equal(confirmed.status, 200); assert.equal(confirmed.data.phase, 'images');
    assert.equal(confirmed.data.confirmedRevision, draft.revision);
    assert.equal(confirmed.data.revision, draft.revision, 'confirmation does not pretend the character content changed');
    assert.equal(confirmed.data.images.turnaround, null); assert.equal(confirmed.data.images.lifestyle, null);
    assert.equal(confirmed.data.jobs.some((job: { kind: string; status: string }) => job.kind === 'image' && ['queued', 'running'].includes(job.status)), false, 'an unavailable model never starts a fake image job');
    const repeated = await post('/confirm', initial);
    assert.equal(repeated.status, 200); assert.equal(repeated.data.revision, confirmed.data.revision);
    assert.equal((await post('/publish', { ...initial })).data.code, 'missing_images');

    const editing = await post('/edit', initial);
    assert.equal(editing.status, 200); assert.equal(editing.data.phase, 'character');
    assert.equal(editing.data.confirmedRevision, null); assert.equal(editing.data.revision, draft.revision + 1);
    const current = { id: draft.id, revision: editing.data.revision };
    assert.equal((await post('/confirm', initial)).status, 409, 'a stale screen cannot reconfirm a revised character');
    assert.equal((await post('/edit', initial)).status, 409);
    assert.equal((await post('/image', current)).data.code, 'not_confirmed');
    assert.equal((await post('/publish', { ...current })).data.code, 'not_confirmed');
    assert.equal((await post('/confirm', current)).data.phase, 'images');
    const laterRequest = randomUUID();
    assert.equal((await post('/supplement', { ...current, instruction: '确认后我又想调整她的生活背景。', requestId: laterRequest })).status, 202);
    const final = await call(admin.url, `/api/studio/draft?id=${draft.id}`);
    assert.equal(final.data.phase, 'character'); assert.equal(final.data.confirmedRevision, null, 'a new refinement revokes prior image approval even while the text model is unavailable');
    assert.equal(final.data.supplements.find((item: { id: string }) => item.id === laterRequest).status, 'queued');
    assert.equal(final.data.supplements.find((item: { id: string }) => item.id === requestId).status, 'dismissed');
    assert.equal(final.data.publications.length, 0); assert.equal(modelCalls, 0);
  } finally {
    await admin?.close(); seed?.close(); globalThis.fetch = originalFetch;
    if (previousTextModel === undefined) delete process.env.SSAI_STUDIO_MODEL_ID; else process.env.SSAI_STUDIO_MODEL_ID = previousTextModel;
    if (previousImageModel === undefined) delete process.env.SSAI_IMAGE_MODEL_ID; else process.env.SSAI_IMAGE_MODEL_ID = previousImageModel;
    rmSync(root, { recursive: true, force: true });
  }
});
