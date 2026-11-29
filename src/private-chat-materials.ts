import { evidenceTerms } from './memory-evidence.ts';
import type { CharacterContext } from './narrative-types.ts';
import { materialText, requiredContextMaterial } from './context-orchestration.ts';
import { SETTLED_AFFECT_INTENSITY } from './affect.ts';

export type PrivateChatOccasion = 'greeting' | 'reply' | 'initiative';

// Classify only the role's present, visible task. A QQ binding alone doesn't
// turn an observation, alarm, follow-up to a tool, or a dream into a chat.
export function privateChatOccasion(context: CharacterContext): PrivateChatOccasion | undefined {
  if (context.privateChatChannel !== 'qq' || context.reminderRequest || context.narrative.sleeping ||
      (context.narrative.rest && context.narrative.rest.stage !== 'awake')) return;
  const {kind, body} = context.trigger;
  const episode = context.conversation?.episode;
  if (episode?.status === 'wait_event' && episode.waitingFor) return;
  if (kind === 'wake') {
    if (body.attentionReview || body.focusReview || body.browsingReview || body.alarm || body.alarmId ||
        context.pendingActions?.length || context.backgroundPerceptions?.length || context.attentionPlan ||
        context.phoneAttention?.mode === 'focused' ||
        context.conversation?.newerInputCount || episode?.status === 'continue' || episode?.status === 'wait_event') return;
    return body.connectionReview || hasSharingCue(context) ? 'initiative' : undefined;
  }
  if (kind !== 'user_message') return;
  const batch = Array.isArray(body.receivedMessages) ? body.receivedMessages : [];
  if (batch.length > 1 || context.conversation?.newerInputCount || body.platformEvent ||
      (Array.isArray(body.attachments) && body.attachments.length) || (Array.isArray(body.media) && body.media.length)) return 'reply';
  const text = String(batch[0]?.text ?? body.text ?? '').trim();
  const hello = /^(?:(?:hi+|hey+|hello+|hiya)|(?:你好|您好|嗨|哈[啰喽罗]|早上好|早安|早呀|早啊|早|晚上好|晚安)[呀啊哦哇哈喔]?)[\s~～!！。.，,👋]*$/iu;
  // Reading a new message interrupts the previous episode. Its stored draft
  // and waitingFor remain audit facts about that old turn, not pending input
  // from the person who has just greeted the role.
  const activeDraft = episode && ['continue','wait_user','wait_event'].includes(episode.status) &&
    (episode.openPoints?.length || episode.draft);
  return hello.test(text) && !activeDraft ? 'greeting' : 'reply';
}

type Material = Record<string, any>;
const browsing = new Set(['read_bilibili', 'search_bilibili', 'browse_topics', 'fetch_page']);
function hasSharingCue(context: CharacterContext): boolean {
  const known = context.narrative.recentExperience.filter(row =>
    row.knownBy.includes('character') && row.at <= context.now);
  // A dream can be remembered as a dream upon ending that sleep. Its events
  // remain internal even if they match an older browsing topic.
  if (context.trigger.body.restPeriodId && known.some(row => row.kind === 'dream' &&
      context.now - row.at <= 16 * 3_600_000)) return true;
  const recent = known.filter(row => context.now - row.at <= 2 * 3_600_000);
  const sources = recent.filter(row => row.kind === 'perception' && !row.details?.messageAcquisition ||
    row.kind === 'tool_result' && row.details?.status === 'succeeded' && browsing.has(String(row.details.tool)));
  if (!sources.length) return false;
  const own = recent.filter(row => row.kind === 'psychology' && row.author === 'character');
  const wishes = [context.narrative.mind.focus,...context.narrative.mind.intentions,...own.map(row=>row.text)];
  if (wishes.some(text => /(?:想|忍不住|憋不住|值得).{0,12}(?:分享|发给|告诉|聊|说给|讲给)|(?:讲|说)给(?:对方|她|他)听|(?:跟|和|给)(?:对方|她|他).{0,6}(?:说|讲|分享|聊|看看)/u.test(text))) return true;
  // Interest in a specific recently read work plus a personal reaction gives
  // an ordinary wake something to share; a feed receipt alone does not.
  const interest = subjectTerms(context.narrative.mind.focus);
  const reactions = own.map(thought => ({at:thought.at, terms:subjectTerms(thought.text)}));
  return sources.some(row => {
    if (row.details?.tool !== 'read_bilibili') return false;
    const terms = subjectTerms(subjectText(row));
    return related(interest,terms) && reactions.some(thought => thought.at >= row.at && related(thought.terms,terms));
  });
}
function chatEntry(row: Material): boolean {
  return row.kind === 'user_message' || row.kind === 'perception' && row.details?.messageAcquisition === true ||
    row.kind === 'speech' && row.details?.to === 'user' && row.details?.disposition === 'stored';
}
function subjectText(row: Material): string {
  return row.kind === 'tool_result' ? String(row.details?.output?.text ?? '') : materialText(row);
}
function subjectTerms(text: string): Set<string> {
  return new Set(evidenceTerms(text).filter(word => word.length >= 2));
}
function overlap(terms: Set<string>, other: Set<string>): number {
  let common = 0;
  for (const term of terms) if (other.has(term)) common++;
  return common;
}
function related(left: Set<string>, right: Set<string>): boolean {
  return overlap(left, right) >= Math.max(2, Math.ceil(Math.min(left.size, right.size) * .14));
}
function sameSource(a: Material, b: Material): boolean {
  const ids = new Set([a.id, ...(a.sourceIds ?? [])].filter(Boolean));
  return [b.id, ...(b.sourceIds ?? [])].some(id => ids.has(id)) ||
    (!!a.sourceEventId && a.sourceEventId === b.sourceEventId);
}

