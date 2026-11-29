#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promises as fs, openSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { request, isReachable, RpcError } from '../src/client.ts';
import { runServer, withOfflineKernel } from '../src/server.ts';
import type { Message, RuntimeStatus } from '../src/types.ts';
import type { Reminder } from '../src/reminder-types.ts';
import type { WorldEvent, WorldFact } from '../src/world-types.ts';
import type { NovelEntry, NarrativeMind } from '../src/narrative-types.ts';

const HELP = `SSAI 平行世界俱乐部 · 终端验证版
本产品中的交流对象是 AI 虚构角色。demo 为离线机制测试，不调用真实模型。

init --id linche --character characters/linche.json --provider demo|openclaw --clock real|test
runtime start [--foreground] | runtime stop | runtime status
admin [--port 4317]                      打开本地管理员服务（此终端保持运行）
chat [--id linche]                       连接聊天，/quit 退出终端（角色继续运行）
send <text> [--key idempotency]           发送一条消息
inbox [--after N]                        查看消息（显式查询，不改变聊天已读位置）
inspect [state|life|world|novel|reminders|events|memories|runs|actions|conversation]
reminder cancel <reminder-id>            取消指定提醒；已投递或错过的记录不会删除
pause | resume                          暂停或恢复指定角色
receipt [--event ID]                     查看消息处理回执，默认最近一条
retry [--event ID]                       立即重排失败或等待重试的模型事件
clock advance --minutes N               推进测试时钟
memory set <key> <content> | memory forget <key>
memory access <key> <automatic|recall_only>  自动想起或仅主动回想；不删除原始经历
export --out PATH | doctor

全局选项：--data <dir>（默认当前目录 .ssai）、--id <id>（默认 linche）`;

function parseArgs(args: string[]): { words: string[]; flags: Record<string, string | boolean> } {
  const words: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { words.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const eq = arg.indexOf('=');
    const key = arg.slice(2, eq < 0 ? undefined : eq);
    if (key === 'foreground' || key === 'help') { flags[key] = true; continue; }
    if (!['id', 'character', 'provider', 'clock', 'data', 'key', 'after', 'minutes', 'out', 'port', 'event'].includes(key)) throw new RpcError('BAD_ARGUMENT', `未知选项：--${key}`);
    const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
    if (!value || value.startsWith('--')) throw new RpcError('BAD_ARGUMENT', `--${key} 需要一个值。`);
    flags[key] = value;
  }
  return { words, flags };
}

function numberFlag(value: string | boolean | undefined, name: string, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  const parsed = Number(value);
  if (typeof value !== 'string' || !Number.isFinite(parsed) || parsed < 0) throw new RpcError('BAD_ARGUMENT', `${name} 必须是非负数字。`);
  return parsed;
}

function print(value: unknown): void { console.log(JSON.stringify(value, null, 2)); }
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
type ReminderReceipt = Reminder & { displayed?: boolean; blockedReason?: string };

function terminalText(value: unknown): string {
  return stripVTControlCharacters(String(value ?? '')).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function reminderTime(value: number | null | undefined, timezone?: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '尚无记录';
  const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, ...(timezone ? { timeZone: timezone } : {}) };
  try { return new Intl.DateTimeFormat('zh-CN', options).format(value); }
  catch { delete options.timeZone; return new Intl.DateTimeFormat('zh-CN', options).format(value); }
}

function reminderLabel(reminder: ReminderReceipt): string {
  if (reminder.status === 'pending') return reminder.blockedReason ? '已接受，暂缓投递' : '已接受，等待到期投递';
  if (reminder.status === 'delivered') return reminder.displayed === true ? '已入箱，终端已显示' : reminder.displayed === false ? '已入箱，等待终端显示' : '已入箱，终端展示待确认';
  if (reminder.status === 'missed') return '已错过，不补发过时提醒';
  if (reminder.status === 'cancelled') return '已取消';
  return terminalText(reminder.status);
}

