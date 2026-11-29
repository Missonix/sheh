import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Store } from './store.ts';
import { visibleMemoryItems } from './memory-store.ts';
import { evidenceScore, resolveFullMemoryEvidence, resolveMemoryEvidence } from './memory-evidence.ts';
import { sourceAllowsAutomaticRecall } from './memory-lifecycle.ts';
import { interpretationRevisions,unresolvedInterpretationRevisions } from './knowledge-revisions.ts';
import type { MemoryEvidence } from './memory-types.ts';
import { COGNITION_SCOPES, type CognitionKind, type CognitionScope, type CognitionEntry, type CognitionSummary, type CognitionContext, type CognitionIssue, type CognitionPage, type CognitionRead, type CognitionUpdate } from './cognition-types.ts';

/* File schema v1: --- newline JSON metadata newline --- newline Markdown body.
 * Required metadata: schemaVersion:1, id, title, summary, scope. Optional:
 * resident:boolean, recallCues:string[], origin:'authored'|'persona',
 * kind:'package'|'topic'|'detail', parentId:string. A package owns CORE.md;
 * topics belong to that package and details belong to one topic.
 * The complete Markdown file is authoritative. There is no writable compiled
 * copy. learned entries are read-only views of reviewed memory, never files.
 */
const MAX_FILE_BYTES=64_000,MAX_DOCUMENTS=256,MAX_DEPTH=6;
const RESIDENT_BYTES=5000,RELEVANT_BYTES=12_000,DIRECTORY_BYTES=6000;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
function cognitionLocation(store:Store):{base:string;parts:string[]}{
  const instance=resolve(store.dir),parent=dirname(instance);
  const dataRoot=dirname(parent);
  // Standard .ssai data lives beside the editable project files. A custom data
  // root keeps its instance-local tree: even --data <project> cannot alias the
  // same character's <project>/.ssai tree.
  if(basename(parent)==='instances'&&basename(dataRoot)==='.ssai')return{base:dirname(dataRoot),parts:['cognition',basename(instance)]};
  return{base:instance,parts:['cognition']};
}
export function cognitionDirectory(store:Store):string{
  const {base,parts}=cognitionLocation(store);return join(base,...parts);
}
const validId=(value:unknown):value is string=>typeof value==='string'&&/^[a-z][a-z0-9_.-]{0,119}$/.test(value);
const summaryOf=(entry:CognitionEntry):CognitionSummary=>{const {body,bodyTruncated,...summary}=entry;return {...summary,bodyChars:entry.bodyChars??body.length};};
function fail(message:string,code='COGNITION_INVALID'):never{throw Object.assign(new Error(message),{code});}
function text(value:unknown,label:string,max:number,empty=false):string{
  if(typeof value!=='string'||(!empty&&!value.trim())||value.length>max||value.includes('\0'))fail(`${label} must be text of at most ${max} characters`);
  return value;
}
function documentPath(value:string):string{
  text(value,'path',300);const parts=value.split('/');
  if(value.includes('\\')||parts.length>MAX_DEPTH||parts.some(part=>!part||part==='.'||part==='..'||part.startsWith('.')||/[\x00-\x1f\x7f]/.test(part))||!value.endsWith('.md'))fail('Cognition paths must be relative Markdown files without traversal');
  return parts.join('/');
}
function safeRoot(store:Store,create=false):string{
  const {base,parts}=cognitionLocation(store),root=cognitionDirectory(store);let current=base;
  for(const part of parts){
    current=join(current,part);
    try{const st=lstatSync(current);if(st.isSymbolicLink()||!st.isDirectory())fail('Cognition root and parent folders must be real directories');}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;if(!create)return root;mkdirSync(current,{mode:0o700});}
  }
  return root;
}
/** Move the old private tree once; never merge two competing authored trees. */
function migrateCognitionDirectory(store:Store,now:number):void{
  const legacy=join(resolve(store.dir),'cognition'),target=cognitionDirectory(store);
  if(legacy===target)return;
  try{const st=lstatSync(legacy);if(st.isSymbolicLink()||!st.isDirectory())fail('Legacy cognition root must be a real directory');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  safeRoot(store);
  if(existsSync(target)&&readdirSync(target).length)fail(`Both cognition directories contain files: ${legacy} and ${target}; resolve the conflict before migration`,'COGNITION_MIGRATION_CONFLICT');
  safeRoot(store,true);
  renameSync(legacy,target);
  store.set('cognition_directory_migrated_v1',{at:now,from:legacy,to:target});
}
function safeFile(store:Store,path:string,createParents=false):string{
  const parts=documentPath(path).split('/'),root=safeRoot(store,createParents);let current=root;
  for(const part of parts.slice(0,-1)){
    current=join(current,part);
    try{const stat=lstatSync(current);if(stat.isSymbolicLink()||!stat.isDirectory())fail('Cognition folders cannot be symlinks or files');}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;if(createParents)mkdirSync(current,{mode:0o700});else throw error;}
  }
  const pathName=join(current,parts.at(-1)!);
  if(!resolve(pathName).startsWith(resolve(root)+sep))fail('Cognition path escaped its root');
  try{const st=lstatSync(pathName);if(st.isSymbolicLink()||!st.isFile())fail('Cognition document must be a regular file');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  return pathName;
}
function readSafe(path:string):string{
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{if(lstatSync(path).size>MAX_FILE_BYTES)fail('Cognition document exceeds 64000 bytes');return readFileSync(fd,'utf8');}finally{closeSync(fd);}
}
function metadata(value:unknown):{id:string;title:string;summary:string;scope:CognitionScope;resident:boolean;recallCues:string[];origin:'authored'|'persona';kind?:CognitionKind;parentId?:string}{
  if(!value||typeof value!=='object'||Array.isArray(value))fail('Cognition metadata must be a JSON object');
  const row=value as Record<string,unknown>;
  if(Object.keys(row).some(key=>!['schemaVersion','id','title','summary','scope','resident','recallCues','origin','kind','parentId'].includes(key))||row.schemaVersion!==1)fail('Unsupported cognition metadata schema');
  if(!validId(row.id))fail('Cognition id must be a stable lowercase identifier');
  if(!(COGNITION_SCOPES as readonly unknown[]).includes(row.scope))fail('Invalid cognition scope');
  if(row.resident!==undefined&&typeof row.resident!=='boolean')fail('resident must be boolean');
  if(row.origin!==undefined&&!['persona','authored'].includes(String(row.origin)))fail('Only authored and persona documents can be stored as files');
  if(row.kind!==undefined&&!['package','topic','detail'].includes(String(row.kind)))fail('Invalid cognition document kind');
  if(row.parentId!==undefined&&!validId(row.parentId))fail('parentId must be a stable lowercase identifier');
  if(row.kind==='package'&&(row.parentId!==undefined||typeof row.summary!=='string'||!row.summary.trim()||row.summary.length>300||/[\r\n]/.test(row.summary)))fail('A package needs one nonempty summary paragraph of at most 300 characters and no parent');
  const cues=row.recallCues??[];if(!Array.isArray(cues)||cues.length>12)fail('At most 12 recall cues');
  return{id:row.id,title:text(row.title,'title',120),summary:text(row.summary,'summary',600,true),scope:row.scope as CognitionScope,resident:row.resident===true,recallCues:cues.map(cue=>text(cue,'recall cue',160)),origin:row.origin==='persona'?'persona':'authored',...(row.kind!==undefined?{kind:row.kind as CognitionKind}:{}),...(row.parentId!==undefined?{parentId:row.parentId as string}:{})};
}
function parseDocument(raw:string,path:string):CognitionEntry{
  const match=/^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);if(!match)fail('Cognition document requires JSON frontmatter');
  let decoded:unknown;try{decoded=JSON.parse(match[1]!);}catch{fail('Cognition frontmatter is not valid JSON');}
  const meta=metadata(decoded),body=text(raw.slice(match[0].length),'body',24_000,true);
  return{...meta,path,body,bodyChars:body.length,revision:hash(raw)};
}
function encodeDocument(entry:Omit<CognitionEntry,'revision'>):string{
  const {id,title,summary,scope,resident,recallCues,origin,body,kind,parentId}=entry;
  if(origin==='learned')fail('Learned cognition is a read-only projection');
  const raw=`---\n${JSON.stringify({schemaVersion:1,id,title,summary,scope,resident,recallCues,origin,kind,parentId},null,2)}\n---\n${body}`;
  if(Buffer.byteLength(raw)>MAX_FILE_BYTES)fail('Cognition document exceeds 64000 bytes');
  parseDocument(raw,entry.path);return raw;
}
function excerpt(value:string,limit=240):string{return value.length<=limit?value:value.slice(0,limit-1)+'…';}
function validateTopology(entries:CognitionEntry[],issues:CognitionIssue[]):CognitionEntry[]{
  const roots=entries.filter(entry=>entry.kind==='package');
  const root=roots.length===1&&roots[0]!.path==='CORE.md'?roots[0]:undefined;
  if(!root){issues.push({code:'invalid_package',path:'CORE.md',message:'认知包需要唯一的 CORE.md 根文件；根摘要不可用时不载入下级内容。'});return[];}
  const accepted:CognitionEntry[]=[{...root,resident:true}],topics=new Set(entries.filter(entry=>entry.kind==='topic'&&entry.parentId===root.id).map(entry=>entry.id));
  for(const entry of entries){
    if(entry.id===root.id)continue;
    if((entry.kind==='topic'&&entry.parentId===root.id)||(entry.kind==='detail'&&entry.parentId!==undefined&&topics.has(entry.parentId))){accepted.push({...entry,resident:false});continue;}
    issues.push({code:'invalid_parent',id:entry.id,path:entry.path,message:'认知包条目必须明确声明层级：主题属于根包，详细材料属于有效主题；未载入此条目。'});
  }
  return accepted;
}
function authored(store:Store):{entries:CognitionEntry[];issues:CognitionIssue[];fingerprints:unknown[];mode?:'package'}{
  const entries:CognitionEntry[]=[],issues:CognitionIssue[]=[],fingerprints:unknown[]=[];let root:string;
  let packageMode=Boolean(store.get('cognition_package_v1'));
  const finish=()=>{
    // Once a package has existed, deleting or damaging its root must never
    // downgrade to the legacy mode which auto-loads arbitrary resident files.
    if(packageMode&&!store.get('cognition_package_v1'))store.set('cognition_package_v1',{version:1});
    const duplicateIds=new Set(entries.filter((entry,index)=>entries.findIndex(other=>other.id===entry.id)!==index).map(entry=>entry.id));
    for(const id of duplicateIds)issues.push({code:'duplicate_id',id,message:'多个文档使用相同 id；全部暂不载入，避免随机选取。'});
    const unique=entries.filter(entry=>!duplicateIds.has(entry.id));
    return{entries:packageMode?validateTopology(unique,issues):unique,issues,fingerprints,...(packageMode?{mode:'package' as const}:{})};
  };
  try{root=safeRoot(store);}catch{issues.push({code:'unsafe_root',message:'认知目录不可读取；根目录必须是独立的真实文件夹。'});return finish();}
  if(!existsSync(root))return finish();
  let seen=0;
  const walk=(relative:string,depth:number)=>{
    let names:string[];
    try{names=readdirSync(join(root,relative)).sort();}catch{issues.push({code:'unreadable',path:relative,message:'目录在读取期间发生变化，未载入。'});fingerprints.push([relative,'unreadable']);return;}
    for(const name of names){
      if(name.startsWith('.'))continue;
      const path=relative?`${relative}/${name}`:name,absolute=join(root,path);let st;
      if(path==='CORE.md')packageMode=true;
      try{st=lstatSync(absolute);}catch{issues.push({code:'unreadable',path,message:'文件在读取期间发生变化，未载入。'});fingerprints.push([path,'unreadable']);continue;}
      if(st.isSymbolicLink()){issues.push({code:'unsafe_path',path,message:'符号链接不会作为角色认知载入。'});fingerprints.push([path,'symlink']);continue;}
      if(st.isDirectory()){if(depth<MAX_DEPTH)walk(path,depth+1);else{issues.push({code:'depth_limit',path,message:'目录层级超过载入上限。'});fingerprints.push([path,'depth_limit']);}continue;}
      if(!name.endsWith('.md'))continue;
      if(++seen>MAX_DOCUMENTS){issues.push({code:'document_limit',message:'认知文件数量超过载入上限，部分条目未载入。'});fingerprints.push([path,st.size,st.mtimeMs]);continue;}
      try{const raw=readSafe(safeFile(store,path));fingerprints.push([path,hash(raw)]);const entry=parseDocument(raw,path);entries.push(entry);if(entry.kind!==undefined||entry.parentId!==undefined)packageMode=true;}
      catch{issues.push({code:'invalid_document',path,message:'文档格式、大小或路径无效；未载入模型。'});fingerprints.push([path,'invalid',st.size,st.mtimeMs]);}
    }
  };
  walk('',1);
  return finish();
}

