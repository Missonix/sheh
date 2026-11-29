import { createHash, randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { MemoryItem, MemoryEvidence } from './memory-types.ts';
import type { IntentionView } from './narrative-intentions.ts';
import type { NarrativeMind, NovelEntry } from './narrative-types.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { jevConfig, type JudgmentStep, type SemanticTask } from './jev.ts';

export const SEMANTIC_PROTOCOL = 'semantic-v2';
export type BackgroundTask = Exclude<SemanticTask,'perception'>;
export const semanticEnabled=(task:BackgroundTask)=>{const config=jevConfig();return config.mode==='prefer'&&config.features[task];};
export interface SemanticObject { id:string; kind:'memory'|'statement'|'intention'|'experience'|'understanding'; text:string; version:string; sourceIds:string[]; at:number; topic?:string }
export interface SemanticPair { subject:SemanticObject; target:SemanticObject }
export interface SemanticLink { task:BackgroundTask; subjectId:string; targetId:string; subjectVersion:string; targetVersion:string; relation:string; confidence:number; provider:string; model:string; sourceIds:string[]; at:number }
export const semanticHash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = (value:Omit<SemanticObject,'version'>, extra?:unknown):SemanticObject => ({...value,version:semanticHash([value,extra])});
const sourceVersions=(store:Store|undefined,ids:string[],now:number)=>store?ids.map(id=>{const e=resolveFullMemoryEvidence(store,id,now);return e?[e.id,e.kind,e.at,e.text]:[id,null];}):undefined;
export const memorySemanticObject = (m:MemoryItem,store?:Store,now=Date.now()):SemanticObject => object({id:`memory:${m.key}`,kind:'memory',text:m.content,sourceIds:m.sourceIds,at:m.occurredAt,topic:m.topic},[m.revision,m.status,m.layer,m.retention,m.validUntil,m.ownerSet,sourceVersions(store,m.sourceIds,now)]);
export const intentionSemanticObject = (v:IntentionView,store?:Store,now=Date.now()):SemanticObject => object({id:v.id,kind:'intention',text:v.text,sourceIds:v.sourceIds,at:v.originalAt},[v.kind,v.localDate,v.evidence,sourceVersions(store,v.sourceIds,now)]);
export const statementSemanticObject = (id:string,text:string,at:number,sourceIds:string[]=[]):SemanticObject => object({id:`statement:${id}`,kind:'statement',text,sourceIds,at});
export const evidenceSemanticObject = (e:MemoryEvidence):SemanticObject => object({id:`experience:${e.id}`,kind:'experience',text:e.text,sourceIds:[e.id],at:e.at},[e.kind,e.offset,e.originalChars]);
export function intentionStatements(mind:NarrativeMind,entries:NovelEntry[]):SemanticObject[]{
  const values=[statementSemanticObject('focus',mind.focus,mind.confirmedAt?.focus??mind.updatedAt),
    ...mind.intentions.map(text=>statementSemanticObject(`mind:${semanticHash(text)}`,text,mind.confirmedAt?.intentions??mind.updatedAt)),
    ...entries.filter(e=>e.knownBy.includes('character')&&['psychology','speech','user_message','perception'].includes(e.kind)).slice(-32).map(e=>statementSemanticObject(`entry:${e.id}`,e.text,e.at,[e.id]))];
  return values.filter(o=>o.text.trim());
}

export function initializeSemanticStorage(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS semantic_jobs (
    id TEXT PRIMARY KEY, task TEXT NOT NULL, subject_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    status TEXT NOT NULL, snapshot TEXT NOT NULL, generation INTEGER NOT NULL, due_at INTEGER NOT NULL,
    started_at INTEGER, finished_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, steps TEXT,
    UNIQUE(task,subject_id,fingerprint)
  ); CREATE INDEX IF NOT EXISTS semantic_job_due ON semantic_jobs(status,due_at);
  CREATE TABLE IF NOT EXISTS semantic_links (
    task TEXT NOT NULL, subject_id TEXT NOT NULL, target_id TEXT NOT NULL, subject_version TEXT NOT NULL,
    target_version TEXT NOT NULL, cutoff INTEGER NOT NULL, protocol TEXT NOT NULL, relation TEXT NOT NULL,
    confidence REAL NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, source_ids TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(task,subject_id,target_id)
  ); CREATE INDEX IF NOT EXISTS semantic_link_target ON semantic_links(task,target_id);
  CREATE TABLE IF NOT EXISTS semantic_calls (
    id TEXT PRIMARY KEY, job_id TEXT, task TEXT NOT NULL, created_at INTEGER NOT NULL, step TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS semantic_pair_attempts (
    fingerprint TEXT PRIMARY KEY, attempts INTEGER NOT NULL, last_at INTEGER NOT NULL
  );`);
  if(!(store.db.prepare('PRAGMA table_info(semantic_jobs)').all() as {name:string}[]).some(c=>c.name==='fallback_reason'))store.db.exec('ALTER TABLE semantic_jobs ADD COLUMN fallback_reason TEXT');
}
/** A constant-time transactional dirty marker, including while features are disabled. */
export function markSemanticDirty(store:Store,now:number):void {
  store.set('semantic_generation',(store.get<number>('semantic_generation')??0)+1);
  if(store.get<number>('semantic_dirty_at')==null)store.set('semantic_dirty_at',now);
}
export function saveSemanticCalls(store:Store,task:SemanticTask,steps:JudgmentStep[],at:number,jobId?:string):void {
  for(const step of steps)store.db.prepare('INSERT INTO semantic_calls(id,job_id,task,created_at,step) VALUES (?,?,?,?,?)').run(randomUUID(),jobId??null,task,at,JSON.stringify(step));
}
export function writeSemanticLink(store:Store,task:BackgroundTask,pair:SemanticPair,answer:{choice:string;confidence:number},provider:string,model:string,at:number):void {
  store.db.prepare(`INSERT INTO semantic_links VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task,subject_id,target_id) DO UPDATE SET
    subject_version=excluded.subject_version,target_version=excluded.target_version,cutoff=excluded.cutoff,protocol=excluded.protocol,relation=excluded.relation,
    confidence=excluded.confidence,provider=excluded.provider,model=excluded.model,source_ids=excluded.source_ids,created_at=excluded.created_at`).run(
    task,pair.subject.id,pair.target.id,pair.subject.version,pair.target.version,store.get<number>('narrative_context_cutoff')??0,SEMANTIC_PROTOCOL,
    answer.choice,answer.confidence,provider,model,JSON.stringify([...new Set([...pair.subject.sourceIds,...pair.target.sourceIds])]),at);
}
/** Callers supply only currently visible objects. Never trusts the persisted snapshot alone. */
export function readSemanticLinks(store:Store,task:BackgroundTask,objects:SemanticObject[],options:{enabled?:boolean;subjects?:string[];now?:number;includeUncertain?:boolean}={}):SemanticLink[] {
  const config=jevConfig();
  if(!(options.enabled??(config.mode==='prefer'&&config.features[task])))return [];
  if(!objects.length)return [];
  // A source can be corrected while a caller still holds an older object
  // snapshot. Recheck visibility before a persisted link becomes recall input.
  const sourceVisibility=new Map<string,boolean>(),now=options.now??Date.now();
  const visible=(id:string)=>{if(!sourceVisibility.has(id))sourceVisibility.set(id,!!resolveFullMemoryEvidence(store,id,now));return sourceVisibility.get(id)!;};
  const known=new Map(objects.filter(o=>o.sourceIds.every(visible)).map(o=>[o.id,o])),subjects=options.subjects?new Set(options.subjects):null;
  if(!known.size)return [];
  const ids=JSON.stringify([...known.keys()]);
  const rows=store.db.prepare(`SELECT * FROM semantic_links WHERE task=? AND cutoff=? AND protocol=? AND created_at<=?
    AND subject_id IN (SELECT value FROM json_each(?)) AND target_id IN (SELECT value FROM json_each(?))
    ORDER BY created_at DESC,subject_id,target_id`).all(task,store.get<number>('narrative_context_cutoff')??0,SEMANTIC_PROTOCOL,now,ids,ids) as any[];
  return rows.filter(r=>(options.includeUncertain||r.relation!=='uncertain')&&known.get(r.subject_id)?.version===r.subject_version&&known.get(r.target_id)?.version===r.target_version&&(!subjects||subjects.has(r.subject_id)||subjects.has(r.target_id)))
    .map(r=>({task,subjectId:r.subject_id,targetId:r.target_id,subjectVersion:r.subject_version,targetVersion:r.target_version,relation:r.relation,confidence:r.confidence,provider:r.provider,model:r.model,sourceIds:JSON.parse(r.source_ids),at:r.created_at}));
}
/** Raw diagnostics are read-only; validity is attached by the role-visible collector. */
export function semanticDiagnostics(store:Store,now:number):any {
  const config=jevConfig();
  const jobs=(store.db.prepare('SELECT id,task,subject_id AS subjectId,status,due_at AS dueAt,started_at AS startedAt,finished_at AS finishedAt,attempts,error,steps FROM semantic_jobs ORDER BY rowid DESC LIMIT 50').all() as any[]).map(row=>({...row,steps:JSON.parse(row.steps??'[]')}));
  const calls=(store.db.prepare('SELECT task,created_at AS at,step FROM semantic_calls ORDER BY rowid DESC LIMIT 100').all() as any[]).map(r=>({task:r.task,at:r.at,...JSON.parse(r.step)}));
  const day=Date.parse(new Date(now).toISOString().slice(0,10));
  const counts=store.db.prepare(`SELECT json_extract(step,'$.provider') AS provider,count(*) AS count FROM semantic_calls WHERE created_at>=? AND created_at<? AND json_extract(step,'$.provider') IN ('jev','llm') AND json_extract(step,'$.status')!='skipped' GROUP BY 1`).all(day,day+86400000);
  return {mode:config.mode,features:config.features,model:config.model,configured:Boolean(process.env.TYPESAFE_API_KEY),jobs,calls,counts,
    pending:Number(store.db.prepare("SELECT count(*) AS n FROM semantic_jobs WHERE status IN ('pending','running')").get()!.n)};
}
