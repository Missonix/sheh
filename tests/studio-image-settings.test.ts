import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { getStudioImageSettings, readStudioImageEnv, saveStudioImageSettings, verifyStudioImageSettings } from '../src/studio-image-settings.ts';
import { startAdmin } from '../src/admin.ts';

const baseEnv = { SSAI_MODEL_BASE_URL: 'https://provider.example/v1', SSAI_MODEL_API_KEY_ENV: 'FIXTURE_KEY', FIXTURE_KEY: 'fixture-environment-private' };
function fixture() { const root = mkdtempSync(join(tmpdir(), 'ssai-image-settings-')); return { root, close() { rmSync(root, { recursive: true, force: true }); } }; }

test('settings save immediately changes future image configuration without returning or copying inherited keys', () => {
  const f = fixture();
  try {
    assert.deepEqual(getStudioImageSettings(f.root, baseEnv), { modelId: '', baseUrl: baseEnv.SSAI_MODEL_BASE_URL, configured: false, apiKeyConfigured: true, source: 'environment' });
    const saved = saveStudioImageSettings(f.root, { modelId: 'image-model-one', baseUrl: baseEnv.SSAI_MODEL_BASE_URL }, baseEnv);
    assert.equal(saved.configured, true); assert.equal(saved.source, 'local'); assert.ok(!JSON.stringify(saved).includes(baseEnv.FIXTURE_KEY));
    const file = join(f.root, 'studio', 'image-provider.json');
    assert.equal(statSync(file).mode & 0o777, 0o600); assert.ok(!readFileSync(file, 'utf8').includes(baseEnv.FIXTURE_KEY));
    const first = readStudioImageEnv(f.root, baseEnv);
    assert.equal(first[first.SSAI_IMAGE_MODEL_API_KEY_ENV!], baseEnv.FIXTURE_KEY);
    saveStudioImageSettings(f.root, { modelId: 'image-model-two', baseUrl: baseEnv.SSAI_MODEL_BASE_URL, apiKey: 'fixture-custom-private' }, baseEnv);
    const second = readStudioImageEnv(f.root, baseEnv);
    assert.equal(first.SSAI_IMAGE_MODEL_ID, 'image-model-one', 'in-flight snapshots do not change');
    assert.equal(second.SSAI_IMAGE_MODEL_ID, 'image-model-two'); assert.equal(second[second.SSAI_IMAGE_MODEL_API_KEY_ENV!], 'fixture-custom-private');
    saveStudioImageSettings(f.root, { modelId: 'image-model-three', baseUrl: baseEnv.SSAI_MODEL_BASE_URL, apiKey: '' }, baseEnv);
    const third = readStudioImageEnv(f.root, baseEnv); assert.equal(third[third.SSAI_IMAGE_MODEL_API_KEY_ENV!], 'fixture-custom-private');
  } finally { f.close(); }
});

test('origin changes never forward a saved or inherited key without entering a destination key', () => {
  const f = fixture();
  try {
    const elsewhere = { modelId: 'image', baseUrl: 'https://another.example/v1' };
    assert.throws(() => saveStudioImageSettings(f.root, elsewhere, baseEnv), /重新填写/);
    saveStudioImageSettings(f.root, { ...elsewhere, apiKey: 'fixture-another-key' }, baseEnv);
    assert.throws(() => saveStudioImageSettings(f.root, { modelId: 'image', baseUrl: baseEnv.SSAI_MODEL_BASE_URL }, baseEnv), /重新填写/);
    assert.equal(getStudioImageSettings(f.root, baseEnv).baseUrl, elsewhere.baseUrl);
  } finally { f.close(); }
  const g = fixture();
  try {
    saveStudioImageSettings(g.root, { modelId: 'image', baseUrl: baseEnv.SSAI_MODEL_BASE_URL }, baseEnv);
    const changedEnvironment = { ...baseEnv, SSAI_MODEL_BASE_URL: 'https://changed.example/v1' };
    assert.equal(getStudioImageSettings(g.root, changedEnvironment).apiKeyConfigured, false, 'inherited credentials remain bound to their provider origin');
  } finally { g.close(); }
});

