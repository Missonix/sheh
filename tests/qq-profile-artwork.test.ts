import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import sharp from 'sharp';
import {Store} from '../src/store.ts';
import {obtainQqProfileArtwork} from '../src/qq-profile-artwork.ts';

const env={SSAI_IMAGE_MODEL_ID:'qwen-image-3.0',SSAI_IMAGE_MODEL_BASE_URL:'https://dashscope.aliyuncs.com/compatible-mode/v1',SSAI_IMAGE_MODEL_API_KEY_ENV:'IMAGE_KEY',IMAGE_KEY:'local-fixture'};
const url='https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/a.png?Expires=123&Signature=fixture';
const input={round:2,direction:'斜落在蓝色窗台上的一片光'};

test('public avatar art sends only its visual idea once and keeps the exact square for a restarted role',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'role-avatar-art-'));
  let store=new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.set('persona',{name:'PRIVATE_ROLE',personality:['PRIVATE_TRAIT']});
  const png=await sharp({create:{width:256,height:256,channels:3,background:'blue'}}).png().toBuffer();
  let posts=0,downloads=0;
  const fetcher:typeof fetch=async (r,i)=>{
    if(String(r)===url){
      assert.equal(i?.method,'GET');assert.equal(new Headers(i?.headers).has('Authorization'),false);
      downloads++;return new Response(new Uint8Array(png));
    }
    posts++;
    assert.equal(String(r),env.SSAI_IMAGE_MODEL_BASE_URL+'/images/generations');
    const body=JSON.parse(String(i?.body));assert.equal(body.n,1);assert.equal(body.size,'1536x1536');
    assert.match(body.prompt,/斜落在蓝色窗台上的一片光/);
    assert.doesNotMatch(JSON.stringify(body),/PRIVATE|data:image|image_url|reference/);assert.equal(body.image,undefined);
    return Response.json({data:[{url}]});
  };
  const run=()=>obtainQqProfileArtwork(store,dir,input,new AbortController().signal,{env,fetcher});
  const [a,b]=await Promise.all([run(),run()]);
  assert.equal(a.status,'ready');assert.equal(b.status,'unknown');if(a.status!=='ready')assert.fail();
  assert.equal(a.image.title,'按自己想法画的头像');assert.equal((await sharp(a.image.bytes).metadata()).width,640);
  store.close();store=new Store(dir);
  const c=await run();assert.equal(c.status,'ready');if(c.status==='ready')assert.deepEqual(c.image.bytes,a.image.bytes);
  const other=await obtainQqProfileArtwork(store,dir,{...input,direction:'另一张'},new AbortController().signal,{env,fetcher});
  assert.equal(other.status,'unavailable');assert.deepEqual([posts,downloads],[1,1]);
});

test('a stopped review never dispatches and an interrupted paid generation cannot be repeated',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'role-avatar-art-'));const store=new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  let calls=0;const fetcher:typeof fetch=async()=>{calls++;throw new Error('network interrupted');};
  await assert.rejects(obtainQqProfileArtwork(store,dir,input,new AbortController().signal,{env,fetcher,beforeDispatch:()=>{throw Error('paused');}}));
  assert.equal(calls,0);
  for(let i=0;i<2;i++){
    const result=await obtainQqProfileArtwork(store,dir,input,new AbortController().signal,{env,fetcher});
    assert.equal(result.status,'unknown');
  }
  assert.equal(calls,1);
});
