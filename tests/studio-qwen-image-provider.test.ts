import test from 'node:test';
import assert from 'node:assert/strict';
import { createStudioImageGenerator, StudioError } from '../src/character-studio-model.ts';
import { isQwenImageProtocol } from '../src/studio-image-protocol.ts';
import type { StudioBundle } from '../src/character-studio.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6iUAAAAASUVORK5CYII=', 'base64');
const env = { SSAI_IMAGE_MODEL_ID: 'qwen-image-3.0', SSAI_IMAGE_MODEL_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', SSAI_IMAGE_MODEL_API_KEY_ENV: 'IMAGE_TOKEN', IMAGE_TOKEN: 'private-qwen-test-token' };
const bundle = { appearance: { age: 28, description: '成年女性，黑色短发，绿色衬衫。' }, persona: { identity: '花店店主', background: '早晨照料植物。' } } as StudioBundle;
const outputUrl = 'https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/fixture.png?Expires=123&Signature=signed-download';
const signal = () => new AbortController().signal;

test('Qwen protocol selection is restricted to documented official compatible endpoints and supported model IDs', () => {
  for (const base of [env.SSAI_IMAGE_MODEL_BASE_URL, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'https://workspace-example.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/']) {
    assert.equal(isQwenImageProtocol(base, 'qwen-image-3.0'), true);
    assert.equal(isQwenImageProtocol(base, 'qwen-image-3.0-pro'), true);
  }
  for (const base of ['https://images.example/compatible-mode/v1', 'http://dashscope.aliyuncs.com/compatible-mode/v1', 'https://dashscope.aliyuncs.com.evil.example/compatible-mode/v1', 'https://dashscope.aliyuncs.com/v1', 'https://name:password@dashscope.aliyuncs.com/compatible-mode/v1', `${env.SSAI_IMAGE_MODEL_BASE_URL}?token=private`]) assert.equal(isQwenImageProtocol(base, 'qwen-image-3.0'), false);
  assert.equal(isQwenImageProtocol(env.SSAI_IMAGE_MODEL_BASE_URL, 'gpt-image-2'), false);
  assert.equal(isQwenImageProtocol(env.SSAI_IMAGE_MODEL_BASE_URL, 'qwen-image-3.0-imaginary'), false);
});

test('Qwen generates both image kinds through JSON generations; lifestyle uses actual reference bytes', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const generate = createStudioImageGenerator(env, (async (url, init) => {
    requests.push({ url: String(url), init: init! });
    return requests.length % 2 ? Response.json({ data: [{ url: outputUrl }] }) : new Response(PNG, { headers: { 'content-type': 'image/png' } });
  }) as typeof fetch);
  const first = await generate({ bundle, signal: signal() });
  const second = await generate({ bundle, kind: 'lifestyle', reference: first, signal: signal() });
  assert.deepEqual(first, { bytes: PNG, mime: 'image/png' }); assert.deepEqual(second, first);
  for (const index of [0, 2]) {
    const { url, init } = requests[index]!;
    assert.equal(url, `${env.SSAI_IMAGE_MODEL_BASE_URL}/images/generations`);
    assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private-qwen-test-token');
    assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'qwen-image-3.0'); assert.equal(body.n, 1); assert.equal(body.response_format, undefined);
    assert.equal(body.prompt_extend, false);
    assert.match(body.negative_prompt, /airbrushed skin/);
    assert.equal(body.size, index === 0 ? '2304x1536' : '1536x2048');
    if (index === 0) { assert.equal(body.image, undefined); assert.match(body.prompt, /front view.*side view.*back view/); }
    else { assert.equal(body.image, `data:image/png;base64,${PNG.toString('base64')}`); assert.match(body.prompt, /SAME adult character/); }
  }
  for (const index of [1, 3]) {
    assert.equal(requests[index]!.url, outputUrl);
    const init = requests[index]!.init;
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit'); assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.equal(init.body, undefined);
  }
});

