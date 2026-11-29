import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { MediaLibrary } from '../src/media-library.ts';
import { executeMediaTool } from '../src/media-runtime.ts';
import { channelBinding,channelDiagnostics } from '../src/channel-runtime.ts';
import { applyReminderRequest,processDueReminders } from '../src/reminders.ts';
import { Store } from '../src/store.ts';
import { executeInboxTool, messageAwareness, messageIsRead } from '../src/message-awareness.ts';
import { commitRestAction, sleepSnapshot } from '../src/sleep-state.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import type { CharacterContext } from '../src/narrative-types.ts';
import { jevConfig } from '../src/jev.ts';

const NOW = Date.parse('2026-10-28T04:00:00Z'), MINUTE = 60_000;
const QQ = { channel: 'qq', botId: '12345678901', peerId: '98765432109' };
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 11, 12, 13]);
async function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'ssai-social-runtime-'));
  const personaPath = join(root, 'persona.json');
  writeFileSync(personaPath, JSON.stringify({ id: 'social-fixture', version: 1, name: '测试角色', identity: '28 岁，经营花店。', background: '住在小城。', personality: ['直率'], communicationStyle: '简洁自然。', values: ['诚实'], desires: ['照顾好花店'], timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 8 }, initialGoals: [{ id: 'garden', title: '整理植物' }], initialEmotion: { valence: .1, arousal: .3, energy: .8 } }));
  const kernel = new Kernel(root, { jevConfig: jevConfig({ SSAI_JEV_MODE: 'off' }) });
  let now = NOW; kernel.now = () => now;
  async function init(id: string, real = true) {
    await kernel.init({ id, personaPath, provider: 'demo', clock: 'test', paused: true });
    const store = kernel.store(id); if (real) store.set('config', { ...store.config, clock: 'real' }); return store;
  }
  const store = await init('friend');
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  const bind = (id = 'friend', account = QQ) => kernel.dispatch('channel_bind', { id, ...account });
  const send = (key: string, text: string, extra: Record<string, unknown> = {}) => kernel.dispatch('channel_receive', { id: 'friend', ...QQ, key, text, sentAt: now - 60_000, ...extra }) as Promise<{ eventId: string; duplicate: boolean }>;
  function capture(key: string, suffix = '', description = '抱着枕头的小猫') {
    const library = new MediaLibrary(store.dir);
    try { return library.capture(Buffer.concat([PNG, Buffer.from(suffix)]), { kind: 'sticker', title: `困困猫${suffix}`, description, tags: description ? ['困倦'] : [], sourceKey: key, capturedAt: now }); } finally { library.close(); }
  }
  return { root, kernel, store, init, bind, send, capture, get now() { return now; }, setNow(at: number) { now = at; } };
}

test('channel binding requires a fresh real-clock role, remains stable, and rejects mismatched accounts', async t => {
  const f = await fixture(t);
  const bound = await f.bind(); assert.deepEqual(await f.bind(), bound);
  await assert.rejects(f.bind('friend', { ...QQ, peerId: '11111111111' }), /已绑定其他/);
  await assert.rejects(f.send('wrong-bot', '你好', { botId: '22222222222' }), /不匹配/);
  await assert.rejects(f.send('wrong-peer', '你好', { peerId: '33333333333' }), /不匹配/);
  await f.init('test-clock', false); await assert.rejects(f.bind('test-clock'), /测试时钟/);
  const existing = await f.init('existing'); await f.kernel.dispatch('send', { id: 'existing', text: '已有的终端交流', key: 'old' });
  await assert.rejects(f.bind('existing'), /全新角色/); assert.equal(channelBinding(existing), undefined);
  const separate = await f.init('separate'); await f.bind('separate', { ...QQ, botId: '44444444444', peerId: '55555555555' });
  assert.notDeepEqual(channelBinding(separate), channelBinding(f.store));
});

