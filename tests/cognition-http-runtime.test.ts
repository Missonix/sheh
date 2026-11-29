import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { runServer } from '../src/server.ts';
import { request } from '../src/client.ts';
import { startAdmin } from '../src/admin.ts';

function call(base:string,path:string,body?:unknown,headers:Record<string,string>={}){
  return new Promise<{status:number;data:any}>((resolve,reject)=>{
    const req=http.request(new URL(path,base),{method:body===undefined?'GET':'POST',headers},res=>{
      let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);res.on('end',()=>{try{resolve({status:res.statusCode!,data:JSON.parse(text)});}catch(error){reject(error);}});
    });req.on('error',reject);req.setTimeout(5000,()=>req.destroy(new Error('HTTP fixture timeout')));req.end(body===undefined?undefined:JSON.stringify(body));
  });
}
test('cognition stays file managed with no admin HTTP or runtime RPC endpoints',{timeout:15000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-cog-http-'));let kernel:Kernel|undefined=new Kernel(root),serving:Promise<void>|undefined,admin:Awaited<ReturnType<typeof startAdmin>>|undefined,error:unknown;
  try{
    await kernel.init({id:'fixture',personaPath:resolve('characters/linche.json'),provider:'demo',clock:'test'});
    const store=kernel.store('fixture');store.set('config',{...store.config,paused:true,memoryConsolidation:{enabled:false}});kernel.close();kernel=undefined;
    serving=runServer(root);void serving.catch(e=>error=e);
    let ready=false;for(let i=0;i<80&&!error;i++){try{await request(root,'ping',{},100);ready=true;break;}catch{await new Promise(r=>setTimeout(r,25));}}assert.equal(ready,true,String(error));
    admin=await startAdmin(root,0);
    const snapshot=await call(admin.url,'/api/snapshot?id=fixture');
    assert.equal(snapshot.status,200);assert.equal(snapshot.data.connected,true);assert.equal(snapshot.data.selectedId,'fixture');
    assert.equal((await call(admin.url,'/api/cognition?id=fixture')).status,405);
    assert.equal((await call(admin.url,'/cognition-view.js')).status,404);
    for(const method of ['cognition_snapshot','cognition_update']){
      await assert.rejects(request(root,method,{id:'fixture'}),{code:'UNKNOWN_METHOD'});
    }
    const csrf=(await call(admin.url,'/api/session')).data.csrfToken,headers={Origin:admin.url,'Content-Type':'application/json','X-CSRF-Token':csrf};
    const change={id:'fixture',method:'cognition_update',entry:{id:'test.edit',body:'不得从管理后台修改'}};
    assert.equal((await call(admin.url,'/api/control',change,headers)).status,400);
    assert.equal((await call(admin.url,'/api/control',{id:'fixture',method:'pause'},headers)).status,200,'normal admin controls still work');
    assert.equal((await call(admin.url,'/api/control',{...change,entry:{body:'x'.repeat(17000)}},headers)).status,413,'all control bodies retain the 16 KB limit');
    await assert.rejects(request(root,'cognition_update',{id:'fixture',body:'x'.repeat(66000)}),{code:'REQUEST_TOO_LARGE'});
    const diagnostic=await request<any>(root,'diagnostics',{id:'fixture'});assert.equal(diagnostic.detail.status.paused,true);assert.equal(diagnostic.detail.runs.length,0);
  }finally{kernel?.close();await admin?.close();if(serving){await request(root,'shutdown',{},500).catch(()=>{});await serving.catch(()=>{});}await rm(root,{recursive:true,force:true});}
});
