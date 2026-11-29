import sharp, {type OverlayOptions} from 'sharp';

export interface QqAvatarImage {title:string;bytes:Buffer}
export interface QqAvatarCandidate extends QqAvatarImage {details?:QqAvatarImage[]}
const corners=['左上','右上','左下','右下'] as const;

/** Extract real areas of the role's published photo before making a square portrait.
 * These are possibilities only; the visual review decides which areas are fit to offer. */
export async function personalPhotoDetails(original:Buffer):Promise<QqAvatarImage[]> {
  const photo=sharp(original,{limitInputPixels:40_000_000});
  const info=await photo.metadata();
  if((info.pages??1)>1)return [];
  const normalized=await photo.rotate().resize(1440,1440,{fit:'inside',withoutEnlargement:true}).removeAlpha().png().toBuffer({resolveWithObject:true});
  const {width,height}=normalized.info;
  const side=Math.floor(Math.min(width,height)*0.47);
  if(side<160)return [];
  const accepted:{image:QqAvatarImage;sample:Buffer}[]=[];
  for(const [i,position] of corners.entries()){
    const left=i%2?width-side:0, top=i>=2?height-side:0;
    const tile=sharp(normalized.data).extract({left,top,width:side,height:side});
    const sample=await tile.clone().resize(12,12).toColourspace('srgb').raw().toBuffer();
    const lows=[255,255,255],highs=[0,0,0];
    for(const [index,value] of sample.entries()){
      const c=index%3;lows[c]=Math.min(lows[c]!,value);highs[c]=Math.max(highs[c]!,value);
    }
    if(highs.every((peak,c)=>peak-lows[c]!<16))continue;
    if(accepted.some(item=>averagePixelDifference(item.sample,sample)<8))continue;
    const bytes=await tile.resize(640,640).jpeg({quality:90}).toBuffer();
    accepted.push({image:{title:`生活照${position}角的局部`,bytes},sample});
  }
  return accepted.map(item=>item.image);
}

function averagePixelDifference(a:Buffer,b:Buffer):number{
  let distance=0;
  for(let i=0;i<a.length;i++)distance+=Math.abs(a[i]!-b[i]!);
  return distance/a.length;
}

/** The first half holds the current portrait candidate; the right half shows
 * up to four named regions. Uploaded candidates remain the individual images. */
export async function avatarContactSheet(portrait:Buffer,details:readonly QqAvatarImage[]):Promise<Buffer> {
  const tile=320,gap=8,half=tile*2+gap;
  const preview=(bytes:Buffer,size:number)=>sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize(size,size).jpeg().toBuffer();
  const images:OverlayOptions[]=[{input:await preview(portrait,half),left:0,top:0}];
  for(const [i,detail] of details.slice(0,4).entries()){
    images.push({input:await preview(detail.bytes,tile),left:half+gap+(i%2)*(tile+gap),top:Math.floor(i/2)*(tile+gap)});
  }
  return sharp({create:{width:half*2+gap,height:half,channels:3,background:'#777'}}).composite(images).jpeg({quality:88}).toBuffer();
}

export function selectedQqAvatar(candidate:QqAvatarCandidate|null,title:string):QqAvatarImage|null{
  if(!candidate)return null;
  return [candidate,...(candidate.details??[])].find(photo=>photo.title===title)??null;
}
