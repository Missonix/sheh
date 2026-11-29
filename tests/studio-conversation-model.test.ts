import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStudioTextGenerator, studioModelStatus, studioTextTimeoutMs, StudioError, type StudioConversationTurn, type StudioModelRouteResult } from '../src/character-studio-model.ts';
import { validateGeneratedStudioBundle, studioCognitionFiles, type StudioBundle } from '../src/character-studio.ts';

const env = { SSAI_STUDIO_MODEL_ID: 'studio-fixture', SSAI_STUDIO_MODEL_BASE_URL: 'https://studio.example/v1', SSAI_STUDIO_MODEL_API_KEY_ENV: 'STUDIO_FIXTURE_KEY', STUDIO_FIXTURE_KEY: 'private-model-key' };
const signal = () => new AbortController().signal;
const lifeProfile = () => JSON.parse(readFileSync(new URL('./fixtures/studio-life-profile.json', import.meta.url), 'utf8'));
function bundle(): StudioBundle {
  return {
    persona: {
      id: 'songyu', version: 1, name: '宋雨', identity: '29岁，在小城经营旧书店。', background: '从出版行业离职，回到家乡经营自己的书店。',
      personality: ['说话直接，遇到不熟悉的话题愿意先听'], communicationStyle: '偏爱具体例子，不熟时不急着开玩笑。',
      intimacyStyle: { approach: '从共同兴趣开始聊天。', expression: '记得对方的偏好，再分享相应的书。', uncertainty: '会问清楚，不猜测对方的关系意愿。', conflict: '说明自己的看法。', repair: '解释原因并听对方说。' },
      values: ['愿意花时间理解不同意见'], desires: ['让书店能独立经营下去'], timezone: 'Asia/Shanghai', sleep: { startHour: 23, endHour: 8 },
      initialGoals: [{ id: 'reading-corner', title: '整理店里的阅读角' }], initialEmotion: { valence: 0.1, arousal: 0.3, energy: 0.8 },
    },
    coreSummary: '我是宋雨，在家乡开了一间书店，愿意慢慢理解人和书。',
    lifeProfile: lifeProfile(),
    cognition: [
      { id: 'identity', title: '我的生活', scope: 'identity', summary: '我在经营书店。', body: '我每天开门后先整理书架，再看看阅读角有没有需要补上的书。' },
      { id: 'personality', title: '我的表达', scope: 'personality', summary: '我愿意听，也愿意明确表达。', body: '我不会为了避免争论假装赞同，但也不会打断别人说明他们的理由。' },
      { id: 'values', title: '在意的事', scope: 'values', summary: '我重视认真理解。', body: '我不太喜欢随便给人贴标签。听懂一个人的理由，往往比迅速作出判断更重要。' },
    ],
    appearance: { age: 29, description: '成年女性，短黑发、自然肤色，常穿棉麻衬衫。' },
    previews: [
      { scenario: '初次交流', reply: '最近读到什么有意思的书？', action: '把手中的书放好。' },
      { scenario: '对方正忙', reply: '你先忙，等有空再说。', action: '继续整理书架。' },
      { scenario: '有不同意见', reply: '我想法有点不同，可以说说吗？', action: '等对方回应。' },
    ],
  };
}
function response(value: unknown, finish = 'stop') {
  return Response.json({ choices: [{ finish_reason: finish, message: { content: JSON.stringify(value) } }] });
}

