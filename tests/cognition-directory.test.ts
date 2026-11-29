import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.ts';
import { cognitionDirectory, cognitionSnapshot, ensureCognition } from '../src/cognition-store.ts';

const NOW=Date.parse('2026-09-21T04:00:00Z');
function fixture(t:any){
  const project=mkdtempSync(join(tmpdir(),'ssai-cog-dir-')),stores:Store[]=[];
  t.after(()=>{stores.forEach(store=>store.close());rmSync(project,{recursive:true,force:true});});
  const open=(data:string,id='fixture')=>{const store=new Store(join(data,'instances',id));stores.push(store);return store;};
  const init=(store:Store)=>{store.set('config',{id:'fixture'});store.set('persona',{name:'测试角色',identity:'只用于隔离测试',personality:['谨慎'],values:[],desires:[]});};
  return{project,open,init};
}

test('standard instances have editable project trees; custom roots and character ids stay isolated',t=>{
  const {project,open,init}=fixture(t),data=join(project,'.ssai'),a=open(data,'alice'),b=open(data,'bob'),custom=open(join(project,'isolated-data'),'alice'),parent=open(project,'alice');
  for(const store of [a,b,custom,parent]){init(store);ensureCognition(store,NOW);}
  assert.equal(cognitionDirectory(a),join(project,'cognition/alice'));
  assert.equal(cognitionDirectory(b),join(project,'cognition/bob'));
  assert.equal(cognitionDirectory(custom),join(project,'isolated-data/instances/alice/cognition'));
  assert.equal(cognitionDirectory(parent),join(project,'instances/alice/cognition'));
  const relative='身份/身份与经历.md',original=readFileSync(join(cognitionDirectory(a),relative),'utf8');
  writeFileSync(join(cognitionDirectory(a),relative),original.replaceAll('只用于隔离测试','只属于 alice 的新认识'));
  assert.match(cognitionSnapshot(a,NOW).entries.find(e=>e.id==='self.identity')!.body,/alice/);
  for(const other of [b,custom,parent])assert.doesNotMatch(cognitionSnapshot(other,NOW).entries.find(e=>e.id==='self.identity')!.body,/alice/);
  assert.equal(existsSync(join(a.dir,'cognition')),false);
});

test('legacy tree migration preserves bytes, revision, deletions and initialization across restart',t=>{
  const {project,open,init}=fixture(t),data=join(project,'.ssai'),store=open(data);init(store);
  const legacyRoot=cognitionDirectory(store);
  for(const [path,id,body] of [['身份/身份与经历.md','self.identity','只用于隔离测试'],['性格/性格倾向.md','self.personality','谨慎']]){
    const file=join(legacyRoot,path);mkdirSync(join(file,'..'),{recursive:true});
    writeFileSync(file,`---\n${JSON.stringify({schemaVersion:1,id,title:id,summary:body,scope:'identity',resident:true,origin:'persona',recallCues:[]})}\n---\n${body}`);
  }
  const initial=cognitionSnapshot(store,NOW),target=cognitionDirectory(store),legacy=join(store.dir,'cognition');
  const identity=join(target,'身份/身份与经历.md');
  writeFileSync(identity,readFileSync(identity,'utf8').replaceAll('只用于隔离测试','已经手动修改的身份'));
  rmSync(join(target,'性格/性格倾向.md'));
  const before=cognitionSnapshot(store,NOW+1),body=readFileSync(identity),marker=readFileSync(join(target,'.initialized'));
  assert.notEqual(before.revision,initial.revision);
  renameSync(target,legacy); // Simulate the former deployed location with initialized metadata.
  const restarted=open(data),after=cognitionSnapshot(restarted,NOW+2);
  assert.equal(after.revision,before.revision);assert.equal(existsSync(legacy),false);
  assert.deepEqual(readFileSync(identity),body);assert.deepEqual(readFileSync(join(target,'.initialized')),marker);
  assert.equal(existsSync(join(target,'性格/性格倾向.md')),false);
  assert.equal(after.entries.length,1);assert.equal(after.history.length,before.history.length);
  rmSync(target,{recursive:true});
  assert.equal(cognitionSnapshot(open(data),NOW+3).entries.length,0,'a later deletion must not restore persona material');
});

test('migration refuses conflicting or linked destinations without changing either tree',t=>{
  const {project,open,init}=fixture(t),store=open(join(project,'.ssai'));init(store);
  const target=cognitionDirectory(store),legacy=join(store.dir,'cognition');
  mkdirSync(legacy);writeFileSync(join(legacy,'.initialized'),'legacy-marker');
  mkdirSync(target,{recursive:true});writeFileSync(join(target,'existing.md'),'authored-content');
  assert.throws(()=>ensureCognition(store,NOW),{code:'COGNITION_MIGRATION_CONFLICT'});
  assert.equal(readFileSync(join(legacy,'.initialized'),'utf8'),'legacy-marker');
  assert.equal(readFileSync(join(target,'existing.md'),'utf8'),'authored-content');
  rmSync(join(project,'cognition'),{recursive:true});
  const outside=join(project,'outside');mkdirSync(outside);symlinkSync(outside,join(project,'cognition'));
  assert.throws(()=>ensureCognition(store,NOW),/real directories/);
  assert.deepEqual(readdirSync(outside),[]);assert.equal(existsSync(legacy),true);
});
