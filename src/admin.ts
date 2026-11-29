import { CharacterStudio } from './character-studio.ts';
import { ChannelAdmin, ChannelSetupError } from './channel-admin.ts';
import { OneBotError } from './channels/onebot.ts';
import { getStudioImageSettings, readStudioImageEnv, saveStudioImageSettings, verifyStudioImageSettings } from './studio-image-settings.ts';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { request, RpcError } from './client.ts';
import { traceQuery, traceEntryId, traceTimelineQuery } from './admin-trace.ts';

const BODY_LIMIT = 16_384;
const CONTROL_METHODS = new Set(['pause', 'resume', 'retry', 'reminder_cancel', 'memory_restore', 'conversation_enable', 'conversation_disable', 'conversation_resume']);
const FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/studio-view.js': { file: 'studio-view.js', type: 'application/javascript; charset=utf-8' },
  '/character-profile.js': { file: 'character-profile.js', type: 'application/javascript; charset=utf-8' },
  '/roles-view.js': { file: 'roles-view.js', type: 'application/javascript; charset=utf-8' },
  '/profile.css': { file: 'profile.css', type: 'text/css; charset=utf-8' },
  '/studio-progress.js': { file: 'studio-progress.js', type: 'application/javascript; charset=utf-8' },
  '/studio-conversation.js': { file: 'studio-conversation.js', type: 'application/javascript; charset=utf-8' },
  '/settings-view.js': { file: 'settings-view.js', type: 'application/javascript; charset=utf-8' },
  '/channel-settings.js': { file: 'channel-settings.js', type: 'application/javascript; charset=utf-8' },
  '/qq-groups.js': { file: 'qq-groups.js', type: 'application/javascript; charset=utf-8' },
  '/settings.css': { file: 'settings.css', type: 'text/css; charset=utf-8' },
  '/studio-image-settings.js': { file: 'studio-image-settings.js', type: 'application/javascript; charset=utf-8' },
  '/studio.css': { file: 'studio.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/views.js': { file: 'views.js', type: 'application/javascript; charset=utf-8' },
  '/counterpart-view.js': { file: 'counterpart-view.js', type: 'application/javascript; charset=utf-8' },
  '/memory-view.js': { file: 'memory-view.js', type: 'application/javascript; charset=utf-8' },
  '/context-view.js': { file: 'context-view.js', type: 'application/javascript; charset=utf-8' },
  '/semantic-view.js': { file: 'semantic-view.js', type: 'application/javascript; charset=utf-8' },
  '/sleep-view.js': { file: 'sleep-view.js', type: 'application/javascript; charset=utf-8' },
  '/trace.js': { file: 'trace.js', type: 'application/javascript; charset=utf-8' },
  '/trace-time.js': { file: 'trace-time.js', type: 'application/javascript; charset=utf-8' },
  '/trace-selection.js': { file: 'trace-selection.js', type: 'application/javascript; charset=utf-8' },
  '/timeline.js': { file: 'timeline.js', type: 'application/javascript; charset=utf-8' },
  '/timeline-layout.js': { file: 'timeline-layout.js', type: 'application/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/character-layout.css': { file: 'character-layout.css', type: 'text/css; charset=utf-8' },
  '/memory-layout.css': { file: 'memory-layout.css', type: 'text/css; charset=utf-8' },
};
const STATIC_ROOT = new URL('../public/admin/', import.meta.url);
const SENSITIVE_KEYS = new Set(['apikey', 'secret', 'password', 'authorization', 'cookie', 'setcookie', 'credential', 'credentials', 'accesstoken', 'refreshtoken', 'env', 'environment', 'raw']);

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 24) return '[已省略]';
  if (typeof value === 'string') return value.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏]').replace(/\bsk-[A-Za-z0-9_-]+\b/g, '[已隐藏]');
  if (Array.isArray(value)) return value.map(item => scrub(item, depth + 1));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, content] of Object.entries(value)) {
      result[key] = SENSITIVE_KEYS.has(key.toLowerCase().replace(/[-_]/g, '')) ? '[已隐藏]' : scrub(content, depth + 1);
    }
    return result;
  }
  return value;
}

