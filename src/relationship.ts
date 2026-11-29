import { createHash } from 'node:crypto';
import type { Store } from './store.ts';
import { evidenceScore, resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { validateNaturalEvidence, type NaturalEvidenceReference } from './subjective-evidence.ts';

/** These are independent views, never levels on a compulsory intimacy ladder. */
export const RELATIONSHIP_ASPECTS = ['familiarity', 'benevolence', 'reliability', 'competence', 'expression_safety', 'appreciation', 'closeness', 'attraction', 'unresolved'] as const;
export type RelationshipAspect = typeof RELATIONSHIP_ASPECTS[number];
export const RELATIONSHIP_ASPECT_LABELS: Record<RelationshipAspect, string> = {
  familiarity: '了解与熟悉', benevolence: '对善意的判断', reliability: '履约与可靠', competence: '对能力的判断',
  expression_safety: '表达不同意见时的安心', appreciation: '欣赏与认同', closeness: '亲近与依恋', attraction: '吸引', unresolved: '尚未解开的分歧',
};
export type RelationshipEvidenceReference = NaturalEvidenceReference;
export interface RelationshipUpdate {
  subject: string; aspect: RelationshipAspect; domain?: string; view: string; reason: string;
  confidence: 'tentative' | 'supported' | 'established'; basis: 'experience' | 'reflection' | 'correction';
  evidence?: RelationshipEvidenceReference[]; counterEvidence?: RelationshipEvidenceReference[];
  limits?: string; revises?: string; expectation?: string; stance?: number;
}
export interface RelationshipCommitContext {
  runId: string; triggerEventId: string;
  /** Host-resolved precise evidence for each update, in the same order. Never infer these from all prompt material. */
  sourcesByUpdate: string[][];
  /** Independently resolved counterexamples, never guessed from source order. */
  counterSourcesByUpdate?: string[][];
  /** Known natural names -> stable host identities. Keys may be aliases of one known person. */
  subjectBindings?: Record<string, string>; currentUserEventId?: string;
}
export interface RelationshipView {
  subject: string; aspect: RelationshipAspect; domain?: string; view: string; reason: string;
  confidence: RelationshipUpdate['confidence']; basis: RelationshipUpdate['basis'];
  expectation?: string; limits?: string; stance?: number; at: number;
  evidenceOverview?: { supporting: RelationshipExperience[]; counterexamples: RelationshipExperience[]; omitted: number };
}
export interface RelationshipExperience { text:string; at:number; kind:'their_words'|'observed'|'my_interpretation'; excerpt?:boolean }
export interface RelationshipContext { entries: RelationshipView[]; omitted: number }
interface JournalRow {
  seq: number; dedup: string; run_id: string; event_id: string; subject_id: string; subject: string;
  aspect: RelationshipAspect; domain: string; view: string; reason: string; confidence: RelationshipUpdate['confidence'];
  basis: RelationshipUpdate['basis']; expectation: string | null; stance: number | null; occurred_at: number;
  source_ids: string; source_versions: string; evidence_keys: string; replaces_seq: number | null;
  limits: string|null; counter_source_ids: string;
}
const MAX_UPDATES = 6;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
function text(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${label}须为 1–${limit} 字的自然文字`);
  return value.trim();
}
function time(at: number): void { if (!Number.isSafeInteger(at) || at < 0) throw new Error('关系记录时间无效'); }
function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error(`${label}须为对象`);
  return value as Record<string, unknown>;
}
export function validateRelationshipUpdates(value: unknown): RelationshipUpdate[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_UPDATES) throw new Error(`每轮最多更新 ${MAX_UPDATES} 个关系方面`);
  const slots = new Set<string>();
  return value.map(raw => {
    const item = object(raw, '关系变化');
    if (Object.keys(item).some(key => !['subject', 'aspect', 'domain', 'view', 'reason', 'confidence', 'basis', 'evidence', 'counterEvidence', 'limits', 'revises', 'expectation', 'stance'].includes(key))) throw new Error('关系变化包含不支持的字段');
    if (!RELATIONSHIP_ASPECTS.includes(item.aspect as RelationshipAspect)) throw new Error('关系方面无效');
    if (!['tentative', 'supported', 'established'].includes(String(item.confidence))) throw new Error('关系判断须说明暂时、已有依据或较稳定');
    if (!['experience', 'reflection', 'correction'].includes(String(item.basis))) throw new Error('关系变化须区分新经历、重新理解和纠正');
    const update: RelationshipUpdate = {
      subject: text(item.subject, '对象名称', 100), aspect: item.aspect as RelationshipAspect,
      view: text(item.view, '当前看法', 1600), reason: text(item.reason, '变化缘由', 1200),
      confidence: item.confidence as RelationshipUpdate['confidence'], basis: item.basis as RelationshipUpdate['basis'],
    };
    for (const key of ['domain', 'revises', 'expectation','limits'] as const) if (item[key] !== undefined) update[key] = text(item[key], key, key === 'domain' ? 120 : 1600);
    if (item.stance !== undefined) {
      if (typeof item.stance !== 'number' || !Number.isFinite(item.stance) || item.stance < -1 || item.stance > 1) throw new Error('关系倾向须为 -1 至 1 的有限数字');
      update.stance = item.stance;
    }
    if (item.evidence !== undefined) update.evidence = validateNaturalEvidence(item.evidence, '关系变化依据');
    if (item.counterEvidence !== undefined) update.counterEvidence = validateNaturalEvidence(item.counterEvidence, '关系判断反例');
    if (update.basis === 'correction' && !update.revises) throw new Error('纠正须指出同对象同方面的旧看法原文');
    const slot = hash([normalized(update.subject), update.aspect, normalized(update.domain ?? '')]);
    if (slots.has(slot)) throw new Error('同一回合不能对同对象同方面同领域重复更新');
    slots.add(slot); return update;
  });
}

export function initializeRelationshipStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS relationship_subjects (subject_id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS relationship_aliases (name_key TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES relationship_subjects(subject_id));
    CREATE TABLE IF NOT EXISTS relationship_journal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, dedup TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL REFERENCES runs(id), event_id TEXT NOT NULL REFERENCES events(id),
      subject_id TEXT NOT NULL REFERENCES relationship_subjects(subject_id), subject TEXT NOT NULL,
      aspect TEXT NOT NULL, domain TEXT NOT NULL, view TEXT NOT NULL, reason TEXT NOT NULL,
      confidence TEXT NOT NULL, basis TEXT NOT NULL, expectation TEXT, stance REAL,
      occurred_at INTEGER NOT NULL, source_ids TEXT NOT NULL, source_versions TEXT NOT NULL,
      evidence_keys TEXT NOT NULL, replaces_seq INTEGER REFERENCES relationship_journal(seq)
    );
    CREATE INDEX IF NOT EXISTS relationship_slot ON relationship_journal(subject_id,aspect,domain,occurred_at,seq);
    CREATE TABLE IF NOT EXISTS relationship_legacy_receipts (
      event_id TEXT PRIMARY KEY REFERENCES events(id), evidence_key TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL REFERENCES runs(id), source_ids TEXT NOT NULL, delta TEXT NOT NULL, occurred_at INTEGER NOT NULL
    );
  `);
  const columns = new Set((store.db.prepare('PRAGMA table_info(relationship_journal)').all() as {name:string}[]).map(row=>row.name));
  if(!columns.has('limits'))store.db.exec('ALTER TABLE relationship_journal ADD COLUMN limits TEXT');
  if(!columns.has('counter_source_ids'))store.db.exec("ALTER TABLE relationship_journal ADD COLUMN counter_source_ids TEXT NOT NULL DEFAULT '[]'");
}
function assertRun(store: Store, runId: string, eventId: string, at: number): void {
  const run = store.db.prepare('SELECT event_id,status,purpose,started_at,finished_at FROM runs WHERE id=?').get(runId) as {event_id:string;status:string;purpose:string;started_at:number;finished_at:number|null}|undefined;
  if (!run || run.event_id !== eventId || run.purpose !== 'character' || !['running', 'completed'].includes(run.status)
    || run.started_at > at || (run.finished_at !== null && run.finished_at > at)) throw new Error('关系变化只能来自当前可提交的角色回合');
}
function identity(store: Store, subject: string, bindings?: Record<string, string>): { id: string; name: string; aliases: string[] } {
  const name = normalized(subject);
  const matching = Object.entries(bindings ?? {}).filter(([key]) => normalized(key) === name);
  const bound = [...new Set(matching.map(([, id]) => text(id, '对象绑定', 240)))];
  if (bound.length > 1) throw new Error('对象名称有歧义，不能猜测人物身份');
  const prior = store.db.prepare('SELECT subject_id FROM relationship_aliases WHERE name_key=?').get(name) as {subject_id:string}|undefined;
  if (bindings && !bound.length && !prior) throw new Error('关系对象必须是已知的自然名称，不能猜测陌生人物身份');
  if (prior && bound[0] && prior.subject_id !== bound[0]) throw new Error('对象名称已绑定另一身份，不能跨人物改写');
  const id = bound[0] ?? prior?.subject_id ?? `named:${hash(name)}`;
  const aliases = [...new Set([name, ...Object.entries(bindings ?? {}).filter(([, value]) => value === id).map(([key]) => normalized(key))])];
  for (const alias of aliases) {
    const existing = store.db.prepare('SELECT subject_id FROM relationship_aliases WHERE name_key=?').get(alias) as {subject_id:string}|undefined;
    if (existing && existing.subject_id !== id) throw new Error('别名已绑定另一身份，不能合并不同人物');
  }
  const existing = store.db.prepare('SELECT name FROM relationship_subjects WHERE subject_id=?').get(id) as {name:string}|undefined;
  return { id, name: existing?.name ?? subject, aliases };
}
function sourceVersion(evidence: NonNullable<ReturnType<typeof resolveFullMemoryEvidence>>): string {
  return hash([evidence.kind, evidence.at, evidence.text, evidence.sourceEventId, evidence.aliasOf ?? null]);
}
function evidence(store: Store, sourceIds: string[], at: number, currentUserEventId?: string) {
  if (!Array.isArray(sourceIds) || sourceIds.length > 128 || sourceIds.some(id => typeof id !== 'string' || !id || id.length > 240)) throw new Error('关系变化的经历依据无效');
  const ids = [...new Set(sourceIds)].sort(), versions: Record<string, string> = {}, keys = new Set<string>(), experienceKeys=new Set<string>();
  for (const id of ids) {
    const source = resolveFullMemoryEvidence(store, id, at, currentUserEventId);
    if (!source) throw new Error('关系变化引用了未感知、已遗忘或不可用的经历');
    versions[id] = sourceVersion(source);
    // An event and its different views/aliases are one occurrence, not fresh social feedback.
    const key=source.sourceEventId ? `event:${source.sourceEventId}` : source.aliasOf ?? source.id;
    keys.add(key);
    if(['perception','user_message','observation','life','world','tool_result','embodied'].includes(source.kind))experienceKeys.add(key);
  }
  return { ids, versions, keys: [...keys].sort(), experienceKeys:[...experienceKeys].sort() };
}
function acceptedRows(store: Store, at: number): JournalRow[] {
  return store.db.prepare(`SELECT j.* FROM relationship_journal j JOIN runs r ON r.id=j.run_id
    WHERE j.occurred_at<=? AND r.status='completed' AND r.finished_at<=? ORDER BY j.occurred_at DESC,j.seq DESC`).all(at, at) as unknown as JournalRow[];
}
function sameSlot(row: JournalRow, subjectId: string, aspect: RelationshipAspect, domain: string) { return row.subject_id === subjectId && row.aspect === aspect && row.domain === domain; }
function visible(store: Store, row: JournalRow, at: number, currentUserEventId?: string, automatic = false): boolean {
  const ids = JSON.parse(row.source_ids) as string[], versions = JSON.parse(row.source_versions) as Record<string, string>;
  return ids.length > 0 && ids.every(id => {
    const source = resolveFullMemoryEvidence(store, id, at, currentUserEventId);
    return !!source && sourceVersion(source) === versions[id] && (!automatic || sourceAllowsAutomaticRecall(store, id, at));
  });
}

