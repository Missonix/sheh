/** Read the live database only to create an isolated SQLite backup. The repair
 * itself and its replay checks run exclusively on that disposable copy. */
import {DatabaseSync,backup} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Store} from '../src/store.ts';
import {repairWorkspaceBriefs} from '../src/memory-workspace-repair.ts';
import {workingMemoryOverview} from '../src/working-memory.ts';

const planPath=resolve('outputs/workspace-brief-repair-plan-2026-09-23.json'),plan=JSON.parse(readFileSync(planPath,'utf8'));
const directory=mkdtempSync(join(tmpdir(),'ssai-brief-copy-verification-')),live=new DatabaseSync(resolve('.ssai/instances/linche/state.sqlite'),{readOnly:true});
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
let store:Store|undefined;
try{
  await backup(live,join(directory,'state.sqlite'));live.close();store=new Store(directory);
  const target=new Set(plan.requests.map((item:any)=>item.id));
  const tables=(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name:string}[]).map(row=>row.name).filter(name=>!['meta','working_memory_items','working_memory_brief_repairs'].includes(name));
  const snapshot=()=>Object.fromEntries(tables.map(name=>[name,hash(store!.db.prepare(`SELECT * FROM "${name.replaceAll('"','""')}" ORDER BY rowid`).all())]));
  const before=snapshot(),metaBefore=store.db.prepare("SELECT * FROM meta WHERE key!='working_memory_state' ORDER BY key").all(),otherBefore=store.db.prepare('SELECT * FROM working_memory_items ORDER BY id').all().filter((row:any)=>!target.has(row.id));
  const stateBefore=store.get<any>('working_memory_state'),now=Date.now(),receipts=repairWorkspaceBriefs(store,plan.requests,plan.reason,now),after=snapshot();
  if(hash(before)!==hash(after)||hash(metaBefore)!==hash(store.db.prepare("SELECT * FROM meta WHERE key!='working_memory_state' ORDER BY key").all())||hash(otherBefore)!==hash(store.db.prepare('SELECT * FROM working_memory_items ORDER BY id').all().filter((row:any)=>!target.has(row.id))))throw new Error('Unexpected changes outside inspected summary, workspace revision and repair audit');
  const stateAfter=store.get<any>('working_memory_state');if(hash({...stateBefore,revision:stateAfter.revision,updatedAt:stateAfter.updatedAt})!==hash(stateAfter)||stateAfter.revision!==stateBefore.revision+1)throw new Error('Workspace state changed beyond revision/time');
  const projection=workingMemoryOverview(store,now,true),afterBodies=store.db.prepare('SELECT id,body FROM working_memory_items ORDER BY id').all();
  const revised=afterBodies.filter((row:any)=>target.has(row.id)).map((row:any)=>JSON.parse(row.body));
  if(revised.some((item:any)=>!projection.items?.some(projected=>projected.id===item.id)))throw new Error('Repaired active summary failed its ordinary source/digest validation');
  const replay=repairWorkspaceBriefs(store,plan.requests,plan.reason,now+1);if(!replay.every(receipt=>receipt.replayed)||hash(afterBodies)!==hash(store.db.prepare('SELECT id,body FROM working_memory_items ORDER BY id').all()))throw new Error('Repair replay was not idempotent');
  const integrity=store.db.prepare('PRAGMA integrity_check').get();if(integrity?.integrity_check!=='ok')throw new Error('SQLite integrity check failed');
  const report={at:new Date(now).toISOString(),scope:'Read-only live backup; isolated copy repair only; no model, message, file projection or live mutation',planPath,receipts,replay,protectedTableCount:tables.length,protectedTablesUnchanged:true,otherMetaUnchanged:true,otherWorkingMemoryItemsUnchanged:true,ordinaryProjectionValid:true,integrity,summaryCharacters:revised.map((item:any)=>item.text.length)};
  const path=resolve('outputs/workspace-brief-repair-dry-run-2026-09-23.json');writeFileSync(path,JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify({path,protectedTableCount:tables.length,ordinaryProjectionValid:true,summaryCharacters:report.summaryCharacters}));
}finally{try{live.close();}catch{}store?.close();rmSync(directory,{recursive:true,force:true});}
