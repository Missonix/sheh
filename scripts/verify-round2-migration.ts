/** Read live databases only for a consistent backup; initialize the new schema
 * exclusively on temporary copies. No model, runtime, message, or tool call. */
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';

const protectedTables=['messages','narrative_entries','reminders','memory_items','events','runs'];
function snapshot(db:DatabaseSync){
  const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
  const records=Object.fromEntries(protectedTables.filter(table=>tables.has(table)).map(table=>{
    const rows=db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
    return [table,{count:rows.length,hash:createHash('sha256').update(JSON.stringify(rows)).digest('hex')}];
  }));
  const settings=db.prepare("SELECT key,value FROM meta WHERE key IN ('config','state','persona') ORDER BY key").all();
  return {records,settingsHash:createHash('sha256').update(JSON.stringify(settings)).digest('hex')};
}
const root=resolve('.ssai/instances'),temporary=mkdtempSync(join(tmpdir(),'ssai-round2-migration-'));
const results=[];
try{
  for(const id of readdirSync(root)){
    const original=join(root,id,'state.sqlite');if(!existsSync(original))continue;
    const destination=join(temporary,id);mkdirSync(destination,{mode:0o700});
    const file=join(destination,'state.sqlite'),live=new DatabaseSync(original,{readOnly:true});
    try{await backup(live,file);}finally{live.close();}
    const copy=new DatabaseSync(file,{readOnly:true}),before=snapshot(copy);copy.close();
    const store=new Store(destination);
    try{
      const after=snapshot(store.db),unchanged=JSON.stringify(before)===JSON.stringify(after);
      const integrity=store.db.prepare('PRAGMA integrity_check').get();
      const tables=(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {name:string}[]).map(row=>row.name);
      results.push({id,unchanged,integrity,protected:before,tables:tables.filter(name=>/thread|common_ground|behavior|action_outcome/.test(name))});
      if(!unchanged||Object.values(integrity??{})[0]!=='ok')throw new Error(`Isolated migration verification failed for ${id}`);
    }finally{store.close();}
  }
  mkdirSync(resolve('outputs'),{recursive:true});
  const result={at:new Date().toISOString(),scope:'isolated SQLite copies',liveWrites:0,modelCalls:0,results};
  writeFileSync(resolve('outputs/round2-migration-verification.json'),JSON.stringify(result,null,2),{mode:0o600});
  console.log(JSON.stringify(result,null,2));
}finally{rmSync(temporary,{recursive:true,force:true});}
