/** Offline-only, backed-up opt-in for an existing role. Does not send messages,
 * clear context, fabricate reading, or enable other paused characters. */
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {backup,DatabaseSync} from 'node:sqlite';
import {withOfflineKernel} from '../src/server.ts';
import {validId} from '../src/store.ts';
import {ensureOnlineBrowsing,onlineBrowsingAudit} from '../src/online-browsing.ts';
const id=validId(process.argv[2]),root=resolve('.ssai');
const result=await withOfflineKernel(root,async kernel=>{
 const s=kernel.store(id),before=s.config;
 if(before.clock!=='real'||before.provider!=='openclaw')throw Error('Only a real model-backed instance can enable online browsing');
 const dir=join(root,'backups',`online-browsing-${new Date().toISOString().replaceAll(':','-')}`,id);
 mkdirSync(dir,{recursive:true,mode:0o700});await backup(s.db,join(dir,'before.sqlite'));
 const copy=new DatabaseSync(join(dir,'before.sqlite'),{readOnly:true});try{if(Object.values(copy.prepare('PRAGMA integrity_check').get()!)[0]!=='ok')throw Error('Backup failed integrity check');}finally{copy.close();}
 const counts=()=>({messages:s.db.prepare('SELECT count(*) n FROM messages').get()!.n,novel:s.db.prepare('SELECT count(*) n FROM narrative_entries').get()!.n});
 const prior=counts();
 s.transaction(()=>{s.set('config',{...before,allowedTools:[...new Set([...before.allowedTools,'browse_topics' as const,'plan_browsing' as const])]});const state=s.state;state.version++;s.set('state',state);ensureOnlineBrowsing(s,Date.now());});
 const report={name:s.persona.name,pausedUnchanged:s.config.paused===before.paused,historyBefore:prior,historyAfter:counts(),browsing:onlineBrowsingAudit(s),backup:join(dir,'before.sqlite')};
 writeFileSync(join(dir,'migration.json'),JSON.stringify(report,null,2),{mode:0o600});return report;
});
console.log(JSON.stringify(result,null,2));
