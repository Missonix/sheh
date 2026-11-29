import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { Kernel } from '../src/kernel.ts';
import { jevConfig } from '../src/jev.ts';
import { MediaLibrary } from '../src/media-library.ts';
import { executeExtendedMediaTool,prepareAvatar } from '../src/media-extended.ts';
import { bindToolMedia,executeMediaTool,mediaVisibility } from '../src/media-runtime.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitRestAction } from '../src/sleep-state.ts';
import { HttpOneBot,OneBotError } from '../src/channels/onebot.ts';
import { parseStickerManifest,rankStickers,StickerCatalog,type StickerItem } from '../src/sticker-catalog.ts';
import { validateSocialToolArgs } from '../src/social-tools.ts';
import { channelDiagnostics } from '../src/channel-runtime.ts';
import { captureQqAvatarReview, QqAvatarSuperseded, withReviewedQqAvatarWrite } from '../src/qq-avatar-write.ts';

const AT=Date.parse('2026-10-28T04:00:00Z');
const QQ={channel:'qq',botId:'12345678',peerId:'87654321'};
const hash=(bytes:Buffer,algorithm='sha256')=>createHash(algorithm).update(bytes).digest('hex');
const itemFor=(bytes:Buffer,caption='困了，抱着枕头的小猫'):StickerItem=>({md5:hash(bytes,'md5'),sha256:hash(bytes),filename:`emoticons/${hash(bytes,'md5')}.png`,format:'png',size:bytes.length,caption});
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ssai-extended-media-')),personaPath=join(root,'persona.json');
  writeFileSync(personaPath,JSON.stringify({id:'media-fixture',version:1,name:'测试角色',identity:'28岁，经营花店。',background:'住在小城。',personality:['直率'],communicationStyle:'简短自然。',values:['诚实'],desires:['照顾花店'],timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:8},initialGoals:[{id:'garden',title:'整理植物'}],initialEmotion:{valence:.1,arousal:.3,energy:.8}}));
  const kernel=new Kernel(root,{jevConfig:jevConfig({SSAI_JEV_MODE:'off'})});let now=AT;kernel.now=()=>now;
  await kernel.init({id:'friend',personaPath,provider:'demo',clock:'test',paused:true});
  const store=kernel.store('friend');store.set('config',{...store.config,clock:'real'});
  await kernel.dispatch('channel_bind',{id:'friend',...QQ});
  const input=await kernel.dispatch('channel_receive',{id:'friend',...QQ,key:'hello',text:'你好',sentAt:AT}) as {eventId:string};
  const png=await sharp({create:{width:80,height:100,channels:3,background:'#b2a088'}}).png().toBuffer();
  const item=itemFor(png),catalog={search:async()=>[item],image:async()=>png};
  const run=(tool:string,args:Record<string,string>,id=randomUUID(),extra:Record<string,any>={})=>executeExtendedMediaTool(store,root,tool,args,now,id,undefined,{catalog,now:()=>now,...extra});
  function action(id:string,tool:string,args:Record<string,string>,source=input.eventId){store.db.prepare('INSERT INTO actions(id,source_event_id,tool,args,created_at) VALUES(?,?,?,?,?)').run(id,source,tool,JSON.stringify(args),now);}
  function perceive(id:string,result:any,known=true,source=input.eventId){
    action(id,'search_stickers',{query:'困了'},source);
    const event=store.enqueue('tool_result',{actionId:id,tool:'search_stickers',output:result.output,status:result.status},`tool:${id}`,now).eventId;
    bindToolMedia(store,id,event);
    store.db.prepare('UPDATE events SET status=? WHERE id=?').run(known?'done':'unperceived',event);
    appendNovel(store,{id:`tool-result:${id}`,sourceEventId:event,at:now,author:'runtime',kind:'tool_result',text:'找到一张图片',knownBy:known?['character']:[],sourceIds:[source]});return event;
  }
  function knownPhoto(){const lib=new MediaLibrary(store.dir);try{const a=lib.capture(png,{kind:'image',title:'自己的照片',description:'生活照',sourceKey:'hello',capturedAt:now});lib.bindSource(a.id,input.eventId,'hello');return a;}finally{lib.close();}}
  t.after(()=>{kernel.close();rmSync(root,{recursive:true,force:true});});
  return {root,kernel,store,input,png,item,catalog,run,action,perceive,knownPhoto,setNow:(at:number)=>{now=at;}};
}

