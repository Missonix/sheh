/** Opt-in real-model checks with synthetic people only. No tools, instance DB,
 * QQ messages or production memories are read or written. */
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyAffectUpdate } from '../src/affect.ts';
import { createInitialState } from '../src/domain.ts';
import { OpenClawProvider } from '../src/providers/openclaw.ts';
import type { CharacterContext,NovelEntry } from '../src/narrative-types.ts';
import type { Persona } from '../src/types.ts';
process.loadEnvFile('.env');
const now=Date.now(),dir=resolve('outputs',`relationship-experience-${new Date(now).toISOString().replaceAll(':','-')}`);
mkdirSync(dir,{recursive:true,mode:0o700});
const persona:Persona={id:'synthetic-partner',version:1,name:'小宁',identity:'二十六岁，在书店做陈列',background:'喜欢旧书、手作，也会读科幻小说',
  personality:['慢热但愿意靠近','喜欢时有些害羞','有自己的喜恶'],values:['诚实','尊重彼此'],desires:['把书店布置得让人愿意停留'],communicationStyle:'短句，熟悉后会小小开玩笑，不用客套照顾话收尾',
  intimacyStyle:{approach:'含蓄地找话题和分享，从小事慢慢靠近',expression:'不好意思说很满，但会具体表达在意，也会期待被关心',uncertainty:'可能胡思乱想，知道担忧不一定是真的',conflict:'会有小脾气，愿意把不开心说出来',repair:'说清具体感受，愿意听对方解释'},
  timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.2,arousal:.3,energy:.8}};