test('configuration rejects unsafe addresses, injected fields, and symlink storage without altering existing settings', () => {
  const f = fixture();
  try {
    for (const address of ['http://public.example/v1', 'https://user:secret@provider.example/v1', 'https://provider.example/v1?key=secret', 'https://provider.example/v1#secret', 'file:///tmp/private']) {
      assert.throws(() => saveStudioImageSettings(f.root, { modelId: 'image', baseUrl: address, apiKey: 'fixture-key' }, {}));
    }
    assert.throws(() => saveStudioImageSettings(f.root, { modelId: 'image', baseUrl: baseEnv.SSAI_MODEL_BASE_URL, apiKey: 'line\nbreak' }, {}), /密钥格式/);
    assert.throws(() => saveStudioImageSettings(f.root, { modelId: 'image', baseUrl: baseEnv.SSAI_MODEL_BASE_URL, raw: 'not-supported' }, baseEnv), /不支持/);
    const elsewhere = join(f.root, 'elsewhere'); mkdirSync(elsewhere); symlinkSync(elsewhere, join(f.root, 'studio'));
    assert.throws(() => saveStudioImageSettings(f.root, { modelId: 'image', baseUrl: baseEnv.SSAI_MODEL_BASE_URL }, baseEnv), /目录/);
    assert.throws(() => readStudioImageEnv(f.root, baseEnv), /目录/);
  } finally { f.close(); }
});