function printReminder(reminder: ReminderReceipt, timezone?: string, compact = false, instanceId?: string): void {
  console.log(`${compact ? '  ' : ''}提醒 ${terminalText(reminder.id)}：${reminderLabel(reminder)}`);
  console.log(`  到期：${reminderTime(reminder.dueAt, timezone)} · 截止：${reminder.expiresAt == null ? reminder.status === 'pending' ? '模型未设截止，恢复后继续投递' : '模型未设截止' : reminderTime(reminder.expiresAt, timezone)}`);
  if (reminder.deliveredAt != null) console.log(`  实际入箱：${reminderTime(reminder.deliveredAt, timezone)}${reminder.messageId != null ? ` · 消息 #${reminder.messageId}` : ''}`);
  if (reminder.blockedReason) console.log(`  当前阻挡：${terminalText(reminder.blockedReason)}`);
  if (reminder.origin === 'legacy_audit') console.log('  历史审计补记：原请求有回复，不代表曾成功创建或投递定时任务；不追溯补发。');
  if (!compact) {
    console.log(`  原请求：${terminalText(reminder.requestText)}`);
    console.log(`  来源事件：${terminalText(reminder.sourceEventId)}`);
    if (reminder.status === 'pending') console.log(`  取消方式：npm run club -- reminder cancel ${terminalText(reminder.id)} --id ${instanceId || '<角色ID>'}`);
  }
}

function printWorld(world: { revision: number; nextEventAt?: number; lastError?: string | null; facts: WorldFact[]; recentEvents: WorldEvent[] } | undefined, timezone?: string): void {
  if (!world) { console.log('世界尚未初始化。独立世界生成后可查看事实、原因与活动结果。'); return; }
  console.log(`虚构世界 · 事实版本 ${world.revision} · 下次生成 ${reminderTime(world.nextEventAt, timezone)}`);
  if (world.lastError) console.log(`世界等待生成恢复：${terminalText(world.lastError)}。保留已提交事实，不补造经历。`);
  console.log('当前世界事实：');
  if (!world.facts?.length) console.log('  尚无持久事实。');
  for (const fact of world.facts ?? []) {
    console.log(`  ${terminalText(fact.key)}：${terminalText(fact.value)}`);
    console.log(`    来源 ${terminalText(fact.sourceEventId)} · ${reminderTime(fact.updatedAt, timezone)}`);
  }
  console.log('最近世界事件（最多 10 条）：');
  if (!world.recentEvents?.length) console.log('  尚无已提交事件。安静或等待生成不代表已有新经历。');
  const kinds = { external: '外部事件', activity_progress: '活动进展', activity_outcome: '活动结果', dream: '梦境 · 非现实' };
  const outcomes = { succeeded: '达成', partial: '部分进展', setback: '受挫' };
  for (const event of (world.recentEvents ?? []).slice(0, 10)) {
    console.log(`  ${reminderTime(event.at, timezone)} · ${kinds[event.kind] || terminalText(event.kind)} · ${terminalText(event.title)}`);
    console.log(`    ${terminalText(event.detail)}`);
    if (event.outcome) console.log(`    结果：${outcomes[event.outcome] || terminalText(event.outcome)}`);
    for (const change of event.changes ?? []) console.log(`    ${terminalText(change.key)}：${change.before === null ? '此前无记录' : terminalText(change.before)} → ${terminalText(change.after)}`);
    console.log(`    原因：${event.causes?.length ? event.causes.map(terminalText).join('、') : '未列出因果引用'} · 事件 ${terminalText(event.id)}`);
  }
  console.log('世界事件与角色解释分开记录；它们不代表在用户设备或真实平台执行过操作。');
}

function printNovel(narrative: { entries: NovelEntry[]; mind: NarrativeMind; nextEventAt?: number; error?: string | null } | undefined, timezone?: string): void {
  if (!narrative) { console.log('叙事尚未初始化；原有生活与消息记录仍可分别查询。'); return; }
  const entries = [...(narrative.entries ?? [])].sort((a, b) => a.seq - b.seq).slice(-20);
  console.log(`小说总账 · 最近 ${entries.length} 段 · 下次推进 ${reminderTime(narrative.nextEventAt, timezone)}`);
  if (narrative.error) console.log(`新的叙事尚未完成：${terminalText(narrative.error)}。已有记录保持不变。`);
  const authors = { narrator: '叙事者', perception: '感知层', character: '角色', user: '用户', runtime: '运行端' };
  const kinds = { world: '世界变化', npc_action: '他人行动', npc_thought: '他人内心', perception: '角色感知', psychology: '心理描写', speech: '对话原文', embodied: '角色行动', tool_request: '工具请求', tool_result: '工具结果', user_message: '用户原文', delivery: '投递记录', reminder: '定时提醒', dream: '梦境 · 非现实', migration: '历史迁移' };
  if (!entries.length) console.log('还没有已提交的新段落。等待或模型错误不会替换为预写片段。');
  for (const entry of entries) {
    console.log(`\n#${entry.seq} ${reminderTime(entry.at, timezone)} · ${authors[entry.author] || terminalText(entry.author)} · ${kinds[entry.kind] || terminalText(entry.kind)}`);
    if (['psychology', 'npc_thought', 'dream'].includes(entry.kind)) console.log('  [私密心理描写或梦境已折叠；管理员可在控制台展开，或用 inspect novel 查看原记录。]');
    else console.log(terminalText(entry.text));
    console.log(`  来源事件 ${terminalText(entry.sourceEventId)} · 记录 ${terminalText(entry.id)}`);
  }
  if (narrative.mind) {
    console.log(`\n当前关注：${terminalText(narrative.mind.focus) || '尚未记录'}`);
    console.log(`接下来想做：${narrative.mind.intentions?.map(terminalText).join('；') || '尚未留下明确意图'}`);
  }
  console.log('叙事者所知不等于角色已知；用户原文、对话和工具回执可在控制台按来源核对。');
}

async function startRuntime(dataRoot: string): Promise<void> {
  if (await isReachable(dataRoot)) { print({ connected: true, message: '运行端已连接。', ...(await request<object>(dataRoot, 'status')) }); return; }
  await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const logFile = path.join(dataRoot, 'runtime.log');
  const fd = openSync(logFile, 'a', 0o600);
  await fs.chmod(logFile, 0o600);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), 'runtime', 'start', '--foreground', '--data', dataRoot], {
    detached: true, stdio: ['ignore', fd, fd], cwd: process.cwd(),
  });
  closeSync(fd);
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  child.unref();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (spawnError) throw new RpcError('START_FAILED', spawnError.message);
    try {
      const live = await request<{ pid: number }>(dataRoot, 'ping', {}, Math.min(500, Math.max(1, deadline - Date.now())));
      print({ connected: true, pid: live.pid, message: '运行端已连接，退出此终端后仍会继续运行。', logFile });
      return;
    } catch { /* Keep checking until the bounded startup deadline. */ }
    if (child.exitCode !== null || child.signalCode !== null) throw new RpcError('START_FAILED', `运行端启动失败，请查看 ${logFile}。`);
    await delay(Math.min(200, Math.max(0, deadline - Date.now())));
  }
  throw new RpcError('START_TIMEOUT', `10 秒内未连接运行端；请查看 ${logFile} 和 runtime status。未强制终止进程。`);
}

