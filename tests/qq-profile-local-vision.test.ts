import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {describeLocalQqProfilePictures,describeLocalCreatedAvatar} from '../src/qq-profile-local-vision.ts';

test('local account review describes a distinct central graphic, without clearing a crop or assigning a subject from a flat color', {skip:process.platform!=='darwin'},async()=>{
  const base=()=>sharp({create:{width:120,height:120,channels:3,background:'white'}});
  const square=await sharp({create:{width:60,height:60,channels:3,background:'#0949d9'}}).png().toBuffer();
  const icon=await base().composite([{input:square,top:30,left:30}]).png().toBuffer();
  const blank=await base().png().toBuffer();
  const pictures=await describeLocalQqProfilePictures(icon,blank,new AbortController().signal);
  assert.match(pictures.current??'',/四周大多是白色/);
  assert.match(pictures.current??'',/中央有明显的蓝色色块/);
  assert.equal(pictures.candidate,null);
  assert.equal('details' in pictures,false);
});

test('local review honors cancellation and rejects missing or invalid images',async()=>{
  const stop=new AbortController();stop.abort();
  await assert.rejects(describeLocalQqProfilePictures(null,null,stop.signal),{name:'AbortError'});
  const pictures=await describeLocalQqProfilePictures(Buffer.from('broken'),null,new AbortController().signal);
  assert.deepEqual(pictures,{current:null,candidate:null});
  await assert.rejects(describeLocalCreatedAvatar(Buffer.from('ignored'),stop.signal),{name:'AbortError'});
  assert.deepEqual(await describeLocalCreatedAvatar(Buffer.from('broken'),new AbortController().signal),{description:null});
});

// The macOS Vision services run outside a restricted CLI sandbox. Run this
// integration check with SSAI_VERIFY_APPLE_VISION=1 on a native Mac runtime.
test('a newly generated image requires local text/face clearance and measurable evidence', {
  skip:process.platform!=='darwin'||process.env.SSAI_VERIFY_APPLE_VISION!=='1',
},async()=>{
  const render=async(inner:string)=>sharp(Buffer.from('<svg width="440" height="440" xmlns="http://www.w3.org/2000/svg"><rect width="440" height="440" fill="#ece9cc"/><rect x="220" width="220" height="440" fill="#143dae"/>'+inner+'</svg>')).png().toBuffer();
  const clean=await describeLocalCreatedAvatar(await render(''),new AbortController().signal);
  assert.match(clean.description??'',/左侧较亮，右侧较暗/);
  const lettering='<text x="20" y="120" font-family="Helvetica" font-size="42">HELLO WORLD</text>';
  assert.equal((await describeLocalCreatedAvatar(await render(lettering),new AbortController().signal)).description,null);
});
