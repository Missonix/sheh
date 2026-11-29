import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../src/kernel.ts';
import { runServer } from '../src/server.ts';
import { request } from '../src/client.ts';
import { startAdmin } from '../src/admin.ts';
import { appendNovel } from '../src/narrative-store.ts';
import type { MemoryItem } from '../src/memory-types.ts';

function get(base:string,route:string):Promise<{status:number;data:any;text:string}>{
  return new Promise((resolve,reject)=>{
    const target=new URL(base);
    const req=http.get({hostname:target.hostname,port:target.port,path:route},res=>{
      let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);
      res.on('end',()=>{try{resolve({status:res.statusCode??0,data:JSON.parse(text),text});}catch(error){reject(error);}});
    });
    req.on('error',reject);req.setTimeout(5000,()=>req.destroy(new Error('Local memory HTTP fixture timed out')));
  });
}

test('memory catalog, topic pagination, deep search and source continuation cross the real runtime and HTTP routes',{timeout:15000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'ssai-mem-http-'));
  let kernel:Kernel|undefined=new Kernel(root);
  let serving:Promise<void>|undefined;
  let admin:Awaited<ReturnType<typeof startAdmin>>|undefined;
  let startupFailure:unknown;
  const original='沿着街边慢慢走过几家小店。'.repeat(800)+'尾部信封写着我们曾经约好的见面时间。';
  try{
    await kernel.init({id:'fixture',personaPath:fileURLToPath(new URL('../characters/linche.json',import.meta.url)),provider:'demo',clock:'test'});
    const store=kernel.store('fixture'),now=kernel.now(store);
    store.set('config',{...store.config,paused:true,lifeEnabled:false,memoryConsolidation:{enabled:false}});
    store.transaction(()=>{
      appendNovel(store,{id:'long-source',at:now-100,sourceEventId:'long-source',author:'character',kind:'psychology',text:original,knownBy:['character'],sourceIds:[]});
      for(let i=0;i<3;i++)appendNovel(store,{id:`search-${i}`,at:now-200-i,sourceEventId:`search-${i}`,author:'character',kind:'psychology',text:`另一次看见尾部信封的真实经历 ${i}`,knownBy:['character'],sourceIds:[]});
      appendNovel(store,{id:'private-world',at:now-101,sourceEventId:'private-world',author:'narrator',kind:'world',text:'尾部信封的幕后秘密，不应进入角色回忆。',knownBy:[],sourceIds:[]});
      const insert=store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)');
      for(let i=0;i<522;i++){
        const old=i===0;
        const memory:MemoryItem={id:old?'old-core':`item-${i}`,key:old?'a.old-core':`memory.${String(i).padStart(3,'0')}`,kind:old?'self_knowledge':'experience',layer:'long',content:old?'我发现安静散步有助于整理自己的思绪。':`值得回想的共同经历 ${i}`,reason:'用于验证主题检索与旧记录可发现性的临时夹具',sourceIds:['long-source'],confidence:.8,retention:'stable',validUntil:null,occurredAt:now-1000,createdAt:now-1000,updatedAt:old?now-100000:now-i,revision:1,status:'active',ownerSet:false,topic:i<22?'散步与相处':'其他经历',...(old?{}:{core:false})};
        insert.run(memory.key,memory.id,memory.layer,memory.status,0,null,memory.retention,memory.updatedAt,JSON.stringify(memory));
      }
      store.set('memory_revision',1);
    });
    kernel.close();kernel=undefined;
    serving=runServer(root);void serving.catch(error=>{startupFailure=error;});
    let connected=false;
    for(let attempt=0;attempt<60&&!startupFailure;attempt++){
      try{await request(root,'ping',{},100);connected=true;break;}catch{await new Promise(resolve=>setTimeout(resolve,25));}
    }
    assert.equal(connected,true,String(startupFailure??'runtime did not start'));
    admin=await startAdmin(root,0);

    const snapshot=await get(admin.url,'/api/memory?id=fixture');
    assert.equal(snapshot.status,200,snapshot.text);
    assert.equal(snapshot.data.items.length,500);
    assert.equal(snapshot.data.items.some((memory:any)=>memory.id==='old-core'),false,'fixture must place the old core beyond the bounded snapshot');
    assert.ok(snapshot.data.catalog.core.some((memory:any)=>memory.id==='old-core'),'real catalog must still discover the old core');
    assert.ok(snapshot.data.catalog.topics.some((topic:any)=>topic.topic==='散步与相处'));
    const topicQuery=new URLSearchParams({id:'fixture',topic:'散步与相处',layer:'long',limit:'20'});
    const firstTopic=await get(admin.url,`/api/memory-items?${topicQuery}`);
    assert.equal(firstTopic.status,200,firstTopic.text);assert.equal(firstTopic.data.total,22);assert.equal(firstTopic.data.items.length,20);
    topicQuery.set('offset',String(firstTopic.data.nextOffset));
    const secondTopic=await get(admin.url,`/api/memory-items?${topicQuery}`);
    assert.equal(secondTopic.status,200,secondTopic.text);assert.equal(secondTopic.data.items.length,2);assert.equal(secondTopic.data.nextOffset,null);
    const topicItems=[...firstTopic.data.items,...secondTopic.data.items];
    assert.equal(new Set(topicItems.map((memory:any)=>memory.key)).size,22);assert.ok(topicItems.some((memory:any)=>memory.id==='old-core'));

    const searchQuery=new URLSearchParams({id:'fixture',q:'尾部信封',limit:'1'});
    const firstSearch=await get(admin.url,`/api/memory-search-page?${searchQuery}`);
    assert.equal(firstSearch.status,200,firstSearch.text);assert.equal(firstSearch.data.total,4);assert.equal(firstSearch.data.hasMore,true);
    assert.equal(firstSearch.data.entries[0].id,'long-source');assert.ok(firstSearch.data.entries[0].offset>8000);assert.match(firstSearch.data.entries[0].text,/尾部信封/);
    searchQuery.set('cursor',firstSearch.data.nextCursor);
    const secondSearch=await get(admin.url,`/api/memory-search-page?${searchQuery}`);
    assert.equal(secondSearch.status,200,secondSearch.text);assert.equal(secondSearch.data.total,4);assert.notEqual(secondSearch.data.entries[0].id,'long-source');
    assert.ok(!firstSearch.text.includes('幕后秘密'));assert.ok(!secondSearch.text.includes('幕后秘密'));

    const initialRead=await get(admin.url,'/api/memory-evidence?id=fixture&entryId=long-source&limit=8000&before=2&after=2');
    assert.equal(initialRead.status,200,initialRead.text);assert.equal(initialRead.data.nextOffset,8000);assert.equal(initialRead.data.hasMore,true);
    const continuation=await get(admin.url,`/api/memory-evidence?id=fixture&entryId=long-source&offset=${initialRead.data.nextOffset}&limit=8000`);
    assert.equal(continuation.status,200,continuation.text);assert.equal(continuation.data.hasMore,false);
    const firstText=initialRead.data.entries.find((entry:any)=>entry.role==='target').text;
    assert.equal(firstText+continuation.data.entries[0].text,original);
    assert.match(continuation.data.entries[0].text,/尾部信封/);assert.ok(!initialRead.text.includes('幕后秘密'));
    assert.equal((await get(admin.url,'/api/memory-evidence?id=fixture&entryId=private-world')).status,404);

    const diagnostics=await request<any>(root,'diagnostics',{id:'fixture'});
    assert.equal(diagnostics.detail.status.paused,true);
    assert.equal(diagnostics.detail.runs.length,0,'read-only admin requests must not invoke demo or real model turns');
  }finally{
    kernel?.close();await admin?.close();
    if(serving){await request(root,'shutdown',{},500).catch(()=>{});await serving.catch(()=>{});}
    await rm(root,{recursive:true,force:true});
  }
});
