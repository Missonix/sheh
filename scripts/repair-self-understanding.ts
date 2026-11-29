/** Retire three administrator-reviewed transient reflections, never rewrite them.
 * Default: work on a private SQLite copy only. --apply: require offline runtime,
 * take its exclusive lock, create a backup, then apply that exact same repair. */
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, chmodSync, cpSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { acquireRuntimeLock } from '../src/server.ts';
import { request, RpcError } from '../src/client.ts';
import { syncUnderstandingFiles } from '../src/understanding.ts';
import { retireUnderstandingEntries, getUnderstandingCuration, type UnderstandingRetirementRequest } from '../src/understanding-curation.ts';

export const SELF_UNDERSTANDING_REPAIR: UnderstandingRetirementRequest = {
  subject: '自己', kind: 'self', items: [
    { at: 1790129987913,
      passage: '那个反复的梦——印刷店、褪色的纸、逆光的人影——不是无缘无故的，它跟那个过期的印刷约定有关。梦里的画面拧在一起，说明我心里一直没把这个事理顺，它卡在那儿，梦就拿它来回转。现在醒了，得把事实理清楚，而不是让梦替我想。',
      reason: '这是醒后对梦境的一次即时解释和理清约定的打算，不能据此归纳为稳定的自我认识。原想法仍保留在经历历史中。', category: 'dream_reflection' },
    { at: 1790130011545,
      passage: '那个反复的梦——印刷店、褪色的纸、逆光的人影——不是无缘无故的，它跟那个过期的印刷约定有关。现在回想9月11号晚上的经过，我确认自己当时答应了老板明早去对色，还更新了笔记，但之后就没了后续记录。这说明我心里一直没把这件事情做完、理清，梦就拿它来回转。不是印刷店出了什么事，是我自己把那个缺口留着了，一直没有去面对或确认结果。今天得把这个缺口补上，不管是直接去店里问，还是先翻翻有没有更晚的记录。',
      reason: '这是对某次印刷约定的回溯、梦境解释与待确认事项，属于具体事件的牵挂，不构成新的自我认识。保留原段，不补写性格结论。', category: 'event_concern' },
    { at: 1790131889101,
      passage: '那个反复的梦——印刷店、褪色的纸、逆光的人影——不是无缘无故的，它跟那个过期的印刷约定有关。现在回想9月11号晚上的经过，我确认自己当时答应了老板明早去对色，还更新了笔记，但之后就没了后续记录。这说明我心里一直没把这件事情做完、理清，梦就拿它来回转。不是印刷店出了什么事，是我自己把那个缺口留着了，一直没有去面对或确认结果。今天得把这个缺口补上，直接去店里问。',
      reason: '这是沿用前一段梦境与约定回溯后形成的去店确认打算，属于行动安排，不能重复登记为自我认识。原记录与行动历史保持不变。', category: 'action_plan' },
  ],
};