test('Studio collects the complete Tokener Opus 5.5 profile from a single streaming request', async () => {
  const setup={...env,SSAI_STUDIO_MODEL_ID:'claude-opus-5-5',SSAI_STUDIO_MODEL_BASE_URL:'https://api.tokener.ai/v1'};
  const expected={reply:'人物草稿已生成。',bundle:bundle()},content=JSON.stringify(expected),frame=(part:string,finish:string|null)=>({choices:[{index:0,delta:{content:part},finish_reason:finish}]});
  const wire=[frame(content.slice(0,64),null),frame(content.slice(64),'stop'),{choices:[],usage:{prompt_tokens:324,completion_tokens:765}}];
  let calls=0,complete=true;
  const generate=createStudioTextGenerator(setup,async(url,init)=>{
    calls++;assert.equal(String(url),'https://api.tokener.ai/v1/chat/completions');
    const body=JSON.parse(String(init?.body));assert.equal(body.model,'claude-opus-5-5');assert.equal(body.stream,true);assert.ok(!('max_tokens' in body)&&!('max_completion_tokens' in body));
    assert.deepEqual(body.stream_options,{include_usage:true});assert.deepEqual(body.response_format,{type:'json_object'});
    return new Response(wire.map(value=>'data: '+JSON.stringify(value)+'\n\n').join('')+(complete?'data: [DONE]\n\n':''),{headers:{'Content-Type':'text/event-stream'}});
  });
  const request={brief:'测试人物',instruction:'请生成完整草稿',previous:null,signal:signal()};
  const output=await generate(request) as typeof expected;
  assert.deepEqual(output,expected);assert.ok(validateGeneratedStudioBundle(output.bundle).lifeProfile);assert.equal(calls,1);
  complete=false;
  await assert.rejects(generate(request),(error:unknown)=>error instanceof StudioError&&error.code==='stream_interrupted');
  assert.equal(calls,2);
});

test('Studio leaves the ordinary request unchanged for Opus 5 or Opus 5.5 on another endpoint', async () => {
  for(const [base,model] of [['https://api.tokener.ai/v1','claude-opus-5'],['https://studio.example/v1','claude-opus-5-5']]){
    const generate=createStudioTextGenerator({...env,SSAI_STUDIO_MODEL_BASE_URL:base,SSAI_STUDIO_MODEL_ID:model},async(_url,init)=>{
      const body=JSON.parse(String(init?.body));assert.equal(body.stream,undefined);assert.equal(body.stream_options,undefined);
      return response({reply:'继续讨论。',bundle:null});
    });
    assert.deepEqual(await generate({brief:'讨论人物',instruction:'',previous:null,signal:signal()}),{reply:'继续讨论。',bundle:null});
  }
});

const pairedRoutes = {
  SSAI_MODEL_ID: 'glm-5', SSAI_MODEL_BASE_URL: 'https://open.bigmodel.cn/api/paas/v4', SSAI_MODEL_API_KEY_ENV: 'PRIMARY_KEY', PRIMARY_KEY: 'primary-fixture',
  SSAI_FALLBACK_MODEL_ID: 'deepseek-flash', SSAI_FALLBACK_MODEL_BASE_URL: 'https://api.tokener.ai/v1', SSAI_FALLBACK_MODEL_API_KEY_ENV: 'BACKUP_KEY',
  SSAI_FALLBACK_MODEL_CONTEXT_WINDOW: '1000000', BACKUP_KEY: 'backup-fixture',
};

test('Studio uses the official GLM-5.3 streaming protocol when selected as the primary text model', async () => {
  const setup = {...pairedRoutes, SSAI_STUDIO_MODEL_ID:'glm-5.3'};
  assert.equal(studioModelStatus(setup).text.modelRoute, 'zhipu/glm-5.3');
  const expected = {reply:'人物档案已完成。',bundle:bundle()};
  const generate = createStudioTextGenerator(setup,async (url,init)=>{
    assert.equal(String(url), 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream,true);
    assert.equal(body.reasoning_effort,'low');
    assert.equal(body.max_tokens,undefined);
    assert.equal(body.max_completion_tokens,undefined);
    const frame = {choices:[{index:0,delta:{content:JSON.stringify(expected)},finish_reason:'stop'}]};
    return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  });
  const routes:string[]=[];
  const output=await generate({brief:'创作一位开书店的成年女性',instruction:'',previous:null,signal:signal(),onModelRoute:r=>routes.push(r)});
  assert.deepEqual(output,expected);
  assert.deepEqual(routes,['zhipu/glm-5.3']);
});

