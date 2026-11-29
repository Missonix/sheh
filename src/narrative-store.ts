import type { Store } from './store.ts';
import type { NovelDraft, NovelEntry, NarrativeNPC, NarrativeMind, NarratorContext, NarratorDecision, PerceptionContext, PerceptionDecision, CharacterContext } from './narrative-types.ts';
import { effectiveSleeping, sleepSnapshot } from './sleep-state.ts';
import { validateNarratorDecision, validatePerceptionDecision, prepareNarratorPrompt } from './narrative.ts';
import { markSemanticDirty } from './semantic-store.ts';
import { MIND_FIELDS, isFreshPerceptionSource, narrativeTimeContext, temporalReference, PERCEPTION_MAX_AGE_MS, narrativeSceneAt, NARRATION_MAX_AGE_MS } from './narrative-time.ts';
import { initializeTemporalStorage, isTemporallyTrusted } from './narrative-temporal-store.ts';
import { buildIntentionContext, projectIntentionMind, projectIntentionText } from './narrative-intentions.ts';
import { messageIsRead, messageAwareness, notificationEnvironment } from './message-awareness.ts';
import { initializeActionOutcomes, pendingEmbodiedActions, assertPendingActionOutcomes, commitActionOutcomes, perceiveActionOutcomes } from './action-outcomes.ts';

import { currentConversation } from './conversation.ts';
import { resolveFullMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall, memorySourceIsRevoked } from './memory-lifecycle.ts';

const KINDS = ['world','npc_action','npc_thought','perception','psychology','speech','embodied','tool_request','tool_result','user_message','delivery','reminder','dream','migration'];
const AUTHORS = ['narrator','perception','character','user','runtime'];
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>`${JSON.stringify(key)}:${canonical(v)}`).join(',')}}`;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Novel entries must contain JSON data');
  return serialized;
}
function string(value: unknown, label: string, max: number): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`${label} must be nonempty text of at most ${max} characters`);
}
function integer(value: unknown, label: string, min = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < min) throw new Error(`${label} must be an integer >= ${min}`);
}
function bounded<T>(values: T[], byteLimit: number, count = 100): T[] {
  let bytes = 0; const result: T[] = [];
  for (const value of values) {
    const size = Buffer.byteLength(JSON.stringify(value));
    if (result.length >= count || bytes + size > byteLimit) continue;
    result.push(value); bytes += size;
  }
  return result;
}
function read(row: {seq:number;body:string}): NovelEntry { return { ...JSON.parse(row.body), seq: row.seq }; }

export function initializeNarrativeStorage(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS narrative_entries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,occurred_at INTEGER NOT NULL,
    source_event_id TEXT NOT NULL,author TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS novel_time ON narrative_entries(occurred_at,seq);
  CREATE INDEX IF NOT EXISTS novel_source ON narrative_entries(source_event_id);
  CREATE TABLE IF NOT EXISTS narrative_known_cast (
    id TEXT PRIMARY KEY,name TEXT NOT NULL,first_seen_seq INTEGER NOT NULL,last_seen_seq INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS novel_no_update BEFORE UPDATE ON narrative_entries BEGIN SELECT RAISE(ABORT,'Novel ledger is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS novel_no_delete BEFORE DELETE ON narrative_entries BEGIN SELECT RAISE(ABORT,'Novel ledger is append-only'); END;`);
  initializeTemporalStorage(store);
  initializeActionOutcomes(store);
}

