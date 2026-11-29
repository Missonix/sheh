import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../src/kernel.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitRestAction } from '../src/sleep-state.ts';
import { renderCharacter, renderDiagnostics } from '../public/admin/views.js';
import { applyAffectUpdate } from '../src/affect.ts';

class Element {
  tag:string;className:string;text:string;dataset:Record<string,string>={};style:Record<string,string>={};attributes:Record<string,string>={};children:Element[]=[];disabled=false;
  constructor(tag:string,cls='',text:unknown=''){this.tag=tag;this.className=cls;this.text=String(text??'');}
  append(...items:Element[]){this.children.push(...items);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
function ui(){
  const node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);
  const add=(parent:Element,...children:any[])=>{for(const child of children.flat())if(child)parent.append(child);return parent;};
  return {node,add,button:(label:string)=>node('button','',label),badge:(label:string)=>node('span','',label),empty:(title:string,description:string)=>node('div','',`${title} ${description}`),time:(at:unknown)=>String(at??'—'),definition:(rows:any[])=>node('dl','',JSON.stringify(rows)),parsed:(value:any)=>typeof value==='string'?JSON.parse(value):value??{},details:()=>node('div'),online:true,busy:false,refreshing:false,control:()=>{},refreshData:()=>{},switchDiagnosticsTab:()=>{}};
}
const personaPath=fileURLToPath(new URL('../characters/linche.json',import.meta.url));

test('administrator sees time-decayed feelings and independent reflection routing without mutating the character',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-admin-affect-')),kernel=new Kernel(root);
  t.after(async()=>{kernel.close();await rm(root,{recursive:true,force:true});});
  await kernel.init({id:'fixture',personaPath,provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),now=kernel.now(store),state=store.state;
  state.affect=applyAffectUpdate(undefined,{episodes:[{topic:'作品交流',target:'用户',label:'委屈',cause:'刚听到评价',feeling:'想解释，也有点难过',intensity:.8,valence:-.5,arousal:.4,halfLifeMinutes:30,basis:'new_event',reason:'认真投入的作品被否定'}],condition:{stress:.2,tension:.6,reason:'有些紧张'},expression:{purpose:'说明自己的感受',manner:'平静',disclosure:'说出一点失落'}},now);
  store.set('state',state);store.set('config',{...store.config,testNow:now+30*60000});
  const before=JSON.stringify(store.state);
  const detail=(await kernel.dispatch('diagnostics',{id:'fixture'}) as any).detail;
  assert.ok(Math.abs(detail.state.affect.episodes[0].intensity-.4)<1e-9);
  assert.equal(JSON.stringify(store.state),before);
  const rendered=renderCharacter({...detail,rest:null},ui());
  for(const label of ['正在经历的感受','委屈 · 用户','0.400','压力与注意','上次的表达选择','说出一点失落'])assert.ok(rendered.textContent.includes(label),label);
  const diagnostic=renderDiagnostics({...detail,reflection:{mode:'off',configured:false}},ui());
  assert.match(diagnostic.textContent,/深浅思考路由：未启用，使用深入思考/);
  assert.match(diagnostic.textContent,/Jev 凭证未配置/);
});

test('conversation diagnostics expose draft, soft character budget and genuine continuation failure with rollback controls',()=>{
  const output=renderDiagnostics({status:{now:100},config:{},budget:{used:3,limit:300},conversation:{enabled:true,maxAutomaticSteps:8,current:{id:'episode',step:3,status:'deferred',focus:'组织一个解释',openPoints:['尚未表达的感受'],draft:'这只是未发送的草稿',nextAt:null},pending:[{status:'failed',error:'synthetic timeout'}],steps:[{reflection:{actualCharacters:140,targetCharacters:120,exceeded:true}}]}},ui());
  for(const text of ['连续交流','140 字符','软目标 120 字符','这只是未发送的草稿','尚未表达的感受','synthetic timeout','重新考虑待续内容','关闭连续交流'])assert.ok(output.textContent.includes(text),text);
});

test('diagnostics reports actual rest, stale scene and separate successful world stages without running recovery',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-admin-scene-')),kernel=new Kernel(root);
  t.after(async()=>{kernel.close();await rm(root,{recursive:true,force:true});});
  await kernel.init({id:'fixture',personaPath,provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),now=kernel.now(store),old=now-36*3600000;
  store.set('narrative_mind',{focus:'半夜醒来',intentions:[],location:'上次记载的卧室',updatedAt:now,confirmedAt:{location:old,focus:old,intentions:old},drives:{curiosity:.5,shareDesire:.5,socialNeed:.5}});
  appendNovel(store,{id:'old-perception',at:old,sourceEventId:'past',author:'perception',kind:'perception',text:'以前听到的一声门响。',knownBy:['character'],sourceIds:[]});
  const event=store.enqueue('narration',{},'failed-world',now).eventId;
  store.db.prepare("UPDATE events SET status='pending',error='fixture timeout',attempts=6,due_at=? WHERE id=?").run(now+3600000,event);
  for(const [id,purpose,at] of [['world-success','narrator',old],['sense-success','perception',old+1000],['recent-chat','character',now-1000]] as const){
    store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose,decision) VALUES (?,?,1,?,?,'completed',?,'{}')").run(id,event,at,at,purpose);
  }
  commitRestAction(store,{kind:'rest',action:'sleep',durationMinutes:20,reason:'主动午休'},event,'nap',now);
  const before=store.db.prepare('SELECT * FROM events').all();
  const detail=(await kernel.dispatch('diagnostics',{id:'fixture'}) as any).detail;
  assert.equal(detail.rest.source,'character');assert.equal(detail.rest.stage,'settling');assert.equal(detail.rest.sleeping,false);assert.equal(detail.rest.startedAt,now);assert.equal(detail.rest.plannedWakeAt,now+20*60000);
  assert.equal(detail.sceneTime.mind.location.originalAt,old);assert.equal(detail.sceneTime.requiresSceneRevalidation,true);assert.equal(detail.sceneTime.lastScene.originalAt,old);
  assert.equal(detail.worldRuntime.stages[0].lastSuccess,old,'a recent character reply does not freshen world success');
  assert.equal(detail.worldRuntime.stages[0].retryAt,now+3600000);
  assert.equal(detail.worldRuntime.stages[0].blocked,true);
  assert.equal(detail.worldRuntime.stages[1].lastSuccess,old+1000);
  assert.deepEqual(store.db.prepare('SELECT * FROM events').all(),before,'read-only diagnostics never retries or expires a job');
  assert.equal(store.get('narrative_knowledge_cursor'),undefined,'admin timestamp projection need not build a role knowledge index');
});

