import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Store} from '../src/store.ts';
import {appendNovel} from '../src/narrative-store.ts';
import {createInitialState,loadPersona} from '../src/domain.ts';
import {prepareCharacterPrompt} from '../src/character-narrative.ts';
import {commitSubjectiveJudgments} from '../src/subjective-runtime.ts';
import {commitUnderstandings,understandingContext} from '../src/understanding.ts';
import type {UnderstandingKind,UnderstandingUpdate} from '../src/understanding.ts';
import type {CharacterContext,CharacterTurn,NovelEntry} from '../src/narrative-types.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z');
const persona=await loadPersona(resolve('characters/linche.json'));
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-understanding-source-')),store=new Store(dir);store.set('persona',persona);store.set('state',createInitialState(persona,NOW));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
function event(store:Store,key:string,kind='wake',body:Record<string,unknown>={reason:'到了自己安排的思考时刻。'},at=NOW){
  const id=store.enqueue(kind as any,body,key,at).eventId;store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(id);
  if(kind==='user_message')store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in',?,?,?)").run(key,String(body.text),at,id);
  return id;
}
function experience(store:Store,key:string,kind:NovelEntry['kind'],text:string,sourceEventId=event(store,'event:'+key),sourceIds:string[]=[]):NovelEntry {
  return appendNovel(store,{id:key,at:NOW,sourceEventId,kind,author:kind==='perception'?'perception':'character',text,knownBy:['character'],sourceIds});
}
function round(store:Store,key:string,entries:NovelEntry[]=[],savedViews=false){
  const now=NOW+60_000,eventId=event(store,'turn:'+key,'wake',undefined,now),runId='run:'+key;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId,eventId,now);
  const context:CharacterContext={instanceId:'test',now,persona,state:store.state,trigger:{id:eventId,kind:'wake',createdAt:now,body:{reason:'重新想想已知经历。'}},memories:[],recentMessages:[],availableTools:[],
    ...(savedViews?{understandings:understandingContext(store,'小岚',now)}:{}),
    narrative:{mind:{focus:'继续自己的事情',intentions:[],location:'家中',updatedAt:now,drives:{curiosity:.3,socialNeed:.3,shareDesire:.3}},recentExperience:entries,cast:[],sleeping:false}};
  const prepared=prepareCharacterPrompt(context);
  return {context,prepared,runId,eventId,commit(updates:UnderstandingUpdate[]){
    const turn:CharacterTurn={psychology:{text:'我正在重新审视这段经历。',understandings:updates},speech:[],actions:[],nextWakeMinutes:60};
    store.transaction(()=>{experience(store,runId+':0','psychology',turn.psychology.text,eventId);commitSubjectiveJudgments(store,turn,context,prepared,runId,now);store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(now,runId);});
  }};
}
function legacyView(store:Store,source:NovelEntry,text='我曾认为小岚愿意认真听别人把话说完。'){
  const runId='legacy:'+source.id;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,finished_at,status,purpose) VALUES (?,?,0,?,?,'completed','character')").run(runId,source.sourceEventId,NOW,NOW);
  commitUnderstandings(store,[{subject:'小岚',kind:'person',text}],{runId,triggerEventId:source.sourceEventId,sourceIds:[source.id]},NOW);
  return text;
}

test('a raw thought cannot authenticate another person or the world even if it was triggered by a real message',t=>{
  const store=fixture(t),input=event(store,'real-input','user_message',{text:'今天下雨了。'});
  const invented=experience(store,'guessed-thought','psychology','我猜小岚喜欢摄影，而且全城的人都很可靠。',input,['event:'+input]);
  for(const kind of ['person','world','event','thing','activity','idea'] as UnderstandingKind[]){
    const turn=round(store,'raw-'+kind,[invented]);
    assert.throws(()=>turn.commit([{subject:kind==='person'?'小岚':'这个对象',kind,text:'我因此形成了新的认识。',evidence:[{text:invented.text,source:'reflection'}]}]),/实际外部经历|心理.*不能/);
  }
  assert.equal(store.db.prepare('SELECT count(*) n FROM understanding_journal').get()!.n,0);
});

test('dreams and own speech do not authenticate external facts but dream-related self feelings remain possible',t=>{
  const store=fixture(t),input=event(store,'real-input','user_message',{text:'我正在家里。'});
  for(const kind of ['dream','speech'] as const){
    const imagined=experience(store,'own-'+kind,kind,'小岚说明天带我去海边。',input,['event:'+input]),turn=round(store,'external-'+kind,[imagined]);
    assert.throws(()=>turn.commit([{subject:'小岚',kind:'person',text:'她愿意带我出去，因此我更加信任她。',evidence:[{text:imagined.text}]}]),/实际外部经历|心理.*不能/);
  }
  const dream=experience(store,'self-dream','dream','我梦见站在空荡的车站里，不知道该去哪。');
  round(store,'self-after-dream',[dream]).commit([{subject:'自己',kind:'self',text:'醒来仍有些不安，梦里那种无所适从让我想关注自己的压力，但我还不知道梦为何这样发生。',evidence:[{text:dream.text,source:'reflection'}]}]);
  const row=store.db.prepare('SELECT kind,text FROM understanding_journal').get() as {kind:string;text:string};assert.equal(row.kind,'self');assert.match(row.text,/还不知道梦为何/);
});

