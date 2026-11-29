import { configuredFallbackModelRoute } from './providers/model-route.ts';
import { characterRunUsage } from './model-usage.ts';
import {ensureOnlineBrowsing,queueOnlineBrowsing,planBrowsing,annotateTopicRevisits,recordOnlineBrowse} from './online-browsing.ts';
import { ensureConnectionPlan, connectionPlanContext, queueConnectionReview } from './connection-plan.ts';
import { withInviterTopic } from './qq-inviter-topic.ts';
import { qqGroupCapability } from './qq-group-capability.ts';
import { reviewQqProfile } from './qq-profile-review.ts';
import { deliverQueuedQqProfile,qqProfileRedeliveryReceipts } from './qq-profile-redelivery.ts';
import { counterpartMaterials } from './counterpart-portrait.ts';
import { readPreparedPublication } from './character-studio.ts';
import { installPublishedCognition } from './studio-publication.ts';
import { setRelationshipPremise, configureRelationshipStart, activateRelationshipStart, relationshipStartContext, validateRelationshipStart } from './relationship-start.ts';
import { bindChannel, channelInput, channelDelivered, channelBinding, bindIncomingMedia, requireQqGroup, requireQqPrivate } from './channel-runtime.ts';
import { nextQqGroupTurn, qqGroupInbox, receiveQqGroup, runQqGroupTurn, type QqGroupInput } from './qq-group.ts';
import { CONTENT_TOOLS, MEDIA_TOOLS, isContentTool, isMediaTool, isExtendedMediaTool } from './social-tools.ts';
import { executeMediaTool, withMessageAttachments, bindToolMedia } from './media-runtime.ts';
import { executeExtendedMediaTool } from './media-extended.ts';
import { phoneAttentionContext, commitPhoneAttention, queueFocusReview } from './focus-state.ts';
import { behaviorContinuityContext, captureBehaviorReferences } from './behavior-continuity.ts';
import { CONTINUITY_TOOLS, isContinuityTool, executeContinuityTool } from './continuity-tools.ts';
import { experienceThreadsContext } from './experience-threads.ts';
import { commonGroundContext, recordCommonGroundDelivery } from './common-ground.ts';
import { episodeReceiptIsCurrent } from './episode-memory.ts';
import { captureKnowledgeRevisionSignature, assertKnowledgeRevisionSignatureCurrent } from './knowledge-revisions.ts';
import { applyAffectUpdate, affectSummary, seedAffect } from './affect.ts';
import { characterContextDetail } from './character-context.ts';
import { contactOrigin } from './current-situation.ts';
import { validateLocationCommit } from './character-location.ts';
import { syncWorkingMemory, workingMemoryOverview } from './working-memory.ts';
import { applyWorkingContext, refreshWorkingContext, recordPreparedWorkingContext } from './working-context.ts';
import { understandingContext, syncUnderstandingFiles } from './understanding.ts';
import { buildUnderstandingReview, fitUnderstandingReview, assertUnderstandingReviewCurrent, commitUnderstandingReview } from './understanding-review.ts';
import { relationshipContext } from './relationship.ts';
import { assertSubjectiveContextCurrent, bindAffectSources, commitSubjectiveJudgments, claimCharacterLegacyDelta, visibleAffect, SubjectiveContextStaleError } from './subjective-runtime.ts';
import { UNDERSTANDING_TOOLS, isUnderstandingTool, executeUnderstandingTool } from './understanding-tools.ts';
import { RELATIONSHIP_TOOLS, isRelationshipTool, executeRelationshipTool } from './relationship-tools.ts';
import { fastReflection, reflectionConfig, type ReflectionConfig, type ReflectionResult } from './fast-reflection.ts';
import { reflectionInput } from './reflection-runtime.ts';
import { assessActivityAttention,attentionBuffer,commitAttentionBuffer,commitAttentionPlan,commitBackgroundObservation,currentAttentionPlan,queueAttentionReview } from './activity-attention.ts';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store, privateDirectory, validId } from './store.ts';
import { createInitialState, evolveState, generateWorldObservation, isSleeping, loadPersona, nextAwakeAt, validateDecisionForContext } from './domain.ts';
import { DemoProvider } from './providers/demo.ts';
import { OpenClawProvider, OpenClawError } from './providers/openclaw.ts';
import { createForegroundProvider, withForegroundRouteAudit } from './providers/foreground.ts';
import { modelCorrectionHint, modelRetryDelay } from './model-retry.ts';
import { executeTool, reconcileWrite } from './tools.ts';
import { instanceDiagnostics, messageReceipt, terminalCursor } from './diagnostics.ts';
import { advanceStoredLife, causalLifeEnabled, cognitionLifeContext, commitLifeDecision } from './life-runtime.ts';
import { queueWorldGeneration, runWorldTurn } from './world-runtime.ts';
import { worldSnapshot } from './world.ts';
import { DemoWorldProvider } from './providers/demo-world.ts';
import type { WorldProvider } from './world-types.ts';
import { applyReminderRequest, cancelReminder, listReminders, parseReminderRequest, processDueReminders } from './reminders.ts';
import type { LifeState } from './life-types.ts';
import type { CharacterState, CognitionProvider, DecisionContext, InstanceConfig, Observation, RuntimeStatus } from './types.ts';
import type { CharacterContext, CharacterTurnResult, NarrativeProvider } from './narrative-types.ts';
import { DemoNarrativeProvider } from './providers/demo-narrative.ts';
import { appendNovel, characterNarrativeContext, novelEntries } from './narrative-store.ts';
import { boundedEvidence, commitCharacterNovel, migrateNarrative, narrativeEnabled, queueNarration, resetNarrativeContext, runNarrativeStage } from './narrative-runtime.ts';
import { auditNarrativeTemporalHistory } from './narrative-temporal-store.ts';
import { recallReceiptIsCurrent } from './recall-visibility.ts';
import { prepareCharacterPrompt, validateCharacterTurn } from './character-narrative.ts';
import { tracePage, traceQuery, traceDetail, traceTimeline, traceTimelineQuery } from './admin-trace.ts';
import type { MemoryProvider } from './memory-types.ts';
import { DemoMemoryProvider } from './providers/demo-memory.ts';
import { runMemoryMaintenance } from './memory-runtime.ts';
import { migrateMemories, selectMemories, memorySnapshot, readMemoryContext, searchExperiences, restoreMemoryRevision, ingestMemoryCandidates, suppressMemory, recordMemoryContext, queryMemories, setMemoryAccess } from './memory-store.ts';
import { MEMORY_TOOLS, isMemoryTool, executeMemoryTool } from './memory-tools.ts';
import { resolveFullMemoryEvidence, searchExperiencesPage, readExperiencePage } from './memory-evidence.ts';
import { effectiveSleeping, sleepSnapshot, evolveNarrativeState, queueRestWake, canAttend } from './sleep-state.ts';
import { JevClient, jevConfig, type Judge, type JevConfig } from './jev.ts';
import { perceiveWithJev } from './jev-perception.ts';
import { SemanticWorker } from './semantic-runtime.ts';
import { prepareConversation, interruptConversation, reconcileConversations, validContinuation, conversationStale, commitConversation, clearConversation, conversationDiagnostics, resumeConversation, dependentThoughtStatus, conversationWakeOrigin } from './conversation.ts';

import { receiveMessage, recordPrivateQqRead, messageIsRead, messageAwareness, attentionToken, INBOX_TOOLS, isInboxTool, executeInboxTool } from './message-awareness.ts';
import { qqPrivateAccountKnown } from './qq-people.ts';
import { cognitionRevision, selectCognition } from './cognition-store.ts';
import { COGNITION_TOOLS, isCognitionTool, executeCognitionTool } from './cognition-tools.ts';

const MINUTE = 60_000;
export function narrativeModelTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SSAI_NARRATIVE_MODEL_TIMEOUT_MS?.trim();
  if (!raw) return 120_000;
  const timeout = Number(raw);
  if (!/^\d+$/.test(raw) || timeout < 1_000 || timeout > 600_000) {
    throw new Error('SSAI_NARRATIVE_MODEL_TIMEOUT_MS must be an integer from 1000 to 600000 milliseconds');
  }
  return timeout;
}
const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,800);
function scheduledThought(store:Store,now:number):Observation {
  return {id:'scheduled-thought',kind:'wake',createdAt:now,body:{wakeOrigin:store.get('next_wake_origin')}};
}
function runnableThought(store:Store,trigger:Observation,now:number):boolean {
  return ['independent','ready'].includes(dependentThoughtStatus(store,trigger,now));
}
/** A derived timer is not new information. Retire only that timer; its owning
 * world wait persists, and an actual observation or new input resumes work. */
