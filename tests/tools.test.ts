import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeTool, isPublicAddress } from '../src/tools.ts';
import type { InstanceConfig } from '../src/types.ts';
const config={allowedTools:['write_note','read_note','fetch_page'],allowedHosts:['example.com'],clock:'real'} as InstanceConfig;
test('private files have real receipts; traversal, symlink and revoked tools fail',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ssai-tools-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'workspace');
  const result=await executeTool(root,config,'one','write_note',{path:'notes/a.md',content:'真实文件'});
  assert.equal(result.status,'succeeded');assert.equal(readFileSync(join(root,'notes/a.md'),'utf8'),'真实文件');
  assert.equal((await executeTool(root,config,'two','read_note',{path:'notes/a.md'})).output.content,'真实文件');
  for(const path of ['../outside','/tmp/out','.secret','foo/../../outside'])assert.equal((await executeTool(root,config,'bad','write_note',{path,content:'no'})).status,'failed');
  symlinkSync(dir,join(root,'escape'));
  assert.equal((await executeTool(root,config,'link','write_note',{path:'escape/out',content:'no'})).status,'failed');
  assert.equal((await executeTool(root,{...config,allowedTools:[]},'revoked','write_note',{path:'no.md',content:'no'})).status,'failed');
});
test('accelerated clock cannot perform web actions and private IP ranges are rejected',async()=>{
  const result=await executeTool('/tmp/ssai-unused-test',{...config,clock:'test'},'network','fetch_page',{url:'https://example.com'});
  assert.equal(result.status,'failed');assert.match(String(result.output.error),/测试时钟/);
  for(const address of ['127.0.0.1','10.2.3.4','172.16.2.3','192.168.1.1','169.254.169.254','100.64.0.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1'])assert.equal(isPublicAddress(address),false,address);
  assert.equal(isPublicAddress('93.184.216.34'),true);
});