test('Qwen remakes the turnaround with the original image as identity reference', async () => {
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async (_url, init) => {
    calls++;
    if (calls === 2) return new Response(PNG);
    const body = JSON.parse(String(init!.body));
    assert.equal(body.image, `data:image/png;base64,${PNG.toString('base64')}`);
    assert.equal(body.prompt_extend, false); assert.equal(body.size, '2304x1536');
    assert.match(body.prompt, /identity anchor/); assert.match(body.prompt, /outfit overrides ALL clothing/);
    return Response.json({ data: [{ url: outputUrl }] });
  }) as typeof fetch);
  const result = await generate({ bundle, kind: 'turnaround', reference: { bytes: PNG, mime: 'image/png' }, signal: signal() });
  assert.deepEqual(result.bytes, PNG); assert.equal(calls, 2);
});

test('Qwen refuses unknown, private, credentialed, redirected and non-HTTPS image URLs before download', async () => {
  for (const url of ['http://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/a.png', 'https://localhost/a.png', 'https://127.0.0.1/a.png', 'https://169.254.169.254/latest/meta-data', 'https://arbitrary.oss-cn-shenzhen.aliyuncs.com/a.png', 'https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com.evil.example/a.png', 'https://name:secret@dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/a.png', 'https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com:8443/a.png', 'file:///etc/passwd', 'data:image/png;base64,abc']) {
    let calls = 0;
    const generate = createStudioImageGenerator(env, (async () => { calls++; return Response.json({ data: [{ url }] }); }) as typeof fetch);
    await assert.rejects(generate({ bundle, signal: signal() }), /官方图片地址/);
    assert.equal(calls, 1);
  }
  let calls = 0;
  const redirecting = createStudioImageGenerator(env, (async (_url, init) => {
    calls++;
    if (calls === 1) return Response.json({ data: [{ url: outputUrl }] });
    assert.equal(init!.redirect, 'error');
    return new Response('private-qwen-test-token', { status: 302, headers: { location: 'https://localhost/secret' } });
  }) as typeof fetch);
  await assert.rejects(redirecting({ bundle, signal: signal() }), (error: unknown) => error instanceof StudioError && /HTTP 302/.test(error.message) && !error.message.includes('private-qwen-test-token'));
  assert.equal(calls, 2);
});

test('Qwen reference input rejects invalid and oversized source images before any API call', async () => {
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => { calls++; return Response.json({}); }) as typeof fetch);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes: new Uint8Array(16_000_001), mime: 'image/png' }, signal: signal() }), /16 MB/);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', signal: signal() }), /先完成三视图/);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes: PNG, mime: 'image/jpeg' }, signal: signal() }), /实际格式/);
  assert.equal(calls, 0);
});

test('Qwen also downloads the exact accelerated output bucket returned by the live Beijing API', async () => {
  let calls = 0;
  const url = 'https://dashscope-a717.oss-accelerate.aliyuncs.com/fixture.png?Signature=fixture';
  const generate = createStudioImageGenerator(env, (async (target, init) => {
    calls++;
    if (calls === 1) return Response.json({ data: [{ url }] });
    assert.equal(target, url); assert.equal(new Headers(init?.headers).has('authorization'), false);
    return new Response(PNG);
  }) as typeof fetch);
  assert.deepEqual((await generate({ bundle, signal: signal() })).bytes, PNG);
});

test('Qwen output download validates magic bytes and bounds declared and streamed image sizes', async () => {
  const outputs = [
    () => new Response('not an image', { headers: { 'content-type': 'image/png' } }),
    () => new Response(PNG, { headers: { 'content-length': '16000001' } }),
    () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(8_000_000)); controller.enqueue(new Uint8Array(8_000_001)); controller.close(); } })),
  ];
  for (const output of outputs) {
    let calls = 0;
    const generate = createStudioImageGenerator(env, (async () => ++calls === 1 ? Response.json({ data: [{ url: outputUrl }] }) : output()) as typeof fetch);
    await assert.rejects(generate({ bundle, signal: signal() }), (error: unknown) => error instanceof StudioError && error.code === 'invalid_image');
    assert.equal(calls, 2);
  }
});

test('Qwen refuses incomplete results and does not download after cancellation', async () => {
  for (const data of [[], [{ url: outputUrl }, { url: outputUrl }], [{ b64_json: PNG.toString('base64') }]]) {
    let calls = 0;
    const generate = createStudioImageGenerator(env, (async () => { calls++; return Response.json({ data }); }) as typeof fetch);
    await assert.rejects(generate({ bundle, signal: signal() }), (error: unknown) => error instanceof StudioError && error.code === 'invalid_image');
    assert.equal(calls, 1);
  }
  const controller = new AbortController(); let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => { calls++; controller.abort(); return Response.json({ data: [{ url: outputUrl }] }); }) as typeof fetch);
  await assert.rejects(generate({ bundle, signal: controller.signal }), /已停止/); assert.equal(calls, 1);
});

