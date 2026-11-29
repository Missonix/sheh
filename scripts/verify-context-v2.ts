/** Read live state only to create an isolated SQLite backup. All migrations and
 * prompt assembly run on the copy. This script never calls a model. */
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { Store } from '../src/store.ts';
import { refreshWorkingContext } from '../src/working-context.ts';
import { workingMemoryOverview } from '../src/working-memory.ts';
import { characterNarrativeContext } from '../src/narrative-store.ts';
import { selectMemories } from '../src/memory-store.ts';
import { selectCognition } from '../src/cognition-store.ts';
import { prepareCharacterPrompt } from '../src/character-narrative.ts';
import { partitionCharacterPrompt } from '../src/character-context.ts';
import { estimateContextTokens } from '../src/context-budget.ts';
import type { CharacterContext } from '../src/narrative-types.ts';

const digest=(db:DatabaseSync)=>Object.fromEntries(['messages','narrative_entries','reminders','memory_items'].map(table=>{
  const rows=db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  return[table,{count:rows.length,hash:createHash('sha256').update(JSON.stringify(rows)).digest('hex')}];
}));

async function main(){
  if(existsSync('.env'))process.loadEnvFile('.env');
  const now=Date.now(),dir=mkdtempSync(join(tmpdir(),'ssai-context-v2-')),file=join(dir,'state.sqlite');
  let store:Store|undefined;
  try{
    const live=new DatabaseSync(resolve('.ssai/instances/linche/state.sqlite'),{readOnly:true});
    try{await backup(live,file);}finally{live.close();}
    const copy=new DatabaseSync(file,{readOnly:true}),before=digest(copy);copy.close();
    cpSync(resolve('cognition/linche'),join(dir,'cognition'),{recursive:true});
    store=new Store(dir);refreshWorkingContext(store,now);
    const overview=workingMemoryOverview(store,now,true);
    const context:CharacterContext={instanceId:store.config.id,now,persona:store.persona,state:store.state,
      trigger:{id:'workspace-projection',kind:'wake',body:{},createdAt:now},narrative:characterNarrativeContext(store,now),
      memories:[],recentMessages:[],availableTools:[],memoryContext:selectMemories(store,'',now),cognition:selectCognition(store,'',now)};
    const prepared=prepareCharacterPrompt(context),parts=partitionCharacterPrompt(prepared.prompt,prepared.sections);
    const after=digest(store.db),unchanged=JSON.stringify(before)===JSON.stringify(after);
    if(!unchanged)throw new Error('Isolated migration changed original experience or memory records');
    if(parts.sections.reduce((sum,item)=>sum+item.bytes,0)!==Buffer.byteLength(prepared.prompt))throw new Error('Prompt source accounting does not cover the exact request');
    const report:any={at:new Date(now).toISOString(),scope:'isolated copy, no real inbox input or external action',integrity:store.db.prepare('PRAGMA integrity_check').get(),
      originalRecordsUnchanged:unchanged,counts:Object.fromEntries(Object.entries(before).map(([key,value])=>[key,value.count])),
      workspace:{windowTokens:overview.windowTokens,usedTokens:overview.usedTokens,freeTokens:overview.freeTokens,reservedTokens:overview.reservedTokens,
        accountingVersion:overview.accountingVersion,estimated:overview.budgetSnapshot.estimated,sections:overview.sections.map(item=>({id:item.id,tokens:item.tokens}))},
      prompt:{bytes:Buffer.byteLength(prepared.prompt),estimatedTokens:estimateContextTokens(prepared.prompt),partitionsExact:true,natural:prepared.prompt.includes('【此刻】'),
        hasHostKeys:/"(?:sourceEventId|messageId|knownBy|sourceDigests|configurationId)"\s*:/.test(prepared.prompt)}};
    if(report.prompt.hasHostKeys)throw new Error('Engineering metadata was found in role input');
    mkdirSync(resolve('outputs'),{recursive:true});writeFileSync(resolve('outputs/context-v2-verification.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));
  }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
}
main().catch(error=>{console.error(String(error?.message??'Context verification failed').slice(0,300));process.exitCode=1;});