test('a group-only binding preserves a lived-in terminal role, including a private reminder due after binding',async t=>{
  const f=await fixture(t),identity={id:'friend',channel:'qq',botId:QQ.botId},room={kind:'group',id:'530001'};
  const request='三分钟后提醒我取终端文件。';
  const old=await f.kernel.dispatch('send',{id:'friend',key:'prior',text:request}) as {eventId:string};
  assert.equal(applyReminderRequest(f.store,old.eventId,request,f.now,f.now)?.kind,'schedule');
  const bound=await f.kernel.dispatch('channel_bind',identity) as {peerId?:string;cursor:number};
  assert.equal(bound.peerId,undefined);
  assert.deepEqual(await f.kernel.dispatch('channel_bind',identity),bound);
  await assert.rejects(f.bind(),/已绑定其他/);
  await f.kernel.dispatch('channel_bind',{...identity,groupIds:[room.id]});
  assert.deepEqual(channelDiagnostics(f.store)?.availableTools,[]);
  f.store.set('config',{...f.store.config,paused:false});f.setNow(f.now+3*MINUTE);
  assert.equal(processDueReminders(f.store,f.now).deliveredIds.length,1);
  const terminal=await f.kernel.dispatch('inbox',{id:'friend'}) as {messages:Array<{direction:string;id:number;text:string}>};
  const alarm=terminal.messages.find(m=>m.direction==='out')!;assert.match(alarm.text,/终端文件/);
  assert.deepEqual(await f.kernel.dispatch('inbox',{...identity,room}),{messages:[],cursor:0});
  for(const params of [identity,{...identity,peerId:QQ.peerId}]){
    await assert.rejects(f.kernel.dispatch('inbox',params),/私聊|不匹配/);
    await assert.rejects(f.kernel.dispatch('channel_receive',{...params,key:'dm',text:'私信',sentAt:f.now}),/私聊|不匹配/);
    await assert.rejects(f.kernel.dispatch('channel_delivered',{...params,messageIds:[alarm.id],externalId:'1'}),/私聊|不匹配/);
  }
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM common_ground_delivery').get()!.n,0);
  const group=await f.kernel.dispatch('channel_receive',{...identity,room,sender:{id:QQ.peerId},mentions:[QQ.botId],platformId:'10',key:'group10',text:'本群发言',sentAt:f.now}) as {eventId:string};
  assert.ok(f.store.db.prepare('SELECT 1 FROM qq_group_messages WHERE event_id=?').get(group.eventId));
  f.store.db.prepare("INSERT INTO actions(id,source_event_id,tool,args,status,created_at) VALUES(?,?,'set_qq_avatar','{}','requested',?)").run('prior-media',old.eventId,f.now);
  await f.kernel.processAction(f.store,f.now);
  assert.equal(f.store.db.prepare("SELECT status FROM actions WHERE id='prior-media'").get()!.status,'failed');
  const reopened=new Store(f.store.dir);try{
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM qq_person_messages WHERE group_id=''").get()!.n,0);
  }finally{reopened.close();}
});

