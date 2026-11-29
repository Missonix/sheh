import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request, isReachable, socketPath, RpcError } from '../src/client.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = path.join(root, 'bin/club.ts');
const persona = path.join(root, 'characters/linche.json');
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function command(dataRoot: string, args: string[], input?: string): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--data', dataRoot], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  child.stdin.end(input);
  const timeout = setTimeout(() => child.kill('SIGTERM'), 12_000);
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(timeout);
  return { code, output };
}

function start(dataRoot: string): ChildProcess {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'runtime', 'start', '--foreground', '--data', dataRoot], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.resume();
  child.stderr?.resume();
  return child;
}

async function waitFor(predicate: () => Promise<boolean>, message: string, timeout = 8_000): Promise<void> {
  const deadline = Date.now() + timeout;
  do { if (await predicate()) return; await delay(50); } while (Date.now() < deadline);
  assert.fail(message);
}

async function raw(dataRoot: string, value: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath(dataRoot));
    let response = '';
    socket.setTimeout(3_000, () => { socket.destroy(); reject(new Error('raw timeout')); });
    socket.once('error', reject);
    socket.once('connect', () => socket.write(value));
    socket.on('data', data => { response += data.toString(); });
    socket.once('end', () => { try { resolve(JSON.parse(response)); } catch (error) { reject(error); } });
  });
}

