import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { imageMime } from './media-library.ts';

/** Public metadata only. Images are fetched on demand, never the full collection. */
export const STICKER_SOURCE={
  name:'公开表情精选',repository:'https://github.com/9Ashwin/sticker-ext',
  revision:'b655381bc075e2591cf32b2a64c034894d3621bf',
  manifestHash:'7583486f4729acab6a1f6b605c0fac8945314b568c5782988c4f27b13c4efaac',
};
const BASE=`https://raw.githubusercontent.com/9Ashwin/sticker-ext/${STICKER_SOURCE.revision}/`;
export interface StickerItem {md5:string;sha256:string;filename:string;format:string;size:number;caption:string}
export type StickerFetch=(url:string,maxBytes:number)=>Promise<Buffer>;
export const fetchStickerBytes:StickerFetch=async(url,maxBytes)=>{
  if(!url.startsWith(BASE))throw new Error('表情来源地址无效');
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok||!response.body)throw new Error('暂时无法读取表情素材');
  if(Number(response.headers.get('content-length'))>maxBytes){await response.body.cancel();throw new Error('表情素材超过大小限制');}
  const chunks:Uint8Array[]=[];let size=0;const reader=response.body.getReader();
  try{for(;;){const r=await reader.read();if(r.done)break;size+=r.value.length;if(size>maxBytes)throw new Error('表情素材超过大小限制');chunks.push(r.value);}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  return Buffer.concat(chunks);
};
export function parseStickerManifest(bytes:Buffer,expectedHash=STICKER_SOURCE.manifestHash):StickerItem[]{
  if(bytes.length>1024*1024||createHash('sha256').update(bytes).digest('hex')!==expectedHash)throw new Error('表情目录校验失败');
  const value=JSON.parse(bytes.toString('utf8'));
  if(value.schema_version!==1||!Array.isArray(value.items)||value.items.length>500)throw new Error('表情目录格式无效');
  const seen=new Set<string>();
  return value.items.map((item:any)=>{
    if(!/^[a-f0-9]{32}$/.test(item.md5)||!/^[a-f0-9]{64}$/.test(item.sha256)||!['gif','png','jpg','webp'].includes(item.format)
      ||item.filename!==`emoticons/${item.md5}.${item.format}`||!Number.isSafeInteger(item.size)||item.size<8||item.size>10*1024*1024
      ||typeof item.caption!=='string'||!item.caption.trim()||item.caption.length>2000||seen.has(item.sha256))throw new Error('表情目录条目无效');
    seen.add(item.sha256);return {md5:item.md5,sha256:item.sha256,filename:item.filename,format:item.format,size:item.size,caption:item.caption};
  });
}
export function rankStickers(items:StickerItem[],query:string,limit=5):StickerItem[]{
  const q=query.normalize('NFKC').toLocaleLowerCase().trim();
  if(!q)return items.slice(0,limit);
  const segments=[...new Intl.Segmenter('zh',{granularity:'word'}).segment(q)].filter(s=>s.isWordLike&&s.segment.length>1).map(s=>s.segment);
  const terms=[...new Set([q,...segments])];
  return items.map((item,index)=>{
    const caption=item.caption.normalize('NFKC').toLocaleLowerCase();
    const score=terms.reduce((sum,term)=>sum+(caption.includes(term)?term===q?20:term.length:0),0);
    return {item,index,score};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.index-b.index).slice(0,limit).map(r=>r.item);
}
export class StickerCatalog {
  constructor(privateRoot:string,fetcher:StickerFetch=fetchStickerBytes){this.root=join(privateRoot,'sticker-catalog');this.fetcher=fetcher;}
  private root:string;private fetcher:StickerFetch;
  async search(query:string,limit=5):Promise<StickerItem[]>{
    if(existsSync(this.root)&&lstatSync(this.root).isSymbolicLink())throw new Error('表情缓存目录无效');
    mkdirSync(this.root,{recursive:true,mode:0o700});
    const path=join(this.root,`${STICKER_SOURCE.revision}.json`);let bytes:Buffer;
    if(existsSync(path)){
      const st=lstatSync(path);if(st.isSymbolicLink()||!st.isFile()||st.size>1024*1024)throw new Error('表情缓存无效');
      bytes=readFileSync(path);
    }else{
      bytes=await this.fetcher(BASE+'packs/curated.json',1024*1024);parseStickerManifest(bytes);
      const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,bytes,{mode:0o600,flag:'wx'});renameSync(temp,path);
    }
    return rankStickers(parseStickerManifest(bytes),query,limit);
  }
  async image(item:StickerItem):Promise<Buffer>{
    if(item.filename!==`emoticons/${item.md5}.${item.format}`||!/^[a-f0-9]{32}$/.test(item.md5)||!['gif','png','jpg','webp'].includes(item.format))throw new Error('表情地址无效');
    const bytes=await this.fetcher(BASE+item.filename,10*1024*1024);
    const expectedMime={png:'image/png',jpg:'image/jpeg',webp:'image/webp',gif:'image/gif'}[item.format];
    if(bytes.length!==item.size||createHash('sha256').update(bytes).digest('hex')!==item.sha256
      ||createHash('md5').update(bytes).digest('hex')!==item.md5||imageMime(bytes)!==expectedMime)throw new Error('表情图片校验失败');
    return bytes;
  }
}
