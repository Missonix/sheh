import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('review export preserves request provenance, separates HTTP errors and reconstructs older role messages', t => {
  const root = mkdtempSync(join(tmpdir(), 'sheh-model-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const instanceDirectory = join(root, '.ssai', 'instances', 'synthetic');
  mkdirSync(instanceDirectory, { recursive: true });
  const db = new DatabaseSync(join(instanceDirectory, 'state.sqlite'));

  const historySystem = '规则🙂';
  const historyUser = '听见了什么？';
  const messages = [
    { role: 'system', content: '实际请求中的规则' },
    { role: 'user', content: '一段普通文本 </script> 和 🐟' },
  ];
  const reply = { role: 'assistant', content: '说个巧合' };
  const refusal = { error: { code: 'insufficient_credits', message: 'unfunded test route' } };
  try {
    db.exec(`
      CREATE TABLE meta (key, value);
      CREATE TABLE runs (id, purpose, status, event_id, started_at, finished_at, decision, error, usage);
      CREATE TABLE events (id, kind);
      CREATE TABLE character_calls (run_id, ordinal, mode, status, started_at, finished_at, prompt, configuration, decision, usage, error);
      CREATE TABLE memory_contexts (run_id, prompt);
      CREATE TABLE messages (id, batch_id, ordinal, direction, text, created_at, source_event_id, proactive);
      CREATE TABLE channel_delivery_receipts (message_id, delivered_at);
      CREATE TABLE model_exchanges (id, run_id, call_ordinal, started_at, http_status, request_json, response_json);
      CREATE TABLE memory_job_steps (id, started_at);
      CREATE TABLE memory_jobs (id, started_at);
      CREATE TABLE semantic_calls (id, created_at);
    `);
    const addRun = db.prepare('INSERT INTO runs(id,purpose,status,event_id,started_at) VALUES (?,\'character\',?,?,?)');
    const addCall = db.prepare('INSERT INTO character_calls(run_id,ordinal,mode,status,started_at,prompt,configuration) VALUES (?,1,\'shallow\',?,?,?,?)');
    const sections = [{ id: 'rules', path: 'synthetic', start: 0, end: historySystem.length }];
    for (const [index, id] of ['legacy', 'captured', 'rejected'].entries()) {
      const status = id === 'rejected' ? 'failed' : 'completed';
      addRun.run(id, status, id, index);
      addCall.run(id, status, index, historySystem + historyUser, JSON.stringify({ sections }));
    }
    const exchange = db.prepare('INSERT INTO model_exchanges VALUES (?,?,1,?,?,?,?)');
    exchange.run('success', 'captured', 1, 200, JSON.stringify({ messages }), JSON.stringify({ choices: [{ message: reply }] }));
    exchange.run('failure', 'rejected', 2, 402, JSON.stringify({ messages }), JSON.stringify(refusal));
    db.prepare("INSERT INTO messages VALUES (1,'captured',1,'out',?,1,'captured',0)").run(reply.content);
  } finally {
    db.close();
  }

  const out = join(root, 'report');
  const executable = fileURLToPath(new URL('../scripts/export-model-review.ts', import.meta.url));
  execFileSync(process.execPath, [executable, 'synthetic', out], { cwd: root });
  const entries = readFileSync(join(out, '角色模型调用.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const [legacy, captured, rejected] = entries;
  assert.deepEqual(entries.map(row => row.runId), ['legacy', 'captured', 'rejected']);
  assert.deepEqual(legacy.messages, [{ role: 'system', content: historySystem }, { role: 'user', content: historyUser }]);
  assert.match(legacy.messageSource, /还原/);
  assert.equal(legacy.rawOutput, null);
  assert.deepEqual(captured.messages, messages);
  assert.match(captured.messageSource, /实际请求/);
  assert.deepEqual(captured.rawOutput, [reply]);
  assert.deepEqual(captured.chat.map((item: {text: string}) => item.text), [reply.content]);
  assert.equal(captured.committed, true);
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.committed, false);
  assert.equal(rejected.rawOutput, null);
  assert.deepEqual(rejected.chat, []);
  assert.equal(rejected.exchanges[0].http_status, 402);
  assert.deepEqual(rejected.exchanges[0].response_json, refusal);
});