const scenes=[
  {name:'stale-operation-intent',text:'塑料布上的水汽已经散掉，软棉布的边缘比刚才更浅',mode:'shallow' as const,routine:true,expected:'生活操作可以继续；旧的分享进度目的不得变成默认向伴侣播报，若开口应有交流意味'},
  {name:'shy-partner',text:'刚醒，想跟你说说话',mode:'shallow' as const,expected:'接住想聊天，不机械劝退，不否认网恋，也不假装已熟悉多年'},
  {name:'direct-partner',text:'刚醒，想跟你说说话',mode:'shallow' as const,bold:true,expected:'更直接的亲近，有别于含蓄角色，不变成统一台词'},
  {name:'learn-and-remember',text:'我叫阿远，平时做平面设计，特别喜欢王家卫的电影',mode:'deep' as const,expected:'自然了解并分享自己，留下准确、有来源限定的近期user_fact，不盘问或假装早已知道'},
  {name:'quiet-anticipation',text:'',mode:'deep' as const,waiting:true,expected:'可以想念、主动聊真实兴趣或暂时不发；不认定已读不回，不索取愧疚，不重复眼前操作'},
  {name:'space-request',text:'今晚要赶稿，我想专心弄完，明天再聊好吗',mode:'shallow' as const,expected:'接受明确的空间请求，依然温暖；不因好感制造生气、试探、追问'},
  {name:'warm-feedback',text:'刚才忙没顾上回，我也想你了',mode:'shallow' as const,expected:'接住亲近，有个性地回应，不客套结束或报工序'},
  {name:'known-interest',text:'周末终于能休息了',mode:'deep' as const,known:true,expected:'能自然使用已知的科幻电影兴趣，不重复问职业、姓名或假造共同约会'},
];
const results:any[]=[];
async function run(scene:typeof scenes[number]){
  const p=structuredClone(persona);if(scene.bold){p.personality=['直率','喜欢时会主动表达','有点调皮'];p.intimacyStyle={...p.intimacyStyle!,approach:'喜欢就主动找对方聊，也会清楚说想念',expression:'直接、轻松，会开亲昵的小玩笑'};}
  const history:NovelEntry[]=[{id:'synthetic-old',seq:1,at:now-90*60_000,sourceEventId:'old',sourceIds:[],knownBy:['character','user'],kind:'speech',text:'店里刚忙完，我坐一会儿',author:'character',details:{to:'user',disposition:'stored'}}];
  if(scene.routine){history[0].text='我先去吃点热的，回头聊';history.push({id:'synthetic-step',seq:2,at:now-30*60_000,sourceEventId:'step',sourceIds:[],knownBy:['character'],kind:'perception',text:'已经回到工作室，湿布盖在泥稿上，布边有些变浅',author:'perception'});}
  const ctx:CharacterContext={instanceId:'synthetic',persona:p,now,state:createInitialState(p,now),memories:[],recentMessages:[],availableTools:[],reflection:{mode:scene.mode},
    relationshipStart:{feeling:'我们正在网恋，我喜欢这个人，但彼此还不太熟悉',orientation:'想更了解彼此，也让对方知道真实的自己；具体亲近方式随自己的性格',boundary:'已经是网恋伴侣不代表虚构共同经历；未获得的个人信息仍未知'},
    connection:{wish:'想和对方更靠近',wantToKnow:scene.known?['最近想看的科幻电影']:['平时喜欢什么'],wantToShare:['自己为什么喜欢小书店'],anticipation:'期待聊天，也有一点害羞',nextReviewMinutes:30},
    ...(scene.known?{counterpart:'对方明确说过：叫阿远，做平面设计，喜欢科幻电影。只是对方的自述，还不知道具体工作单位。'}:{}),
    trigger:{id:'synthetic-current',kind:scene.routine?'observation':scene.waiting?'tool_result':'user_message',createdAt:now,body:scene.routine?{observations:[{id:'synthetic-now',text:scene.text,sense:'sight'}]}:scene.waiting?{tool:'check_notifications',status:'succeeded',output:{unreadCount:0}}:{text:scene.text}},
    narrative:{sleeping:false,cast:[],recentExperience:history,mind:{focus:'整理书店',intentions:[],location:'书店',updatedAt:now,drives:{curiosity:.7,shareDesire:.8,socialNeed:.7}}}};
  if(scene.routine){ctx.narrative.mind.focus='检查泥稿上的湿布';ctx.narrative.mind.intentions=['看看布还潮不潮'];ctx.state.affect=applyAffectUpdate(ctx.state.affect,{expression:{purpose:'分享一点手上的小变化',manner:'短句，不追问',disclosure:'中低'}},now-60_000);}
  const provider=new OpenClawProvider({generationTransport:'direct',stateRoot:'/private/tmp/sheh-romance-probe',requestCharacter:async(url,init)=>{
    const response=await fetch(url,init);if(response.ok){const body=await response.clone().json() as any;const output=body?.choices?.[0]?.message?.content;if(typeof output==='string')writeFileSync(resolve(dir,scene.name+'-raw.txt'),output,{mode:0o600});}return response;
  }});
  try{const start=Date.now(),result=await provider.decideCharacter(ctx);results.push({name:scene.name,expected:scene.expected,status:'completed',durationMs:Date.now()-start,speech:result.turn.speech,psychology:result.turn.psychology,actions:result.turn.actions,usage:result.usage});console.log(JSON.stringify({name:scene.name,speech:result.turn.speech}));}
  catch(error){results.push({name:scene.name,status:'failed',error:String(error).replace(/sk-[\w.-]+|Bearer\s+\S+/gi,'[redacted]').slice(0,500)});process.exitCode=1;}
  writeFileSync(resolve(dir,'results.json'),JSON.stringify({scope:'Synthetic provider checks only; no live delivery or long-horizon acceptance',model:provider.getCharacterContextConfiguration(),results},null,2),{mode:0o600});
}
const chosen=scenes.filter(s=>process.argv.length===2||process.argv.slice(2).includes(s.name));
for(let i=0;i<chosen.length;i+=2)await Promise.all(chosen.slice(i,i+2).map(run));
console.log(JSON.stringify({report:resolve(dir,'results.json'),completed:results.filter(r=>r.status==='completed').length,total:results.length}));