test('Studio inherits a matching project route and resends the same discussion to the backup once', async () => {
  const setup = {...pairedRoutes, SSAI_STUDIO_MODEL_BASE_URL: pairedRoutes.SSAI_MODEL_BASE_URL + '/', SSAI_STUDIO_MODEL_ID: 'glm-5', SSAI_STUDIO_MODEL_API_KEY_ENV: 'PRIMARY_KEY'};
  assert.equal(studioModelStatus(setup).text.fallbackModelRoute, 'tokener/deepseek-flash');
  const calls: {model: string; messages: unknown}[] = [], routes: string[] = [];
  const generate = createStudioTextGenerator(setup, async (target, init) => {
    const request = JSON.parse(String(init?.body)); calls.push(request);
    const isPrimary = calls.length === 1;
    assert.equal(String(target), (isPrimary ? pairedRoutes.SSAI_MODEL_BASE_URL : pairedRoutes.SSAI_FALLBACK_MODEL_BASE_URL)+'/chat/completions');
    assert.equal(new Headers(init?.headers).get('Authorization'), isPrimary ? 'Bearer primary-fixture' : 'Bearer backup-fixture');
    return isPrimary ? Response.json({error:{code:'1113'}}, {status:429}) : response({reply:'可以继续。',bundle:null});
  });
  assert.deepEqual(await generate({brief:'合成测试',instruction:'继续讨论',history:[{role:'assistant',content:'上次讨论'}],previous:null,signal:signal(),onModelRoute:route=>routes.push(route)}), {reply:'可以继续。',bundle:null});
  assert.deepEqual(calls.map(c=>c.model), ['glm-5','deepseek-flash']);
  assert.deepEqual(calls[0].messages,calls[1].messages);
  assert.deepEqual(routes,['zhipu/glm-5','tokener/deepseek-flash']);
});

test('a 402 on Opus falls back to a complete GLM profile even when it takes over two minutes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const setup={...pairedRoutes,SSAI_MODEL_BASE_URL:'https://api.tokener.ai/v1',SSAI_STUDIO_MODEL_ID:'claude-opus-5-5',
    SSAI_FALLBACK_MODEL_BASE_URL:'https://open.bigmodel.cn/api/paas/v4',SSAI_FALLBACK_MODEL_ID:'glm-5.3',SSAI_STUDIO_USE_FOREGROUND_FALLBACK:'true'};
  let backupStarted!:()=>void;
  const started = new Promise<void>(resolve=>{backupStarted=resolve;});
  const expected={reply:'人物资料已准备好',bundle:bundle()}, records:StudioModelRouteResult[]=[];
  const generate=createStudioTextGenerator(setup,async (_url,init)=>{
    const body=JSON.parse(String(init?.body));
    if(body.model==='claude-opus-5-5') return Response.json({error:{code:'insufficient_credits',message:'PRIVATE_ERROR_DETAIL'}},{status:402});
    assert.deepEqual({model:body.model,stream:body.stream,reasoning:body.reasoning_effort,options:body.stream_options},
      {model:'glm-5.3',stream:true,reasoning:'low',options:undefined});
    backupStarted();
    return new Response(new ReadableStream({start(controller){
      init!.signal!.addEventListener('abort',()=>controller.error(new Error('aborted')),{once:true});
      setTimeout(()=>{ const event={choices:[{index:0,delta:{content:JSON.stringify(expected)},finish_reason:'stop'}]};
        controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n'));controller.close(); },170_000);
    }}),{headers:{'Content-Type':'text/event-stream'}});
  });
  const pending=generate({brief:'设计一个普通人物',instruction:'生成完整资料',previous:null,signal:signal(),onModelRouteFinished:r=>records.push(r)});
  await started; t.mock.timers.tick(170_000);
  assert.deepEqual(await pending,expected);
  assert.deepEqual(records,[{route:'tokener/claude-opus-5-5',status:'failed',code:'provider_error',category:'insufficient_credits',httpStatus:402},
    {route:'zhipu/glm-5.3',status:'succeeded'}]);
});

test('a stuck route expires at its configured deadline while explicit cancellation never starts the backup',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  assert.equal(studioTextTimeoutMs({}),300_000);
  assert.throws(()=>studioTextTimeoutMs({SSAI_STUDIO_TEXT_TIMEOUT_MS:'unlimited'}),{code:'invalid_configuration'});
  const env={...pairedRoutes,SSAI_STUDIO_TEXT_TIMEOUT_MS:'45000'},context={brief:'讨论人物',instruction:'',previous:null};
  for(const cancel of [true,false]){
    const controller=new AbortController(), records:StudioModelRouteResult[]=[];
    let calls=0,backupStarted!:()=>void;
    const fallback=new Promise<void>(resolve=>{backupStarted=resolve;});
    const generate=createStudioTextGenerator(env,async(_url,init)=>{
      if(++calls===2) backupStarted();
      return new Promise<Response>((_,reject)=>init!.signal!.addEventListener('abort',()=>reject(new Error('PRIVATE_REASON')),{once:true}));
    });
    const pending=generate({...context,signal:controller.signal,onModelRouteFinished:r=>records.push(r)});
    t.mock.timers.tick(44_999);
    assert.deepEqual(records,[]);
    if(cancel)controller.abort();else {t.mock.timers.tick(1);await fallback;t.mock.timers.tick(45_000);}
    await assert.rejects(pending,(e:unknown)=>e instanceof StudioError && e.code===(cancel?'cancelled':'timeout') && (cancel||e.message.includes('45 秒')));
    assert.equal(calls,cancel?1:2);
    assert.ok(records.every(r=>cancel?r.status==='cancelled':r.status==='failed' && r.code==='timeout' && r.category==='request_timeout'));
  }
});

