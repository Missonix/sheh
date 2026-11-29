/** Real-data migration rehearsal. Only consistent backups of live SQLite files
 * are opened through Store. No model requests, messages, or external tools. */
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Store } from '../src/store.ts';
import { refreshWorkingContext } from '../src/working-context.ts';
import { workingMemoryOverview } from '../src/working-memory.ts';
import { queryEpisodeMemories, episodeReceiptIsCurrent } from '../src/episode-memory.ts';
import { captureKnowledgeRevisionSignature, assertKnowledgeRevisionSignatureCurrent } from '../src/knowledge-revisions.ts';
import { readFileSync } from 'node:fs';
import { collectSemanticObjects } from '../src/semantic-runtime.ts';
import { buildMemoryConsolidationContext } from '../src/memory-store.ts';
import { instanceDiagnostics } from '../src/diagnostics.ts';

const protectedTables=['messages','narrative_entries','reminders','events','runs','memory_items','understanding_journal','relationship_journal'];
function snapshot(db:DatabaseSync){
  const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
  return Object.fromEntries(protectedTables.filter(table=>tables.has(table)).map(table=>{
    const rows=db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
    return [table,{count:rows.length,hash:createHash('sha256').update(JSON.stringify(rows)).digest('hex')}];
  }));
}
const temporary=mkdtempSync(join(tmpdir(),'ssai-memory-context-v3-')),root=resolve('.ssai/instances'),results=[];
try{
  for(const id of readdirSync(root)){
    const original=join(root,id,'state.sqlite');if(!existsSync(original))continue;
    const destination=join(temporary,id);mkdirSync(destination,{mode:0o700});
    const live=new DatabaseSync(original,{readOnly:true});try{await backup(live,join(destination,'state.sqlite'));}finally{live.close();}
    const cognition=resolve('cognition',id);
    if(existsSync(cognition))cpSync(cognition,join(destination,'cognition'),{recursive:true});
    const read=new DatabaseSync(join(destination,'state.sqlite'),{readOnly:true}),before=snapshot(read);read.close();
    const store=new Store(destination),now=Date.now();
    try{
      const signature=captureKnowledgeRevisionSignature(store,now);
      const start=performance.now();refreshWorkingContext(store,now);const assemblyMs=Math.round((performance.now()-start)*100)/100;
      const overview=workingMemoryOverview(store,now);
      const query=store.get<{focus:string}>('narrative_mind')?.focus??'';
      const recalledAt=performance.now(),page=queryEpisodeMemories(store,query.slice(0,2000),now,{automatic:true,limit:3});
      const recallMs=Math.round((performance.now()-recalledAt)*100)/100;
      if(!page.receipts.every(receipt=>episodeReceiptIsCurrent(store,receipt,now,{automatic:true})))throw new Error(`${id}: episode receipt is not replayable`);
      // Rehearse the batch readers too: a fast foreground snapshot alone does
      // not establish that background source validation will leave RPC usable.
      const semanticStarted=performance.now(),semantic=collectSemanticObjects(store,now);
      const semanticMs=Math.round((performance.now()-semanticStarted)*100)/100;
      const consolidationStarted=performance.now(),consolidation=buildMemoryConsolidationContext(store,now);
      const consolidationMs=Math.round((performance.now()-consolidationStarted)*100)/100;
      const diagnosticsStarted=performance.now();
      instanceDiagnostics(store,{id,name:store.persona.name,provider:store.config.provider,clock:store.config.clock,now,paused:store.config.paused,
        sleeping:false,version:store.state.version,pendingEvents:0,pendingActions:0},temporary);
      const diagnosticsMs=Math.round((performance.now()-diagnosticsStarted)*100)/100;
      if(Math.max(assemblyMs,semanticMs,consolidationMs,diagnosticsMs)>5000)throw new Error(`${id}: a synchronous memory read path exceeded five seconds`);
      assertKnowledgeRevisionSignatureCurrent(store,signature,now);
      if(JSON.stringify(before)!==JSON.stringify(snapshot(store.db)))throw new Error(`${id}: migration or passive assembly changed protected history`);
      const integrity=store.db.prepare('PRAGMA integrity_check').get();if(Object.values(integrity??{})[0]!=='ok')throw new Error(`${id}: integrity check failed`);
      results.push({id,historyUnchanged:true,integrity:'ok',protected:before,assemblyMs,recallMs,episodes:page.entries.length,
        background:{semanticMs,consolidationMs,diagnosticsMs,evidenceCandidates:semantic.evidence.length,consolidationEvidence:consolidation?.evidence.length??0},
        workspace:{windowTokens:overview.windowTokens,usedTokens:overview.usedTokens,selectedTokens:overview.selectedTokens},
        retiredSelfEntries:Number(store.db.prepare("SELECT count(*) AS n FROM understanding_curation").get()?.n??0)});
    }finally{store.close();}
  }
  const selfFile=join(root,'linche','understandings','self-自己-aa24cd56e22c67aab091.md');
  const report={at:new Date().toISOString(),scope:'consistent isolated SQLite copies',liveWrites:0,modelCalls:0,results,
    selfFileUnchanged:existsSync(selfFile)?!readFileSync(selfFile,'utf8').includes('已移出'):null};
  mkdirSync(resolve('outputs'),{recursive:true});writeFileSync(resolve('outputs/memory-context-v3-verification.json'),JSON.stringify(report,null,2),{mode:0o600});
  console.log(JSON.stringify(report,null,2));
}finally{rmSync(temporary,{recursive:true,force:true});}