test('character view distinguishes last-known location, actual rest and usual schedule',()=>{
  const detail={status:{now:200,sleeping:true},config:{lifeEngine:'narrative'},persona:{sleep:{startHour:23,endHour:8}},narrative:{mind:{location:'卧室',focus:'稍微休息',updatedAt:200,intentions:[]}},sceneTime:{clock:{localDateTime:'2026-09-20 15:29:00',weekday:'星期日',dayPeriod:'下午'},mind:{location:{originalAt:100,status:'historical'}},requiresSceneRevalidation:true},rest:{source:'character',sleeping:true,startedAt:200,plannedWakeAt:500,reason:'自己决定午休二十分钟'}};
  const output=renderCharacter(detail,ui()).textContent;
  for(const text of ['最近思考','上次记录的位置','位置最后确认','旧场景待确认','角色主动安排','开始休息','预计醒来','常规睡眠时段（默认参考）','2026-09-20 15:29:00'])assert.ok(output.includes(text),text);
  const inferred=renderCharacter({...detail,rest:{source:'schedule',sleeping:true,startedAt:null,plannedWakeAt:500}},ui()).textContent;
  assert.match(inferred,/常规作息参考/);assert.match(inferred,/尚无实际休息记录/);assert.match(inferred,/作息只影响困意，不代表角色已经入睡/);
});

test('world diagnostics exposes independent success and persistent retry timing even with no recent run rows',()=>{
  const output=renderDiagnostics({status:{now:200},worldRuntime:{paused:false,stages:[{stage:'narration',lastSuccess:100,status:'pending',retryAt:900,attempts:6,error:'模型超时',eventId:'world-event'},{stage:'perception',lastSuccess:null,status:'idle',retryAt:null,attempts:0,error:null,eventId:null}]}},ui()).textContent;
  for(const text of ['世界与感知运行','世界叙事','角色感知','最近成功','等待自动重试','恢复时间','900','6 次','尚无成功记录','模型超时','能收到角色消息，不代表世界和感知都在正常推进'])assert.ok(output.includes(text),text);
  assert.ok(!output.includes('剧情总账'));
});