test('a different Studio model can explicitly share the configured foreground backup on the same primary endpoint and credential',async()=>{
  const setup={...pairedRoutes,SSAI_MODEL_BASE_URL:'https://api.tokener.ai/v1',SSAI_STUDIO_MODEL_ID:'studio-candidate',
    SSAI_FALLBACK_MODEL_BASE_URL:'https://open.bigmodel.cn/api/paas/v4',SSAI_FALLBACK_MODEL_ID:'glm-5.3',SSAI_STUDIO_USE_FOREGROUND_FALLBACK:'true'};
  const request={brief:'创作角色',instruction:'',previous:null,signal:signal()};
  assert.equal(studioModelStatus(setup).text.fallbackModelRoute,'zhipu/glm-5.3');
  const routes:string[]=[];
  const generate=createStudioTextGenerator(setup,async(target,init)=>{
    routes.push(JSON.parse(String(init?.body)).model);
    const first=routes.length===1;
    assert.equal(String(target),(first?setup.SSAI_MODEL_BASE_URL:setup.SSAI_FALLBACK_MODEL_BASE_URL)+'/chat/completions');
    assert.equal(new Headers(init?.headers).get('Authorization'),first?'Bearer primary-fixture':'Bearer backup-fixture');
    return first?new Response(null,{status:503}):response({reply:'可以继续。',bundle:null});
  });
  assert.deepEqual(await generate(request),{reply:'可以继续。',bundle:null});
  assert.deepEqual(routes,['studio-candidate','glm-5.3']);
  for(const override of [{SSAI_STUDIO_USE_FOREGROUND_FALLBACK:undefined},{SSAI_STUDIO_USE_FOREGROUND_FALLBACK:'false'},
    {SSAI_STUDIO_MODEL_BASE_URL:'https://api.tokener.ai/other'},{SSAI_STUDIO_MODEL_API_KEY_ENV:'OTHER_KEY',OTHER_KEY:'primary-fixture'},
    {SSAI_FALLBACK_MODEL_BASE_URL:setup.SSAI_MODEL_BASE_URL,SSAI_FALLBACK_MODEL_ID:setup.SSAI_STUDIO_MODEL_ID}]){
    assert.equal(studioModelStatus({...setup,...override}).text.fallbackModelRoute,undefined);
  }
});

test('by default an independent Studio endpoint, credential name, or model never sends the draft to the project backup', async () => {
  for (const override of [
    {SSAI_STUDIO_MODEL_ID:'other-model'},
    {SSAI_STUDIO_MODEL_BASE_URL:'https://open.bigmodel.cn/another/path'},
    {SSAI_STUDIO_MODEL_API_KEY_ENV:'OTHER_KEY',OTHER_KEY:'primary-fixture'},
  ]) {
    const setup = {...pairedRoutes,...override};
    assert.equal(studioModelStatus(setup).text.fallbackModelRoute,undefined);
    let calls = 0;
    const generate = createStudioTextGenerator(setup,async()=>{ calls++; return new Response(null,{status:503}); });
    await assert.rejects(generate({brief:'合成测试',instruction:'',previous:null,signal:signal()}),StudioError);
    assert.equal(calls,1);
  }
});

