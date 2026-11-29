import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';

class SetupError extends Error {}
const HELP = `本地配置 Tokener 模型（不会发起真实推理）
npm run model:configure -- [--base-url https://api.tokener.ai/v1] [--model MODEL_ID]

必须在交互终端运行。API Key 隐藏输入，只保存到当前目录 .env（权限 600）。
支持 api.tokener.ai 和 api.tokener.dev；已有 .env 时拒绝覆盖。
配置完成后需重启已运行的 SSAI daemon，再执行模型验证。`;

function options(args: string[]): { baseUrl: string; model?: string; help: boolean } {
  let baseUrl = 'https://api.tokener.ai/v1';
  let model: string | undefined;
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help') { help = true; continue; }
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (!['--base-url', '--model'].includes(name)) throw new SetupError('只支持 --base-url、--model 和 --help；请勿把 API Key 放在命令参数中。');
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (!value || value.startsWith('--')) throw new SetupError('选项缺少值。使用 --help 查看格式。');
    if (name === '--base-url') baseUrl = value; else model = value;
  }
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new SetupError('Base URL 格式无效。'); }
  if (url.protocol !== 'https:' || !['api.tokener.ai', 'api.tokener.dev'].includes(url.hostname) || url.username || url.password || url.search || url.hash || (url.port && url.port !== '443')) {
    throw new SetupError('本工具只将密钥发送至 HTTPS 的 api.tokener.ai 或 api.tokener.dev，不允许 URL 凭证、查询参数或自定义端口。');
  }
  return { baseUrl: url.toString().replace(/\/+$/, ''), model, help };
}

async function hiddenSecret(): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') throw new SetupError('必须在交互终端输入密钥；不接受管道、命令参数或聊天中的密钥。');
  process.stdout.write('Tokener API Key（隐藏输入）：');
  const originalRaw = Boolean(process.stdin.isRaw);
  return new Promise<string>((resolve, reject) => {
    let value = '';
    const finish = (error?: Error) => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.setRawMode(originalRaw);
      process.stdin.pause();
      process.stdout.write('\n');
      if (error) reject(error); else resolve(value);
      value = '';
    };
    const onEnd = () => finish(new SetupError('输入已取消，没有保存配置。'));
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') { finish(); return; }
        if (char === '\u0003' || char === '\u0004') { finish(new SetupError('输入已取消，没有保存配置。')); return; }
        if (char === '\u007f' || char === '\b') { value = value.slice(0, -1); continue; }
        if (char >= ' ' && char <= '~' && value.length < 1_024) value += char;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.resume();
  });
}

function validModel(model: string): boolean { return /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(model); }

async function listModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const response = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok || !response.body) throw new SetupError('MODEL_LIST_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 1_048_576) { await reader.cancel(); throw new SetupError('MODEL_LIST_TOO_LARGE'); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(parsed?.data)) throw new SetupError('MODEL_LIST_INVALID');
  return [...new Set<string>(parsed.data.map((item: unknown) => (item as { id?: unknown })?.id).filter((id: unknown): id is string => typeof id === 'string' && validModel(id)))].sort();
}

export async function configure(args = process.argv.slice(2)): Promise<void> {
  const flags = options(args);
  if (flags.help) { console.log(HELP); return; }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SetupError('必须在交互终端运行；不接受管道密钥，也不会创建配置文件。');
  const destination = path.resolve('.env');
  if (await fs.lstat(destination).catch(() => undefined)) throw new SetupError('当前目录已有 .env，本工具不会覆盖或读取其中的密钥。请在本地编辑器中修改已有配置。');
  console.log('将保存当前目录的模型配置。密钥只发送至选定的 Tokener /models 接口以读取模型 ID。');
  console.log(`Base URL：${flags.baseUrl}`);
  let apiKey = await hiddenSecret();
  try {
    if (!apiKey || /[\r\n'"\\]/.test(apiKey)) throw new SetupError('密钥为空或包含不支持的字符，没有保存配置。');
    let models: string[] = [];
    try {
      models = await listModels(flags.baseUrl, apiKey);
      if (models.length) {
        console.log('可用模型 ID：');
        for (let i = 0; i < Math.min(models.length, 200); i++) console.log(`${i + 1}. ${models[i]}`);
        if (models.length > 200) console.log('仅显示前 200 个；也可手动输入完整模型 ID。');
      } else console.log('接口没有返回可用模型 ID，可手动输入。');
    } catch { console.log('未能读取模型列表，可手动输入模型 ID。未输出服务响应或认证信息。'); }
    let model = flags.model;
    if (!model) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const entered = (await rl.question('模型编号或完整模型 ID：')).trim();
        model = /^\d+$/.test(entered) ? models[Number(entered) - 1] : entered;
      } finally { rl.close(); }
    }
    if (!model || !validModel(model)) throw new SetupError('模型 ID 无效，没有保存配置。请使用服务返回的完整 ID。');
    const content = [
      '# Local SSAI model configuration. Do not commit or share this file.',
      `TOKENER_API_KEY='${apiKey}'`,
      `SSAI_MODEL_BASE_URL='${flags.baseUrl}'`,
      `SSAI_MODEL_ID='${model}'`,
      'SSAI_MODEL_API_KEY_ENV=TOKENER_API_KEY',
      '',
    ].join('\n');
    try { await fs.writeFile(destination, content, { mode: 0o600, flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SetupError('配置期间 .env 已被创建，本工具没有覆盖它。');
      throw new SetupError('无法保存 .env，请检查当前目录的写入权限。');
    }
    await fs.chmod(destination, 0o600);
    console.log(`配置已保存到 ${destination}（权限 600）。模型：${model}`);
    console.log('尚未执行真实模型推理；读取模型列表成功也不代表推理已验证。');
    console.log('如 SSAI 运行端已启动，请执行 runtime stop，待当前调用结束退出后再 runtime start，并运行模型验证。');
  } finally { apiKey = ''; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  configure().catch(error => {
    console.error(error instanceof SetupError ? error.message : '配置失败，没有输出任何认证信息。请检查网络和本地文件权限后重试。');
    process.exitCode = 1;
  });
}