function retireDependentTimers(store:Store,now:number):void {
  const rows=store.db.prepare("SELECT id,kind,body,created_at FROM events WHERE kind IN ('wake','conversation') AND status='pending' AND due_at<=?").all(now) as {id:string;kind:'wake'|'conversation';body:string;created_at:number}[];
  for(const row of rows){
    const status=dependentThoughtStatus(store,{id:row.id,kind:row.kind,body:JSON.parse(row.body),createdAt:row.created_at},now);
    if(status==='waiting'||status==='obsolete')store.db.prepare("UPDATE events SET status='superseded',error=? WHERE id=? AND status='pending'").run(status==='waiting'?'本次续想依赖尚未实际感知的世界反馈；等待保留，时钟不代替反馈':'原续想已被新安排替代',row.id);
  }
}
async function finishInstanceWork(tasks: Promise<void>[]): Promise<void> {
  // Promise.all rejects before sibling work settles. Shutdown must retain every
  // in-flight operation before closing their stores, even if one instance fails.
  const results = await Promise.allSettled(tasks);
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), failures.map(result => errorText(result.reason)).join('; '));
}
function stringArg(value: unknown, name: string, max = 8000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${name} 不能为空且不能超过 ${max} 字符`);
  return value;
}
function numberArg(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value<min || value>max) throw new Error(`${name} 必须在 ${min}–${max} 之间`);
  return value;
}
export class Kernel {
  dataRoot: string;
  stores = new Map<string,Store>();
  providers = new Map<string,CognitionProvider>();
  worldProviders = new Map<string,WorldProvider>();
  narrativeProviders = new Map<string,NarrativeProvider>();
  memoryProviders = new Map<string,MemoryProvider>();
  memoryBusy = new Set<string>();
  private qqProfileBusy = new Set<string>();
  busy = new Set<string>();
  private lastTickWasGroup = new Set<string>();
  recovered = new Set<string>();
  closed = false;
  readonly jevSettings:JevConfig;
  readonly reflectionSettings:ReflectionConfig;
  readonly jev:Judge;
  readonly semanticWorker:SemanticWorker;
  readonly judgmentAbort=new AbortController();
  private activityBoundary(store:Store,now:number):string {
    let cognition='unavailable';
    try{cognition=cognitionRevision(store,now);}catch{/* Invalid cognition already blocks a character turn. Invalidate any previous attention plan. */}
    return JSON.stringify([store.state.version,attentionToken(store,now),store.get('conversation_inbound_revision')??0,cognition,store.get('narrative_context_cutoff')??0]);
  }
  constructor(dataRoot: string,options:{jev?:Judge;jevConfig?:JevConfig;reflectionConfig?:ReflectionConfig}={}) {
    this.dataRoot = resolve(dataRoot); privateDirectory(this.dataRoot); privateDirectory(join(this.dataRoot,'instances'));
    this.jevSettings=options.jevConfig??jevConfig();this.jev=options.jev??new JevClient({model:this.jevSettings.model});
    this.reflectionSettings=options.reflectionConfig??reflectionConfig();
    this.semanticWorker=new SemanticWorker(this.jevSettings,this.jev);
  }
  async init(options: { id: string; personaPath: string; provider: 'demo'|'openclaw'; clock: 'real'|'test'; paused?:boolean; relationshipStart?:{kind:'none'|'liking'|'online_partner'}; publicationKey?:string }): Promise<object> {
    const id = validId(options.id);
    if (!['demo','openclaw'].includes(options.provider)) throw new Error('provider 仅支持 demo 或 openclaw');
    if (!['real','test'].includes(options.clock)) throw new Error('clock 仅支持 real 或 test');
    if (options.provider==='openclaw' && options.clock==='test') throw new Error('测试时钟仅配合 demo 使用，避免加速产生真实模型费用');
    if(options.paused!==undefined&&typeof options.paused!=='boolean')throw new Error('暂停选项无效');
    const relationshipStart=options.relationshipStart===undefined?undefined:validateRelationshipStart(options.relationshipStart);
    const dir = join(this.dataRoot,'instances',id);
    if (existsSync(join(dir,'state.sqlite'))) throw new Error(`实例 ${id} 已存在，不会覆盖其经历`);
    const persona = await loadPersona(resolve(options.personaPath));
    // RPC requests may load a persona concurrently. Check again after the await.
    if (existsSync(join(dir,'state.sqlite'))) throw new Error(`实例 ${id} 已存在，不会覆盖其经历`);
    const now = options.clock==='test' ? Date.UTC(2026,8,10,4) : Date.now();
    const config: InstanceConfig = { id, provider: options.provider, clock: options.clock, testNow: now, paused:options.paused??false,
      allowedHosts:['example.com'], allowedTools:['write_note','read_note','fetch_page',...MEMORY_TOOLS,...CONTENT_TOOLS],
      lifeEnabled:true,lifeEngine:'narrative' };
    const store = new Store(dir);
    try {
      store.transaction(() => {
        store.set('config',config); store.set('persona',persona); store.set('state',createInitialState(persona,now));
        if(options.publicationKey){store.set('studio_publication',options.publicationKey);store.set('studio_publication_ready',false);}
        if(relationshipStart)configureRelationshipStart(store,relationshipStart,now);
        store.set('next_wake_at',now+30*MINUTE);
        store.enqueue('arrival',{reason:'角色与会员的第一次联系'},'arrival',now);
      });
      migrateMemories(store,now);
      privateDirectory(join(dir,'workspace'));
      this.stores.set(id,store);
      return { id, name:persona.name, provider:options.provider, clock:options.clock, directory:dir, disclosure:options.provider==='demo'?'离线机制测试，无真实模型':'AI 虚构角色；模型凭证通过本机环境提供' };
    } catch (error) { store.close(); throw error; }
  }
  async list(): Promise<string[]> {
    return readdirSync(join(this.dataRoot,'instances'),{withFileTypes:true}).filter(e=>e.isDirectory() && /^[a-z][a-z0-9_-]{0,47}$/.test(e.name) && existsSync(join(this.dataRoot,'instances',e.name,'state.sqlite'))).map(e=>e.name).sort();
  }
  store(id: string): Store {
    validId(id);
    if (this.closed) throw new Error('运行端已关闭');
    let store = this.stores.get(id);
    if (!store) {
      const dir = join(this.dataRoot,'instances',id);
      if (!existsSync(join(dir,'state.sqlite'))) throw new Error(`实例 ${id} 不存在，请先 init`);
      store = new Store(dir);
      if (!store.config || !store.persona || !store.state) {store.close();throw new Error('实例初始化未完成');}
      auditNarrativeTemporalHistory(store,this.now(store));
      migrateMemories(store,this.now(store));
      // Rebuild readable projections on restart without asking the character
      // to think, inventing a judgment, or waiting for another successful turn.
      try{syncUnderstandingFiles(store,this.now(store));store.set('understanding_file_error',null);}
      catch{store.set('understanding_file_error','理解文件待重新生成，已接受的认识仍保存在记录中');}
      this.stores.set(id,store);
    }
    return store;
  }
  now(store: Store): number { return store.config.clock==='test' ? store.config.testNow : Date.now(); }
  private foregroundProvider(store: Store, timeoutMs: number) {
    return createForegroundProvider({stateRoot:join(store.dir,'openclaw'),timeoutMs},{
      now: () => this.closed ? Date.now() : this.now(store),
      currentRevision: () => this.closed || this.judgmentAbort.signal.aborted || store.config.paused
        ? null : this.activityBoundary(store,this.now(store)),
    });
  }
  provider(id: string, store: Store): CognitionProvider {
    let provider = this.providers.get(id);
    if (!provider) {
      provider = store.config.provider==='demo' ? new DemoProvider() : this.foregroundProvider(store,60_000);
      this.providers.set(id,provider);
    }
    return provider;
  }
  worldProvider(id:string,store:Store):WorldProvider {
    let provider=this.worldProviders.get(id);
    if(!provider){provider=store.config.provider==='demo'?new DemoWorldProvider():this.foregroundProvider(store,60_000);this.worldProviders.set(id,provider);}
    return provider;
  }
  narrativeProvider(id:string,store:Store):NarrativeProvider {
    let provider=this.narrativeProviders.get(id);
    if(!provider){provider=store.config.provider==='demo'?new DemoNarrativeProvider():this.foregroundProvider(store,narrativeModelTimeoutMs());
      if(store.config.provider!=='demo'&&this.jevSettings.mode!=='off'&&this.jevSettings.features.perception){const original=provider;provider={narrate:ctx=>original.narrate(ctx),decideCharacter:ctx=>original.decideCharacter(ctx),decideGroup:original.decideGroup?.bind(original),observeGroupHistory:original.observeGroupHistory?.bind(original),getCharacterContextConfiguration:()=>original.getCharacterContextConfiguration?.()??{version:1,modelId:null,contextWindow:null,maxOutputTokens:null},perceive:ctx=>perceiveWithJev(ctx,value=>original.perceive(value),this.jev,this.jevSettings,this.judgmentAbort.signal)};}
      this.narrativeProviders.set(id,provider);}
    return provider;
  }
  memoryProvider(id: string, store: Store): MemoryProvider {
    let provider = this.memoryProviders.get(id);
    if (!provider) {
      provider = store.config.provider === 'demo' ? new DemoMemoryProvider() : new OpenClawProvider({
        stateRoot: join(store.dir,'openclaw-memory'), timeoutMs: 180_000,
        modelId: process.env.SSAI_MEMORY_MODEL_ID || process.env.SSAI_MODEL_ID,
        baseUrl: process.env.SSAI_MEMORY_MODEL_BASE_URL || process.env.SSAI_MODEL_BASE_URL,
        apiKeyEnv: process.env.SSAI_MEMORY_MODEL_API_KEY_ENV || process.env.SSAI_MODEL_API_KEY_ENV,
        thinking: (process.env.SSAI_MEMORY_THINKING || 'high') as 'high', reasoning: true,
        maxTokens: process.env.SSAI_MEMORY_MODEL_MAX_OUTPUT_TOKENS === undefined ? 8192 : Number(process.env.SSAI_MEMORY_MODEL_MAX_OUTPUT_TOKENS),
        ...(process.env.SSAI_MEMORY_MODEL_CONTEXT_WINDOW === undefined ? {} : { contextWindow: Number(process.env.SSAI_MEMORY_MODEL_CONTEXT_WINDOW) }),
      });
      this.memoryProviders.set(id,provider);
    }
    return provider;
  }
  async tickMemoryMaintenance(): Promise<void> {
    if (this.closed) return;
    const ids = await this.list();
    await finishInstanceWork(ids.map(async id => {
      if (this.closed || this.memoryBusy.has(id)) return;
      const store = this.store(id);
      if (store.config.paused || !narrativeEnabled(store)) return;
      if (!this.recovered.has(id)) { store.recover(this.now(store)); this.recovered.add(id); }
      refreshWorkingContext(store,this.now(store));
      this.memoryBusy.add(id);
      try { await runMemoryMaintenance(store,this.memoryProvider(id,store),()=>this.now(store),()=>this.closed||this.judgmentAbort.signal.aborted,false,
        store.config.provider==='demo'?undefined:context=>this.semanticWorker.prepareEvidence(store,context,()=>this.closed,this.judgmentAbort.signal)); }
      finally { this.memoryBusy.delete(id); }
    }));
  }
  async tickSemanticMaintenance():Promise<void>{
    if(this.closed||this.judgmentAbort.signal.aborted||this.jevSettings.mode==='off')return;
    const ids=await this.list();
    for(const id of ids){
      if(this.closed||this.judgmentAbort.signal.aborted)return;
      const store=this.store(id);if(store.config.provider==='demo'||!narrativeEnabled(store))continue;
      await this.semanticWorker.tick(store,()=>this.now(store),()=>{const p=this.memoryProvider(id,store);return 'judge' in p?p as unknown as Judge:undefined;},
        ()=>[...this.stores.values()].some(s=>canAttend(s,this.now(s))&&!!s.db.prepare("SELECT 1 FROM events e JOIN message_awareness a ON a.event_id=e.id WHERE e.kind='user_message' AND e.status IN ('pending','running') AND a.read_at IS NOT NULL LIMIT 1").get()),
        ()=>this.closed||this.judgmentAbort.signal.aborted,this.judgmentAbort.signal);
    }
  }
  status(id: string): RuntimeStatus {
    const store=this.store(id), config=store.config, now=this.now(store);
    const reminders=store.db.prepare("SELECT count(*) AS n,min(due_at) AS due FROM reminders WHERE status='pending'").get() as any;
    return { id, name:store.persona.name, provider:config.provider, clock:config.clock, now, paused:config.paused,
      qqGroupCapability:qqGroupCapability(config.clock,channelBinding(store)),
      sleeping:narrativeEnabled(store)?effectiveSleeping(store,now):isSleeping(store.persona,now),version:store.state.version,
      pendingEvents:Number((store.db.prepare("SELECT count(*) AS n FROM events WHERE status IN ('pending','running')").get() as any).n),
      pendingActions:Number((store.db.prepare("SELECT count(*) AS n FROM actions WHERE status IN ('requested','running','unknown')").get() as any).n),
      nextWakeAt:store.get<number>('next_wake_at'),pendingReminders:Number(reminders.n),nextReminderAt:reminders.due??undefined,lastError:store.get<string>('last_error') };
  }
  private studioPublications=new Map<string,Promise<unknown>>();
  async dispatch(method: string, params: Record<string,unknown> = {}): Promise<unknown> {
    if(method==='studio_publish'){
      if(Object.keys(params).some(key=>key!=='reservationId')||typeof params.reservationId!=='string')throw new Error('人物发布参数无效');
      const prepared=readPreparedPublication(this.dataRoot,params.reservationId),id=validId(prepared.instanceId);
      const pending=this.studioPublications.get(id);
      if(pending){await pending;return this.dispatch(method,params);}
      const publish=(async()=>{
      if(existsSync(join(this.dataRoot,'instances',id,'state.sqlite'))){
        if(this.store(id).get<string>('studio_publication')!==prepared.reservationId)throw new Error('角色标识已被其他实例使用，未覆盖');
      }else await this.init({id,personaPath:prepared.personaPath,provider:'openclaw',clock:'real',paused:true,relationshipStart:prepared.relationshipStart,publicationKey:prepared.reservationId});
      const store=this.store(id);
      if(store.get<boolean>('studio_publication_ready')!==true){
        installPublishedCognition(store,prepared.cognitionFiles);
        store.transaction(()=>{store.set('studio_template',{draftId:prepared.draftId,revision:prepared.draftRevision,image:prepared.image,images:prepared.images});store.set('studio_publication_ready',true);});
      }
      return {id,name:store.persona.name,paused:store.config.paused,reservationId:prepared.reservationId};
      })();
      this.studioPublications.set(id,publish);
      try{return await publish;}finally{if(this.studioPublications.get(id)===publish)this.studioPublications.delete(id);}
    }
    if (method==='init') return this.init(params as any);
    if (method==='status') {
      const ids=params.id ? [validId(params.id)] : await this.list();
      return { instances:ids.map(id=>this.status(id)) };
    }
    if (method==='diagnostics') {
      const ids=await this.list(), instances=ids.map(id=>this.status(id));
      const selectedId=params.id ? validId(params.id) : (instances.find(instance=>instance.provider==='openclaw')?.id??ids[0]);
      if(selectedId&&!ids.includes(selectedId))throw new Error(`实例 ${selectedId} 不存在`);
      return {connected:true,refreshedAt:Date.now(),instances,selectedId:selectedId??null,
        detail:selectedId?instanceDiagnostics(this.store(selectedId),this.status(selectedId),this.dataRoot):null};
    }
    if (method==='doctor') {
      const provider=new OpenClawProvider({stateRoot:join(this.dataRoot,'doctor-openclaw'),timeoutMs:10_000});
      const configuredFallback=configuredFallbackModelRoute();
      return {node:process.version,dataRoot:this.dataRoot,openclaw:{...await provider.doctor(),...(configuredFallback?{configuredFallback}:{})}, note:'doctor 只检查配置和可执行程序；不代表真实模型调用成功'};
    }
    const id=validId(params.id??'linche'), store=this.store(id), now=this.now(store);
    if(method==='relationship_premise'){
      if(Object.keys(params).some(k=>!['id','kind'].includes(k)))throw new Error('关系前提参数无效');
      const result=setRelationshipPremise(store,{kind:params.kind},now);ensureConnectionPlan(store,now);refreshWorkingContext(store,now);return result;
    }
    if(method==='conversation_enable'||method==='conversation_disable')return this.dispatch('conversation_config',{id,enabled:method==='conversation_enable'});
    if(method==='conversation_resume'){store.transaction(()=>resumeConversation(store,now));return conversationDiagnostics(store);}
    if(method==='conversation_config'){
      if(Object.keys(params).some(k=>!['id','enabled','maxAutomaticSteps'].includes(k)))throw new Error('交流配置参数无效');
      if(params.enabled!==undefined&&typeof params.enabled!=='boolean')throw new Error('enabled 必须是布尔值');
      if(params.maxAutomaticSteps!==undefined&&(!Number.isSafeInteger(params.maxAutomaticSteps)||Number(params.maxAutomaticSteps)<1||Number(params.maxAutomaticSteps)>64))throw new Error('maxAutomaticSteps 必须为1至64的整数');
      store.transaction(()=>{store.set('config',{...store.config,conversation:{...store.config.conversation,...(params.enabled===undefined?{}:{enabled:params.enabled}),...(params.maxAutomaticSteps===undefined?{}:{maxAutomaticSteps:params.maxAutomaticSteps})}});
        if(params.enabled===false)clearConversation(store,now,'管理员关闭连续交流');
        const state=store.state;state.version++;store.set('state',state);
      });
      return conversationDiagnostics(store);
    }
    if(method==='memory_snapshot') return memorySnapshot(store,now);
    if(method==='memory_context') return readMemoryContext(store,stringArg(params.runId,'运行 ID',240));
    if(method==='working_memory') {
      if(Object.keys(params).some(key=>key!=='id'))throw new Error('工作区查询参数无效');
      return workingMemoryOverview(store,now,true);
    }
    if(method==='character_context') {
      if(Object.keys(params).some(key=>!['id','runId','ordinal'].includes(key)))throw new Error('上下文查询参数无效');
      const runId=params.runId===undefined?undefined:stringArg(params.runId,'运行 ID',240);
      const ordinal=params.ordinal===undefined?undefined:numberArg(params.ordinal,'调用序号',1,Number.MAX_SAFE_INTEGER);
      return characterContextDetail(store,runId,ordinal);
    }
    if(method==='memory_items') {
      if(Object.keys(params).some(key=>!['id','topic','layer','offset','limit'].includes(key)))throw new Error('记忆条目参数无效');
      if(params.layer!==undefined&&!['recent','long','archive'].includes(String(params.layer)))throw new Error('记忆层级无效');
      return queryMemories(store,now,{topic:params.topic===undefined?undefined:stringArg(params.topic,'主题',60),
        layer:params.layer as any,offset:numberArg(params.offset??0,'offset',0,Number.MAX_SAFE_INTEGER),limit:numberArg(params.limit??20,'limit',1,20)});
    }
    if(method==='memory_search_page') {
      if(Object.keys(params).some(key=>!['id','q','from','to','limit','cursor'].includes(key)))throw new Error('记忆检索参数无效');
      const q=stringArg(params.q,'检索内容',500);
      return searchExperiencesPage(store,q,now,{
        limit:numberArg(params.limit??12,'limit',1,20),
        ...(params.from===undefined?{}:{from:numberArg(params.from,'from',0,Number.MAX_SAFE_INTEGER)}),
        ...(params.to===undefined?{}:{to:numberArg(params.to,'to',0,Number.MAX_SAFE_INTEGER)}),
        ...(params.cursor===undefined?{}:{cursor:stringArg(params.cursor,'cursor',4096)}),
      });
    }
    if(method==='memory_evidence') {
      if(Object.keys(params).some(key=>!['id','entryId','offset','limit','before','after'].includes(key)))throw new Error('记忆原文参数无效');
      return readExperiencePage(store,stringArg(params.entryId,'来源 ID',240),now,{
        offset:numberArg(params.offset??0,'offset',0,Number.MAX_SAFE_INTEGER),
        limit:numberArg(params.limit??3000,'limit',1,8000),
        before:numberArg(params.before??0,'before',0,5),after:numberArg(params.after??0,'after',0,5),
      });
    }
    if(method==='memory_search') {
      const q = params.q === undefined ? '' : stringArg(params.q,'检索内容',500);
      const from=params.from===undefined?undefined:numberArg(params.from,'from',0,Number.MAX_SAFE_INTEGER);
      const to=params.to===undefined?undefined:numberArg(params.to,'to',0,Number.MAX_SAFE_INTEGER);
      const limit=numberArg(params.limit??30,'limit',1,100);
      if(from!==undefined&&to!==undefined&&from>to)throw new Error('检索时间范围无效');
      return searchExperiences(store,q,now,{from,to,limit});
    }
    if(method==='memory_access') {
      if(Object.keys(params).some(key=>!['id','key','mode'].includes(key)))throw new Error('记忆可及性参数无效');
      const key=stringArg(params.key,'记忆标识',120),mode=params.mode;
      if(mode!=='automatic'&&mode!=='recall_only')throw new Error('可及性仅支持 automatic 或 recall_only');
      return store.transaction(()=>{
        const changed=setMemoryAccess(store,key,mode,now);
        const state=store.state;state.version++;store.set('state',state);
        refreshWorkingContext(store,now);
        return changed;
      });
    }
    if(method==='memory_restore') {
      const key=stringArg(params.key,'记忆标识',120),revision=numberArg(params.revision,'revision',1,Number.MAX_SAFE_INTEGER);
      if(!Number.isSafeInteger(revision))throw new Error('记忆版本必须是整数');
      return store.transaction(()=>{
        const restored=restoreMemoryRevision(store,key,revision,now);
        clearConversation(store,now,'记忆已恢复，旧交流工作区需重新建立');
        const state=store.state;state.version++;store.set('state',state);
        return restored;
      });
    }
    if(method==='trace') return tracePage(store,traceQuery(params));
    if(method==='trace_timeline') return traceTimeline(store,traceTimelineQuery(params));
    if(method==='trace_detail'){
      if(Object.keys(params).some(key=>!['id','entryId'].includes(key)))throw new Error('轨迹详情参数无效。');
      return traceDetail(store,params.entryId);
    }
    if(method==='novel'){
      const limit=numberArg(params.limit??100,'limit',1,1000),before=params.before===undefined?undefined:numberArg(params.before,'before',1,Number.MAX_SAFE_INTEGER);
      const entries=novelEntries(store,{limit,...(before===undefined?{}:{before})});
      const total=Number((store.db.prepare('SELECT count(*) n FROM narrative_entries').get() as any).n);
      const nextBefore=entries[0]?.seq??null;
      const hasMore=nextBefore!==null&&Boolean(store.db.prepare('SELECT seq FROM narrative_entries WHERE seq<? LIMIT 1').get(nextBefore));
      return {entries,total,nextBefore,hasMore};
    }
    if (method==='inbox') {
      let after=numberArg(params.after??0,'after',0,Number.MAX_SAFE_INTEGER);
      if(params.room!==undefined)return qqGroupInbox(store,requireQqGroup(store,params),after);
      if(['channel','botId','peerId'].some(key=>Object.hasOwn(params,key)))after=Math.max(after,requireQqPrivate(store,params).cursor);
      const messages=withMessageAttachments(store,store.messages(after));
      return {messages,cursor:messages.at(-1)?.id??after};
    }
    if (method==='displayed') {
      if(Object.keys(params).some(key=>!['id','messageIds'].includes(key))||!Array.isArray(params.messageIds))throw new Error('终端显示回执参数无效');
      return store.transaction(()=>({recorded:recordCommonGroundDelivery(store,params.messageIds as number[],now,'terminal')}));
    }
    if (method==='inspect') return store.inspect(String(params.section??'state'));
    if(method==='reminder_cancel'){
      const reminderId=stringArg(params.reminderId,'提醒 ID',160);
      return store.transaction(()=>{
        const cancelled=cancelReminder(store,reminderId,now);
        if(cancelled){const state=store.state;state.version++;store.set('state',state);}
        return {cancelled,reminder:listReminders(store).find(item=>item.id===reminderId)??null};
      });
    }
    if (method==='receipt') {
      const eventId=params.eventId===undefined?(store.db.prepare("SELECT id FROM events WHERE kind='user_message' ORDER BY rowid DESC LIMIT 1").get() as any)?.id:stringArg(params.eventId,'事件 ID',160);
      return {status:this.status(id),receipt:eventId?messageReceipt(store,this.status(id),eventId,terminalCursor(this.dataRoot,id)):null};
    }
    if (method==='retry') {
      const eventId=params.eventId===undefined?undefined:stringArg(params.eventId,'事件 ID',160);
      const condition="(status='failed' OR (status='pending' AND error IS NOT NULL))";
      const result=eventId
        ?store.db.prepare(`UPDATE events SET status='pending',attempts=0,due_at=?,error=NULL WHERE id=? AND ${condition}`).run(now,eventId)
        :store.db.prepare(`UPDATE events SET status='pending',attempts=0,due_at=?,error=NULL WHERE ${condition}`).run(now);
      const remaining=store.db.prepare("SELECT error FROM events WHERE error IS NOT NULL AND status IN ('pending','failed') ORDER BY rowid DESC LIMIT 1").get() as any;
      store.set('last_error',remaining?.error??null);
      return {retried:Number(result.changes),note:'已失败或等待重试的认知事件重新排队；正在运行、已完成的事件和工具动作不会重放'};
    }
    if (method==='channel_bind') return store.transaction(()=>bindChannel(store,params,now));
    if (method==='channel_delivered') return channelDelivered(store,params,now);
    if (method==='send'||method==='channel_receive') {
      const text=stringArg(params.text,'消息'),key=params.key===undefined?randomUUID():stringArg(params.key,'幂等键',160);
      const channel=method==='channel_receive'?channelInput(store,params,now):null;
      const sentAt=channel?.sentAt??now;
      if(channel?.body.room)return receiveQqGroup(store,channelBinding(store)!.botId,channel.body as unknown as QqGroupInput,
        Number(channel.body.platformSentAt),now);
      migrateNarrative(store,now);
      const received=store.transaction(()=>{
        const result=store.enqueue('user_message',channel?.body??{text},`user:${key}`,sentAt,now);
        if(channel)bindIncomingMedia(store,channel.body,result.eventId,key);
        if (!result.duplicate) {
          store.db.prepare('INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,\'in\',?,?,?)').run(result.eventId,text,sentAt,result.eventId);
          if(!narrativeEnabled(store))store.set('unanswered_batches',0);
          if(narrativeEnabled(store))appendNovel(store,{id:`user:${result.eventId}`,at:sentAt,sourceEventId:result.eventId,author:'user',kind:'user_message',text,actorId:'user',knownBy:['user'],sourceIds:[result.eventId],details:{disposition:'received',...(channel?{channel:'qq',receivedAt:now,sentAt}:{})}});
          if(narrativeEnabled(store))receiveMessage(store,result.eventId,now);
        }
        return {...result,receipt:messageReceipt(store,this.status(id),result.eventId)};
      });
      if(narrativeEnabled(store))syncWorkingMemory(store,now);
      return received;
    }
    if (method==='pause'||method==='resume') {
      if(method==='resume'&&store.get('studio_publication')&&store.get<boolean>('studio_publication_ready')!==true)throw new Error('人物档案尚未安装完成，请从角色创作重试创建后再恢复');
      const config=store.config, wasPaused=config.paused; config.paused=method==='pause';
      store.transaction(()=>{
        if(config.paused&&!wasPaused)store.set('paused_at',now);
        if(!config.paused&&wasPaused){
          const pausedAt=store.get<number>('paused_at'),life=store.get<LifeState>('life');
          if(life&&pausedAt){
            const gap=Math.max(0,now-pausedAt);
            life.current.startedAt+=gap;life.current.endsAt+=gap;life.current.nextMomentAt+=gap;
            life.updatedAt+=gap;life.nextEventAt+=gap;life.revision++;
            if((life.current.kind==='sleep')!==isSleeping(store.persona,now))life.nextEventAt=now;
            else if(life.current.kind==='sleep')life.nextEventAt=Math.min(life.nextEventAt,nextAwakeAt(store.persona,now));
            store.set('life',life);
          }
          store.set('paused_at',null);
        }
        store.set('config',config); const state=store.state;state.version++;store.set('state',state);
      });
      return this.status(id);
    }
    if (method==='advance') {
      const minutes=numberArg(params.minutes,'minutes',1,1440);
      if(store.config.clock!=='test')throw new Error('只有测试时钟可以快进；实时实例不会补造真实行动');
      const config=store.config;config.testNow+=minutes*MINUTE;
      store.transaction(()=>{store.set('config',config);const state=store.state;state.version++;store.set('state',state);});
      return {now:config.testNow,note:'按到期事件有界推进，不逐分钟补调用；等待后台处理'};
    }
    if (method==='memory_set'||method==='memory_forget') {
      const key=stringArg(params.key,'记忆键',120),forget=method==='memory_forget';
      const content=forget?'':stringArg(params.content,'记忆内容',1200);
      store.transaction(()=>{
        const cutoff=Number((store.db.prepare('SELECT coalesce(max(id),0) AS n FROM messages').get() as any).n);
        store.set('context_cutoff',cutoff);
        store.set('life_context_cutoff',now);
        resetNarrativeContext(store,now);
        // Future observations must not regenerate a forgotten topic from an old activity plan.
        // Keep timestamps and historical audit, but remove derived themes and queued intentions.
        const life=store.get<LifeState>('life');
        if(life){
          life.current.title=life.current.kind==='sleep'?'睡眠':'继续眼前的日常活动';
          life.current.detail=life.current.kind==='sleep'?'休息，等待醒来。':'重新留意眼前的环境，后续安排以当前有效记忆为准。';
          delete life.current.causedByEventId;
          life.planned=[];delete life.influence;life.revision++;
          store.set('life',life);
        }
        store.db.prepare("UPDATE life_experiences SET share_status='dismissed' WHERE share_status='pending'").run();
        store.db.prepare("UPDATE events SET status='superseded',error='机主修改记忆，旧输入不再解释' WHERE kind IN ('user_message','notification','tool_result') AND status IN ('pending','running','unread','unperceived','failed')").run();
        // A queued effect was chosen under the old context. An already-started
        // effect may finish, but its result is audit only across this boundary.
        for(const action of store.db.prepare("SELECT id FROM actions WHERE status IN ('running','unknown')").all() as {id:string}[])
          store.set(`action_context_retired:${action.id}`,true);
        store.db.prepare("UPDATE actions SET status='cancelled',finished_at=?,result=? WHERE status='requested'")
          .run(now,JSON.stringify({reason:'机主修改记忆，旧上下文中尚未执行的动作已取消'}));
        store.db.prepare(`INSERT INTO memories(id,kind,key,content,confidence,source_event_id,created_at,deleted,owner_set)
          VALUES (?,'user_fact',?,?,1,'owner',?,?,1) ON CONFLICT(key) DO UPDATE SET kind='user_fact',content=excluded.content,confidence=1,source_event_id='owner',created_at=excluded.created_at,deleted=excluded.deleted,owner_set=1`).run(randomUUID(),key,content,now,forget?1:0);
        suppressMemory(store,key,forget?null:content,now);
        const state=store.state;delete state.affect;state.version++;state.lastSummary='机主已更新记忆；以当前有效记忆为准。';store.set('state',state);
      });
      try{syncUnderstandingFiles(store,now);}catch{store.set('understanding_file_error','理解文件待重新生成，角色仍只读取有效记录');}
      return {key,forgotten:forget,note:'已更新有效记忆并使旧对话上下文失效；历史审计记录仍在本地保存'};
    }
    if(method==='export') {
      const out=resolve(stringArg(params.out,'导出文件路径'));
      const novel=store.inspect('novel') as any;novel.entries=[];let cursor=0;
      for(;;){const page=novelEntries(store,{after:cursor,limit:1000});if(!page.length)break;novel.entries.push(...page);cursor=page.at(-1)!.seq;}
      const payload={exportedAt:Date.now(),persona:store.persona,state:store.state,novel,life:store.inspect('life'),world:store.inspect('world'),reminders:listReminders(store),memories:store.memories(),memory:memorySnapshot(store,now),messages:store.messages(0,100000),events:store.inspect('events'),actions:store.inspect('actions'),runs:store.inspect('runs')};
      writeFileSync(out,JSON.stringify(payload,null,2),{mode:0o600,flag:'wx'});
      return {out,note:'包含私人对话；审计导出保留最近 100 条事件、行动和运行记录'};
    }
    throw new Error(`未知命令：${method}`);
  }
  async tickAll(): Promise<void> {
    if(this.closed)return;
    const ids=await this.list();
    await finishInstanceWork(ids.flatMap(id=>[this.tickInstance(id),this.tickQqProfile(id)]));
  }
  private async tickQqProfile(id:string):Promise<void>{
    if(this.closed || this.qqProfileBusy.has(id))return;
    const store=this.store(id);
    if(store.config.clock!=='real' || store.config.provider==='demo')return;
    this.qqProfileBusy.add(id);
    try{
      const now=()=>this.now(store);
      const hadQueue=await deliverQueuedQqProfile(store,this.dataRoot,now,this.judgmentAbort.signal);
      const reservedFields=hadQueue?qqProfileRedeliveryReceipts(store)
        .filter(receipt=>receipt.status==='queued'||receipt.status==='sending').map(receipt=>receipt.field):[];
      await reviewQqProfile(store,this.dataRoot,now,this.judgmentAbort.signal,{reservedFields});
    }
    finally{this.qqProfileBusy.delete(id);}
  }
  async tickReminders():Promise<void>{
    if(this.closed)return;
    const ids=await this.list();
    if(this.closed)return;
    for(const id of ids){const store=this.store(id);processDueReminders(store,this.now(store));}
  }
  async tickInstance(id: string): Promise<void> {
    if(this.closed)return;
    const timerStore=this.store(id);processDueReminders(timerStore,this.now(timerStore));
    if(this.busy.has(id))return;
    this.busy.add(id);
    try {
      const store=this.store(id);let now=this.now(store);
      if(!this.recovered.has(id)){store.recover(now);this.recovered.add(id);}
      if(store.config.paused)return;
      const narrative=narrativeEnabled(store);
      const previousGroup=this.lastTickWasGroup.delete(id);
      if(channelBinding(store)?.groupIds?.length){
        const attending=()=>!store.config.paused && (narrative?canAttend(store,this.now(store)):!isSleeping(store.persona,this.now(store)));
        const group=attending()?nextQqGroupTurn(store,now):undefined;
        if(group){
          const otherDue=store.db.prepare("SELECT 1 FROM events WHERE kind!='qq_group_message' AND status='pending' AND due_at<=? LIMIT 1").get(now)
            || (store.get<number>('next_wake_at')??Infinity)<=now || (narrative&&(store.get<number>('next_narrative_at')??Infinity)<=now);
          if(!otherDue||!previousGroup){
            this.lastTickWasGroup.add(id);
            await runQqGroupTurn(store,group,this.narrativeProvider(id,store),()=>this.now(store),()=>this.closed,attending);
            return;
          }
        }
      }
      if(narrative){
        migrateNarrative(store,now);
        refreshWorkingContext(store,now);
        store.transaction(()=>reconcileConversations(store,now));
        queueRestWake(store,now);
        queueFocusReview(store,now);
        ensureConnectionPlan(store,now);
        queueConnectionReview(store,now);
        ensureOnlineBrowsing(store,now);queueOnlineBrowsing(store,now);
        queueAttentionReview(store,now,this.activityBoundary(store,now),sleepSnapshot(store,now).stage==='awake');
        retireDependentTimers(store,now);
        if(canAttend(store,now))this.releaseToolReceipts(store,now);
        store.db.prepare("UPDATE events SET status='superseded',error='提示已过时，不重放历史通知' WHERE kind='notification' AND status='pending' AND created_at<?").run(now-5*MINUTE);
        await this.processAction(store,now);
        if(this.closed)return;
        queueNarration(store,now);
        const rest=sleepSnapshot(store,now);
        if(rest.stage==='rem')store.enqueue('dream',{reason:'本次REM中的主观梦境，不能接收未读信息',periodId:rest.periodId,cycle:rest.cycle},`dream:${rest.periodId}:${rest.cycle}`,now);
        store.db.prepare("UPDATE events SET status='superseded',error='REM阶段已结束，不补造过去的梦' WHERE kind='dream' AND status='pending' AND (json_extract(body,'$.periodId')<>? OR json_extract(body,'$.cycle')<>? OR ?<>'rem')").run(rest.periodId??'',rest.cycle,rest.stage);
        const pendingInput=canAttend(store,now)&&store.db.prepare("SELECT id FROM events WHERE kind IN ('user_message','notification','tool_result','arrival','observation') AND status='pending' AND due_at<=?").get(now);
        const stage=store.db.prepare("SELECT * FROM events WHERE kind IN ('narration','perception') AND (kind='narration' OR ?=1) AND status='pending' AND due_at<=? ORDER BY CASE kind WHEN 'perception' THEN 0 ELSE 1 END,rowid LIMIT 1").get(canAttend(store,now)?1:0,now) as any;
        const ownThoughtDue=(rest.stage==='rem'&&Boolean(store.db.prepare("SELECT id FROM events WHERE kind='dream' AND status='pending' AND due_at<=?").get(now)))||(rest.stage==='awake'&&(((store.get<number>('next_wake_at')??now)<=now&&runnableThought(store,scheduledThought(store,now),now))||Boolean(store.db.prepare("SELECT id FROM events WHERE kind IN ('wake','conversation') AND status='pending' AND due_at<=?").get(now))));
        const lastPurpose=(store.db.prepare("SELECT purpose FROM runs WHERE purpose!='memory' ORDER BY rowid DESC LIMIT 1").get() as any)?.purpose;
        // Alternate independent narration and thinking. A queued perception is
        // the missing input itself, so finish it before a pure internal timer.
        if(stage&&!pendingInput&&(stage.kind==='perception'||!(ownThoughtDue&&lastPurpose&&lastPurpose!=='character'))){
          await runNarrativeStage(store,this.narrativeProvider(id,store),stage,()=>this.now(store),()=>this.closed);
          return;
        }
      }else advanceStoredLife(store,now);
      if(!narrative&&causalLifeEnabled(store)){
        queueWorldGeneration(store,now);
        const pendingInput=store.db.prepare("SELECT id FROM events WHERE kind IN ('user_message','tool_result','arrival','world') AND status='pending' AND due_at<=?").get(now);
        const worldTurn=store.db.prepare("SELECT * FROM events WHERE kind='world_generation' AND status='pending' AND due_at<=? ORDER BY rowid LIMIT 1").get(now) as any;
        if(worldTurn&&(!pendingInput||isSleeping(store.persona,now))){
          await runWorldTurn(store,this.worldProvider(id,store),worldTurn,()=>this.now(store));
          return;
        }
      }
      if(!narrative&&isSleeping(store.persona,now)){
        const wake=nextAwakeAt(store.persona,now);
        store.set('next_wake_at',wake);
        return;
      }
      if(!narrative)await this.processAction(store,now);
      if(this.closed)return;
      now=this.now(store);
      if(store.config.paused||(!narrative&&isSleeping(store.persona,now)))return;
      if(narrative){
        const rest=sleepSnapshot(store,now);
        if(rest.plannedWakeAt!==null&&rest.stage!=='awake'){
          store.db.prepare("UPDATE events SET due_at=? WHERE kind IN ('wake','conversation') AND status='pending' AND due_at<?").run(rest.plannedWakeAt,rest.plannedWakeAt);
          store.set('next_wake_at',rest.plannedWakeAt);
        }
        if(!canAttend(store,now)&&rest.stage!=='rem')return;
      }
      const world=store.config.lifeEnabled===false?generateWorldObservation(store.persona,id,now):null;
      if(world && !store.db.prepare('SELECT id FROM events WHERE dedup=?').get(`world:${world.key}`))store.enqueue('world',world.body as Record<string,unknown>,`world:${world.key}`,now);
      const nextWake=store.get<number>('next_wake_at')??now;
      if(nextWake<=now&&(!narrative||runnableThought(store,scheduledThought(store,now),now))){
        if(!store.db.prepare("SELECT id FROM events WHERE kind IN ('wake','arrival','user_message','tool_result','observation','conversation') AND status IN ('pending','running')").get())store.enqueue('wake',{reason:narrative?'到了自己安排的下次思考时刻':'生活计划到期',...(narrative?{wakeOrigin:store.get('next_wake_origin')}: {})},`wake:${nextWake}`,now);
        store.set('next_wake_at',now+30*MINUTE);
      }
      if(narrative)this.reconcileCognition(store,now);
      const row=store.db.prepare(`SELECT * FROM events WHERE status='pending' AND kind NOT IN ('world_generation','narration','perception','qq_group_message') AND (?=1 OR kind='dream') AND due_at<=? ORDER BY CASE kind WHEN 'user_message' THEN 0 WHEN 'tool_result' THEN 1 WHEN 'arrival' THEN 2 WHEN 'observation' THEN 3 WHEN 'world' THEN 4 ELSE 5 END,created_at,rowid LIMIT 1`).get(!narrative||canAttend(store,now)?1:0,now) as any;
      if(!row)return;
      if(narrative&&row.kind==='user_message'&&!messageIsRead(store,row.id,now)){
        store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(row.id);return;
      }
      const trigger:Observation={id:row.id,kind:row.kind,body:JSON.parse(row.body),createdAt:row.created_at};
      if(!narrative&&trigger.kind==='user_message'&&trigger.body.channel==='qq')recordPrivateQqRead(store,trigger.id,now);
      if(narrative&&trigger.kind==='tool_result'&&!recallReceiptIsCurrent(store,trigger.body,now)){
        store.db.prepare("UPDATE events SET status='superseded',error='检索来源已失效，旧结果仅保留审计' WHERE id=?").run(row.id);return;
      }
      // Messages opened together form one ordinary conversation turn. Precise reminder
      // requests keep their own event and original timestamp for transactional acceptance.
      let batchIds=[row.id];
      if(narrative&&row.kind==='user_message'&&!parseReminderRequest(String(trigger.body.text??''),trigger.createdAt)){
        const batch=messageAwareness(store,row.id)?.readBatchId;
        if(batch&&!batch.startsWith('direct:')){
          const items=store.db.prepare("SELECT e.id,e.created_at,e.body FROM events e JOIN message_awareness a ON a.event_id=e.id WHERE a.read_batch_id=? AND a.read_at IS NOT NULL AND e.status='pending' ORDER BY a.message_id").all(batch) as any[];
          const ordinary=[];
          for(const item of items){if(ordinary.length>=16||parseReminderRequest(JSON.parse(item.body).text,item.created_at))break;ordinary.push(item);}
          if(ordinary.length&&ordinary[0].id===row.id){batchIds=ordinary.map(r=>r.id);trigger.body.readBatchEventIds=batchIds;
            trigger.body.receivedMessages=ordinary.map(r=>({eventId:r.id,receivedAt:r.created_at,text:JSON.parse(r.body).text}));}
        }
      }
      const visibleThrough=trigger.kind==='user_message'?batchIds.at(-1):undefined;
      const capturedAttention=narrative?attentionToken(store,now):null;
      if(!validContinuation(store,trigger)){store.db.prepare("UPDATE events SET status='superseded',error='旧交流步骤已失效' WHERE id=?").run(row.id);return;}
      const stateBefore=store.state,state=narrative?evolveNarrativeState(store,stateBefore,now):evolveState(stateBefore,store.persona,now),version=stateBefore.version,runId=randomUUID();
      let completedUsage: CharacterTurnResult['usage'];
      // Introduce the new representation without inventing a past emotional cause
      // or resetting the current mood. Demo fixtures retain their legacy contract.
      if(narrative&&store.config.provider!=='demo'&&!state.affect)state.affect=seedAffect(state.emotion,store.persona.initialEmotion,now);
      const lastAttemptError=row.error??(store.db.prepare("SELECT error FROM runs WHERE event_id=? AND status='failed' ORDER BY rowid DESC LIMIT 1").get(row.id) as any)?.error;
      const previousError=modelCorrectionHint(lastAttemptError);
      const life=narrative?undefined:cognitionLifeContext(store,now);
      const reminderRequest=trigger.kind==='user_message'?parseReminderRequest(String(trigger.body.text??''),trigger.createdAt):null;
      const reminderHistory=listReminders(store,1000);
      const reminders=[...reminderHistory.filter(item=>item.status==='pending'),...reminderHistory.filter(item=>item.status!=='pending').slice(0,8)];
      if(reminderRequest?.kind==='cancel'){
        const selectionKey=`reminder_cancel_targets:${trigger.id}`;
        let selectedIds=store.get<string[]>(selectionKey);
        if(selectedIds===undefined){
          const pending=store.db.prepare("SELECT id FROM reminders WHERE status='pending' ORDER BY created_at DESC,rowid DESC").all() as {id:string}[];
          // Preserve the user's selected targets across both model latency and later retries.
          const selected=reminderRequest.scope==='latest'?pending.slice(0,1):pending;
          selectedIds=selected.map(reminder=>reminder.id);
          store.set(selectionKey,selectedIds);
        }
        trigger.body.reminderCancellationIds=selectedIds;
        trigger.body.reminderCancellationTargets=selectedIds.map(id=>store.db.prepare('SELECT id,status,due_at AS dueAt FROM reminders WHERE id=?').get(id)??{id,status:'missing'});
      }
      // Build the same filtered first-person context used by the character before recall.
      const narrativeContext=narrative?characterNarrativeContext(store,now,visibleThrough):undefined;
      const buffered=narrative&&sleepSnapshot(store,now).stage==='awake'?attentionBuffer(store,now):undefined;
      const conversationContext=narrative&&trigger.kind!=='dream'?prepareConversation(store,trigger,now):undefined;
      const memoryQuery = [trigger.kind==='user_message'?trigger.body.text:trigger.kind==='observation'?
        (trigger.body.observations as Array<{text?:string}>|undefined)?.map(item=>item.text).join('\n'):trigger.body.reason,
        ...(conversationContext?.episode?.openPoints??[]),narrativeContext?.mind.focus,...(narrativeContext?.mind.intentions??[]),
        narrativeContext?.mind.location,...(narrativeContext?.recentExperience.slice(-3).map(entry=>entry.text.slice(0,300))??[]),life?.current.title].filter(Boolean).join('\n');
      const memoryContext=narrative?selectMemories(store,memoryQuery,now,visibleThrough):undefined;
      let cognition:ReturnType<typeof selectCognition>|undefined;
      try{cognition=narrative?selectCognition(store,memoryQuery,now,visibleThrough):undefined;}
      catch(error){
        // Invalid local configuration is not an attempted model call and must
        // not strand an input in "running" or consume the daily model allowance.
        const message=errorText(error);store.set('last_error',message);
        store.db.prepare("UPDATE events SET error=?,due_at=? WHERE id=? AND status='pending'").run(message,now+MINUTE,row.id);
        return;
      }
      const memories=memoryContext?[...memoryContext.recent,...memoryContext.long].filter(item=>['user_fact','impression','experience'].includes(item.kind)).map(item=>({id:item.id,kind:item.kind as 'user_fact'|'impression'|'experience',key:item.key,content:item.content,confidence:item.confidence,sourceEventId:item.sourceIds[0]??'',createdAt:item.occurredAt})):store.contextMemories(JSON.stringify(trigger.body));
      const privateMedia=Boolean(channelBinding(store)?.peerId);
      const context:DecisionContext={instanceId:id,trigger,persona:store.persona,state,memories,...(memoryContext?{memoryContext}:{}),recentMessages:store.contextMessages(visibleThrough),availableTools:[...new Set([...store.config.allowedTools,...(narrative?[...MEMORY_TOOLS,...INBOX_TOOLS,...COGNITION_TOOLS,...UNDERSTANDING_TOOLS,...RELATIONSHIP_TOOLS,...CONTINUITY_TOOLS,...(privateMedia?MEDIA_TOOLS:[])]:[])])].filter(tool=>(privateMedia||!isMediaTool(tool))&&!(store.config.clock==='test'&&(tool==='fetch_page'||isContentTool(tool)))),now,reminderRequest,reminders,...(life?{life}:{}),...(!narrative&&causalLifeEnabled(store)?{world:worldSnapshot(store)}:{}),...(previousError?{previousError}:{})};
      if (narrative) {
        const operator = store.get<string>('character_operator_instructions');
        if(privateMedia)(context as CharacterContext).privateChatChannel='qq';
        const binding=trigger.kind==='user_message'&&trigger.body.channel==='qq'?channelBinding(store):undefined;
        const familiar=binding?.peerId&&qqPrivateAccountKnown(store,binding.botId,binding.peerId,trigger.id)?'你认得眼前正在私聊的这个账号。':'';
        if (operator||familiar) (context as CharacterContext).operatorInstructions = [operator,familiar].filter(Boolean).join('\n');
        if (previousError && store.get<boolean>(`character_protocol_repair:${trigger.id}`)) (context as CharacterContext).protocolRecovery = true;
      }
      if(cognition)(context as CharacterContext).cognition=cognition;
      if(narrativeContext){(context as CharacterContext).narrative=narrativeContext;(context as CharacterContext).understandings=understandingContext(store,memoryQuery,now,{currentUserEventId:visibleThrough});
        activateRelationshipStart(store,now);
        (context as CharacterContext).relationshipStart=relationshipStartContext(store,now);
        ensureConnectionPlan(store,now);
        (context as CharacterContext).connection=withInviterTopic(store,trigger,now,connectionPlanContext(store,now));
        Object.assign(context,counterpartMaterials(store,now,visibleThrough));
        (context as CharacterContext).relationships=relationshipContext(store,memoryQuery,now,{currentUserEventId:visibleThrough});
        (context as CharacterContext).experienceThreads=experienceThreadsContext(store,memoryQuery.slice(0,2000),now,{currentUserEventId:visibleThrough});
        (context as CharacterContext).commonGround=commonGroundContext(store,memoryQuery.slice(0,2000),now,{currentUserEventId:visibleThrough});
        (context as CharacterContext).behaviorContinuity=behaviorContinuityContext(store,memoryQuery.slice(0,2000),now,{currentUserEventId:visibleThrough});
        (context as CharacterContext).behaviorReferences=captureBehaviorReferences(store,(context as CharacterContext).behaviorContinuity!,now,{currentUserEventId:visibleThrough});
        (context as CharacterContext).phoneAttention=phoneAttentionContext(store,now);
        context.state={...context.state,affect:visibleAffect(store,context.state.affect,now,visibleThrough)};
        (context as CharacterContext).attentionPlan=currentAttentionPlan(store,now,this.activityBoundary(store,now));
        if(buffered?.entries.length)(context as CharacterContext).backgroundPerceptions=buffered.entries;
      }
      if(conversationContext)(context as CharacterContext).conversation=conversationContext;
      if(narrative)applyWorkingContext(store,context as CharacterContext,visibleThrough,this.narrativeProvider(id,store).getCharacterContextConfiguration?.()??{});
      const knowledgeSignature=narrative?captureKnowledgeRevisionSignature(store,now):undefined;
      const supersedeStaleTurn=()=>{
        if(!narrative||!conversationStale(store,(context as CharacterContext).conversation,trigger))return false;
        store.transaction(()=>{
          store.db.prepare("UPDATE events SET status=?,error=NULL WHERE id=? AND status='running'").run(['conversation','wake'].includes(trigger.kind)?'superseded':'pending',row.id);
          store.db.prepare("UPDATE runs SET status='stale',finished_at=?,error='交流期间收到新输入或控制状态变化，旧结果未提交' WHERE id=?").run(this.now(store),runId);
        });
        return true;
      };
      let reflection:ReflectionResult|undefined;
      let preparedCharacter:ReturnType<typeof prepareCharacterPrompt>|undefined;
      try {
        // Only previously perceived ordinary surroundings can continue under a
        // character-authored plan. User input never passes through this branch.
        if(narrative&&trigger.kind==='observation'&&sleepSnapshot(store,now).stage==='awake'&&this.jevSettings.mode!=='off'){
          const surface=prepareCharacterPrompt(context as CharacterContext).input;
          const boundary=this.activityBoundary(store,now);
          const judged=await assessActivityAttention(store,trigger,reflectionInput(context as CharacterContext,surface).surface,
            {now,boundary,awake:sleepSnapshot(store,now).stage==='awake'},this.jev,this.jevSettings,this.judgmentAbort.signal);
          if(this.closed)return;
          const at=this.now(store),currentBoundary=this.activityBoundary(store,at);
          const current=currentBoundary===boundary&&!store.config.paused&&sleepSnapshot(store,at).stage==='awake';
          for(const step of judged.diagnostics)store.db.prepare('INSERT INTO semantic_calls(id,job_id,task,created_at,step) VALUES (?,?,?,?,?)').run(randomUUID(),trigger.id,'activity_attention',at,JSON.stringify({...step,adopted:current&&step.adopted}));
          if(!current)return;
          if(judged.route==='continue'){
            if(commitBackgroundObservation(store,trigger,judged,{now:at,boundary:currentBoundary,awake:true}))return;
            // The plan, sources or queue changed: re-read the context on the next tick.
            return;
          }
        }
        store.transaction(()=>{
          store.db.prepare("UPDATE events SET status='running',attempts=attempts+1 WHERE id=?").run(row.id);
          store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status) VALUES (?,?,?,?,'running')").run(runId,row.id,version,now);
        });
        if(narrative){
          preparedCharacter=prepareCharacterPrompt(context as CharacterContext);
          if(trigger.kind!=='dream'&&sleepSnapshot(store,this.now(store)).stage==='awake'){
            (context as CharacterContext).understandingReview=buildUnderstandingReview(store,this.now(store),visibleThrough,{evidence:preparedCharacter.evidence});
            preparedCharacter=prepareCharacterPrompt(context as CharacterContext);
          }
          const surface=preparedCharacter.input;
          reflection=store.get<boolean>(`reflection_requires_depth:${trigger.id}`)
            ? {route:'deep',mode:this.reflectionSettings.mode,diagnostics:[],reason:'resume_required_depth'}
            : await fastReflection(reflectionInput(context as CharacterContext,surface),this.jev,this.reflectionSettings,this.judgmentAbort.signal);
          if(this.closed||supersedeStaleTurn())return;
          const extendedContract = ['requires_depth','resume_required_depth','guard:importantUnresolvedConversation'].includes(reflection.reason);
          (context as CharacterContext).reflection={mode:reflection.route,...(extendedContract?{extendedContract:true}:{}),...(reflection.characterHint?{hint:reflection.characterHint}:{})};
          preparedCharacter=prepareCharacterPrompt(context as CharacterContext);
          const prompt=preparedCharacter.prompt,actual=preparedCharacter.input;
          recordMemoryContext(store,runId,actual,prompt,now,{memorySelection:preparedCharacter.memorySelection,cognition:preparedCharacter.cognition,sourceIds:preparedCharacter.sourceIds,intentionIds:preparedCharacter.intentionIds});
          store.db.prepare('UPDATE runs SET decision=? WHERE id=?').run(JSON.stringify({reflection}),runId);
          for(const step of reflection.diagnostics)store.db.prepare('INSERT INTO semantic_calls(id,job_id,task,created_at,step) VALUES (?,?,?,?,?)').run(randomUUID(),runId,'reflection',this.now(store),JSON.stringify(step));
        }
        let callOrdinal=0;
        const invokeCharacter=async()=>{
          const ctx=context as CharacterContext,ordinal=++callOrdinal,started=this.now(store);
          const attempt=prepareCharacterPrompt(ctx),prompt=attempt.prompt;
          recordPreparedWorkingContext(store,ctx,attempt,started);
          preparedCharacter=attempt;
          if(ordinal>1){
            const input=attempt.input;
            store.db.prepare('UPDATE memory_contexts SET input=?,prompt=?,prompt_bytes=?,selection=?,audit=? WHERE run_id=?').run(JSON.stringify(input),prompt,Buffer.byteLength(prompt),JSON.stringify(attempt.memorySelection??{}),JSON.stringify({memorySelection:attempt.memorySelection,cognition:attempt.cognition,sourceIds:attempt.sourceIds,intentionIds:attempt.intentionIds,characterCallOrdinal:ordinal}),runId);
          }
          const characterProvider=this.narrativeProvider(id,store);
          const configured=characterProvider.getCharacterContextConfiguration?.();
          const callConfiguration={version:1,modelId:null,contextWindow:null,maxOutputTokens:null,...configured,sections:attempt.sections};
          store.db.prepare("INSERT INTO character_calls(run_id,ordinal,mode,started_at,status,prompt,configuration) VALUES (?,?,?,?,'running',?,?)").run(runId,ordinal,ctx.reflection?.mode??'deep',started,prompt,callConfiguration?JSON.stringify(callConfiguration):null);
          try{
            const answer=await withForegroundRouteAudit(store,runId,()=>characterProvider.decideCharacter(ctx),ordinal);
            if(!this.closed)store.db.prepare("UPDATE character_calls SET status='completed',finished_at=?,decision=?,usage=? WHERE run_id=? AND ordinal=?").run(this.now(store),JSON.stringify(answer.turn),JSON.stringify(answer.usage??{}),runId,ordinal);
            return answer;
          }catch(error){
            if(!this.closed)store.db.prepare("UPDATE character_calls SET status='failed',finished_at=?,error=?,usage=? WHERE run_id=? AND ordinal=?").run(this.now(store),errorText(error),error instanceof OpenClawError?JSON.stringify(error.usage??{}):null,runId,ordinal);
            throw error;
          }
        };
        let result;
        try{result=narrative?await invokeCharacter():await withForegroundRouteAudit(store,runId,()=>this.provider(id,store).decide(context));}
        catch(error){
          const invalid = error instanceof OpenClawError && (error.code === 'INVALID_OUTPUT' || error.diagnostic?.category === 'output_limit');
          const transient = error instanceof OpenClawError && ['request_timeout','network','provider_unavailable'].includes(error.diagnostic?.category ?? '');
          const shallow = (context as CharacterContext).reflection?.mode === 'shallow';
          if (!narrative || this.closed) throw error;
          // A different reflection depth cannot repair two unavailable routes.
          // Keep the failure and let the durable event backoff own the next try.
          if (!invalid && error instanceof OpenClawError && (error.usage?.routeAttempts?.length ?? 0) > 1) throw error;
          if (invalid || transient) {
            store.set(`character_protocol_repair:${trigger.id}`,true);
            (context as CharacterContext).protocolRecovery = true;
          }
          // The durable event scheduler owns deep retries, including their backoff.
          // A failed shallow pass can still escalate within the current turn.
          if (!shallow) throw error;
          if(supersedeStaleTurn())return;
          store.set(`reflection_requires_depth:${trigger.id}`,true);
          (context as CharacterContext).reflection={mode:'deep'};
          if(reflection){reflection={...reflection,route:'deep',reason:'shallow_generation_failed'};delete reflection.characterHint;}
          store.db.prepare('UPDATE runs SET decision=? WHERE id=?').run(JSON.stringify({reflection}),runId);
          result=await invokeCharacter();
        }
        if(this.closed)return;
        if(supersedeStaleTurn())return;
        if(narrative&&(result as CharacterTurnResult).turn.psychology.deepen){
          validateCharacterTurn((result as CharacterTurnResult).turn,context as CharacterContext);
          const first=result;
          const escalation={reason:first.decision.summary,usage:first.usage,turn:(first as CharacterTurnResult).turn};
          store.set(`reflection_escalation:${runId}`,escalation);
          store.set(`reflection_requires_depth:${trigger.id}`,true);
          (context as CharacterContext).reflection={mode:'deep',extendedContract:true};
          try {
            result=await invokeCharacter();
          } catch (error) {
            if (this.closed || !(error instanceof OpenClawError) || !(error.code === 'INVALID_OUTPUT' || error.diagnostic?.category === 'output_limit')) throw error;
            if(supersedeStaleTurn())return;
            (context as CharacterContext).protocolRecovery=true;
            result=await invokeCharacter();
          }

          if(reflection){reflection={...reflection,route:'deep',reason:'character_requested_depth'};delete reflection.characterHint;}
          if(this.closed||supersedeStaleTurn())return;
        }
        if(narrative){const checked=validateCharacterTurn((result as CharacterTurnResult).turn,context as CharacterContext);const adjustments=[...(result.adjustments??[]),...(checked.adjustments??[])];Object.assign(result,checked,{adjustments});}
        if(narrative)result.usage=characterRunUsage(store,runId);
        completedUsage=result.usage;
        const decision=narrative?result.decision:validateDecisionForContext(result.decision,context);
        store.transaction(()=>{
          if(narrative&&trigger.kind==='tool_result'&&!recallReceiptIsCurrent(store,trigger.body,this.now(store))){
            store.db.prepare("UPDATE events SET status='superseded',error='检索来源在思考期间失效，旧结果仅保留审计' WHERE id=? AND status='running'").run(row.id);
            store.db.prepare("UPDATE runs SET status='stale',finished_at=?,usage=?,error='检索来源在思考期间失效，决定未提交' WHERE id=?").run(this.now(store),JSON.stringify(result.usage??{}),runId);return;
          }
          if(store.state.version!==version||store.config.paused||(cognition&&cognitionRevision(store,this.now(store))!==cognition.revision)||(store.db.prepare('SELECT status FROM events WHERE id=?').get(row.id) as any)?.status!=='running'||(narrative&&(attentionToken(store,this.now(store))!==capturedAttention||(!canAttend(store,this.now(store))&&!(trigger.kind==='dream'&&sleepSnapshot(store,this.now(store)).stage==='rem'))))){
            store.db.prepare("UPDATE events SET status='pending' WHERE id=? AND status='running'").run(row.id);
            store.db.prepare("UPDATE runs SET status='stale',finished_at=?,error='状态版本、认知或休息状态已变化，决定未提交' WHERE id=?").run(this.now(store),runId);
            return;
          }
          const committedAt=this.now(store);
          // Check before affect/evidence binding as well: those may quote a
          // background candidate whose snapshot changed during this inference.
          if(narrative){
            if(knowledgeSignature)try{assertKnowledgeRevisionSignatureCurrent(store,knowledgeSignature,committedAt);}catch(error){throw new SubjectiveContextStaleError(error);}
            assertSubjectiveContextCurrent(store,preparedCharacter!,committedAt,visibleThrough);
            try{validateLocationCommit(store,(result as CharacterTurnResult).turn.psychology,context as CharacterContext,preparedCharacter!,committedAt,visibleThrough);}
            catch(error){throw new SubjectiveContextStaleError(error);}
            if((preparedCharacter!.references.episodes??[]).some(receipt=>!episodeReceiptIsCurrent(store,receipt,committedAt,{currentUserEventId:visibleThrough})))
              throw new SubjectiveContextStaleError(new Error('回想的事情已有新的进展或来源变化，需要重新理解。'));
            const shownReview=preparedCharacter!.sections.filter(section=>section.path==='understandingReview').map(section=>preparedCharacter!.prompt.slice(section.start,section.end)).join('\n');
            const review=fitUnderstandingReview((context as CharacterContext).understandingReview,shownReview);
            if(review)try{assertUnderstandingReviewCurrent(store,review,committedAt,visibleThrough);}catch(error){throw new SubjectiveContextStaleError(error);}
          }
          let reminderOperation;
          if(decision.reminder){
            if(decision.reminder.action==='decline'){
              reminderOperation={kind:'decline',reason:decision.reminder.reason,reminderIds:[]};
              store.db.prepare('INSERT INTO reminder_requests(source_event_id,kind,body) VALUES (?,?,?) ON CONFLICT(source_event_id) DO NOTHING').run(trigger.id,'decline',JSON.stringify(reminderOperation));
            }else{
              if(decision.reminder.action==='schedule'&&reminderRequest?.kind==='schedule'&&reminderRequest.dueAt<=committedAt)
                throw new Error('The requested reminder time passed before this decision could commit; return reminder.action=decline and explain the missed deadline, without promising delivery');
              let cancellationIds:string[]|undefined;
              if(decision.reminder.action==='cancel'&&reminderRequest?.kind==='cancel'){
                cancellationIds=trigger.body.reminderCancellationIds as string[];
                if(reminderRequest.scope==='only'&&cancellationIds.length>1)
                  throw new Error('The original cancellation request was ambiguous; decline and ask which reminder to cancel');
                if(cancellationIds.some(id=>(store.db.prepare('SELECT status FROM reminders WHERE id=?').get(id) as {status:string}|undefined)?.status!=='pending'))
                  throw new Error('A reminder selected for cancellation was delivered or changed while this decision was running; explain its actual status and do not cancel another reminder');
              }
              reminderOperation=applyReminderRequest(store,trigger.id,String(trigger.body.text??''),trigger.createdAt,committedAt,{deliveryText:decision.reminder.deliveryText,expiresAt:decision.reminder.expiresAt,cancellationIds});
              if(!reminderOperation||reminderOperation.kind==='unsupported')throw new Error(`Reminder operation could not commit: ${reminderOperation?.reason??'no precise request'}; explain the limitation instead of promising delivery`);
            }
          }
          const nextState:CharacterState=narrative?evolveNarrativeState(store,state,committedAt):evolveState(state,store.persona,committedAt);nextState.version=version+1;nextState.updatedAt=committedAt;nextState.lastSummary=decision.summary;
          const affect=narrative?(result as CharacterTurnResult).turn.psychology.affect:undefined;
          if(affect){nextState.affect=applyAffectUpdate(nextState.affect??seedAffect(nextState.emotion,store.persona.initialEmotion,committedAt),affect,committedAt,{eventId:trigger.id,...bindAffectSources(store,affect,preparedCharacter!,committedAt,visibleThrough,{runId,dream:trigger.kind==='dream'})});nextState.emotion=affectSummary(nextState.affect,{...store.persona.initialEmotion,energy:nextState.emotion.energy});}
          if(decision.emotionDelta){nextState.emotion.valence=clamp(nextState.emotion.valence+decision.emotionDelta.valence,-1,1);nextState.emotion.arousal=clamp(nextState.emotion.arousal+decision.emotionDelta.arousal);}
          if(decision.relationshipDelta){
            const delta=narrative?claimCharacterLegacyDelta(store,decision.relationshipDelta,preparedCharacter!,runId,trigger.id,committedAt,visibleThrough):decision.relationshipDelta;
            if(delta)for(const key of ['trust','familiarity','affinity'] as const)nextState.relationship[key]=clamp(nextState.relationship[key]+delta[key]);
          }
          for(const goal of decision.goalCreations??[])nextState.goals.push({id:goal.id,title:goal.title,status:'active',origin:'self_generated',reason:goal.reason,
            successCriteria:goal.successCriteria,completionRule:goal.completion,sourceIds:goal.sourceIds,sourceEventId:trigger.id,createdAt:committedAt});
          for(const update of decision.goalUpdates??[]){const goal=nextState.goals.find(g=>g.id===update.id)!;goal.status=update.status;goal.note=update.note;if(update.status==='completed')goal.evidenceEventId=trigger.id;}
          for(const memory of narrative?[]:decision.memories??[]){
            const previous=store.db.prepare('SELECT kind FROM memories WHERE key=?').get(memory.key) as {kind:string}|undefined;
            if(previous&&previous.kind!==memory.kind)throw new Error('记忆键已用于其他类别，不能把事实与印象相互覆盖');
            store.db.prepare(`INSERT INTO memories(id,kind,key,content,confidence,source_event_id,created_at) VALUES (?,?,?,?,?,?,?)
              ON CONFLICT(key) DO UPDATE SET kind=excluded.kind,content=excluded.content,confidence=excluded.confidence,source_event_id=excluded.source_event_id,created_at=excluded.created_at WHERE memories.owner_set=0 AND memories.deleted=0`).run(randomUUID(),memory.kind,memory.key,memory.content,memory.confidence,trigger.id,now);
          }
          const origin=narrative?contactOrigin(store,trigger,(context as CharacterContext).conversation?.episode):trigger.kind==='user_message'?'reply':'initiative';
          const proactive=origin==='initiative';
          if(decision.messages.length){
            decision.messages.forEach((text,index)=>store.db.prepare('INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id,proactive) VALUES (?,?,\'out\',?,?,?,?)').run(runId,index,text,committedAt,trigger.id,proactive?1:0));
            store.set('last_contact_at',committedAt);
            if(proactive)store.set('unanswered_batches',(store.get<number>('unanswered_batches')??0)+1);
          }
          const actionId=decision.action?randomUUID():undefined;
          if(decision.action){
            store.db.prepare('INSERT INTO actions(id,source_event_id,tool,args,created_at) VALUES (?,?,?,?,?)').run(actionId!,trigger.id,decision.action.tool,JSON.stringify(decision.action.args),committedAt);
            // Pin the last actually opened message of THIS turn, not the first
            // event used as its queue identity or any later incoming message.
            if(visibleThrough)store.set(`action_message_boundary:${actionId}`,{sourceEventId:trigger.id,throughEventId:visibleThrough});
          }
          const disposition=decision.messages.length?'stored':'silent';
          const lifeAudit=narrative?{turn:(result as CharacterTurnResult).turn,contextActivation:preparedCharacter?.activation}:commitLifeDecision(store,decision,trigger,committedAt,nextState,disposition);
          store.set('state',nextState);
          if(decision.messages.length&&narrative)store.set('phone_attention_until',committedAt+5*MINUTE);
          if(narrative){
            commitCharacterNovel(store,(result as CharacterTurnResult).turn,trigger,runId,committedAt,reminderOperation,context as CharacterContext);
            commitSubjectiveJudgments(store,(result as CharacterTurnResult).turn,context as CharacterContext,preparedCharacter!,runId,committedAt,visibleThrough);
            const shownReview=preparedCharacter!.sections.filter(section=>section.path==='understandingReview').map(section=>preparedCharacter!.prompt.slice(section.start,section.end)).join('\n');
            const review=fitUnderstandingReview((context as CharacterContext).understandingReview,shownReview);
            commitUnderstandingReview(store,review,(result as CharacterTurnResult).turn.psychology.understandingReview,{runId,eventId:trigger.id,currentUserEventId:visibleThrough},committedAt);
          }
          if(narrative&&preparedCharacter?.activation)store.set('context_activation_committed',preparedCharacter.activation.continuation);
          const conversation=narrative?commitConversation(store,context as CharacterContext,(result as CharacterTurnResult).turn,runId,committedAt,actionId):undefined;
          const rest=narrative?sleepSnapshot(store,committedAt):null;
          store.set('state',nextState);store.set('next_wake_at',rest?.plannedWakeAt!=null&&rest.stage!=='awake'?rest.plannedWakeAt:committedAt+decision.nextWakeMinutes*MINUTE);store.set('last_error',null);
          if(narrative)store.set('next_wake_origin',conversationWakeOrigin(store,runId));
          if(narrative){
            const phoneChoice=(result as CharacterTurnResult).turn.psychology.phoneAttention;
            if(phoneChoice)commitPhoneAttention(store,phoneChoice,committedAt,runId);
            const focused=phoneAttentionContext(store,committedAt);
            if(rest?.stage==='awake'&&focused.mode==='focused'&&focused.until!==undefined)store.set('next_wake_at',Math.min(store.get<number>('next_wake_at')??focused.until,focused.until));
            // Optional history may have been fitted out of the prompt. Only
            // receipts whose full source texts actually survived can be consumed.
            if(buffered){const shown=new Set(preparedCharacter?.sourceIds??[]);
              commitAttentionBuffer(store,{events:buffered.events.filter(event=>event.sourceIds.every(source=>!resolveFullMemoryEvidence(store,source,committedAt,visibleThrough)||shown.has(source))),
                entries:buffered.entries.filter(entry=>shown.has(entry.id)),hasMore:buffered.hasMore},committedAt);}
            commitAttentionPlan(store,rest?.stage==='awake'?(result as CharacterTurnResult).turn.psychology.attentionPlan:null,committedAt,this.activityBoundary(store,committedAt));
            queueAttentionReview(store,committedAt,this.activityBoundary(store,committedAt),rest?.stage==='awake');
          }
          for(const eventId of batchIds){
            store.db.prepare("UPDATE events SET status='done',error=NULL WHERE id=?").run(eventId);
            store.db.prepare('DELETE FROM meta WHERE key=?').run(`reflection_requires_depth:${eventId}`);
            store.db.prepare('UPDATE message_awareness SET processed_event_id=? WHERE event_id=?').run(trigger.id,eventId);
          }
          if(narrative&&decision.memories?.length)ingestMemoryCandidates(store,decision.memories,trigger,committedAt,(result as CharacterTurnResult).memoryTopics);
          store.db.prepare("UPDATE runs SET status='completed',finished_at=?,decision=?,usage=?,error=? WHERE id=?").run(committedAt,JSON.stringify({...decision,contactOrigin:origin,...(reflection?{reflection:{...reflection,characterCalls:callOrdinal}}:{}),messageDisposition:disposition,adjustments:result.adjustments??[],stateBefore,stateAfter:nextState,...lifeAudit,...(conversation?{conversation}:{}),...(reminderOperation?{reminderOperation}:{})}),JSON.stringify(result.usage??{}),null,runId);
        });
        if(narrative)try{syncUnderstandingFiles(store,this.now(store));store.set('understanding_file_error',null);}catch{store.set('understanding_file_error','理解文件待重新生成，已接受的经历仍保存在记录中');}
      } catch(error){
        if(this.closed)return;
        if(supersedeStaleTurn())return;
        if(error instanceof SubjectiveContextStaleError){
          store.transaction(()=>{
            store.db.prepare("UPDATE events SET status='pending',due_at=?,error=NULL,attempts=MAX(0,attempts-1) WHERE id=? AND status='running'").run(this.now(store),row.id);
            store.db.prepare("UPDATE runs SET status='stale',finished_at=?,error=? WHERE id=?").run(this.now(store),error.message,runId);
          });
          return;
        }
        const message=errorText(error),attempt=row.attempts+1;
        store.transaction(()=>{
          const retryAt=this.now(store)+modelRetryDelay(error,attempt,Math.min(60,2**attempt)*MINUTE);
          const waitingForCredits = error instanceof OpenClawError && error.diagnostic?.category === 'insufficient_credits';
          const nextStatus = attempt >= 5 && !waitingForCredits ? 'failed' : 'pending';
          store.db.prepare("UPDATE events SET status=?,due_at=?,error=? WHERE id=? AND status='running'").run(nextStatus,retryAt,message,row.id);
          // Shallow and deep calls can both fail after reaching distinct routes.
          const savedUsage = (narrative ? characterRunUsage(store,runId) : undefined)
            ?? (error instanceof OpenClawError ? error.usage : undefined) ?? completedUsage;
          // A rejected state commit still consumed the successful model call.
          store.db.prepare("UPDATE runs SET status='failed',finished_at=?,error=?,usage=? WHERE id=?").run(this.now(store),message,error instanceof OpenClawError ? JSON.stringify({...savedUsage,...(error.raw?{failure:error.raw}:{})}) : savedUsage ? JSON.stringify(savedUsage) : null,runId);
          store.set('last_error',message);
        });
      }
    } finally {
      this.busy.delete(id);
      if(!this.closed&&!timerStore.config.paused&&narrativeEnabled(timerStore))refreshWorkingContext(timerStore,this.now(timerStore));
    }
  }
  reconcileCognition(store:Store,now:number):void {
    const revision=cognitionRevision(store,now),previous=store.get<string>('cognition_active_revision');
    if(previous===revision)return;
    store.transaction(()=>{
      if(previous){clearConversation(store,now,'核心认知版本已更新，重新建立交流上下文');const state=store.state;state.version++;store.set('state',state);}
      // Old recall remains in the administrator's ledger, never the active context.
      for(const row of store.db.prepare("SELECT id,body FROM events WHERE kind='tool_result' AND status IN ('pending','running','unperceived')").all() as {id:string;body:string}[]){
        const body=JSON.parse(row.body);
        if(isCognitionTool(body.tool)&&body.status==='succeeded'&&body.output?.revision!==revision)
          store.db.prepare("UPDATE events SET status='superseded',error='核心认知已更新，旧检索结果仅保留审计' WHERE id=?").run(row.id);
      }
      store.set('cognition_active_revision',revision);
    });
  }
  async processAction(store: Store, now: number): Promise<void> {
    const row=store.db.prepare("SELECT * FROM actions WHERE status IN ('requested','unknown') AND NOT EXISTS (SELECT 1 FROM events WHERE dedup='tool:'||actions.id) ORDER BY rowid LIMIT 1").get() as any;
    if(!row)return;
    if(narrativeEnabled(store)&&(row.status==='requested'||isContentTool(row.tool)||isMediaTool(row.tool)||isMemoryTool(row.tool)||isInboxTool(row.tool)||isCognitionTool(row.tool)||isUnderstandingTool(row.tool)||isRelationshipTool(row.tool)||isContinuityTool(row.tool))&&!canAttend(store,now))return;
    const key=`tool:${row.id}`;
    if(store.db.prepare('SELECT id FROM events WHERE dedup=?').get(key))return;
    const contextBoundary=()=>JSON.stringify([store.get('context_cutoff')??0,store.get('narrative_context_cutoff')??0,store.get('life_context_cutoff')??-1]);
    const capturedBoundary=contextBoundary();
    const args=JSON.parse(row.args);
    const source=store.db.prepare('SELECT id,kind FROM events WHERE id=?').get(row.source_event_id) as {id:string;kind:string}|undefined;
    let visibleThrough=source?.kind==='user_message'?source.id:undefined;
    const saved=store.get<{sourceEventId:string;throughEventId:string}>(`action_message_boundary:${row.id}`);
    if(visibleThrough&&saved?.sourceEventId===visibleThrough){
      const first=messageAwareness(store,visibleThrough),last=messageAwareness(store,saved.throughEventId);
      // Recheck awareness after restart or reset. The saved endpoint can never
      // expand to a subsequently read batch, even if that newer message is known.
      if(first&&last&&first.readBatchId===last.readBatchId&&last.processedEventId===visibleThrough
        &&messageIsRead(store,visibleThrough,now)&&messageIsRead(store,saved.throughEventId,now))visibleThrough=saved.throughEventId;
    }
    let result;
    if(row.tool==='plan_browsing')result=planBrowsing(store,args,now,row.id);
    else if(isMediaTool(row.tool)&&!channelBinding(store)?.peerId)
      result={status:'failed',output:{error:'此角色没有能够收发私聊图片的 QQ 绑定'}};
    else if(isExtendedMediaTool(row.tool)){
      store.db.prepare("UPDATE actions SET status='running' WHERE id=?").run(row.id);
      result=await executeExtendedMediaTool(store,this.dataRoot,row.tool,args,now,row.id,visibleThrough,{now:()=>this.now(store),recovering:row.status==='unknown'});
    }
    else if(isMediaTool(row.tool))result=executeMediaTool(store,row.tool,args,now,row.id,row.source_event_id,visibleThrough);
    else if(isInboxTool(row.tool))result=executeInboxTool(store,row.tool,args,now,row.id);
    else if(isContinuityTool(row.tool))result=executeContinuityTool(store,row.tool,args,now,visibleThrough);
    else if(isRelationshipTool(row.tool))result=executeRelationshipTool(store,row.tool,args,now,visibleThrough);
    else if(isUnderstandingTool(row.tool))result=executeUnderstandingTool(store,row.tool,args,now,visibleThrough);
    else if(isCognitionTool(row.tool))result=executeCognitionTool(store,row.tool,args,now,visibleThrough);
    else if(isMemoryTool(row.tool))result=executeMemoryTool(store,row.tool,args,now,visibleThrough);
    else if(row.status==='unknown')result=row.tool==='write_note'?reconcileWrite(join(store.dir,'workspace'),args):{status:'unknown',output:{error:'中断后结果不确定，未自动重复操作'}};
    else {
      store.db.prepare("UPDATE actions SET status='running' WHERE id=?").run(row.id);
      result=await executeTool(join(store.dir,'workspace'),store.config,row.id,row.tool,args);
    }
    if(this.closed)return;
    if(row.tool==='browse_topics')result=annotateTopicRevisits(store,result,this.now(store));
    store.transaction(()=>{
      const retired=contextBoundary()!==capturedBoundary||store.get<boolean>(`action_context_retired:${row.id}`)===true;
      store.db.prepare('UPDATE actions SET status=?,result=?,finished_at=? WHERE id=?').run(result.status,JSON.stringify(result.output),this.now(store),row.id);
      if(!retired)recordOnlineBrowse(store,row.tool,result,this.now(store),row.id);
      const input=store.enqueue('tool_result',{actionId:row.id,tool:row.tool,args,status:result.status,output:result.output},key,now);
      if(isExtendedMediaTool(row.tool))bindToolMedia(store,row.id,input.eventId);
      // The newly read inputs get the foreground turn. The tool receipt remains
      // auditable, but must not cause a second reply to the same batch afterwards.
      if(row.tool==='read_messages'&&result.status==='succeeded'&&Array.isArray(result.output?.messages)&&result.output.messages.length)
        store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(input.eventId);
      const perceived=!retired&&(!narrativeEnabled(store)||canAttend(store,this.now(store)));
      if(retired)store.db.prepare("UPDATE events SET status='superseded',error='工具执行期间上下文已重置，结果仅保留审计' WHERE id=?").run(input.eventId);
      else if(!perceived)store.db.prepare("UPDATE events SET status='unperceived' WHERE id=?").run(input.eventId);
      if(narrativeEnabled(store))appendNovel(store,{id:`tool-result:${row.id}`,at:this.now(store),sourceEventId:input.eventId,author:'runtime',kind:'tool_result',text:`${row.tool} 实际执行结果：${result.status}。`,actorId:'character',knownBy:perceived?['character']:[],sourceIds:[row.source_event_id],details:{actionId:row.id,sourceEventId:input.eventId,tool:row.tool,args:boundedEvidence(args,2000),status:result.status,output:boundedEvidence(result.output,isMemoryTool(row.tool)||isCognitionTool(row.tool)||isUnderstandingTool(row.tool)||isRelationshipTool(row.tool)||isContinuityTool(row.tool)?32_000:8000),fullRecord:{actionId:row.id,eventId:input.eventId}}});
    });
  }
  releaseToolReceipts(store:Store,now:number):void {
    const rows=store.db.prepare("SELECT * FROM events WHERE kind='tool_result' AND status='unperceived' ORDER BY created_at,rowid").all() as any[];
    if(!rows.length)return;
    store.transaction(()=>{for(const row of rows){const body=JSON.parse(row.body);
      if(!recallReceiptIsCurrent(store,body,now)){
        store.db.prepare("UPDATE events SET status='superseded',error='检索来源已失效，旧结果仅保留审计' WHERE id=?").run(row.id);continue;
      }
      if(typeof body.actionId==='string'&&store.get<boolean>(`action_context_retired:${body.actionId}`)===true){
        store.db.prepare("UPDATE events SET status='superseded',error='旧上下文工具回执仅保留审计' WHERE id=?").run(row.id);continue;
      }
      store.db.prepare("UPDATE events SET status='pending',due_at=? WHERE id=?").run(now,row.id);
      appendNovel(store,{id:`tool-perceived:${body.actionId}`,at:now,sourceEventId:row.id,author:'runtime',kind:'tool_result',text:`现在查看 ${body.tool} 的执行结果：${body.status}。`,knownBy:['character'],sourceIds:[row.id],details:{...body,originalAt:row.created_at,output:boundedEvidence(body.output,8000),fullRecord:{actionId:body.actionId,eventId:row.id}}});
    }});
  }
  stopJudgments():void {this.judgmentAbort.abort();if(this.jev instanceof JevClient)this.jev.close();}
  close(): void {this.closed=true;this.stopJudgments();for(const store of this.stores.values())store.close();this.stores.clear();}
}