/** Append exactly once. The caller owns any encompassing turn transaction. */
export function appendNovel(store: Store, draft: NovelDraft): NovelEntry {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft) || Object.keys(draft).some(key=>!['id','at','sourceEventId','author','kind','text','actorId','knownBy','sourceIds','details'].includes(key))) throw new Error('Invalid novel draft fields');
  string(draft.id, 'id', 240); string(draft.sourceEventId, 'sourceEventId', 160); string(draft.text, 'text', 24_000); integer(draft.at, 'at');
  if (!AUTHORS.includes(draft.author) || !KINDS.includes(draft.kind)) throw new Error('Invalid novel author or kind');
  if (draft.actorId !== undefined) string(draft.actorId, 'actorId', 160);
  for (const key of ['knownBy', 'sourceIds'] as const) {
    if (!Array.isArray(draft[key]) || draft[key].length > 64 || new Set(draft[key]).size !== draft[key].length) throw new Error(`${key} must be a unique array with at most 64 items`);
    draft[key].forEach(value=>string(value, key, 240));
  }
  if (draft.kind === 'npc_thought' && (!draft.actorId || draft.knownBy.length !== 1 || draft.knownBy[0] !== draft.actorId)) throw new Error('NPC thoughts must stay private to their actor');
  if (draft.details !== undefined && (!draft.details || typeof draft.details !== 'object' || Array.isArray(draft.details))) throw new Error('details must be an object');
  const body = canonical(draft);
  if (Buffer.byteLength(body) > 96_000) throw new Error('Novel entry exceeds the 96000-byte record limit');
  const existing = store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(draft.id) as {seq:number;body:string}|undefined;
  if (existing) {
    if (existing.body !== body) throw new Error('Novel entry ID already exists with different content');
    return read(existing);
  }
  const result = store.db.prepare('INSERT INTO narrative_entries(id,occurred_at,source_event_id,author,kind,body) VALUES (?,?,?,?,?,?)').run(draft.id,draft.at,draft.sourceEventId,draft.author,draft.kind,body);
  if(draft.knownBy.includes('character')&&['psychology','speech','user_message','perception'].includes(draft.kind))markSemanticDirty(store,draft.at);
  return read({seq:Number(result.lastInsertRowid),body});
}

/** Cursors are ledger sequence numbers. Every page is returned in chronological append order. */
export function novelEntries(store: Store, options: {limit?:number;after?:number;before?:number} = {}): NovelEntry[] {
  const limit = options.limit ?? 100; integer(limit, 'limit', 1);
  if (limit > 1000) throw new Error('Novel page limit must not exceed 1000');
  if (options.after !== undefined) integer(options.after, 'after');
  if (options.before !== undefined) integer(options.before, 'before', 1);
  const ascending = options.after !== undefined;
  const rows = store.db.prepare(`SELECT seq,body FROM narrative_entries WHERE seq>? AND seq<? ORDER BY seq ${ascending?'ASC':'DESC'} LIMIT ?`).all(options.after??0,options.before??Number.MAX_SAFE_INTEGER,limit) as {seq:number;body:string}[];
  return (ascending ? rows : rows.reverse()).map(read);
}

