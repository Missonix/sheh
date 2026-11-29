import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStudioImageGenerator, StudioError } from '../src/character-studio-model.ts';
import type { StudioBundle } from '../src/character-studio.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6iUAAAAASUVORK5CYII=', 'base64');
const env = { SSAI_IMAGE_MODEL_ID: 'image-fixture', SSAI_IMAGE_MODEL_BASE_URL: 'https://images.example/v1', SSAI_IMAGE_MODEL_API_KEY_ENV: 'IMAGE_TOKEN', IMAGE_TOKEN: 'private-test-token' };
const bundle = {
  appearance: { age: 28, description: '成年女性，黑色短发，浅绿衬衫，面颊有一颗痣。上班穿工作服，下班穿针织开衫。' },
  persona: { identity: '经营花店的成年园艺师。', background: '早晨照料植物，空闲时给旧花盆上色。', intimacyStyle: { expression: 'PRIVATE_RELATIONSHIP_CONTEXT' } },
  coreSummary: 'PRIVATE_CORE_CONTEXT', cognition: [{ body: 'PRIVATE_MEMORY_CONTEXT' }], previews: [{ reply: 'PRIVATE_PREVIEW' }],
} as unknown as StudioBundle;
const response = () => Response.json({ data: [{ b64_json: PNG.toString('base64') }] });
const signal = () => new AbortController().signal;

test('lifestyle photo uses one familiar place without mixing alternate scenes, outfits or private context', async () => {
  let prompt = '';
  const profile = JSON.parse(readFileSync(new URL('./fixtures/studio-life-profile.json', import.meta.url), 'utf8'));
  const generate = createStudioImageGenerator(env, (async (_url, init) => {
    prompt = String((init!.body as FormData).get('prompt')); return response();
  }) as typeof fetch);
  await generate({ bundle: { ...bundle, persona: { ...bundle.persona, background: 'PRIVATE_FULL_BIOGRAPHY' }, lifeProfile: profile }, kind: 'lifestyle', signal: signal(), reference: { bytes: PNG, mime: 'image/png' } });
  assert.match(prompt, /江湾市/); assert.match(prompt, /青石巷口的早市/);
  assert.doesNotMatch(prompt, /水街的纸张铺|留页旧书修复室|江湾工艺职业学校|PRIVATE_CORE_CONTEXT|PRIVATE_MEMORY_CONTEXT|PRIVATE_PREVIEW|PRIVATE_RELATIONSHIP_CONTEXT|PRIVATE_FULL_BIOGRAPHY|浅绿衬衫|针织开衫|工作服/);
});

test('lifestyle generation uploads actual turnaround bytes to edits and excludes unrelated role context', async () => {
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async (url, init) => {
    calls++;
    assert.equal(url, 'https://images.example/v1/images/edits');
    assert.equal(init!.method, 'POST'); assert.equal(init!.redirect, 'error');
    const headers = new Headers(init!.headers);
    assert.equal(headers.get('Authorization'), 'Bearer private-test-token');
    assert.equal(headers.has('Content-Type'), false, 'fetch must supply the actual multipart boundary');
    assert.ok(init!.body instanceof FormData);
    const body = init!.body;
    assert.equal(body.get('model'), 'image-fixture'); assert.equal(body.get('n'), '1');
    assert.equal(body.get('response_format'), 'b64_json');
    const reference = body.get('image[]'); assert.ok(reference instanceof File);
    assert.equal(reference.name, 'character-turnaround.png'); assert.equal(reference.type, 'image/png');
    assert.deepEqual(Buffer.from(await reference.arrayBuffer()), PNG);
    const prompt = String(body.get('prompt'));
    assert.match(prompt, /SAME adult character|identity anchor/); assert.match(prompt, /single natural everyday scene/);
    assert.match(prompt, /Age 28/); assert.match(prompt, /给旧花盆上色/); assert.match(prompt, /not evidence of an event or an actual memory/);
    assert.doesNotMatch(prompt, /浅绿衬衫|针织开衫|工作服/, 'mutually exclusive textual wardrobes do not compete with the visual identity reference');
    assert.doesNotMatch(prompt, /private-test-token|PRIVATE_/);
    return response();
  }) as typeof fetch);
  const result = await generate({ bundle, kind: 'lifestyle', reference: { bytes: PNG, mime: 'image/png' }, signal: signal() });
  assert.deepEqual(result, { bytes: PNG, mime: 'image/png' }); assert.equal(calls, 1);
});

test('lifestyle generation cannot silently become an unreferenced new person', async () => {
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => { calls++; return response(); }) as typeof fetch);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', signal: signal() }), (e: unknown) => e instanceof StudioError && e.code === 'missing_reference');
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes: PNG, mime: 'image/jpeg' }, signal: signal() }), /实际格式/);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes: new Uint8Array(16_000_001), mime: 'image/png' }, signal: signal() }), /16 MB/);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes: Buffer.from('not-an-image'), mime: 'image/png' }, signal: signal() }), /PNG/);
  assert.equal(calls, 0);
});