test('connection verification checks a bounded authenticated catalog without saving or generating images', async () => {
  const f = fixture(), input = { modelId: 'image', baseUrl: baseEnv.SSAI_MODEL_BASE_URL };
  try {
    const calls: unknown[] = [];
    const verified = await verifyStudioImageSettings(f.root, input, baseEnv, (async (url, init) => {
      calls.push(url); assert.equal(init?.redirect, 'error'); assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${baseEnv.FIXTURE_KEY}`);
      return Response.json({ data: [{ id: 'image' }] });
    }) as typeof fetch);
    assert.deepEqual(calls, ['https://provider.example/v1/models']); assert.equal(verified.verified, true); assert.equal(verified.modelAvailable, true); assert.match(verified.message, /尚未生成图片/);
    assert.equal(getStudioImageSettings(f.root, baseEnv).source, 'environment');
    const missing = await verifyStudioImageSettings(f.root, input, baseEnv, (async () => Response.json({ data: [] })) as typeof fetch);
    assert.equal(missing.modelAvailable, false);
    await assert.rejects(verifyStudioImageSettings(f.root, input, baseEnv, (async () => Response.json({ error: baseEnv.FIXTURE_KEY }, { status: 401 })) as typeof fetch), error => {
      assert.ok(error instanceof Error); assert.match(error.message, /401/); assert.ok(!error.message.includes(baseEnv.FIXTURE_KEY)); return true;
    });
    await assert.rejects(verifyStudioImageSettings(f.root, input, baseEnv, (async () => new Response('x'.repeat(2_000_001))) as typeof fetch), /过大/);
  } finally { f.close(); }
});

test('BaiLian configuration check does not mistake an unsupported catalog for bad authentication or start a billed image', async () => {
  const f = fixture();
  try {
    let calls = 0;
    const input = { modelId: 'qwen-image-3.0', baseUrl: 'https://workspace-example.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', apiKey: 'private-qwen-fixture' };
    const checked = await verifyStudioImageSettings(f.root, input, {}, (async () => { calls++; throw new Error('must not call'); }) as typeof fetch);
    assert.equal(checked.verified, false); assert.equal(checked.modelAvailable, null); assert.equal(calls, 0);
    assert.match(checked.message, /配置格式检查通过/); assert.match(checked.message, /无法验证密钥/);
    assert.doesNotMatch(JSON.stringify(checked), /private-qwen-fixture/);
    assert.equal(getStudioImageSettings(f.root, {}).source, 'environment');
  } finally { f.close(); }
});

function call(url: string, route: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; data: any; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url), req = http.request({ hostname: target.hostname, port: target.port, path: route, method: options.method ?? 'GET', headers: options.headers }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', value => { text += value; }); response.once('end', () => { let data; try { data = JSON.parse(text); } catch {} resolve({ status: response.statusCode ?? 0, data, text }); });
    }); req.setTimeout(4000, () => req.destroy(new Error('timeout'))); req.once('error', reject); req.end(options.body);
  });
}
test('admin settings enforce origin and CSRF, return no credential, and reach the live studio configuration', { timeout: 10_000 }, async () => {
  const f = fixture(), admin = await startAdmin(f.root, 0), providerCalls: string[] = [];
  const provider = http.createServer((request, response) => {
    providerCalls.push(`${request.method} ${request.url}`);
    assert.equal(request.headers.authorization, 'Bearer fixture-http-private');
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'fixture-image' }] }));
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const providerBase = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
  try {
    const { data } = await call(admin.url, '/api/session'), path = '/api/studio/image-settings';
    const payload = JSON.stringify({ modelId: 'fixture-image', baseUrl: providerBase, apiKey: 'fixture-http-private' });
    const headers = { Origin: admin.url, 'Content-Type': 'application/json', 'X-CSRF-Token': data.csrfToken };
    assert.equal((await call(admin.url, path, { headers: { Origin: 'https://other.example' } })).status, 403);
    assert.equal((await call(admin.url, path, { method: 'POST', body: payload, headers: { 'Content-Type': 'application/json' } })).status, 403);
    assert.equal((await call(admin.url, `${path}/verify`, { method: 'POST', body: payload, headers: { ...headers, 'X-CSRF-Token': 'wrong' } })).status, 403);
    assert.equal((await call(admin.url, path, { method: 'POST', body: payload, headers: { ...headers, 'Content-Type': 'text/plain' } })).status, 415);
    const saved = await call(admin.url, path, { method: 'POST', body: payload, headers });
    assert.equal(saved.status, 200); assert.equal(saved.data.apiKeyConfigured, true); assert.ok(!saved.text.includes('fixture-http-private')); assert.ok(!Object.hasOwn(saved.data, 'apiKey'));
    const read = await call(admin.url, path); assert.deepEqual(read.data, saved.data); assert.ok(!read.text.includes('fixture-http-private'));
    const studio = await call(admin.url, '/api/studio'); assert.equal(studio.data.status.image.modelId, 'fixture-image'); assert.equal(studio.data.status.image.configured, true);
    const verified = await call(admin.url, `${path}/verify`, { method: 'POST', body: JSON.stringify({ modelId: 'fixture-image', baseUrl: providerBase }), headers });
    assert.equal(verified.status, 200); assert.equal(verified.data.verified, true); assert.equal(verified.data.modelAvailable, true); assert.deepEqual(providerCalls, ['GET /v1/models']);
    assert.ok(!verified.text.includes('fixture-http-private'));
    const replacement = await call(admin.url, path, { method: 'POST', body: JSON.stringify({ modelId: 'fixture-next', baseUrl: providerBase }), headers }); assert.equal(replacement.status, 200);
    const refreshed = await call(admin.url, '/api/studio'); assert.equal(refreshed.data.status.image.modelId, 'fixture-next', 'already-created studio reads future settings dynamically');
    assert.equal((await call(admin.url, `${path}?apiKey=no`)).status, 400);
    assert.equal((await call(admin.url, path, { method: 'DELETE', headers })).status, 405);
  } finally { await admin.close(); await new Promise<void>(resolve => provider.close(() => resolve())); f.close(); }
});