function json(response: http.ServerResponse, code: number, data: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

function headers(response: http.ServerResponse): void {
  response.setHeader('Cache-Control', 'no-store, max-age=0');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
}

function safeId(id: unknown): id is string { return typeof id === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(id); }
function tokenMatches(value: string | string[] | undefined, expected: string): boolean {
  if (typeof value !== 'string') return false;
  const received = Buffer.from(value);
  const wanted = Buffer.from(expected);
  return received.length === wanted.length && timingSafeEqual(received, wanted);
}

async function body(request: http.IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
  const contentLength = request.headers['content-length'];
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) { request.resume(); throw new Error('BODY_TOO_LARGE'); }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const cleanup = () => { request.off('data', onData); request.off('end', onEnd); request.off('aborted', onAbort); request.off('error', onAbort); };
    const onAbort = () => { cleanup(); reject(new Error('INCOMPLETE_BODY')); };
    const onData = (chunk: Buffer) => {
      length += chunk.length;
      if (length > limit) { cleanup(); request.resume(); reject(new Error('BODY_TOO_LARGE')); return; }
      chunks.push(Buffer.from(chunk));
    };
    const onEnd = () => {
      cleanup();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('INVALID_JSON')); }
    };
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('aborted', onAbort);
    request.once('error', onAbort);
  });
}

function rpcFailure(response: http.ServerResponse, error: unknown): void {
  if (error instanceof RpcError && ['RUNTIME_OFFLINE', 'CONNECTION_ERROR', 'CONNECTION_CLOSED', 'RPC_TIMEOUT'].includes(error.code)) {
    json(response, 503, { connected: false, error: error.code === 'RPC_TIMEOUT' ? '运行端暂未响应；请稍后刷新，已提交的操作可能仍在执行。' : '运行端未连接。管理页面仍可使用，请在终端启动 runtime start 后刷新。' });
    return;
  }
  json(response, 502, { error: '运行端未能完成请求。请检查角色 ID 和本地运行状态后重试。' });
}

export interface AdminServer {
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}