const PROTECTED_TABLES = ['meta', 'messages', 'narrative_entries', 'reminders', 'memory_items', 'events', 'runs', 'understanding_journal', 'relationship_journal', 'common_ground'];
const ALLOWED_META_CHANGES = ['semantic_generation', 'semantic_dirty_at'];
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Columns = Record<string, string[]>;
function columns(db: DatabaseSync): Columns {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(row => row.name));
  return Object.fromEntries(PROTECTED_TABLES.filter(table => tables.has(table)).map(table => [table, (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(row => row.name)]));
}
function snapshot(db: DatabaseSync, fields: Columns) {
  return Object.fromEntries(Object.entries(fields).map(([table, names]) => {
    const rows = table === 'meta'
      ? db.prepare(`SELECT ${names.map(name => `"${name}"`).join(',')} FROM meta WHERE key NOT IN (?,?) ORDER BY rowid`).all(...ALLOWED_META_CHANGES)
      : db.prepare(`SELECT ${names.map(name => `"${name}"`).join(',')} FROM ${table} ORDER BY rowid`).all();
    return [table, { count: rows.length, hash: hash(rows) }];
  }));
}
function exactMatches(db: DatabaseSync) {
  return SELF_UNDERSTANDING_REPAIR.items.map(item => {
    const rows = db.prepare('SELECT seq FROM understanding_journal WHERE subject=? AND kind=? AND occurred_at=? AND text=?')
      .all(SELF_UNDERSTANDING_REPAIR.subject, SELF_UNDERSTANDING_REPAIR.kind, item.at, item.passage) as { seq: number }[];
    if (rows.length !== 1) throw new Error(`Reviewed record at ${item.at} no longer matches exactly once; no repair was applied.`);
    return { seq: rows[0]!.seq, at: item.at, category: item.category, chars: item.passage.length, contentHash: hash(item.passage) };
  });
}
function markdownFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? markdownFiles(join(directory, entry.name)) : entry.isFile() && entry.name.endsWith('.md') ? [join(directory, entry.name)] : []);
}
function verifyProjection(directory: string) {
  const root = join(directory, 'understandings'), files = markdownFiles(root);
  const mainFiles = files.filter(file => relative(root, file).startsWith('self-') && !relative(root, file).includes('/'));
  const main = mainFiles.map(file => readFileSync(file, 'utf8')).join('\n');
  const historyFiles = files.filter(file => relative(root, file).startsWith('history/'));
  const allProse = files.map(file => readFileSync(file, 'utf8')).join('\n');
  const headings = main.includes('## 当前怎样理解') && main.includes('## 经历与认识怎样变化');
  const naturalEmptyState = /^# 对自己的理解与感受\n\n还没有整理出新的自我认识。\n?$/.test(main);
  const absentFromCharacterFiles = SELF_UNDERSTANDING_REPAIR.items.every(item => !allProse.includes(item.passage));
  const noCurationInstructions = !/已移出有效认识|仅保留历史，不作当前结论|管理员.*(?:移出|退出)|认识退出记录/.test(allProse);
  const emptyHistoryRemoved = historyFiles.length > 0 || !existsSync(join(root, 'history'));
  if ((!headings && !naturalEmptyState) || !absentFromCharacterFiles || !noCurationInstructions || !emptyHistoryRemoved)
    throw new Error('Character files must contain only natural active understandings, with curation audit retained in SQLite only and no empty history directory.');
  return { headings, naturalEmptyState, absentFromCharacterFiles, noCurationInstructions, emptyHistoryRemoved,
    mainFiles: mainFiles.map(file => relative(directory, file)), historyFiles: historyFiles.map(file => relative(directory, file)) };
}
async function copyDatabase(original: string, destination: string) {
  const db = new DatabaseSync(original, { readOnly: true });
  try { await backup(db, destination); } finally { db.close(); }
  chmodSync(destination, 0o600);
}
function repairCopyOrOfflineInstance(directory: string, now: number) {
  const db = new DatabaseSync(join(directory, 'state.sqlite'), { readOnly: true });
  let matches: ReturnType<typeof exactMatches>, fields: Columns, before: ReturnType<typeof snapshot>;
  try { matches = exactMatches(db); fields = columns(db); before = snapshot(db, fields); } finally { db.close(); }
  const store = new Store(directory);
  try {
    let retired = 0;
    store.transaction(() => {
      retired = retireUnderstandingEntries(store, SELF_UNDERSTANDING_REPAIR, now);
      if (JSON.stringify(snapshot(store.db, fields)) !== JSON.stringify(before)) throw new Error('Protected original records changed; repair rejected.');
      const current = getUnderstandingCuration(store, '自己', 'self', now);
      if (!SELF_UNDERSTANDING_REPAIR.items.every(item => current.some(row => row.at === item.at && row.passage === item.passage))) throw new Error('Not all reviewed records were retired.');
    });
    const projection = syncUnderstandingFiles(store, now), files = verifyProjection(directory);
    const integrity = Object.values(store.db.prepare('PRAGMA integrity_check').get() ?? {})[0];
    if (integrity !== 'ok') throw new Error('SQLite integrity check failed.');
    return { matches, retired, originalRecordsUnchanged: true, retiredOriginalsRetainedInDatabase: true, allowedMetadataChanges: ALLOWED_META_CHANGES, integrity, protected: before, projection, files };
  } finally { store.close(); }
}
async function isolatedVerification(original: string, now: number) {
  const temporary = mkdtempSync(join(tmpdir(), 'ssai-self-understanding-repair-'));
  try { await copyDatabase(original, join(temporary, 'state.sqlite')); return repairCopyOrOfflineInstance(temporary, now); }
  finally { rmSync(temporary, { recursive: true, force: true }); }
}
async function assertOffline(dataRoot: string) {
  try { await request(dataRoot, 'ping', {}, 500); }
  catch (error) {
    if (error instanceof RpcError && error.code === 'RUNTIME_OFFLINE') return;
    throw new Error(`Cannot verify runtime is offline; no live repair allowed. ${error instanceof Error ? error.message : String(error)}`);
  }
  throw new Error('Runtime is still connected; stop it gracefully before --apply.');
}

