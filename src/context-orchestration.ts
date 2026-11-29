import { createHash } from 'node:crypto';
import { planContextActivation, type ContextActivationPlan } from './context-activation.ts';
import { estimateContextTokens } from './context-budget.ts';

type Data = Record<string, any>;
export interface ContextMaterialGroup { path:string; items:any[]; minimum?:number; background?:boolean }
export interface ContextMaterialPlan {
  plan:ContextActivationPlan;
  materials:Array<{id:string;path:string;value:any;protected:boolean;required:boolean}>;
}
const proseKeys=new Set(['text','content','summary','body','title','subject','aspect','conclusion','view','reason','expectation','focus','openPoints','currentChoice','nextCondition','lastOutcome','practice','candidate','condition','manner','cause','feeling','label','description','name','intentions','limits','fact','steps','passage','details','output','entries']);
/** Ranking sees meaning, never source addresses, versions, accounting or keys. */
export function materialText(value:unknown):string {
  if(typeof value==='string')return value;
  if(Array.isArray(value))return value.map(materialText).filter(Boolean).join('\n');
  if(!value||typeof value!=='object')return '';
  return Object.entries(value).filter(([key])=>proseKeys.has(key)).map(([,item])=>materialText(item)).filter(Boolean).join('\n');
}
export function contextAnchors(data:Data){
  const trigger=data.trigger??{},body=trigger.body??{};
  const currentInput=trigger.kind==='user_message'?materialText(body.receivedMessages?.length?body.receivedMessages:body.text):
    trigger.kind==='observation'?materialText(body.observations):trigger.kind==='tool_result'?materialText(body.output):'';
  return {currentInput,currentProblem:materialText([data.conversation?.episode?.openPoints,data.cognitiveWorkspace?.current]),
    intentions:[...((data.mind?.intentions??[]) as string[]),String(data.mind?.focus??''),String(data.connection?.wish??''),...(data.connection?.wantToKnow??[]),...(data.connection?.wantToShare??[])],situation:String(data.mind?.location??'')};
}
export function optionalContextGroups(data:Data,protectedActors=0):ContextMaterialGroup[]{
  const out:ContextMaterialGroup[]=[];
  const add=(path:string,background=false,minimum=0)=>{let value:any=data;for(const key of path.split('.'))value=value?.[key];if(Array.isArray(value)&&value.length)out.push({path,items:value,background,minimum});};
  for(const key of ['recentExperience','recentMessages','workspaceBriefs','memories','episodeMemories'])add(key);
  add('cast',true,protectedActors);
  for(const key of ['index','topics','recent','long'])add(`memoryContext.${key}`,['index','topics'].includes(key));
  for(const key of ['directory','relevant'])add(`cognition.${key}`,key==='directory');
  add('state.affect.episodes',true,1);
  for(const key of ['relationships.entries','commonGround.entries','behaviorContinuity.adoptedPractices','understandings.subjects'])add(key,true);
  for(const key of ['experienceThreads.entries','behaviorContinuity.practiceCandidates','understandingReview.experiences','intentionContext.selfPlans','intentionContext.unverifiedCommitments','intentionContext.closedIntentions','cognitiveWorkspace.parked'])add(key);
  return out;
}
export function requiredContextMaterial(data:Data,path:string,value:any):boolean{
  if(!['recentExperience','workspaceBriefs'].includes(path))return false;
  const ids=new Set<string>(data.requiredContextSources??[]);
  return [value.id,...(value.sourceIds??[]),value.sourceEventId?`event:${value.sourceEventId}`:null].some(id=>typeof id==='string'&&ids.has(id));
}
export function planCharacterMaterials(data:Data,groups:ContextMaterialGroup[],options:{now:number;attentionTokens:number;hardInputTokens:number;fixedTokens:number;previous?:Parameters<typeof planContextActivation>[0]['previous'];describe?:(path:string,index:number)=>string;anchors?:Parameters<typeof planContextActivation>[0]['anchors']}):ContextMaterialPlan{
  const occurrences=new Map<string,number>();
  const materials=groups.flatMap(group=>group.items.map((value,index)=>{
    // Scope by source identity when available. Equal words spoken twice remain
    // distinct; only the presentation order is irrelevant to persisted focus.
    const identity=value.id??value.key??value.seq??[value.sourceIds??[],value.subject??'',value.aspect??'',value.at??value.createdAt??value.fromAt??0,materialText(value)];
    const base=`${group.path}:${createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0,24)}`;
    const occurrence=occurrences.get(base)??0;occurrences.set(base,occurrence+1);
    const id=occurrence?`${base}:${occurrence}`:base;
    return {id,path:group.path,value,protected:index<(group.minimum??0),required:requiredContextMaterial(data,group.path,value)};
  }));
  const plan=planContextActivation({now:options.now,anchors:options.anchors??contextAnchors(data),previous:options.previous,
    attentionTokens:options.attentionTokens,hardInputTokens:options.hardInputTokens,fixedTokens:options.fixedTokens,
    candidates:materials.filter(item=>!item.protected).map(item=>{
      const group=groups.find(group=>group.path===item.path)!;
      const text=options.describe?options.describe(item.path,group.items.indexOf(item.value)):materialText(item.value)||String(item.value.title??'');
      const at=Number(item.value.at??item.value.occurredAt??item.value.throughAt??item.value.createdAt??0);
      return {id:item.id,text,tokens:estimateContextTokens(text)+24,placement:group.background?'background' as const:'focus' as const,
        at:Number.isFinite(at)?at:0,version:createHash('sha256').update(JSON.stringify(item.value)).digest('hex'),
        required:item.required,
        current:item.path==='recentExperience'&&item.value.sourceEventId===data.trigger?.id,
      };
    })});
  return {plan,materials};
}
/** Remove whole records only. Dormancy never changes stored evidence. */
export function applyMaterialPlan(groups:ContextMaterialGroup[],selection:ContextMaterialPlan):void{
  const selected=new Set([...selection.plan.background,...selection.plan.focus]);
  for(const group of groups){const values=selection.materials.filter(item=>item.path===group.path&&(item.protected||selected.has(item.id))).map(item=>item.value);group.items.splice(0,group.items.length,...values);}
}
