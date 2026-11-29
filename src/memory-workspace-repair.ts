import {createHash,randomUUID} from 'node:crypto';
import type {Store} from './store.ts';
import type {WorkingMemoryItem} from './working-memory-types.ts';

export interface WorkspaceBriefRepair {
  id:string;
  /** SHA-256 of the exact previously inspected JSON body, not a text prefix. */
  expectedBodyHash:string;
  replacements:Array<{before:string;after:string}>;
}
export interface WorkspaceBriefRepairReceipt {id:string;beforeBodyHash:string;afterBodyHash:string;charactersRemoved:number;replayed:boolean}
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const validText=(value:unknown,max:number):value is string=>typeof value==='string'&&value.length<=max&&!value.includes('\0');

/** Explicit administrator-reviewed copy edits only. The service should be stopped
 * before using this maintenance entry point. Original experiences, source maps,
 * compaction receipts and covered summaries are never rewritten. */
export function repairWorkspaceBriefs(store:Store,requests:WorkspaceBriefRepair[],reason:string,now:number):WorkspaceBriefRepairReceipt[] {
  if(!Number.isSafeInteger(now)||now<0||!validText(reason,1200)||!reason.trim())throw new Error('Brief repair requires an audit reason and valid time');
  if(!Array.isArray(requests)||!requests.length||requests.length>8||new Set(requests.map(request=>request.id)).size!==requests.length)throw new Error('Brief repair requires distinct exact records');
  for(const request of requests){
    if(!validText(request.id,200)||!request.id||!/^[0-9a-f]{64}$/.test(request.expectedBodyHash)||!Array.isArray(request.replacements)||!request.replacements.length||request.replacements.length>16
      ||request.replacements.some(change=>!validText(change.before,2000)||!change.before||!validText(change.after,2000)||change.after.length>change.before.length))throw new Error('Brief repair requires bounded exact replacements that do not add material');
  }
  const operation=digest(JSON.stringify({requests,reason})),savepoint='brief_repair_'+randomUUID().replaceAll('-','');
  store.db.exec(`SAVEPOINT ${savepoint}`);
  try{
    // This audit table is not a character memory source or file projection.
    store.db.exec(`CREATE TABLE IF NOT EXISTS working_memory_brief_repairs (
      operation TEXT NOT NULL,item_id TEXT NOT NULL,before_body TEXT NOT NULL,after_body TEXT NOT NULL,
      reason TEXT NOT NULL,created_at INTEGER NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(operation,item_id)
    )`);
    const receipts:WorkspaceBriefRepairReceipt[]=[],changes:Array<{id:string;body:string;item:WorkingMemoryItem;receipt:WorkspaceBriefRepairReceipt}>=[];
    for(const request of requests){
      const prior=store.db.prepare('SELECT receipt FROM working_memory_brief_repairs WHERE operation=? AND item_id=?').get(operation,request.id) as {receipt:string}|undefined;
      if(prior){receipts.push({...JSON.parse(prior.receipt),replayed:true});continue;}
      const row=store.db.prepare('SELECT kind,status,body,version,hash,bytes FROM working_memory_items WHERE id=?').get(request.id) as {kind:string;status:string;body:string;version:number;hash:string;bytes:number}|undefined;
      if(!row||row.kind!=='brief'||row.status!=='active'||digest(row.body)!==request.expectedBodyHash)throw new Error('Brief repair target is no longer the inspected active summary');
      const original=JSON.parse(row.body) as WorkingMemoryItem;
      const {hash:oldHash,bytes:oldBytes,...material}=original;
      if(original.kind!=='brief'||original.id!==request.id||original.version!==row.version||oldHash!==row.hash||oldBytes!==row.bytes||digest(JSON.stringify(material))!==oldHash)throw new Error('Brief repair target seal is inconsistent');
      let text=original.text;
      for(const change of request.replacements){
        const index=text.indexOf(change.before);
        if(index<0||text.indexOf(change.before,index+change.before.length)!==-1)throw new Error('Brief repair passage must occur exactly once');
        text=text.slice(0,index)+change.after+text.slice(index+change.before.length);
      }
      if(!text.trim()||text===original.text)throw new Error('Brief repair must leave a nonempty changed summary');
      const next={...material,version:row.version+1,text},bytes=Buffer.byteLength(JSON.stringify({text,fromAt:next.fromAt,throughAt:next.throughAt}));
      const item:WorkingMemoryItem={...next,bytes,hash:digest(JSON.stringify(next))},afterBody=JSON.stringify(item);
      const receipt={id:request.id,beforeBodyHash:request.expectedBodyHash,afterBodyHash:digest(afterBody),charactersRemoved:original.text.length-text.length,replayed:false};
      changes.push({id:request.id,body:row.body,item,receipt});receipts.push(receipt);
    }
    for(const change of changes){
      const result=store.db.prepare("UPDATE working_memory_items SET body=?,hash=?,bytes=?,version=?,updated_at=? WHERE id=? AND status='active' AND body=?")
        .run(JSON.stringify(change.item),change.item.hash,change.item.bytes,change.item.version,now,change.id,change.body);
      if(result.changes!==1)throw new Error('Brief repair target changed during commit');
      store.db.prepare('INSERT INTO working_memory_brief_repairs VALUES (?,?,?,?,?,?,?)').run(operation,change.id,change.body,JSON.stringify(change.item),reason,now,JSON.stringify(change.receipt));
    }
    if(changes.length){const state=store.get<Record<string,unknown>>('working_memory_state');if(state)store.set('working_memory_state',{...state,revision:Number(state.revision??0)+1,updatedAt:now});}
    store.db.exec(`RELEASE ${savepoint}`);return receipts;
  }catch(error){store.db.exec(`ROLLBACK TO ${savepoint}`);store.db.exec(`RELEASE ${savepoint}`);throw error;}
}
