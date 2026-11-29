import { initializeBehaviorContinuity } from './behavior-continuity.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CharacterState, InstanceConfig, Memory, Message, Observation, Persona } from './types.ts';
import type { LifeContext, LifeExperience, LifeState } from './life-types.ts';
import { listReminders } from './reminders.ts';
import { initializeNarrativeStorage, narrativeSnapshot } from './narrative-store.ts';
import { initializeMemoryStorage } from './memory-store.ts';
import { initializeRestStorage } from './sleep-state.ts';
import { initializeSemanticStorage } from './semantic-store.ts';
import { initializeConversationStorage, conversationDiagnostics } from './conversation.ts';
import { initializeAwarenessStorage } from './message-awareness.ts';
import { initializeUnderstandingStorage } from './understanding.ts';
import { initializeUnderstandingReviewStorage } from './understanding-review.ts';
import { initializeUnderstandingCuration } from './understanding-curation.ts';
import { initializeRelationshipStorage } from './relationship.ts';
import { initializeQqPeople } from './qq-people.ts';
import { initializeQqIntroductions } from './qq-introductions.ts';
import { initializeQqGroupStorage } from './qq-group.ts';
import { initializeExperienceThreads } from './experience-threads.ts';
import { initializeCommonGround } from './common-ground.ts';
import { initializeWorkingMemoryStorage } from './working-memory.ts';
import { initializeMemoryAccessEpoch, memorySourceIsRevoked } from './memory-lifecycle.ts';
import { removeLegacyModelCallLimits } from './model-call-limits-migration.ts';

