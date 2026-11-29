import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
import {appendNovel} from '../src/narrative-store.ts';
import {commitExperienceThreads,type ThreadUpdate} from '../src/experience-threads.ts';
import {commitUnderstandings,type UnderstandingUpdate} from '../src/understanding.ts';
import {retireUnderstandingEntries} from '../src/understanding-curation.ts';
import {acquireMessage} from '../src/message-awareness.ts';
import {queryEpisodeMemories,readEpisodeMemory,episodeReceiptIsCurrent,renderEpisodeMemory} from '../src/episode-memory.ts';
import type {NovelEntry} from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z');
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-episode-'));let store=new Store(dir);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {get store(){return store;},reopen(){store.close();store=new Store(dir);}};}
function event(store:Store,key:string,at=NOW,kind='observation',body:any={observations:[]}){
  const id=store.enqueue(kind as any,body,key,at).eventId;store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(id);return id;
}
function source(store:Store,key:string,text:string,at=NOW,kind:NovelEntry['kind']='perception',eventId=event(store,key,at),knownBy=['character']){
  return appendNovel(store,{id:key,at,sourceEventId:eventId,author:kind==='perception'?'perception':kind==='npc_thought'?'narrator':'character',kind,text,knownBy,sourceIds:[],...(kind==='npc_thought'?{actorId:'npc'}:{})});
}
function run(store:Store,key:string,eventId:string,at:number){const id='run:'+key;store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES (?,?,0,?,?,'completed','character')").run(id,eventId,at,at);return id;}
function thread(store:Store,key:string,update:ThreadUpdate,ids:string[],at:number){const eventId=event(store,'turn:'+key,at,'wake',{reason:'回想刚才'}),runId=run(store,key,eventId,at);commitExperienceThreads(store,[update],{runId,triggerEventId:eventId,sourcesByUpdate:[ids]},at);}
function understanding(store:Store,key:string,update:UnderstandingUpdate,ids:string[],at:number){const eventId=event(store,'turn:'+key,at,'wake',{reason:'回想刚才'}),runId=run(store,key,eventId,at);commitUnderstandings(store,[update],{runId,triggerEventId:eventId,sourceIds:[],sourcesByUpdate:[ids]},at);}
function message(store:Store,key:string,text:string,at=NOW,unread=false){
  const eventId=event(store,key,at,'user_message',{text});const result=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(key,text,at,eventId);
  if(unread){store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(eventId,Number(result.lastInsertRowid),at,'deep','not_noticed');store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(eventId);}
  return {id:`event:${eventId}`,eventId,text,at};
}
const question:ThreadUpdate={kind:'concern',topic:'约定为什么改期',status:'active',why:'我一时以为她没把约定放在心上。',currentChoice:'等她说明'};

test('a linked episode preserves initial interpretation, received explanation and accepted current meaning',t=>{
  const {store}=fixture(t);const first=source(store,'cancel','约定的那天，她没有按时到。');thread(store,'first',question,[first.id],NOW+1);
  understanding(store,'initial',{subject:'小岚',kind:'person',aspect:'约定',text:'我一时以为她不重视这次约定。',conclusion:'暂时不太理解她为什么没有来。',evidence:[{text:first.text}]},[first.id],NOW+2);
  const explanation=message(store,'explanation','家里突发情况，我一直在医院，没来得及说。',NOW+3);
  thread(store,'explained',{...question,status:'explained',why:'她说家里突发情况，我愿意重新理解这次改期。'},[explanation.id],NOW+4);
  understanding(store,'corrected',{subject:'小岚',kind:'person',aspect:'约定',text:'听她解释后，我不再把这次缺席当作不重视我。',conclusion:'这次改期有她说明的原因；以后还是希望能先告诉我。',corrects:'我一时以为她不重视这次约定。',evidence:[{text:explanation.text}]},[explanation.id],NOW+5);
  const page=queryEpisodeMemories(store,'约定',NOW+6,{maxBytes:24000});assert.equal(page.total,1);
  const parts=page.entries[0].parts;assert.ok(parts.some(x=>x.kind==='interpretation'&&x.text.includes('暂时不太理解')&&x.status==='historical'));
  assert.ok(parts.some(x=>x.kind==='report'&&x.text===explanation.text&&x.nature==='reported'));
  assert.ok(parts.some(x=>x.kind==='clarification'));assert.ok(parts.some(x=>x.kind==='meaning'&&x.text.includes('以后还是希望')));
  assert.equal(page.receipts[0].occurrenceKeys.length,2);assert.equal(episodeReceiptIsCurrent(store,page.receipts[0],NOW+6),true);
});

test('explicit corrections link event history without a thread, while identical topics alone remain independent',t=>{
  const {store}=fixture(t);const a=source(store,'a','她转过身，没有回应我的招呼。');const b=source(store,'b','她说刚才没听清，正在找丢失的耳机。',NOW+10);
  understanding(store,'a-view',{subject:'小岚',kind:'person',aspect:'招呼',text:'刚才我觉得她可能在躲开我。',evidence:[{text:a.text}]},[a.id],NOW+1);
  understanding(store,'b-view',{subject:'小岚',kind:'person',aspect:'招呼',text:'听了她的解释，我不再把刚才当作故意回避。',corrects:'刚才我觉得她可能在躲开我。',evidence:[{text:b.text}]},[b.id],NOW+11);
  let page=queryEpisodeMemories(store,'',NOW+12);assert.equal(page.total,1);assert.equal(page.receipts[0].occurrenceKeys.length,2);
  source(store,'c','另一天下午，她也说正在找耳机。',NOW+20);page=queryEpisodeMemories(store,'耳机',NOW+21);assert.equal(page.total,2);
});

test('dreams, private narration, unread messages and mere summaries are never external episode evidence',t=>{
  const {store}=fixture(t);source(store,'dream','梦里她说已经爱上我。',NOW,'dream');source(store,'thought','我猜她爱上了我。',NOW,'psychology');
  source(store,'private','她在心里计划周末见面。',NOW,'npc_thought',event(store,'npc'),['npc']);message(store,'unread','我很喜欢你。',NOW,true);
  store.db.prepare('INSERT INTO memory_items(key,id,body,layer,status,updated_at,retention) VALUES (?,?,?,?,?,?,?)').run('summary','summary',JSON.stringify({content:'她爱上了我。',kind:'impression'}),'long','active',NOW,'stable');
  assert.equal(queryEpisodeMemories(store,'',NOW+1).total,0);
});

test('read acquisition aliases and repeated summaries cannot increase occurrence counts or duplicate message text',t=>{
  const {store}=fixture(t);const msg=message(store,'late','今天我需要先照顾家人。',NOW,true);acquireMessage(store,msg.eventId,NOW+5,'batch');
  const page=queryEpisodeMemories(store,'',NOW+6);assert.equal(page.total,1);assert.equal(page.entries[0].parts.length,1);assert.equal(page.entries[0].parts[0].at,NOW);assert.equal(page.receipts[0].occurrenceKeys.length,1);
  source(store,'summary-psych','我想起她说今天要先照顾家人。',NOW+6,'psychology',msg.eventId);
  assert.equal(queryEpisodeMemories(store,'',NOW+7).entries[0].parts.length,1);
});

test('forgotten latest thread states do not revive the old active concern; automatic access remains separate',t=>{
  const {store}=fixture(t);const first=source(store,'start','她暂时没来。');thread(store,'start',question,[first.id],NOW+1);
  const last=source(store,'last','她当面说明是家里临时有事。',NOW+2);thread(store,'done',{...question,status:'resolved',why:'现在已经说明清楚。'},[last.id],NOW+3);
  const old=queryEpisodeMemories(store,'约定',NOW+4).receipts[0];
  store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('rest','recall_only',JSON.stringify([last.id]),'暂时不反复想起',NOW+4,1);
  assert.equal(queryEpisodeMemories(store,'约定',NOW+5,{automatic:true}).total,0);assert.equal(queryEpisodeMemories(store,'约定',NOW+5).entries.length,1);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(last.id,'forget',NOW+6);
  assert.equal(queryEpisodeMemories(store,'约定',NOW+7).total,0);assert.equal(episodeReceiptIsCurrent(store,old,NOW+7),false);
});

test('retiring or hiding the latest understanding never promotes an old belief to current meaning',t=>{
  const {store}=fixture(t);const a=source(store,'first-view','她为我的照片提出了不同建议。');
  understanding(store,'u1',{subject:'自己',kind:'self',aspect:'面对不同意见',text:'我刚才有些急于辩解。',evidence:[{text:a.text}]},[a.id],NOW+1);
  const b=source(store,'second-view','她解释是在帮我挑出更清晰的表达。',NOW+2);
  understanding(store,'u2',{subject:'自己',kind:'self',aspect:'面对不同意见',text:'我后来愿意先听清楚建议，而不是急着反驳。',evidence:[{text:b.text}],corrects:'我刚才有些急于辩解。'},[b.id],NOW+3);
  const receipt=queryEpisodeMemories(store,'',NOW+4).receipts[0];
  retireUnderstandingEntries(store,{subject:'自己',kind:'self',items:[{at:NOW+3,passage:'我后来愿意先听清楚建议，而不是急着反驳。',reason:'这是一次当时的选择，尚不构成稳定认识。',category:'event_concern'}]},NOW+5);
  const all=queryEpisodeMemories(store,'',NOW+6);assert.ok(!all.entries.flatMap(x=>x.parts).some(x=>x.kind==='meaning'));
  assert.ok(all.entries.flatMap(x=>x.parts).some(x=>x.kind==='interpretation'));assert.equal(episodeReceiptIsCurrent(store,receipt,NOW+6),false);
});

test('an inherited correction dependency does not make every surrounding event a reason for the new view',t=>{
  const {store}=fixture(t);const a=source(store,'a','她愿意认真听我把解释说完。');const noise=source(store,'noise','窗外有一辆车开过去。');
  understanding(store,'old',{subject:'小岚',kind:'person',aspect:'交流',text:'和她讲话，我愿意慢慢把话说清楚。',evidence:[{text:a.text}]},[a.id,noise.id],NOW+1);
  const page=queryEpisodeMemories(store,'',NOW+2);const unrelated=page.entries.find(x=>x.parts.some(y=>y.text===noise.text))!;
  assert.equal(unrelated.parts.length,1);assert.ok(!unrelated.parts.some(x=>x.kind==='meaning'));
});

test('separate concerns from the same perception turn cannot borrow each other\'s accepted meaning',t=>{
  const {store}=fixture(t),eventId=event(store,'shared');
  const art=source(store,'art','她认真说明了照片里怎样保留暗部细节。',NOW,'perception',eventId);
  const bus=source(store,'bus','广播通知最后一班公交改到东门。',NOW,'perception',eventId);
  thread(store,'art-thread',{kind:'concern',topic:'对照片建议的理解',status:'explained',why:'她说明了建议的意思。'},[art.id],NOW+1);
  thread(store,'bus-thread',{kind:'concern',topic:'末班公交站点',status:'explained',why:'刚才已经听到广播。'},[bus.id],NOW+2);
  understanding(store,'view',{subject:'小岚',kind:'person',aspect:'摄影交流',text:'她愿意仔细解释建议，我更愿意和她讨论作品。',evidence:[{text:art.text}]},[art.id],NOW+3);
  const page=queryEpisodeMemories(store,'',NOW+4);const busEpisode=page.entries.find(item=>item.title==='末班公交站点')!;
  assert.ok(!busEpisode.parts.some(item=>item.kind==='meaning'));
  assert.ok(page.entries.find(item=>item.title==='对照片建议的理解')!.parts.some(item=>item.kind==='meaning'));
});

test('oversized episodes return only recall cues; they never inject an initial misunderstanding without its clarification',t=>{
  const {store}=fixture(t);const first=source(store,'big','我在门口等了很久。'.repeat(160));thread(store,'one',question,[first.id],NOW+1);
  const after=source(store,'after','后来得知她在医院照顾家人。',NOW+2);thread(store,'two',{...question,status:'explained',why:'之前的误会已有说明。'},[after.id],NOW+3);
  const page=queryEpisodeMemories(store,'约定',NOW+4,{maxBytes:700});assert.equal(page.entries[0].recallOnly,true);assert.deepEqual(page.entries[0].parts,[]);
  assert.deepEqual(page.receipts[0].sourceEvidence,[]);assert.match(renderEpisodeMemory(page.entries[0]),/完整经过/);
  const read=readEpisodeMemory(store,{title:page.entries[0].title,startedAt:page.entries[0].startedAt,partLimit:2},NOW+4);assert.equal(read.hasMore,true);
  const next=readEpisodeMemory(store,{title:page.entries[0].title,startedAt:page.entries[0].startedAt,partOffset:read.nextPartOffset},NOW+4);assert.ok(next.entry.parts.some(x=>x.kind==='clarification'));
});

test('role prose contains natural references while host receipts alone contain infrastructure IDs',t=>{
  const {store}=fixture(t);const perceived=source(store,'perceived','想起 message 90 的误会，如今已当面说明。');thread(store,'natural',question,[perceived.id],NOW+1);
  const page=queryEpisodeMemories(store,'',NOW+2);const text=renderEpisodeMemory(page.entries[0]);
  assert.ok(!text.includes('message 90'));assert.ok(!text.includes(perceived.id));assert.ok(!text.includes(perceived.sourceEventId));assert.ok(page.receipts[0].sourceIds.includes(perceived.id));
  const actual=message(store,'real-tech','请看 message 90，这是我程序日志里的错误。',NOW+3);const tech=queryEpisodeMemories(store,'程序日志',NOW+4);assert.ok(renderEpisodeMemory(tech.entries[0]).includes(actual.text));
});

test('new progress invalidates prior receipts, restart is deterministic, and queries never write derived evidence',t=>{
  const f=fixture(t);const seen=source(f.store,'seen','她说晚些时候再解释。');thread(f.store,'pending',question,[seen.id],NOW+1);
  const before=JSON.stringify(f.store.db.prepare('SELECT * FROM memory_evidence_index').all());const original=queryEpisodeMemories(f.store,'',NOW+2);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM memory_evidence_index').all()),before);
  f.reopen();assert.deepEqual(queryEpisodeMemories(f.store,'',NOW+2),original);assert.equal(episodeReceiptIsCurrent(f.store,original.receipts[0],NOW+2),true);
  const next=source(f.store,'new','她说自己准备好解释了。',NOW+3);thread(f.store,'waiting',{...question,status:'waiting',why:'等她说完再判断。'},[next.id],NOW+4);
  assert.equal(episodeReceiptIsCurrent(f.store,original.receipts[0],NOW+5),false);
  f.store.set('narrative_context_cutoff',99999);assert.equal(queryEpisodeMemories(f.store,'',NOW+6).total,0);
});

test('automatic recall requires relevance and development, and skips episodes fully covered by shown raw experiences',t=>{
  const {store}=fixture(t);const a=source(store,'a','她暂时没到约定的地方。');thread(store,'q',question,[a.id],NOW+1);
  source(store,'unrelated','路边的花今天又开了一朵。',NOW+2);
  assert.equal(queryEpisodeMemories(store,'约定',NOW+3,{automatic:true}).total,0);
  assert.equal(queryEpisodeMemories(store,'',NOW+3,{automatic:true}).total,0);
  assert.equal(queryEpisodeMemories(store,'花',NOW+3).total,1);
  const b=source(store,'b','她当面解释是家里有事。',NOW+4);thread(store,'explain',{...question,status:'explained',why:'她解释了改期经过。'},[b.id],NOW+5);
  assert.equal(queryEpisodeMemories(store,'约定',NOW+6,{automatic:true}).total,1);
  assert.equal(queryEpisodeMemories(store,'约定',NOW+6,{automatic:true,excludeSourceIds:[a.id,b.id]}).total,0);
  assert.equal(queryEpisodeMemories(store,'约定',NOW+6,{automatic:true,excludeSourceIds:[b.id]}).total,1,'partial overlap must not tear out the initial explanation');
  assert.equal(queryEpisodeMemories(store,'花',NOW+6,{automatic:true}).total,0);
});

test('automatic and deliberate receipts retain their own access scopes when validated together',t=>{
  const {store}=fixture(t),eventId=event(store,'one-scene');
  const salient=source(store,'salient','她耐心地解释了为什么先处理家里的事情。',NOW,'perception',eventId);
  const incidental=source(store,'incidental','旁边的收音机正在播放旧音乐。',NOW,'perception',eventId);
  understanding(store,'salient-meaning',{subject:'小岚',kind:'person',aspect:'沟通',text:'她愿意说明事情经过，我更愿意先听完再判断。',evidence:[{text:salient.text}]},[salient.id],NOW+1);
  store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('incidental','recall_only',JSON.stringify([incidental.id]),'不必随时想起背景声音',NOW+2,1);
  const automatic=queryEpisodeMemories(store,'解释',NOW+3,{automatic:true}).receipts[0];
  const deliberate=queryEpisodeMemories(store,'解释',NOW+3,{automatic:false}).receipts[0];
  assert.equal(automatic.automatic,true);assert.equal(deliberate.automatic,false);
  assert.ok(!automatic.entry.parts.some(part=>part.text===incidental.text));
  assert.ok(deliberate.entry.parts.some(part=>part.text===incidental.text));
  assert.equal(episodeReceiptIsCurrent(store,automatic,NOW+3),true,'kernel need not pass a shared automatic flag');
  assert.equal(episodeReceiptIsCurrent(store,deliberate,NOW+3),true);
  assert.equal(episodeReceiptIsCurrent(store,automatic,NOW+3,{automatic:false}),true,'captured scope wins over a mixed caller default');
  assert.equal(episodeReceiptIsCurrent(store,deliberate,NOW+3,{automatic:true}),true);
  store.db.prepare('INSERT INTO memory_access(key,mode,source_ids,reason,updated_at,revision) VALUES (?,?,?,?,?,?)').run('salient','recall_only',JSON.stringify([salient.id]),'只在需要时主动回想',NOW+4,1);
  assert.equal(episodeReceiptIsCurrent(store,automatic,NOW+5),false,'the access rule itself changing still invalidates automatic recall');
  assert.equal(episodeReceiptIsCurrent(store,deliberate,NOW+5),true,'deliberate recall remains allowed');
});

test('captured recall scope never overrides the caller\'s currently visible message boundary',t=>{
  const {store}=fixture(t);const earlier=message(store,'earlier','今天会先把约定说明清楚。',NOW);
  const later=message(store,'later','刚收到的私事先不要提。',NOW+10);
  const at=NOW+20;
  const all=queryEpisodeMemories(store,'',at,{automatic:false});assert.equal(all.entries.length,2);
  const restricted=queryEpisodeMemories(store,'',at,{automatic:false,currentUserEventId:earlier.eventId});
  assert.equal(restricted.entries.length,1);assert.ok(restricted.entries[0].parts.some(part=>part.text===earlier.text));
  assert.ok(!JSON.stringify(restricted.entries).includes(later.text));
  const laterReceipt=all.receipts.find(receipt=>receipt.entry.parts.some(part=>part.text===later.text))!;
  assert.equal(episodeReceiptIsCurrent(store,laterReceipt,at,{currentUserEventId:earlier.eventId}),false);
  assert.equal(episodeReceiptIsCurrent(store,restricted.receipts[0],at,{currentUserEventId:earlier.eventId}),true);
});
