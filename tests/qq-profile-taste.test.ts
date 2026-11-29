import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.ts';
import {cognitionDirectory} from '../src/cognition-store.ts';
import {qqProfileTaste} from '../src/qq-profile-taste.ts';

test('a public profile can draw from later personality and appearance pages without taking address or measurements',t=>{
  const root=mkdtempSync(join(tmpdir(),'profile-taste-')),store=new Store(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  store.set('persona',{name:'阿澄',personality:['安静'],communicationStyle:'用词简短。',values:['耐心']});
  const dir=cognitionDirectory(store);mkdirSync(dir,{recursive:true});
  for(const [id,scope,body] of [
    ['a-personality','personality','我答应的事会仔细完成。'],
    ['b-personality','personality','我反复编排剧场的灯光，每次都让舞台先暗五秒。'],
    ['appearance','identity','我偏爱旧唱片上蓝绿撞色的构图。我的体重是个秘密。'],
    ['preferences','preferences','我喜欢在纸上画插画。朋友私聊告诉我的昵称是不能外传的称呼。'],
    ['profile','boundaries','我公开作品时一向用自己的笔名。'],
    ['residence','identity','住址的海报以粉色配色为主。'],
  ]){
    const metadata={schemaVersion:1,id,scope,title:id,summary:'短摘要',origin:'authored'};
    writeFileSync(join(dir,id+'.md'),'---\n'+JSON.stringify(metadata)+'\n---\n'+body);
  }
  const selected=qqProfileTaste(store);
  assert.deepEqual(selected.personality,['安静']);
  const contents=selected.taste.join(' ');
  assert.match(contents,/编排剧场/);assert.match(contents,/蓝绿撞色/);assert.match(contents,/自己的笔名/);
  assert.doesNotMatch(JSON.stringify(selected),/体重|住址|私聊|不能外传|短摘要|\.md|schemaVersion/);
});