export async function repairSelfUnderstanding(args = process.argv.slice(2)) {
  let dataRoot = resolve('.ssai'), id = 'linche', apply = false, reportPath: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--apply') apply = true;
    else if (['--data', '--instance', '--report'].includes(arg ?? '')) {
      const value = args[++index]; if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.`);
      if (arg === '--data') dataRoot = resolve(value); else if (arg === '--instance') id = value; else reportPath = resolve(value);
    } else throw new Error(`Unknown argument: ${arg}. Supported: --data PATH --instance ID --report PATH --apply.`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) throw new Error('Invalid instance ID.');
  const directory = join(dataRoot, 'instances', id), original = join(directory, 'state.sqlite');
  if (!existsSync(original)) throw new Error(`Instance database does not exist: ${id}`);
  // Always preflight on a consistent isolated copy before obtaining permission
  // to modify this instance. No generated replacement understanding is created.
  const now = Date.now(), verification = await isolatedVerification(original, now);
  let applied: ReturnType<typeof repairCopyOrOfflineInstance> | undefined, backupDirectory: string | undefined;
  if (apply) {
    const release = await acquireRuntimeLock(dataRoot);
    try {
      await assertOffline(dataRoot);
      // Re-read exact passages under the runtime lock; a changed live record
      // cannot inherit permission from an earlier successful isolated preflight.
      const db = new DatabaseSync(original, { readOnly: true });
      try { exactMatches(db); } finally { db.close(); }
      backupDirectory = join(dataRoot, 'backups', `self-understanding-${new Date().toISOString().replaceAll(':', '-')}`);
      mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
      await copyDatabase(original, join(backupDirectory, `${id}.sqlite`));
      const projection = join(directory, 'understandings');
      if (existsSync(projection)) cpSync(projection, join(backupDirectory, 'understandings'), { recursive: true, errorOnExist: true, force: false });
      applied = repairCopyOrOfflineInstance(directory, Date.now());
    } finally { await release(); }
  }
  const report = { at: new Date().toISOString(), instance: id, mode: apply ? 'applied-offline' : 'isolated-verification', liveWrites: apply ? applied!.retired : 0, modelCalls: 0,
    ...(backupDirectory ? { backupDirectory } : {}), verification, ...(applied ? { applied } : {}) };
  reportPath ??= resolve('outputs', apply ? 'self-understanding-repair-applied.json' : 'self-understanding-repair-verification.json');
  mkdirSync(resolve(reportPath, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ instance: id, mode: report.mode, liveWrites: report.liveWrites, modelCalls: 0, reviewedRecords: verification.matches.length,
    originalRecordsUnchanged: verification.originalRecordsUnchanged, projectionVerified: verification.files, ...(backupDirectory ? { backupDirectory } : {}), report: reportPath }, null, 2));
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await repairSelfUnderstanding(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