test('catalog validates hash, paths, size and duplicate entries; Chinese keyword ranking is local',async t=>{
  const png=await sharp({create:{width:2,height:2,channels:3,background:'white'}}).png().toBuffer(),item=itemFor(png);
  const bytes=Buffer.from(JSON.stringify({schema_version:1,items:[item]}));assert.deepEqual(parseStickerManifest(bytes,hash(bytes)),[item]);
  assert.throws(()=>parseStickerManifest(bytes),/校验/);
  for(const items of [[{...item,filename:'../../secret'}],[item,item],[{...item,size:11*1024*1024}]]){const b=Buffer.from(JSON.stringify({schema_version:1,items}));assert.throws(()=>parseStickerManifest(b,hash(b)),/条目/);}
  assert.deepEqual(rankStickers([item,{...item,caption:'开心大笑'}],'有点困了'),[item]);assert.equal(rankStickers([item],'大笑').length,0);
  const catalog=new StickerCatalog(tmpdir(),async()=>png);assert.deepEqual(await catalog.image(item),png);
  await assert.rejects(catalog.image({...item,sha256:'0'.repeat(64)}),/校验/);
  await assert.rejects(catalog.image({...item,filename:'https://example.com/image'}),/地址/);
  assert.throws(()=>validateSocialToolArgs('search_stickers',{query:'猫',limit:'6'}),/最多/);
  assert.throws(()=>validateSocialToolArgs('set_qq_avatar',{file:'/private/file'}),/参数/);
});
test('remote search acquires bytes; only actual perceived receipt enables sending and receipt-backed visibility',async t=>{
  const f=await fixture(t),r=await f.run('search_stickers',{query:'困了'},'lookup');assert.equal(r.status,'succeeded');
  assert.ok(channelDiagnostics(f.store)?.availableTools.includes('search_stickers'));assert.ok(channelDiagnostics(f.store)?.availableTools.includes('set_qq_avatar'));
  const title=(r.output as any).items[0].title;
  const send=()=>executeMediaTool(f.store,'send_media',{title},AT,'send-once',f.input.eventId);
  assert.equal(send().status,'failed','download alone is not perception');
  const event=f.perceive('lookup',r,false);assert.equal(send().status,'failed','sleeping completion is not known');
  f.kernel.releaseToolReceipts(f.store,AT);assert.equal(mediaVisibility(f.store,AT).canRead(event),true);
  const first=send(),second=send();assert.equal(first.status,'succeeded');assert.equal((first.output as any).delivery,'queued');assert.equal((first.output as any).messageId,(second.output as any).messageId);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM messages WHERE direction='out'").get()!.n,1);
  const lib=new MediaLibrary(f.store.dir);assert.deepEqual(lib.readBytes(f.item.sha256),f.png);lib.close();
  f.store.set('narrative_context_cutoff',99999);assert.equal(send().status,'failed','retired knowledge cannot be reused');
});
test('future-turn acquisition cannot leak into a frozen older message batch',async t=>{
  const f=await fixture(t);const later=await f.kernel.dispatch('channel_receive',{id:'friend',...QQ,key:'later',text:'再找一张',sentAt:AT}) as {eventId:string};
  const result=await f.run('search_stickers',{query:'困了'},'new-search');const receipt=f.perceive('new-search',result,true,later.eventId);
  assert.equal(mediaVisibility(f.store,AT,f.input.eventId).canRead(receipt),false);
  assert.equal(mediaVisibility(f.store,AT,later.eventId).canRead(receipt),true);
});
test('search outage preserves known local choices; failed downloads are never offered as sendable',async t=>{
  const f=await fixture(t),r=await f.run('search_stickers',{query:'困了'},'search');f.perceive('search',r);
  const fallback=await f.run('search_stickers',{query:'困了'},'offline',{catalog:{search:async()=>{throw new Error('offline');},image:async()=>f.png}});
  assert.equal(fallback.status,'succeeded');assert.equal((fallback.output as any).items.length,1);assert.match((fallback.output as any).note,/暂时不可用/);
  const failed=await f.run('search_stickers',{query:'全新图片'},'bad',{catalog:{search:async()=>[{...f.item,sha256:'f'.repeat(64)}],image:async()=>{throw new Error('offline');}}});
  assert.equal(failed.status,'failed');assert.match((failed.output as any).error,/下载失败/);
});
test('own album is imported only from published template and kernel binds the receipt, not an invented incoming message',async t=>{
  const f=await fixture(t),draft=randomUUID(),asset=randomUUID(),dir=join(f.root,'studio','assets',draft);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,asset),f.png);
  f.store.set('studio_template',{draftId:draft,images:{lifestyle:{assetId:asset}}});
  f.action('album','list_avatar_images',{});await f.kernel.processAction(f.store,AT);
  const result=JSON.parse(String(f.store.db.prepare('SELECT result FROM actions WHERE id=?').get('album')!.result));assert.equal(result.items[0].title,'我的生活照');
  const lib=new MediaLibrary(f.store.dir);assert.equal(lib.list(mediaVisibility(f.store,AT)).length,1);lib.close();
  const toolEvent=f.store.db.prepare("SELECT id FROM events WHERE dedup='tool:album'").get()!;assert.notEqual(toolEvent.id,f.input.eventId);
  rmSync(join(dir,asset));symlinkSync('/etc/hosts',join(dir,asset));const blocked=await f.run('list_avatar_images',{},'bad-photo');assert.match((blocked.output as any).note,/暂时无法读取/);
});
test('avatar verifies current binding, prepares square JPEG and records once; stale or sleeping changes do not submit',async t=>{
  const f=await fixture(t),a=f.knownPhoto();f.store.set('config',{...f.store.config,paused:false});const calls:string[]=[];
  const onebot={call:async(action:string,args:Record<string,unknown>)=>{calls.push(action);if(action==='get_login_info')return {user_id:QQ.botId};const bytes=Buffer.from(String(args.file).slice('base64://'.length),'base64'),info=await sharp(bytes).metadata();assert.equal(info.format,'jpeg');assert.equal(info.width,640);assert.equal(info.height,640);return {};}};
  const first=await f.run('set_qq_avatar',{title:a.title},'avatar',{onebot});assert.equal(first.status,'succeeded');
  assert.deepEqual(await f.run('set_qq_avatar',{title:a.title},'avatar',{onebot}),first);assert.equal(calls.filter(a=>a==='set_qq_avatar').length,1);
  const mismatch=await f.run('set_qq_avatar',{title:a.title},'other',{onebot:{call:async()=>({user_id:'11111111'})}});assert.equal(mismatch.status,'failed');
  const stale=await f.run('set_qq_avatar',{title:a.title},'stale',{onebot:{call:async()=>{f.store.set('context_cutoff',1000);return {user_id:QQ.botId};}}});assert.equal(stale.status,'failed');assert.match((stale.output as any).error,/状态已变化/);
  f.store.set('context_cutoff',0);const rest=commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'休息'},'sleep','night',AT);f.setNow(rest.asleepAt!+35*60000);
  const asleep=await f.run('set_qq_avatar',{title:a.title},'sleep-avatar',{onebot});assert.equal(asleep.status,'failed');assert.equal(calls.filter(a=>a==='set_qq_avatar').length,1);
});
test('ambiguous avatar result and crash recovery never repeat the external operation',async t=>{
  const f=await fixture(t),a=f.knownPhoto();f.store.set('config',{...f.store.config,paused:false});let writes=0;
  const onebot={call:async(action:string)=>{if(action==='get_login_info')return {user_id:QQ.botId};writes++;throw new OneBotError(false,'未确认');}};
  const r=await f.run('set_qq_avatar',{title:a.title},'uncertain',{onebot});assert.equal(r.status,'unknown');
  assert.deepEqual(await f.run('set_qq_avatar',{title:a.title},'uncertain',{onebot}),r);assert.equal(writes,1);
  f.store.set('qq_avatar_action:crashed',{status:'sending'});assert.equal((await f.run('set_qq_avatar',{title:a.title},'crashed',{onebot})).status,'unknown');
  assert.equal((await f.run('set_qq_avatar',{title:a.title},'recovered',{onebot,recovering:true})).status,'unknown');assert.equal(writes,1);
  assert.equal(f.store.get('qq_avatar_current'),undefined);
  await assert.rejects(prepareAvatar(Buffer.from('GIF89a fake image')));
});
test('sleeping crash recovery retains an uncertain avatar action instead of falsely labelling it failed',async t=>{
  const f=await fixture(t);f.action('sleep-recovery','set_qq_avatar',{title:'自己的照片'});
  f.store.db.prepare("UPDATE actions SET status='unknown' WHERE id='sleep-recovery'").run();
  f.store.set('qq_avatar_action:sleep-recovery',{status:'sending'});
  const rest=commitRestAction(f.store,{kind:'rest',action:'sleep',durationMinutes:480,reason:'休息'},'sleep','night',AT);
  const at=rest.asleepAt!+35*60000;f.setNow(at);await f.kernel.processAction(f.store,at);
  assert.equal(f.store.db.prepare("SELECT status FROM actions WHERE id='sleep-recovery'").get()!.status,'unknown');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM events WHERE dedup='tool:sleep-recovery'").get()!.n,0);
});
test('successful null OneBot data is accepted only for avatar and media output contains no private identifiers',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});globalThis.fetch=async()=>Response.json({status:'ok',retcode:0,data:null});
  const bot=new HttpOneBot({version:1,id:'test',instanceId:'friend',botId:QQ.botId,peerId:QQ.peerId,baseUrl:'http://127.0.0.1:3000',pollMs:2000},{});
  assert.deepEqual(await bot.call('set_qq_avatar',{file:'base64://fixture'}),{});await assert.rejects(bot.call('get_login_info',{}),/无效/);
  const f=await fixture(t),r=await f.run('search_stickers',{query:'困了'},'private-action-id');
  assert.doesNotMatch(JSON.stringify(r.output),new RegExp(`${f.item.sha256}|private-action-id|${f.root}`));
});

