import type { Store } from './store.ts';
import type { NovelEntry } from './narrative-types.ts';
import { narrativeSceneAt, narrativeClock } from './narrative-time.ts';
import { findNarrativeTemporalIssues } from './narrative-temporal.ts';

export interface TemporalCorrection {
  status:'conflict'|'dependent'; checkedAt:number; reason:string; sourceIds:string[];
}

export function initializeTemporalStorage(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS narrative_temporal_corrections (
    entry_id TEXT PRIMARY KEY REFERENCES narrative_entries(id), status TEXT NOT NULL,
    checked_at INTEGER NOT NULL, reason TEXT NOT NULL, source_ids TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS narrative_temporal_audits (version INTEGER PRIMARY KEY, body TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS temporal_correction_no_update BEFORE UPDATE ON narrative_temporal_corrections BEGIN SELECT RAISE(ABORT,'Temporal corrections are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS temporal_correction_no_delete BEFORE DELETE ON narrative_temporal_corrections BEGIN SELECT RAISE(ABORT,'Temporal corrections are append-only'); END;`);
}

export function temporalCorrection(store:Store,entryId:string):TemporalCorrection|undefined {
  const row=store.db.prepare('SELECT status,checked_at,reason,source_ids FROM narrative_temporal_corrections WHERE entry_id=?').get(entryId) as {status:TemporalCorrection['status'];checked_at:number;reason:string;source_ids:string}|undefined;
  return row?{status:row.status,checkedAt:row.checked_at,reason:row.reason,sourceIds:JSON.parse(row.source_ids)}:undefined;
}
export function isTemporallyTrusted(store:Store,entryId:string):boolean {
  return !store.db.prepare('SELECT 1 FROM narrative_temporal_corrections WHERE entry_id=?').get(entryId);
}

/** Run once before loading model contexts. Audit original captures, not today's
 * clock: an early observation never becomes valid just because its date passed.
 * This is intentionally limited to demonstrable future-clock contradictions;
 * ambiguous historical prose is not silently rewritten or deleted. */
export function auditNarrativeTemporalHistory(store:Store,now:number,options:{version?:number;afterSeq?:number;checkRetrospective?:boolean}={}):void {
  const version=options.version??1,afterSeq=options.afterSeq??0;
  if(!Number.isSafeInteger(version)||version<1||!Number.isSafeInteger(afterSeq)||afterSeq<0)throw new Error('Invalid temporal audit boundary');
  if(store.db.prepare('SELECT 1 FROM narrative_temporal_audits WHERE version=?').get(version))return;
  store.transaction(()=>{
    const entries=(store.db.prepare('SELECT seq,body FROM narrative_entries WHERE occurred_at<=? ORDER BY seq').all(now) as {seq:number;body:string}[]).map(row=>({...JSON.parse(row.body),seq:row.seq}) as NovelEntry);
    const runs=store.db.prepare("SELECT id,event_id,started_at,finished_at,decision FROM runs WHERE purpose='narrator' AND status='completed' AND finished_at<=? ORDER BY rowid").all(now) as {id:string;event_id:string;started_at:number;finished_at:number;decision:string|null}[];
    const byRun=new Map(runs.map(run=>[run.id,run]));
    const byEntry=new Map(entries.map(entry=>[entry.id,entry]));
    const flagged=new Set((store.db.prepare('SELECT entry_id FROM narrative_temporal_corrections').all() as {entry_id:string}[]).map(row=>row.entry_id));
    let conflicts=0,dependent=0;
    const insert=(entry:NovelEntry,status:TemporalCorrection['status'],reason:string,sources:string[])=>{
      if(flagged.has(entry.id))return;
      store.db.prepare('INSERT INTO narrative_temporal_corrections VALUES (?,?,?,?,?)').run(entry.id,status,now,reason,JSON.stringify(sources));
      flagged.add(entry.id);if(status==='conflict')conflicts++;else dependent++;
    };
    for(const entry of entries){
      if(entry.author!=='narrator'||entry.seq<=afterSeq)continue;
      const match=/^narrator:(.+):\d+$/.exec(entry.id),run=match?byRun.get(match[1]):undefined;
      const anchor=entry.details?.temporal?narrativeSceneAt(entry):run?.started_at??entry.at;
      const sourceTexts=entry.sourceIds.flatMap(id=>{const source=byEntry.get(id);return source&&!flagged.has(id)?[`${narrativeClock(store.persona.timezone,narrativeSceneAt(source)).localDateTime}\n${source.text}`]:[];});
      const issues=findNarrativeTemporalIssues(entry.text,{now:anchor,timezone:store.persona.timezone,sourceTexts,
        ...(['world','npc_action','npc_thought'].includes(entry.kind)?{kind:entry.kind as 'world'|'npc_action'|'npc_thought'}:{}),checkRetrospective:options.checkRetrospective??false});
      if(!issues.length)continue;
      insert(entry,'conflict',issues.some(issue=>issue.code==='future_factual_time')
        ?'原文把场景基准之后的具体时间描述为已发生事实；原文保留，不再用作场景、感知或记忆事实。'
        :'原文补写了没有已确认来源支持的具体过去时间；原文保留，该时间与关联场景需重新确认。',[]);
    }
    // Explicit source links are authoritative. Actual user messages and character
    // speech remain exact behavioral history, even when responding to a bad scene.
    let changed=true;
    while(changed){
      changed=false;
      for(const entry of entries){
        if(flagged.has(entry.id)||!['narrator','perception'].includes(entry.author))continue;
        const sources=entry.sourceIds.filter(id=>flagged.has(id));
        if(!sources.length)continue;
        insert(entry,'dependent','本条引用了存在时间冲突的场景；保留原文供核对，不再作为可靠的外部事实。',sources);changed=true;
      }
    }
    const previousContinuity=store.get<string>('narrative_continuity')??'';
    const lastRun=[...runs].reverse().find(run=>{try{return JSON.parse(run.decision??'{}').continuity===previousContinuity;}catch{return false;}});
    const continuityAt=lastRun?.started_at??store.get<number>('narrative_continuity_updated_at')??now;
    const summaryIssues=findNarrativeTemporalIssues(previousContinuity,{now:continuityAt,timezone:store.persona.timezone,mode:'continuity',checkRetrospective:false});
    // Continuity has implicit dependencies on earlier summaries, not only explicit
    // source links. Rebuild it on any proven historical conflict: waiting until a
    // prematurely observed clock becomes past cannot legitimize that observation.
    // The original decision and this audit's snapshot remain available for review.
    const resetContinuity=Boolean(previousContinuity&&(summaryIssues.length||flagged.size));
    if(resetContinuity){store.set('narrative_continuity','');store.set('narrative_continuity_updated_at',null);store.set('narrative_continuity_scene_at',null);}
    const superseded:string[]=[];
    for(const event of store.db.prepare("SELECT id,body,kind FROM events WHERE kind IN ('perception','observation') AND status IN ('pending','running','failed','attention_buffered')").all() as {id:string;body:string;kind:string}[]){
      let body:any;try{body=JSON.parse(event.body);}catch{continue;}
      const ids=event.kind==='perception'?body.sourceIds:body.observations?.map((o:any)=>o.id);
      if(!Array.isArray(ids)||!ids.some(id=>flagged.has(id)))continue;
      store.db.prepare("UPDATE events SET status='superseded',error='来源场景存在时间冲突；保留历史，重新确认当前场景' WHERE id=?").run(event.id);superseded.push(event.id);
    }
    if(conflicts||dependent||resetContinuity){
      // Identities learned only through invalid early perceptions must not remain
      // in a cursor-based cache after those perceptions leave the visible context.
      store.db.prepare('DELETE FROM narrative_known_cast').run();
      store.set('narrative_knowledge_cursor',store.get<number>('narrative_context_cutoff')??0);
      store.set('narrative_knowledge_cutoff',store.get<number>('narrative_context_cutoff')??0);
      store.set('narrative_knowledge_at',now);
      store.set('next_narrative_at',Math.min(store.get<number>('next_narrative_at')??now,now));
      store.set('narrative_next_reason','部分旧场景的时间陈述有冲突。只依据当前时钟和有效来源重新确认眼前环境，不补造或重放此前未发生的事件。');
      store.set('semantic_generation',(store.get<number>('semantic_generation')??0)+1);
      store.set('semantic_dirty_at',now);
    }
    store.db.prepare('INSERT INTO narrative_temporal_audits VALUES (?,?)').run(version,JSON.stringify({version,at:now,afterSeq,checked:entries.filter(entry=>entry.seq>afterSeq).length,conflicts,dependent,resetContinuity,previousContinuity:resetContinuity?previousContinuity:undefined,superseded}));
  });
}
