import test from 'node:test';
import assert from 'node:assert/strict';
import {executeTopicsTool,parseTopics,topicAddressAllowed,topicOutput,TOPIC_SOURCES} from '../src/online-topics.ts';
import {validateSocialToolArgs} from '../src/social-tools.ts';
import {executeTool} from '../src/tools.ts';
import type {InstanceConfig} from '../src/types.ts';
const bili=JSON.stringify({code:0,data:{list:[{bvid:'BV1xx411c7mD',title:'电影里的配色',desc:'发布者介绍如何搭配颜色',owner:{name:'甲'},pubdate:1700000000}]}});
test('long feeds stay readable as complete receipts, including repeat annotations',()=>{
 const title='\u4e00'.repeat(180),query='\u4e00'.repeat(120);
 const items=Array.from({length:10},(_,i)=>({title,url:'https://www.baidu.com/s?wd='+encodeURIComponent(title+i),description:'\u4e00'.repeat(450),seenBefore:true}));
 const output=topicOutput('baidu',items,query,1800000000000);
 assert.ok(Buffer.byteLength(JSON.stringify(output))<=7600);assert.ok((output.items as unknown[]).length>=1);
 assert.match(String(output.text),/之前浏览过/);assert.match(String(output.text),/只展示部分/);
 assert.equal((output.items as any[])[0].url,items[0].url);assert.equal(output.query,query);
});
test('live sources retain attribution and distinguish fetch time, publication and actual reading scope',async()=>{
 const at=1800000000000,r=await executeTopicsTool({source:'bilibili'},{now:()=>at,request:async()=>({status:200,body:bili})});
 assert.equal(r.status,'succeeded');assert.equal(r.output.fetchedAt,at);
 assert.equal((r.output.items as any[])[0].publishedAt,1700000000000);
 assert.match(String(r.output.text),/不是事实核查/);assert.match(String(r.output.text),/read_bilibili/);
 assert.ok(!String(r.output.text).includes('看完了'));
 const baidu=await executeTopicsTool({source:'baidu'},{request:async()=>({status:200,body:'<!--s-data:'+JSON.stringify({data:{cards:[{component:'hotList',content:[{word:'下雨了',desc:'榜单上的说法',rawUrl:'http://127.0.0.1/secret'}]}]}})+'-->'})});
 assert.equal(baidu.status,'succeeded');assert.ok(!JSON.stringify(baidu).includes('127.0.0.1'));assert.match(String(baidu.output.text),/榜单上的说法/);
});
test('filtered zero matches are different from blocked, malformed or empty sources',async()=>{
 const empty=await executeTopicsTool({query:'不存在的电影'},{request:async()=>({status:200,body:bili})});
 assert.equal(empty.status,'succeeded');assert.deepEqual(empty.output.items,[]);assert.match(String(empty.output.text),/不代表网上不存在/);
 for(const response of [{status:403,body:''},{status:200,body:'login required'},{status:200,body:JSON.stringify({code:0,data:{list:[]}})}]){
  const r=await executeTopicsTool({},{request:async()=>response});assert.equal(r.status,'failed');assert.equal(r.output.items,undefined);
 }
 assert.throws(()=>parseTopics('bilibili','x'.repeat(1048577)),/过大/);
});
test('network endpoints cannot be supplied by the model or redirect to private addresses',async()=>{
 const url=new URL(TOPIC_SOURCES.bilibili.url);
 for(const a of ['127.0.0.1','10.0.0.1','169.254.169.254','::1','::ffff:127.0.0.1'])assert.equal(topicAddressAllowed(url,a),false);
 assert.equal(topicAddressAllowed(url,'198.18.0.4'),true);assert.equal(topicAddressAllowed(url,'93.184.216.34'),true);
 for(const bad of ['http://api.bilibili.com/x/web-interface/popular?pn=1&ps=30','https://evil.test/','https://api.bilibili.com/account'])assert.equal(topicAddressAllowed(new URL(bad),'198.18.0.4'),false);
 for(const args of [{source:'weibo'},{url:'https://evil.test/'},{limit:'100'}])assert.throws(()=>validateSocialToolArgs('browse_topics',args));
 for(const minutes of ['0','14','1441','NaN'])assert.throws(()=>validateSocialToolArgs('plan_browsing',{minutes}));
 const r=await executeTool('/tmp/no-network-clock',{clock:'test',allowedTools:['browse_topics']} as InstanceConfig,'clock','browse_topics',{});assert.equal(r.status,'failed');assert.match(String(r.output.error),/测试时钟/);
});
test('numeric model quantities normalize without weakening bounds or text arguments',()=>{
 assert.deepEqual(validateSocialToolArgs('browse_topics',{source:'bilibili',limit:8}),{source:'bilibili',limit:'8'});
 assert.deepEqual(validateSocialToolArgs('plan_browsing',{minutes:120}),{minutes:'120'});
 assert.deepEqual(validateSocialToolArgs('read_bilibili',{url:'BV1xx411c7mD',commentLimit:0}),{url:'BV1xx411c7mD',commentLimit:'0'});
 for(const limit of [0,11,1.5,NaN,Infinity,true,{},[]])assert.throws(()=>validateSocialToolArgs('browse_topics',{limit}));
 assert.throws(()=>validateSocialToolArgs('browse_topics',{source:123}));assert.throws(()=>validateSocialToolArgs('plan_browsing',{minutes:14}));
});