function initiativeSubject(data: Material, candidates: Material[]): Material | undefined {
  const subjects = candidates.filter(row => ['dream','perception','embodied'].includes(row.kind) ||
    row.kind === 'tool_result' && row.details?.status === 'succeeded' && browsing.has(row.details?.tool));
  const intent = subjectTerms([data.mind?.focus, ...(data.mind?.intentions ?? [])].join(' '));
  const sent = data.recentExperience.filter((row: Material) => row.kind === 'speech' && chatEntry(row))
    .slice(-6).map((row:Material)=>({at:row.at,terms:subjectTerms(row.text)}));
  let chosen: Material | undefined, best = -Infinity;
  for (const row of subjects) {
    const terms = subjectTerms(subjectText(row));
    if (!terms.size) continue;
    const ageHours = Math.max(0, (data.now - row.at) / 3_600_000);
    const freshness = 3 / (1 + ageHours / 3);
    const relevance = Math.min(1, overlap(intent, terms) / Math.max(3, intent.size)) * 4;
    // The newest lived scene or dream can open its own topic. A listing is
    // weaker evidence than a single thing actually read. Prior sharing counts
    // only after that experience and never proves the other person saw it.
    const detail = row.kind === 'dream' && data.trigger.body?.restPeriodId ? 2 :
      row.kind === 'tool_result' && ['search_bilibili','browse_topics'].includes(row.details.tool) ? -2 : 0;
    const shared = sent.some((s:{at:number;terms:Set<string>}) => s.at >= row.at && related(terms,s.terms));
    const score = freshness + relevance + detail - (shared ? 3 : 0);
    if (score > best || score === best && row.at > (chosen?.at ?? 0)) { best = score; chosen = row; }
  }
  return chosen;
}

// Keep a first-person receipt's time, URL, and host address intact. A browsing
// result in the historical timeline can be a multi-page list; use a literal
// attributed passage from it. A current tool result or explicit question still
// receives the ordinary detail path, including the complete source when read.
function browsingPassage(row: Material, query: string): Material {
  if (row.kind !== 'tool_result' || !browsing.has(row.details?.tool)) return row;
  const output = row.details.output, text = output?.text;
  if (typeof text !== 'string' || text.length <= 500) return row;
  const blocks = text.split(/\n\s*\n/u).filter(part => part.trim() && part.length <= 500);
  const terms = subjectTerms(query);
  const passages = blocks.filter(part => !/^(?:http|来源[：:]|抓取时间|这是实际读取的|本次搜索|仅能确认)/u.test(part) &&
    !/^(?:评论[：:]?\s*$|搜索“.*”得到的本页资料[：:]?$)/u.test(part));
  // A single long block without a reliable excerpt boundary is best recalled
  // explicitly. Do not manufacture a shorter first-person account of it.
  const passage = passages.sort((a,b) => overlap(terms,subjectTerms(b))-overlap(terms,subjectTerms(a)))[0];
  return {...row, details:{...row.details, output:{...output,text:passage??'',truncated:true}}};
}