test('actual perceived NPC behaviour supports a subjective interpretation without asserting the NPC hidden motive',t=>{
  const store=fixture(t),actual=experience(store,'returned-wallet','perception','路人追上来把钱包递还给我，说是在路口捡到的。');
  round(store,'real-experience',[actual]).commit([{subject:'还钱包的路人',kind:'person',text:'这次归还钱包的行动让我感受到善意，我愿意感谢他；我还不知道他平常是怎样的人。',evidence:[{text:actual.text,source:'perception'}]}]);
  const row=store.db.prepare('SELECT source_ids,text FROM understanding_journal').get() as {source_ids:string;text:string};assert.deepEqual(JSON.parse(row.source_ids),[actual.id]);assert.match(row.text,/还不知道/);
});

test('reflection on a saved legacy understanding follows visible real ancestors and retains their dependencies',t=>{
  const store=fixture(t),input=event(store,'old-input','user_message',{text:'你慢慢说，我会认真听。'});
  const account=experience(store,'old-account','psychology','她的话让我觉得被尊重。',input,['event:'+input]),old=legacyView(store,account);
  const turn=round(store,'reconsider-old',[],true);assert.ok(turn.prepared.evidence.items.some(item=>item.understanding&&item.text===old));
  turn.commit([{subject:'小岚',kind:'person',text:'那次她愿意听我说，但一次温和回应还不足以判断她一直都很有耐心。',evidence:[{text:old,source:'memory'}],corrects:old}]);
  const row=store.db.prepare('SELECT source_ids FROM understanding_journal ORDER BY seq DESC LIMIT 1').get() as {source_ids:string};
  assert.deepEqual(new Set(JSON.parse(row.source_ids)),new Set([account.id,'event:'+input]));
});

test('saved legacy judgments with only imaginary origins cannot launder dreams through historical understanding',t=>{
  const store=fixture(t),input=event(store,'input','user_message',{text:'今天只是普通的一天。'});
  const dream=experience(store,'dream-origin','dream','小岚在梦里说她永远支持我。',input,['event:'+input]);
  const old=legacyView(store,dream,'我曾因梦见小岚支持我而觉得她很可靠。');
  const turn=round(store,'review-dream-belief',[],true);
  assert.throws(()=>turn.commit([{subject:'小岚',kind:'person',text:'我重新想过后确认她很可靠。',corrects:old,evidence:[{text:old,source:'memory'}]}]),/只有自己的心理或梦/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM understanding_journal').get()!.n,1,'original problematic audit is retained without creating another unsupported belief');
});

test('suppressed external ancestors do not gain visibility through a saved self account',t=>{
  const store=fixture(t),input=event(store,'old-visible-input','user_message',{text:'你慢慢说，我愿意听。'});
  const account=experience(store,'old-visible-account','psychology','她愿意听，让我放松了一点。',input,['event:'+input]),old=legacyView(store,account);
  const turn=round(store,'while-being-forgotten',[],true);
  store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run('event:'+input,'removed',NOW+60_000);
  assert.throws(()=>turn.commit([{subject:'小岚',kind:'person',text:'我更信任她了。',evidence:[{text:old,source:'memory'}]}]),/没有找到|不可见|依据|可用/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM understanding_journal').get()!.n,1);
});

test('a later authoritative unread receipt invalidates legacy inferred reading before an old judgment can be reused',t=>{
  const store=fixture(t),input=event(store,'legacy-input','user_message',{text:'你慢慢说，我愿意听。'});
  const account=experience(store,'legacy-account','psychology','我觉得她愿意听我说。',input,['event:'+input]),old=legacyView(store,account);
  const turn=round(store,'read-boundary-changes',[],true);
  const message=store.db.prepare('SELECT id,created_at FROM messages WHERE source_event_id=?').get(input) as {id:number;created_at:number};
  store.db.prepare("INSERT INTO message_awareness(event_id,message_id,received_at,read_at,stage_at_arrival,decision) VALUES (?,?,?,NULL,'deep','not_noticed')").run(input,message.id,message.created_at);
  assert.throws(()=>turn.commit([{subject:'小岚',kind:'person',text:'我愿意进一步信任她。',evidence:[{text:old,source:'memory'}]}]),/没有找到|不可见|依据|可用/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM understanding_journal').get()!.n,1);
});