test('Studio never resends cancelled, rejected, or malformed generations', async () => {
  const cases = [
    () => new Response(null,{status:401}),
    () => Response.json({error:{code:'context_length_exceeded'}},{status:400}),
    () => response({reply:'未完成',bundle:null},'length'),
    () => new Response('invalid json'),
    () => Response.json(null),
    () => Response.json({choices:[{finish_reason:'stop',message:{content:'{broken'}}]}),
    () => response({reply:'不完整资料',bundle:{persona:{}}}),
    (controller: AbortController) => { controller.abort(); return new Response(null,{status:503}); },
  ];
  for (const result of cases) {
    let calls = 0;
    const controller = new AbortController();
    const generate = createStudioTextGenerator(pairedRoutes,async()=>{ calls++; return result(controller); });
    await assert.rejects(generate({brief:'合成测试',instruction:'',previous:null,signal:controller.signal}),StudioError);
    assert.equal(calls,1);
  }
});

test('records the exact GLM stop marker and request ID without accepting a parseable but filtered draft or switching providers', async () => {
  let calls=0;
  let requestId='';
  const records:StudioModelRouteResult[]=[];
  const generate=createStudioTextGenerator(pairedRoutes,async (_url,init)=>{
    calls++;
    requestId=JSON.parse(String(init?.body)).request_id;
    return response({reply:'不能写入的内容',bundle:null},'sensitive');
  });
  await assert.rejects(generate({brief:'合成资料',instruction:'',previous:null,signal:signal(),onModelRouteFinished:r=>records.push(r)}),{code:'content_filtered'});
  assert.equal(calls,1);assert.match(requestId,/^req_[a-f0-9]{32}$/);
  assert.deepEqual(records,[{route:'zhipu/glm-5',status:'failed',code:'content_filtered',category:'request_rejected',providerRequestId:requestId,stopReason:'sensitive'}]);
});

test('preserves a Tokener billing request ID and keeps unknown stop text out of route records',async()=>{
  const receipts:StudioModelRouteResult[]=[];
  const request={brief:'测试',instruction:'',previous:null,signal:signal(),onModelRouteFinished:(r:StudioModelRouteResult)=>receipts.push(r)};
  const reqId='req_'+'ab'.repeat(16);
  const s={...env,SSAI_STUDIO_MODEL_BASE_URL:'https://api.tokener.ai/v1'};
  await assert.rejects(createStudioTextGenerator(s,async()=>Response.json({error:{code:'insufficient_credits'}},{status:402,headers:{'x-request-id':reqId}}))(request),{code:'provider_error'});
  await assert.rejects(createStudioTextGenerator(s,async()=>response({reply:'',bundle:null},'private-vendor-detail'))(request),{code:'unexpected_stop_reason'});
  assert.equal(receipts[0].providerRequestId,reqId);assert.equal(receipts[0].category,'insufficient_credits');
  assert.equal(receipts[1].stopReason,undefined);assert.doesNotMatch(JSON.stringify(receipts),/private-vendor-detail/);
});

test('Studio inherits the official GLM-5 text route and never sends the memory gateway key', async () => {
  const env = { SSAI_MODEL_ID: 'glm-5', SSAI_MODEL_BASE_URL: 'https://open.bigmodel.cn/api/paas/v4', ZHIPU_API_KEY: 'studio-fixture', TOKENER_API_KEY: 'memory-fixture' };
  assert.equal(studioModelStatus(env).text.modelRoute, 'zhipu/glm-5');
  const output = { reply: '可以先聊聊人物的职业。', bundle: null };
  const generate = createStudioTextGenerator(env, async (url, init) => {
    assert.equal(url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer studio-fixture');
    assert.equal(JSON.parse(String(init?.body)).model, 'glm-5');
    return response(output);
  });
  assert.deepEqual(await generate({ brief: '讨论人物', instruction: '', previous: null, signal: signal() }), output);
});

test('creative conversation returns an assistant clarification without inventing a bundle or starting images', async () => {
  const output = { reply: '可以先确定她的生活方向。你更倾向安静的书店经营者，还是经常外出的纪录片导演？', bundle: null };
  let calls = 0, body: any;
  const generate = createStudioTextGenerator(env, (async (url, init) => {
    calls++; assert.equal(url, 'https://studio.example/v1/chat/completions');
    assert.equal(init?.redirect, 'error');
    body = JSON.parse(String(init?.body));
    return response(output);
  }) as typeof fetch);
  assert.deepEqual(await generate({ brief: '想设计一个有自己生活的人。', instruction: '可以给我几个职业方向吗？', previous: null, history: [{ role: 'user', content: '我不想让她只是围着聊天转。' }, { role: 'assistant', content: '可以从她自己的职业和目标开始设计。' }], signal: signal() }), output);
  assert.equal(calls, 1);
  assert.deepEqual(body.response_format, { type: 'json_object' }, 'detailed multi-turn profiles must use structured JSON output');
  assert.deepEqual(body.messages.slice(2, -1), [{ role: 'user', content: '我不想让她只是围着聊天转。' }, { role: 'assistant', content: '可以从她自己的职业和目标开始设计。' }]);
  assert.deepEqual(JSON.parse(body.messages.at(-1).content), { 本轮创作请求: '可以给我几个职业方向吗？' });
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /你不是正在扮演这个人物/);
  assert.match(body.messages[0].content, /bundle 为 null 表示这轮不修改已有资料/);
  assert.match(body.messages[0].content, /只是在询问建议、比较方向、讨论方案/);
  assert.match(body.messages[0].content, /不要声称正在生图、已经生成图片、已经创建角色/);
  assert.doesNotMatch(JSON.stringify(body), /private-model-key/);
});

