import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
import {repairWorkspaceBriefs} from '../src/memory-workspace-repair.ts';
import type {WorkspaceBriefRepair} from '../src/memory-workspace-repair.ts';

const NOW=Date.parse('2026-09-23T08:00:00Z'),digest=(text:string)=>createHash('sha256').update(text).digest('hex');
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'ssai-workspace-copyedit-')),store=new Store(dir);store.set('working_memory_state',{revision:7,cursor:18,updatedAt:NOW,requestedAt:null});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
function item(store:Store,id:string,text='同一内容确实发出了两次（messageId105）。原因未知。',status='active',kind='brief'){
  const value={id,kind,category:'brief',version:1,sourceIds:['real-source-a','real-source-b'],sourceDigests:{'real-source-a':'a','real-source-b':'b'},fromAt:NOW-2000,throughAt:NOW-1000,acquiredAt:NOW-1000,text};
  const bytes=Buffer.byteLength(JSON.stringify({text,fromAt:value.fromAt,throughAt:value.throughAt})),hash=digest(JSON.stringify(value)),body=JSON.stringify({...value,bytes,hash});
  store.db.prepare('INSERT INTO working_memory_items(id,kind,category,status,version,hash,bytes,from_at,through_at,acquired_at,created_at,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,kind,'brief',status,1,hash,bytes,value.fromAt,value.throughAt,value.acquiredAt,NOW,NOW,body);
  return {id,expectedBodyHash:digest(body),replacements:[{before:'（messageId105）',after:''}]} satisfies WorkspaceBriefRepair;
}

test('explicit active-summary copy edits retain genuine repeated communication, provenance and original audit text',t=>{
  const store=fixture(t),request=item(store,'current'),before=JSON.parse(String(store.db.prepare('SELECT body FROM working_memory_items WHERE id=?').get('current')!.body));
  store.db.prepare('INSERT INTO working_memory_sources VALUES (?,?)').run('real-source-a','current');
  store.db.prepare('INSERT INTO working_memory_compactions VALUES (?,?,?,?,?)').run('old-compaction','original-capture','original-summary','{}',NOW);
  const sources=JSON.stringify(store.db.prepare('SELECT * FROM working_memory_sources').all()),compactions=JSON.stringify(store.db.prepare('SELECT * FROM working_memory_compactions').all());
  const result=repairWorkspaceBriefs(store,[request],'仅去除维护编号，不改变真实重复交流与原因未知。',NOW+1);assert.equal(result[0].replayed,false);
  const row=store.db.prepare('SELECT * FROM working_memory_items WHERE id=?').get('current')!,after=JSON.parse(String(row.body));
  assert.equal(after.text,'同一内容确实发出了两次。原因未知。');assert.deepEqual(after.sourceIds,before.sourceIds);assert.deepEqual(after.sourceDigests,before.sourceDigests);assert.equal(after.acquiredAt,before.acquiredAt);
  const {bytes,hash,...data}=after;assert.equal(hash,digest(JSON.stringify(data)));assert.equal(bytes,Buffer.byteLength(JSON.stringify({text:after.text,fromAt:after.fromAt,throughAt:after.throughAt})));
  assert.equal(row.version,2);assert.equal(store.get<any>('working_memory_state')!.revision,8);assert.equal(store.get<any>('working_memory_state')!.cursor,18);
  const audit=store.db.prepare('SELECT before_body,after_body FROM working_memory_brief_repairs').get()!;assert.deepEqual(JSON.parse(String(audit.before_body)),before);assert.deepEqual(JSON.parse(String(audit.after_body)),after);
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM working_memory_sources').all()),sources);assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM working_memory_compactions').all()),compactions);
});

test('the same inspected repair is idempotent and cannot erase genuine technical text elsewhere',t=>{
  const store=fixture(t),quote='对方说：“我正在检查程序里的 messageId999 和系统审计。”',request=item(store,'technical',quote+'随后我发出问候（messageId105）。');
  const first=repairWorkspaceBriefs(store,[request],'去除工程编号',NOW+1),before=store.db.prepare('SELECT body FROM working_memory_items WHERE id=?').get('technical')!.body;
  const next=repairWorkspaceBriefs(store,[request],'去除工程编号',NOW+2);assert.equal(next[0].replayed,true);assert.equal(next[0].afterBodyHash,first[0].afterBodyHash);assert.equal(store.db.prepare('SELECT body FROM working_memory_items WHERE id=?').get('technical')!.body,before);
  assert.ok(JSON.parse(String(before)).text.includes(quote));assert.equal(store.db.prepare('SELECT count(*) n FROM working_memory_brief_repairs').get()!.n,1);
});

test('stale, covered, raw and ambiguous targets fail before any item in the batch changes',t=>{
  for(const variant of ['stale','covered','raw','ambiguous']){
    const store=fixture(t),first=item(store,'first'),second=item(store,'second',variant==='ambiguous'?'两处（messageId105）和（messageId105）。':undefined,variant==='covered'?'covered':'active',variant==='raw'?'raw':'brief');
    if(variant==='stale')second.expectedBodyHash='0'.repeat(64);
    const before=JSON.stringify(store.db.prepare('SELECT * FROM working_memory_items ORDER BY id').all());
    assert.throws(()=>repairWorkspaceBriefs(store,[first,second],'去除已核对的工程编号',NOW+1),/inspected active|exactly once/);
    assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM working_memory_items ORDER BY id').all()),before);assert.equal(store.get<any>('working_memory_state')!.revision,7);
  }
});

test('copy edits cannot use this entry point to append a new story or clear an entire summary',t=>{
  const store=fixture(t),request=item(store,'guard');
  assert.throws(()=>repairWorkspaceBriefs(store,[{...request,replacements:[{before:'原因未知。',after:'此后有人来解释了一切，已经完全解决了。'}]}],'补充新事',NOW+1),/do not add material/);
  const text=JSON.parse(String(store.db.prepare('SELECT body FROM working_memory_items WHERE id=?').get('guard')!.body)).text;
  assert.throws(()=>repairWorkspaceBriefs(store,[{...request,replacements:[{before:text,after:''}]}],'清空',NOW+1),/nonempty/);
});
