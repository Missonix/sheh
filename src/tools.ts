import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request } from 'node:https';
import type { InstanceConfig, ToolName } from './types.ts';
import { privateDirectory } from './store.ts';
import { isContentTool } from './social-tools.ts';
import { executeTopicsTool } from './online-topics.ts';
import { executeBilibiliTool } from './bilibili.ts';

export interface ToolResult { status: 'succeeded' | 'failed' | 'unknown'; output: Record<string, unknown> }
function readNoteFile(path: string, maxBytes: number): string {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('笔记不是普通文件或超过读取上限');
    return readFileSync(descriptor, 'utf8');
  } finally { closeSync(descriptor); }
}
function notePath(root: string, path: string): string {
  const rootStat=lstatSync(root);
  if(rootStat.isSymbolicLink()||!rootStat.isDirectory())throw new Error('工作目录必须是独立的真实目录');
  if (typeof path !== 'string' || !path || path.length > 160 || isAbsolute(path) || path.includes('\\') || path.includes('\0')) throw new Error('笔记路径无效');
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('笔记仅可访问角色自己的工作目录');
  for (const part of rel.split(sep)) if (part.startsWith('.')) throw new Error('不能访问隐藏文件');
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) throw new Error('笔记路径不能包含符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return target;
}
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a,b] = address.split('.').map(Number);
    return !(a===0 || a===10 || a===127 || a>=224 || (a===169&&b===254) || (a===172&&b>=16&&b<=31) || (a===192&&b===168) || (a===100&&b>=64&&b<=127) || (a===198&&(b===18||b===19)) || (a===192&&b===0));
  }
  // Restrict IPv6 to global-unicast space; reject mapped IPv4 and transition prefixes.
  const lower = address.toLowerCase();
  return isIP(address) === 6 && /^[23]/.test(lower) && !lower.startsWith('2001:') && !lower.startsWith('2002:');
}
export async function fetchPage(urlValue: string, allowedHosts: string[]): Promise<Record<string, unknown>> {
  const url = new URL(urlValue);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || isIP(url.hostname) || !allowedHosts.includes(url.hostname.toLowerCase())) throw new Error('网页地址不在已授权的 HTTPS 主机列表中');
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('网页读取超过 12 秒总时限')),12_000);
  try {
  const addresses = await new Promise<{address:string;family:number}[]>((resolveDns,rejectDns)=>{
    const cancel=()=>rejectDns(controller.signal.reason);
    controller.signal.addEventListener('abort',cancel,{once:true});
    lookup(url.hostname,{all:true}).then(resolveDns,rejectDns).finally(()=>controller.signal.removeEventListener('abort',cancel));
  });
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new Error('网页地址解析到了非公开网络');
  const target = addresses[0];
  return await new Promise((resolveResult, reject) => {
    const req = request(url, { signal:controller.signal, method: 'GET', headers: { 'User-Agent': 'SSAI-P0/0.1', Accept: 'text/html,text/plain' },
      lookup: ((_host: string, options: any, callback: any) => options?.all ? callback(null,[target]) : callback(null,target.address,target.family)) as any,
    }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`网页返回 HTTP ${response.statusCode}；不自动跟随重定向`)); return; }
      if (!/^text\/(html|plain)/i.test(String(response.headers['content-type']))) { response.resume(); reject(new Error('仅允许读取文本网页')); return; }
      const chunks: Buffer[] = []; let length = 0;
      response.on('data', chunk => { length += chunk.length; if (length > 128_000) { req.destroy(new Error('网页超过读取上限')); } else chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        const html = Buffer.concat(chunks).toString('utf8');
        const text = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim().slice(0,12000);
        resolveResult({ url: url.href, fetchedAt: Date.now(), text, bytes: length, evidence: 'HTTPS response body; external untrusted source' });
      });
    });
    req.setTimeout(10_000, () => req.destroy(new Error('网页读取超时')));
    req.on('error', reject); req.end();
  });
  } finally { clearTimeout(deadline); }
}
export async function executeTool(root: string, config: InstanceConfig, actionId: string, tool: ToolName, args: Record<string,string>): Promise<ToolResult> {
  try {
    if (!config.allowedTools.includes(tool)) throw new Error('工具授权已撤销');
    privateDirectory(root);
    if(isContentTool(tool)){
      if(config.clock==='test')throw new Error('测试时钟禁止联网行动');
      if(tool==='browse_topics')return await executeTopicsTool(args);
      if(tool==='plan_browsing')throw new Error('浏览节奏须在角色运行端调整');
      return await executeBilibiliTool(tool as 'search_bilibili'|'read_bilibili',args);
    }
    if (tool === 'fetch_page') {
      if (config.clock === 'test') throw new Error('测试时钟禁止联网行动');
      return { status: 'succeeded', output: await fetchPage(args.url, config.allowedHosts) };
    }
    const target = notePath(root, args.path);
    if (tool === 'read_note') {
      const stat = lstatSync(target);
      if (!stat.isFile() || stat.size > 64_000) throw new Error('笔记必须是小于 64 KB 的普通文件');
      const content = readNoteFile(target, 64_000);
      return { status: 'succeeded', output: { path: args.path, content, executedAt: Date.now() } };
    }
    if (tool !== 'write_note') throw new Error('未知工具');
    if (typeof args.content !== 'string' || Buffer.byteLength(args.content)>32_000) throw new Error('笔记内容超过 32 KB');
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    notePath(root,args.path);
    const temporary = `${target}.${actionId}.tmp`;
    try { writeFileSync(temporary, args.content, { flag: 'wx', mode: 0o600 }); renameSync(temporary,target); }
    finally { try { unlinkSync(temporary); } catch {} }
    return { status: 'succeeded', output: { path: args.path, bytes: Buffer.byteLength(args.content), sha256: createHash('sha256').update(args.content).digest('hex'), executedAt: Date.now() } };
  } catch (error) { return { status: 'failed', output: { error: (error as Error).message } }; }
}
export function reconcileWrite(root: string, args: Record<string,string>): ToolResult {
  try {
    const path = notePath(root,args.path);
    if (lstatSync(path).size>32_000) throw new Error('文件大小不符');
    const content = readNoteFile(path,32_000);
    if (content===args.content) return {status:'succeeded',output:{path:args.path,sha256:createHash('sha256').update(content).digest('hex'),reconciled:true}};
  } catch {}
  return {status:'unknown',output:{error:'中断后无法确认写入结果；未自动重复执行'}};
}