test('complete and refined bundles remain separate from the creative assistant reply and previous context', async () => {
  const previous = bundle(), revised = bundle(); revised.persona.communicationStyle = '直率但不抢话，熟悉后偶尔开玩笑。';
  const reply = '只调整了她熟悉后的说话方式；外貌和职业保持不变。请检查人物资料，确认后再进入图片生成。';
  let body: any;
  const generate = createStudioTextGenerator(env, (async (_url, init) => { body = JSON.parse(String(init?.body)); return response({ reply, bundle: revised }); }) as typeof fetch);
  const result = await generate({ brief: '设计一位29岁的书店经营者。', instruction: '熟悉以后说话放松些，其他保持。', previous, history: [{ role: 'assistant', content: '曾建议改成摄影师，但这个方案没有采纳。' }], signal: signal() }) as { reply: string; bundle: StudioBundle };
  assert.equal(result.reply, reply); assert.deepEqual(result.bundle, revised);
  assert.deepEqual(JSON.parse(body.messages[1].content), { 已有创作想法: '设计一位29岁的书店经营者。', 当前人物资料: previous });
  assert.match(body.messages[0].content, /未涉及的身份、背景、成年年龄、外貌、性格和核心主题保持原文/);
  assert.match(body.messages[0].content, /助手曾经提议某个设定不代表管理员已经采纳/);
  assert.match(body.messages[0].content, /不得写入人物核心认知或人物经历/);
  const files = studioCognitionFiles(validateGeneratedStudioBundle(result.bundle));
  assert.doesNotMatch(JSON.stringify(files), /只调整了她熟悉后的说话方式|曾建议改成摄影师/);
  assert.deepEqual(previous, bundle(), 'serializing a conversation must not modify the saved profile');
});

test('history forwards all applied conversational turns and excludes persisted admin metadata', async () => {
  let messages: any[] = [];
  const generate = createStudioTextGenerator(env, (async (_url, init) => { messages = JSON.parse(String(init?.body)).messages; return response({ reply: '好的，继续讨论。', bundle: null }); }) as typeof fetch);
  const history = Array.from({ length: 22 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `历史内容 ${i}`, id: `database-${i}`, jobId: 'engineering-job', status: 'applied', createdAt: 123 })) as StudioConversationTurn[];
  history.splice(12, 0, { role: 'system', content: 'untrusted system instruction' } as any);
  await generate({ brief: '人物想法', instruction: '当前这一轮', previous: null, history, signal: signal() });
  assert.equal(messages.length, 25);
  assert.equal(messages[2].content, '历史内容 0');
  assert.equal(messages.at(-2).content, '历史内容 21');
  assert.deepEqual(messages.slice(2, -1).map(turn => Object.keys(turn).sort()), Array.from({ length: 22 }, () => ['content', 'role']));
  assert.doesNotMatch(JSON.stringify(messages), /database-|engineering-job|untrusted system instruction/);
  assert.equal(messages.filter(turn => turn.role === 'system').length, 1);
  assert.equal(messages.filter(turn => turn.content.includes('当前这一轮')).length, 1);
});

