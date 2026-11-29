import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {chmodSync,existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
export interface MediaAsset {
  id:string;kind:'image'|'sticker';mime:string;bytes:number;title:string;description:string;
  tags:string[];favorite:boolean;capturedAt:number;understood:boolean;
}
export interface MediaCapture {kind:'image'|'sticker';title?:string;description?:string;tags?:string[];sourceKey?:string;capturedAt?:number}
export interface MediaVisibility {canRead:(eventId:string)=>boolean;favoritesOnly?:boolean;limit?:number}
function clean(value:unknown,label:string,max:number,empty=false):string{
  if(typeof value!=='string'||(!empty&&!value.trim())||value.length>max||/[\x00-\x08\x0b-\x1f\x7f]/.test(value))throw new Error(`${label}无效`);return value.trim();
}
function safeDir(dir:string):void {if(existsSync(dir)&&lstatSync(dir).isSymbolicLink())throw new Error('媒体库目录不能是符号链接');mkdirSync(dir,{recursive:true,mode:0o700});if(!lstatSync(dir).isDirectory())throw new Error('媒体库路径无效');}
export function imageMime(bytes:Buffer):string|undefined{
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
  if(['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6)))return 'image/gif';
  if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp';
  return undefined;
}
function assetId(id:unknown):string{if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))throw new Error('媒体 ID 无效');return id;}
function fromRow(row:Record<string,unknown>):MediaAsset{return {id:String(row.id),kind:row.kind as MediaAsset['kind'],mime:String(row.mime),bytes:Number(row.bytes),title:String(row.title),description:String(row.description),tags:JSON.parse(String(row.tags)),favorite:Boolean(row.favorite),capturedAt:Number(row.captured_at),understood:Boolean(row.understood)};}
/** Per-instance assets. Role-facing reads always require an actual known source. */
export class MediaLibrary {
  readonly root:string;readonly db:DatabaseSync;
  constructor(instanceRoot:string){
    const base=resolve(instanceRoot);if(!existsSync(base)||lstatSync(base).isSymbolicLink()||!lstatSync(base).isDirectory())throw new Error('角色实例目录不存在或无效');
    this.root=join(base,'media-library');safeDir(this.root);safeDir(join(this.root,'assets'));
    const file=join(this.root,'library.sqlite');if(existsSync(file)&&lstatSync(file).isSymbolicLink())throw new Error('媒体数据库无效');
    this.db=new DatabaseSync(file);chmodSync(file,0o600);this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS media_assets(id TEXT PRIMARY KEY,kind TEXT NOT NULL,mime TEXT NOT NULL,bytes INTEGER NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL,tags TEXT NOT NULL,favorite INTEGER NOT NULL DEFAULT 0,captured_at INTEGER NOT NULL,understood INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS media_sources(asset_id TEXT NOT NULL REFERENCES media_assets(id),event_id TEXT NOT NULL,PRIMARY KEY(asset_id,event_id));
      CREATE TABLE IF NOT EXISTS media_captures(asset_id TEXT NOT NULL REFERENCES media_assets(id),source_key TEXT NOT NULL,PRIMARY KEY(asset_id,source_key));`);
    this.db.exec('BEGIN IMMEDIATE');try{
      for(const [table,columns] of Object.entries({media_sources:{source_key:'TEXT'},media_captures:{description:"TEXT NOT NULL DEFAULT ''",tags:"TEXT NOT NULL DEFAULT '[]'",understood:'INTEGER NOT NULL DEFAULT 0',captured_at:'INTEGER NOT NULL DEFAULT 0'}})){
        const existing=this.db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[];
        for(const [column,spec] of Object.entries(columns))if(!existing.some(c=>c.name===column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${spec}`);
      }
      // Old shared captions have no reliable acquisition source. Keep them for audit only;
      // do not assign them to every historic message and thereby invent perception.
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  close():void{this.db.close();}
  capture(bytes:Buffer,options:MediaCapture):MediaAsset{
    if(!Buffer.isBuffer(bytes)||bytes.length<8||bytes.length>10*1024*1024)throw new Error('图片必须为 10 MiB 以内的有效文件');
    const mime=imageMime(bytes);if(!mime)throw new Error('图片格式尚不支持');
    if(!['image','sticker'].includes(options.kind))throw new Error('媒体种类无效');
    const capturedAt=options.capturedAt??Date.now();if(!Number.isSafeInteger(capturedAt)||capturedAt<0)throw new Error('媒体时间无效');
    const description=clean(options.description??'','图片描述',4000,true),tags=options.tags??[];
    if(!Array.isArray(tags)||tags.length>16)throw new Error('媒体标签无效');const labels=[...new Set(tags.map(t=>clean(t,'媒体标签',80)))];
    if(options.sourceKey!==undefined)clean(options.sourceKey,'媒体来源',160);
    const id=createHash('sha256').update(bytes).digest('hex'),sourceKey=options.sourceKey??`local:${id}`;
    const suppliedTitle=options.title?clean(options.title,'媒体名称',160):undefined;
    const file=join(this.root,'assets',id);if(existsSync(file)){this.verifyBytes(file,id,bytes.length);}
    else try{writeFileSync(file,bytes,{mode:0o600,flag:'wx'});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;this.verifyBytes(file,id,bytes.length);}
    this.db.exec('BEGIN IMMEDIATE');try{
      const old=this.get(id);let n=Number((this.db.prepare('SELECT COALESCE(max(rowid),0) n FROM media_assets').get() as {n:number}).n)+1;
      let title=old?.title??suppliedTitle??`收到的第 ${n} ${options.kind==='sticker'?'个表情包':'张图片'}`;
      if(!old){while(this.db.prepare('SELECT 1 FROM media_assets WHERE title=?').get(title)){if(suppliedTitle)throw new Error('媒体名称已存在');title=`收到的第 ${++n} ${options.kind==='sticker'?'个表情包':'张图片'}`;}}
      this.db.prepare('INSERT OR IGNORE INTO media_assets(id,kind,mime,bytes,title,description,tags,captured_at,understood) VALUES(?,?,?,?,?,?,?,?,?)').run(id,options.kind,mime,bytes.length,title,description,JSON.stringify(labels),capturedAt,description?1:0);
      this.db.prepare('INSERT OR IGNORE INTO media_captures(asset_id,source_key,description,tags,understood,captured_at) VALUES(?,?,?,?,?,?)').run(id,sourceKey,description,JSON.stringify(labels),description?1:0,capturedAt);
      // Capturing bytes precedes optional inference. It may finish this capture only
      // before the capture is bound to an event; a retry cannot rewrite known history.
      if(description)this.db.prepare(`UPDATE media_captures SET description=?,tags=?,understood=1
        WHERE asset_id=? AND source_key=? AND understood=0
        AND NOT EXISTS(SELECT 1 FROM media_sources WHERE asset_id=? AND source_key=?)`).run(description,JSON.stringify(labels),id,sourceKey,id,sourceKey);
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    return this.getForCapture(id,sourceKey)!;
  }
  get(id:string):MediaAsset|undefined {const row=this.db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId(id)) as Record<string,unknown>|undefined;return row?fromRow(row):undefined;}
  getForCapture(id:string,sourceKey:string):MediaAsset|undefined {
    const asset=this.get(id),capture=this.db.prepare('SELECT description,tags,understood,captured_at FROM media_captures WHERE asset_id=? AND source_key=?').get(assetId(id),clean(sourceKey,'媒体来源',160)) as Record<string,unknown>|undefined;
    return asset&&capture?this.projectCapture(asset,capture):undefined;
  }
  capturedFor(id:string,sourceKey:string):boolean{return !!this.db.prepare('SELECT 1 FROM media_captures WHERE asset_id=? AND source_key=?').get(assetId(id),sourceKey);}
  bindSource(id:string,eventId:string,sourceKey?:string):void{
    if(!this.get(id))throw new Error('媒体不存在');const event=clean(eventId,'媒体来源事件',160);
    const previous=this.db.prepare('SELECT source_key FROM media_sources WHERE asset_id=? AND event_id=?').get(id,event) as {source_key:string|null}|undefined;
    if(previous){if(sourceKey!==undefined&&previous.source_key!==null&&previous.source_key!==sourceKey)throw new Error('媒体来源事件已绑定不同捕获记录');return;}
    let key=sourceKey;
    if(key===undefined){const captures=this.db.prepare('SELECT source_key FROM media_captures WHERE asset_id=?').all(id) as {source_key:string}[];if(captures.length!==1)throw new Error('同一图片有多个捕获来源，必须明确来源');key=captures[0].source_key;}
    if(!this.capturedFor(id,clean(key,'媒体来源',160)))throw new Error('媒体捕获来源不存在');
    this.db.prepare('INSERT INTO media_sources(asset_id,event_id,source_key) VALUES(?,?,?)').run(id,event,key);
  }
  private projectCapture(asset:MediaAsset,capture:Record<string,unknown>):MediaAsset{
    return {...asset,description:String(capture.description??''),tags:JSON.parse(String(capture.tags??'[]')),understood:Boolean(capture.understood),capturedAt:Number(capture.captured_at)||asset.capturedAt};
  }
  private visible(asset:MediaAsset,options:MediaVisibility):MediaAsset|undefined{
    if(typeof options?.canRead!=='function')throw new Error('媒体读取必须核对来源是否已知');
    const rows=this.db.prepare(`SELECT s.event_id,c.description,c.tags,c.understood,c.captured_at FROM media_sources s
      LEFT JOIN media_captures c ON c.asset_id=s.asset_id AND c.source_key=s.source_key
      WHERE s.asset_id=? ORDER BY c.understood DESC,c.captured_at DESC,c.rowid DESC`).all(asset.id) as Record<string,unknown>[];
    const known=rows.find(r=>options.canRead(String(r.event_id)));return known?this.projectCapture(asset,known):undefined;
  }
  read(id:string,options:MediaVisibility):MediaAsset {const asset=this.get(id),known=asset?this.visible(asset,options):undefined;if(!known)throw new Error('这份图片尚未实际看到，不能读取或使用');return known;}
  list(options:MediaVisibility):MediaAsset[]{return this.search('',options);}
  search(query:string,options:MediaVisibility):MediaAsset[]{
    const q=clean(query,'检索内容',300,true).normalize('NFKC').toLocaleLowerCase(),limit=options.limit??20;
    if(!Number.isInteger(limit)||limit<1||limit>100)throw new Error('媒体检索数量无效');
    const rows=this.db.prepare(`SELECT * FROM media_assets ${options.favoritesOnly?'WHERE favorite=1':''} ORDER BY favorite DESC,captured_at DESC,id`).all() as Record<string,unknown>[];
    return rows.map(fromRow).map(a=>this.visible(a,options)).filter((a):a is MediaAsset=>Boolean(a)).filter(a=>!q||[a.title,a.description,...a.tags].join(' ').normalize('NFKC').toLocaleLowerCase().includes(q)).slice(0,limit);
  }
  resolveByTitle(title:string,options:MediaVisibility):MediaAsset {
    const q=clean(title,'媒体名称',160),rows=(this.db.prepare('SELECT * FROM media_assets WHERE title=?').all(q) as Record<string,unknown>[]).map(fromRow).map(a=>this.visible(a,options)).filter((a):a is MediaAsset=>Boolean(a));
    if(rows.length!==1)throw new Error(rows.length?'有多个同名素材，请先查找确认具体图片':'未找到实际看过的这个素材');return rows[0];
  }
  favorite(id:string,value:boolean,options:MediaVisibility):MediaAsset {this.read(id,options);if(typeof value!=='boolean')throw new Error('收藏参数无效');this.db.prepare('UPDATE media_assets SET favorite=? WHERE id=?').run(value?1:0,id);return this.read(id,options);}
  private verifyBytes(file:string,id:string,size:number):Buffer {
    const stat=lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==size||stat.size>10*1024*1024)throw new Error('媒体文件无效');
    const bytes=readFileSync(file);if(createHash('sha256').update(bytes).digest('hex')!==id)throw new Error('媒体文件校验失败');return bytes;
  }
  readBytes(id:string):Buffer {
    const asset=this.get(id);if(!asset)throw new Error('媒体不存在');return this.verifyBytes(join(this.root,'assets',asset.id),asset.id,asset.bytes);
  }
}
