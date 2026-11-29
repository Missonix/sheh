import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { startAdmin } from '../src/admin.ts';
import { request, socketPath } from '../src/client.ts';
import { Kernel } from '../src/kernel.ts';
import { runServer } from '../src/server.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { fileURLToPath } from 'node:url';

interface Response { status: number; headers: http.IncomingHttpHeaders; text: string; data: any }
function get(url: string, route: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ hostname: target.hostname, port: target.port, path: route, method: options.method || 'GET', headers: options.headers }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let data: unknown;
        try { data = JSON.parse(text); } catch { /* Static responses need not be JSON. */ }
        resolve({ status: res.statusCode || 0, headers: res.headers, text, data });
      });
    });
    req.setTimeout(4_000, () => req.destroy(new Error('admin test HTTP timeout')));
    req.once('error', reject);
    req.end(options.body);
  });
}

async function fakeRuntime(dataRoot: string, handler: (method: string, params: any) => unknown): Promise<{ calls: { method: string; params: any }[]; close: () => Promise<void> }> {
  const calls: { method: string; params: any }[] = [];
  const connections = new Set<net.Socket>();
  const server = net.createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    socket.on('error', () => {});
    let text = '';
    socket.on('data', chunk => {
      text += chunk;
      const index = text.indexOf('\n');
      if (index < 0) return;
      const payload = JSON.parse(text.slice(0, index));
      calls.push({ method: payload.method, params: payload.params });
      const value = handler(payload.method, payload.params);
      socket.end(JSON.stringify(value instanceof Error ? { id: payload.id, ok: false, error: { code: (value as Error & {code?: string}).code || 'KERNEL_ERROR', message: value.message } } : { id: payload.id, ok: true, result: value }) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath(dataRoot), resolve); });
  return { calls, close: async () => { for (const socket of connections) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

test('admin proxies diagnostics only and preserves the runtime when closed', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-admin-'));
  const runtime = await fakeRuntime(dataRoot, (method, params) => method === 'diagnostics' ? {
    selectedId: params.id || null,
    instances: [{ id: 'linche', paused: false }],
    apiKey: 'fixture-only-sensitive-value',
    recentError: 'sample Bearer private-fixture and sk-example-secret',
    detail:{awareness:{notificationEnvironment:{mode:'vibrate',placement:'near',revision:1}},environment:{secret:'sensitive-process-settings'}},
  } : { okay: true });
  const admin = await startAdmin(dataRoot, 0);
  try {
    assert.equal(runtime.calls.length, 0, 'starting admin must not run the character kernel');
    assert.equal((await get(admin.url, '/semantic-view.js')).status, 200, 'semantic module must be served or all dependent admin views fail to load');
    for(const file of ['/character-profile.js','/roles-view.js','/counterpart-view.js','/profile.css'])assert.equal((await get(admin.url,file)).status,200);
    assert.equal((await get(admin.url, '/sleep-view.js')).status, 200, 'sleep presentation module must be served with its dependants');
    assert.equal((await get(admin.url, '/trace-time.js')).status, 200, 'trace time evidence module must be served or the trace page cannot load');
    assert.equal((admin.server.address() as net.AddressInfo).address, '127.0.0.1');
    const result = await get(admin.url, '/api/snapshot?id=linche');
    assert.equal(result.status, 200);
    assert.equal(result.data.connected, true);
    assert.equal(result.data.selectedId, 'linche');
    assert.equal(result.data.apiKey, '[已隐藏]');
    assert.deepEqual(result.data.detail.awareness.notificationEnvironment,{mode:'vibrate',placement:'near',revision:1});
    assert.equal(result.data.detail.environment,'[已隐藏]','notification presentation never weakens environment redaction');
    assert.ok(!result.text.includes('fixture-only-sensitive-value'));
    assert.ok(!result.text.includes('sk-example-secret'));
    assert.ok(!result.text.includes('private-fixture'));
    assert.deepEqual(runtime.calls, [{ method: 'diagnostics', params: { id: 'linche' } }]);
    const all = await get(admin.url, '/api/snapshot');
    assert.equal(all.status, 200);
    assert.deepEqual(runtime.calls.at(-1), { method: 'diagnostics', params: {} });
    assert.match(String(result.headers['cache-control']), /no-store/);
    assert.match(String(result.headers['content-security-policy']), /script-src 'self'/);
    assert.ok(!String(result.headers['content-security-policy']).includes('unsafe-inline'));
    assert.equal(result.headers['access-control-allow-origin'], undefined);
    await admin.close();
    assert.deepEqual(await request(dataRoot, 'ping'), { okay: true }, 'closing admin must leave the runtime alone');
  } finally { await admin.close(); await runtime.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('admin rejects rebinding, cross-origin access and arbitrary files', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-origin-'));
  const runtime = await fakeRuntime(dataRoot, () => ({ instances: [] }));
  const admin = await startAdmin(dataRoot, 0);
  try {
    for (const route of ['/', '/api/session', '/api/snapshot']) {
      assert.equal((await get(admin.url, route, { headers: { Host: 'attacker.example' } })).status, 403);
    }
    assert.equal((await get(admin.url, '/api/session', { headers: { Origin: 'https://attacker.example' } })).status, 403);
    assert.equal((await get(admin.url, '/api/session', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    for (const route of ['/.env', '/../.env', '/%2e%2e/.env', '/src/kernel.ts']) assert.equal((await get(admin.url, route)).status, 404);
    assert.equal((await get(admin.url, '/api/snapshot?id=../linche')).status, 400);
    assert.equal((await get(admin.url, '/api/snapshot?id=linche&id=demo')).status, 400);
    assert.equal((await get(admin.url, '/api/snapshot?file=.env')).status, 400);
    const preflight = await get(admin.url, '/api/control', { method: 'OPTIONS', headers: { Origin: 'https://attacker.example' } });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    assert.equal(runtime.calls.length, 0);
  } finally { await admin.close(); await runtime.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('novel pagination is read-only, bounded, scrubbed and protected by the same local-origin checks', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-admin-novel-'));
  const runtime = await fakeRuntime(dataRoot, (method) => method === 'novel' ? {
    entries: [{ seq: 99, id: 'entry-99', text: '保留原文中的普通内容。', details: { apiKey: 'fixture-private-key', error: 'Bearer fixture-secret' } }],
    total: 250, nextBefore: 99, hasMore: true,
  } : new Error('unexpected runtime method'));
  const admin = await startAdmin(dataRoot, 0);
  try {
    const page = await get(admin.url, '/api/novel?id=linche&before=101&limit=50');
    assert.equal(page.status, 200);
    assert.equal(page.data.entries[0].text, '保留原文中的普通内容。');
    assert.equal(page.data.total, 250);
    assert.equal(page.data.nextBefore, 99);
    assert.equal(page.data.hasMore, true);
    assert.ok(!page.text.includes('fixture-private-key') && !page.text.includes('fixture-secret'));
    assert.deepEqual(runtime.calls, [{ method: 'novel', params: { id: 'linche', before: 101, limit: 50 } }]);
    assert.match(String(page.headers['cache-control']), /no-store/);
    assert.equal(page.headers['access-control-allow-origin'], undefined);
    assert.equal((await get(admin.url, '/api/novel?id=linche')).status, 200);
    assert.deepEqual(runtime.calls.at(-1), { method: 'novel', params: { id: 'linche', limit: 100 } });
    const calls = runtime.calls.length;
    for (const route of ['/api/novel', '/api/novel?id=../other', '/api/novel?id=linche&id=other', '/api/novel?id=linche&before=2&before=3',
      '/api/novel?id=linche&before=0', '/api/novel?id=linche&before=-1', '/api/novel?id=linche&before=1.5', '/api/novel?id=linche&before=9007199254740992',
      '/api/novel?id=linche&limit=101', '/api/novel?id=linche&limit=0', '/api/novel?id=linche&limit=1e2', '/api/novel?id=linche&limit=2&limit=3',
      '/api/novel?id=linche&method=send']) assert.equal((await get(admin.url, route)).status, 400, route);
    assert.equal((await get(admin.url, '/api/novel?id=linche', { headers: { Host: 'attacker.example' } })).status, 403);
    assert.equal((await get(admin.url, '/api/novel?id=linche', { headers: { Origin: 'https://attacker.example' } })).status, 403);
    assert.equal((await get(admin.url, '/api/novel?id=linche', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await get(admin.url, '/api/novel?id=linche', { method: 'POST' })).status, 405);
    assert.equal(runtime.calls.length, calls, 'invalid page requests must never reach runtime RPC');
  } finally { await admin.close(); await runtime.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('trace API validates all filters and historical IDs, scrubs detail, and is read-only', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-admin-trace-api-'));
  const entry = { seq: 1, id: 'old-run:0', lane: 'psychology', text: '很久以前的记录', details: { authorization: 'private-token' } };
  const runtime = await fakeRuntime(dataRoot, (method, params) => method === 'trace' ? { items: [entry], total: 250, matchedCount: 1, hasMore: false, nextBefore: 1, counts: { psychology: 1 }, firstAt: 1000, lastAt: 1000 }
    : method === 'trace_detail' ? params.entryId === 'missing' ? Object.assign(new Error('not found'), { code: 'TRACE_ENTRY_NOT_FOUND' }) : { entry, run: { stateBefore: { trust: .1 }, stateAfter: { trust: .2 }, turn: {}, raw: 'private-raw' }, action: { args: { password: 'private-password' }, result: 'Bearer private-result' }, relatedEntries: [], context: null }
      : new Error('Unexpected method'));
  const admin = await startAdmin(dataRoot, 0);
  try {
    const page = await get(admin.url, '/api/trace?id=linche&view=character&lane=psychology&q=old&before=100&limit=20');
    assert.equal(page.status, 200); assert.equal(page.data.total, 250); assert.equal(page.data.items[0].seq, 1);
    assert.deepEqual(runtime.calls.at(-1), { method: 'trace', params: { id: 'linche', view: 'character', lane: 'psychology', q: 'old', before: 100, limit: 20 } });
    assert.ok(!page.text.includes('private-token'));
    const defaults = await get(admin.url, '/api/trace?id=linche');
    assert.equal(defaults.status, 200);
    assert.deepEqual(runtime.calls.at(-1), { method: 'trace', params: { id: 'linche', view: 'all', q: '', limit: 100 } });
    const detail = await get(admin.url, '/api/trace-detail?id=linche&entryId=old-run%3A0');
    assert.equal(detail.status, 200); assert.equal(detail.data.run.stateBefore.trust, .1);
    assert.deepEqual(runtime.calls.at(-1), { method: 'trace_detail', params: { id: 'linche', entryId: 'old-run:0' } });
    for (const secret of ['private-token', 'private-raw', 'private-password', 'private-result']) assert.ok(!detail.text.includes(secret));
    assert.equal((await get(admin.url, '/api/trace-detail?id=linche&entryId=missing')).status, 404);
    const count = runtime.calls.length;
    for (const route of ['/api/trace', '/api/trace?id=../bad', '/api/trace?id=linche&id=other', '/api/trace?id=linche&view=bad', '/api/trace?id=linche&lane=bad', '/api/trace?id=linche&lane=user&lane=tool', '/api/trace?id=linche&view=all&view=user', '/api/trace?id=linche&q=x&q=y', '/api/trace?id=linche&q=%00', `/api/trace?id=linche&q=${'x'.repeat(201)}`, '/api/trace?id=linche&before=0', '/api/trace?id=linche&before=2&before=3', '/api/trace?id=linche&before=9007199254740992', '/api/trace?id=linche&limit=1e2', '/api/trace?id=linche&limit=101', '/api/trace?id=linche&limit=1.5', '/api/trace?id=linche&method=send', '/api/trace-detail?id=linche', '/api/trace-detail?id=linche&entryId=', '/api/trace-detail?id=linche&entryId=x&entryId=y', '/api/trace-detail?id=linche&entryId=x&method=send', '/api/trace-detail?id=linche&entryId=bad%0Aid']) assert.equal((await get(admin.url, route)).status, 400, route);
    for (const route of ['/api/trace?id=linche', '/api/trace-detail?id=linche&entryId=old-run%3A0']) {
      for (const headers of [{ Host: 'attacker.example' }, { Origin: 'https://attacker.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) assert.equal((await get(admin.url, route, { headers })).status, 403);
      assert.equal((await get(admin.url, route, { method: 'POST' })).status, 405);
    }
    assert.equal(runtime.calls.length, count);
    assert.match(String(page.headers['cache-control']), /no-store/);
  } finally { await admin.close(); await runtime.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('complete timeline API preserves all lightweight spans and enforces read-only origin and query checks', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-timeline-api-'));
  const items = Array.from({ length: 1205 }, (_, index) => ({ id: `entry-${index}`, seq: index + 1, lane: 'narrative', kind: 'world', at: index, startAt: index, endAt: index, durationMs: null, durationSource: null, runId: null, actionId: null, status: null }));
  const runtime = await fakeRuntime(dataRoot, method => method === 'trace_timeline' ? { items, total: 1205, matchedCount: 1205, counts: { narrative: 1205 }, bounds: { startAt: 0, endAt: 1204, firstSeq: 1, lastSeq: 1205 } } : new Error('Unexpected method'));
  const admin = await startAdmin(dataRoot, 0);
  try {
    const timeline = await get(admin.url, '/api/trace-timeline?id=linche&view=character&lane=speech&q=old');
    assert.equal(timeline.status, 200); assert.equal(timeline.data.items.length, 1205); assert.equal(timeline.data.matchedCount, 1205);
    assert.deepEqual(runtime.calls.at(-1), { method: 'trace_timeline', params: { id: 'linche', view: 'character', lane: 'speech', q: 'old' } });
    assert.equal((await get(admin.url, '/api/trace-timeline?id=linche')).status, 200);
    assert.deepEqual(runtime.calls.at(-1), { method: 'trace_timeline', params: { id: 'linche', view: 'all', q: '' } });
    const count = runtime.calls.length;
    for (const route of ['/api/trace-timeline', '/api/trace-timeline?id=../bad', '/api/trace-timeline?id=linche&id=demo', '/api/trace-timeline?id=linche&view=bad', '/api/trace-timeline?id=linche&lane=bad', '/api/trace-timeline?id=linche&view=all&view=user', '/api/trace-timeline?id=linche&q=a&q=b', '/api/trace-timeline?id=linche&q=%00', `/api/trace-timeline?id=linche&q=${'x'.repeat(201)}`, '/api/trace-timeline?id=linche&before=100', '/api/trace-timeline?id=linche&limit=100', '/api/trace-timeline?id=linche&method=send']) assert.equal((await get(admin.url, route)).status, 400, route);
    for (const headers of [{ Host: 'attacker.example' }, { Origin: 'https://attacker.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) assert.equal((await get(admin.url, '/api/trace-timeline?id=linche', { headers })).status, 403);
    assert.equal((await get(admin.url, '/api/trace-timeline?id=linche', { method: 'POST' })).status, 405);
    assert.equal(runtime.calls.length, count);
    assert.match(String(timeline.headers['cache-control']), /no-store/);
  } finally { await admin.close(); await runtime.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('complete timeline crosses the real runtime RPC allowlist and administrator endpoint', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-timeline-rpc-'));
  const kernel = new Kernel(dataRoot);
  await kernel.init({ id: 'fixture', personaPath: fileURLToPath(new URL('../characters/linche.json', import.meta.url)), provider: 'demo', clock: 'test' });
  const store = kernel.store('fixture');
  store.set('config', { ...store.config, paused: true });
  store.transaction(() => {
    for (let n = 1; n <= 1100; n++) appendNovel(store, { id: `rpc-timeline-${n}`, at: 1000 + n, sourceEventId: `fixture-${n}`, author: 'runtime', kind: 'world', text: 'Timeline RPC fixture', knownBy: [], sourceIds: [] });
    const event = store.enqueue('user_message', { text: 'Conversation fixture' }, 'conversation-fixture', 2200).eventId;
    const message = store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES ('conversation-reply',0,'out','收到',2201,?)").run(event);
    appendNovel(store, { id: 'conversation-user', at: 2200, sourceEventId: event, author: 'user', kind: 'user_message', text: '你好', knownBy: ['user', 'character'], sourceIds: [] });
    appendNovel(store, { id: 'conversation-reply', at: 2201, sourceEventId: event, author: 'character', kind: 'speech', text: '收到', knownBy: ['user', 'character'], sourceIds: [], details: { to: 'user', disposition: 'stored', messageId: Number(message.lastInsertRowid) } });
    appendNovel(store, { id: 'conversation-npc', at: 2202, sourceEventId: event, author: 'character', kind: 'speech', text: '谢谢路人', knownBy: ['npc_other', 'character'], sourceIds: [], details: { to: 'npc_other', disposition: 'fictional' } });
  });
  kernel.close();
  let failure: unknown;
  const serving = runServer(dataRoot);
  void serving.catch(error => { failure = error; });
  let admin: Awaited<ReturnType<typeof startAdmin>> | undefined;
  try {
    let connected = false;
    for (let attempt = 0; attempt < 60 && !failure; attempt++) {
      try { await request(dataRoot, 'ping', {}, 100); connected = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 25)); }
    }
    assert.equal(connected, true, String(failure ?? 'runtime did not start'));
    const rpc = await request<any>(dataRoot, 'trace_timeline', { id: 'fixture', q: 'rpc-timeline-' });
    assert.equal(rpc.items.length, 1100); assert.equal(rpc.items[0].id, 'rpc-timeline-1'); assert.equal(rpc.items.at(-1).id, 'rpc-timeline-1100');
    admin = await startAdmin(dataRoot, 0);
    const response = await get(admin.url, '/api/trace-timeline?id=fixture&view=narrative&q=rpc-timeline-');
    assert.equal(response.status, 200); assert.equal(response.data.items.length, 1100);
    const conversation = await get(admin.url, '/api/trace?id=fixture&view=conversation');
    assert.equal(conversation.status, 200); assert.deepEqual(conversation.data.items.map((entry: any) => entry.id), ['conversation-user', 'conversation-reply']);
    const conversationTimeline = await get(admin.url, '/api/trace-timeline?id=fixture&view=conversation');
    assert.equal(conversationTimeline.status, 200); assert.deepEqual(conversationTimeline.data.items.map((entry: any) => entry.id), ['conversation-user', 'conversation-reply']);
    const session=await get(admin.url,'/api/session');
    const controlHeaders={'Origin':new URL(admin.url).origin,'X-CSRF-Token':session.data.csrfToken,'Content-Type':'application/json'};
    for(const enabled of [false,true]){
      const changed=await get(admin.url,'/api/control',{method:'POST',headers:controlHeaders,body:JSON.stringify({id:'fixture',method:enabled?'conversation_enable':'conversation_disable'})});
      assert.equal(changed.status,200);assert.equal(changed.data.enabled,enabled,'control reaches real RPC and kernel');
      const actual=await request<any>(dataRoot,'inspect',{id:'fixture',section:'conversation'});assert.equal(actual.enabled,enabled);
    }
    assert.equal((await get(admin.url,'/api/control',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:'fixture',method:'conversation_disable'})})).status,403);
    await assert.rejects(request(dataRoot, 'trace_timeline', { id: 'fixture', limit: 100 }));
  } finally {
    await admin?.close();
    await request(dataRoot, 'shutdown', {}, 500).catch(() => {});
    await serving.catch(() => {});
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

test('admin controls require session token and matching Origin with a strict method allowlist', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-control-'));
  const runtime = await fakeRuntime(dataRoot, (method, params) => ({ method, ...params }));
  const admin = await startAdmin(dataRoot, 0);
  try {
    const session = await get(admin.url, '/api/session');
    assert.equal(session.status, 200);
    assert.match(session.data.csrfToken, /^[A-Za-z0-9_-]{43}$/);
    const payload = JSON.stringify({ method: 'pause', id: 'linche' });
    const headers = { 'Content-Type': 'application/json', Origin: admin.url, 'x-csrf-token': session.data.csrfToken };
    assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload })).status, 403);
    assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers: { ...headers, Origin: 'http://localhost:1234' }, body: payload })).status, 403);
    assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers: { ...headers, 'x-csrf-token': 'wrong' }, body: payload })).status, 403);
    assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: payload })).status, 415);
    for (const method of ['send', 'export', 'shutdown', 'init', 'memory_set']) {
      assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers, body: JSON.stringify({ method, id: 'linche' }) })).status, 400);
    }
    assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers, body: JSON.stringify({ method: 'pause', id: 'linche', path: '.env' }) })).status, 400);
    assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers, body: '{invalid' })).status, 400);
    assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers, body: JSON.stringify({ method: 'pause', id: 'x'.repeat(17_000) }) })).status, 413);
    assert.equal(runtime.calls.length, 0, 'invalid control requests must never reach runtime RPC');
    for (const params of [{ method: 'reminder_cancel', id: 'linche' }, { method: 'pause', id: 'linche', reminderId: 'task-42' }, { method: 'reminder_cancel', id: 'linche', reminderId: '' }]) {
      assert.equal((await get(admin.url, '/api/control', { method: 'POST', headers, body: JSON.stringify(params) })).status, 400);
    }
    for (const method of ['pause', 'resume', 'retry']) {
      const params = { method, id: 'linche', ...(method === 'retry' ? { eventId: 'event-42' } : {}) };
      const response = await get(admin.url, '/api/control', { method: 'POST', headers, body: JSON.stringify(params) });
      assert.equal(response.status, 200);
      assert.equal(response.data.method, method);
    }
    assert.deepEqual(runtime.calls, [
      { method: 'pause', params: { id: 'linche' } },
      { method: 'resume', params: { id: 'linche' } },
      { method: 'retry', params: { id: 'linche', eventId: 'event-42' } },
    ]);
    const cancelled = await get(admin.url, '/api/control', { method: 'POST', headers, body: JSON.stringify({ method: 'reminder_cancel', id: 'linche', reminderId: 'task-42' }) });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(runtime.calls.at(-1), { method: 'reminder_cancel', params: { id: 'linche', reminderId: 'task-42' } });
  } finally { await admin.close(); await runtime.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('admin remains available while runtime is offline and does not create character state', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-offline-'));
  const admin = await startAdmin(dataRoot, 0);
  try {
    const snapshot = await get(admin.url, '/api/snapshot?id=linche');
    assert.equal(snapshot.status, 503);
    assert.equal(snapshot.data.connected, false);
    assert.match(snapshot.data.error, /运行端未连接/);
    const session = await get(admin.url, '/api/session');
    assert.equal(session.status, 200);
    const control = await get(admin.url, '/api/control', { method: 'POST', headers: { Origin: admin.url, 'x-csrf-token': session.data.csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'resume', id: 'linche' }) });
    assert.equal(control.status, 503);
    assert.deepEqual(await fs.readdir(dataRoot), []);
  } finally { await admin.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});

test('admin never forwards sensitive upstream error text', { timeout: 10_000 }, async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ssai-redact-'));
  const sensitive = 'test-sensitive-auth-value';
  const runtime = await fakeRuntime(dataRoot, () => new Error(`failed with Bearer ${sensitive} and /private/config.env`));
  const admin = await startAdmin(dataRoot, 0);
  try {
    const response = await get(admin.url, '/api/snapshot?id=linche');
    assert.equal(response.status, 502);
    assert.ok(!response.text.includes(sensitive));
    assert.ok(!response.text.includes('/private/config.env'));
  } finally { await admin.close(); await runtime.close(); await fs.rm(dataRoot, { recursive: true, force: true }); }
});
