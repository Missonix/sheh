import {authoredCognitionEntries} from './cognition-store.ts';
import type {CognitionEntry} from './cognition-types.ts';
import type {Store} from './store.ts';

// Look for choices a person actually makes. A reference about clothing may live
// under identity; a rehearsal habit may live under personality or aspirations.
const themes = [
  /头像|网名|昵称|签名|起名|匿名|露脸|自拍|公开|发动态|发朋友圈|avatar|nickname|privacy/i,
  /穿搭|风格|配色|色调|构图|衣着|复古|妆|装饰|插画|摄影|审美|造型|镜头|滤镜|color|colour|style|visual/i,
  /创作|练习|排练|编排|设计|写歌|手作|剪辑|跳舞|乐器|画画|拍摄|拍片|热舞|录制|作品|rehears|craft|creat/i,
  /音乐|口味|歌单|运动|游戏|电影|漫画|阅读|兴趣|爱好|打球|乐队|playlist|hobby/i,
  /线上|网上|玩梗|取绰号|表达习惯|措辞|发帖|发言|用词|说话|网感|online|humou?r/i,
];
const choiceLanguage=/更爱|偏爱|更喜欢|不喜欢|舍不得|专门|坚持|反复|每次|几十遍|经常|总是|宁愿|胜过|prefer|rather|every time/i;
// Keep household, school and work dossiers out of public self-presentation.
const privateDocument=/(?:^|[./])(?:residence|education|occupation|everyday)(?:[./]|$)|住处|住所|居住|家庭住址|求学经历|职业与工作/iu;
const privateSentence=/住在|住址|门牌|联系方式|手机号|电话号码|微信号|QQ\s*号|身份证|家庭收入|体重|罩杯|私聊|(?:路|街|巷)\s*\d+\s*号|\b\d{5,}\b|\S+@\S+\.\S+|https?:\/\/|\/(?:Users|home)\/|\b(?:schemaVersion|parentId|sourceEventId)\b/iu;
const clean=(text:string)=>text.replace(/\[([^\]]+)\]\([^)]+\)/gu,'$1').replace(/^\s*[#>*-]+\s*/gu,'').trim();

function sentences(text:string):string[] {
  return text.split(/(?<=[。！？!?；;])|(?<=\.)\s+|\n+/u).map(clean)
    .filter(line=>line.length>0 && line.length<=230 && !privateSentence.test(line));
}

function choosePassages(entries:CognitionEntry[]):string[] {
  const parents=new Set(entries.map(e=>e.parentId));
  const passages:Array<{text:string;source:string;groups:boolean[];rank:number}>=[];
  for(const entry of entries){
    if(entry.kind==='package' || (entry.kind==='topic' && parents.has(entry.id)) ||
        privateDocument.test(entry.path+' '+entry.title))continue;
    for(const text of sentences(entry.body)){
      const groups=themes.map(pattern=>pattern.test(text));
      const topical=groups.some(Boolean);
      if(!topical && entry.scope!=='preferences' && entry.scope!=='boundaries')continue;
      const rank=groups.filter(Boolean).length + (choiceLanguage.test(text)?2:0) +
        (entry.scope==='preferences'||entry.scope==='boundaries'?1:0);
      passages.push({text,source:entry.id,groups,rank});
    }
  }
  passages.sort((a,b)=>b.rank-a.rank);
  const picked=new Set<string>(),sources=new Map<string,number>();
  function available(p:typeof passages[number]):boolean {
    return picked.size<10 && (sources.get(p.source)??0)<3 && !picked.has(p.text);
  }
  function add(p:typeof passages[number]):void {
    const used=sources.get(p.source)??0;
    picked.add(p.text);sources.set(p.source,used+1);
  }
  for(let theme=0;theme<themes.length;theme++){
    const first=passages.find(p=>p.groups[theme]&&available(p));
    if(first)add(first);
  }
  for(const p of passages)if(available(p))add(p);
  return [...picked];
}

export function qqProfileTaste(store:Store) {
  const p=store.persona;
  return {
    name:p.name,
    personality:p.personality.flatMap(sentences).slice(0,6),
    communication:sentences(p.communicationStyle??'').join(''),
    values:p.values.flatMap(sentences).slice(0,6),
    taste:choosePassages(authoredCognitionEntries(store,Date.now())),
  };
}
