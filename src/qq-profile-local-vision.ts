import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';
import {imageMime} from './media-library.ts';

const helper=fileURLToPath(new URL('../scripts/qq-profile-apple-vision.js',import.meta.url));
type VisionResult={faceCount:number;labels:string[];checkedArt?:{faces:number;text:number;person:boolean}};

async function recognize(jpeg:Buffer,signal:AbortSignal,originalArt=false):Promise<VisionResult|null> {
  if(process.platform!=='darwin')return null;
  return new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/osascript',['-l','JavaScript',helper,...(originalArt?['original-art']:[])],{
      timeout:originalArt?15000:9000,killSignal:'SIGKILL',signal,maxBuffer:8192,
    },(error,stdout)=>{
      if(signal.aborted){reject(signal.reason);return;}
      if(error){resolve(null);return;}
      try{
        const value=JSON.parse(stdout);
        const integer=(x:unknown)=>Number.isSafeInteger(x)&&Number(x)>=0;
        const checkedArt=originalArt && integer(value.facesDetected) && integer(value.textDetected) && typeof value.personDetected==='boolean'
          ?{faces:value.facesDetected,text:value.textDetected,person:value.personDetected}:undefined;
        resolve(integer(value.faceCount)&&Array.isArray(value.labels)
          ?{faceCount:value.faceCount,labels:value.labels.filter((x:unknown)=>typeof x==='string').slice(0,8),checkedArt}:null);
      }catch{resolve(null);}
    });
    // A missing/terminated local helper can close stdin before the write.
    child.stdin?.on('error',()=>{});child.stdin?.end(jpeg);
  });
}

const subjects:Record<string,string>={
  penguin:'企鹅',bird:'鸟',cat:'猫',dog:'狗',rabbit:'兔子',horse:'马',fish:'鱼',animal:'动物',
  cartoon:'卡通图案',illustration:'插画',drawing:'绘画',flower:'花',tree:'树',forest:'树林',mountain:'山',
  beach:'沙滩',waterfall:'瀑布',bicycle:'自行车',boat:'船',guitar:'吉他',musical_instrument:'乐器',
  headphones:'耳机',microphone:'麦克风',shoe:'鞋',building:'建筑',food:'食物',street:'街景',
  cityscape:'城市景观',skyscraper:'高楼',road:'道路',sky:'天空',stage:'舞台',bridge:'桥',
};

function color(r:number,g:number,b:number):string{
  const max=Math.max(r,g,b),min=Math.min(r,g,b),d=max-min;
  if(max<47)return '黑';
  if(d<24)return min>219?'白':max<100?'深灰':min>165?'浅灰':'灰';
  const h=((max===r?(g-b)/d:max===g?(b-r)/d+2:(r-g)/d+4)*60+360)%360;
  if(h<17||h>=345)return min>140?'粉':'红';
  if(h<45)return max<160?'棕':'橙';
  if(h<68)return '黄';
  if(h<162)return '绿';
  if(h<193)return '青';
  if(h<256)return '蓝';
  return '紫';
}

const sorted=(counts:Map<string,number>)=>[...counts].sort((a,b)=>b[1]-a[1]);
function inspectPixels(rgb:Buffer){
  const size=40,total=size*size,all=new Map<string,number>(),edges=new Map<string,number>(),names:string[]=[];
  let smoothPairs=0,pairs=0;
  const count=(m:Map<string,number>,k:string)=>m.set(k,(m.get(k)??0)+1);
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const offset=(y*size+x)*3,col=color(rgb[offset]!,rgb[offset+1]!,rgb[offset+2]!);
    names.push(col);count(all,col);
    if(!x||!y||x===size-1||y===size-1)count(edges,col);
    for(const prev of [x?offset-3:-1,y?offset-size*3:-1])if(prev>=0){
      pairs++;
      if(Math.max(...[0,1,2].map(k=>Math.abs(rgb[offset+k]!-rgb[prev+k]!)))<16)smoothPairs++;
    }
  }
  const ranked=sorted(all),[edge,edgeCount]=sorted(edges)[0]!;
  const foreground=sorted(new Map(ranked.filter(([c])=>c!==edge)));
  const center=names.filter((c,i)=>c!==edge && i%size>=5&&i%size<size-5&&Math.floor(i/size)>=5&&Math.floor(i/size)<size-5).length;
  const countForeground=total-(all.get(edge)??0);
  const graphic=edgeCount/(4*size-4)>=0.9 && countForeground/total>=0.1 && center/countForeground>=0.83 &&
    smoothPairs/pairs>=0.71 && ranked.slice(0,3).reduce((sum,[,n])=>sum+n,0)/total>=0.77;
  const palette=ranked.filter(([,n])=>n/total>=0.07).slice(0,3).map(([c])=>c+'色').join('、');
  return {graphic,edge,foreground:foreground[0]?.[0],palette,flat:ranked[0]![1]/total>0.985};
}