/** Bootstrap a progressive package from actual persona fields once. Existing
 * trees, including legacy flat documents, are adopted without rewriting them.
 * Deleting a file never restores it. */
export function ensureCognition(store:Store,now:number):void{
  store.db.exec(`CREATE TABLE IF NOT EXISTS cognition_revisions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL, at INTEGER NOT NULL,
    source TEXT NOT NULL, operation TEXT NOT NULL, before_body TEXT, after_body TEXT
  ); CREATE INDEX IF NOT EXISTS cognition_revision_entry ON cognition_revisions(entry_id,seq);`);
  migrateCognitionDirectory(store,now);
  if(store.get('cognition_initialized_v1'))return;
  const root=safeRoot(store,true),marker=join(root,'.initialized');
  if(existsSync(marker)){if(lstatSync(marker).isSymbolicLink()||!lstatSync(marker).isFile())fail('Invalid cognition initialization marker');store.set('cognition_initialized_v1',{at:now,adopted:true});return;}
  const existing=authored(store);
  // Mark before bootstrap; a partial setup must not later recreate manually deleted files.
  writeFileSync(marker,JSON.stringify({version:1,at:now}),{flag:'wx',mode:0o600});
  if(!existing.entries.length&&!existing.issues.length){
    const p=store.persona;
    const phrase=(value:string|undefined,limit:number)=>excerpt((value??'').replace(/\s+/g,' ').replace(/[。！？!?]+/g,'，').trim().replace(/[；;，,]+$/,''),limit);
    const overview=excerpt([phrase(p.name,40),phrase(p.identity,90),phrase(p.personality?.[0],45),phrase(p.values?.[0],45),phrase(p.desires?.[0],50)].filter(Boolean).join('；')+'。',300);
    const core={id:'self.core',path:'CORE.md',title:'对自己的整体认识',summary:overview,body:overview,scope:'identity' as const,kind:'package' as const,origin:'persona' as const,resident:true,recallCues:[]};
    const seeds=[
      {id:'self.identity',path:'身份/身份与经历.md',title:'身份与经历',scope:'identity' as const,body:[p.name,p.identity,p.background].filter(Boolean).join('\n\n'),summary:p.identity||p.name},
      {id:'self.personality',path:'性格/性格倾向.md',title:'性格倾向',scope:'personality' as const,body:(p.personality??[]).map(value=>`- ${value}`).join('\n'),summary:(p.personality??[]).join('；')},
      {id:'self.values',path:'价值与原则/价值取向.md',title:'价值取向',scope:'values' as const,body:(p.values??[]).map(value=>`- ${value}`).join('\n'),summary:(p.values??[]).join('；')},
      {id:'self.desires',path:'愿望/个人愿望.md',title:'个人愿望',scope:'desires' as const,body:(p.desires??[]).map(value=>`- ${value}`).join('\n'),summary:(p.desires??[]).join('；')},
      {id:'self.communication',path:'性格/交流风格.md',title:'交流风格',scope:'personality' as const,body:p.communicationStyle??'',summary:p.communicationStyle??''},
    ];
    // Remember the mode before writing so an interrupted first setup cannot
    // expose flat children if CORE.md disappears before the first snapshot.
    store.set('cognition_package_v1',{version:1});
    writeFileSync(safeFile(store,core.path,true),encodeDocument(core),{flag:'wx',mode:0o600});
    for(const seed of seeds){if(!seed.body.trim())continue;const entry={...seed,summary:excerpt(seed.summary),kind:'topic' as const,parentId:core.id,origin:'persona' as const,resident:false,recallCues:[]};writeFileSync(safeFile(store,entry.path,true),encodeDocument(entry),{flag:'wx',mode:0o600});}
  }
  store.set('cognition_initialized_v1',{at:now,adopted:existing.entries.length>0});
}
function reviewedSourceCurrent(store:Store,id:string,snapshot:{evidence?:MemoryEvidence[];sourceEvidence?:MemoryEvidence[]},now:number,currentUserEventId?:string):boolean{
  const source=resolveFullMemoryEvidence(store,id,now,currentUserEventId);if(!source)return false;
  const fragments=[...(snapshot.evidence??[]),...(snapshot.sourceEvidence??[])].filter(row=>row.id===id);
  return fragments.length>0&&fragments.every(row=>{
    if(row.kind!==source.kind||row.at!==source.at||row.sourceEventId!==source.sourceEventId||row.acquiredAt!==source.acquiredAt)return false;
    if(row.offset!==undefined)return Number.isSafeInteger(row.offset)&&row.offset>=0&&source.text.slice(row.offset,row.offset+row.text.length)===row.text&&(row.originalChars===undefined||row.originalChars===source.text.length);
    return row.text===source.text||row.text===resolveMemoryEvidence(store,id,now,currentUserEventId)?.text;
  });
}
function learned(store:Store,now:number,currentUserEventId?:string):CognitionEntry[]{
  const interpretationChanges=interpretationRevisions(store,now);
  return visibleMemoryItems(store,now,currentUserEventId).filter(memory=>!memory.ownerSet&&memory.kind==='self_knowledge'&&memory.layer==='long'&&memory.retention==='stable'&&(memory.validUntil===null||memory.validUntil>now)).flatMap(memory=>{
    const raw=JSON.parse(String(store.db.prepare('SELECT body FROM memory_items WHERE key=?').get(memory.key)!.body));
    const revisions=store.db.prepare("SELECT r.after_body,j.snapshot FROM memory_revisions r JOIN memory_jobs j ON j.id=r.job_id WHERE r.key=? AND r.operation='upsert' AND j.status='done' AND EXISTS (SELECT 1 FROM memory_job_steps s WHERE s.job_id=j.id AND s.kind='review' AND s.status='completed' AND EXISTS (SELECT 1 FROM json_each(s.output,'$.changedKeys') WHERE value=r.key)) ORDER BY r.id DESC").all(memory.key) as {after_body:string;snapshot:string}[];
    const reviewed=revisions.some(row=>{const before=JSON.parse(row.after_body),snapshot=JSON.parse(row.snapshot);return JSON.stringify(before)===JSON.stringify(raw)&&memory.sourceIds.every(id=>reviewedSourceCurrent(store,id,snapshot,now,currentUserEventId));});
    if(!reviewed)return[];
    const unresolved=unresolvedInterpretationRevisions(store,memory.sourceIds,memory.updatedAt,now,interpretationChanges);
    const body=unresolved.length?'这是当时对自己的理解，后来已经重新考虑过，不能直接当作现在的认识。\n'+memory.content:memory.content;
    const title=memory.topic||memory.key,entry:CognitionEntry={id:`memory:${memory.key}`,path:`后天认识/${memory.key}.md`,title,summary:excerpt(body),body,bodyChars:body.length,scope:'beliefs',resident:false,recallCues:memory.recallCue?[memory.recallCue]:[],origin:'learned',memoryKey:memory.key,sourceIds:memory.sourceIds,revision:hash([raw,memory.temporal,...(unresolved.length?[unresolved.map(row=>row.id)]:[])])};
    return[entry];
  });
}
/** Audit observed versions only; files remain the sole authored source of truth. */
function observeFiles(store:Store,entries:CognitionEntry[],now:number,source='file_observed'):void{
  const previous=store.db.prepare('SELECT entry_id,after_body FROM cognition_revisions WHERE seq IN (SELECT max(seq) FROM cognition_revisions GROUP BY entry_id)').all() as {entry_id:string;after_body:string|null}[];
  const old=new Map(previous.map(row=>[row.entry_id,row.after_body?JSON.parse(row.after_body) as CognitionEntry:null]));
  const current=new Map(entries.map(entry=>[entry.id,entry]));
  const insert=store.db.prepare('INSERT INTO cognition_revisions(entry_id,at,source,operation,before_body,after_body) VALUES (?,?,?,?,?,?)');
  for(const id of new Set([...old.keys(),...current.keys()])){
    const before=old.get(id)??null,after=current.get(id)??null;
    if(before?.revision===after?.revision&&before?.path===after?.path)continue;
    insert.run(id,now,source,after?(before?'update':'add'):'unavailable',before?JSON.stringify(before):null,after?JSON.stringify(after):null);
  }
}
function snapshot(store:Store,now:number,currentUserEventId?:string){
  ensureCognition(store,now);const files=authored(store),allLearned=learned(store,now);
  observeFiles(store,files.entries,now);
  const authorized=currentUserEventId?new Set(learned(store,now,currentUserEventId).map(entry=>entry.id)):null;
  const revision=hash([files.fingerprints,files.issues,allLearned.map(entry=>[entry.id,entry.revision]),store.get('narrative_context_cutoff')??0,store.get('context_cutoff')??0,...(files.mode?[files.mode]:[])]);
  return{revision,entries:[...files.entries,...allLearned.filter(entry=>!authorized||authorized.has(entry.id))],issues:files.issues,...(files.mode?{mode:files.mode}:{})};
}
/** Published/persona documents only. Public profile selection does not need conversation-derived memories. */
export function authoredCognitionEntries(store:Store,now:number):CognitionEntry[]{
  ensureCognition(store,now);
  return authored(store).entries;
}
export function cognitionRevision(store:Store,now:number):string{return snapshot(store,now).revision;}
export function cognitionSnapshot(store:Store,now:number){
  const data=snapshot(store,now);
  const contexts=(store.db.prepare("SELECT c.run_id AS runId,c.created_at AS at,r.status,coalesce(json_extract(c.audit,'$.cognition'),json_extract(c.input,'$.cognition')) AS cognition FROM memory_contexts c LEFT JOIN runs r ON r.id=c.run_id WHERE json_type(c.audit,'$.cognition')='object' OR json_type(c.input,'$.cognition')='object' ORDER BY c.rowid DESC LIMIT 12").all() as {runId:string;at:number;status:string|null;cognition:string}[]).map(row=>({...row,cognition:JSON.parse(row.cognition)}));
  const history=(store.db.prepare('SELECT seq,entry_id AS entryId,at,source,operation,before_body,after_body FROM cognition_revisions ORDER BY seq DESC LIMIT 30').all() as any[]).map(({before_body,after_body,...row})=>({...row,before:before_body?JSON.parse(before_body):null,after:after_body?JSON.parse(after_body):null}));
  return{...data,contexts,history};
}
const synonyms=[['喜欢','喜好','偏好','爱好'],['讨厌','厌恶','不喜欢','反感'],['信任','可信','可靠'],['诚实','诚信','说谎','欺骗'],['原则','底线','边界'],['愿望','理想','梦想','期待'],['性格','个性','脾气'],['欣赏','敬佩','认可']];
function score(entry:CognitionEntry,query:string,includeBody=true):number{
  let expanded=query;for(const group of synonyms)if(group.some(term=>query.includes(term)))expanded+=' '+group.join(' ');
  return evidenceScore([entry.title,entry.summary,entry.path,...entry.recallCues,...(includeBody?[entry.body]:[])].join('\n'),expanded);
}
function bounded<T>(values:T[],maxBytes:number,maxCount:number):T[]{const out:T[]=[];let used=0;for(const value of values){const size=bytes(value);if(out.length>=maxCount||used+size>maxBytes)continue;out.push(value);used+=size;}return out;}
function residentSummaries(entries:CognitionEntry[]):CognitionSummary[]{
  const resident=entries.filter(entry=>entry.resident).map(summaryOf);
  if(resident.reduce((n,item)=>n+bytes(item),0)>RESIDENT_BYTES)fail('常驻认知摘要超过 5000 字节，请缩短摘要或将部分条目设为按需读取。','COGNITION_BUDGET');
  return resident;
}
export function selectCognition(store:Store,query:string,now:number,currentUserEventId?:string):CognitionContext{
  const current=snapshot(store,now,currentUserEventId);
  const revisions=interpretationRevisions(store,now);
  // The authored directory stays available. Learned material can leave ordinary
  // attention while still being discoverable through the explicit read tools.
  const data={...current,entries:current.entries.filter(entry=>{
    if(!(entry.sourceIds??[]).every(id=>sourceAllowsAutomaticRecall(store,id,now)))return false;
    if(entry.origin!=='learned'||!entry.memoryKey)return true;
    const row=store.db.prepare('SELECT body FROM memory_items WHERE key=?').get(entry.memoryKey) as {body:string}|undefined;
    return !!row&&!unresolvedInterpretationRevisions(store,entry.sourceIds??[],JSON.parse(row.body).updatedAt,now,revisions).length;
  })};
  if(data.mode==='package'){
    const root=data.entries.find(entry=>entry.kind==='package');
    if(!root)fail('认知包的 CORE.md 根摘要无效；请修复文件后重试。');
    const resident=residentSummaries([root]),topics=data.entries.filter(entry=>entry.kind==='topic');
    // A metadata match points at a topic; it never fetches that topic's body,
    // a descendant's body, or a learned memory without an explicit tool read.
    const ranked=topics.map(entry=>({entry,score:Math.max(score(entry,query,false),...data.entries.filter(child=>child.kind==='detail'&&child.parentId===entry.id).map(child=>score(child,query,false)))})).filter(row=>row.score>0).sort((a,b)=>b.score-a.score||a.entry.path.localeCompare(b.entry.path));
    const directory=bounded(ranked.map(({entry})=>summaryOf(entry)),DIRECTORY_BYTES,6);
    return{mode:'package',revision:data.revision,resident,relevant:[],directory,omitted:{resident:0,relevant:0,directory:ranked.length-directory.length},budget:{residentMaxBytes:RESIDENT_BYTES,residentBytes:resident.reduce((n,item)=>n+bytes(item),0),relevantMaxBytes:RELEVANT_BYTES,directoryMaxBytes:DIRECTORY_BYTES},issues:data.issues.slice(0,12)};
  }
  const ranked=data.entries.map(entry=>({entry,score:score(entry,query)})).sort((a,b)=>b.score-a.score||a.entry.path.localeCompare(b.entry.path));
  const resident=residentSummaries(data.entries);
  const relevantCandidates=ranked.filter(item=>item.score>0).map(({entry})=>({...entry,body:excerpt(entry.body,2200),bodyTruncated:entry.body.length>2200}));
  const relevant=bounded(relevantCandidates,RELEVANT_BYTES,4),directory=bounded(ranked.map(({entry})=>summaryOf(entry)),DIRECTORY_BYTES,24);
  return{revision:data.revision,resident,relevant,directory,omitted:{resident:0,relevant:relevantCandidates.length-relevant.length,directory:data.entries.length-directory.length},budget:{residentMaxBytes:RESIDENT_BYTES,residentBytes:resident.reduce((n,item)=>n+bytes(item),0),relevantMaxBytes:RELEVANT_BYTES,directoryMaxBytes:DIRECTORY_BYTES},issues:data.issues.slice(0,12)};
}
function pagination(options:{offset?:number;limit?:number},maximum=50){const offset=options.offset??0,limit=options.limit??12;if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>maximum)fail('Invalid cognition pagination');return{offset,limit};}
function pageRows(rows:CognitionSummary[],offset:number,limit:number):CognitionSummary[]{const out:CognitionSummary[]=[];let used=0;for(const row of rows.slice(offset,offset+limit)){const size=bytes(row);if(used+size>24_000)break;out.push(row);used+=size;}return out;}
export function listCognition(store:Store,now:number,options:{path?:string;scope?:string;parentId?:string;offset?:number;limit?:number;currentUserEventId?:string}={}):CognitionPage{
  const {offset,limit}=pagination(options),data=snapshot(store,now,options.currentUserEventId);
  const parent=options.parentId===undefined?undefined:data.entries.find(entry=>entry.id===options.parentId);
  if(options.parentId!==undefined)text(options.parentId,'parentId',160);
  const rows=data.entries.filter(entry=>(options.parentId!==undefined?Boolean(parent)&&entry.parentId===parent!.id:data.mode!=='package'||entry.kind==='topic'||entry.origin==='learned')&&(!options.path||entry.path.startsWith(options.path))&&(!options.scope||entry.scope===options.scope)).sort((a,b)=>a.path.localeCompare(b.path));
  const entries=pageRows(rows.map(summaryOf),offset,limit),next=offset+entries.length;
  return{revision:data.revision,entries,total:rows.length,nextOffset:next<rows.length?next:null};
}
function descendants(entries:CognitionEntry[],parentId:string):Set<string>{
  const found=new Set<string>();if(!entries.some(entry=>entry.id===parentId))return found;
  const pending=[parentId];while(pending.length){const parent=pending.pop()!;for(const entry of entries){if(entry.parentId===parent&&!found.has(entry.id)){found.add(entry.id);pending.push(entry.id);}}}
  return found;
}
export function searchCognition(store:Store,query:string,now:number,options:{parentId?:string;offset?:number;limit?:number;currentUserEventId?:string}={}):CognitionPage{
  text(query,'query',500);const {offset,limit}=pagination(options,20),data=snapshot(store,now,options.currentUserEventId);
  if(options.parentId!==undefined)text(options.parentId,'parentId',160);
  const allowed=options.parentId===undefined?null:descendants(data.entries,options.parentId);
  const rows=data.entries.filter(entry=>!allowed||allowed.has(entry.id)).map(entry=>({entry,score:score(entry,query)})).filter(item=>item.score>0).sort((a,b)=>b.score-a.score||a.entry.path.localeCompare(b.entry.path));
  const entries=pageRows(rows.map(({entry})=>summaryOf(entry)),offset,limit),next=offset+entries.length;
  return{revision:data.revision,entries,total:rows.length,nextOffset:next<rows.length?next:null};
}
export function readCognition(store:Store,id:string,now:number,offset=0,limit=4000,currentUserEventId?:string):CognitionRead{
  text(id,'id',160);pagination({offset,limit},8000);const data=snapshot(store,now,currentUserEventId),original=data.entries.find(entry=>entry.id===id);
  if(!original)return{revision:data.revision,entry:null,offset,nextOffset:null,hasMore:false,originalChars:0};
  if(offset>original.body.length)fail('Cognition offset exceeds body length');
  const end=Math.min(original.body.length,offset+limit),hasMore=end<original.body.length;
  return{revision:data.revision,entry:{...original,body:original.body.slice(offset,end),bodyTruncated:offset>0||hasMore},offset,nextOffset:hasMore?end:null,hasMore,originalChars:original.body.length};
}
/** Natural parent labels accompany only the entries in one successfully read page. */
export function cognitionParentTitles(store:Store,parentIds:readonly string[],expectedRevision:string,now:number,currentUserEventId?:string):Array<{id:string;title:string}>{
  if(!parentIds.length)return[];
  const data=snapshot(store,now,currentUserEventId);
  if(data.revision!==expectedRevision)fail('Cognition changed while resolving the current page; read again','COGNITION_CONFLICT');
  const parents=new Set(parentIds);
  return data.entries.filter(entry=>entry.kind==='topic'&&parents.has(entry.id)).map(entry=>({id:entry.id,title:entry.title}));
}
/** Local file helper with optimistic locking; not exposed by HTTP, RPC or model tools. */
export function updateCognition(store:Store,request:CognitionUpdate,now:number){
  if(typeof request?.id==='string'&&request.id.startsWith('memory:'))fail('Learned cognition is read-only; revise its source memory','COGNITION_READ_ONLY');
  if(!request||typeof request!=='object'||!validId(request.id))fail('Provide a valid cognition id');
  if(Object.keys(request).some(key=>!['id','path','title','summary','body','recallCues','scope','resident','kind','parentId','expectedRevision'].includes(key)))fail('Unknown cognition edit field');
  if(typeof request.expectedRevision!=='string'||!request.expectedRevision)fail('An expected cognition revision is required');
  const current=snapshot(store,now);if(current.revision!==request.expectedRevision)fail('Cognition changed; reload before saving','COGNITION_CONFLICT');
  const previous=current.entries.find(entry=>entry.id===request.id);if(previous?.origin==='learned')fail('Learned cognition is read-only; revise its source memory','COGNITION_READ_ONLY');
  const path=documentPath(request.path??previous?.path??`${request.id}.md`);
  if(current.entries.some(entry=>entry.path===path&&entry.id!==request.id))fail('Another cognition entry already uses this path');
  const entry={id:request.id,path,title:request.title??previous?.title??request.id,summary:request.summary??previous?.summary??excerpt(request.body),body:request.body,recallCues:request.recallCues??previous?.recallCues??[],scope:request.scope??previous?.scope??'other',origin:'authored',resident:request.resident??previous?.resident??false,kind:request.kind??previous?.kind,parentId:request.parentId??previous?.parentId} as Omit<CognitionEntry,'revision'>;
  const raw=encodeDocument(entry),candidates=[...current.entries.filter(row=>row.id!==entry.id&&row.origin!=='learned'),parseDocument(raw,path)];
  if(current.mode==='package'||candidates.some(row=>row.kind!==undefined||row.parentId!==undefined||row.path==='CORE.md')){
    const validated=validateTopology(candidates,[]);if(!validated.some(row=>row.id===entry.id))fail('Cognition document must belong to a valid package hierarchy');residentSummaries(validated);
  }else residentSummaries(candidates);
  const target=safeFile(store,path,true);
  if(!previous&&existsSync(target))fail('A document already exists at this path');
  if(previous&&path!==previous.path&&existsSync(target))fail('A document already exists at the requested destination');
  const temporary=join(dirname(target),`.cognition-${randomUUID()}.tmp`);
  try{writeFileSync(temporary,raw,{flag:'wx',mode:0o600});if(cognitionRevision(store,now)!==request.expectedRevision)fail('Cognition changed while saving','COGNITION_CONFLICT');safeFile(store,path);renameSync(temporary,target);if(previous&&previous.path!==path)unlinkSync(safeFile(store,previous.path));}
  finally{if(existsSync(temporary))unlinkSync(temporary);}
  observeFiles(store,authored(store).entries,now,'file_write');
  return cognitionSnapshot(store,now);
}