export async function startAdmin(dataRoot: string, port = 4317): Promise<AdminServer> {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('管理员页面端口必须是 0–65535 的整数。');
  const csrfToken = randomBytes(32).toString('base64url');
  const channels=new ChannelAdmin(dataRoot);
  let studio:CharacterStudio|undefined;
  const creation=()=>studio??=new CharacterStudio(dataRoot,{imageEnv:()=>readStudioImageEnv(dataRoot)});
  let origin = '';
  let expectedHost = '';
  const server = http.createServer((incoming, response) => {
    headers(response);
    const hostCount = incoming.rawHeaders.filter((_, index) => index % 2 === 0 && incoming.rawHeaders[index].toLowerCase() === 'host').length;
    if (hostCount !== 1 || incoming.headers.host !== expectedHost) {
      incoming.resume();
      json(response, 403, { error: '只允许通过此页面的本机地址访问。' });
      return;
    }
    if (incoming.headers.origin && incoming.headers.origin !== origin || incoming.headers['sec-fetch-site'] === 'cross-site') {
      incoming.resume();
      json(response, 403, { error: '不允许其他网站访问管理员页面。' });
      return;
    }
    let url: URL;
    try { url = new URL(incoming.url || '/', origin); }
    catch { json(response, 400, { error: '请求地址无效。' }); return; }
    if (url.origin !== origin) { json(response, 403, { error: '请求地址不属于本机管理页面。' }); return; }

    void (async () => {
      if (url.pathname === '/api/session' && incoming.method === 'GET') {
        json(response, 200, { csrfToken });
        return;
      }
      if(url.pathname==='/api/channels'||url.pathname.startsWith('/api/channels/')){
        try{
          const route=url.pathname.slice('/api/channels'.length);
          if(incoming.method==='GET'&&route===''&&!url.search){json(response,200,{channels:channels.list()});return;}
          if(incoming.method!=='POST'){incoming.resume();json(response,405,{error:'不支持此渠道请求'});return;}
          if(incoming.headers.origin!==origin||!tokenMatches(incoming.headers['x-csrf-token'],csrfToken)){incoming.resume();json(response,403,{error:'操作校验未通过，请刷新后重试。'});return;}
          if(!/^application\/json(?:\s*;.*)?$/i.test(incoming.headers['content-type']||'')){incoming.resume();json(response,415,{error:'操作请求必须使用 JSON。'});return;}
          if(url.search)throw new Error('渠道操作不接受查询参数');
          const p=await body(incoming) as Record<string,unknown>;
          if(!p||typeof p!=='object'||Array.isArray(p))throw new Error('渠道操作参数无效');
          if(route==='/probe'){
            if(Object.keys(p).some(k=>!['baseUrl','accessToken'].includes(k)))throw new Error('连接检查参数无效');
            json(response,200,await channels.probe(p));return;
          }
          if(route==='/configure'){json(response,201,await channels.configure(p));return;}
          if(route==='/groups'&&typeof p.id==='string'&&Object.keys(p).every(k=>['id','groupIds','groupReplyPolicies','groupInviters'].includes(k))){
            json(response,200,await channels.updateGroups(p.id,p.groupIds,p.groupReplyPolicies,p.groupInviters));return;
          }
          if(route==='/joined-groups'&&typeof p.id==='string'&&Object.keys(p).length===1){
            json(response,200,await channels.joinedGroups(p.id));return;
          }
          if(!['/start','/stop'].includes(route)||Object.keys(p).some(k=>k!=='id')||typeof p.id!=='string')throw new Error('渠道操作无效');
          if(route==='/start')await channels.start(p.id);else await channels.stop(p.id);
          json(response,200,{ok:true});
        }catch(error){json(response,400,{error:error instanceof ChannelSetupError||error instanceof OneBotError?error.message:'渠道操作未完成。请核对本机服务、登录账号、角色与聊天对象；已有绑定不能被覆盖。'});}
        return;
      }
      if (url.pathname === '/api/studio' || url.pathname.startsWith('/api/studio/')) {
        const route=url.pathname.slice('/api/studio'.length);
        try {
          if(incoming.method==='GET'){
            const allowed=route===''||route==='/image-settings'?[]:route==='/draft'||route==='/profile'?['id']:route==='/asset'?['id','asset']:null;
            if(!allowed||[...url.searchParams.keys()].some(key=>!allowed.includes(key))||allowed.some(key=>url.searchParams.getAll(key).length!==1)){json(response,400,{error:'人物查询参数无效。'});return;}
            if(route===''){json(response,200,{drafts:creation().list(),status:creation().status()});return;}
            if(route==='/image-settings'){json(response,200,getStudioImageSettings(dataRoot));return;}
            if(route==='/draft'){json(response,200,scrub(creation().get(url.searchParams.get('id')!)));return;}
            if(route==='/profile'){json(response,200,scrub(creation().profile(url.searchParams.get('id')!)));return;}
            const asset=creation().asset(url.searchParams.get('id')!,url.searchParams.get('asset')!);
            response.writeHead(200,{'Content-Type':asset.mime,'Content-Length':asset.bytes.length});response.end(asset.bytes);return;
          }
          if(incoming.method!=='POST'){incoming.resume();json(response,405,{error:'此人物操作不支持该请求方式。'});return;}
          if(incoming.headers.origin!==origin||!tokenMatches(incoming.headers['x-csrf-token'],csrfToken)){incoming.resume();json(response,403,{error:'操作校验未通过，请刷新页面后重试。'});return;}
          if(!/^application\/json(?:\s*;.*)?$/i.test(incoming.headers['content-type']||'')){incoming.resume();json(response,415,{error:'操作请求必须使用 JSON。'});return;}
          const value=await body(incoming,131072);
          if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('操作参数无效');
          const p=value as Record<string,any>;
          if(route==='/image-settings'||route==='/image-settings/verify'){
            if(url.search)throw new Error('生图模型设置不接受查询参数');
            json(response,200,route==='/image-settings'?saveStudioImageSettings(dataRoot,p):await verifyStudioImageSettings(dataRoot,p));return;
          }
          const fields:Record<string,string[]>={'/create':['brief'],'/discard':['id','revision'],'/update':['id','revision','brief','bundle'],'/generate':['id','revision','instruction','replaceInitialBriefFromJob'],'/image':['id','revision'],'/regenerate':['id','revision','kind'],'/confirm':['id','revision'],'/edit':['id','revision'],'/supplement':['id','revision','instruction','requestId','anchorJobId'],'/supplement/retry':['id','revision','supplementId'],'/supplement/dismiss':['id','revision','supplementId'],'/publish':['id','revision','relationshipStart']};
          if(!fields[route]||Object.keys(p).some(key=>!fields[route].includes(key)))throw new Error('不支持此人物操作或参数');
          if(route==='/create'){json(response,201,scrub(creation().create(p.brief)));return;}
          if(typeof p.id!=='string'||!Number.isSafeInteger(p.revision))throw new Error('请选择有效的人物草稿与版本');
          if(route==='/discard'){json(response,200,creation().discard(p.id,p.revision));return;}
          if(route==='/update'){json(response,200,scrub(creation().update(p.id,p.revision,{...(p.brief===undefined?{}:{brief:p.brief}),...(p.bundle===undefined?{}:{bundle:p.bundle})})));return;}
          if(route==='/generate'){json(response,202,scrub(creation().generate(p.id,p.revision,p.instruction,p.replaceInitialBriefFromJob)));return;}
          if(route==='/supplement'){json(response,202,scrub(creation().supplement(p.id,p.revision,p.instruction,p.requestId,p.anchorJobId)));return;}
          if(route==='/supplement/retry'){json(response,202,scrub(creation().retrySupplement(p.id,p.supplementId,p.revision)));return;}
          if(route==='/supplement/dismiss'){json(response,200,scrub(creation().dismissSupplement(p.id,p.supplementId,p.revision)));return;}
          if(route==='/image'){json(response,202,scrub(creation().generateImages(p.id,p.revision)));return;}
          if(route==='/regenerate'){json(response,202,scrub(creation().regenerateImages(p.id,p.revision,p.kind)));return;}
          if(route==='/confirm'){json(response,200,scrub(creation().confirmCharacter(p.id,p.revision)));return;}
          if(route==='/edit'){json(response,200,scrub(creation().editCharacter(p.id,p.revision)));return;}
          const prepared=creation().preparePublish(p.id,p.revision,undefined,{relationshipStart:p.relationshipStart});
          const result=await request<Record<string,unknown>>(dataRoot,'studio_publish',{reservationId:prepared.reservationId},30000);
          creation().recordPublished(prepared.reservationId);
          json(response,201,scrub(result));return;
        }catch(error){
          if(error instanceof RpcError){rpcFailure(response,error);return;}
          const e=error as Error&{code?:string};
          const code=e.code||(e.message==='BODY_TOO_LARGE'?'BODY_TOO_LARGE':'STUDIO_ERROR');
          json(response,/conflict|stale/i.test(code)?409:code==='BODY_TOO_LARGE'?413:400,{code,error:typeof e.message==='string'?scrub(e.message):'人物操作未完成，请重试。'});return;
        }
      }
      if (url.pathname === '/api/snapshot' && incoming.method === 'GET') {
        const ids = url.searchParams.getAll('id');
        if (ids.length > 1 || ids.length && !safeId(ids[0]) || [...url.searchParams.keys()].some(key => key !== 'id')) {
          json(response, 400, { error: '角色 ID 或查询参数无效。' }); return;
        }
        try {
          const result = await request<unknown>(dataRoot, 'diagnostics', ids.length ? { id: ids[0] } : {}, 5_000);
          if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('INVALID_DIAGNOSTICS');
          json(response, 200, { ...scrub(result) as Record<string, unknown>, connected: true });
        } catch (error) { rpcFailure(response, error); }
        return;
      }
      if (url.pathname === '/api/novel' && incoming.method === 'GET') {
        const allowed = ['id', 'before', 'limit'];
        const id = url.searchParams.get('id');
        const beforeText = url.searchParams.get('before');
        const limitText = url.searchParams.get('limit');
        const positive = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
        if (!safeId(id) || [...url.searchParams.keys()].some(key => !allowed.includes(key)) || allowed.some(key => url.searchParams.getAll(key).length > 1)
          || beforeText !== null && !positive(beforeText) || limitText !== null && (!positive(limitText) || Number(limitText) > 100)) {
          json(response, 400, { error: '小说查询需要有效角色 ID；before 为正整数，limit 为 1–100。' }); return;
        }
        const params = { id, limit: limitText === null ? 100 : Number(limitText), ...(beforeText === null ? {} : { before: Number(beforeText) }) };
        try {
          const result = await request<unknown>(dataRoot, 'novel', params, 5_000);
          if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray((result as Record<string,unknown>).entries)) throw new Error('INVALID_NOVEL_PAGE');
          json(response, 200, scrub(result));
        } catch (error) { rpcFailure(response, error); }
        return;
      }
      if (url.pathname === '/api/trace' && incoming.method === 'GET') {
        const allowed = ['id', 'view', 'lane', 'q', 'before', 'limit'];
        const id = url.searchParams.get('id');
        const params: Record<string, unknown> = { id };
        try {
          if (!safeId(id) || [...url.searchParams.keys()].some(key => !allowed.includes(key)) || allowed.some(key => url.searchParams.getAll(key).length > 1)) throw new Error('INVALID_QUERY');
          for (const name of ['view', 'lane', 'q']) if (url.searchParams.has(name)) params[name] = url.searchParams.get(name);
          for (const name of ['before', 'limit']) if (url.searchParams.has(name)) {
            const value = url.searchParams.get(name)!;
            if (!/^[1-9]\d*$/.test(value)) throw new Error('INVALID_NUMBER');
            params[name] = Number(value);
          }
          Object.assign(params, traceQuery(params));
        } catch { json(response, 400, { error: '轨迹查询无效：请检查角色、筛选类型、搜索长度和分页参数。' }); return; }
        try {
          const result = await request<unknown>(dataRoot, 'trace', params, 5_000);
          if (!result || typeof result !== 'object' || !Array.isArray((result as Record<string, unknown>).items)) throw new Error('INVALID_TRACE_PAGE');
          json(response, 200, scrub(result));
        } catch (error) { rpcFailure(response, error); }
        return;
      }
      if (url.pathname === '/api/trace-timeline' && incoming.method === 'GET') {
        const allowed = ['id', 'view', 'lane', 'q'];
        const id = url.searchParams.get('id');
        const params: Record<string, unknown> = { id };
        try {
          if (!safeId(id) || [...url.searchParams.keys()].some(key => !allowed.includes(key)) || allowed.some(key => url.searchParams.getAll(key).length > 1)) throw new Error('INVALID_QUERY');
          for (const name of ['view', 'lane', 'q']) if (url.searchParams.has(name)) params[name] = url.searchParams.get(name);
          Object.assign(params, traceTimelineQuery(params));
        } catch { json(response, 400, { error: '完整轨迹查询无效：仅支持角色、筛选类型及不超过 200 字符的搜索。' }); return; }
        try {
          const result = await request<unknown>(dataRoot, 'trace_timeline', params, 5_000);
          if (!result || typeof result !== 'object' || !Array.isArray((result as Record<string, unknown>).items)) throw new Error('INVALID_TRACE_TIMELINE');
          json(response, 200, scrub(result));
        } catch (error) { rpcFailure(response, error); }
        return;
      }
      if (url.pathname === '/api/trace-detail' && incoming.method === 'GET') {
        const id = url.searchParams.get('id'), entryId = url.searchParams.get('entryId');
        try {
          if (!safeId(id) || [...url.searchParams.keys()].some(key => !['id', 'entryId'].includes(key)) || ['id', 'entryId'].some(key => url.searchParams.getAll(key).length > 1)) throw new Error('INVALID_QUERY');
          traceEntryId(entryId);
        } catch { json(response, 400, { error: '查看详情需要有效的角色和轨迹记录 ID。' }); return; }
        try {
          const result = await request<unknown>(dataRoot, 'trace_detail', { id, entryId }, 5_000);
          if (!result || typeof result !== 'object' || !(result as Record<string, unknown>).entry) throw new Error('INVALID_TRACE_DETAIL');
          json(response, 200, scrub(result));
        } catch (error) {
          if (error instanceof RpcError && error.code === 'TRACE_ENTRY_NOT_FOUND') json(response, 404, { error: '这条剧情轨迹记录不存在。' });
          else rpcFailure(response, error);
        }
        return;
      }
      if (url.pathname === '/api/working-memory' && incoming.method === 'GET') {
        const id=url.searchParams.get('id');
        if(!safeId(id)||url.searchParams.getAll('id').length!==1||[...url.searchParams.keys()].some(key=>key!=='id')) {
          json(response,400,{error:'工作区查询需要有效的角色。'});return;
        }
        try {
          const result=await request<unknown>(dataRoot,'working_memory',{id},5_000);
          if(!result||typeof result!=='object'||typeof (result as any).available!=='boolean'||!Array.isArray((result as any).sections))throw new Error('INVALID_WORKING_MEMORY');
          json(response,200,scrub(result));
        } catch(error) { rpcFailure(response,error); }
        return;
      }
      if (url.pathname === '/api/character-context' && incoming.method === 'GET') {
        const allowed = ['id', 'runId', 'ordinal'];
        const id = url.searchParams.get('id');
        const params: Record<string, unknown> = { id };
        try {
          if (!safeId(id) || [...url.searchParams.keys()].some(key => !allowed.includes(key))
            || allowed.some(key => url.searchParams.getAll(key).length > 1)) throw new Error('INVALID_QUERY');
          const runId = url.searchParams.get('runId');
          if (runId !== null) {
            if (!runId || runId.length > 240 || /[\x00-\x20\x7f]/.test(runId)) throw new Error('INVALID_RUN');
            params.runId = runId;
          }
          const ordinal = url.searchParams.get('ordinal');
          if (ordinal !== null) {
            if (!runId || !/^[1-9]\d*$/.test(ordinal) || !Number.isSafeInteger(Number(ordinal))) throw new Error('INVALID_CALL');
            params.ordinal = Number(ordinal);
          }
        } catch { json(response, 400, { error: '上下文查询无效：请检查角色和调用记录。' }); return; }
        try {
          const result = await request<unknown>(dataRoot, 'character_context', params, 5_000);
          if (result === null || params.runId !== undefined && (result as any)?.available === false) { json(response, 404, { error: '这次调用没有保存上下文快照。' }); return; }
          if (!result || typeof result !== 'object' || typeof (result as any).available !== 'boolean'
            || !Array.isArray((result as any).sections) || !Array.isArray((result as any).calls)) throw new Error('INVALID_CHARACTER_CONTEXT');
          json(response, 200, scrub(result));
        } catch (error) { rpcFailure(response, error); }
        return;
      }
      if (['/api/memory', '/api/memory-search', '/api/memory-context'].includes(url.pathname) && incoming.method === 'GET') {
        const mode = url.pathname === '/api/memory' ? 'snapshot' : url.pathname === '/api/memory-search' ? 'search' : 'context';
        const allowed = mode === 'snapshot' ? ['id'] : mode === 'context' ? ['id', 'runId'] : ['id', 'q', 'from', 'to', 'limit'];
        const id = url.searchParams.get('id');
        const params: Record<string, unknown> = { id };
        try {
          if (!safeId(id) || [...url.searchParams.keys()].some(key => !allowed.includes(key)) || allowed.some(key => url.searchParams.getAll(key).length > 1)) throw new Error('INVALID_QUERY');
          if (mode === 'context') {
            const runId = url.searchParams.get('runId');
            if (!runId || runId.length > 240 || /[\x00-\x20\x7f]/.test(runId)) throw new Error('INVALID_RUN');
            params.runId = runId;
          } else if (mode === 'search') {
            const q = url.searchParams.get('q') ?? '';
            if (q.length > 200 || /[\x00-\x1f\x7f]/.test(q)) throw new Error('INVALID_SEARCH');
            params.q = q;
            for (const key of ['from', 'to', 'limit']) if (url.searchParams.has(key)) {
              const value = url.searchParams.get(key)!;
              if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('INVALID_NUMBER');
              params[key] = Number(value);
            }
            if (params.from !== undefined && params.to !== undefined && Number(params.from) > Number(params.to)) throw new Error('INVALID_RANGE');
            if (params.limit !== undefined && (Number(params.limit) < 1 || Number(params.limit) > 100)) throw new Error('INVALID_LIMIT');
            if (params.limit === undefined) params.limit = 30;
          }
        } catch { json(response, 400, { error: '记忆查询无效：请检查角色、调用记录、搜索词和时间范围。' }); return; }
        try {
          const result = await request<unknown>(dataRoot, `memory_${mode}`, params, 5_000);
          if (mode === 'context' && result === null) { json(response, 404, { error: '这次调用没有采集到上下文快照。' }); return; }
          if (!result || typeof result !== 'object' || mode === 'search' && !Array.isArray(result)
            || mode === 'snapshot' && (!Array.isArray((result as any).items) || !Array.isArray((result as any).contexts))
            || mode === 'context' && (typeof (result as any).runId !== 'string' || typeof (result as any).prompt !== 'string')) throw new Error('INVALID_MEMORY_RESPONSE');
          json(response, 200, scrub(result));
        } catch (error) { rpcFailure(response, error); }
        return;
      }
      if (url.pathname === '/api/memory-items' && incoming.method === 'GET') {
        const allowed=['id','topic','layer','offset','limit'];const id=url.searchParams.get('id');const params:Record<string,unknown>={id};
        try {
          if(!safeId(id)||[...url.searchParams.keys()].some(key=>!allowed.includes(key))||allowed.some(key=>url.searchParams.getAll(key).length>1))throw new Error('INVALID_QUERY');
          const topic=url.searchParams.get('topic');if(!topic||topic.length>60||/[\x00-\x1f\x7f]/.test(topic))throw new Error('INVALID_TOPIC');params.topic=topic;
          if(url.searchParams.has('layer')){const layer=url.searchParams.get('layer');if(!['recent','long','archive'].includes(layer!))throw new Error('INVALID_LAYER');params.layer=layer;}
          for(const key of ['offset','limit'])if(url.searchParams.has(key)){const value=url.searchParams.get(key)!;if(!/^(0|[1-9]\d*)$/.test(value)||!Number.isSafeInteger(Number(value)))throw new Error('INVALID_NUMBER');params[key]=Number(value);}
          if(params.limit!==undefined&&(Number(params.limit)<1||Number(params.limit)>20))throw new Error('INVALID_LIMIT');if(params.limit===undefined)params.limit=20;
        }catch{json(response,400,{error:'主题查询无效：请检查主题名称、记忆层次与分页。'});return;}
        try{const result=await request<any>(dataRoot,'memory_items',params,5_000);if(!result||!Array.isArray(result.items)||!Number.isFinite(result.total))throw new Error('INVALID_MEMORY_ITEMS');json(response,200,scrub(result));}catch(error){rpcFailure(response,error);}return;
      }
      if (['/api/memory-search-page', '/api/memory-evidence'].includes(url.pathname) && incoming.method === 'GET') {
        const search = url.pathname === '/api/memory-search-page';
        const allowed = search ? ['id','q','from','to','limit','cursor'] : ['id','entryId','offset','limit','before','after'];
        const id = url.searchParams.get('id');
        const params: Record<string, unknown> = { id };
        try {
          if (!safeId(id) || [...url.searchParams.keys()].some(key => !allowed.includes(key)) || allowed.some(key => url.searchParams.getAll(key).length > 1)) throw new Error('INVALID_QUERY');
          if (search) {
            const q = url.searchParams.get('q') ?? '';
            if (!q.trim() || q.length > 200 || /[\x00-\x1f\x7f]/.test(q)) throw new Error('INVALID_SEARCH');
            params.q = q;
            if (url.searchParams.has('cursor')) {
              const cursor = url.searchParams.get('cursor')!;
              if (!cursor || cursor.length > 4096 || /[\x00-\x20\x7f]/.test(cursor)) throw new Error('INVALID_CURSOR');
              params.cursor = cursor;
            }
          } else {
            const entryId = url.searchParams.get('entryId');
            if (!entryId || entryId.length > 240 || /[\x00-\x20\x7f]/.test(entryId)) throw new Error('INVALID_ENTRY');
            params.entryId = entryId;
          }
          for (const key of search ? ['from','to','limit'] : ['offset','limit','before','after']) if (url.searchParams.has(key)) {
            const value = url.searchParams.get(key)!;
            if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('INVALID_NUMBER');
            params[key] = Number(value);
          }
          if (params.from !== undefined && params.to !== undefined && Number(params.from) > Number(params.to)) throw new Error('INVALID_RANGE');
          if (params.limit !== undefined && (Number(params.limit) < 1 || Number(params.limit) > (search ? 20 : 8000))) throw new Error('INVALID_LIMIT');
          if (Number(params.before ?? 0) > 5 || Number(params.after ?? 0) > 5) throw new Error('INVALID_CONTEXT');
          if (params.limit === undefined) params.limit = search ? 20 : 8000;
        } catch { json(response, 400, { error: '经历查询无效：请检查搜索词、记录 ID、页码及时间范围。' }); return; }
        try {
          const result = await request<any>(dataRoot, search ? 'memory_search_page' : 'memory_evidence', params, 5_000);
          if (!search && (result === null || Array.isArray(result?.entries) && !result.entries.length)) { json(response, 404, { error: '原始经历不存在或已不在角色可见范围内。' }); return; }
          if (!result || !Array.isArray(result.entries) || typeof result.hasMore !== 'boolean') throw new Error('INVALID_MEMORY_PAGE');
          json(response, 200, scrub(result));
        } catch (error) {
          if (error instanceof RpcError && ['MEMORY_CURSOR_EXPIRED','MEMORY_CURSOR_INVALID','INVALID_MEMORY_CURSOR'].includes(error.code)) json(response, 409, { error: '搜索范围或来源已变化，请重新检索。' });
          else rpcFailure(response, error);
        }
        return;
      }
      if (url.pathname === '/api/control' && incoming.method === 'POST') {
        if (incoming.headers.origin !== origin || !tokenMatches(incoming.headers['x-csrf-token'], csrfToken)) {
          incoming.resume();
          json(response, 403, { error: '操作校验未通过，请刷新本机管理页面后重试。' }); return;
        }
        if (!/^application\/json(?:\s*;.*)?$/i.test(incoming.headers['content-type'] || '')) {
          incoming.resume();
          json(response, 415, { error: '操作请求必须使用 JSON。' }); return;
        }
        let payload: unknown;
        try { payload=await body(incoming); }
        catch (error) { json(response, error instanceof Error && error.message === 'BODY_TOO_LARGE' ? 413 : 400, { error: '请求内容过大或 JSON 格式无效。' }); return; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { json(response, 400, { error: '操作参数无效。' }); return; }
        const values = payload as Record<string, unknown>;
        if (Object.keys(values).some(key => !['method', 'id', 'eventId', 'reminderId', 'key', 'revision'].includes(key)) || typeof values.method !== 'string' || !CONTROL_METHODS.has(values.method) || !safeId(values.id)) {
          json(response, 400, { error: '此角色控制操作或参数不受支持。' }); return;
        }
        if (values.eventId !== undefined && (values.method !== 'retry' || typeof values.eventId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(values.eventId))) {
          json(response, 400, { error: '重试事件 ID 无效。' }); return;
        }
        if(values.method==='reminder_cancel'&&(typeof values.reminderId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(values.reminderId))||values.method!=='reminder_cancel'&&values.reminderId!==undefined){
          json(response,400,{error:'取消提醒需要有效的提醒 ID。'});return;
        }
        if (values.method === 'memory_restore'
          ? typeof values.key !== 'string' || !values.key.trim() || values.key.length > 120 || /[\x00-\x1f\x7f]/.test(values.key) || !Number.isSafeInteger(values.revision) || Number(values.revision) < 1
          : values.key !== undefined || values.revision !== undefined) {
          json(response, 400, { error: '恢复记忆需要单项记忆标识与有效的历史版本。' }); return;
        }
        const params: Record<string, unknown> = { id: values.id };
        if (values.eventId !== undefined) params.eventId = values.eventId;
        if (values.reminderId !== undefined) params.reminderId = values.reminderId;
        if (values.method === 'memory_restore') { params.key = values.key; params.revision = values.revision; }
        try { json(response, 200, scrub(await request(dataRoot, values.method, params, 5_000))); }
        catch (error) { rpcFailure(response, error); }
        return;
      }
      if (url.pathname.startsWith('/api/')) { json(response, 405, { error: '此接口或请求方法不可用。' }); return; }
      const asset = FILES[url.pathname];
      if (!asset || !['GET', 'HEAD'].includes(incoming.method || '')) { json(response, 404, { error: '页面不存在。' }); return; }
      try {
        const target = fileURLToPath(new URL(asset.file, STATIC_ROOT));
        const stat = await fs.lstat(target);
        if (!stat.isFile() || stat.size > 2_097_152) throw new Error('INVALID_STATIC_FILE');
        const content = await fs.readFile(target);
        response.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': content.length });
        response.end(incoming.method === 'HEAD' ? undefined : content);
      } catch { json(response, 503, { error: '管理员页面文件尚未准备好，请检查项目安装。' }); }
    })().catch(() => json(response, 500, { error: '管理员页面请求失败，请稍后刷新。' }));
  });
  server.maxHeadersCount = 32;
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  await new Promise<void>((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => reject(new Error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，请检查现有管理员页面或选择其他端口。` : '无法启动本机管理员页面。'));
    server.once('error', failed);
    server.listen(port, '127.0.0.1', () => { server.off('error', failed); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('无法确定管理员页面地址。'); }
  origin = new URL(`http://127.0.0.1:${address.port}`).origin;
  expectedHost = new URL(origin).host;
  let closing: Promise<void> | undefined;
  const close = () => closing ||= new Promise<void>((resolve, reject) => {
    server.close(error => {studio?.close();void channels.close().then(()=>error?reject(error):resolve(),reject);});
    server.closeIdleConnections();
  });
  channels.restore();
  return { server, url: origin, close };
}

export async function runAdmin(dataRoot: string, port = 4317): Promise<void> {
  const admin = await startAdmin(dataRoot, port);
  console.log(`管理员 Console 已启动：${admin.url}\n仅监听本机；关闭此页面服务不会停止角色运行端。按 Ctrl+C 停止管理员 Console。`);
  const stop = () => { void admin.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await new Promise<void>(resolve => admin.server.once('close', resolve)); }
  finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}
