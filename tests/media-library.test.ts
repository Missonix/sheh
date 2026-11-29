import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,symlinkSync,mkdirSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MediaLibrary} from '../src/media-library.ts';
import {DatabaseSync} from 'node:sqlite';
const png=Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
function fixture(t:Parameters<Parameters<typeof test>[1]>[0]){const root=mkdtempSync(join(tmpdir(),'ssai-library-'));const lib=new MediaLibrary(root);t.after(()=>{lib.close();rmSync(root,{recursive:true,force:true});});return {root,lib};}
test('captured bytes cannot become role-visible until a source message is actually read',t=>{
  const {lib}=fixture(t),asset=lib.capture(png,{kind:'sticker',title:'困困猫',description:'抱着枕头的小猫',tags:['睡觉'],sourceKey:'qq:source',capturedAt:10});
  const read=new Set<string>(),visibility={canRead:(id:string)=>read.has(id)};
  assert.deepEqual(lib.list(visibility),[]);assert.throws(()=>lib.read(asset.id,visibility),/尚未实际看到/);assert.throws(()=>lib.favorite(asset.id,true,visibility));
  assert.equal(lib.capturedFor(asset.id,'qq:source'),true);assert.equal(lib.capturedFor(asset.id,'qq:wrong'),false);
  lib.bindSource(asset.id,'event-one');lib.bindSource(asset.id,'event-one');assert.equal(lib.search('枕头',visibility).length,0);
  read.add('event-one');assert.deepEqual(lib.search('睡觉',visibility).map(a=>a.title),['困困猫']);assert.equal(lib.resolveByTitle('困困猫',visibility).id,asset.id);
  assert.equal(lib.favorite(asset.id,true,visibility).favorite,true);assert.equal(lib.list({...visibility,favoritesOnly:true}).length,1);assert.deepEqual(lib.readBytes(asset.id),png);
  read.clear();assert.deepEqual(lib.list({...visibility,favoritesOnly:true}),[]);
});
test('identical bytes deduplicate within an instance and retain favorite/title; another instance cannot read them',t=>{
  const {root,lib}=fixture(t),a=lib.capture(png,{kind:'image',sourceKey:'first'});lib.bindSource(a.id,'known');lib.favorite(a.id,true,{canRead:()=>true});
  const again=lib.capture(png,{kind:'sticker',description:'小猫',sourceKey:'second'});assert.equal(again.id,a.id);assert.equal(again.title,a.title);assert.equal(again.favorite,true);assert.equal(again.understood,true);assert.equal(lib.capturedFor(a.id,'second'),true);
  const secondRoot=join(root,'separate');mkdirSync(secondRoot);const second=new MediaLibrary(secondRoot);try{assert.equal(second.get(a.id),undefined);assert.throws(()=>second.readBytes(a.id),/不存在/);}finally{second.close();}
});
test('GIFs remain original bytes without invented semantic understanding, names are usable and unique',t=>{
  const {lib}=fixture(t),a=lib.capture(Buffer.from('GIF89a\x01\x02\x03'),{kind:'sticker'}),b=lib.capture(png,{kind:'image'});
  assert.equal(a.mime,'image/gif');assert.equal(a.understood,false);assert.equal(a.description,'');assert.notEqual(a.title,b.title);assert.match(a.title,/表情包/);assert.match(b.title,/图片/);
  assert.deepEqual(lib.readBytes(a.id),Buffer.from('GIF89a\x01\x02\x03'));
  assert.throws(()=>lib.capture(Buffer.concat([png,Buffer.from('a')]),{kind:'image',title:a.title}),/名称已存在/);
});
test('reject oversize, unsupported formats, path escape, corruption and symlink assets before a send',t=>{
  const {root,lib}=fixture(t);assert.throws(()=>lib.capture(Buffer.alloc(10*1024*1024+1),{kind:'image'}),/10 MiB/);assert.throws(()=>lib.capture(Buffer.from('<html>bad'),{kind:'image'}),/格式/);assert.throws(()=>lib.get('../secret'),/ID/);
  const a=lib.capture(png,{kind:'image'}),path=join(lib.root,'assets',a.id);writeFileSync(path,Buffer.from('different!!'));assert.throws(()=>lib.readBytes(a.id),/校验失败/);
  unlinkSync(path);const outside=join(root,'outside');writeFileSync(outside,png);symlinkSync(outside,path);assert.throws(()=>lib.readBytes(a.id),/无效/);
});