test('remaking a turnaround preserves the supplied identity via edits without leaking BaiLian-only options', async () => {
  let called = false;
  const generate = createStudioImageGenerator(env, (async (url, init) => {
    called = true; assert.equal(url, 'https://images.example/v1/images/edits');
    assert.ok(init!.body instanceof FormData);
    const form = init!.body;
    assert.deepEqual(Buffer.from(await (form.get('image[]') as File).arrayBuffer()), PNG);
    assert.equal(form.has('prompt_extend'), false); assert.equal(form.has('negative_prompt'), false); assert.equal(form.has('size'), false);
    const prompt = String(form.get('prompt'));
    assert.match(prompt, /identity anchor/); assert.match(prompt, /WHITE short-sleeved/); assert.match(prompt, /WHITE mid-thigh/);
    return response();
  }) as typeof fetch);
  await generate({ bundle, kind: 'turnaround', reference: { bytes: PNG, mime: 'image/png' }, signal: signal() });
  assert.equal(called, true);
});

test('turnaround remains the default; GPT Image uses base64 defaults without an unsupported response_format', async () => {
  const requests: { url: string; body: any }[] = [];
  const generate = createStudioImageGenerator({ ...env, SSAI_IMAGE_MODEL_ID: 'gpt-image-2.5-sunburst' }, (async (url, init) => {
    requests.push({ url: String(url), body: typeof init!.body === 'string' ? JSON.parse(init!.body) : init!.body });
    return response();
  }) as typeof fetch);
  await generate({ bundle, signal: signal() });
  await generate({ bundle, kind: 'lifestyle', reference: { bytes: PNG, mime: 'image/png' }, signal: signal() });
  assert.equal(requests[0].url, 'https://images.example/v1/images/generations');
  assert.match(requests[0].body.prompt, /front view.*side view.*back view/);
  assert.equal(requests[0].body.response_format, undefined);
  assert.equal(requests[1].body.has('response_format'), false);
  assert.ok(requests[1].body.get('image[]') instanceof File);
});

test('edit endpoint errors keep diagnostics useful without exposing provider bodies or switching to generation', async () => {
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => { calls++; return new Response('private-test-token upstream-secret', { status: 404 }); }) as typeof fetch);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes: PNG, mime: 'image/png' }, signal: signal() }), (e: unknown) => {
    assert.ok(e instanceof StudioError); assert.equal(e.code, 'provider_error');
    assert.match(e.message, /生活照.*HTTP 404.*images\/edits/); assert.match(e.message, /已完成图片已保留/);
    assert.doesNotMatch(e.message, /private-test-token|upstream-secret/); return true;
  });
  assert.equal(calls, 1);
});

test('image adapter rejects remote URLs, malformed base64 and pre-aborted requests', async () => {
  const remote = createStudioImageGenerator(env, (async () => Response.json({ data: [{ url: 'https://unknown.example/private' }] })) as typeof fetch);
  await assert.rejects(remote({ bundle, signal: signal() }), /不会自动下载未知地址/);
  const nonCanonical = PNG.toString('base64').replace(/I=$/, 'J=');
  const corrupt = createStudioImageGenerator(env, (async () => Response.json({ data: [{ b64_json: nonCanonical }] })) as typeof fetch);
  await assert.rejects(corrupt({ bundle, signal: signal() }), /无效的 base64/);
  let calls = 0; const stopped = createStudioImageGenerator(env, (async () => { calls++; return response(); }) as typeof fetch);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(stopped({ bundle, signal: controller.signal }), /已停止/); assert.equal(calls, 0);
});


test('image request diagnostics preserve safe causes and never automatically retry a possibly paid POST', async () => {
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => {
    calls++; throw new TypeError('private-test-token https://private.example', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  }) as typeof fetch);
  await assert.rejects(generate({ bundle, signal: signal() }), (error: unknown) => {
    assert.ok(error instanceof StudioError); assert.equal(error.code, 'connection_failed');
    assert.match(error.message, /三视图生成请求失败.*连接超时.*尚不能确认/);
    assert.doesNotMatch(error.message, /private|https:/); return true;
  });
  assert.equal(calls, 1);
});

test('image response-read failures are distinct from connection and generation failures', async () => {
  const generate = createStudioImageGenerator(env, (async () => new Response(new ReadableStream({ pull(controller) {
    controller.error(new TypeError('private body error', { cause: { code: 'ECONNRESET' } }));
  } }))) as typeof fetch);
  await assert.rejects(generate({ bundle, signal: signal() }), (error: unknown) => {
    assert.ok(error instanceof StudioError); assert.equal(error.code, 'response_read_failed');
    assert.match(error.message, /三视图响应读取失败.*连接中断/); assert.doesNotMatch(error.message, /private/); return true;
  });
});


test('busy image providers are described as service or rate failures rather than wrong credentials', async () => {
  for (const status of [429, 500, 503]) {
    let calls = 0;
    const generate = createStudioImageGenerator(env, (async () => { calls++; return new Response('private failure', { status }); }) as typeof fetch);
    await assert.rejects(generate({ bundle, signal: signal() }), (error: unknown) => {
      assert.ok(error instanceof StudioError); assert.equal(error.code, 'provider_error');
      assert.match(error.message, status === 429 ? /请求受限/ : /服务暂时不可用/);
      assert.doesNotMatch(error.message, /凭证|密钥|images\/|private/); return true;
    });
    assert.equal(calls, 1);
  }
});