test('legacy snapshots still render without new scene or rest diagnostics',()=>{
  assert.doesNotThrow(()=>renderCharacter({},ui()));
  assert.doesNotThrow(()=>renderDiagnostics({},ui()));
});

test('retired quota does not block world stages or queued inputs and diagnostics stay read-only',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-budget-recovery-')),kernel=new Kernel(root);
  t.after(async()=>{kernel.close();await rm(root,{recursive:true,force:true});});
  await kernel.init({id:'fixture',personaPath,provider:'demo',clock:'test'});
  const store=kernel.store('fixture'),now=kernel.now(store);
  store.set('config',{...store.config,maxDailyCalls:1});
  store.db.prepare("UPDATE events SET status='superseded' WHERE kind='arrival'").run();
  const event=store.enqueue('narration',{reason:'恢复当前世界'},'world-after-failure',now).eventId;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose,error) VALUES ('offline-run',?,0,?,?,'failed','narrator','provider unavailable')").run(event,now,now);
  const sent=await kernel.dispatch('send',{id:'fixture',text:'收到后告诉我。',key:'preserved-input'}) as any;
  const before=store.db.prepare('SELECT * FROM events').all();
  const detail=(await kernel.dispatch('diagnostics',{id:'fixture'}) as any).detail;
  const stage=detail.worldRuntime.stages[0];
  assert.equal(detail.budget.used,1);
  assert.equal(stage.blocked,false);assert.equal(stage.blockedReason,null);
  assert.equal(stage.retryAt,now);assert.equal(detail.budget.limit,null);
  assert.equal(detail.messages.find((m:any)=>m.sourceEventId===sent.eventId).receipt.stage,'queued');
  const output=renderDiagnostics(detail,ui()).textContent;
  assert.match(output,/不设每日调用上限/);assert.doesNotMatch(output,/调用额度已用完|额度重置|预计恢复/);
  assert.ok(!output.includes('已到重试时间，等待调度'));
  assert.deepEqual(store.db.prepare('SELECT * FROM events').all(),before);
  await kernel.tickInstance('fixture');
  assert.equal((store.db.prepare('SELECT count(*) n FROM runs').get() as any).n,2);
  const unblocked=(await kernel.dispatch('diagnostics',{id:'fixture'}) as any).detail.worldRuntime.stages[0];
  assert.equal(unblocked.blocked,false);assert.equal(unblocked.blockedReason,null);
  await kernel.tickInstance('fixture');
  const receipt=(await kernel.dispatch('receipt',{id:'fixture',eventId:sent.eventId}) as any).receipt;
  assert.equal(receipt.eventStatus,'done');assert.equal(receipt.replyCount,1);
  assert.equal(store.messages().filter(m=>m.direction==='in').length,1);
  await kernel.tickInstance('fixture');
  assert.equal((store.db.prepare('SELECT status FROM events WHERE id=?').get(event) as any).status,'done');
  assert.equal((store.db.prepare("SELECT error FROM runs WHERE id='offline-run'").get() as any).error,'provider unavailable');
});

test('character attention reports its own conditions and original-time buffer independently of next thought',()=>{
  const detail={activityAttention:{plan:{activity:'安静看书',backgroundConditions:['普通风声'],attendConditions:['有人叫我'],reviewAfterMinutes:10},expired:false,bufferCount:2,nextReviewAt:600},status:{nextWakeAt:999}};
  const text=renderCharacter(detail,ui()).textContent;
  for(const expected of ['安静看书','普通风声','有人叫我','2 段','600','999','保留原时间'])assert.ok(text.includes(expected),expected);
  const diagnostics=renderDiagnostics({reflection:{mode:'direct',configured:false}},ui()).textContent;
  assert.match(diagnostics,/角色直接浅思，按需深入/);assert.match(diagnostics,/聊天前不调用 Jev/);assert.doesNotMatch(diagnostics,/Jev 凭证未配置/);
});