async function describe(bytes:Buffer|null,signal:AbortSignal):Promise<{text:string;usedVision:boolean}|null>{
  if(!bytes||bytes.length>10*1024*1024||!imageMime(bytes))return null;
  try{
    const s=sharp(bytes,{limitInputPixels:40_000_000}),info=await s.metadata();
    if((info.pages??1)!==1||Math.min(info.width??0,info.height??0)<24)return null;
    const image=s.rotate().flatten({background:'white'}).toColourspace('srgb');
    const rgb=await image.clone().resize(40,40,{fit:'fill'}).removeAlpha().raw().toBuffer();
    const p=inspectPixels(rgb);
    if(p.flat)return null;
    signal.throwIfAborted();
    const detection=await recognize(await image.resize(480,480,{fit:'inside',withoutEnlargement:true}).jpeg().toBuffer(),signal);
    const subject=detection?.faceCount?'有可辨的人脸':detection?.labels.map(x=>subjects[x]).find(Boolean);
    if(!subject&&!p.graphic)return null;
    const composition=p.graphic?`四周大多是${p.edge}色，中央有明显的${p.foreground}色色块。`:'';
    const text=[subject?(subject==='有可辨的人脸'?subject+'。':'可辨的主体为'+subject+'。'):'具体物体未辨清。',composition,'主要颜色为'+p.palette+'。'].join('');
    return {text,usedVision:!!subject};
  }catch{signal.throwIfAborted();return null;}
}

/** Local-only fallback for the current icon and the role-owned whole portrait.
 * A color scheme by itself is insufficient to judge a photograph. Crops never
 * receive a clearance for public use from image classification or color stats. */
export async function describeLocalQqProfilePictures(current:Buffer|null,candidate:Buffer|null,signal:AbortSignal){
  signal.throwIfAborted();
  if(process.platform!=='darwin')return {current:null,candidate:null};
  const [a,b]=await Promise.all([describe(current,signal),describe(candidate,signal)]);
  return {current:a?.text??null,candidate:b?.text??null,...(a||b?{model:a?.usedVision||b?.usedVision?'local/apple-vision+pixels':'local/pixels'}:{})};
}

/** Only for a newly generated, role-owned image meant for publication. Unlike a
 * previously owned portrait, the entire candidate must pass local face and text
 * detection. The generation prompt never enters the detector or caption. */
export async function describeLocalCreatedAvatar(bytes:Buffer,signal:AbortSignal):Promise<{description:string|null;model?:string}> {
  signal.throwIfAborted();
  const unseen={description:null};
  if(process.platform!=='darwin'||!bytes.length||bytes.length>16*1024*1024||!imageMime(bytes))return unseen;
  try{
    const original=sharp(bytes,{limitInputPixels:40_000_000}),info=await original.metadata();
    if((info.pages??1)!==1||Math.min(info.width??0,info.height??0)<96)return unseen;
    const img=original.rotate().flatten({background:'white'}).toColourspace('srgb');
    const rgb=await img.clone().resize(40,40,{fit:'fill'}).removeAlpha().raw().toBuffer();
    const p=inspectPixels(rgb);
    if(p.flat)return unseen;
    const jpg=await img.resize(1024,1024,{fit:'inside',withoutEnlargement:true}).jpeg({quality:93}).toBuffer();
    const vision=await recognize(jpg,signal,true),check=vision?.checkedArt;
    if(!check || check.faces>0 || check.text>0)return unseen;
    const object=vision!.labels.map(x=>subjects[x]).find(Boolean);
    const parts:string[]=[];
    if(check.person)parts.push('画面中有人形轮廓');
    if(object)parts.push('能辨出'+object);
    if(p.graphic)parts.push(`四周多为${p.edge}色，中央有${p.foreground}色色块`);
    const layout=lightLayout(rgb);
    if(layout)parts.push(layout);
    if(!parts.length)return unseen;
    return {description:parts.join('，')+'。主要颜色为'+p.palette+'。',model:'local/apple-vision+pixels'};
  }catch{signal.throwIfAborted();return unseen;}
}

// Opposite thirds, using measured luminance. A difference smaller than 35/255
// is too weak to describe a strong compositional feature on its own.
function lightLayout(rgb:Buffer):string|null{
  const names=['左侧','右侧','上方','下方'],sums=[0,0,0,0],counts=[0,0,0,0];
  for(let y=0;y<40;y++)for(let x=0;x<40;x++){
    const i=(y*40+x)*3,lum=.2126*rgb[i]!+.7152*rgb[i+1]!+.0722*rgb[i+2]!;
    for(const region of [x<13?0:x>=27?1:-1,y<13?2:y>=27?3:-1]){
      if(region>=0){sums[region]!+=lum;counts[region]!++;}
    }
  }
  const means=sums.map((s,i)=>s/counts[i]!);
  const axis=Math.abs(means[0]!-means[1]!)>Math.abs(means[2]!-means[3]!)?0:2;
  const diff=means[axis]!-means[axis+1]!;
  if(Math.abs(diff)<35)return null;
  return names[diff>0?axis:axis+1]+'较亮，'+names[diff>0?axis+1:axis]+'较暗';
}
