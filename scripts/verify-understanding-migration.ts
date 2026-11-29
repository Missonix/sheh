/** Verify migrations on consistent, private copies. Never open a live Store. */
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { syncUnderstandingFiles } from '../src/understanding.ts';
import { SELF_UNDERSTANDING_REPAIR } from './repair-self-understanding.ts';

const protectedTables=['meta','messages','narrative_entries','reminders','memory_items','events','runs','understanding_journal','relationship_journal','common_ground'];
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function schema(db:DatabaseSync){
  const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
  return Object.fromEntries(protectedTables.filter(table=>tables.has(table)).map(table=>[table,(db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(row=>row.name)]));
}
function snapshot(db:DatabaseSync,columns:Record<string,string[]>){
  return Object.fromEntries(Object.entries(columns).map(([table,fields])=>{
    const rows=db.prepare(`SELECT ${fields.map(field=>`"${field}"`).join(',')} FROM ${table} ORDER BY rowid`).all();
    return [table,{count:rows.length,hash:hash(rows)}];
  }));
}
function markdownFiles(directory:string):string[]{
  return readdirSync(directory,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?markdownFiles(join(directory,entry.name)):entry.isFile()&&entry.name.endsWith('.md')?[join(directory,entry.name)]:[]);
}
const root=resolve('.ssai/instances'),temporary=mkdtempSync(join(tmpdir(),'ssai-understanding-migration-'));
const results=[];
try{
  for(const id of readdirSync(root)){
    const original=join(root,id,'state.sqlite');if(!existsSync(original))continue;
    const directory=join(temporary,id);mkdirSync(directory,{mode:0o700});
    const file=join(directory,'state.sqlite'),live=new DatabaseSync(original,{readOnly:true});
    try{await backup(live,file);}finally{live.close();}
    const copy=new DatabaseSync(file,{readOnly:true}),columns=schema(copy),before=snapshot(copy,columns);copy.close();
    const store=new Store(directory);
    try{
      const projection=syncUnderstandingFiles(store,store.config.clock==='test'?store.config.testNow:Date.now());
      const after=snapshot(store.db,columns),unchanged=JSON.stringify(before)===JSON.stringify(after);
      const integrity=Object.values(store.db.prepare('PRAGMA integrity_check').get()??{})[0];
      const projectionRoot=join(directory,'understandings'),files=markdownFiles(projectionRoot).map(file=>relative(projectionRoot,file));
      const index=readFileSync(join(projectionRoot,'README.md'),'utf8');
      const categoriesPresent=['人物','自己','活动与实践','事物','观念','具体事件','世界与环境'].every(label=>index.includes(`## ${label}`));
      const readable=files.filter(name=>name!=='README.md'&&!name.startsWith('history/')).every(name=>{
        const text=readFileSync(join(projectionRoot,name),'utf8');
        return text.includes('## 当前怎样理解')&&text.includes('## 经历与认识怎样变化')
          ||/^# 对[^\n]+的理解与感受\n\n还没有整理出(?:新的自我认识|自己的看法)。\n?$/.test(text);
      });
      const retired=store.db.prepare("SELECT occurred_at,passage FROM understanding_curation WHERE subject='自己' AND kind='self'").all() as {occurred_at:number;passage:string}[];
      const reviewedRetired=SELF_UNDERSTANDING_REPAIR.items.filter(item=>retired.some(row=>row.occurred_at===item.at&&row.passage===item.passage));
      const main=files.filter(name=>name.startsWith('self-')).map(name=>readFileSync(join(projectionRoot,name),'utf8')).join('\n');
      const history=files.filter(name=>name.startsWith('history/')).map(name=>readFileSync(join(projectionRoot,name),'utf8')).join('\n');
      const retiredProjection=reviewedRetired.every(item=>!main.includes(item.passage)&&!history.includes(item.passage));
      const noCurationInstructions=files.every(name=>!/已移出有效认识|仅保留历史，不作当前结论|管理员.*(?:移出|退出)|认识退出记录/.test(readFileSync(join(projectionRoot,name),'utf8')));
      const emptyHistoryRemoved=files.some(name=>name.startsWith('history/'))||!existsSync(join(projectionRoot,'history'));
      const pendingReviews=Number((store.db.prepare('SELECT count(*) AS n FROM understanding_review_queue').get() as {n:number}).n);
      results.push({id,unchanged,integrity,protected:before,categoriesPresent,readable,reviewedRetired:reviewedRetired.length,retiredProjection,noCurationInstructions,emptyHistoryRemoved,pendingReviews,projection,files});
      if(!unchanged||integrity!=='ok'||!categoriesPresent||!readable||!retiredProjection||!noCurationInstructions||!emptyHistoryRemoved)throw new Error(`Isolated understanding migration failed for ${id}`);
    }finally{store.close();}
  }
  const result={at:new Date().toISOString(),scope:'isolated SQLite copies',liveWrites:0,modelCalls:0,results};
  mkdirSync(resolve('outputs'),{recursive:true});
  writeFileSync(resolve('outputs/understanding-migration-verification.json'),JSON.stringify(result,null,2),{mode:0o600});
  console.log(JSON.stringify({scope:result.scope,liveWrites:0,modelCalls:0,instances:results.map(({id,unchanged,integrity,categoriesPresent,readable,files})=>({id,unchanged,integrity,categoriesPresent,readable,files})),report:'outputs/understanding-migration-verification.json'},null,2));
}finally{rmSync(temporary,{recursive:true,force:true});}