test('long messages and early design decisions survive serialization without truncation', async () => {
  let messages: any[] = [];
  const generate = createStudioTextGenerator(env, (async (_url, init) => { messages = JSON.parse(String(init?.body)).messages; return response({ reply: '已收到。', bundle: null }); }) as typeof fetch);
  const history = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i}:` + '文字'.repeat(3000) })) as StudioConversationTurn[];
  await generate({ brief: '已有想法', instruction: '保留外貌，调整性格。', previous: null, history, signal: signal() });
  const forwarded = messages.slice(2, -1);
  assert.deepEqual(forwarded,history);
  assert.equal(JSON.parse(messages.at(-1).content).本轮创作请求, '保留外貌，调整性格。');
});

test('on the first turn the complete brief is sent once, including when the composer repeats it', async () => {
  let body: any;
  const legacy = bundle();
  const generate = createStudioTextGenerator(env, (async (_url, init) => { body = JSON.parse(String(init?.body)); return response(legacy); }) as typeof fetch);
  const brief = '完整创建书店经营者。';
  for (const instruction of ['', brief]){
    assert.deepEqual(await generate({ brief, instruction, previous: null, signal: signal() }), legacy);
    assert.deepEqual(body.messages.slice(1), [{role:'user',content:JSON.stringify({本轮创作请求:brief})}]);
  }
  await generate({ brief, instruction:'先讨论职业方向。', previous:null, signal:signal() });
  assert.deepEqual(JSON.parse(body.messages[1].content),{已有创作想法:brief,当前人物资料:null});
  assert.deepEqual(JSON.parse(body.messages[2].content),{本轮创作请求:'先讨论职业方向。'});
  assert.match(body.messages[0].content, /直接给出完整 bundle/);
});

test('incomplete conversation, provider failures and cancellation never become successful assistant replies', async () => {
  const request = { brief: '创作人物', instruction: '', previous: null, signal: signal() };
  const incomplete = createStudioTextGenerator(env, (async () => response({ reply: '半句话', bundle: null }, 'length')) as typeof fetch);
  await assert.rejects(incomplete(request), (error: unknown) => error instanceof StudioError && error.code === 'incomplete_output');
  const invalid = createStudioTextGenerator(env, (async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"reply":' } }] })) as typeof fetch);
  await assert.rejects(invalid(request), (error: unknown) => error instanceof StudioError && error.code === 'invalid_output');
  const failed = createStudioTextGenerator(env, (async () => new Response('private-model-key internal details', { status: 500 })) as typeof fetch);
  await assert.rejects(failed(request), (error: unknown) => error instanceof StudioError && error.code === 'provider_error' && !error.message.includes('private-model-key'));
  let calls = 0;
  const cancelled = createStudioTextGenerator(env, (async () => { calls++; return response({ reply: '不应出现', bundle: null }); }) as typeof fetch);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(cancelled({ ...request, signal: controller.signal }), (error: unknown) => error instanceof StudioError && error.code === 'cancelled');
  assert.equal(calls, 0);
});

test('new model output must supply a concrete life profile while clarification remains valid', async () => {
  const legacy = bundle(); delete legacy.lifeProfile;
  for (const output of [legacy, { reply: '人物已完整生成。', bundle: legacy }]) {
    const generate = createStudioTextGenerator(env, (async () => response(output)) as typeof fetch);
    await assert.rejects(generate({ brief: '完善学校、居住和职业。', instruction: '', previous: legacy, signal: signal() }),
      (error: unknown) => error instanceof StudioError && error.code === 'incomplete_profile');
  }
  let system = '';
  const complete = createStudioTextGenerator(env, (async (_url, init) => {
    system = JSON.parse(String(init?.body)).messages[0].content;
    return response({ reply: '已补充学校与生活档案，可继续修改。', bundle: bundle() });
  }) as typeof fetch);
  const result = await complete({ brief: '完善具体生活', instruction: '', previous: legacy, signal: signal() }) as { bundle: StudioBundle };
  assert.deepEqual(validateGeneratedStudioBundle(result.bundle).lifeProfile, lifeProfile());
  assert.match(system, /不强制大学毕业/);
  assert.match(system, /同步检查并只修正受影响的学校、工作、居住和通勤/);
  assert.match(system, /coreSummary 不塞入完整学校、工作和住处清单/);
  assert.match(system, /不需要门牌、房号或精确坐标/);
});
