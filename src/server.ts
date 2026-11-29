import net from 'node:net';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Kernel } from './kernel.ts';
import { RpcError, socketPath } from './client.ts';
import { RuntimePump } from './runtime-pump.ts';

const MAX_REQUEST_BYTES = 65_536;
const METHODS = new Set(['channel_bind','channel_receive','channel_delivered','studio_publish','status', 'send', 'inbox', 'displayed', 'inspect', 'novel', 'trace', 'trace_timeline', 'trace_detail', 'pause', 'resume', 'retry', 'advance', 'memory_set', 'memory_forget', 'memory_access', 'memory_snapshot', 'memory_search', 'memory_search_page', 'memory_evidence', 'memory_items', 'memory_context', 'character_context', 'working_memory', 'memory_restore', 'export', 'doctor', 'init', 'diagnostics', 'receipt', 'reminder_cancel', 'conversation_config', 'conversation_enable', 'conversation_disable', 'conversation_resume']);
interface LockOwner { pid: number; token: string; createdAt: number }

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function hasSocketListener(target: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = net.createConnection(target);
    let settled = false;
    const finish = (alive: boolean) => { if (settled) return; settled = true; probe.destroy(); resolve(alive); };
    probe.once('connect', () => finish(true));
    probe.once('error', error => finish(!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code || '')));
    probe.setTimeout(500, () => finish(true));
  });
}

async function assertDeadRecoveryOwner(location: string, ownerFile: string): Promise<void> {
  let owner: LockOwner | undefined;
  try { owner = JSON.parse(await fs.readFile(ownerFile, 'utf8')); } catch { /* A crash can interrupt writing ownership. */ }
  if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
    if (processExists(owner.pid)) throw new RpcError('LOCK_RECOVERY_BUSY', '其他进程正在恢复旧锁，请稍后再试。');
    return;
  }
  const stat = await fs.stat(location);
  if (Date.now() - stat.mtimeMs < 15_000) throw new RpcError('LOCK_RECOVERY_BUSY', '旧锁恢复进程正在初始化，请稍后再试。');
}

async function claimStaleDirectory(lock: string, owner: LockOwner): Promise<() => Promise<void>> {
  // Legacy versions wrote one fixed reclaim.json file. Leave a dead marker in
  // place; deleting it could race with another process creating a fresh claim.
  const legacy = path.join(lock, 'reclaim.json');
  if (await fs.lstat(legacy).catch(() => undefined)) await assertDeadRecoveryOwner(legacy, legacy);
  let parent = lock;
  for (let depth = 0; depth < 64; depth++) {
    const directory = path.join(parent, 'recovery');
    try {
      await fs.mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory()) throw new RpcError('LOCK_RECOVERY_INVALID', '旧锁恢复路径不是目录，未修改此文件。');
      await assertDeadRecoveryOwner(directory, path.join(directory, 'owner.json'));
      // A dead claimant is recovered through a child claim. The existing claim
      // never changes ownership; only one contender can create the next level.
      parent = directory;
      continue;
    }
    await fs.writeFile(path.join(directory, 'owner.json'), JSON.stringify(owner), { mode: 0o600, flag: 'wx' });
    return async () => {
      try {
        const current = JSON.parse(await fs.readFile(path.join(directory, 'owner.json'), 'utf8'));
        if (current.token === owner.token) await fs.rm(directory, { recursive: true, force: true });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    };
  }
  throw new RpcError('LOCK_RECOVERY_DEPTH', '连续中断的锁恢复层数过多，请检查此数据目录。');
}