test('an unread repeat image cannot upgrade an older known capture, including tags and favorite results',t=>{
  const {lib}=fixture(t),old=lib.capture(png,{kind:'image',sourceKey:'old',capturedAt:1});lib.bindSource(old.id,'read-old','old');
  const visibility={canRead:(event:string)=>event==='read-old'};
  const fresh=lib.capture(png,{kind:'image',sourceKey:'new',description:'黄色的花',tags:['黄色'],capturedAt:2});lib.bindSource(fresh.id,'unread-new','new');
  assert.equal(lib.getForCapture(old.id,'old')?.description,'');assert.equal(lib.getForCapture(old.id,'new')?.description,'黄色的花');
  assert.equal(lib.read(old.id,visibility).description,'');assert.equal(lib.resolveByTitle(old.title,visibility).understood,false);assert.deepEqual(lib.search('黄色',visibility),[]);assert.equal(lib.favorite(old.id,true,visibility).description,'');
  assert.equal(lib.search('黄色',{canRead:()=>true})[0].description,'黄色的花');
  assert.throws(()=>lib.bindSource(old.id,'ambiguous'),/多个捕获/);assert.throws(()=>lib.bindSource(old.id,'read-old','new'),/不同捕获/);
});
test('a bound capture stays immutable on retry, but inference may finish before first binding',t=>{
  const {lib}=fixture(t),first=lib.capture(png,{kind:'image',sourceKey:'known'});lib.bindSource(first.id,'known-event','known');
  assert.equal(lib.capture(png,{kind:'image',sourceKey:'known',description:'不能改写的内容'}).description,'');
  lib.capture(png,{kind:'image',sourceKey:'pending'});const completed=lib.capture(png,{kind:'image',sourceKey:'pending',description:'一只猫'});assert.equal(completed.description,'一只猫');
  assert.equal(lib.read(first.id,{canRead:()=>true}).description,'');lib.bindSource(first.id,'pending-event','pending');assert.equal(lib.read(first.id,{canRead:()=>true}).description,'一只猫');
});

test('legacy shared captions without acquisition provenance remain audit-only after migration and retry',t=>{
  const root=mkdtempSync(join(tmpdir(),'ssai-library-legacy-')),dir=join(root,'media-library');mkdirSync(dir);const db=new DatabaseSync(join(dir,'library.sqlite')),id='a'.repeat(64);
  db.exec(`CREATE TABLE media_assets(id TEXT PRIMARY KEY,kind TEXT NOT NULL,mime TEXT NOT NULL,bytes INTEGER NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL,tags TEXT NOT NULL,favorite INTEGER NOT NULL DEFAULT 0,captured_at INTEGER NOT NULL,understood INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE media_sources(asset_id TEXT NOT NULL,event_id TEXT NOT NULL,PRIMARY KEY(asset_id,event_id));
    CREATE TABLE media_captures(asset_id TEXT NOT NULL,source_key TEXT NOT NULL,PRIMARY KEY(asset_id,source_key));`);
  db.prepare('INSERT INTO media_assets VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,'image','image/png',10,'旧图片','来源不明的后续理解','["后续"]',0,1,1);db.prepare('INSERT INTO media_sources VALUES(?,?)').run(id,'known-event');db.prepare('INSERT INTO media_captures VALUES(?,?)').run(id,'old-key');db.close();
  const lib=new MediaLibrary(root);t.after(()=>{lib.close();rmSync(root,{recursive:true,force:true});});
  assert.equal(lib.get(id)?.description,'来源不明的后续理解');assert.equal(lib.read(id,{canRead:()=>true}).description,'');assert.deepEqual(lib.search('后续',{canRead:()=>true}),[]);
  lib.bindSource(id,'known-event','old-key');assert.equal(lib.read(id,{canRead:()=>true}).understood,false);
});