test('an explicit avatar choice made during review invalidates the older review and cannot be overwritten', async t=>{
  const f=await fixture(t), photo=f.knownPhoto();
  f.store.set('config',{...f.store.config,paused:false});
  const reviewed=captureQqAvatarReview(f.store), writes:string[]=[];
  const onebot={call:async(action:string)=>{if(action==='get_login_info')return {user_id:QQ.botId};writes.push('explicit');return {};}};
  const intentional=f.run('set_qq_avatar',{title:photo.title},'explicit-during-review',{onebot});
  const auto=withReviewedQqAvatarWrite(f.store,reviewed,async()=>{writes.push('review');});
  await assert.rejects(auto,QqAvatarSuperseded);
  assert.equal((await intentional).status,'succeeded');
  assert.deepEqual(writes,['explicit']);
  assert.equal(captureQqAvatarReview(f.store).manualChoice,true);
  f.store.set('qq_avatar_current',null);
  f.store.set('qq_avatar_action:explicit-during-review',{status:'sending'});
  assert.equal(captureQqAvatarReview(f.store).manualChoice,true);
});

test('a later explicit avatar choice waits for a dispatched review and records its own platform result', async t=>{
  const f=await fixture(t), photo=f.knownPhoto();
  f.store.set('config',{...f.store.config,paused:false});
  let opened!:()=>void, finish!:()=>void;
  const started=new Promise<void>(res=>{opened=res;}), release=new Promise<void>(res=>{finish=res;});
  const order:string[]=[];
  const auto=withReviewedQqAvatarWrite(f.store,captureQqAvatarReview(f.store),async()=>{
    order.push('review-start');opened();await release;order.push('review-end');
  });
  await started;
  const onebot={call:async(action:string)=>{if(action==='get_login_info')return {user_id:QQ.botId};order.push('explicit');throw new OneBotError(true,'QQ 拒绝');}};
  const intentional=f.run('set_qq_avatar',{title:photo.title},'later-explicit-choice',{onebot});
  assert.deepEqual(order,['review-start']);
  finish();await auto;
  assert.equal((await intentional).status,'failed');
  assert.deepEqual(order,['review-start','review-end','explicit']);
});

test('QQ avatar rejects an explicit nested failure even when OneBot accepted the request',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const bot=new HttpOneBot({version:1,id:'test',instanceId:'friend',botId:QQ.botId,peerId:QQ.peerId,baseUrl:'http://127.0.0.1:3000',pollMs:2000},{});
  globalThis.fetch=async()=>Response.json({status:'ok',retcode:0,data:{result:1004022}});
  await assert.rejects(bot.call('set_qq_avatar',{file:'base64://fixture'}),e=>e instanceof OneBotError&&e.definite);
  globalThis.fetch=async()=>Response.json({status:'ok',retcode:0,data:{result:'unrecognized'}});
  await assert.rejects(bot.call('set_qq_avatar',{file:'base64://fixture'}),e=>e instanceof OneBotError&&!e.definite);
});
