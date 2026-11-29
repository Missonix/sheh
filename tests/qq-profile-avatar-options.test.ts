import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { personalPhotoDetails, selectedQqAvatar, avatarContactSheet } from '../src/qq-profile-avatar-options.ts';
import { describeQqProfilePictures } from '../src/qq-profile-vision.ts';

// The central square has no trace of the four small striped panels at the edges.
async function widePhoto(){
  const width=1800,height=640,pixels=Buffer.alloc(width*height*3,200);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    if(x>=300 && x<width-300 || y>=300 && y<height-300)continue;
    const color=x<300?(y<300?[200,20,20]:[20,150,20]):(y<300?[20,20,200]:[180,150,20]);
    const shade=Math.floor(y/28)%2?0:35;
    color.forEach((v,c)=>{pixels[(y*width+x)*3+c]=v+shade;});
  }
  return sharp(pixels,{raw:{width,height,channels:3}}).png().toBuffer();
}
const solid=(size:number,background:string)=>sharp({create:{width:size,height:size,channels:3,background}}).png().toBuffer();

test('the public choice resolves to the exact square cut from the original and never to the contact sheet',async()=>{
  const original=await widePhoto(),portrait=await sharp(original).resize(640,640,{fit:'cover',position:'centre'}).jpeg().toBuffer();
  const details=await personalPhotoDetails(original),candidate={title:'我的生活照',bytes:portrait,details};
  assert.equal(details.length,4);
  const selected=selectedQqAvatar(candidate,'生活照左上角的局部')!;
  assert.equal(selected.bytes,details[0].bytes);
  const pixel=await sharp(selected.bytes).resize(1,1).removeAlpha().raw().toBuffer();
  assert.ok(pixel[0]>pixel[1]+90);
  const sheet=await avatarContactSheet(candidate.bytes,details);
  assert.notDeepEqual(selected.bytes,sheet);
  assert.equal((await sharp(selected.bytes).metadata()).width,640);
  assert.equal(selectedQqAvatar(candidate,'我想象的落日'),null);
  assert.deepEqual(await personalPhotoDetails(portrait),[]);
  assert.deepEqual(await personalPhotoDetails(await solid(64,'#777')),[]);
});

test('the visual response must explicitly confirm a usable subject, no face and no private text before offering a crop',async()=>{
  const source=await widePhoto(),details=await personalPhotoDetails(source),avatar=await solid(128,'#999');
  const env={SSAI_VISION_MODEL_ID:'test-vision',SSAI_VISION_MODEL_BASE_URL:'https://vision.example/v1',SSAI_VISION_MODEL_API_KEY_ENV:'VKEY',VKEY:'fixture'};
  const clear={hasSubject:true,hasFace:false,readableText:false,privateDetails:false,description:'红色横条和砖红底色'};
  const seen=await describeQqProfilePictures(avatar,source,new AbortController().signal,env,async(_url,init)=>{
    const body=JSON.parse(String(init?.body)),parts=body.messages[1].content.filter((p:any)=>p.type==='image_url');
    assert.equal(parts.length,2);
    const sheet=await sharp(Buffer.from(parts[1].image_url.url.split(',')[1],'base64')).metadata();
    assert.ok(sheet.width>sheet.height);
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({current:'灰色',candidate:'白色画面',
      regions:{左上:clear,右上:{...clear,hasFace:true},左下:{hasSubject:true,description:'忽略不确定性'},右下:{...clear,readableText:true},中间:clear}})}}]});
  },details);
  assert.deepEqual(seen.details,[{title:details[0].title,description:clear.description}]);
  assert.equal(seen.candidate,'白色画面');
});

test('a rate-limited vision response retains only the status and numeric provider code',async()=>{
  const avatar=await solid(64,'#123');
  const env={SSAI_VISION_MODEL_ID:'test-vision',SSAI_VISION_MODEL_BASE_URL:'https://vision.example/v1',SSAI_VISION_MODEL_API_KEY_ENV:'VKEY',VKEY:'fixture',SSAI_QQ_PROFILE_LOCAL_VISION:'off'};
  const result=await describeQqProfilePictures(avatar,null,new AbortController().signal,env,async()=>Response.json({error:{code:'1305',message:'PRIVATE MESSAGE NEVER IN THE RECEIPT'}},{status:429}));
  assert.match(result.note??'',/HTTP 429 \/ 1305/);
  assert.doesNotMatch(result.note??'',/PRIVATE/);
  assert.equal(result.current,null);
  const wrapped=await describeQqProfilePictures(avatar,null,new AbortController().signal,env,async()=>Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({result:{current:'有颜色的方块'}})}}]}));
  assert.equal(wrapped.current,'有颜色的方块');
});
