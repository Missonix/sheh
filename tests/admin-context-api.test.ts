import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { startAdmin } from '../src/admin.ts';
import { socketPath } from '../src/client.ts';

async function fixture(handler: (params: any) => unknown) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-context-api-'));
  const calls: any[] = [], sockets = new Set<net.Socket>();
  const runtime = net.createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk; const boundary = buffer.indexOf('\n'); if (boundary < 0) return;
      const payload = JSON.parse(buffer.slice(0, boundary)); calls.push({ method: payload.method, params: payload.params });
      socket.end(JSON.stringify({ id: payload.id, ok: true, result: handler(payload.params) }) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => { runtime.once('error', reject); runtime.listen(socketPath(root), resolve); });
  const admin = await startAdmin(root, 0);
  return { admin, calls, async close() {
    await admin.close(); for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => runtime.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  } };
}

function get(base: string, route: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const request = http.request({ hostname: url.hostname, port: url.port, path: route, headers, method }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => text += chunk);
      response.on('end', () => { let body: unknown; try { body = JSON.parse(text); } catch {} resolve({ status: response.statusCode!, body, text }); });
    });
    request.on('error', reject); request.setTimeout(3000, () => request.destroy(new Error('HTTP timeout'))); request.end();
  });
}

test('context details select one real invocation, preserve its contents and redact credentials', { timeout: 10000 }, async () => {
  const f = await fixture(params => params.runId === 'missing' ? null : {
    available: true, selected: { runId: params.runId ?? 'latest', ordinal: params.ordinal ?? 1 }, calls: [],
    sections: [{ id: 'psychology', text: '实际输入中的心理 Bearer fixture-secret' }],
    accounting: { inputTokens: 80, inputBasis: 'provider' },
  });
  try {
    const latest = await get(f.admin.url, '/api/character-context?id=linche');
    assert.equal(latest.status, 200); assert.equal(latest.body.selected.runId, 'latest');
    const deep = await get(f.admin.url, '/api/character-context?id=linche&runId=turn-1&ordinal=2');
    assert.equal(deep.status, 200); assert.equal(deep.body.selected.ordinal, 2);
    assert.match(deep.body.sections[0].text, /实际输入中的心理/); assert.ok(!deep.text.includes('fixture-secret'));
    assert.deepEqual(f.calls, [
      { method: 'character_context', params: { id: 'linche' } },
      { method: 'character_context', params: { id: 'linche', runId: 'turn-1', ordinal: 2 } },
    ]);
    assert.equal((await get(f.admin.url, '/api/character-context?id=linche&runId=missing')).status, 404);
  } finally { await f.close(); }
});

test('context detail endpoint rejects invalid queries and cross-origin reads before reaching the character', { timeout: 10000 }, async () => {
  const f = await fixture(() => ({ available: false, calls: [], sections: [] }));
  try {
    for (const query of ['', '?id=../x', '?id=linche&id=other', '?id=linche&extra=x', '?id=linche&runId=', '?id=linche&runId=x%0Ay', '?id=linche&ordinal=1', '?id=linche&runId=x&ordinal=0', '?id=linche&runId=x&ordinal=1.5', '?id=linche&runId=x&ordinal=1&ordinal=2', '?id=linche&runId=x&ordinal=9007199254740992']) {
      assert.equal((await get(f.admin.url, '/api/character-context' + query)).status, 400, query);
    }
    assert.equal((await get(f.admin.url, '/api/character-context?id=linche', { Origin: 'https://outside.example' })).status, 403);
    assert.equal((await get(f.admin.url, '/api/character-context?id=linche', { Host: 'outside.example' })).status, 403);
    assert.equal((await get(f.admin.url, '/api/character-context?id=linche', {}, 'POST')).status, 405);
    assert.equal(f.calls.length, 0);
    const empty = await get(f.admin.url, '/api/character-context?id=linche');
    assert.equal(empty.status, 200); assert.equal(empty.body.available, false);
  } finally { await f.close(); }
});

test('persistent working-memory details use a read-only endpoint with bounded parameters', {timeout:10000},async()=>{
  const f=await fixture(()=>({available:true,version:2,budgetBytes:48000,usedBytes:8000,sections:[{id:'brief',text:'整理后的回忆。'}]}));
  try{
    for(const query of ['', '?id=../x','?id=linche&id=other','?id=linche&force=true'])assert.equal((await get(f.admin.url,'/api/working-memory'+query)).status,400);
    assert.equal((await get(f.admin.url,'/api/working-memory?id=linche',{Origin:'https://outside.example'})).status,403);
    assert.equal((await get(f.admin.url,'/api/working-memory?id=linche',{},'POST')).status,405);
    assert.equal(f.calls.length,0);
    const response=await get(f.admin.url,'/api/working-memory?id=linche');assert.equal(response.status,200);
    assert.equal(response.body.sections[0].text,'整理后的回忆。');assert.deepEqual(f.calls,[{method:'working_memory',params:{id:'linche'}}]);
  }finally{await f.close();}
});
