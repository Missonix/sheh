import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { createStudioImageGenerator, StudioError } from '../src/character-studio-model.ts';
import type { StudioBundle } from '../src/character-studio.ts';

const env = { SSAI_IMAGE_MODEL_ID: 'qwen-image-3.0', SSAI_IMAGE_MODEL_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', SSAI_IMAGE_MODEL_API_KEY_ENV: 'IMAGE_TOKEN', IMAGE_TOKEN: 'private-reference-test-token' };
const bundle = { appearance: { age: 28, description: '成年女性，黑色短发。' }, persona: { identity: '花店店主', background: '早晨照料植物。' } } as StudioBundle;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6iUAAAAASUVORK5CYII=', 'base64');
const outputUrl = 'https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/result.png';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
let largeFixture: Promise<Buffer>;
function largePNG() {
  // A genuinely encoded 10.6 MB PNG with EXIF orientation, not padding or a
  // truncated magic header. Distinct quadrants also detect cropping/rotation.
  return largeFixture ??= (async () => {
    const width = 2304, height = 1536, pixels = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const color = y < height / 2 ? x < width / 2 ? [240, 20, 20] : [20, 240, 20] : x < width / 2 ? [20, 20, 240] : [240, 240, 20];
      const i = (y * width + x) * 3; pixels[i] = color[0]!; pixels[i + 1] = color[1]!; pixels[i + 2] = color[2]!;
    }
    const bytes = await sharp(pixels, { raw: { width, height, channels: 3 } }).withMetadata({ orientation: 6 }).png({ compressionLevel: 0 }).toBuffer();
    assert.ok(bytes.length > 10_000_000 && bytes.length < 16_000_000);
    return bytes;
  })();
}

test('oversized Qwen reference is uploaded as a bounded JPEG copy while preserving the original exactly', async () => {
  const original = await largePNG(), before = digest(original);
  let calls = 0, uploaded: Buffer | undefined;
  const generate = createStudioImageGenerator(env, (async (_url, init) => {
    if (++calls === 2) return new Response(PNG);
    const body = JSON.parse(String(init!.body));
    assert.match(body.image, /^data:image\/jpeg;base64,/);
    uploaded = Buffer.from(body.image.split(',')[1], 'base64');
    assert.ok(uploaded.byteLength <= 10_000_000);
    return Response.json({ data: [{ url: outputUrl }] });
  }) as typeof fetch);
  await generate({ bundle, kind: 'lifestyle', reference: { bytes: original, mime: 'image/png' }, signal: new AbortController().signal });
  assert.equal(calls, 2); assert.equal(digest(original), before);
  const metadata = await sharp(uploaded!).metadata();
  assert.equal(metadata.format, 'jpeg'); assert.equal(metadata.orientation, undefined);
  assert.equal(metadata.height, 2048); assert.equal(metadata.width, 1365);
  const topLeft = await sharp(uploaded!).extract({ left: 10, top: 10, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(topLeft[2]! > 200 && topLeft[0]! < 40 && topLeft[1]! < 40, 'EXIF rotation is applied; the former bottom-left blue quadrant is at top-left');
});

test('small Qwen references retain exact bytes and MIME rather than undergoing lossy re-encoding', async () => {
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async (_url, init) => {
    if (++calls === 2) return new Response(PNG);
    assert.equal(JSON.parse(String(init!.body)).image, `data:image/png;base64,${PNG.toString('base64')}`);
    return Response.json({ data: [{ url: outputUrl }] });
  }) as typeof fetch);
  await generate({ bundle, kind: 'lifestyle', reference: { bytes: PNG, mime: 'image/png' }, signal: new AbortController().signal });
  assert.equal(calls, 2);
});

test('corrupt oversized reference is rejected before a paid request without changing source bytes', async () => {
  const corrupt = Buffer.from(await largePNG()); const dataOffset = corrupt.indexOf(Buffer.from('IDAT')) + 4; corrupt.fill(255, dataOffset, dataOffset + 100);
  const before = digest(corrupt); let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => { calls++; return new Response(); }) as typeof fetch);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes: corrupt, mime: 'image/png' }, signal: new AbortController().signal }), (error: unknown) => {
    assert.ok(error instanceof StudioError); assert.equal(error.code, 'invalid_image');
    assert.match(error.message, /安全解码或压缩/); assert.doesNotMatch(error.message, /private-reference|libvips|IHDR/); return true;
  });
  assert.equal(calls, 0); assert.equal(digest(corrupt), before);
});

test('cancelling while oversized reference is being prepared never submits a paid image request', async () => {
  const bytes = await largePNG(), controller = new AbortController(); let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => { calls++; return new Response(); }) as typeof fetch);
  const pending = generate({ bundle, kind: 'lifestyle', reference: { bytes, mime: 'image/png' }, signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(pending, (error: unknown) => error instanceof StudioError && error.code === 'cancelled' && /参考图处理已停止/.test(error.message));
  assert.equal(calls, 0);
});

test('reference preprocessing rejects a real encoded decompression-heavy image above its pixel limit', async () => {
  const width = 4001, height = 4000, pixels = Buffer.alloc(width * height * 3);
  let seed = 12345;
  for (let i = 0; i < pixels.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; pixels[i] = seed & 3;
  }
  const bytes = await sharp(pixels, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 6, adaptiveFiltering: false }).toBuffer();
  assert.ok(bytes.length > 10_000_000 && bytes.length < 16_000_000);
  let calls = 0;
  const generate = createStudioImageGenerator(env, (async () => { calls++; return new Response(); }) as typeof fetch);
  await assert.rejects(generate({ bundle, kind: 'lifestyle', reference: { bytes, mime: 'image/png' }, signal: new AbortController().signal }), (error: unknown) => error instanceof StudioError && error.code === 'invalid_image' && /1600 万像素/.test(error.message));
  assert.equal(calls, 0);
});
