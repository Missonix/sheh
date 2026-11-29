import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.ts';
import { loadPersona, createInitialState } from '../src/domain.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { buildMemoryConsolidationContext, queryMemories, selectMemories, visibleMemoryItems } from '../src/memory-store.ts';
import { readExperiences } from '../src/memory-evidence.ts';
import { collectSemanticObjects, SemanticWorker } from '../src/semantic-runtime.ts';
import { readSemanticLinks } from '../src/semantic-store.ts';
import { JevClient, JevError, jevConfig, judgmentError, type Judge } from '../src/jev.ts';
import type { MemoryItem } from '../src/memory-types.ts';

async function main(){
  if(process.argv.slice(2).some(arg=>!['--live','--help'].includes(arg)))throw new Error('invalid_arguments');
  if(!process.argv.includes('--live')||process.argv.includes('--help')){
    console.log('node --disable-warning=ExperimentalWarning scripts/verify-semantic-cache.ts --live\n最多两批真实 Jev 判断；隔离合成经历，不读取真实角色记录，不调用角色或后台巩固 LLM。');return;
  }
  if(existsSync('.env'))process.loadEnvFile('.env');
  if(!process.env.TYPESAFE_API_KEY?.trim())throw new JevError('not_configured');
  // These overrides affect this validation process only, never the project .env.
  process.env.SSAI_JEV_MODE='prefer';process.env.SSAI_JEV_MEMORY_INDEX='on';process.env.SSAI_JEV_EVIDENCE='on';
  const config=jevConfig({SSAI_JEV_MODE:'prefer',SSAI_JEV_PERCEPTION:'off',SSAI_JEV_INTENTIONS:'off',SSAI_JEV_MEMORY_INDEX:'on',SSAI_JEV_EVIDENCE:'on'});
  const dir=mkdtempSync(join(tmpdir(),'ssai-semantic-cache-live-')),store=new Store(dir),client=new JevClient();
  const persona=await loadPersona(resolve('characters/linche.json'));
  let now=Date.parse('2026-09-22T07:00:00Z'),calls=0,readCalls=0;const started=now;
  const requests:Array<Record<string,unknown>>=[];
  const judge:Judge={judge:async(batch,options)=>{
    if(calls>=2)throw new Error('Synthetic validation allows at most two batches');
    calls++;const at=performance.now(),result=await client.judge(batch,options);
    requests.push({ordinal:calls,questions:Object.keys(batch.questions).length,durationMs:performance.now()-at,result});return result;
  }};
  try{
    store.set('config',{id:'synthetic-semantic',provider:'demo',paused:false});store.set('persona',persona);
    const initial=createInitialState(persona,now);store.set('state',initial);
    const samples=[
      {key:'park_photo_session',source:'周二下午，我和小岚在城南公园拍摄银杏，约定周五一起挑选照片。',content:'周二下午和小岚在城南公园拍银杏，已经约好周五共同选片。'},
      {key:'park_photo_help',source:'那次城南公园拍银杏时，小岚帮我挡住反光；她说周五选片时可以先看逆光那几张。',content:'小岚在城南公园拍银杏时帮忙遮反光，并建议周五先挑逆光照片。'},
    ];
    for(const [index,sample] of samples.entries()){
      const at=now-10_000+index,source=appendNovel(store,{id:`synthetic-source:${sample.key}`,sourceEventId:`synthetic-event:${sample.key}`,at,author:'character',kind:'psychology',knownBy:['character'],sourceIds:[],text:sample.source});
      const memory:MemoryItem={id:sample.key,key:sample.key,content:sample.content,sourceIds:[source.id],kind:'experience',layer:'long',reason:'由合成隔离经历提供的记忆，检验同一经历的关联。',confidence:.99,core:false,topic:sample.key,retention:'stable',validUntil:null,occurredAt:at,createdAt:at,updatedAt:at,revision:1,status:'active',ownerSet:false};
      store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)').run(memory.key,memory.id,memory.layer,memory.status,0,null,memory.retention,at,JSON.stringify(memory));
    }
    const originalMemories=store.db.prepare('SELECT key,body FROM memory_items ORDER BY key').all();
    const worker=new SemanticWorker(config,judge);
    await worker.tick(store,()=>now,()=>undefined,()=>false,()=>false);
    const primingCalls=calls;now+=10_000;
    await worker.tick(store,()=>now,()=>undefined,()=>false,()=>false);
    await worker.tick(store,()=>now,()=>undefined,()=>false,()=>false);
    const beforeReadCalls=calls,objects=collectSemanticObjects(store,now),all=[...objects.memories,...objects.understandings,...objects.evidence,...objects.statements,...objects.intentions];
    const links=Object.fromEntries(['memory_index','evidence'].map(task=>[task,readSemanticLinks(store,task as 'memory_index'|'evidence',all,{enabled:true,now,includeUncertain:true})]));
    const read=readExperiences(store,samples.map(sample=>`synthetic-source:${sample.key}`),now);
    const selected=selectMemories(store,'反光',now),search=queryMemories(store,now,{query:'反光'});
    process.env.SSAI_JEV_MEMORY_INDEX='off';const withoutAssociations=queryMemories(store,now,{query:'反光'});process.env.SSAI_JEV_MEMORY_INDEX='on';
    const context=buildMemoryConsolidationContext(store,now);
    if(!context)throw new Error('Synthetic consolidation context unexpectedly empty');
    const evidenceBefore=JSON.stringify(context.evidence);
    // Prove this entry point cannot ask Jev, even when given a callable judge.
    const cacheWorker=new SemanticWorker(config,{judge:async()=>{readCalls++;throw new Error('Cache-only read attempted a network call');}});
    const cacheSteps=await cacheWorker.prepareEvidence(store,context,()=>false);
    const rows=store.db.prepare('SELECT task,step FROM semantic_calls ORDER BY rowid').all() as Array<{task:string;step:string}>;
    const report={at:new Date().toISOString(),scope:'Two synthetic same-experience memories with private known-source ledger records in an isolated Store. At most two real native Jev batches. No production instance/history and no character or Sonnet calls.',
      config,samples,requests,primingCalls,networkCalls:calls,callsBeforeRead:beforeReadCalls,callsAfterRead:calls,cacheJudgeInvocations:readCalls,
      semanticCalls:rows.map(row=>({task:row.task,...JSON.parse(row.step)})),links,
      reads:{exactSources:read.map(value=>({id:value.id,text:value.text})),selectedKeys:selected.long.map(value=>value.key),searchKeys:search.items.map(value=>value.key),searchKeysWithoutAssociations:withoutAssociations.items.map(value=>value.key),cacheSteps,semanticHints:context.semanticHints??[],evidencePreserved:evidenceBefore===JSON.stringify(context.evidence)},
      stateUnchanged:JSON.stringify(store.state)===JSON.stringify(initial),memoryTextUnchanged:JSON.stringify(store.db.prepare('SELECT key,body FROM memory_items ORDER BY key').all())===JSON.stringify(originalMemories),
      storedLinkCount:Number(store.db.prepare('SELECT count(*) n FROM semantic_links').get()!.n),visibleMemoryCount:visibleMemoryItems(store,now).length,simulatedElapsedMs:now-started,
      limitation:'Confidence-qualified links are retrieval hints, not proof of facts. Two synthetic examples do not measure broad quality or economic benefit.'};
    const path=resolve(`outputs/jev-semantic-cache-live-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);mkdirSync('outputs',{recursive:true});writeFileSync(path,JSON.stringify(report,null,2)+'\n',{mode:0o600});
    console.log(JSON.stringify({report:path,networkCalls:calls,semanticCalls:rows.length,storedLinks:report.storedLinkCount,cacheJudgeInvocations:readCalls,semanticHints:context.semanticHints?.length??0,stateUnchanged:report.stateUnchanged,memoryTextUnchanged:report.memoryTextUnchanged,searchKeys:report.reads.searchKeys,searchKeysWithoutAssociations:report.reads.searchKeysWithoutAssociations}));
  }finally{client.close();store.close();rmSync(dir,{recursive:true,force:true});}
}
main().catch(error=>{console.error(JSON.stringify({verified:false,reason:judgmentError(error)}));process.exitCode=1;});