export function narrativeMind(store: Store, now: number): NarrativeMind {
  const previous = store.get<NarrativeMind>('narrative_mind');
  const mind: NarrativeMind = previous ? structuredClone(previous) : { focus:'', intentions:[], location:'', updatedAt:now, drives:{curiosity:0.5,shareDesire:0.5,socialNeed:0.5} };
  if(MIND_FIELDS.every(field=>mind.confirmedAt&&Object.hasOwn(mind.confirmedAt,field)))return mind;
  // Old updatedAt was rewritten even by unrelated thoughts. Recover the last
  // actual field change from committed turns, never upgrade old prose to now.
  const recovered: Partial<Record<typeof MIND_FIELDS[number], {value:unknown;at:number}>>={};
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  const cutoffAt=(store.db.prepare('SELECT occurred_at FROM narrative_entries WHERE seq=?').get(cutoff) as {occurred_at:number}|undefined)?.occurred_at??-1;
  for(const row of store.db.prepare("SELECT decision,finished_at FROM runs WHERE purpose='character' AND status='completed' AND finished_at>? AND finished_at<=? AND decision IS NOT NULL ORDER BY finished_at,rowid").iterate(cutoffAt,now) as Iterable<{decision:string;finished_at:number}>){
    let psychology:any;try{psychology=JSON.parse(row.decision).turn?.psychology;}catch{continue;}
    if(!psychology||typeof psychology!=='object')continue;
    for(const field of MIND_FIELDS){
      const value=psychology[field];
      if(value===undefined)continue;
      if(!recovered[field]||canonical(value)!==canonical(recovered[field]!.value)||psychology.confirmFields?.includes(field))recovered[field]={value,at:row.finished_at};
    }
  }
  mind.confirmedAt={...mind.confirmedAt};
  for(const field of MIND_FIELDS){
    if(Object.hasOwn(mind.confirmedAt,field))continue;
    const found=recovered[field];
    mind.confirmedAt[field]=found&&canonical(found.value)===canonical(mind[field])?found.at:null;
  }
  return mind;
}
function cast(store: Store): NarrativeNPC[] { return store.get<NarrativeNPC[]>('narrative_cast') ?? []; }
function eligible(store: Store, entry: NovelEntry, now: number, currentUserEventId?: string): boolean {
  if (entry.at > now || entry.seq <= (store.get<number>('narrative_context_cutoff') ?? 0)) return false;
  if (memorySourceIsRevoked(store,entry.id)) return false;
  if (!isTemporallyTrusted(store,entry.id)) return false;
  const source=store.db.prepare('SELECT kind,status FROM events WHERE id=?').get(entry.sourceEventId) as {kind:string;status:string}|undefined;
  if(source?.kind==='user_message'){
    if(!messageIsRead(store,entry.sourceEventId,now))return false;
    if(source.status!=='done'&&entry.sourceEventId!==currentUserEventId){
      const batch=messageAwareness(store,entry.sourceEventId)?.readBatchId,currentBatch=currentUserEventId?messageAwareness(store,currentUserEventId)?.readBatchId:undefined;
      if(!batch||batch.startsWith('direct:')||batch!==currentBatch)return false;
    }
  }
  if(source?.kind==='tool_result'&&['unperceived','superseded'].includes(source.status))return false;
  // Recall lookups are delivered through their current tool event only. Replaying
  // old bodies here would reintroduce edited or revoked evidence and self-knowledge.
  if(entry.kind==='tool_result'&&['list_cognition','search_cognition','read_cognition','search_experiences','read_experience','search_understandings','read_understanding','recall_relationships','recall_continuity'].includes(String(entry.details?.tool)))return false;
  if(entry.kind==='tool_result'&&entry.details?.tool==='read_messages'){
    // Nonempty reads already have per-message acquisition records. Keeping the
    // receipt's combined body would expose later pending batches through a
    // tool event with no user-message boundary. Inspect the authoritative event
    // because the ledger's display output may itself be a truncated preview.
    const raw=store.db.prepare("SELECT body FROM events WHERE id=? AND kind='tool_result'").get(entry.sourceEventId) as {body:string}|undefined;
    const result=raw?JSON.parse(raw.body):entry.details;
    if(result.status==='succeeded'&&Array.isArray(result.output?.messages)&&result.output.messages.length)return false;
  }
  const message = store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(entry.sourceEventId) as {id:number}|undefined;
  // Private psychology or speech produced for a later input can leak that input just as its raw text can.
  if (currentUserEventId && message) {
    const current = store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in' ORDER BY id LIMIT 1").get(currentUserEventId) as {id:number}|undefined;
    if (!current || message.id > current.id) return false;
  }
  if (entry.kind === 'user_message') {
    if(store.db.prepare('SELECT 1 FROM narrative_entries WHERE id=?').get(`message-read:${entry.sourceEventId}`))return false;
    const event = store.db.prepare('SELECT status FROM events WHERE id=?').get(entry.sourceEventId) as {status:string}|undefined;
    if (event && event.status !== 'done' && entry.sourceEventId !== currentUserEventId) return false;
    if (message && message.id <= (store.get<number>('context_cutoff') ?? 0)) return false;
  }
  return true;
}
function recent(store: Store, now: number, currentUserEventId?: string): NovelEntry[] {
  return novelEntries(store,{limit:300}).filter(entry=>eligible(store,entry,now,currentUserEventId));
}
/** A rebuildable index of identities explicitly encountered in perception prose, never author biography. */
export function rebuildNarrativeKnowledge(store: Store, now=Date.now()): void {
  store.db.prepare('DELETE FROM narrative_known_cast').run();
  store.set('narrative_knowledge_cursor',store.get<number>('narrative_context_cutoff')??0);
  store.set('narrative_knowledge_cutoff',store.get<number>('narrative_context_cutoff')??0);
  store.set('narrative_knowledge_at',now);
  updateKnowledge(store,now);
}
function updateKnowledge(store: Store, now:number): void {
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  if(store.get<number>('narrative_knowledge_cutoff')!==cutoff || now<(store.get<number>('narrative_knowledge_at')??0)){store.db.prepare('DELETE FROM narrative_known_cast').run();store.set('narrative_knowledge_cursor',cutoff);store.set('narrative_knowledge_cutoff',cutoff);}
  const cursor=store.get<number>('narrative_knowledge_cursor')??cutoff;
  const members=new Map(cast(store).map(member=>[member.id,member]));
  let firstFuture=Number.MAX_SAFE_INTEGER;
  for(const row of store.db.prepare("SELECT seq,body FROM narrative_entries WHERE seq>? AND kind='perception' ORDER BY seq").iterate(cursor) as Iterable<{seq:number;body:string}>){
    const entry=read(row);if(!entry.knownBy.includes('character')||!isTemporallyTrusted(store,entry.id))continue;
    if(entry.at>now){firstFuture=Math.min(firstFuture,entry.seq);continue;}
    const actors=entry.details?.actorIds;
    if(!Array.isArray(actors))continue;
    for(const id of actors){
      if(typeof id!=='string'||!members.has(id))continue;
      const member=members.get(id)!;
      const learned=entry.text.includes(member.name)?member.name:'';
      store.db.prepare(`INSERT INTO narrative_known_cast(id,name,first_seen_seq,last_seen_seq) VALUES (?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE narrative_known_cast.name END,last_seen_seq=excluded.last_seen_seq`).run(id,learned,entry.seq,entry.seq);
    }
  }
  const tail=Number((store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM narrative_entries').get() as {n:number}).n);
  store.set('narrative_knowledge_cursor',Math.min(tail,firstFuture-1));
  store.set('narrative_knowledge_at',now);
}
function knownCast(store: Store, now:number, query='', currentUserEventId?:string): NarrativeNPC[] {
  updateKnowledge(store,now);
  const rows=store.db.prepare("SELECT id,name FROM narrative_known_cast ORDER BY CASE WHEN name<>'' AND instr(?,name)>0 THEN 1 ELSE 0 END DESC,last_seen_seq DESC LIMIT 200").all(query) as {id:string;name:string}[];
  if(!rows.length)return [];
  const members=new Map(rows.map(member=>[member.id,member])),latest=new Map<string,NovelEntry>(),names=new Map<string,string>();
  // The index is a lookup hint, never authority to retain a revoked name. One
  // streaming pass serves every person, including encounters outside recent().
  for(const row of store.db.prepare("SELECT seq,body FROM narrative_entries WHERE kind='perception' AND seq>? AND occurred_at<=? ORDER BY seq DESC").iterate(store.get<number>('narrative_context_cutoff')??0,now) as Iterable<{seq:number;body:string}>){
    const entry=read(row),actors=entry.details?.actorIds;
    if(!Array.isArray(actors)||entry.details?.messageAcquisition===true)continue;
    const relevant=actors.filter((id):id is string=>typeof id==='string'&&members.has(id)&&(!latest.has(id)||Boolean(members.get(id)!.name&&!names.has(id))));
    if(!relevant.length||!eligible(store,entry,now,currentUserEventId)||!sourceAllowsAutomaticRecall(store,entry.id,now)||!resolveFullMemoryEvidence(store,entry.id,now,currentUserEventId))continue;
    for(const id of relevant){
      if(!latest.has(id))latest.set(id,entry);
      const name=members.get(id)!.name;
      if(name&&entry.text.includes(name))names.set(id,name);
    }
    if(rows.every(member=>latest.has(member.id)&&(!member.name||names.has(member.id))))break;
  }
  return bounded(rows.flatMap(member=>{
    const entry=latest.get(member.id);if(!entry)return [];
    const at=new Date(narrativeSceneAt(entry)).toLocaleString('sv-SE',{timeZone:store.persona.timezone,hour12:false});
    const excerpt=entry.text.length>700?entry.text.slice(0,700)+'…（见闻节选）':entry.text;
    // This is exactly what was perceived then, not a biography or proof that
    // every remembered person is physically present in the current scene.
    return [{id:member.id,name:names.get(member.id)||'尚未得知姓名的人',description:`${at}，当时感知到：${excerpt}`}];
  }),16_000,200);
}
function privateCast(store: Store, entries: NovelEntry[], now:number): NarrativeNPC[] {
  const observedIds = new Set<string>();
  for (const entry of entries) {
    if (entry.actorId?.startsWith('npc_')) observedIds.add(entry.actorId);
    const actors = entry.details?.actorIds;
    if (Array.isArray(actors)) actors.filter(actor=>typeof actor==='string').forEach(actor=>observedIds.add(actor));
    if (typeof entry.details?.to === 'string') observedIds.add(entry.details.to);
  }
  const previouslyKnown=new Map(knownCast(store,now).map(member=>[member.id,member]));
  return bounded(cast(store).filter(member=>observedIds.has(member.id)).map(member=>previouslyKnown.get(member.id)??{id:member.id,name:'尚未得知姓名的人',description:''}),6000,40);
}

export function narratorContext(store: Store, now: number, reason: string, previousError?: string): NarratorContext {
  const conversation=currentConversation(store);
  const anchors=conversation?.status==='wait_event'&&conversation.waitingFor==='world'&&conversation.worldWait?conversation.worldWait.anchors:[];
  const pending=pendingEmbodiedActions(store,now,24,anchors);
  const history=recent(store,now),seen=new Set(history.map(entry=>entry.id));
  for(const item of pending){if(seen.has(item.id))continue;const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(item.id) as {seq:number;body:string}|undefined;
    if(row){const entry=read(row);if(eligible(store,entry,now))history.push(entry);}}
  history.sort((a,b)=>b.seq-a.seq);
  const available=new Set(history.map(entry=>entry.id));
  const candidates=pending.filter(item=>available.has(item.id));
  const primary=candidates.filter(item=>anchors.includes(item.id)).slice(0,3);
  const latest=[...candidates].sort((a,b)=>b.startedAt-a.startedAt||history.findIndex(entry=>entry.id===a.id)-history.findIndex(entry=>entry.id===b.id))[0];
  if(latest&&!primary.some(item=>item.id===latest.id)&&primary.length<3)primary.push(latest);
  // Always reserve an older least-reviewed attempt beside the current wait.
  const oldest=[...candidates].filter(item=>!primary.some(focus=>focus.id===item.id)).sort((a,b)=>(a.lastReviewedAt??-1)-(b.lastReviewedAt??-1)||(a.reviewRevision??0)-(b.reviewRevision??0)||a.startedAt-b.startedAt)[0];
  const focus=[...primary,...(oldest?[oldest]:[])],focusIds=new Set(focus.map(item=>item.id)),pendingIds=new Set(pending.map(item=>item.id));
  const ordered=[...focus.map(item=>history.find(entry=>entry.id===item.id)!),...history.filter(entry=>!focusIds.has(entry.id)&&pendingIds.has(entry.id)),...history.filter(entry=>!pendingIds.has(entry.id))];
  const chapters=bounded(ordered,42_000,100).sort((a,b)=>a.seq-b.seq);
  const shown=new Set(chapters.map(entry=>entry.id)),pendingActions=pending.filter(item=>shown.has(item.id));
  const actionFocus=focus.filter(item=>shown.has(item.id)).map(item=>item.id);
  const originalMind=narrativeMind(store,now),intentionContext=buildIntentionContext(store,now,originalMind,chapters);
  const mind=projectIntentionMind(originalMind,intentionContext),rest=sleepSnapshot(store,now);
  const lastSceneAt=latestSceneAt(store,now,['world','npc_action','perception','embodied']);
  const lastExternalAt=latestSceneAt(store,now,['world','npc_action']);
  const continuityAt=narrativeContinuityAt(store,now);
  return { instanceId:store.config.id,now,persona:store.persona,sleeping:effectiveSleeping(store,now),reason,
    chapters,pendingActions,actionFocus,continuity:projectIntentionText(store.get<string>('narrative_continuity')??'',intentionContext),cast:bounded(cast(store),16_000,80),mind,intentionContext,
    time:narrativeTimeContext(store.persona.timezone,now,mind,lastSceneAt,lastExternalAt,continuityAt),
    rest:{...rest,reason:projectIntentionText(rest.reason,intentionContext)},
    ...(previousError?{previousError}:{}) };
}

function latestSceneAt(store:Store,now:number,kinds:string[],currentUserEventId?:string):number|null {
  const cutoff=store.get<number>('narrative_context_cutoff')??0;
  for(const row of store.db.prepare(`SELECT seq,body FROM narrative_entries WHERE seq>? AND occurred_at<=? AND kind IN (${kinds.map(()=>'?').join(',')}) ORDER BY occurred_at DESC,seq DESC`).iterate(cutoff,now,...kinds) as Iterable<{seq:number;body:string}>){
    const entry=read(row);if(eligible(store,entry,now,currentUserEventId))return narrativeSceneAt(entry);
  }
  return null;
}

function narrativeContinuityAt(store:Store,now:number):number|null {
  const sceneAt=store.get<number>('narrative_continuity_scene_at');
  if(Number.isSafeInteger(sceneAt)&&Number(sceneAt)>=0&&Number(sceneAt)<=now)return Number(sceneAt);
  const saved=store.get<number>('narrative_continuity_updated_at');
  if(typeof saved==='number'&&Number.isSafeInteger(saved)&&saved>=0&&saved<=now)return saved;
  const continuity=store.get<string>('narrative_continuity');
  if(!continuity)return null;
  // Migration reads only a successfully committed matching summary. Empty old
  // context or an unmatched hand edit has an unknown time, not today's date.
  for(const row of store.db.prepare("SELECT decision,finished_at FROM runs WHERE purpose='narrator' AND status='completed' AND finished_at<=? AND decision IS NOT NULL ORDER BY finished_at DESC,rowid DESC").iterate(now) as Iterable<{decision:string;finished_at:number}>){
    try{if(JSON.parse(row.decision).continuity===continuity)return row.finished_at;}catch{}
  }
  return null;
}

export function perceptionContext(store: Store, now: number, sourceIds: string[], previousError?: string): PerceptionContext {
  if (!Array.isArray(sourceIds) || sourceIds.length > 64 || new Set(sourceIds).size !== sourceIds.length) throw new Error('Perception source IDs must be a unique list');
  const candidates: NovelEntry[] = [];
  const expiredCandidates: NonNullable<PerceptionContext['expiredCandidates']> = [];
  for (const id of sourceIds) {
    string(id,'sourceId',240);
    const row = store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as {seq:number;body:string}|undefined;
    if (!row) throw new Error('Perception source does not exist in the novel ledger');
    const entry = read(row);
    if (eligible(store,entry,now) && ['world','npc_action'].includes(entry.kind)) {
      if(isFreshPerceptionSource(narrativeSceneAt(entry),now))candidates.push(entry);
      else expiredCandidates.push({id:entry.id,timing:temporalReference(narrativeSceneAt(entry),now,store.persona.timezone,PERCEPTION_MAX_AGE_MS)});
    }
  }
  const selected = bounded(candidates.reverse(),32_000,32).reverse();
  const originalMind=narrativeMind(store,now),intentionContext=buildIntentionContext(store,now,originalMind,recent(store,now));
  const mind=projectIntentionMind(originalMind,intentionContext),rest=sleepSnapshot(store,now);
  return {instanceId:store.config.id,now,persona:store.persona,sleeping:effectiveSleeping(store,now),candidates:selected,cast:privateCast(store,selected,now),mind:{focus:mind.focus,location:mind.location},
    time:narrativeTimeContext(store.persona.timezone,now,mind,latestSceneAt(store,now,['perception','embodied']),latestSceneAt(store,now,['perception'])),
    candidateTiming:Object.fromEntries(selected.map(entry=>[entry.id,temporalReference(narrativeSceneAt(entry),now,store.persona.timezone,PERCEPTION_MAX_AGE_MS)])),expiredCandidates,
    rest:{...rest,reason:projectIntentionText(rest.reason,intentionContext)},intentionContext,
    ...(previousError?{previousError}:{})};
}

export function characterNarrativeContext(store: Store, now: number, currentUserEventId?: string): CharacterContext['narrative'] {
  const kinds = new Set(['perception','psychology','speech','embodied','tool_request','tool_result','user_message','delivery','reminder','dream']);
  const originalExperience = bounded(recent(store,now,currentUserEventId).filter(entry=>kinds.has(entry.kind)&&entry.knownBy.includes('character')).reverse(),36_000,100).reverse();
  const originalMind=narrativeMind(store,now),intentionContext=buildIntentionContext(store,now,originalMind,originalExperience,currentUserEventId);
  const mind=projectIntentionMind(originalMind,intentionContext),rest=sleepSnapshot(store,now);
  const recentExperience=originalExperience.map(entry=>entry.author==='character'?{...entry,text:projectIntentionText(entry.text,intentionContext)}:entry);
  return {mind,recentExperience,notificationEnvironment:notificationEnvironment(store),cast:knownCast(store,now,[mind.focus,...mind.intentions,...recentExperience.map(entry=>entry.text)].join('\n'),currentUserEventId),sleeping:effectiveSleeping(store,now),
    time:narrativeTimeContext(store.persona.timezone,now,mind,latestSceneAt(store,now,['perception','embodied'],currentUserEventId),latestSceneAt(store,now,['perception'],currentUserEventId)),rest:{...rest,reason:projectIntentionText(rest.reason,intentionContext)},intentionContext};
}

export function narrativeSnapshot(store: Store): {engine:'narrative';entries:NovelEntry[];mind:NarrativeMind;cast:NarrativeNPC[];continuity:string;nextEventAt:number|null;migration:unknown;error:unknown} {
  return {engine:'narrative',entries:novelEntries(store,{limit:100}),mind:narrativeMind(store,Date.now()),cast:cast(store),continuity:store.get<string>('narrative_continuity')??'',nextEventAt:store.get<number>('next_narrative_at')??null,migration:store.get('narrative_migration')??null,error:store.get('narrative_error')??null};
}

function validateCapturedSources(store:Store,ids:string[],captured:NovelEntry[],contextAt:number,now:number):void {
  if(now<contextAt)throw new Error('Narrative cannot commit before its context time');
  const supplied=new Map(captured.map(entry=>[entry.id,entry]));
  for(const id of ids){
    const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as {seq:number;body:string}|undefined;
    if(!row)throw new Error('Captured narrative source no longer exists');
    const actual=read(row),original=supplied.get(id);
    if(!original||canonical(actual)!==canonical(original))throw new Error('Captured narrative source does not match its immutable ledger entry');
    if(!eligible(store,actual,contextAt))throw new Error('Captured narrative source is outside the current memory cutoff or visibility');
  }
}

export function commitNarrator(store: Store, value: NarratorDecision, sourceEventId: string, runId: string, now: number, originalContext?:NarratorContext): string[] {
  string(runId,'runId',160); integer(now,'now');
  const key = `narrator_commit:${runId}`;
  const old = store.get<{ids:string[];decision:string}>(key);
  if (old) { if (old.decision !== canonical(value)) throw new Error('Narrator run already committed different content'); return old.ids; }
  const context = originalContext??narratorContext(store,now,'commit');
  if(now<context.now||now-context.now>NARRATION_MAX_AGE_MS)throw new Error('Narrator scene expired before commit; rebuild at the current clock instead of refreshing old events');
  const prepared=prepareNarratorPrompt(context);
  const decision = validateNarratorDecision(value,context,prepared.sourceIds);
  assertPendingActionOutcomes(store,decision.actionOutcomes??[],context.pendingActions??[]);
  validateCapturedSources(store,[...new Set([...decision.paragraphs.flatMap(paragraph=>paragraph.sourceIds),...(decision.actionOutcomes??[]).map(outcome=>outcome.attemptId)])],context.chapters,context.now,now);
  const updatedCast = new Map(cast(store).map(member=>[member.id,member]));
  decision.cast.forEach(member=>{if(updatedCast.has(member.id)&&updatedCast.get(member.id)!.name!==member.name)throw new Error('An existing NPC identity cannot be reassigned');updatedCast.set(member.id,member);});
  store.set('narrative_cast',[...updatedCast.values()]);
  const entries = decision.paragraphs.map(({witnessed,...paragraph},index)=>appendNovel(store,{id:`narrator:${runId}:${index}`,at:now,sourceEventId,author:'narrator',...paragraph,details:{temporal:{version:1,sceneAt:context.now,recordedAt:now},...(witnessed?.length?{witnessed}:{}),
    ...((decision.actionOutcomes??[]).some(outcome=>outcome.paragraphIndexes.includes(index))?{actionOutcomes:(decision.actionOutcomes??[]).filter(outcome=>outcome.paragraphIndexes.includes(index)).map(({attemptId,status})=>({attemptId,status}))}:{})}}));
  commitActionOutcomes(store,decision.actionOutcomes??[],entries,now);
  store.set('narrative_continuity',decision.continuity);
  store.set('narrative_continuity_updated_at',now);
  store.set('narrative_continuity_scene_at',context.now);
  store.set('next_narrative_at',now+Math.round(decision.nextEventMinutes*60_000));
  store.set('narrative_error',null);
  const ids = entries.filter(entry=>entry.kind!=='npc_thought').map(entry=>entry.id);
  store.set(key,{ids,decision:canonical(value)});
  return ids;
}

export function commitPerception(store: Store, value: PerceptionDecision, sourceEventId: string, runId: string, now: number, originalContext?:PerceptionContext): NovelEntry[] {
  string(runId,'runId',160); integer(now,'now');
  const key = `perception_commit:${runId}`;
  const old = store.get<{ids:string[];decision:string}>(key);
  if (old) {
    if (old.decision !== canonical(value)) throw new Error('Perception run already committed different content');
    return old.ids.map(id=>{const row=store.db.prepare('SELECT seq,body FROM narrative_entries WHERE id=?').get(id) as {seq:number;body:string}|undefined;if(!row)throw new Error('Committed perception entry is missing');return read(row);});
  }
  const sourceIds = [...new Set(value.observations.flatMap(observation=>observation.sourceIds))];
  const context = originalContext??perceptionContext(store,now,sourceIds);
  const decision = validatePerceptionDecision(value,context);
  validateCapturedSources(store,sourceIds,context.candidates,context.now,now);
  if(context.candidates.some(entry=>sourceIds.includes(entry.id)&&!isFreshPerceptionSource(narrativeSceneAt(entry),now)))throw new Error('Perception source expired before commit; keep the source as history and rebuild the current scene');
  const observed = decision.observations.map((observation,index)=>{
    const actorIds = [...new Set(context.candidates.filter(entry=>observation.sourceIds.includes(entry.id)).map(entry=>entry.actorId).filter((id):id is string=>Boolean(id)))];
    const originalAt=Math.min(...context.candidates.filter(entry=>observation.sourceIds.includes(entry.id)).map(narrativeSceneAt));
    return appendNovel(store,{id:`perception:${runId}:${index}`,at:now,sourceEventId,author:'perception',kind:'perception',text:observation.text,knownBy:['character'],sourceIds:observation.sourceIds,details:{sense:observation.sense,actorIds,originalAt,temporal:{version:1,sceneAt:originalAt,recordedAt:now}}});
  });
  perceiveActionOutcomes(store,observed,now);
  store.set(key,{ids:observed.map(entry=>entry.id),decision:canonical(value)});
  return observed;
}