export async function acquireRuntimeLock(dataRoot: string): Promise<() => Promise<void>> {
  await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const lock = path.join(dataRoot, 'runtime.lock');
  const owner: LockOwner = { pid: process.pid, token: randomUUID(), createdAt: Date.now() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.mkdir(lock, { mode: 0o700 });
      try { await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify(owner), { mode: 0o600, flag: 'wx' }); }
      catch (error) { await fs.rm(lock, { recursive: true, force: true }); throw error; }
      return async () => {
        try {
          const current = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8'));
          if (current.token === owner.token) await fs.rm(lock, { recursive: true, force: true });
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let previous: LockOwner | undefined;
      const before = await fs.stat(lock).catch(() => undefined);
      if (!before) continue;
      try { previous = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8')); } catch { /* Incomplete startup may leave an empty lock. */ }
      if (previous && Number.isSafeInteger(previous.pid) && previous.pid > 0) {
        if (processExists(previous.pid)) throw new RpcError('RUNTIME_LOCKED', `数据目录正由进程 ${previous.pid} 使用；不会启动第二个运行端。`);
      } else if (Date.now() - before.mtimeMs < 15_000) {
        throw new RpcError('RUNTIME_STARTING', '运行端正在初始化锁，请稍后再试。');
      }
      const after = await fs.stat(lock).catch(() => undefined);
      if (!after || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) continue;
      // Claim this stale directory before moving it. Competing reclaimers must
      // not accidentally rename a fresh lock created by the winning process.
      let releaseClaim: (() => Promise<void>) | undefined;
      try {
        releaseClaim = await claimStaleDirectory(lock, owner);
        const claimedDirectory = await fs.stat(lock).catch(() => undefined);
        if (!claimedDirectory || claimedDirectory.ino !== before.ino) continue;
        const tombstone = `${lock}.stale-${randomUUID()}`;
        await fs.rename(lock, tombstone);
        await fs.rm(tombstone, { recursive: true, force: true });
      } catch (claimError) {
        if ((claimError as NodeJS.ErrnoException).code !== 'ENOENT') throw claimError;
      } finally { await releaseClaim?.(); }
    }
  }
  throw new RpcError('RUNTIME_LOCKED', '无法取得运行端锁，请检查运行状态后重试。');
}

export async function withOfflineKernel<T>(dataRoot: string, callback: (kernel: Kernel) => Promise<T>): Promise<T> {
  const release = await acquireRuntimeLock(dataRoot);
  let kernel: Kernel | undefined;
  try { kernel = new Kernel(dataRoot); return await callback(kernel); }
  finally { try { kernel?.close(); } finally { await release(); } }
}

export async function runServer(dataRoot: string): Promise<void> {
  dataRoot = path.resolve(dataRoot);
  const socketFile = socketPath(dataRoot);
  const release = await acquireRuntimeLock(dataRoot);
  let kernel: Kernel | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pump: RuntimePump | undefined;
  let shuttingDown = false;
  let server: net.Server | undefined;
  let ownsSocket = false;
  const connections = new Set<net.Socket>();
  const dispatches = new Set<Promise<unknown>>();
  let resolveShutdown: () => void = () => {};
  const stopped = new Promise<void>(resolve => { resolveShutdown = resolve; });

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    kernel?.stopJudgments();
    if (timer) clearInterval(timer);
    server?.close();
    for (const socket of connections) { if (!socket.writableEnded) socket.end(); }
    void Promise.allSettled([...(pump ? [pump.stop()] : []), ...dispatches]).then(resolveShutdown);
  };
  try {
    const oldSocket = await fs.lstat(socketFile).catch(() => undefined);
    if (oldSocket && !oldSocket.isSocket()) throw new RpcError('SOCKET_CONFLICT', 'runtime.sock 已存在且不是套接字，未覆盖此文件。');
    if (oldSocket) {
      if (await hasSocketListener(socketFile)) throw new RpcError('SOCKET_IN_USE', '已有进程监听 runtime.sock，未替换其连接或启动第二个运行端。');
      await fs.unlink(socketFile);
    }
    kernel = new Kernel(dataRoot);
    const currentKernel = kernel;
    server = net.createServer(socket => {
      connections.add(socket);
      socket.setTimeout(10_000, () => socket.destroy());
      socket.once('close', () => connections.delete(socket));
      socket.on('error', () => {});
      let buffer = Buffer.alloc(0);
      let handled = false;
      const answer = (id: unknown, ok: boolean, value: unknown) => {
        if (socket.destroyed || socket.writableEnded) return;
        socket.end(JSON.stringify(ok ? { id, ok, result: value } : { id, ok, error: value }) + '\n');
      };
      socket.on('data', (chunk: Buffer) => {
        if (handled) return;
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_REQUEST_BYTES) {
          handled = true;
          answer(null, false, { code: 'REQUEST_TOO_LARGE', message: '请求超过 64 KB。' });
          return;
        }
        const boundary = buffer.indexOf(10);
        if (boundary < 0) return;
        handled = true;
        let envelope: { id: string; method: string; params: Record<string, unknown> };
        try {
          envelope = JSON.parse(buffer.subarray(0, boundary).toString('utf8'));
          if (!envelope || typeof envelope.id !== 'string' || !envelope.id || envelope.id.length > 128 || typeof envelope.method !== 'string' || !envelope.params || typeof envelope.params !== 'object' || Array.isArray(envelope.params)) throw new Error('shape');
        } catch {
          answer(null, false, { code: 'BAD_REQUEST', message: '请求必须包含 id、method 和对象类型 params。' });
          return;
        }
        const { id, method, params } = envelope;
        if (shuttingDown) return answer(id, false, { code: 'SHUTTING_DOWN', message: '运行端正在停止。' });
        if (method === 'ping') return answer(id, true, { pid: process.pid, connected: true });
        if (method === 'shutdown') {
          answer(id, true, { accepted: true, pid: process.pid, message: '停止请求已接受，当前调用结束后退出。' });
          setImmediate(shutdown);
          return;
        }
        if (!METHODS.has(method)) return answer(id, false, { code: 'UNKNOWN_METHOD', message: `未知方法：${method}` });
        const task = Promise.resolve().then(() => currentKernel.dispatch(method, params));
        dispatches.add(task);
        task.then(result => answer(id, true, result), (error: unknown) => {
          const detail = error as Error & { code?: string };
          answer(id, false, { code: detail.code || 'KERNEL_ERROR', message: detail.message || String(error) });
        }).finally(() => dispatches.delete(task));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(socketFile, () => { server!.off('error', reject); resolve(); });
    });
    ownsSocket = true;
    await fs.chmod(socketFile, 0o600);
    server.on('error', error => { console.error(`运行端连接错误：${error.message}`); shutdown(); });
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    pump = new RuntimePump(currentKernel, (lane, error) => {
      const labels = {character:'生活循环失败', reminders:'提醒投递失败', memory:'后台记忆整理失败', semantic:'后台语义关联暂不可用'};
      console.error(`${labels[lane]}：${error instanceof Error ? error.message : String(error)}`);
    });
    const tick = () => { if (!shuttingDown) pump!.tick(); };
    timer = setInterval(tick, 1_000);
    tick();
    console.log(JSON.stringify({ connected: true, pid: process.pid, dataRoot }));
    await stopped;
  } finally {
    if (timer) clearInterval(timer);
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
    for (const socket of connections) socket.destroy();
    server?.close();
    try { kernel?.close(); }
    finally {
      if (ownsSocket) await fs.unlink(socketFile).catch(() => {});
      await release();
    }
  }
}
