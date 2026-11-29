import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Store} from '../src/store.ts';
import {loadPersona,createInitialState} from '../src/domain.ts';
import {appendNovel} from '../src/narrative-store.ts';
import {collectSemanticObjects} from '../src/semantic-runtime.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z');
const persona=await loadPersona(resolve('characters/linche.json'));
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-semantic-budget-')),store=new Store(dir);store.set('persona',persona);store.set('state',createInitialState(persona,NOW));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
function source(store:Store,id:string,text:string,at=NOW){
  appendNovel(store,{id,sourceEventId:`event-${id}`,at,author:'perception',kind:'perception',knownBy:['character'],sourceIds:[],text});
  store.db.prepare('INSERT INTO memory_evidence_index(id,source_type,source_id,occurred_at) VALUES (?,?,?,?)').run(id,'novel',id,at);
}
function countEvidenceScan(store:Store,work:()=>unknown):number {
  const db=store.db;let rows=0;
  (store as any).db=new Proxy(db,{get(target,key){if(key==='prepare')return(sql:string)=>{const statement=db.prepare(sql);if(!/^SELECT id FROM memory_evidence_index ORDER BY seq DESC/.test(sql))return statement;
    return new Proxy(statement,{get(original,method){if(method==='iterate')return(...args:unknown[])=>{const it=statement.iterate(...args as any);return{[Symbol.iterator](){return this;},next(){const value=it.next();if(!value.done)rows++;return value;},return(){return it.return?.()??{done:true};}};};const value=Reflect.get(original,method,original);return typeof value==='function'?value.bind(original):value;}});
  };const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});
  try{work();return rows;}finally{(store as any).db=db;}
}

test('semantic collection stops when its byte budget fills rather than scanning the remaining history',t=>{
  const store=fixture(t);for(let index=0;index<160;index++)source(store,`ordinary-${index}`,'这是一段近期真正感知到的事情。');
  source(store,'large-older','中'.repeat(11000));source(store,'large-latest','新'.repeat(11000));
  let result:ReturnType<typeof collectSemanticObjects>|undefined;
  const scanned=countEvidenceScan(store,()=>{result=collectSemanticObjects(store,NOW);});
  assert.equal(scanned,2);assert.equal(result!.evidence.length,1);assert.equal(result!.evidence[0].id,'experience:large-latest');
});

test('invisible and individually oversized candidates have a hard scan bound while normal following material is still eligible',t=>{
  const store=fixture(t);source(store,'usable','仍然可知的简短经历。');source(store,'oversized','长'.repeat(22000));
  let result:ReturnType<typeof collectSemanticObjects>|undefined;
  const scanned=countEvidenceScan(store,()=>{result=collectSemanticObjects(store,NOW);});assert.equal(scanned,2);assert.equal(result!.evidence.length,1);assert.equal(result!.evidence[0].id,'experience:usable');
  // Index pointers to no-longer-visible records are legitimate after forgetting;
  // they must not make the collector search all archived history forever.
  for(let index=0;index<800;index++)store.db.prepare('INSERT INTO memory_evidence_index(id,source_type,source_id,occurred_at) VALUES (?,?,?,?)').run(`missing-${index}`,'novel',`missing-${index}`,NOW);
  const bounded=countEvidenceScan(store,()=>{result=collectSemanticObjects(store,NOW);});assert.equal(bounded,600);assert.equal(result!.evidence.length,0);
});