test('channel receipt preserves original sent time and idempotency while deep sleep prevents reading or model turns', async t => {
  const f = await fixture(t); await f.bind();
  const rest = commitRestAction(f.store, { kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '休息。' }, 'sleep-event', 'night', f.now);
  f.setNow(rest.asleepAt! + 35 * MINUTE); assert.equal(sleepSnapshot(f.store, f.now).stage, 'deep');
  const sentAt = f.now - 5 * MINUTE, beforeEvents = Number(f.store.db.prepare('SELECT count(*) n FROM events').get()!.n);
  const input = await f.send('qq:original-message', '深睡时不应该读到这句话。', { sentAt });
  const event = f.store.db.prepare('SELECT created_at,status,body FROM events WHERE id=?').get(input.eventId)!;
  const message = f.store.db.prepare('SELECT created_at FROM messages WHERE source_event_id=?').get(input.eventId)!;
  assert.equal(event.created_at, sentAt); assert.equal(message.created_at, sentAt); assert.equal(JSON.parse(String(event.body)).platformSentAt, sentAt);
  assert.equal(event.status, 'unread'); assert.equal(messageIsRead(f.store, input.eventId, f.now), false);
  assert.equal(messageAwareness(f.store, input.eventId)?.decision, 'deep_sleep');
  assert.equal(messageAwareness(f.store, input.eventId)?.receivedAt, f.now);
  assert.equal(executeInboxTool(f.store, 'read_messages', {}, f.now, 'sleep-read').status, 'failed');
  assert.equal((await f.send('qq:original-message', '深睡时不应该读到这句话。', { sentAt })).duplicate, true);
  assert.equal(Number(f.store.db.prepare('SELECT count(*) n FROM events').get()!.n), beforeEvents + 1, 'deep-sleep receipt adds no notification/wake event');
  assert.equal(f.store.contextMessages().length, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM character_calls').get()!.n, 0);
});

test('unread media cannot be searched, saved, or sent; actual reading enables tools and send is idempotent', async t => {
  const f = await fixture(t); await f.bind();
  executeInboxTool(f.store, 'configure_notifications', { mode: 'silent', placement: 'far' }, f.now, 'put-away');
  const asset = f.capture('qq:sticker');
  const input = await f.send('qq:sticker', '这张图：抱着枕头的小猫。', { attachments: [{ kind: 'image', assetId: asset.id }] });
  assert.equal(messageIsRead(f.store, input.eventId, f.now), false);
  const search = () => executeMediaTool(f.store, 'search_media', { query: '小猫' }, f.now, 'search', input.eventId);
  assert.deepEqual((search().output as any).items, []);
  assert.equal(executeMediaTool(f.store, 'save_media', { title: asset.title }, f.now, 'unread-save', input.eventId).status, 'failed');
  assert.equal(executeMediaTool(f.store, 'send_media', { title: asset.title }, f.now, 'unread-send', input.eventId).status, 'failed');
  assert.equal(executeInboxTool(f.store, 'read_messages', {}, f.now, 'open-chat').status, 'succeeded');
  assert.equal(messageIsRead(f.store, input.eventId, f.now), true);
  assert.equal((search().output as any).items[0].title, asset.title);
  assert.equal(executeMediaTool(f.store, 'save_media', { title: asset.title }, f.now, 'save', input.eventId).status, 'succeeded');
  assert.equal((search().output as any).items[0].favorite, true);
  const first = executeMediaTool(f.store, 'send_media', { title: asset.title, caption: '现在轮到我困了。' }, f.now, 'send-once', input.eventId);
  const second = executeMediaTool(f.store, 'send_media', { title: asset.title, caption: '现在轮到我困了。' }, f.now, 'send-once', input.eventId);
  assert.equal(first.status, 'succeeded'); assert.equal((first.output as any).messageId, (second.output as any).messageId);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM messages WHERE direction='out'").get()!.n, 1);
  const limited = executeMediaTool(f.store, 'search_media', { query: '' }, f.now, 'stale-search', input.eventId, 'missing-visible-boundary');
  assert.equal(limited.status, 'failed', 'an invalid explicit visibility boundary cannot fall back to unbounded access');
});

test('media outbox creation and inspection never claim delivery; only a matching real channel ACK records receipt', async t => {
  const f = await fixture(t); await f.bind(); const asset = f.capture('qq:known');
  const input = await f.send('qq:known', '小猫图。', { attachments: [{ kind: 'image', assetId: asset.id }] });
  assert.equal(messageIsRead(f.store, input.eventId, f.now), true);
  const sent = executeMediaTool(f.store, 'send_media', { title: asset.title }, f.now, 'media-out', input.eventId);
  const messageId = (sent.output as any).messageId; assert.ok(messageId); assert.equal((sent.output as any).delivery, 'queued');
  const inbox = await f.kernel.dispatch('inbox', { id: 'friend', after: 0 }) as any;
  assert.deepEqual(inbox.messages.find((message: any) => message.id === messageId).attachments.map((item: any) => ({ ...item })), [{ kind: 'image', assetId: asset.id }]);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM common_ground_delivery').get()!.n, 0);
  await assert.rejects(f.kernel.dispatch('channel_delivered', { id: 'friend', ...QQ, messageIds: [messageId], externalId: '' }), /实际消息回执/);
  await assert.rejects(f.kernel.dispatch('channel_delivered', { id: 'friend', ...QQ, peerId: '11111111111', messageIds: [messageId], externalId: 'platform-ack' }), /不匹配/);
  const ack = { id: 'friend', ...QQ, messageIds: [messageId], externalId: 'platform-ack' };
  assert.deepEqual(await f.kernel.dispatch('channel_delivered', ack), { recorded: 1 });
  assert.deepEqual(await f.kernel.dispatch('channel_delivered', ack), { recorded: 0 });
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM common_ground_delivery').get()!.n, 1);
  await assert.rejects(f.kernel.dispatch('channel_delivered', { ...ack, externalId: 'different-ack' }), /不同平台回执/);
  const inboundId = messageAwareness(f.store, input.eventId)!.messageId;
  await assert.rejects(f.kernel.dispatch('channel_delivered', { ...ack, messageIds: [inboundId] }), /只能确认/);
});

test('media lookup respects the requesting turn boundary, context retirement, and actual sleep state', async t => {
  const f = await fixture(t); await f.bind();
  const first = f.capture('qq:first', '早');
  const earlier = await f.send('qq:first', '先收到的图片。', { attachments: [{ kind: 'image', assetId: first.id }] });
  f.setNow(f.now + MINUTE);
  const second = f.capture('qq:later', '晚');
  const later = await f.send('qq:later', '后来收到的图片。', { attachments: [{ kind: 'image', assetId: second.id }] });
  const atFirstTurn = executeMediaTool(f.store, 'search_media', { query: '' }, f.now, 'bounded-search', earlier.eventId, earlier.eventId);
  assert.deepEqual((atFirstTurn.output as any).items.map((item: any) => item.title), [first.title]);
  assert.equal(executeMediaTool(f.store, 'send_media', { title: second.title }, f.now, 'cannot-see-future', earlier.eventId, earlier.eventId).status, 'failed');
  f.store.set('context_cutoff', messageAwareness(f.store, later.eventId)!.messageId);
  assert.deepEqual((executeMediaTool(f.store, 'search_media', { query: '' }, f.now, 'after-retirement', later.eventId).output as any).items, []);
  assert.equal(executeMediaTool(f.store, 'send_media', { title: first.title }, f.now, 'retired-picture', later.eventId).status, 'failed');
  f.store.set('context_cutoff', 0);
  const rest = commitRestAction(f.store, { kind: 'rest', action: 'sleep', durationMinutes: 480, reason: '放下手机睡觉。' }, later.eventId, 'after-chat-sleep', f.now);
  f.setNow(rest.asleepAt! + 35 * MINUTE); assert.equal(sleepSnapshot(f.store, f.now).stage, 'deep');
  for (const [tool, args] of [['search_media', { query: '' }], ['save_media', { title: first.title }], ['send_media', { title: first.title }]] as [string, Record<string, string>][]) {
    assert.equal(executeMediaTool(f.store, tool, args, f.now, `asleep-${tool}`, later.eventId).status, 'failed');
  }
});

test('duplicate channel keys cannot inject additional media, and media from another instance cannot be attached', async t => {
  const f = await fixture(t); await f.bind(); const first = f.capture('qq:fixed', '一');
  await f.send('qq:fixed', '原来的图片', { attachments: [{ kind: 'image', assetId: first.id }] });
  const later = f.capture('qq:fixed', '二');
  await assert.rejects(f.send('qq:fixed', '原来的图片', { attachments: [{ kind: 'image', assetId: later.id }] }), /幂等键/);
  const lib = new MediaLibrary(f.store.dir);
  try { assert.deepEqual(lib.search('困困猫二', { canRead: () => true }), []); } finally { lib.close(); }
  const separate = await f.init('other'); const other = new MediaLibrary(separate.dir);
  let foreign;
  try { foreign = other.capture(Buffer.concat([PNG, Buffer.from('foreign')]), { kind: 'image', sourceKey: 'qq:foreign' }); } finally { other.close(); }
  await assert.rejects(f.send('qq:foreign', '另一实例图片', { attachments: [{ kind: 'image', assetId: foreign.id }] }), /实际获取/);
  await assert.rejects(f.send('qq:wrong-key', '错误素材来源', { attachments: [{ kind: 'image', assetId: first.id }] }), /实际获取/);
});

test('a newly understood but unread repeat image cannot enrich an older known image until the new message is viewed', async t => {
  const f = await fixture(t); await f.bind(); const first = f.capture('qq:unknown-image', '', '');
  const initial = await f.send('qq:unknown-image', '收到一张图片，画面尚未读懂。', { attachments: [{ kind: 'image', assetId: first.id }] });
  assert.equal(messageIsRead(f.store, initial.eventId, f.now), true);
  const search = () => (executeMediaTool(f.store, 'search_media', { query: '' }, f.now, 'search-known-image', initial.eventId).output as any).items;
  assert.equal(search()[0].description, '');
  executeInboxTool(f.store, 'configure_notifications', { mode: 'silent', placement: 'far' }, f.now, 'away-from-phone');
  f.setNow(f.now + MINUTE);
  const repeated = f.capture('qq:repeat-image', '', '小猫抱着枕头，枕头上有一朵黄色的花。');
  assert.equal(repeated.id, first.id, 'actual bytes are the same');
  const input = await f.send('qq:repeat-image', '小猫抱着枕头，枕头上有一朵黄色的花。', { attachments: [{ kind: 'image', assetId: repeated.id }] });
  assert.equal(messageIsRead(f.store, input.eventId, f.now), false);
  assert.equal(search()[0].description, '', 'unread visual interpretation cannot be learned via a previously known asset ID');
  assert.equal(executeInboxTool(f.store, 'read_messages', {}, f.now, 'actually-read-second-picture').status, 'succeeded');
  assert.match(search()[0].description, /黄色的花/);
});

test('role-facing context retains media meaning and natural titles without private asset or account identifiers', async t => {
  const f = await fixture(t); await f.bind(); const asset = f.capture('qq:private-platform-key');
  const input = await f.send('qq:private-platform-key', '抱着枕头的小猫。', { attachments: [{ kind: 'image', assetId: asset.id }] });
  const body = JSON.parse(String(f.store.db.prepare('SELECT body FROM events WHERE id=?').get(input.eventId)!.body));
  body.platformEvent = { eventId: 'private-platform-event', userId: QQ.peerId, botId: QQ.botId, text: '收到一张图片。' };
  const context: CharacterContext = { instanceId: 'friend', now: f.now, persona: f.store.persona, state: f.store.state, trigger: { id: input.eventId, kind: 'user_message', createdAt: f.now - MINUTE, body }, memories: [], recentMessages: f.store.contextMessages(input.eventId), availableTools: ['search_media', 'save_media', 'send_media'], narrative: { sleeping: false, recentExperience: [], cast: [], mind: { location: '书桌前', focus: '查看消息', intentions: [], updatedAt: f.now, drives: { curiosity: .4, shareDesire: .3, socialNeed: .3 } } } };
  const prepared = prepareCharacterPrompt(context).prompt;
  assert.match(prepared, /抱着枕头的小猫|困困猫/);
  for (const privateValue of [asset.id, QQ.peerId, QQ.botId, input.eventId, 'private-platform-event', 'qq:private-platform-key']) assert.equal(prepared.includes(privateValue), false, `${privateValue} remains host-only`);
  assert.doesNotMatch(prepared, /assetId|platformSentAt|peerId|botId/);
  const result = executeMediaTool(f.store, 'send_media', { title: asset.title }, f.now, 'prompt-send', input.eventId);
  const toolPrompt = prepareCharacterPrompt({ ...context, trigger: { id: 'private-tool-event', kind: 'tool_result', createdAt: f.now, body: { tool: 'send_media', args: { title: asset.title }, status: result.status, output: { ...result.output as object, assetId: asset.id, externalId: 'private-receipt' }, actionId: 'private-action' } } }).prompt;
  assert.match(toolPrompt, /尚无平台投递回执/); assert.equal(toolPrompt.includes(asset.id), false); assert.equal(toolPrompt.includes('private-receipt'), false); assert.equal(toolPrompt.includes('private-action'), false);
});