/** Append only. Caller includes this in the state commit transaction; no model or file work. */
export function commitRelationships(store: Store, raw: RelationshipUpdate[], context: RelationshipCommitContext, at: number): number {
  const updates = validateRelationshipUpdates(raw); if (!updates.length) return 0;
  time(at); assertRun(store, context.runId, context.triggerEventId, at);
  if (!Array.isArray(context.sourcesByUpdate) || context.sourcesByUpdate.length !== updates.length) throw new Error('每一项关系变化必须单独解析经历依据');
  const rows = acceptedRows(store, at); let count = 0;
  if(context.counterSourcesByUpdate&&context.counterSourcesByUpdate.length!==updates.length)throw new Error('每一项关系反例必须单独解析经历依据');
  const pending: Array<{update: RelationshipUpdate; entity: ReturnType<typeof identity>; domain: string; source: ReturnType<typeof evidence>; counterIds:string[]; replaces: number|null; dedup:string}> = [];
  const claimed = new Set<string>();
  for (const [index, update] of updates.entries()) {
    const entity = identity(store, update.subject, context.subjectBindings), domain = normalized(update.domain ?? '');
    const slot = hash([entity.id, update.aspect, domain]);
    if (claimed.has(slot)) throw new Error('同一人物的不同别名不能重复更新同一关系方面');
    claimed.add(slot);
    const history = rows.filter(row => sameSlot(row, entity.id, update.aspect, domain)), latest = history[0];
    const supplied = evidence(store, context.sourcesByUpdate[index], at, context.currentUserEventId);
    if(update.counterEvidence?.length&&!context.counterSourcesByUpdate?.[index]?.length)throw new Error('关系反例须独立绑定已实际展开的经历');
    const counter=evidence(store,context.counterSourcesByUpdate?.[index]??[],at,context.currentUserEventId);
    const suppliedTogether=evidence(store,[...supplied.ids,...counter.ids],at,context.currentUserEventId);
    // Repeating an interpretation is not a new piece of social evidence. A
    // changed confidence/score or quote of our own revised view cannot bypass
    // this. New experience with the same meaning can still carry fresh evidence.
    const dedup = hash([entity.id, update.aspect, domain, update.view, update.reason, update.basis,
      update.expectation ?? null, update.limits??null, counter.keys, update.basis === 'experience' ? suppliedTogether.experienceKeys : []]);
    if (store.db.prepare('SELECT 1 FROM relationship_journal WHERE dedup=?').get(dedup)) continue;
    if (update.basis === 'experience') {
      if (!suppliedTogether.ids.length) throw new Error('新的关系经历必须引用真正感知到的材料');
      if (!suppliedTogether.experienceKeys.length) throw new Error('自己的心理、说话、梦与判断不能伪装成新的对方反馈；重新理解应使用 reflection');
      const seen = new Set(history.flatMap(row => JSON.parse(row.evidence_keys) as string[]));
      if (suppliedTogether.experienceKeys.every(key => seen.has(key))) continue;
    }
    if (update.revises) {
      if (!latest || !latest.view.includes(update.revises) || !visible(store, latest, at, context.currentUserEventId)) throw new Error('修订只能指向同对象、同方面、同领域当前仍可回想的旧看法');
    } else if (update.basis === 'reflection' && latest) throw new Error('重新理解已有关系时须指出当前旧看法的原文');
    let source = suppliedTogether;
    if (update.basis !== 'experience' && latest) {
      // The new paragraph can quote the old view. Keep its provenance so a later
      // forgetting decision cannot leak through a rephrased interpretation.
      if (!visible(store, latest, at, context.currentUserEventId)) throw new Error('已不可回想的关系判断不能作为重新理解的材料');
      source = evidence(store, [...source.ids, ...JSON.parse(latest.source_ids) as string[]], at, context.currentUserEventId);
    }
    if (!source.ids.length) throw new Error('关系判断须基于实际已知经历，不能凭空生成');
    const inheritedCounter=update.basis!=='experience'&&latest?JSON.parse(latest.counter_source_ids??'[]') as string[]:[];
    pending.push({ update, entity, domain, source, counterIds:[...new Set([...counter.ids,...inheritedCounter])], replaces: latest?.seq ?? null, dedup });
  }
  const insert = store.db.prepare(`INSERT INTO relationship_journal
    (dedup,run_id,event_id,subject_id,subject,aspect,domain,view,reason,confidence,basis,expectation,stance,occurred_at,source_ids,source_versions,evidence_keys,replaces_seq,limits,counter_source_ids)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const {update,entity,domain,source,counterIds,replaces,dedup} of pending) {
    store.db.prepare('INSERT OR IGNORE INTO relationship_subjects(subject_id,name) VALUES (?,?)').run(entity.id, entity.name);
    for (const alias of entity.aliases) store.db.prepare('INSERT OR IGNORE INTO relationship_aliases(name_key,subject_id) VALUES (?,?)').run(alias, entity.id);
    insert.run(dedup, context.runId, context.triggerEventId, entity.id, entity.name, update.aspect, domain, update.view, update.reason,
      update.confidence, update.basis, update.expectation ?? null, update.stance ?? null, at, JSON.stringify(source.ids), JSON.stringify(source.versions), JSON.stringify(source.experienceKeys), replaces,update.limits??null,JSON.stringify(counterIds));
    count++;
  }
  return count;
}
function surface(row: JournalRow): RelationshipView {
  return { subject: row.subject, aspect: row.aspect, ...(row.domain ? {domain:row.domain} : {}), view: row.view, reason: row.reason,
    confidence: row.confidence, basis: row.basis, ...(row.expectation === null ? {} : {expectation:row.expectation}),
    ...(row.limits ? {limits:row.limits} : {}),
    ...(row.stance === null ? {} : {stance:row.stance}), at: row.occurred_at };
}
function supportingExperiences(store:Store,row:JournalRow,at:number,currentUserEventId?:string):NonNullable<RelationshipView['evidenceOverview']>{
  const counterIds=new Set(JSON.parse(row.counter_source_ids??'[]') as string[]), seen=new Set<string>();
  const occurrence=(source:NonNullable<ReturnType<typeof resolveFullMemoryEvidence>>)=>source.sourceEventId||source.aliasOf||source.id;
  const material=(JSON.parse(row.source_ids) as string[]).map(id=>resolveFullMemoryEvidence(store,id,at,currentUserEventId)).filter((item):item is NonNullable<typeof item>=>!!item).sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id));
  const counterOccurrences=new Set(material.filter(item=>counterIds.has(item.id)).map(occurrence));
  const supporting:RelationshipExperience[]=[],counterexamples:RelationshipExperience[]=[];let omitted=0;
  for(const source of material){
    const key=occurrence(source);if(seen.has(key))continue;seen.add(key);
    const bucket=counterOccurrences.has(key)?counterexamples:supporting;if(bucket.length>=2){omitted++;continue;}
    const saved=store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(source.aliasOf??source.id) as {body:string}|undefined;
    const novel=saved?JSON.parse(saved.body):undefined;
    let content=novel?.text;
    if(!content&&source.id.startsWith('event:')){try{const body=JSON.parse(source.text);content=typeof body.text==='string'?body.text:Array.isArray(body.observations)?body.observations.map((item:{text?:unknown})=>typeof item.text==='string'?item.text:'').filter(Boolean).join('；'):undefined;}catch{/* Legacy material remains retrievable, not injected as JSON. */}}
    if(typeof content!=='string'||!content.trim()){omitted++;continue;}
    const kind:RelationshipExperience['kind']=source.kind==='user_message'||(source.kind==='perception'&&novel?.details?.sense==='hearing')?'their_words':['psychology','speech','dream'].includes(source.kind)?'my_interpretation':'observed';
    bucket.push({text:content.length>500?content.slice(0,500):content,at:source.at,kind,...(content.length>500?{excerpt:true}:{})});
  }
  return {supporting,counterexamples,omitted};
}
function boundedInteger(value: number|undefined, fallback: number, min: number, max: number, label: string) {
  const result = value ?? fallback; if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(`${label}超出范围`); return result;
}
export function relationshipContext(store: Store, query: string, at: number, options: {
  currentUserEventId?: string; maxBytes?: number; limit?: number; subjects?: string[];
} = {}): RelationshipContext {
  time(at); const maxBytes = boundedInteger(options.maxBytes, 6000, 128, 24_000, '关系上下文预算'), limit = boundedInteger(options.limit, 6, 1, 20, '关系条数');
  if (typeof query !== 'string' || query.length > 2000) throw new Error('关系查找文字过长');
  const subjectNames = options.subjects?.map(name => normalized(text(name, '对象名称', 100)));
  const subjectIds = subjectNames?.map(name => (store.db.prepare('SELECT subject_id FROM relationship_aliases WHERE name_key=?').get(name) as {subject_id:string}|undefined)?.subject_id);
  const latest = new Map<string, JournalRow>();
  for (const row of acceptedRows(store, at)) {
    const slot = hash([row.subject_id, row.aspect, row.domain]); if (!latest.has(slot)) latest.set(slot, row);
  }
  // Select the newest judgment before visibility filtering. A hidden correction
  // must never silently resurrect the older accusation as the current view.
  const candidates = [...latest.values()].filter(row => (!subjectIds || subjectIds.includes(row.subject_id)) && visible(store, row, at, options.currentUserEventId, true));
  candidates.sort((a,b) => evidenceScore(b.subject+' '+b.domain+' '+b.view,query)-evidenceScore(a.subject+' '+a.domain+' '+a.view,query) || b.occurred_at-a.occurred_at || b.seq-a.seq);
  const entries: RelationshipView[] = [];
  for (const row of candidates) {
    if (entries.length >= limit) break;
    const value = {...surface(row),evidenceOverview:supportingExperiences(store,row,at,options.currentUserEventId)};
    // Never cut away the caveat or basis to fit a relationship claim.
    if (Buffer.byteLength(JSON.stringify({entries:[...entries,value],omitted:candidates.length-entries.length-1})) > maxBytes) continue;
    entries.push(value);
  }
  return { entries, omitted: candidates.length - entries.length };
}

/** Explicit role recall. Admin raw audit below is a separate, never model-visible surface. */
export function relationshipHistory(store: Store, subject: string, at: number, options: { aspect?:RelationshipAspect;domain?:string;currentUserEventId?:string;limit?:number } = {}): RelationshipView[] {
  time(at); const limit = boundedInteger(options.limit, 20, 1, 100, '关系历史条数');
  const key = normalized(text(subject, '对象名称', 100));
  const id = (store.db.prepare('SELECT subject_id FROM relationship_aliases WHERE name_key=?').get(key) as {subject_id:string}|undefined)?.subject_id;
  return acceptedRows(store,at).filter(row=>row.subject_id===id && (!options.aspect||row.aspect===options.aspect)
    && (options.domain===undefined||row.domain===normalized(options.domain)) && visible(store,row,at,options.currentUserEventId)).slice(0,limit).map(surface);
}
export interface RelationshipRecallEntry extends RelationshipView { current:boolean; sourceIds:string[] }
export interface RelationshipRecallQuery {
  subject?:string; query?:string; aspect?:RelationshipAspect; domain?:string; mode?:'current'|'history'; offset?:number;limit?:number;
}
/** Deliberate recall may retrieve recall_only material, but never revoked or
 * stale sources. The current marker is computed before filtering/searching. */
export function queryRelationships(store:Store,args:RelationshipRecallQuery,at:number,options:{currentUserEventId?:string}={}):{
  entries:RelationshipRecallEntry[];total:number;hasMore:boolean;nextOffset?:number;
}{
  time(at);const offset=boundedInteger(args.offset,0,0,Number.MAX_SAFE_INTEGER,'关系回想位置'),limit=boundedInteger(args.limit,8,1,20,'关系回想条数');
  const subject=args.subject===undefined?undefined:normalized(text(args.subject,'对象名称',100));
  const query=args.query===undefined?'':text(args.query,'查找内容',500);
  if(!subject&&!query)throw new Error('关系回想需要对象名称或查找内容');
  if(args.aspect!==undefined&&!RELATIONSHIP_ASPECTS.includes(args.aspect))throw new Error('关系方面无效');
  const domain=args.domain===undefined?undefined:normalized(text(args.domain,'关系领域',120));
  const mode=args.mode??'current';if(!['current','history'].includes(mode))throw new Error('关系回想模式无效');
  const subjectId=subject?(store.db.prepare('SELECT subject_id FROM relationship_aliases WHERE name_key=?').get(subject) as {subject_id:string}|undefined)?.subject_id:undefined;
  const all=acceptedRows(store,at),heads=new Map<string,number>();
  for(const row of all){const key=hash([row.subject_id,row.aspect,row.domain]);if(!heads.has(key))heads.set(key,row.seq);}
  const current=(row:JournalRow)=>heads.get(hash([row.subject_id,row.aspect,row.domain]))===row.seq;
  const candidates=all.filter(row=>(!subject||row.subject_id===subjectId)&&(!args.aspect||row.aspect===args.aspect)&&(domain===undefined||row.domain===domain)
    &&(mode==='history'||current(row))&&visible(store,row,at,options.currentUserEventId)
    &&(!query||evidenceScore(`${row.subject} ${RELATIONSHIP_ASPECT_LABELS[row.aspect]} ${row.domain} ${row.view} ${row.reason} ${row.expectation??''}`,query)>0));
  if(query)candidates.sort((a,b)=>evidenceScore(`${b.subject} ${b.domain} ${b.view} ${b.reason}`,query)-evidenceScore(`${a.subject} ${a.domain} ${a.view} ${a.reason}`,query)||b.occurred_at-a.occurred_at||b.seq-a.seq);
  if(offset>candidates.length)throw new Error('关系回想结果已变化，请从头查找');
  const entries=candidates.slice(offset,offset+limit).map(row=>({...surface(row),evidenceOverview:supportingExperiences(store,row,at,options.currentUserEventId),current:current(row),sourceIds:JSON.parse(row.source_ids) as string[]}));
  const next=offset+entries.length,hasMore=next<candidates.length;
  return {entries,total:candidates.length,hasMore,...(hasMore?{nextOffset:next}:{})};
}
/** Resolve a quotation of the CURRENT judgment, never a similar old opinion. Host-only sources. */
export function resolveRelationshipSources(store: Store, reference: {subject:string;aspect:RelationshipAspect;domain?:string;view:string;at?:number}, at:number,
  options: {currentUserEventId?:string;subjectBindings?:Record<string,string>} = {}): string[] {
  time(at); const entity=identity(store,text(reference.subject,'对象名称',100),options.subjectBindings);
  if(!RELATIONSHIP_ASPECTS.includes(reference.aspect))throw new Error('关系方面无效');
  const view=text(reference.view,'关系判断原文',1600), domain=normalized(reference.domain??'');
  const latest=acceptedRows(store,at).find(row=>sameSlot(row,entity.id,reference.aspect,domain));
  if(!latest||latest.view!==view||(reference.at!==undefined&&latest.occurred_at!==reference.at)||!visible(store,latest,at,options.currentUserEventId))
    throw new Error('没有找到该对象该方面当前仍可回想的准确判断，请重新查看');
  return JSON.parse(latest.source_ids) as string[];
}
export function relationshipAudit(store: Store, options: {runId?:string;limit?:number;now?:number} = {}): Array<RelationshipView & {seq:number;runId:string;sourceIds:string[];replacesSeq:number|null;current:boolean;available:boolean;previousView?:string}> {
  const limit = boundedInteger(options.limit, 100, 1, 500, '关系审查条数');
  const now=options.now??Date.now();time(now);
  const current=new Map<string,number>();
  for(const row of acceptedRows(store,now)){const key=hash([row.subject_id,row.aspect,row.domain]);if(!current.has(key))current.set(key,row.seq);}
  const rows = store.db.prepare(`SELECT * FROM relationship_journal ${options.runId ? 'WHERE run_id=?' : ''} ORDER BY seq DESC LIMIT ?`).all(...(options.runId ? [options.runId,limit] : [limit])) as unknown as JournalRow[];
  return rows.map(row=>{
    const previous=row.replaces_seq===null?undefined:(store.db.prepare('SELECT view FROM relationship_journal WHERE seq=?').get(row.replaces_seq) as {view:string}|undefined)?.view;
    return {...surface(row),seq:row.seq,runId:row.run_id,sourceIds:JSON.parse(row.source_ids) as string[],replacesSeq:row.replaces_seq,
      current:current.get(hash([row.subject_id,row.aspect,row.domain]))===row.seq,available:visible(store,row,now),...(previous?{previousView:previous}:{})};
  });
}

/** Claim legacy numeric deltas only once per perceived evidence set or triggering event. No new opinions are invented. */
export function claimLegacyRelationshipDelta(store: Store, delta: {trust:number;familiarity:number;affinity:number}, context: {
  runId:string;triggerEventId:string;sourceIds:string[];currentUserEventId?:string;
}, at:number): typeof delta|undefined {
  time(at); assertRun(store,context.runId,context.triggerEventId,at);
  if (Object.keys(delta).length!==3 || Object.keys(delta).some(key=>!['trust','familiarity','affinity'].includes(key)) || Object.values(delta).some(value=>typeof value!=='number'||!Number.isFinite(value)||Math.abs(value)>1)) throw new Error('旧关系变化无效');
  if (Object.values(delta).every(value=>value===0)) return;
  const source=evidence(store,context.sourceIds,at,context.currentUserEventId); if(!source.ids.length)throw new Error('旧关系变化也须绑定已知经历');
  if(!source.experienceKeys.length)return;
  const key=hash(source.experienceKeys);
  if(store.db.prepare('SELECT 1 FROM relationship_legacy_receipts WHERE event_id=? OR evidence_key=?').get(context.triggerEventId,key))return;
  const used = new Set((store.db.prepare('SELECT source_ids FROM relationship_legacy_receipts').all() as {source_ids:string}[]).flatMap(row=>{
    try { return evidence(store,JSON.parse(row.source_ids) as string[],at,context.currentUserEventId).experienceKeys; }
    catch { return []; }
  }));
  if(source.experienceKeys.every(item=>used.has(item)))return;
  store.db.prepare('INSERT INTO relationship_legacy_receipts VALUES (?,?,?,?,?,?)').run(context.triggerEventId,key,context.runId,JSON.stringify(source.ids),JSON.stringify(delta),at);
  return {...delta};
}