test('daemon lifecycle preserves inbox, rejects duplicate daemon and validates RPC envelopes', { timeout: 30_000 }, async t => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-rpc-'));
  const children: ChildProcess[] = [];
  t.after(async () => {
    if (await isReachable(dataRoot)) await request(dataRoot, 'shutdown').catch(() => {});
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>(resolve => { child.once('close', () => resolve()); setTimeout(resolve, 3_000).unref(); });
      }
    }
    await fs.rm(dataRoot, { recursive: true, force: true });
  });
  const initialized = await command(dataRoot, ['init', '--id', 'linche', '--character', persona, '--provider', 'demo', '--clock', 'test']);
  assert.equal(initialized.code, 0, initialized.output);
  assert.match(initialized.output, /demo/);
  assert.equal(await isReachable(dataRoot), false);
  const daemon = start(dataRoot); children.push(daemon);
  await waitFor(() => isReachable(dataRoot), 'daemon did not become reachable');
  const mode = (await fs.stat(socketPath(dataRoot))).mode & 0o777;
  assert.equal(mode, 0o600);
  const status = await request<any>(dataRoot, 'status', { id: 'linche' });
  assert.equal(status.instances[0].id, 'linche');
  assert.equal(status.instances[0].provider, 'demo');
  const retried = await command(dataRoot, ['retry']);
  assert.equal(retried.code, 0, retried.output);
  const duplicateDaemon = await command(dataRoot, ['runtime', 'start', '--foreground']);
  assert.notEqual(duplicateDaemon.code, 0);
  assert.match(duplicateDaemon.output, /RUNTIME_LOCKED/);
  assert.equal(await isReachable(dataRoot), true);

  const bad = await raw(dataRoot, '[]\n');
  assert.equal(bad.ok, false); assert.equal(bad.error.code, 'BAD_REQUEST');
  const oversized = await raw(dataRoot, 'x'.repeat(65_537));
  assert.equal(oversized.error.code, 'REQUEST_TOO_LARGE');
  await assert.rejects(request(dataRoot, 'unknown'), (error: unknown) => error instanceof RpcError && error.code === 'UNKNOWN_METHOD');
  await assert.rejects(request(dataRoot, 'send', { id: 'linche', text: 'x'.repeat(70_000) }), (error: unknown) => error instanceof RpcError && error.code === 'REQUEST_TOO_LARGE');

  const first = await request<any>(dataRoot, 'send', { id: 'linche', text: '今天想做什么？', key: 'terminal-stable-key' });
  assert.equal(first.receipt.eventId, first.eventId);
  assert.equal(first.receipt.stage, 'queued');
  const duplicate = await request<any>(dataRoot, 'send', { id: 'linche', text: '今天想做什么？', key: 'terminal-stable-key' });
  assert.equal(duplicate.eventId, first.eventId);
  assert.equal(duplicate.duplicate, true);
  await waitFor(async () => {
    const inbox = await request<any>(dataRoot, 'inbox', { id: 'linche', after: 0 });
    return inbox.messages.some((message: any) => message.direction === 'out');
  }, 'demo never produced an outgoing message');
  const before = await request<any>(dataRoot, 'inbox', { id: 'linche', after: 0 });
  assert.equal(before.messages.filter((message: any) => message.direction === 'in' && message.text === '今天想做什么？').length, 1);
  const novel=await request<any>(dataRoot,'novel',{id:'linche',limit:1});
  assert.equal(novel.entries.length,1);assert.ok(novel.total>=2);
  const earlier=await request<any>(dataRoot,'novel',{id:'linche',before:novel.nextBefore,limit:100});
  assert.ok(earlier.entries.every((entry:any)=>entry.seq<novel.entries[0].seq));
  assert.ok(earlier.entries.length>=1,'novel pagination must cross the real daemon RPC allowlist');
  const trace=await request<any>(dataRoot,'trace',{id:'linche',view:'user',q:first.eventId,limit:1});
  assert.equal(trace.items.length,1);assert.equal(trace.items[0].sourceEventId,first.eventId);assert.equal(trace.items[0].lane,'user');
  await waitFor(async()=>{
    const receipt=await request<any>(dataRoot,'receipt',{id:'linche',eventId:first.eventId});
    return receipt.receipt?.eventStatus==='done';
  },'user input processing did not complete before historical detail assertions');
  const traceDetail=await request<any>(dataRoot,'trace_detail',{id:'linche',entryId:trace.items[0].id});
  assert.equal(traceDetail.entry.id,trace.items[0].id);assert.equal(traceDetail.event.id,first.eventId);assert.equal(traceDetail.message.text,'今天想做什么？');
  assert.ok(traceDetail.run.stateBefore);assert.ok(traceDetail.run.stateAfter);assert.ok(traceDetail.run.turn);
  const psychology=await request<any>(dataRoot,'trace',{id:'linche',view:'character',lane:'psychology',limit:1});
  assert.equal(psychology.items[0].lane,'psychology');
  const allTrace=await request<any>(dataRoot,'trace',{id:'linche',limit:1});
  const oldTrace=await request<any>(dataRoot,'trace',{id:'linche',before:allTrace.nextBefore,limit:1});
  assert.ok(oldTrace.items[0].seq<allTrace.items[0].seq);
  await assert.rejects(request(dataRoot,'trace_detail',{id:'linche',entryId:'missing'}),(error:unknown)=>error instanceof RpcError&&error.code==='TRACE_ENTRY_NOT_FOUND');
  await assert.rejects(request(dataRoot,'trace',{id:'linche',limit:1.5}));

  const chat = await command(dataRoot, ['chat'], '/quit\n');
  assert.equal(chat.code, 0, chat.output);
  assert.match(chat.output, /AI 虚构角色/);
  assert.match(chat.output, /离线机制测试/);
  const cursor = JSON.parse(await fs.readFile(path.join(dataRoot, 'terminal-linche.cursor.json'), 'utf8'));
  assert.ok(cursor.cursor >= before.cursor);
  assert.deepEqual(cursor.pendingDisplayed,[],'actual terminal display clears its persisted acknowledgment queue');
  assert.deepEqual(await request(dataRoot,'displayed',{id:'linche',messageIds:before.messages.filter((message:any)=>message.direction==='out').map((message:any)=>message.id)}),{recorded:0},'terminal display crossed the real RPC allowlist and committed receipts');
  const withStatus = await command(dataRoot, ['chat'], '/status\n/thoughts\n/quit\n');
  assert.equal(withStatus.code, 0, withStatus.output);
  assert.match(withStatus.output, /回执/);
  assert.match(withStatus.output, /决策摘要/);
  const receipt = await command(dataRoot, ['receipt', '--event', first.eventId]);
  assert.equal(receipt.code, 0, receipt.output);
  assert.equal(JSON.parse(receipt.output).receipt.eventId, first.eventId);
  const repeatChat = await command(dataRoot, ['chat'], '/quit\n');
  assert.equal(repeatChat.code, 0, repeatChat.output);
  const lastOut = before.messages.find((message: any) => message.direction === 'out');
  assert.ok(!repeatChat.output.includes(`：${lastOut.text}`), 'reopening chat repeated an already displayed message');
  assert.equal(await isReachable(dataRoot), true, 'closing chat must not stop daemon');

  const stopped = await request<any>(dataRoot, 'shutdown');
  assert.equal(stopped.accepted, true);
  await waitFor(async () => daemon.exitCode !== null || daemon.signalCode !== null, 'daemon did not stop');
  assert.equal(await isReachable(dataRoot), false);
  const restarted = start(dataRoot); children.push(restarted);
  await waitFor(() => isReachable(dataRoot), 'daemon did not restart');
  const after = await request<any>(dataRoot, 'inbox', { id: 'linche', after: 0 });
  for (const message of before.messages) assert.ok(after.messages.some((saved: any) => saved.id === message.id && saved.text === message.text));
  const since = await request<any>(dataRoot, 'inbox', { id: 'linche', after: before.cursor });
  assert.ok(since.messages.every((message: any) => message.id > before.cursor));
});

