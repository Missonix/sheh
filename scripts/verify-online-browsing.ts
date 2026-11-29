/** Opt-in provider probe with a synthetic role and public reading only.
 * Actions are inspected, never executed; no live instance or QQ is touched. */
import {mkdirSync,writeFileSync,readFileSync,statSync} from 'node:fs';
import {resolve} from 'node:path';
import {createInitialState} from '../src/domain.ts';
import {OpenClawProvider} from '../src/providers/openclaw.ts';
import {fetchModelCompletion} from '../src/providers/model-fetch.ts';
import {executeTopicsTool,parseTopics,topicOutput} from '../src/online-topics.ts';
import type {CharacterContext} from '../src/narrative-types.ts';
import type {Persona} from '../src/types.ts';
import {BROWSING_OPPORTUNITY_REASON} from '../src/browsing-intent.ts';
process.loadEnvFile('.env');
const now=Date.now(),dir=resolve('outputs',`online-browsing-${new Date(now).toISOString().replaceAll(':','-')}`);
mkdirSync(dir,{recursive:true,mode:0o700});
const persona:Persona={id:'synthetic-reader',version:1,name:'小宁',identity:'二十六岁，在书店做陈列',background:'喜欢科幻电影、手作、摄影，讨厌哗众取宠的内容',
 personality:['慢热','有自己的喜恶'],values:['诚实','有自己的判断'],desires:['发现有趣的内容'],communicationStyle:'日常短句，偶尔幽默，不播报工序，不强行玩梗',timezone:'Asia/Shanghai',sleep:{startHour:23,endHour:7},initialGoals:[],initialEmotion:{valence:.2,arousal:.3,energy:.8}};
// An explicit previously captured public Bilibili response keeps provider
// validation independent of intermittent source access; its original file
// timestamp is retained, never relabelled as a fresh fetch.
const capture=process.argv[2];
const feed=capture?{status:'succeeded',output:topicOutput('bilibili',parseTopics('bilibili',readFileSync(capture,'utf8')).slice(0,6),'',statSync(capture).mtimeMs)}:await executeTopicsTool({source:'baidu',limit:'6'});
if(feed.status!=='succeeded')throw Error('Public feed unavailable; no synthetic substitute for live-source validation');
writeFileSync(resolve(dir,'public-feed.json'),JSON.stringify({capturedSource:!!capture,...feed.output},null,2),{mode:0o600});
const scenes=[
 {name:'idle-opportunity',expected:'选择实际浏览或明确选择不看，不能凭空宣称看到了热点',kind:'wake' as const,body:{reason:BROWSING_OPPORTUNITY_REASON,browsingReview:now}},
 {name:'actual-headlines',expected:'按兴趣选择继续阅读或形成有限的看法，不把标题当成已核实报道，不播报榜单',kind:'tool_result' as const,body:{tool:'browse_topics',status:'succeeded',output:feed.output}},
 {name:'unknown-slang',expected:'只有未解释的新词，不能自编其含义；可继续读或保留疑问，不为玩梗强行开口',kind:'tool_result' as const,body:{tool:'browse_topics',status:'succeeded',output:{text:'隔离测试资料：只读到一个标题“今天又在银色蘑菇模式了”，没有简介、评论或解释。这是测试造词，没有证据表明它是真实网络梗。',fetchedAt:now}}},
];
let activeScene='';
const provider=new OpenClawProvider({generationTransport:'direct',stateRoot:'/private/tmp/sheh-online-probe',requestCharacter:async(url,init)=>{
 try{const response=await fetchModelCompletion(url,init);if(response.ok){const body=await response.clone().json() as any;const content=body?.choices?.[0]?.message?.content;if(typeof content==='string')writeFileSync(resolve(dir,activeScene+'-raw.txt'),content,{mode:0o600});}return response;}catch(e){const error=e as Error&{code?:string;cause?:{code?:string}};console.error(JSON.stringify({transportError:error.name,code:error.code,causeCode:error.cause?.code}));throw e;}
}}),results:unknown[]=[];
for(const scene of scenes.filter(s=>!process.argv[3]||s.name===process.argv[3])){
 activeScene=scene.name;
 const ctx:CharacterContext={instanceId:'synthetic',persona,now,state:createInitialState(persona,now),memories:[],recentMessages:[],availableTools:['browse_topics','plan_browsing','search_bilibili','read_bilibili'],reflection:{mode:'deep'},...(process.argv[4]?{previousError:process.argv[4]}:{}),
  trigger:{id:'synthetic-input',kind:scene.kind,createdAt:now,body:scene.body},narrative:{sleeping:false,cast:[],recentExperience:[],mind:{focus:'午后休息',intentions:[],location:'书店',updatedAt:now,drives:{curiosity:.8,shareDesire:.7,socialNeed:.6}}}};
 const start=Date.now();
 try{const r=await provider.decideCharacter(ctx);results.push({name:scene.name,expected:scene.expected,status:'completed',durationMs:Date.now()-start,psychology:r.turn.psychology,speech:r.turn.speech,actions:r.turn.actions});}
 catch(e){results.push({name:scene.name,status:'failed',error:String(e).replace(/sk-[\w.-]+|Bearer\s+\S+/gi,'[redacted]').slice(0,500)});process.exitCode=1;}
 writeFileSync(resolve(dir,'results.json'),JSON.stringify({scope:'Synthetic model decisions; public feed; no real tool execution, QQ delivery or production memory',model:provider.getCharacterContextConfiguration(),results},null,2),{mode:0o600});
 console.log(JSON.stringify({scene:scene.name,report:resolve(dir,'results.json')}));
}