async function chat(dataRoot: string, id: string): Promise<void> {
  const status = await request<{ instances: RuntimeStatus[] }>(dataRoot, 'status', { id });
  const instance = status.instances.find(item => item.id === id);
  if (!instance) throw new RpcError('INSTANCE_NOT_FOUND', `没有角色实例 ${id}，请先 init。`);
  console.log(`已连接：${instance.name}（${id}） · AI 虚构角色`);
  console.log(instance.provider === 'demo' ? '当前为 demo 离线机制测试；回复由固定逻辑生成，不代表真实模型自然度。' : '当前使用 OpenClaw；实际模型或工具失败会保留为错误状态，不替换成 demo 回复。');
  console.log('/status 查看消息回执，/reminders 查看提醒，/novel 阅读小说总账，/world 查看世界，/thoughts 查看决策摘要，/quit 关闭聊天；/help 查看命令。');
  const cursorFile = path.join(dataRoot, `terminal-${id}.cursor.json`);
  let cursor = 0;
  let pendingDisplayed: number[] = [];
  try {
    const saved = JSON.parse(await fs.readFile(cursorFile, 'utf8'));
    if (Number.isSafeInteger(saved.cursor) && saved.cursor >= 0) cursor = saved.cursor;
    if(Array.isArray(saved.pendingDisplayed))pendingDisplayed=[...new Set(saved.pendingDisplayed.filter((value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>0&&Number(value)<=cursor))].slice(0,1000) as number[];
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('聊天已读位置无法读取，将重新显示历史消息。'); }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  const lines = rl[Symbol.asyncIterator]();
  let ended = false;
  let polling = false;
  let connected = true;
  let watchedEvent: string | undefined;
  let receiptSignature = '';
  let lastReceiptPoll = 0;
  const saveCursor = async () => {
    const temporary = `${cursorFile}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify({ cursor, pendingDisplayed }), { mode: 0o600 });
    await fs.rename(temporary, cursorFile);
  };
  const confirmDisplayed = async () => {
    if(!pendingDisplayed.length)return;
    await request(dataRoot,'displayed',{id,messageIds:pendingDisplayed},5_000);
    pendingDisplayed=[];
    await saveCursor();
  };
  const pollReceipt = async (force = false) => {
    if (!force && Date.now() - lastReceiptPoll < 2_000) return;
    lastReceiptPoll = Date.now();
    const result = await request<any>(dataRoot, 'receipt', { id, ...(watchedEvent ? { eventId: watchedEvent } : {}) }, 5_000);
    const receipt = result.receipt;
    if (!receipt) { if (force) console.log('还没有发送消息。'); return; }
    const reminders: ReminderReceipt[] = Array.isArray(receipt.reminders) ? receipt.reminders : [];
    const signature = JSON.stringify([receipt.eventId, receipt.stage, receipt.attempts, receipt.error, receipt.displayed, reminders.map(reminder => [reminder.id, reminder.status, reminder.dueAt, reminder.expiresAt, reminder.deliveredAt, reminder.displayed, reminder.blockedReason])]);
    if (force || signature !== receiptSignature) {
      console.log(`\n回执 ${receipt.eventId.slice(0, 8)}：${receipt.label}${receipt.attempts ? ` · 已尝试 ${receipt.attempts} 次` : ''}`);
      if (receipt.error) console.log(`上次错误：${receipt.error}`);
      if (['sleeping', 'retry_wait', 'budget'].includes(receipt.stage)) console.log(`预计可处理时间：${new Date(receipt.dueAt).toLocaleString('zh-CN')}`);
      if (reminders.length) {
        console.log('回复已保存 ≠ 提醒已送达；定时任务状态：');
        for (const reminder of reminders) printReminder(reminder, undefined, true);
        console.log('终端显示只表示本机已展示，不代表用户已读。');
      }
      receiptSignature = signature;
    }
  };
  const poll = async () => {
    if (ended || polling) return;
    polling = true;
    try {
      // Resume receipts saved after actual display without replaying messages.
      await confirmDisplayed();
      const result = await request<{ messages: Message[]; cursor: number }>(dataRoot, 'inbox', { id, after: cursor }, 5_000);
      if (!connected) { console.log('\n运行端已重新连接。'); connected = true; }
      for (const message of result.messages) {
        if (message.id > cursor && message.direction === 'out') {
          console.log(`\n${instance.name}${message.reminderId ? ' · 定时提醒' : message.proactive ? ' · 主动消息' : ''}：${message.text}`);
          pendingDisplayed.push(message.id);
        }
      }
      if (Number.isSafeInteger(result.cursor) && result.cursor > cursor) {
        cursor = result.cursor;
        await saveCursor();
      }
      await confirmDisplayed();
      await pollReceipt();
      if (process.stdin.isTTY) rl.prompt(true);
    } catch (error) {
      if (connected) console.error(`\n运行端连接中断：${error instanceof Error ? error.message : String(error)}`);
      connected = false;
    } finally { polling = false; }
  };
  rl.setPrompt('你：');
  await poll();
  const interval = setInterval(() => { void poll(); }, 500);
  const interrupt = () => rl.close();
  rl.on('SIGINT', interrupt);
  try {
    for await (const line of lines) {
      const text = line.trim();
      if (text === '/quit') break;
      if (text === '/help') console.log(`自由输入消息。/status 消息回执；/reminders 提醒任务；/novel 小说总账；/world 世界事实与事件；/thoughts 最近角色决策摘要；/admin 控制台启动方式；/quit 退出。取消指定提醒可在项目目录另开终端运行 npm run club -- reminder cancel <提醒ID> --id ${id}。`);
      else if (text === '/admin') console.log(`另开终端运行：${JSON.stringify(path.resolve('club'))} admin；然后访问 http://127.0.0.1:4317。`);
      else if (text === '/status') { try { await pollReceipt(true); } catch (error) { console.error(String(error)); } }
      else if (text === '/reminders') {
        try {
          const snapshot = await request<{ detail?: { reminders?: ReminderReceipt[]; persona?: { timezone?: string } } }>(dataRoot, 'diagnostics', { id });
          const reminders = snapshot.detail?.reminders ?? [];
          if (!reminders.length) console.log('还没有提醒任务。模型接受请求后才会持久登记；口头回复不等于到期投递。');
          else {
            console.log(`提醒记录 ${reminders.length} 条 · 回复与提醒投递分别计状态：`);
            for (const reminder of reminders) printReminder(reminder, snapshot.detail?.persona?.timezone, false, id);
          }
        } catch (error) { console.error(`无法读取提醒：${error instanceof Error ? error.message : String(error)}`); }
      }
      else if (text === '/novel') {
        try {
          const snapshot = await request<{ detail?: { narrative?: Parameters<typeof printNovel>[0]; persona?: { timezone?: string } } }>(dataRoot, 'diagnostics', { id });
          printNovel(snapshot.detail?.narrative, snapshot.detail?.persona?.timezone);
        } catch (error) { console.error(`无法读取叙事：${error instanceof Error ? terminalText(error.message) : terminalText(error)}`); }
      }
      else if (text === '/world') {
        try {
          const snapshot = await request<{ detail?: { world?: Parameters<typeof printWorld>[0]; persona?: { timezone?: string } } }>(dataRoot, 'diagnostics', { id });
          printWorld(snapshot.detail?.world, snapshot.detail?.persona?.timezone);
        } catch (error) { console.error(`无法读取世界：${error instanceof Error ? terminalText(error.message) : terminalText(error)}`); }
      }
      else if (text === '/thoughts') {
        try { const result = await request<any>(dataRoot, 'inspect', {id, section:'state'}); console.log(`最近一次已提交的决策摘要：${result.state.lastSummary || '还没有成功提交的决策。'}`); }
        catch (error) { console.error(String(error)); }
      }
      else if (text) {
        const key = randomUUID();
        try {
          const result = await request<any>(dataRoot, 'send', { id, text, key });
          watchedEvent = result.eventId;
          console.log(`已收到并保存 · 回执 ${result.eventId.slice(0, 8)}`);
          await pollReceipt(true);
        }
        catch (error) { console.error(`发送未确认：${error instanceof Error ? error.message : String(error)}\n核对 inbox；需要重试时使用 --key ${key}。`); }
      }
      if (process.stdin.isTTY) rl.prompt();
    }
  } finally {
    ended = true;
    clearInterval(interval);
    rl.off('SIGINT', interrupt);
    rl.close();
    console.log('聊天终端已关闭。运行端是否继续运行可用 runtime status 查看。');
  }
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const [major,minor]=process.versions.node.split('.').map(Number);
  if (!((major===24&&minor>=16)||(major===26&&minor>=1)||major>26)) {
    throw new RpcError('NODE_VERSION_UNSUPPORTED','当前 Node 不满足 OpenClaw 要求。请先 npm ci，再通过 npm run club 启动项目内的 Node。');
  }
  try { process.loadEnvFile(path.resolve('.env')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new RpcError('ENV_FILE_ERROR', '无法加载当前目录的 .env；请检查文件格式和访问权限。');
  }
  const { words, flags } = parseArgs(args);
  if (flags.help || !words.length || words[0] === 'help') { console.log(HELP); return; }
  const dataRoot = path.resolve(String(flags.data || '.ssai'));
  const id = String(flags.id || 'linche');
  if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id)) throw new RpcError('BAD_INSTANCE_ID', '角色 ID 只能使用 1–48 个小写字母、数字、下划线或连字符，首位必须为小写字母。');
  const [command, subcommand, ...rest] = words;
  if (command === 'admin') {
    const port = numberFlag(flags.port, '--port', 4317);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RpcError('BAD_ARGUMENT', '--port 必须是 1–65535 的整数。');
    const { runAdmin } = await import('../src/admin.ts');
    await runAdmin(dataRoot, port); return;
  }
  if (command === 'runtime') {
    if (subcommand === 'start') { if (flags.foreground) await runServer(dataRoot); else await startRuntime(dataRoot); return; }
    if (subcommand === 'stop') { print(await request(dataRoot, 'shutdown')); return; }
    if (subcommand === 'status') {
      if (!await isReachable(dataRoot)) { print({ connected: false, dataRoot, message: '运行端未连接；可能已停止、正在停止或尚未启动。' }); return; }
      print({ connected: true, ...(await request<object>(dataRoot, 'status')) }); return;
    }
    throw new RpcError('BAD_ARGUMENT', 'runtime 支持 start、stop、status。');
  }
  if (command === 'init') {
    const provider = String(flags.provider || 'demo');
    const clock = String(flags.clock || 'real');
    if (!['demo', 'openclaw'].includes(provider) || !['real', 'test'].includes(clock)) throw new RpcError('BAD_ARGUMENT', 'provider 请选择 demo/openclaw，clock 请选择 real/test。');
    const params = { id, personaPath: path.resolve(String(flags.character || 'characters/linche.json')), provider, clock };
    if (await isReachable(dataRoot)) print(await request(dataRoot, 'init', params));
    else print(await withOfflineKernel(dataRoot, kernel => kernel.init(params as Parameters<typeof kernel.init>[0])));
    if (provider === 'demo') console.log('已选择 demo：仅用于离线机制测试，不调用真实模型。');
    return;
  }
  if (command === 'chat') { await chat(dataRoot, id); return; }
  if (command === 'doctor' && !await isReachable(dataRoot)) { print({ connected: false, ...(await withOfflineKernel(dataRoot, kernel => kernel.dispatch('doctor', { id })) as object) }); return; }
  let method = command;
  let params: Record<string, unknown> = { id };
  if (command === 'send') {
    const text = words.slice(1).join(' ');
    if (!text) throw new RpcError('BAD_ARGUMENT', 'send 需要消息内容。');
    params = { id, text, key: String(flags.key || randomUUID()) };
  } else if (command === 'inbox') {
    const after = numberFlag(flags.after, '--after', 0);
    if (!Number.isSafeInteger(after)) throw new RpcError('BAD_ARGUMENT', '--after 必须是非负整数。');
    params.after = after;
  } else if (command === 'inspect') {
    const section = subcommand || 'state';
    if (!['state', 'life', 'world', 'novel', 'reminders', 'events', 'memories', 'runs', 'actions', 'conversation'].includes(section)) throw new RpcError('BAD_ARGUMENT', '未知 inspect 类型。可查看 state、life、world、novel、reminders、events、memories、runs、actions。');
    params.section = section;
  } else if (command === 'reminder') {
    if (subcommand !== 'cancel' || rest.length !== 1 || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(rest[0])) throw new RpcError('BAD_ARGUMENT', '使用 reminder cancel <提醒ID> --id <角色ID> 取消一条提醒；先用 inspect reminders 查看 ID。');
    method = 'reminder_cancel';
    params.reminderId = rest[0];
  } else if (command === 'retry' || command === 'receipt') {
    if (flags.event) params.eventId = String(flags.event);
  } else if (command === 'clock' && subcommand === 'advance') { method = 'advance'; params.minutes = numberFlag(flags.minutes, '--minutes'); }
  else if (command === 'memory' && subcommand === 'set') {
    if (!rest[0] || !rest.slice(1).join(' ')) throw new RpcError('BAD_ARGUMENT', 'memory set 需要 key 和 content。');
    method = 'memory_set'; params = { id, key: rest[0], content: rest.slice(1).join(' ') };
  } else if (command === 'memory' && subcommand === 'forget') {
    if (!rest[0]) throw new RpcError('BAD_ARGUMENT', 'memory forget 需要 key。');
    method = 'memory_forget'; params.key = rest[0];
  } else if (command === 'memory' && subcommand === 'access') {
    if(rest.length!==2||!['automatic','recall_only'].includes(rest[1]))throw new RpcError('BAD_ARGUMENT','memory access 需要 key 和 automatic 或 recall_only。');
    method='memory_access';params={id,key:rest[0],mode:rest[1]};
  } else if (command === 'export') {
    if (!flags.out) throw new RpcError('BAD_ARGUMENT', 'export 需要 --out PATH。');
    params.out = path.resolve(String(flags.out));
  } else if (!['pause', 'resume', 'retry', 'doctor'].includes(command)) throw new RpcError('BAD_ARGUMENT', '未知命令。使用 --help 查看支持的命令。');
  const result = await request(dataRoot, method, params);
  if (method === 'reminder_cancel') {
    const cancellation = result as { cancelled: boolean; reminder?: Reminder | null };
    print({ ...cancellation, message: cancellation.cancelled ? '已取消这条提醒，不会继续投递；原请求和记录保留。' : cancellation.reminder ? `没有重复取消：当前状态为${reminderLabel(cancellation.reminder)}。` : '没有找到这条提醒，或记录不在当前返回范围；未取消其他提醒。' });
  } else print(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    print({ ok: false, error: { code: error.code || 'ERROR', message: error.message || String(error) } });
    process.exitCode = 1;
  });
}
