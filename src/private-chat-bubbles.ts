import type { CharacterContext } from './narrative-types.ts';

const MAX_QQ_BUBBLES=6;
export function privateBubbleLimit(context:CharacterContext):number {
  return context.privateChatChannel==='qq' && !context.reminderRequest ? MAX_QQ_BUBBLES : 3;
}

const closeFor:Record<string,string>={'“':'”','‘':'’','「':'」','『':'』','《':'》','（':'）','(' : ')','【':'】','[':']','{':'}'};
const closers=new Set(Object.values(closeFor));
const wantsExact=/(?:原样|原封不动|逐字|原话|原文|别拆|不要分条|别分条|不要分开|一条(?:消息)?发|一段话|完整(?:地)?(?:复制|引用|贴出)|一字不差)/u;
const formatted=/(?:`|https?:\/\/|www\.|[\r\n]|^\s*(?:[#{[>|]|\d+[.、]\s)|\b\w+:\/\/)/iu;
const movesOn=/^(?:\s*)(?:对了|说回来|话说回来|我倒是|我倒觉得|不过我|结果我|我反而)/u;
const introducesQuote=/^\s*(?:简介|评论|说明|原文|台词|里面|底下|末尾)[^，。！？\r\n]{0,20}[“「『"]/u;
/** Only propose boundaries with an actual pause outside balanced quotations.
 * Never invent wording or drop punctuation from an already proposed reply. */
function naturalPause(text:string):number|null {
  if(text.length<44 || formatted.test(text) || !/\p{Script=Han}/u.test(text))return null;
  const stack:string[]=[];
  let best:number|null=null, score=-Infinity;
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if (ch===stack.at(-1)) {stack.pop();continue;}
    if(ch==='"'){stack.push(ch);continue;}
    if(ch==="'") {if(!/[a-z]/i.test(text[i-1]??' ') || !/[a-z]/i.test(text[i+1]??' '))stack.push(ch);continue;}
    if(closeFor[ch]){stack.push(closeFor[ch]);continue;}
    if(closers.has(ch))return null;
    if(stack.length)continue;
    const cut=i+1;
    let rank=0;
    if(/[。！？!?]/u.test(ch) && !/[。！？!?]/u.test(text[cut]??' '))rank=3;
    else if(/[：:]/u.test(ch) && /^\s*[“「『"]/u.test(text.slice(cut)))rank=2;
    else if(/[，,；;]/u.test(ch) && (movesOn.test(text.slice(cut))||introducesQuote.test(text.slice(cut))))rank=1;
    if(!rank || text.slice(0,cut).trim().length<6 || text.slice(cut).trim().length<6)continue;
    const value=rank-Math.abs(2*cut-text.length)/text.length;
    if(value>score){score=value;best=cut;}
  }
  return stack.length?null:best;
}
type Speech={to:string;text:string};
export function phrasePrivateSpeech(speech:Speech[],context:CharacterContext):Speech[] {
  if(context.privateChatChannel!=='qq' || context.reminderRequest)return speech;
  const trigger=context.trigger.body;
  if(context.trigger.kind==='user_message' && [trigger.text,...(Array.isArray(trigger.receivedMessages)?trigger.receivedMessages.map(x=>x?.text):[])]
    .some(t=>typeof t==='string' && wantsExact.test(t)))return speech;
  const output=speech.slice();
  let room=Math.min(MAX_QQ_BUBBLES-output.filter(item=>item.to==='user').length,12-output.length);
  while(room-->0){
    let index=-1,boundary=0;
    for(let i=0;i<output.length;i++){
      const item=output[i];
      if(item.to!=='user' || (index>=0 && item.text.length<=output[index].text.length))continue;
      const at=naturalPause(item.text);
      if(at!==null){index=i;boundary=at;}
    }
    if(index<0)break;
    const item=output[index];
    output.splice(index,1,{to:item.to,text:item.text.slice(0,boundary)},{to:item.to,text:item.text.slice(boundary)});
  }
  return output;
}
