import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Kernel } from '../src/kernel.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import { request, isReachable } from '../src/client.ts';
import { startAdmin } from '../src/admin.ts';
import { main } from '../bin/club.ts';
import type { Reminder } from '../src/reminder-types.ts';

// Explicitly invoked live verification: one real model call, synthetic isolated
// conversation, real three-minute deadline, actual daemon and terminal client.
process.loadEnvFile(resolve('.env'));
const dataRoot = await mkdtemp(join(tmpdir(), 'ssai-live-reminder-'));
const id = 'reminder-check';
const kernel = new Kernel(dataRoot);
let chat: ReturnType<typeof spawn> | undefined;
let admin: Awaited<ReturnType<typeof startAdmin>> | undefined;
try {
  await kernel.init({ id, personaPath: resolve('characters/linche.json'), provider: 'openclaw', clock: 'real' });
  const store = kernel.store(id);
  kernel.providers.set(id, new OpenClawProvider({ stateRoot: join(store.dir, 'openclaw'), timeoutMs: 60_000 }));
  store.set('config', { ...store.config, allowedTools: [], lifeEnabled: false });
  store.db.prepare("UPDATE events SET status='done'").run();
  const input = '请在3分钟后提醒我检查这次终端提醒测试结果。这是一个提醒功能测试，请接受并安排，到点主动发一条消息。';
  const sent = await kernel.dispatch('send', { id, text: input, key: 'live-reminder-verification' }) as { eventId: string };
  console.log(JSON.stringify({ phase: 'model', note: '隔离实例，真实模型接受三分钟提醒，不执行外部工具', dataRoot }));
  await kernel.tickInstance(id);
  const accepted = (store.inspect('reminders') as Reminder[])[0];
  if (!accepted) {
    const runs = store.inspect('runs') as any[];
    throw new Error(`没有登记提醒：${runs[0]?.error ?? runs[0]?.decision?.summary ?? '未提交决定'}`);
  }
  assert.equal(accepted.status, 'pending');
  const source = store.db.prepare('SELECT created_at FROM events WHERE id=?').get(sent.eventId) as { created_at: number };
  assert.equal(accepted.dueAt - source.created_at, 180_000);
  const acceptance = store.messages().filter(message => message.direction === 'out');
  const run = (store.inspect('runs') as any[]).find(item => item.event_id === sent.eventId);
  store.set('config', { ...store.config });
  kernel.close();
  await main(['runtime', 'start', '--data', dataRoot]);
  admin = await startAdmin(dataRoot, 4318);
  console.log(JSON.stringify({ phase: 'accepted', dueAt: accepted.dueAt, dueLocal: new Date(accepted.dueAt).toLocaleString('zh-CN'), expiresAt: accepted.expiresAt, adminUrl: admin.url, acceptance }));
  let terminalOutput = '';
  chat = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', resolve('bin/club.ts'), 'chat', '--id', id, '--data', dataRoot], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const terminal = chat;
  await new Promise<void>((resolveDone, reject) => {
    const timeout = setTimeout(() => { terminal.kill('SIGTERM'); reject(new Error('提醒未在终端显示')); }, Math.max(1, accepted.dueAt - Date.now()) + 30_000);
    terminal.once('error', error => { clearTimeout(timeout); reject(error); });
    terminal.stdout!.on('data', chunk => { terminalOutput += chunk.toString(); });
    terminal.stderr!.on('data', chunk => { terminalOutput += chunk.toString(); });
    const poll = setInterval(() => {
      if (terminalOutput.includes(accepted.deliveryText)) terminal.stdin!.write('/quit\n');
    }, 500);
    terminal.once('exit', code => {
      clearTimeout(timeout); clearInterval(poll);
      if (code === 0 && terminalOutput.includes(accepted.deliveryText)) resolveDone();
      else reject(new Error(`终端验证退出，code=${code}`));
    });
  });
  const receipt = await request<any>(dataRoot, 'receipt', { id, eventId: sent.eventId });
  const delivered = receipt.receipt.reminders[0];
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.displayed, true);
  const messages = (await request<any>(dataRoot, 'inbox', { id })).messages;
  assert.equal(messages.filter((message: any) => message.reminderId === accepted.id).length, 1);
  const runsAfter = await request<any[]>(dataRoot, 'inspect', { id, section: 'runs' });
  assert.equal(runsAfter.length, 1, 'accepted reminder must not need a new model call');
  const evidence = { verifiedAt: new Date().toISOString(), provider: 'OpenClaw / configured Tokener', input,
    receivedAt: source.created_at, acceptance, decision: run.decision, usage: run.usage,
    reminder: delivered, deliveryDelayMs: delivered.deliveredAt - accepted.dueAt,
    verified: { realModel: true, actualThreeMinuteWait: true, persistedAcrossDaemonRestart: true,
      deliveredWithModelBudgetZero: true, modelCalls: runsAfter.length, terminalDisplayed: true, duplicateMessages: 0 }, terminalOutput };
  await writeFile(resolve('docs/reminder-real-verification.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ phase: 'verified', reminder: delivered, checks: evidence.verified, evidence: 'docs/reminder-real-verification.json' }));
} finally {
  chat?.kill('SIGTERM');
  await admin?.close();
  if (!kernel.closed) kernel.close();
  if (await isReachable(dataRoot)) await main(['runtime', 'stop', '--data', dataRoot]);
  await rm(dataRoot, { recursive: true, force: true });
}
