import { createHash } from 'node:crypto';
import type { Store } from './store.ts';

export interface ContextBudgetOverrides {
  modelId?:string|null;contextWindow?:number|null;maxOutputTokens?:number|null;
  protocolTokens?:number;incomingReserveTokens?:number;outputReserveTokens?:number;attentionTokens?:number;
}
export interface ContextBudgetSnapshot {
  version:2;configurationId:string;modelId:string|null;windowTokens:number;
  windowSource:'configured'|'adapter_default_unverified';verification:'configured_not_verified';
  protocolTokens:number;outputReserveTokens:number;safetyTokens:number;reservedTokens:number;
  materialCapacityTokens:number;inputCapacityTokens:number;attentionTokens:number;
  tokenEstimateBasis:'cjk-character-utf8-v1';estimated:true;capturedAt?:number;
}
const integer=(value:unknown,min:number,max:number):number|undefined=>{
  const number=typeof value==='string'&&/^\d+$/.test(value.trim())?Number(value):value;
  return Number.isSafeInteger(number)&&Number(number)>=min&&Number(number)<=max?Number(number):undefined;
};
function configuredInteger(value:unknown,label:string,min:number,max:number):number|undefined {
  if(value===undefined||value===null||typeof value==='string'&&!value.trim())return;
  const parsed=integer(value,min,max);
  if(parsed===undefined)throw new Error(`${label} must be an integer between ${min} and ${max}`);
  return parsed;
}
/** An explicit estimate, not a model tokenizer or a provider usage receipt. */
export function estimateContextTokens(text:string):number {
  let units=0;
  for(const character of text)units+=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(character)?1:Buffer.byteLength(character)/4;
  return Math.ceil(units);
}
export function resolveContextBudget(overrides:ContextBudgetOverrides={},env:NodeJS.ProcessEnv=process.env,profile?:{attentionTokens?:number}):ContextBudgetSnapshot {
  const configured=configuredInteger(overrides.contextWindow??env.SSAI_MODEL_CONTEXT_WINDOW,'Model context window',4096,16_000_000),windowTokens=configured??32768;
  const outputReserveTokens=configuredInteger(overrides.outputReserveTokens??overrides.maxOutputTokens??env.SSAI_MODEL_MAX_OUTPUT_TOKENS,'Output token reserve',1,windowTokens-1)??Math.min(8192,Math.floor(windowTokens/4));
  const protocolTokens=configuredInteger(overrides.protocolTokens,'Protocol token reserve',0,windowTokens)??Math.min(4096,Math.floor(windowTokens*.12));
  const safetyTokens=configuredInteger(overrides.incomingReserveTokens,'Incoming token reserve',0,windowTokens)??Math.min(32768,Math.max(512,Math.ceil(windowTokens*.05)));
  const reservedTokens=protocolTokens+outputReserveTokens+safetyTokens;
  if(reservedTokens>=windowTokens)throw new Error('Context reserves leave no room for character material');
  const materialCapacityTokens=windowTokens-reservedTokens;
  const requested=configuredInteger(overrides.attentionTokens??profile?.attentionTokens??env.SSAI_ATTENTION_TOKENS,'Attention token allowance',256,16_000_000)??16000;
  const value={version:2 as const,modelId:overrides.modelId?.trim()||env.SSAI_MODEL_ID?.trim()||env.SSAI_OPENCLAW_MODEL?.trim()||null,windowTokens,
    windowSource:configured?'configured' as const:'adapter_default_unverified' as const,verification:'configured_not_verified' as const,
    protocolTokens,outputReserveTokens,safetyTokens,reservedTokens,materialCapacityTokens,inputCapacityTokens:windowTokens-outputReserveTokens-safetyTokens,
    attentionTokens:Math.min(requested,materialCapacityTokens),tokenEstimateBasis:'cjk-character-utf8-v1' as const,estimated:true as const};
  return Object.freeze({...value,configurationId:createHash('sha256').update(JSON.stringify(value)).digest('hex')});
}
export function initializeContextBudgetStorage(store:Store):void {
  store.db.exec('CREATE TABLE IF NOT EXISTS working_memory_budget_snapshots (id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,body TEXT NOT NULL)');
}
export function currentContextBudget(store:Store,overrides:ContextBudgetOverrides={}):ContextBudgetSnapshot {
  const configured=store.get<ContextBudgetOverrides>('working_memory_budget_config')??{};
  return resolveContextBudget({...configured,...overrides},process.env,store.persona?.cognitiveProfile);
}
/** Administration reads the last runtime snapshot; it never changes its configuration. */
export function contextBudget(store:Store,overrides?:ContextBudgetOverrides):ContextBudgetSnapshot {
  if(overrides&&Object.keys(overrides).length)return currentContextBudget(store,overrides);
  const persisted=store.get<ContextBudgetSnapshot>('working_memory_budget_snapshot');
  return persisted?Object.freeze({...persisted}):currentContextBudget(store);
}
/** Called by runtime assembly, never by GET endpoints. Existing snapshots are immutable. */
export function snapshotWorkingMemoryBudget(store:Store,now:number,overrides:ContextBudgetOverrides={}):ContextBudgetSnapshot {
  const next=currentContextBudget(store,overrides),previous=store.get<ContextBudgetSnapshot>('working_memory_budget_snapshot');
  if(previous?.configurationId===next.configurationId)return Object.freeze({...previous});
  const snapshot=Object.freeze({...next,capturedAt:now});
  store.db.prepare('INSERT OR IGNORE INTO working_memory_budget_snapshots(id,created_at,body) VALUES (?,?,?)').run(snapshot.configurationId,now,JSON.stringify(snapshot));
  store.set('working_memory_budget_snapshot',snapshot);return snapshot;
}
