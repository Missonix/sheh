import type { Store } from './store.ts';

export interface RelationshipStartSetting { kind: 'none' | 'liking' | 'online_partner' }
interface RelationshipStartRecord extends RelationshipStartSetting {
  version: 1; configuredAt: number; activatedAt: number | null; firstReadEventId: string | null;
}
export interface RelationshipStartContext {
  feeling: string; orientation: string; boundary: string;
}
export interface RelationshipStartAudit {
  configured: boolean; kind: 'none' | 'liking' | 'online_partner';
  status: 'not_configured' | 'none' | 'waiting_for_first_read' | 'active';
  configuredAt: number | null; activatedAt: number | null; firstReadEventId: string | null;
}
const KEY = 'relationship_start';
const CURRENT = 'relationship_premise';
const current = (store: Store) => store.get<RelationshipStartRecord>(CURRENT) ?? store.get<RelationshipStartRecord>(KEY);
function time(at: number): void { if (!Number.isSafeInteger(at) || at < 0) throw new Error('关系起点时间无效'); }
export function validateRelationshipStart(value: unknown): RelationshipStartSetting {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'kind') || typeof (value as RelationshipStartSetting).kind !== 'string'
    || !['none', 'liking', 'online_partner'].includes((value as RelationshipStartSetting).kind)) {
    throw new Error('关系起点仅支持自然相识、初始好感或网恋伴侣');
  }
  return { kind: (value as RelationshipStartSetting).kind };
}
/** Settings are host facts, not events or fabricated shared memories. No migration
 * grants existing characters a feeling they never chose. Meta is already durable. */
export function configureRelationshipStart(store: Store, value: unknown, at: number): RelationshipStartAudit {
  time(at);
  const setting = validateRelationshipStart(value);
  const previous = store.get<RelationshipStartRecord>(KEY);
  if (previous) {
    if (previous.kind !== setting.kind) throw new Error('关系起点已确定；不能改写已有角色的感情起点，请创建独立的新角色');
    return relationshipStartAudit(store);
  }
  if (store.db.prepare('SELECT 1 FROM events LIMIT 1').get() || store.db.prepare('SELECT 1 FROM messages LIMIT 1').get()) {
    throw new Error('关系起点只能在全新实例开始经历事情之前设置');
  }
  store.set(KEY, { version: 1, kind: setting.kind, configuredAt: at, activatedAt: null, firstReadEventId: null } satisfies RelationshipStartRecord);
  return relationshipStartAudit(store);
}
/** Call before constructing a character turn. Receipt alone never activates a
 * feeling about the hidden sender. Actual awareness is the only activation gate. */
export function activateRelationshipStart(store: Store, at: number): boolean {
  time(at);
  const setting = current(store);
  if (!setting || setting.kind === 'none' || setting.activatedAt !== null) return false;
  const read = store.db.prepare(`SELECT a.event_id,a.read_at FROM message_awareness a
    JOIN messages m ON m.id=a.message_id JOIN events e ON e.id=a.event_id
    WHERE m.direction='in' AND e.kind='user_message' AND a.read_at IS NOT NULL AND a.read_at<=?
      AND a.read_at>=? AND m.id>? AND e.status!='superseded'
    ORDER BY a.read_at,m.id LIMIT 1`).get(at, setting.configuredAt, store.get<number>('context_cutoff') ?? 0) as { event_id: string; read_at: number } | undefined;
  if (!read) return false;
  store.set(store.get(CURRENT) ? CURRENT : KEY, { ...setting, activatedAt: read.read_at, firstReadEventId: read.event_id });
  return true;
}
export function relationshipStartAudit(store: Store): RelationshipStartAudit {
  const setting = current(store);
  return setting ? {
    configured: true, kind: setting.kind,
    status: setting.kind === 'none' ? 'none' : setting.activatedAt === null ? 'waiting_for_first_read' : 'active',
    configuredAt: setting.configuredAt, activatedAt: setting.activatedAt, firstReadEventId: setting.firstReadEventId,
  } : { configured: false, kind: 'none', status: 'not_configured', configuredAt: null, activatedAt: null, firstReadEventId: null };
}
/** Deliberately excludes identifiers, commercial settings and numeric attraction.
 * This is an initial subjective disposition, never a recurring relationship reset. */
export function relationshipStartContext(store: Store, at: number): RelationshipStartContext | undefined {
  time(at);
  const setting = current(store);
  if (!setting || setting.kind === 'none' || setting.activatedAt === null || setting.activatedAt > at) return undefined;
  if (setting.kind === 'online_partner') return {
    feeling: '我们的相处起点是网恋，带着喜欢开始；我们对彼此的日常、习惯和经历还不太熟悉。',
    orientation: '想和对方更靠近，逐渐了解彼此，也让对方认识真实的我。可以主动找话题、表达想念、分享喜欢和烦心的事；含蓄也能让人感受到在意。相处中的回应、分歧与新认识会改变感受，不要求始终热烈。',
    boundary: '网恋是目前的关系前提，不是虚构的共同经历。尚不知道的信息仍不知道，不补造相识、告白、约会或已经讲过的往事；也不需要重新退回尚未确认关系。亲昵称呼与进一步的边界仍随真实交流形成；此后实际发生的关系变化和对方表达的边界优先，不能用起点覆盖新的拒绝或结束意愿。',
  };
  return {
    feeling: '刚开始接触正在通信的对方时，我自然有些好感，想更了解这个人。',
    orientation: '可以按自己的性格主动了解、分享、示好，也可以犹豫或暂缓；后来的实际相处与此刻感受决定接下来怎样靠近，不必重复最初的心动。',
    boundary: '最初的好感不代表了解、信任或双方已有亲密关系。对方的信息仍从实际交流获得；后来的看法优先，不能用自己的告白证明对方答应，也不能以沉默推定同意。',
  };
}

/** Explicit host amendment: retain the original starting point and audit history.
 * Never callable by the character or inferred from affinity/message counts. */
export function setRelationshipPremise(store: Store, value: unknown, at: number): RelationshipStartAudit {
  time(at); const setting = validateRelationshipStart(value);
  if (current(store)?.kind === setting.kind) return relationshipStartAudit(store);
  return store.transaction(() => {
    const read = store.db.prepare(`SELECT a.event_id,a.read_at FROM message_awareness a
      JOIN messages m ON m.id=a.message_id JOIN events e ON e.id=a.event_id
      WHERE m.direction='in' AND a.read_at IS NOT NULL AND a.read_at<=? AND m.id>?
      AND e.status!='superseded' ORDER BY a.read_at DESC LIMIT 1`).get(at, store.get<number>('context_cutoff') ?? 0) as {event_id:string;read_at:number}|undefined;
    const record: RelationshipStartRecord = {version:1,...setting,configuredAt:at,
      activatedAt:read ? at : null,firstReadEventId:read?.event_id ?? null};
    const history=store.get<RelationshipStartRecord[]>('relationship_premise_history') ?? [];
    store.set('relationship_premise_history',[...history,record]); store.set(CURRENT,record);
    store.set('connection_plan',null);
    const state=store.state;state.version++;store.set('state',state);
    return relationshipStartAudit(store);
  });
}
