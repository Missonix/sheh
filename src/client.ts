import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class RpcError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.details = details;
  }
}

export function socketPath(dataRoot: string): string {
  const target = path.join(path.resolve(dataRoot), 'runtime.sock');
  if (Buffer.byteLength(target) > 100) {
    throw new RpcError('SOCKET_PATH_TOO_LONG', '数据目录路径过长，请用 --data 指定较短的目录。');
  }
  return target;
}

export function request<T = unknown>(dataRoot: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
  const id = randomUUID();
  const payload = JSON.stringify({ id, method, params }) + '\n';
  if (Buffer.byteLength(payload) > 65_536) {
    return Promise.reject(new RpcError('REQUEST_TOO_LARGE', '请求超过 64 KB，请缩短输入。'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let response = Buffer.alloc(0);
    const socket = net.createConnection(socketPath(dataRoot));
    const finish = (error?: Error, result?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(result as T);
    };
    const timer = setTimeout(() => finish(new RpcError('RPC_TIMEOUT', `运行端在 ${timeoutMs / 1000} 秒内未响应；操作可能仍在执行，请先检查状态。`)), timeoutMs);
    socket.once('connect', () => socket.write(payload));
    socket.on('data', (chunk: Buffer) => {
      response = Buffer.concat([response, chunk]);
      if (response.length > 16 * 1024 * 1024) return finish(new RpcError('RESPONSE_TOO_LARGE', '响应过大，请缩小查询范围。'));
      const boundary = response.indexOf(10);
      if (boundary < 0) return;
      try {
        const value = JSON.parse(response.subarray(0, boundary).toString('utf8'));
        if (!value || value.id !== id || typeof value.ok !== 'boolean') throw new Error('Invalid envelope');
        if (!value.ok) return finish(new RpcError(value.error?.code || 'RPC_ERROR', value.error?.message || '运行端请求失败。', value.error?.details));
        finish(undefined, value.result as T);
      } catch (error) {
        finish(new RpcError('BAD_RESPONSE', '运行端返回了无效响应。', String(error)));
      }
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const offline = error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
      finish(new RpcError(offline ? 'RUNTIME_OFFLINE' : 'CONNECTION_ERROR', offline ? '运行端未连接。请先执行 runtime start。' : `无法连接运行端：${error.message}`));
    });
    socket.once('end', () => finish(new RpcError('CONNECTION_CLOSED', '运行端在返回完整响应前断开；请检查操作结果后再重试。')));
  });
}

export async function isReachable(dataRoot: string): Promise<boolean> {
  try { await request(dataRoot, 'ping', {}, 500); return true; } catch { return false; }
}