export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (lstatSync(path).isSymbolicLink()) throw new Error('实例目录不能是符号链接');
  chmodSync(path, 0o700);
}
export function validId(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(id)) throw new Error('实例 ID 须以小写字母开头，仅含字母、数字、_、-，最多 48 字符');
  return id;
}
export class Store {
  db: DatabaseSync;
  dir: string;
  constructor(dir: string) {
    privateDirectory(dir);
    this.dir = dir;
    const path = join(dir, 'state.sqlite');
    try { if (lstatSync(path).isSymbolicLink()) throw new Error('数据库不能是符号链接'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, dedup TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
        created_at INTEGER NOT NULL, due_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, error TEXT
      );
      CREATE INDEX IF NOT EXISTS event_due ON events(status,due_at);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        direction TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL,
        source_event_id TEXT NOT NULL REFERENCES events(id), proactive INTEGER NOT NULL DEFAULT 0,
        UNIQUE(batch_id,ordinal)
      );
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
        confidence REAL NOT NULL, source_event_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0, owner_set INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL REFERENCES events(id), tool TEXT NOT NULL,
        args TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'requested', result TEXT,
        created_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id), state_version INTEGER NOT NULL,
        started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL,
        decision TEXT, usage TEXT, error TEXT
      );
      CREATE TABLE IF NOT EXISTS character_calls (
        run_id TEXT NOT NULL REFERENCES runs(id), ordinal INTEGER NOT NULL,
        mode TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
        status TEXT NOT NULL, prompt TEXT NOT NULL, decision TEXT, usage TEXT, error TEXT, configuration TEXT,
        PRIMARY KEY(run_id,ordinal)
      );
      CREATE TABLE IF NOT EXISTS model_exchanges (
        id INTEGER PRIMARY KEY, run_id TEXT REFERENCES runs(id), call_ordinal INTEGER, purpose TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
        status TEXT NOT NULL, request_json TEXT NOT NULL, response_json TEXT, http_status INTEGER, error_code TEXT
      );
      CREATE INDEX IF NOT EXISTS exchanges_by_run ON model_exchanges(run_id,call_ordinal,id);
      CREATE TABLE IF NOT EXISTS life_experiences (
        id TEXT PRIMARY KEY, occurred_at INTEGER NOT NULL, activity_id TEXT NOT NULL,
        kind TEXT NOT NULL, body TEXT NOT NULL, salience REAL NOT NULL,
        share_status TEXT NOT NULL, expires_at INTEGER NOT NULL, shared_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS life_history ON life_experiences(occurred_at);
      CREATE INDEX IF NOT EXISTS life_sharing ON life_experiences(share_status,expires_at);
      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL UNIQUE REFERENCES events(id),
        request_text TEXT NOT NULL, delivery_text TEXT NOT NULL, created_at INTEGER NOT NULL,
        due_at INTEGER NOT NULL, expires_at INTEGER, status TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'request', message_id INTEGER REFERENCES messages(id),
        delivered_at INTEGER, updated_at INTEGER NOT NULL, reason TEXT, cancelled_by_event_id TEXT
      );
      CREATE INDEX IF NOT EXISTS reminder_due ON reminders(status,due_at);
      CREATE TABLE IF NOT EXISTS reminder_requests (
        source_event_id TEXT PRIMARY KEY REFERENCES events(id), kind TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS world_facts (
        key TEXT PRIMARY KEY,value TEXT NOT NULL,source_event_id TEXT NOT NULL,updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS world_events (
        id TEXT PRIMARY KEY,occurred_at INTEGER NOT NULL,body TEXT NOT NULL
      );
      PRAGMA user_version=5;
    `);
    if(!(this.db.prepare('PRAGMA table_info(runs)').all() as any[]).some(column=>column.name==='purpose'))
      this.db.exec("ALTER TABLE runs ADD COLUMN purpose TEXT NOT NULL DEFAULT 'character'");
    // Historical calls deliberately retain NULL: today's settings cannot prove a
    // previous request's model or capacity.
    if(!(this.db.prepare('PRAGMA table_info(character_calls)').all() as any[]).some(column=>column.name==='configuration'))
      this.db.exec('ALTER TABLE character_calls ADD COLUMN configuration TEXT');
    initializeNarrativeStorage(this);
    initializeMemoryStorage(this);
    initializeRestStorage(this);
    initializeSemanticStorage(this);
    initializeConversationStorage(this);
    initializeAwarenessStorage(this);
    initializeUnderstandingStorage(this);
    initializeUnderstandingCuration(this);
    initializeUnderstandingReviewStorage(this);
    initializeRelationshipStorage(this);
    initializeWorkingMemoryStorage(this);
    initializeExperienceThreads(this);
    initializeCommonGround(this);
    initializeBehaviorContinuity(this);
    initializeQqGroupStorage(this);
    initializeMemoryAccessEpoch(this);
    initializeQqPeople(this);
    initializeQqIntroductions(this);
  }
  close(): void { this.db.close(); }
  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  set(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  get config(): InstanceConfig { return this.get<InstanceConfig>('config')!; }
  get persona(): Persona { return this.get<Persona>('persona')!; }
  get state(): CharacterState { return this.get<CharacterState>('state')!; }
  enqueue(kind: Observation['kind'], body: Record<string, unknown>, key: string, now: number, dueAt = now): { eventId: string; duplicate: boolean } {
    const old = this.db.prepare('SELECT id,body,kind FROM events WHERE dedup=?').get(key) as { id: string; body: string; kind: string } | undefined;
    if (old) {
      if (old.body !== JSON.stringify(body) || old.kind !== kind) throw new Error('相同幂等键已用于不同内容');
      return { eventId: old.id, duplicate: true };
    }
    const id = randomUUID();
    this.db.prepare('INSERT INTO events(id,dedup,kind,body,created_at,due_at) VALUES (?,?,?,?,?,?)').run(id, key, kind, JSON.stringify(body), now, dueAt);
    return { eventId: id, duplicate: false };
  }
  messages(after = 0, limit = 200): Message[] {
    return (this.db.prepare('SELECT messages.*,reminders.id AS reminder_id FROM messages LEFT JOIN reminders ON reminders.message_id=messages.id WHERE messages.id>? ORDER BY messages.id LIMIT ?').all(after, limit) as any[]).map(row => ({
      id: row.id, batchId: row.batch_id, ordinal: row.ordinal, direction: row.direction, text: row.text,
      createdAt: row.created_at, sourceEventId: row.source_event_id, proactive: Boolean(row.proactive),
      ...(row.reminder_id?{reminderId:row.reminder_id}:{}),
    }));
  }
  contextMessages(throughEventId?: string): Message[] {
    const cutoff = this.get<number>('context_cutoff') ?? 0;
    const upper=throughEventId ? (this.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in'").get(throughEventId) as {id:number}|undefined)?.id : undefined;
    // Background life events must not answer an input whose dedicated turn is still queued or failed.
    const awareness = this.config?.lifeEngine==='narrative'&&this.config?.lifeEnabled!==false ? " AND (direction='out' OR EXISTS (SELECT 1 FROM message_awareness a WHERE a.event_id=messages.source_event_id AND a.read_at IS NOT NULL) OR (NOT EXISTS (SELECT 1 FROM message_awareness a WHERE a.event_id=messages.source_event_id) AND EXISTS (SELECT 1 FROM events e WHERE e.id=messages.source_event_id AND e.status='done')))" : '';
    const eligibility=awareness+(throughEventId?'':" AND (direction='out' OR EXISTS (SELECT 1 FROM events e WHERE e.id=messages.source_event_id AND e.status='done'))");
    const rows = [] as any[];
    for (const row of this.db.prepare(`SELECT * FROM messages WHERE id>? AND id<=?${eligibility} ORDER BY id DESC`).iterate(cutoff,upper??Number.MAX_SAFE_INTEGER) as Iterable<any>) {
      if (memorySourceIsRevoked(this,`message:${row.id}`) || memorySourceIsRevoked(this,`event:${row.source_event_id}`)) continue;
      rows.push(row); if(rows.length===24) break;
    }
    let bytes=0;
    const selected=rows.filter(row=>{const size=Buffer.byteLength(row.text);if(bytes+size>24_000)return false;bytes+=size;return true;}).reverse();
    return selected.map(row => ({ id: row.id, batchId: row.batch_id, ordinal: row.ordinal, direction: row.direction, text: row.text,
      createdAt: row.created_at, sourceEventId: row.source_event_id, proactive: Boolean(row.proactive) }));
  }
  memories(): Memory[] {
    return (this.db.prepare('SELECT * FROM memories WHERE deleted=0 ORDER BY owner_set DESC, created_at DESC').all() as any[]).map(row => ({
      id: row.id, kind: row.kind, key: row.key, content: row.content, confidence: row.confidence,
      sourceEventId: row.source_event_id, createdAt: row.created_at,
    }));
  }
  contextMemories(query: string): Memory[] {
    const terms=new Set(query.toLowerCase().match(/[a-z0-9_.-]{3,}|[\u4e00-\u9fff]{2}/g)??[]);
    const candidates=this.memories().map((memory,index)=>({memory,score:(memory.kind==='user_fact'?5:0)+(memory.sourceEventId==='owner'?10:0)+1/(index+1)+[...terms].filter(term=>(memory.key+' '+memory.content).toLowerCase().includes(term)).length*2}));
    candidates.sort((a,b)=>b.score-a.score);
    let bytes=0;const selected:Memory[]=[];
    for(const {memory} of candidates){const size=Buffer.byteLength(JSON.stringify(memory));if(selected.length<40&&bytes+size<=24_000){selected.push(memory);bytes+=size;}}
    return selected;
  }
  saveLifeExperiences(experiences: LifeExperience[], now: number): LifeExperience[] {
    const inserted: LifeExperience[] = [];
    for (const experience of experiences) {
      if (experience.at > now) throw new Error('不能把未来生活计划保存为已发生经历');
      const pending = ['small_event','activity_completed','dream','external','activity_outcome'].includes(experience.kind) && experience.salience >= 0.35;
      const result = this.db.prepare(`INSERT OR IGNORE INTO life_experiences
        (id,occurred_at,activity_id,kind,body,salience,share_status,expires_at) VALUES (?,?,?,?,?,?,?,?)`)
        .run(experience.id,experience.at,experience.activityId,experience.kind,JSON.stringify(experience),experience.salience,pending?'pending':'not_selected',experience.at+12*60*60_000);
      if (result.changes) inserted.push(experience);
    }
    this.db.prepare("UPDATE life_experiences SET share_status='expired' WHERE share_status='pending' AND expires_at<=?").run(now);
    return inserted;
  }
  lifeExperiences(limit = 100, after = -1): LifeExperience[] {
    return (this.db.prepare('SELECT body FROM life_experiences WHERE occurred_at>? ORDER BY occurred_at DESC,rowid DESC LIMIT ?').all(after,limit) as any[]).map(row=>JSON.parse(row.body));
  }
  pendingShares(now: number, limit = 12, after = -1): Array<LifeExperience & {expiresAt:number;status:string}> {
    return (this.db.prepare("SELECT * FROM life_experiences WHERE share_status='pending' AND expires_at>? AND occurred_at>? ORDER BY salience DESC,occurred_at DESC LIMIT ?").all(now,after,limit) as any[])
      .map(row=>({...JSON.parse(row.body),expiresAt:row.expires_at,status:row.share_status}));
  }
  lifeContext(now: number): LifeContext | undefined {
    const life=this.get<LifeState>('life');
    if (!life || this.config.lifeEnabled===false) return undefined;
    const cutoff=Math.max(this.get<number>('life_context_cutoff')??-1,this.get<number>('life_generation_started_at')??-1);
    const current=structuredClone(life.current);
    const hidePreviousInfluence=life.influence && life.influence.at<=(this.get<number>('life_context_cutoff')??-1);
    if(hidePreviousInfluence){current.title='正在进行的日常活动';current.detail='管理员已调整记忆，先前用户相关的活动细节不再提供。';delete current.causedByEventId;}
    return { current, planned:hidePreviousInfluence?[]:life.planned, drives:life.drives,
      recentExperiences:this.lifeExperiences(12,cutoff),unsharedExperiences:this.pendingShares(now,6,cutoff),
      ...(!hidePreviousInfluence&&life.influence?{influence:life.influence}:{}) };
  }
  inspect(section: string): unknown {
    if(section==='conversation')return conversationDiagnostics(this);
    if(section==='novel'||section==='narrative')return narrativeSnapshot(this);
    if (section === 'state') return { persona: this.persona, state: this.state, config: this.config };
    if (section === 'memories') return this.memories();
    if (section === 'reminders') return listReminders(this);
    if (section === 'world') return {revision:this.get<number>('world_revision')??0,nextEventAt:this.get('next_world_at'),lastError:this.get('world_error'),
      facts:this.db.prepare('SELECT key,value,source_event_id AS sourceEventId,updated_at AS updatedAt FROM world_facts ORDER BY key').all(),
      recentEvents:(this.db.prepare('SELECT body FROM world_events ORDER BY occurred_at DESC,rowid DESC LIMIT 100').all() as any[]).map(row=>JSON.parse(row.body))};
    if (section === 'life') return { ...this.get<LifeState>('life'), migration:this.get('life_migration'),recentExperiences:this.lifeExperiences(),
      pendingShares:this.pendingShares(this.config.clock==='test'?this.config.testNow:Date.now(),12,
        Math.max(this.get<number>('life_context_cutoff')??-1,this.get<number>('life_generation_started_at')??-1)) };
    const table = ({ events: 'events', runs: 'runs', actions: 'actions' } as Record<string,string>)[section];
    if (!table) throw new Error('可查看 state、life、world、reminders、events、memories、runs、actions');
    const rows = this.db.prepare(`SELECT * FROM ${table} ORDER BY rowid DESC LIMIT 100`).all() as any[];
    return rows.map(row => {
      for (const key of ['body', 'args', 'result', 'decision', 'usage']) if (row[key]) row[key] = JSON.parse(row[key]);
      return row;
    });
  }
  recover(now: number): void {
    removeLegacyModelCallLimits(this,now);
    this.transaction(() => {
      this.db.prepare("UPDATE events SET status='pending',error='运行中断，等待重新评估' WHERE status='running'").run();
      this.db.prepare("UPDATE runs SET status='interrupted',finished_at=?,error='进程在提交前中断' WHERE status='running'").run(now);
      this.db.prepare("UPDATE model_exchanges SET status='interrupted',finished_at=? WHERE status='running'").run(Date.now());
      // Keep completed request evidence intact. Only unfinished calls whose
      // parent turn was interrupted can be closed by restart recovery.
      this.db.prepare(`UPDATE character_calls SET status='interrupted',finished_at=?,error='进程在请求结束前中断'
        WHERE status='running' AND finished_at IS NULL
          AND EXISTS (SELECT 1 FROM runs r WHERE r.id=character_calls.run_id AND r.status='interrupted')`).run(now);
      // Do not retry an effect whose completion was not committed. The kernel reconciles local writes.
      this.db.prepare("UPDATE actions SET status='unknown' WHERE status='running'").run();
    });
  }
}