test('client has bounded timeout and offline errors', { timeout: 5_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-timeout-'));
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('data', () => {}); });
  try {
    await assert.rejects(request(dataRoot, 'ping'), (error: unknown) => error instanceof RpcError && error.code === 'RUNTIME_OFFLINE');
    await new Promise<void>(resolve => server.listen(socketPath(dataRoot), resolve));
    await assert.rejects(request(dataRoot, 'ping', {}, 40), (error: unknown) => error instanceof RpcError && error.code === 'RPC_TIMEOUT');
    const conflictingStart = await command(dataRoot, ['runtime', 'start', '--foreground']);
    assert.notEqual(conflictingStart.code, 0);
    assert.match(conflictingStart.output, /SOCKET_IN_USE/);
    assert.ok((await fs.stat(socketPath(dataRoot))).isSocket(), 'must preserve an existing live listener');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

test('stale dead-owner lock is recovered without signalling unknown processes', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-stale-'));
  try {
    await fs.mkdir(path.join(dataRoot, 'runtime.lock'));
    await fs.writeFile(path.join(dataRoot, 'runtime.lock', 'owner.json'), JSON.stringify({ pid: 2_147_483_647, token: 'dead-owner', createdAt: 0 }));
    const result = await command(dataRoot, ['init', '--character', persona, '--provider', 'demo', '--clock', 'test']);
    assert.equal(result.code, 0, result.output);
    await assert.rejects(fs.stat(path.join(dataRoot, 'runtime.lock')), { code: 'ENOENT' });
  } finally { await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('dead reclaim markers do not permanently block stale lock recovery', { timeout: 10_000 }, async () => {
  for (const scenario of ['legacy-marker', 'nested-claim', 'incomplete-claim']) {
    const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-reclaim-'));
    const lock = path.join(dataRoot, 'runtime.lock');
    const dead = { pid: 2_147_483_647, token: 'dead', createdAt: 0 };
    try {
      await fs.mkdir(lock);
      await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify(dead));
      if (scenario === 'legacy-marker') await fs.writeFile(path.join(lock, 'reclaim.json'), JSON.stringify(dead));
      else {
        const child = path.join(lock, 'recovery');
        await fs.mkdir(child);
        if (scenario === 'nested-claim') {
          await fs.writeFile(path.join(child, 'owner.json'), JSON.stringify(dead));
          await fs.mkdir(path.join(child, 'recovery'));
          await fs.writeFile(path.join(child, 'recovery', 'owner.json'), JSON.stringify(dead));
        } else await fs.utimes(child, new Date(0), new Date(0));
      }
      const result = await command(dataRoot, ['init', '--character', persona, '--provider', 'demo', '--clock', 'test']);
      assert.equal(result.code, 0, `${scenario}: ${result.output}`);
      await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
    } finally { await fs.rm(dataRoot, { recursive: true, force: true }); }
  }
});

test('detached start returns only after reachable and never overwrites a non-socket file', { timeout: 15_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-start-'));
  try {
    const initialized = await command(dataRoot, ['init', '--character', persona, '--provider', 'demo', '--clock', 'test']);
    assert.equal(initialized.code, 0, initialized.output);
    await fs.writeFile(socketPath(dataRoot), 'preserve this user file');
    const conflict = await command(dataRoot, ['runtime', 'start', '--foreground']);
    assert.notEqual(conflict.code, 0);
    assert.match(conflict.output, /SOCKET_CONFLICT/);
    assert.equal(await fs.readFile(socketPath(dataRoot), 'utf8'), 'preserve this user file');
    await fs.unlink(socketPath(dataRoot));
    const started = await command(dataRoot, ['runtime', 'start']);
    assert.equal(started.code, 0, started.output);
    assert.equal(JSON.parse(started.output).connected, true);
    assert.equal(await isReachable(dataRoot), true);
    assert.equal((await fs.stat(path.join(dataRoot, 'runtime.log'))).mode & 0o777, 0o600);
    const second = await command(dataRoot, ['runtime', 'start']);
    assert.equal(second.code, 0, second.output);
    assert.match(second.output, /已连接/);
    const stopped = await command(dataRoot, ['runtime', 'stop']);
    assert.equal(stopped.code, 0, stopped.output);
    await waitFor(async () => !(await fs.stat(path.join(dataRoot, 'runtime.lock')).catch(() => undefined)), 'detached runtime did not clean up');
  } finally {
    if (await isReachable(dataRoot)) {
      await request(dataRoot, 'shutdown').catch(() => {});
      await waitFor(async () => !(await fs.stat(path.join(dataRoot, 'runtime.lock')).catch(() => undefined)), 'cleanup runtime did not stop').catch(() => {});
    }
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

test('model setup rejects non-TTY input without writing or printing the supplied secret', { timeout: 5_000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-setup-'));
  const fakeSecret = 'sk-test-not-a-real-token-123456789';
  try {
    const child = spawn(process.execPath, [path.join(root, 'scripts/configure-model.ts'), '--model', 'test/model'], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.stdin.end(fakeSecret + '\n');
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.notEqual(code, 0);
    assert.match(output, /交互终端/);
    assert.ok(!output.includes(fakeSecret));
    await assert.rejects(fs.stat(path.join(directory, '.env')), { code: 'ENOENT' });
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
