import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { traceTimeView, renderTraceTime } from '../public/admin/trace-time.js';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { traceDetail, tracePage, traceTimeline } from '../src/admin-trace.ts';

const sceneAt=Date.parse('2026-09-22T05:38:10Z'),recordedAt=sceneAt+32_000;

test('trace distinguishes scene anchor from commit time in the character timezone, including seconds',()=>{
  const entry={kind:'world',at:recordedAt,details:{temporal:{version:1,sceneAt,recordedAt}}};
  const view=traceTimeView(entry,'Asia/Shanghai');
  assert.deepEqual(view.facts,[['场景时间','2026/09/22 13:38:10'],['记录时间','2026/09/22 13:38:42'],['场景至记录','32.0 秒'],['时区','Asia/Shanghai']]);
  assert.equal(view.warning,null,'normal model latency is not a time conflict');
  assert.match(view.note,/时间基准/);
  assert.match(traceTimeView({...entry,kind:'perception'},'Asia/Shanghai').note,/最早来源.*排队和生成耗时/);
  assert.match(traceTimeView(entry,'UTC').facts[0][1],/05:38:10/);
});

test('legacy timestamps and malformed values are never promoted to scene evidence',()=>{
  assert.deepEqual(traceTimeView({kind:'world',at:sceneAt},'Asia/Shanghai'),{facts:[],note:'',warning:null});
  assert.deepEqual(traceTimeView({details:{temporal:{version:2,sceneAt,recordedAt}}}).facts,[]);
  for(const invalid of [null,'bad',NaN,Infinity,-1]){
    const result=traceTimeView({details:{temporal:{version:1,sceneAt:invalid,recordedAt}}},'Asia/Shanghai');
    assert.equal(result.facts[0][1],'未记录');
    assert.equal(result.facts.some(([key]:string[])=>key==='场景至记录'),false);
  }
  const backwards=traceTimeView({details:{temporal:{version:1,sceneAt:recordedAt,recordedAt:sceneAt}}});
  assert.equal(backwards.facts.some(([key]:string[])=>key==='场景至记录'),false,'never invent a positive delay for an invalid interval');
});

class Element{
  tag:string;className:string;text:string;children:Element[]=[];attributes:Record<string,string>={};
  constructor(tag:string,cls='',text:unknown=''){this.tag=tag;this.className=cls;this.text=String(text??'');}
  append(...children:Element[]){this.children.push(...children);}
  setAttribute(key:string,value:string){this.attributes[key]=value;}
  set innerHTML(_value:string){throw new Error('Temporal corrections must render as text');}
  get textContent():string{return this.text+this.children.map(child=>child.textContent).join(' ');}
}
function ui(){
  const node=(tag:string,cls='',text:unknown='')=>new Element(tag,cls,text);
  const add=(parent:Element,...children:any[])=>{parent.append(...children.flat().filter(Boolean));return parent;};
  return {node,add,definition:(rows:any[])=>node('dl','',JSON.stringify(rows))};
}

test('historical correction is separate from original prose and cannot inject markup',()=>{
  for(const status of ['conflict','dependent']){
    const reason='<img src=x onerror=alert(1)>未来事件先被写为事实';
    const entry={kind:'world',at:recordedAt,text:'约13:52轿车驶过',details:{temporalCorrection:{status,checkedAt:recordedAt,reason,sourceIds:['source']}}};
    const original=JSON.stringify(entry);
    const view=renderTraceTime(entry,{persona:{timezone:'Asia/Shanghai'}},ui());
    assert.ok(view);
    assert.match(view.textContent,status==='conflict'?/历史时间冲突/:/受历史时间冲突影响/);
    assert.ok(view.textContent.includes(reason));
    assert.match(view.textContent,/原文保留供审查/);
    assert.match(view.textContent,/不代表原始事件处理失败/);
    assert.match(view.textContent,/2026\/09\/22 13:38:42/);
    assert.equal(JSON.stringify(entry),original);
  }
  assert.equal(renderTraceTime({at:sceneAt},{},ui()),null);
});

test('admin correction overlay preserves immutable prose, raw record, timeline order and linked evidence',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ssai-trace-time-'));
  const store=new Store(directory);
  t.after(async()=>{store.close();await rm(directory,{recursive:true,force:true});});
  appendNovel(store,{id:'conflicting-world',at:recordedAt,sourceEventId:'narration',author:'narrator',kind:'world',text:'约13:52轿车驶过',knownBy:[],sourceIds:[],details:{temporal:{version:1,sceneAt,recordedAt}}});
  appendNovel(store,{id:'dependent-perception',at:recordedAt+30_000,sourceEventId:'perception',author:'perception',kind:'perception',text:'听见轿车驶过',knownBy:['character'],sourceIds:[]});
  const rawBefore=store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all();
  store.db.prepare('INSERT INTO narrative_temporal_corrections(entry_id,status,checked_at,reason,source_ids) VALUES (?,?,?,?,?)').run('conflicting-world','conflict',recordedAt+60_000,'未来动作提前记录','[]');
  store.db.prepare('INSERT INTO narrative_temporal_corrections(entry_id,status,checked_at,reason,source_ids) VALUES (?,?,?,?,?)').run('dependent-perception','dependent',recordedAt+60_000,'引用的来源存在时间冲突',JSON.stringify(['conflicting-world']));
  const changes=store.db.prepare('SELECT total_changes() AS n').get();
  const page=tracePage(store);
  assert.equal(page.items[0].text,'约13:52轿车驶过');
  assert.equal((page.items[0].details?.temporalCorrection as any).status,'conflict');
  assert.equal((page.items[0].details?.temporal as any).sceneAt,sceneAt);
  const detail=traceDetail(store,'dependent-perception');
  assert.equal((detail.entry.details?.temporalCorrection as any).status,'dependent');
  assert.equal(detail.record.details?.temporalCorrection,undefined,'raw tab is the original append-only record');
  assert.equal(detail.relatedEntries.some(entry=>entry.id==='conflicting-world'),true,'correction sources remain auditable even if old sourceIds were incomplete');
  assert.deepEqual(traceTimeline(store).items.map(item=>[item.id,item.at]),[['conflicting-world',recordedAt],['dependent-perception',recordedAt+30_000]]);
  assert.deepEqual(store.db.prepare('SELECT body FROM narrative_entries ORDER BY seq').all(),rawBefore);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(),changes,'viewing corrected history cannot rewrite data');
});
