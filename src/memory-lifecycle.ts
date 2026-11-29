import type { Store } from './store.ts';
import { isUnderstandingRetired } from './understanding-curation.ts';

export type MemoryAccessMode = 'automatic' | 'recall_only';
export function initializeMemoryLifecycleStorage(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS memory_access (
    key TEXT PRIMARY KEY, mode TEXT NOT NULL, source_ids TEXT NOT NULL,
    reason TEXT NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL
  )`);
}

/** Installed after all provenance tables exist. The token belongs to the host,
 * never character memory. SQLite rolls it back with the exact source mutation;
 * random tokens also distinguish two different branches after a savepoint. */
export function initializeMemoryAccessEpoch(store: Store): void {
  store.db.exec("CREATE INDEX IF NOT EXISTS narrative_message_provenance ON narrative_entries(json_extract(body,'$.details.messageId')) WHERE kind IN ('speech','delivery')");
  store.db.exec(`CREATE TABLE IF NOT EXISTS memory_access_epoch (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), token TEXT NOT NULL
  ); INSERT OR IGNORE INTO memory_access_epoch VALUES (1,lower(hex(randomblob(16))));`);
  const tables: Record<string, string[]> = {
    memory_suppressed_sources: ['source_id'], memory_access: ['mode', 'source_ids'],
    understanding_curation: ['journal_seq', 'journal_hash'],
    // Retirement hashes include every journal field, so any edit needs a new receipt.
    understanding_journal: [], relationship_journal: ['seq', 'source_ids', 'event_id'],
    narrative_entries: ['id', 'body'], events: ['id', 'kind', 'body'],
    actions: ['id', 'source_event_id'], conversation_episodes: ['id', 'root_event_id'],
    life_experiences: ['id', 'body'],
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const clause = operation === 'UPDATE' && columns.length ? `UPDATE OF ${columns.join(',')}` : operation;
      store.db.exec(`CREATE TRIGGER IF NOT EXISTS memory_access_epoch_${table}_${operation.toLowerCase()}
        AFTER ${clause} ON ${table} BEGIN UPDATE memory_access_epoch SET token=lower(hex(randomblob(16))) WHERE singleton=1; END`);
    }
  }
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
/** Provenance only: reading these pointers does not grant access to their content. */
function parents(store: Store, id: string, cache?: Map<string, string[]>): string[] {
  const cached = cache?.get(id);
  if (cached) return cached;
  const result: string[] = [];
  if (/^message:\d+$/.test(id)) {
    for (const row of store.db.prepare("SELECT id FROM narrative_entries WHERE kind IN ('speech','delivery') AND json_extract(body,'$.details.messageId')=?").all(Number(id.slice(8))) as {id:string}[])
      result.push(row.id);
  }
  const revision=/^interpretation:(understanding|relationship):(\d+)$/.exec(id);
  if(revision){
    const table=revision[1]==='understanding'?'understanding_journal':'relationship_journal';
    if(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)){
      const row=store.db.prepare(`SELECT source_ids,event_id FROM ${table} WHERE seq=?`).get(Number(revision[2])) as {source_ids:string;event_id:string}|undefined;
      if(row){result.push(...strings(JSON.parse(row.source_ids)));result.push(`event:${row.event_id}`);}
    }
  }
  const novel = store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(id) as {body:string}|undefined;
  if (novel) {
    const value = JSON.parse(novel.body);
    result.push(...strings(value.sourceIds));
    if (typeof value.sourceEventId === 'string') result.push(`event:${value.sourceEventId}`);
    // A message can have several ledger representations. Quarantining a single
    // outbound bubble must cover them without revoking the user's input event.
    if (['speech','delivery'].includes(value.kind) && Number.isSafeInteger(value.details?.messageId))
      result.push(`message:${value.details.messageId}`);
  }
  const eventId = id.startsWith('event:') ? id.slice(6) : id;
  const event = store.db.prepare('SELECT kind,body FROM events WHERE id=?').get(eventId) as {kind:string;body:string}|undefined;
  if (event) {
    result.push(id.startsWith('event:') ? eventId : `event:${eventId}`);
    const value = JSON.parse(event.body);
    if (event.kind === 'observation') for (const observation of Array.isArray(value.observations) ? value.observations : []) {
      if (!observation || typeof observation !== 'object') continue;
      if (typeof observation.id === 'string') result.push(observation.id);
      result.push(...strings(observation.sourceIds));
    }
    if (event.kind === 'tool_result' && typeof value.actionId === 'string') {
      const action = store.db.prepare('SELECT source_event_id FROM actions WHERE id=?').get(value.actionId) as {source_event_id:string}|undefined;
      if (action) result.push(`event:${action.source_event_id}`);
    }
    if (event.kind === 'conversation' && typeof value.episodeId === 'string') {
      const episode = store.db.prepare('SELECT root_event_id FROM conversation_episodes WHERE id=?').get(value.episodeId) as {root_event_id:string}|undefined;
      if (episode) result.push(`event:${episode.root_event_id}`);
    }
    if (event.kind === 'life') result.push(...strings(value.experienceIds).map(source => source.startsWith('life:') ? source : `life:${source}`));
  }
  if (id.startsWith('life:')) {
    const life = store.db.prepare('SELECT body FROM life_experiences WHERE id=?').get(id.slice(5)) as {body:string}|undefined;
    const origin = life ? JSON.parse(life.body).causedByEventId : undefined;
    if (typeof origin === 'string') result.push(`event:${origin}`);
  }
  const values = [...new Set(result)].filter(parent => parent !== id);
  cache?.set(id, values);
  return values;
}

/** Cycles are ordinary alias/self-reference edges, never permission to skip other branches. */
export function memorySourceAncestry(store: Store, sourceIds: string[]): Set<string> {
  const visited = new Set<string>(), pending = [...sourceIds];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    if (visited.size >= 4096) throw new Error('Memory provenance exceeds the safe traversal limit');
    visited.add(id); pending.push(...parents(store, id));
  }
  return visited;
}

interface AccessSnapshot {
  version: string;
  denied: Set<string>;
  recallOnly: Set<string>;
  parents: Map<string, string[]>;
  revoked: Map<string, boolean>;
  attention: Map<string, boolean>;
}
const accessSnapshots = new WeakMap<Store['db'], AccessSnapshot>();
const versionReaders = new WeakMap<Store['db'], ReturnType<Store['db']['prepare']>[]>();
const epochReaders = new WeakMap<Store['db'], { schema: number; read?: ReturnType<Store['db']['prepare']> }>();
/** The transactional provenance token detects committed and uncommitted source
 * changes, including rollback. Legacy databases conservatively avoid sharing
 * transaction answers because total_changes does not advance on rollback. */
function accessSnapshot(store: Store): AccessSnapshot {
  const db = store.db;
  let version = '';
  let readers = versionReaders.get(db);
  if (!readers) {
    readers = [db.prepare('SELECT total_changes() AS changes'), db.prepare('PRAGMA data_version'), db.prepare('PRAGMA schema_version')];
    versionReaders.set(db, readers);
  }
  const schema = Number(Object.values(readers[2]!.get()!)[0]);
  let epoch = epochReaders.get(db);
  if (epoch?.schema !== schema) {
    const installed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_access_epoch'").get();
    epoch = { schema, ...(installed ? { read: db.prepare('SELECT token FROM memory_access_epoch WHERE singleton=1') } : {}) };
    epochReaders.set(db, epoch);
  }
  const token = epoch.read?.get()?.token;
  if (typeof token === 'string') version = `epoch:${schema}:${token}`;
  // Older/read-only databases never get schema writes from a visibility reader.
  // Their fallback must still invalidate same-connection and external changes.
  else if (!(db as unknown as { isTransaction: boolean }).isTransaction)
    version = `legacy:${schema}:${Object.values(readers[0]!.get()!)[0]}:${Object.values(readers[1]!.get()!)[0]}`;
  if (version && accessSnapshots.get(db)?.version === version) return accessSnapshots.get(db)!;
  accessSnapshots.delete(db);
  const denied = new Set((db.prepare('SELECT source_id FROM memory_suppressed_sources').all() as {source_id:string}[]).map(row => row.source_id));
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='understanding_curation'").get())
    for (const row of db.prepare('SELECT DISTINCT journal_seq FROM understanding_curation').all() as {journal_seq:number}[])
      if (isUnderstandingRetired(store, row.journal_seq)) denied.add(`interpretation:understanding:${row.journal_seq}`);
  const recallOnly = new Set((db.prepare("SELECT source_ids FROM memory_access WHERE mode='recall_only'").all() as {source_ids:string}[]).flatMap(row => strings(JSON.parse(row.source_ids))));
  const snapshot: AccessSnapshot = { version, denied, recallOnly, parents: new Map(), revoked: new Map(), attention: new Map() };
  if (version) accessSnapshots.set(db, snapshot);
  return snapshot;
}

function intersects(store: Store, sourceId: string, denied: Set<string>, snapshot: AccessSnapshot, memo: Map<string, boolean>): boolean {
  if (!denied.size) return false;
  const known = memo.get(sourceId);
  if (known !== undefined) return known;
  try {
    const visited = new Set<string>(), pending = [sourceId];
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      if (denied.has(id) || memo.get(id) === true) { memo.set(sourceId, true); return true; }
      if (memo.get(id) === false) continue;
      if (visited.size >= 4096) throw new Error('Memory provenance exceeds the safe traversal limit');
      visited.add(id);
      pending.push(...parents(store, id, snapshot.parents));
    }
    // Only a fully inspected, unrestricted graph may share negative results.
    // Marking every visited node positive after one match would incorrectly
    // suppress unrelated branches, especially graphs containing alias cycles.
    for (const id of visited) memo.set(id, false);
    return false;
  } catch {
    // A malformed/oversized dependency graph must not resurrect restricted material.
    return true;
  }
}

/** Revocation follows explicit provenance; raw audit rows are deliberately retained. */
export function memorySourceIsRevoked(store: Store, sourceId: string): boolean {
  const snapshot = accessSnapshot(store);
  return intersects(store, sourceId, snapshot.denied, snapshot, snapshot.revoked);
}

/** This is only an automatic-attention filter. Explicit recall uses the visibility resolver. */
export function sourceAllowsAutomaticRecall(store: Store, sourceId: string, _now: number): boolean {
  const snapshot = accessSnapshot(store);
  return !intersects(store, sourceId, snapshot.denied, snapshot, snapshot.revoked)
    && !intersects(store, sourceId, snapshot.recallOnly, snapshot, snapshot.attention);
}

/** Include old versions: correcting the newest summary cannot leave an older source retrievable. */
export function memoryHistoricalSources(store: Store, key: string): string[] {
  const sources = new Set<string>();
  const current = store.db.prepare('SELECT body FROM memory_items WHERE key=?').get(key) as {body:string}|undefined;
  if (current) for (const id of strings(JSON.parse(current.body).sourceIds)) sources.add(id);
  for (const row of store.db.prepare('SELECT before_body,after_body,source_ids FROM memory_revisions WHERE key=?').all(key) as {before_body:string|null;after_body:string;source_ids:string}[]) {
    for (const id of strings(JSON.parse(row.source_ids))) sources.add(id);
    for (const body of [row.before_body, row.after_body]) if (body) for (const id of strings(JSON.parse(body).sourceIds)) sources.add(id);
  }
  // Canonical event aliases are independent of visibility/cutoffs, unlike a role-facing resolver.
  for (const id of [...sources]) {
    const row = store.db.prepare('SELECT source_event_id FROM narrative_entries WHERE id=?').get(id) as {source_event_id:string}|undefined;
    if (row?.source_event_id) sources.add(`event:${row.source_event_id}`);
    if (!id.startsWith('event:') && store.db.prepare('SELECT 1 FROM events WHERE id=?').get(id)) sources.add(`event:${id}`);
  }
  return [...sources].sort();
}