test('Qwen provider failures never echo credentials or provider response bodies', async () => {
  const generate = createStudioImageGenerator(env, (async () => new Response('private-qwen-test-token upstream secret', { status: 403 })) as typeof fetch);
  await assert.rejects(generate({ bundle, signal: signal() }), (error: unknown) => {
    assert.ok(error instanceof StudioError); assert.match(error.message, /HTTP 403.*地域/);
    assert.doesNotMatch(error.message, /private-qwen|upstream secret|images\/edits/); return true;
  });
});


test('Qwen retries only a transient storage download, never the paid generation request', async () => {
  let generated = 0, downloaded = 0;
  const generate = createStudioImageGenerator(env, (async (_url, init) => {
    if (init!.method === 'POST') { generated++; return Response.json({ data: [{ url: outputUrl }] }); }
    downloaded++;
    assert.equal(new Headers(init!.headers).has('authorization'), false);
    if (downloaded === 1) throw new TypeError(`network failed ${outputUrl}`, { cause: { code: 'ECONNRESET' } });
    return new Response(PNG);
  }) as typeof fetch);
  assert.deepEqual((await generate({ bundle, signal: signal() })).bytes, PNG);
  assert.equal(generated, 1); assert.equal(downloaded, 2);
});

test('Qwen restarts a truncated download and treats a storage busy response as retryable', async () => {
  for (const first of [
    () => new Response('signed output private failure', { status: 503 }),
    () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError('private truncated download', { cause: { code: 'UND_ERR_SOCKET' } })); } })),
  ]) {
    let generated = 0, downloaded = 0;
    const generate = createStudioImageGenerator(env, (async (_url, init) => {
      if (init!.method === 'POST') { generated++; return Response.json({ data: [{ url: outputUrl }] }); }
      return ++downloaded === 1 ? first() : new Response(PNG);
    }) as typeof fetch);
    assert.deepEqual((await generate({ bundle, signal: signal() })).bytes, PNG);
    assert.equal(generated, 1); assert.equal(downloaded, 2);
  }
});

test('Qwen download diagnostics identify the stage without exposing signed URLs or repeating generation', async () => {
  let generated = 0, downloaded = 0;
  const generate = createStudioImageGenerator(env, (async (_url, init) => {
    if (init!.method === 'POST') { generated++; return Response.json({ data: [{ url: outputUrl }] }); }
    downloaded++;
    throw new TypeError(`private-qwen-test-token ${outputUrl}`, { cause: { code: 'ENOTFOUND', message: 'upstream-secret' } });
  }) as typeof fetch);
  await assert.rejects(generate({ bundle, signal: signal() }), (error: unknown) => {
    assert.ok(error instanceof StudioError); assert.equal(error.code, 'image_download_failed');
    assert.match(error.message, /已返回图片.*下载未完成.*域名解析失败.*2 次/);
    assert.doesNotMatch(error.message, /private-qwen|upstream-secret|Signature|https:|模型配置/); return true;
  });
  assert.equal(generated, 1); assert.equal(downloaded, 2);
});

test('Qwen cancellation prevents further storage retries and distinguishes stopping from timeout', async () => {
  let generated = 0, downloaded = 0;
  const controller = new AbortController();
  const generate = createStudioImageGenerator(env, (async (_url, init) => {
    if (init!.method === 'POST') { generated++; return Response.json({ data: [{ url: outputUrl }] }); }
    downloaded++; controller.abort(); throw new TypeError('private cancelled error');
  }) as typeof fetch);
  await assert.rejects(generate({ bundle, signal: controller.signal }), (error: unknown) => {
    assert.ok(error instanceof StudioError); assert.equal(error.code, 'cancelled');
    assert.match(error.message, /三视图图片下载已停止/); assert.doesNotMatch(error.message, /超时|private/); return true;
  });
  assert.equal(generated, 1); assert.equal(downloaded, 1);
});
