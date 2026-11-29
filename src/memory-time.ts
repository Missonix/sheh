import type { MemoryConsolidationContext, MemoryEvidence, MemoryItem, MemoryTimeProjection } from './memory-types.ts';

const SIMPLE = /(?<!大)(?:今天早上|今天上午|今天下午|今天晚上|明天早上|明天上午|明天下午|明天晚上|昨天早上|昨天晚上|后天早上|今早|今晚|今夜|明早|明晚|昨晚|昨夜|前天|昨天|今天|明天|后天)/g;
const UNCERTAIN = /大后天|大前天|本周末|下周末|下个星期|下周|本周|下个月|过几天|等会儿|一会儿|待会儿|刚才|最近|方才|刚刚|稍后|半夜|夜里|凌晨/g;
const PRESENT = /现在|这会儿|此刻|当下/;
const REPORTED_TIME = /(?:当时|那天|上次|曾经|前几天|之前|原话|说过|回忆|转述|提到过)[^。！？\n]{0,40}(?:今天|明天|昨天|前天|后天|今早|今晚|明早|明晚|昨晚)/;
const DATE = /\b(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/g;
const PROJECTION_NOTE = /〔(?:原话“[^”]+”，来源 \d{4}-\d{2}-\d{2}|历史相对日期，具体所指待核验，不按现在起算|历史描述，具体所指时间待核验；见原始来源时间)〕/g;

export function localMemoryTime(at: number, timezone = 'UTC'): string {
  return new Date(at).toLocaleString('sv-SE', { timeZone: timezone, hour12: false });
}
function dateAt(at: number, zone: string): string { return localMemoryTime(at, zone).slice(0, 10); }
function relative(phrase: string): { days: number; period: string } {
  const days = /前天/.test(phrase) ? -2 : /昨/.test(phrase) ? -1 : /后天/.test(phrase) ? 2 : /明/.test(phrase) ? 1 : 0;
  const period = /早/.test(phrase) ? '早上' : /上午/.test(phrase) ? '上午' : /下午/.test(phrase) ? '下午' : /晚|夜/.test(phrase) ? '晚上' : '';
  return { days, period };
}
function addDays(date: string, days: number): string { return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10); }
function validDate(year: string, month: string, day: string): string | undefined {
  const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const parsed = Date.parse(`${date}T12:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(date) ? date : undefined;
}
function equivalentPhrase(text: string, phrase: string): boolean {
  const wanted = relative(phrase);
  return [...text.matchAll(SIMPLE)].some(match => {
    const found = relative(match[0]);
    return wanted.days === found.days && (!wanted.period || !found.period || wanted.period === found.period);
  });
}

/**
 * Project time against original sources, not the time a summary was written.
 * Only calendar-day phrases are resolved. This is deliberately not an NLP
 * planner: multiple possible anchors and imprecise phrases stay unverified.
 */
export function projectMemoryTime(memory: MemoryItem, sources: MemoryEvidence[], now: number, timezone = 'UTC'): MemoryItem {
  // Fragments of one source may contain the qualifier for a phrase in another
  // fragment. Keep all observed spans rather than letting the last one win.
  const evidence = sources;
  const sourceDates = [...new Set(evidence.map(source => dateAt(source.at, timezone)))].sort();
  const sourceTimes = [...new Set(evidence.map(source => localMemoryTime(source.at, timezone)))].sort();
  // Explicit owner text has no evidence row; its original entry time is the
  // only authorized anchor. A normal source-less memory is not guessed.
  if (!sourceDates.length && memory.ownerSet) { sourceDates.push(dateAt(memory.occurredAt, timezone)); sourceTimes.push(localMemoryTime(memory.occurredAt, timezone)); }
  const references: MemoryTimeProjection['references'] = [];
  const rendered = new Map<string, string>();
  // A model may quote an earlier rendered memory into a new candidate. Keep
  // existing annotations intact rather than recursively expanding their words.
  const allText = [memory.content, memory.topic ?? '', memory.recallCue ?? '', memory.reason].join('\n').replace(PROJECTION_NOTE, '');
  // "现在住上海" can be an explicitly corrected durable fact. A temporary
  // experience/state such as "现在很困" cannot become today's body state merely
  // because its summary was loaded again.
  const transient = memory.retention !== 'stable' || memory.kind === 'experience' || /睡|困|醒|休息|补觉|眯|床上|疲惫|眼皮/.test(allText);
  const uncertain = new RegExp(`${UNCERTAIN.source}${transient ? `|${PRESENT.source}` : ''}`, 'g');
  for (const phrase of new Set([...allText.matchAll(SIMPLE)].map(match => match[0]))) {
    const matching = evidence.filter(source => equivalentPhrase(source.text, phrase));
    const anchors = [...new Set((matching.length ? matching.map(source => dateAt(source.at, timezone)) : sourceDates))].sort();
    const reported = (matching.length ? matching : evidence).some(source => REPORTED_TIME.test(source.text));
    if (anchors.length === 1 && !reported) {
      const { days, period } = relative(phrase), date = addDays(anchors[0], days);
      references.push({ phrase, date, sourceDates: anchors });
      rendered.set(phrase, `${date}${period}〔原话“${phrase}”，来源 ${anchors[0]}〕`);
    } else {
      references.push({ phrase, sourceDates: anchors });
      rendered.set(phrase, `${phrase}〔历史相对日期，具体所指待核验，不按现在起算〕`);
    }
  }
  for (const match of allText.matchAll(DATE)) {
    const date = validDate(match[1], match[2], match[3]);
    if (date && !references.some(reference => reference.date === date)) references.push({ phrase: match[0], date, sourceDates: [] });
  }
  for (const vague of new Set([...allText.matchAll(uncertain)].map(match => match[0]))) {
    references.push({ phrase: vague, sourceDates });
    rendered.set(vague, `${vague}〔历史描述，具体所指时间待核验；见原始来源时间〕`);
  }
  const unresolved = references.some(reference => !reference.date);
  // Recall cues and reasons are navigation/explanation, not the appointment.
  const contentReferences = references.filter(reference => memory.content.includes(reference.phrase));
  const dates = contentReferences.flatMap(reference => reference.date ? [reference.date] : []);
  // Do not invent a clock time for "morning" or interpret a past deadline as
  // completion. A calendar date is definitely past only on the next local day.
  const past = memory.retention === 'ongoing' && (memory.validUntil !== null && memory.validUntil <= now || !contentReferences.some(reference => !reference.date) && dates.length > 0 && dates.every(date => date < dateAt(now, timezone)));
  const status = past ? 'past_due_unknown' : unresolved || !sourceDates.length ? 'needs_verification' : 'anchored';
  const note = past ? '原约定/事项所指日期已过，结果未知；不能当作今天的待办，也不能推定完成或失败。'
    : status === 'needs_verification' ? '相对时间或来源时间无法唯一确定，需回看原文核验；不得按整理时间或当前时间重新起算。'
    : '日期按原始来源解释；organizedAt 仅是记忆整理时间，不表示事件重新发生或约定延续。';
  // One pass prevents a vague phrase from being replaced inside the annotation
  // inserted for another phrase (for example the word “现在” in a warning).
  const expressions = `${SIMPLE.source}|${uncertain.source}`;
  const render = (value: string): string => value.replace(new RegExp(`(?:(?:${expressions}))?${PROJECTION_NOTE.source}|${expressions}`, 'g'), phrase => phrase.includes('〔') ? phrase : rendered.get(phrase) ?? phrase);
  // Topic remains a stable navigation key (the lookup API accepts its original
  // value); temporal metadata and the rendered recall cue qualify its meaning.
  return { ...memory, content: render(memory.content), reason: render(memory.reason),
    ...(memory.recallCue ? { recallCue: render(memory.recallCue) } : {}),
    temporal: { timezone, sourceDates, sourceTimes, organizedAt: localMemoryTime(memory.updatedAt, timezone), status, references: references.slice(0, 16), note } };
}

/** Compact, readable source dates shared by consolidation and independent review. */
export function memoryTimeReference(context: MemoryConsolidationContext): { timezone: string; now: string; sourceTimes: Record<string, string> } {
  const timezone = context.persona.timezone ?? 'UTC';
  return { timezone, now: localMemoryTime(context.now, timezone), sourceTimes: Object.fromEntries([...context.evidence, ...(context.sourceEvidence ?? [])].map(source => [source.id, localMemoryTime(source.at, timezone)])) };
}

/** Read-only calendar help beside an original utterance, never a rewrite of it.
 * Summaries/quoted reports need their own sources and must not use their write time. */
export function originalUtteranceDateNote(text:string,originalLocalTime:string|undefined,currentDate:string|undefined):string|undefined {
  const originalDate=originalLocalTime?.slice(0,10);
  if(!originalDate||!/^\d{4}-\d\d-\d\d$/.test(originalDate)||!currentDate||originalDate===currentDate)return;
  const phrases=[...new Set([...text.matchAll(SIMPLE)].map(match=>match[0]))];if(!phrases.length)return;
  if(REPORTED_TIME.test(text))return '这段原话转述了更早的相对日期，具体日期仍需核对，不能按现在顺延。';
  const dates=phrases.slice(0,4).map(phrase=>{const {days,period}=relative(phrase),date=addDays(originalDate,days);return `“${phrase}”指${date}${period}${date===currentDate?'（按此刻日期是今天）':''}`;});
  return `按原话发生日期核对：${dates.join('；')}。沿用这个日期，不按现在顺延；原有打算不证明已完成或对方同意。`;
}
