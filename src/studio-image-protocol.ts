/** Only the official BaiLian endpoint opts into Qwen's JSON reference-image
 * extension and signed-URL output. Other OpenAI-compatible providers keep
 * their existing multipart/base64 contract. */
export function isQwenImageProtocol(baseUrl: string, modelId: string): boolean {
  if (!/^qwen-image-3\.0(?:-pro)?$/.test(modelId)) return false;
  let url: URL;
  try { url = new URL(baseUrl); } catch { return false; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, '') !== '/compatible-mode/v1') return false;
  return ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'].includes(url.hostname)
    || /^[a-z0-9][a-z0-9-]*\.(?:cn-beijing|ap-southeast-1|us-east-1|eu-central-1|ap-northeast-1)\.maas\.aliyuncs\.com$/.test(url.hostname);
}

/** Documented and authenticated live Qwen Image 3.0 output buckets, not arbitrary OSS buckets.
 * Keep this exact allowlist rather than trusting all aliyuncs.com URLs. */
const QWEN_IMAGE_RESULT_HOSTS = new Set([
  'dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com',
  // Observed from the official Beijing workspace endpoint, 2026-10-29.
  'dashscope-a717.oss-accelerate.aliyuncs.com',
]);
export function qwenImageResultUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !QWEN_IMAGE_RESULT_HOSTS.has(url.hostname)) return null;
    return url;
  } catch { return null; }
}
