import { StudioError } from './character-studio-model.ts';
import type { CognitionScope } from './cognition-types.ts';

/** Authored life facts. Absence means a legacy draft, not an invented history. */
export interface StudioLifeProfile {
  education: { school: string; location: string; period: string; focus: string; status: string; experience: string }[];
  educationNote: string;
  residence: { city: string; district: string; neighborhood: string; arrangement: string; household: string; dailyLife: string };
  occupation: { status: string; organization: string; role: string; location: string; schedule: string; details: string };
  everyday: { routine: string; places: string[]; commute: string; financialSituation: string };
}

const PROFILE_FIELDS = ['education', 'educationNote', 'residence', 'occupation', 'everyday'];
const EDUCATION_FIELDS = ['school', 'location', 'period', 'focus', 'status', 'experience'];
const RESIDENCE_FIELDS = ['city', 'district', 'neighborhood', 'arrangement', 'household', 'dailyLife'];
const OCCUPATION_FIELDS = ['status', 'organization', 'role', 'location', 'schedule', 'details'];
const EVERYDAY_FIELDS = ['routine', 'places', 'commute', 'financialSituation'];
function fieldNames(keys: string[]): string { return keys.slice(0, 5).map(key => /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(key) ? key : '<非标准字段名>').join('、'); }
function object(value: unknown, fields: string[], label: string, generated = false): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new StudioError('invalid_output', `${label}须为完整的资料对象。`);
  const row = value as Record<string, unknown>;
  const missing = fields.filter(key => !Object.hasOwn(row, key) || row[key] === undefined);
  if (missing.length) throw new StudioError('invalid_output', `${label}：缺少必要字段（${fieldNames(missing)}）。`);
  const extra = Object.keys(row).filter(key => !fields.includes(key));
  if (!generated && extra.length) throw new StudioError('invalid_output', `${label}：包含未支持的字段（${fieldNames(extra)}）。`);
  return generated ? Object.fromEntries(fields.map(key => [key, row[key]])) : row;
}
function text(value: unknown, max: number, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new StudioError('invalid_output', `${label}须为${allowEmpty ? '' : '非空且'}不超过 ${max} 字的文字。`);
  return value.trim();
}

export function validateStudioLifeProfile(value: unknown): StudioLifeProfile {
  const row = object(value, PROFILE_FIELDS, '生活档案');
  if (!Array.isArray(row.education) || row.education.length > 6) throw new StudioError('invalid_output', '教育经历须为最多 6 段的列表。');
  const education = row.education.map(value => {
    const item = object(value, EDUCATION_FIELDS, '教育经历');
    return { school: text(item.school, 160, '学校'), location: text(item.location, 200, '学校所在地'), period: text(item.period, 100, '就读时期'), focus: text(item.focus, 200, '学习方向'), status: text(item.status, 100, '就读状态'), experience: text(item.experience, 1500, '教育经历与影响') };
  });
  const educationNote = text(row.educationNote, 1000, '教育说明', education.length > 0);
  const residence = object(row.residence, RESIDENCE_FIELDS, '居住情况');
  const occupation = object(row.occupation, OCCUPATION_FIELDS, '职业或当前身份');
  const everyday = object(row.everyday, EVERYDAY_FIELDS, '日常生活');
  if (!Array.isArray(everyday.places) || !everyday.places.length || everyday.places.length > 10) throw new StudioError('invalid_output', '日常去处须包含 1–10 个具体地方。');
  return {
    education, educationNote,
    residence: { city: text(residence.city, 100, '居住城市'), district: text(residence.district, 100, '居住区域'), neighborhood: text(residence.neighborhood, 200, '街区或社区'), arrangement: text(residence.arrangement, 1000, '住房情况'), household: text(residence.household, 1000, '共同居住的人'), dailyLife: text(residence.dailyLife, 1500, '住处的日常') },
    occupation: { status: text(occupation.status, 100, '工作或学业状态'), organization: text(occupation.organization, 200, '工作或学习单位'), role: text(occupation.role, 200, '职位或当前身份'), location: text(occupation.location, 200, '工作或学习区域'), schedule: text(occupation.schedule, 1000, '工作或学习节奏'), details: text(occupation.details, 1500, '具体工作或学业内容') },
    everyday: { routine: text(everyday.routine, 1500, '日常节奏'), places: everyday.places.map(place => text(place, 300, '常去的地方')), commute: text(everyday.commute, 1000, '通勤方式'), financialSituation: text(everyday.financialSituation, 1000, '经济与生活安排') },
  };
}

/** Generated metadata is discarded, never reinterpreted as authored prose.
 * The caller must bound the original whole bundle before this projection. */
export function normalizeGeneratedStudioLifeProfile(value: unknown): StudioLifeProfile {
  const row = object(value, PROFILE_FIELDS, '生活档案', true);
  if (Array.isArray(row.education)) row.education = row.education.map((item, i) => object(item, EDUCATION_FIELDS, `教育经历[${i}]`, true));
  row.residence = object(row.residence, RESIDENCE_FIELDS, '居住情况', true);
  row.occupation = object(row.occupation, OCCUPATION_FIELDS, '职业或当前身份', true);
  row.everyday = object(row.everyday, EVERYDAY_FIELDS, '日常生活', true);
  return validateStudioLifeProfile(row);
}

/** Short directory cues stay separate from the concrete, recalled-only facts. */
export function studioLifeProfileTopics(profile: StudioLifeProfile): { id: string; title: string; scope: CognitionScope; summary: string; body: string }[] {
  const { education, educationNote, residence: home, occupation: work, everyday } = profile;
  const school = education.map(item => `### 我在${item.school}的经历\n\n学校在${item.location}。我在${item.period}就读，学习方向是${item.focus}，这段学习目前的状态是${item.status}。\n\n${item.experience}`).join('\n\n');
  return [
    { id: 'education', title: '我的求学经历', scope: 'identity', summary: '我读过的学校、学习方向，以及这段经历对我的影响。', body: [school, educationNote].filter(Boolean).join('\n\n') },
    { id: 'residence', title: '我的住处', scope: 'identity', summary: '我生活的城市、街区、住处和一起生活的人。', body: `我现在住在${home.city}的${home.district}，所在的街区或社区是${home.neighborhood}。\n\n### 我的住处\n\n${home.arrangement}\n\n### 和我一起生活的人\n\n${home.household}\n\n### 我在这里的日常\n\n${home.dailyLife}` },
    { id: 'occupation', title: '我的工作与学业', scope: 'identity', summary: '我现在做什么、在哪里做，以及每天的职责和节奏。', body: `我目前的工作或学业状态是${work.status}，具体身份是${work.role}。\n\n工作或学习单位：${work.organization}。\n所在区域：${work.location}。\n\n### 我的工作或学习节奏\n\n${work.schedule}\n\n### 我实际在做的事情\n\n${work.details}` },
    { id: 'everyday', title: '我的日常生活', scope: 'identity', summary: '我的生活节奏、常去的地方、通勤和经济安排。', body: `### 我通常怎样过一天\n\n${everyday.routine}\n\n### 我常去的地方\n\n${everyday.places.map(place => `- ${place}`).join('\n')}\n\n### 我怎样出行\n\n${everyday.commute}\n\n### 我怎样安排生活开销\n\n${everyday.financialSituation}` },
  ];
}

/** Only scene-relevant facts can invalidate a lifestyle image. */
export function studioLifeScene(profile: StudioLifeProfile | undefined): string {
  return JSON.stringify(profile ? { residence: profile.residence, occupation: profile.occupation, everyday: profile.everyday } : null);
}
