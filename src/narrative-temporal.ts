import { narrativeClock, type MindField, type NarrativeTimeContext } from './narrative-time.ts';

export interface NarrativeTemporalIssue {
  code: 'future_factual_time' | 'ungrounded_past_time';
  clock: string;
  localDateTime: string;
  excerpt: string;
}
export interface NarrativeTemporalOptions {
  now: number;
  timezone: string;
  mode?: 'paragraph' | 'continuity' | 'summary';
  kind?: 'world' | 'npc_action' | 'npc_thought';
  sourceTexts?: readonly string[];
  mindConfirmations?: NarrativeTimeContext['mind'];
  /** Historical audits must not infer a missing source from a truncated context. */
  checkRetrospective?: boolean;
}
interface ClockMention { index: number; end: number; raw: string; local: string; precision: 'minute' | 'second'; undatedPast: boolean }
const CN_HOURS: Record<string, number> = { 零:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9, 十:10, 十一:11, 十二:12, 十三:13, 十四:14, 十五:15, 十六:16, 十七:17, 十八:18, 十九:19, 二十:20, 二十一:21, 二十二:22, 二十三:23 };
const hourValue = (value: string) => /^\d+$/.test(value) ? Number(value) : CN_HOURS[value]!;
function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`); value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
function quoteAt(text: string, index: number): {start:number;end:number}|undefined {
  for (const [open, close] of [['“','”'],['「','」'],['『','』'],['"','"']]) {
    const start=text.lastIndexOf(open!,index), end=text.indexOf(close!,index+1);
    if(start<0||end<0)continue;
    if(open===close){if((text.slice(0,index).match(/"/g)?.length??0)%2===0)continue;}
    else if(text.lastIndexOf(close!,index)>start)continue;
    return {start,end};
  }
  return undefined;
}
function dateBefore(text: string, index: number, today: string): string {
  // An explicit date remains the paragraph's anchor until a later date is supplied.
  // Do not reinterpret yesterday's 23:50 as a future clock after midnight.
  const prefix = text.slice(0, index);
  const dates = [...prefix.matchAll(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?:日|号)?|(\d{1,2})月(\d{1,2})(?:日|号)|(?<![\d./])(\d{1,2})\/(\d{1,2})(?![\d/])|前天|昨天|昨日|昨晚|昨夜|昨晨|昨早|今天|今日|今早|今晨|今晚|今夜|明天|明日|明早|明晚|后天|现在|此刻|当前/g)];
  const ownQuote=quoteAt(text,index);
  // A quoted appointment's 明天 is part of the reported message. It cannot
  // advance the date of a following unquoted clock reading / current action.
  const last = dates.filter(match=>{const quoted=quoteAt(text,match.index);return !quoted||quoted.start===ownQuote?.start;}).at(-1);
  if (!last) return today;
  const month = last[2] ?? last[4] ?? last[6], day = last[3] ?? last[5] ?? last[7];
  if (month && day) {
    const year = last[1] ?? today.slice(0, 4);
    const value = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const parsed = new Date(`${value}T12:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : today;
  }
  return shiftDate(today, ({ 前天:-2, 昨天:-1, 昨日:-1, 昨晚:-1, 昨夜:-1, 昨晨:-1, 昨早:-1, 今天:0, 今日:0, 今早:0, 今晨:0, 今晚:0, 今夜:0, 现在:0, 此刻:0, 当前:0, 明天:1, 明日:1, 明早:1, 明晚:1, 后天:2 } as Record<string,number>)[last[0]]!);
}
function clocks(text: string, options: Pick<NarrativeTemporalOptions, 'now' | 'timezone'>): ClockMention[] {
  const today = narrativeClock(options.timezone, options.now).localDate;
  const re = /(?<![\d:：])(?:(凌晨|早上|早晨|清晨|晨间|上午|午前|中午|下午|午后|傍晚|晚上|晚间|夜晚|夜里|夜间)\s*)?(?:([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)(?:\s*[:：]\s*([0-5]\d))?|([零一二两三四五六七八九十]{1,3}|[01]?\d|2[0-3])\s*[点时](?:整|钟|半|\s*[0-5]?\d\s*分)?)/gu;
  const result: ClockMention[] = [];
  for (const match of text.matchAll(re)) {
    // Durations such as 三小时 / 20分钟 do not match the clock shape above.
    let hour = hourValue(match[2] ?? match[5]!);
    if (!Number.isInteger(hour) || hour > 23) continue;
    const surrounding = text.slice(Math.max(0, match.index - 5), match.index);
    const namedPeriod = match[1] ?? surrounding.match(/(凌晨|早上|早晨|清晨|晨间|上午|午前|中午|下午|午后|傍晚|晚上|晚间|夜晚|夜里|夜间|昨晚|昨夜|昨晨|昨早|今早|今晨|今晚|今夜|明早|明晚)\s*$/)?.[1];
    const period = namedPeriod === '午后' ? '下午' : namedPeriod === '午前' ? '上午'
      : namedPeriod === '晨间' ? '早晨' : namedPeriod === '晚间' ? '晚上'
      : namedPeriod && ['夜里','夜间'].includes(namedPeriod) ? (hour <= 5 || hour === 12 ? '凌晨' : '晚上')
      : namedPeriod && /[晚夜]$/.test(namedPeriod) ? '晚上' : namedPeriod && /[晨早]$/.test(namedPeriod) ? '早晨' : namedPeriod;
    // Bare Chinese 一点 / 一时 often means a little / for a moment, and
    // an unqualified 三点 is ambiguous between AM and PM. Leave it to the
    // explicit prompt contract rather than reject ordinary prose by guessing.
    if (!match[2] && !period && hour < 13) continue;
    if (['下午','傍晚','晚上','夜晚'].includes(period ?? '') && hour > 0 && hour < 12) hour += 12;
    if (period === '中午' && hour > 0 && hour <= 3) hour += 12;
    if (period === '凌晨' && hour === 12) hour = 0;
    const minute = match[3] ? Number(match[3]) : match[0].includes('半') ? 30 : Number(match[0].match(/[点时]\s*([0-5]?\d)\s*分/)?.[1] ?? 0);
    const second = Number(match[4] ?? 0);
    const undatedPast = /(?:上次|那天|当时|那晚|那夜|上回|曾在|曾于|先前|此前)(?:的)?(?:大约|约|大概)?\s*[（(]?\s*$/.test(text.slice(0,match.index));
    result.push({ undatedPast, index:match.index, end:match.index + match[0].length, raw:match[0], precision:match[4] ? 'second' : 'minute',
      local:`${dateBefore(text, match.index, today)} ${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}:${String(second).padStart(2,'0')}` });
  }
  return result;
}
function clauseAt(text: string, index: number, end: number): { text: string; prefix: string; suffix: string } {
  const before = text.slice(0, index), after = text.slice(end);
  const start = Math.max(before.lastIndexOf('。'), before.lastIndexOf('；'), before.lastIndexOf(';'), before.lastIndexOf('\n')) + 1;
  const tail = after.search(/[。；;\n]/);
  return { text:text.slice(start, tail < 0 ? text.length : end + tail), prefix:text.slice(start,index), suffix:after.slice(0,tail < 0 ? after.length : tail) };
}
function attributedQuotation(text: string, mention: ClockMention, kind?: NarrativeTemporalOptions['kind']): boolean {
  const pairs: [string,string][] = [['“','”'],['「','」'],['『','』'],['"','"']];
  for (const [open,close] of pairs) {
    const left = text.lastIndexOf(open, mention.index), right = text.indexOf(close, mention.end);
    if (left < 0 || right < 0 || (open !== close && text.lastIndexOf(close, mention.index) > left)) continue;
    if (open === close && (text.slice(0,mention.index).match(/"/g)?.length ?? 0) % 2 === 0) continue;
    const attribution = text.slice(Math.max(0,left-80),left);
    const objectiveReading = /(?:(?:钟面|时钟|挂钟|电子表|手表|腕表|屏幕|显示屏|时间栏|读数|时间数字)[^。；;!?！？]{0,32}(?:显示|读作|写着|写的是|是|为|跳到|跳到了|变成|变为)|(?:数字|读数|时间)(?:显示|是|为|跳到|跳到了))\s*[:：]?\s*$/.test(attribution);
    if (objectiveReading) return false;
    // The narrator schema has already bound an npc_action to a real NPC.
    // Its explicit quotation is reported speech regardless of the author's
    // chosen speaking verb. A claim in that speech does not move scene time.
    // Objective clock/display readings above remain scene assertions.
    if (kind === 'npc_action') return true;
    // Attribution may follow the quote ("…" 他说完又低下头). Keep
    // this local and explicit: bare quoted world prose is still factual prose.
    const following = text.slice(right + close.length, right + close.length + 50);
    if (/^\s*[,，。！？!?]?\s*(?:他|她|店主|老板|那人|这个人|那个人|[\p{Script=Han}]{1,8})(?:说完|说道|说着|说罢|说|问道|问完|问|答道|回答|答完|喊道|喊完|喊|嘀咕|念叨)/u.test(following)) return true;
    if (/(?:说|问|答|喊|嘀咕|念叨|告诉|提醒|写着|标着|公告|告示|营业时间)[^。；;\n]{0,24}[:：]?\s*$/.test(attribution)) return true;
    if (kind === 'npc_thought' && /(?:想|打算|盘算)[^。；;\n]{0,20}$/.test(attribution)) return true;
  }
  return false;
}
function nonFactualTime(text: string, mention: ClockMention, kind?: NarrativeTemporalOptions['kind']): boolean {
  if (attributedQuotation(text,mention,kind)) return true;
  const clause = clauseAt(text,mention.index,mention.end);
  // Restrict modality to this clock's adjacent clause; an earlier appointment
  // cannot license a later factual sentence in the same paragraph.
  const prefix = clause.prefix.split(/[，,]/).at(-1) ?? '';
  const suffix = clause.suffix.split(/[，,]/)[0] ?? '';
  if (/(?:计划|打算|约定|预约|预计|预定|准备|将于|要等|等到|尚未到|还没到|未到|营业时间|开门时间|截止时间|预约时间|约好|定于|拟于|假设|假如|如果|倘若|有望|希望|预期|估计|可能|也许|或许|大概)[^。；;\n]{0,30}$/.test(prefix)) return true;
  if (/^(?:\s*(?:之后|以后|前|后|时))?\s*(?:再|将|会|才能|才会|前往|见面|开门|营业|集合|赴约)/.test(suffix) && /(?:等|到|要|约|计划|打算|准备|预计|明天|明日|后天)/.test(prefix)) return true;
  if (/^(?:\s*(?:以后|之前|之后|前后|左右|前|后|时))?\s*(?:还未发生|尚未发生|是否|会不会|可能|也许|应该|预计|预期|大概|或许|有望|恐怕|估计)/.test(suffix)) return true;
  // Indirect reported opening times / appointments need not use quotation
  // marks: 店主说明明天15:00才开门 records his announcement, not tomorrow
  // already having arrived. Completed future actions are not covered here.
  if (/(?:说明|告知|宣布|通知|提醒|表示|答复|告诉|说|写明|标明|写着)[^。；;\n]{0,60}$/.test(prefix)
    && /^(?:\s*(?:之后|以后|时))?\s*(?:才|会|将|准备|打算|预计|能)?(?:开门|营业|集合|见面|出发|抵达|到货|送到|关门|截止|开业|开场|开始|开会|赴约)/.test(suffix)) return true;
  // Explicit epistemic limits preserve future appointments in continuity.
  if (/(?:约定|预约|安排|计划|截止)/.test(prefix + suffix) && /(?:未到|待定|未知|未确认|尚未|待发生|未发生|不确定)/.test(prefix + suffix)) return true;
  return false;
}

const mindFieldNames: Record<MindField, RegExp> = {
  location: /地点|位置|所在地|定位/,
  focus: /焦点|关注|注意力/,
  intentions: /打算|意图|计划/,
};

/** A last-confirmed field in the projected context dates that observation alone. */
function isMindConfirmation(text: string, mention: ClockMention, options: NarrativeTemporalOptions): boolean {
  const confirmations = options.mindConfirmations;
  if (!confirmations || (options.mode !== 'summary' && options.mode !== 'continuity')) return false;
  const clause = clauseAt(text, mention.index, mention.end);
  const before = clause.prefix.split(/[,，]/).at(-1) ?? '';
  const after = clause.suffix.split(/[,，]/)[0] ?? '';
  const description = before + ' ' + after;
  if (!/(?:最后|上次|上一次|最近一次|此前|历史)[^,，。；;]{0,24}(?:确认|记录|自述|更新|记载)|(?:确认|记录|自述|更新|记载)(?:时间|时刻|于)/.test(description)) return false;
  const precision = mention.precision === 'minute' ? 16 : 19;
  return (Object.keys(mindFieldNames) as MindField[]).some(field => {
    const reference = confirmations[field];
    if (!mindFieldNames[field].test(description) || !reference || reference.status === 'unknown' || reference.originalAt === null || reference.originalAt > options.now) return false;
    const local = narrativeClock(options.timezone, reference.originalAt).localDateTime;
    return local.slice(0,precision) === mention.local.slice(0,precision);
  });
}

/** Conservative guard for explicit narrative clock claims, not a general Chinese
 * temporal parser. Prose is never rewritten: a conflicting current-event claim
 * is rejected so it cannot quietly become a perceptible fact without its time.
 * Quoted speech and plans can mention future times but do not move scene time. */
export function findNarrativeTemporalIssues(text: string, options: NarrativeTemporalOptions): NarrativeTemporalIssue[] {
  const current = narrativeClock(options.timezone, options.now).localDateTime;
  const sourceTimes = new Set((options.sourceTexts ?? []).flatMap(source => clocks(source,options)
    .filter(item => !nonFactualTime(source,item))
    .map(item=>item.local.slice(0,16))));
  const issues: NarrativeTemporalIssue[] = [];
  for (const mention of clocks(text,options)) {
    if (nonFactualTime(text,mention,options.kind)) continue;
    const precision = mention.precision === 'minute' ? 16 : 19;
    const time = mention.local.slice(0,precision), now = current.slice(0,precision);
    // An undated recollection is not evidence that this clock belongs to
    // today. Audit only the directly attached clock, never exempt subsequent
    // facts such as 上次13:00之后直到13:55一直安静 by the earlier cue.
    if (mention.undatedPast && (options.checkRetrospective === false || [...sourceTimes].some(source => source < current.slice(0,16) && source.slice(11) === mention.local.slice(11,16)))) continue;
    const future = !mention.undatedPast && time > now;
    if (!future && isMindConfirmation(text,mention,options)) continue;
    if (!mention.undatedPast && !future && (options.checkRetrospective === false || time === now || sourceTimes.has(mention.local.slice(0,16)))) continue;
    const clause = clauseAt(text,mention.index,mention.end);
    issues.push({code:future ? 'future_factual_time' : 'ungrounded_past_time',clock:mention.raw,localDateTime:mention.local,excerpt:clause.text.slice(0,240)});
  }
  return issues;
}