/** Applies before token fitting and evidence registration. Everything omitted
 * stays in the ledger/recall tools; no hidden source can validate a decision. */
export function applyPrivateChatMaterials(data: Material, occasion: PrivateChatOccasion | undefined): void {
  if (occasion !== 'greeting' && occasion !== 'initiative') return;
  if (data.conversation?.episode?.status === 'interrupted') {
    delete data.conversation.episode.waitingFor;
    if (occasion === 'greeting') {
      delete data.conversation.episode.draft;
      delete data.conversation.episode.openPoints;
    }
  }
  const affect = data.state?.affect;
  if (Array.isArray(affect?.episodes)) {
    const currentIds = new Set([data.trigger.id,'event:'+data.trigger.id,...(data.currentSourceAliases??[]).map((row:Material)=>row.id)]);
    affect.episodes = affect.episodes.filter((episode:Material) =>
      !Number.isFinite(episode.intensity) || episode.intensity > SETTLED_AFFECT_INTENSITY || episode.updatedAt === data.now ||
      (episode.sourceIds??[]).some((id:string)=>currentIds.has(id)));
  }
  const required = (row: Material, path = 'recentExperience') =>
    requiredContextMaterial(data,path,row) || path === 'recentExperience' && row.sourceEventId === data.trigger.id;
  const dialogue = data.recentExperience.filter(chatEntry).slice(-8);
  const selected = new Set<Material>(dialogue);
  const check = data.recentExperience.findLast((row: Material) => row.kind === 'tool_result' &&
    row.details?.status === 'succeeded' && ['check_notifications','read_messages'].includes(row.details?.tool));
  if (check && occasion === 'initiative') selected.add(check);
  const optional = data.recentExperience.filter((row:Material)=>!chatEntry(row) && !required(row));
  const subject = occasion === 'initiative' ? initiativeSubject(data,optional) : undefined;
  if (subject) {
    selected.add(subject);
    const terms = subjectTerms(subjectText(subject));
    const response = optional.findLast((row: Material) => row.kind === 'psychology' && row.at >= subject.at &&
      (sameSource(row,subject) || related(terms,subjectTerms(row.text))) && row.text.trim()!==subject.text.trim());
    if (response) selected.add(response);
  }
  const query = [data.mind?.focus,...(data.mind?.intentions??[])].join(' ');
  data.recentExperience = data.recentExperience.filter((row:Material)=>selected.has(row)||required(row))
    .map((row:Material)=>row===subject ? browsingPassage(row,query) : row);
  data.recentMessages = data.recentMessages.slice(-8);
  // If a quiet wake has neither an immediate perception nor a browsing
  // receipt, a remembered episode can supply the topic; do not invent one.
  const fallbackEpisode = !subject && occasion === 'initiative' ? data.episodeMemories?.[0] : undefined;
  const fallbackBrief = !subject && !fallbackEpisode && occasion === 'initiative' ? data.workspaceBriefs?.at(-1) : undefined;
  if (data.workspaceBriefs) data.workspaceBriefs = data.workspaceBriefs.filter((row:Material)=>
    row === fallbackBrief || required(row,'workspaceBriefs'));
  if (data.episodeMemories) data.episodeMemories = fallbackEpisode ? [fallbackEpisode] : [];
  if (occasion==='greeting') {
    // Opportunistic background review remains queued for a later turn.
    delete data.understandingReview;
    delete data.understandingReviewSources;
  }
  const socialMemory=(row:Material)=>row.kind==='user_fact'||row.kind==='impression';
  const pick=(items:Material[])=>items.filter(socialMemory).slice(0,2);
  if(data.memoryContext) {
    data.memoryContext.recent=pick(data.memoryContext.recent??[]);
    data.memoryContext.long=pick(data.memoryContext.long??[]);
    data.memoryContext.index=[];
    data.memoryContext.topics=[];
  }
  if(data.memories)data.memories=pick(data.memories);
}
