import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { cognitionDirectory } from './cognition-store.ts';
import type { Store } from './store.ts';

/** A retry may finish the same paused publication, but never overwrite authored files. */
export function installPublishedCognition(store:Store,files:{path:string;content:string}[]):void{
  const root=cognitionDirectory(store);
  if(!Array.isArray(files)||!files.length||files.length>64)throw new Error('人物核心文档数量无效');
  const seen=new Set<string>();
  for(const file of files){
    if(typeof file.path!=='string'||file.path.startsWith('/')||file.path.includes('\\')||file.path.split('/').some(part=>!part||part==='.'||part==='..')||!file.path.endsWith('.md')||typeof file.content!=='string'||Buffer.byteLength(file.content)>64000)throw new Error('人物核心文档路径或内容无效');
    const target=resolve(root,file.path);if(!target.startsWith(root+sep)||seen.has(target))throw new Error('人物核心文档路径冲突');seen.add(target);
  }
  function directory(target:string):void{
    if(existsSync(target)){const st=lstatSync(target);if(st.isSymbolicLink()||!st.isDirectory())throw new Error('人物核心目录必须是实际文件夹');return;}
    if(target!==dirname(target))directory(dirname(target));mkdirSync(target,{mode:0o700});
  }
  directory(root);
  for(const file of files){
    const target=join(root,file.path);directory(dirname(target));
    if(existsSync(target)){
      const fd=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW);
      try{if(!lstatSync(target).isFile()||readFileSync(fd,'utf8')!==file.content)throw new Error('人物核心文档已被修改，未覆盖');}finally{closeSync(fd);}
    }else writeFileSync(target,file.content,{mode:0o600,flag:'wx'});
  }
}
