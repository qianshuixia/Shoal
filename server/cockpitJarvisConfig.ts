import type { JarvisAlertCategory, JarvisAlertSeverity } from '../shared/protocol.ts';

// Optional `jarvis` section of <stateDir>/cockpit.json. Everything that names a concrete data source, plugin, playbook,
// prompt or learning file lives there, on the user's machine; the code only ships neutral defaults.

export interface JarvisPluginLink {
  pluginId?: string;
  pluginRoute?: string;
  pluginLabel?: string;
}

/** One kind of item within a source; the first matching rule decides the route, playbook and label. */
export interface JarvisSourceRule {
  category?: JarvisAlertCategory;
  pattern?: RegExp;
  pluginRoute?: string;
  playbookId?: string;
  launchLabel?: string;
  useReviewProject: boolean; // items without their own project belong to `review.project`
}

export interface JarvisSourceConfig extends JarvisPluginLink {
  id: string;
  sourceIds: string[]; // connector ids, a trailing * matches a prefix
  cardIds: string[]; // card ids, same syntax
  quiet: boolean; // never becomes a decision or a badge, not even when the connector is degraded
  category?: JarvisAlertCategory;
  pattern?: RegExp; // tested against "<badge> <title>"
  tones: string[];
  badges: string[];
  cardSeverities: string[];
  urgentBadges: string[];
  urgentFromCard: boolean;
  playbookId?: string;
  useSuggestedPlaybook: boolean;
  launchLabel?: string;
  rules: JarvisSourceRule[];
}

export interface JarvisDailyConfig {
  playbookId: string;
  label: string;
  intro: string;
  rules: string;
}

export interface JarvisReviewConfig extends JarvisPluginLink {
  label: string;
  project?: string; // project path or name
  playbookId?: string;
  playbookParams?: Record<string, unknown>;
  idleSummary: string;
}

export interface JarvisStudyConfig {
  id: string;
  label: string;
  file: string;
  format: 'items' | 'courses';
  titles: Record<string, string>;
  fallbackTitle?: string;
  fallbackSubtitle?: string;
  project?: string;
  pluginId?: string;
  pluginRoute?: string;
  actionLabel?: string;
  prompt?: string; // {{title}} and {{subtitle}} are filled in
}

export interface JarvisConfig {
  daily: JarvisDailyConfig;
  siteProbe: JarvisPluginLink;
  sources: JarvisSourceConfig[];
  review?: JarvisReviewConfig;
  study: JarvisStudyConfig[];
}

export const DEFAULT_JARVIS_CONFIG: JarvisConfig = {
  daily: {
    playbookId: 'launch-daily-cli',
    label: '每日任务',
    intro: '开始今天的每日任务：读取并严格执行本项目技能 .agent/skills/daily-checklist/SKILL.md。',
    rules: '硬红线：探针全绿时不做多余改动；默认不 commit/push/deploy，不对外发布。',
  },
  siteProbe: {},
  sources: [],
  study: [],
};

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const CATEGORIES = new Set<JarvisAlertCategory>([
  'approval', 'exception', 'review_due', 'experiment_ready', 'backlink_anomaly', 'site_probe', 'creator_due', 'radar',
]);
const MAX_SOURCES = 32;
const MAX_RULES = 12;
const MAX_STUDY = 8;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 200): string | undefined =>
  typeof v === 'string' && v.trim() ? [...v.trim()].slice(0, max).join('') : undefined;
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map(x => x.trim()).slice(0, 32) : [];
const idOf = (v: unknown): string | undefined => {
  const s = str(v, 80);
  return s && ID_RE.test(s) ? s : undefined;
};
const categoryOf = (v: unknown): JarvisAlertCategory | undefined =>
  CATEGORIES.has(v as JarvisAlertCategory) ? (v as JarvisAlertCategory) : undefined;

function patternOf(v: unknown, where: string, warnings: string[]): RegExp | undefined {
  const s = str(v, 400);
  if (!s) return undefined;
  try {
    return new RegExp(s);
  } catch (e) {
    warnings.push(`${where} 的 pattern 不是合法正则，已忽略：${(e as Error).message}`);
    return undefined;
  }
}

function pluginLinkOf(o: Obj): JarvisPluginLink {
  const pluginId = idOf(o.pluginId);
  const pluginRoute = str(o.pluginRoute);
  const pluginLabel = str(o.pluginLabel, 40);
  return {
    ...(pluginId ? { pluginId } : {}),
    ...(pluginRoute ? { pluginRoute } : {}),
    ...(pluginLabel ? { pluginLabel } : {}),
  };
}

function parseSource(o: Obj, warnings: string[]): JarvisSourceConfig | null {
  const id = idOf(o.id);
  const sourceIds = strList(o.sourceIds).map(s => s.toLowerCase());
  const cardIds = strList(o.cardIds).map(s => s.toLowerCase());
  if (!id || id === 'site-probe' || id === 'cockpit' || (sourceIds.length === 0 && cardIds.length === 0)) {
    warnings.push(`跳过无效的 jarvis.sources 条目：${id ?? '(empty)'}（需要 id，以及 sourceIds 或 cardIds）`);
    return null;
  }
  const where = `jarvis.sources.${id}`;
  const category = categoryOf(o.category);
  const pattern = patternOf(o.pattern, where, warnings);
  const playbookId = idOf(o.playbookId);
  const launchLabel = str(o.launchLabel, 24);
  const rules: JarvisSourceRule[] = [];
  for (const r of Array.isArray(o.rules) ? o.rules.slice(0, MAX_RULES) : []) {
    if (!isObj(r)) continue;
    const rc = categoryOf(r.category);
    const rp = patternOf(r.pattern, `${where}.rules`, warnings);
    if (!rc && !rp) continue;
    const route = str(r.pluginRoute);
    const pb = idOf(r.playbookId);
    const label = str(r.launchLabel, 24);
    rules.push({
      ...(rc ? { category: rc } : {}),
      ...(rp ? { pattern: rp } : {}),
      ...(route ? { pluginRoute: route } : {}),
      ...(pb ? { playbookId: pb } : {}),
      ...(label ? { launchLabel: label } : {}),
      useReviewProject: r.useReviewProject === true,
    });
  }
  return {
    id,
    sourceIds,
    cardIds,
    quiet: o.quiet === true,
    ...(category ? { category } : {}),
    ...(pattern ? { pattern } : {}),
    tones: Array.isArray(o.tones) ? strList(o.tones) : ['danger', 'warn'],
    badges: strList(o.badges),
    cardSeverities: Array.isArray(o.cardSeverities) ? strList(o.cardSeverities) : ['urgent'],
    urgentBadges: strList(o.urgentBadges),
    urgentFromCard: o.urgentFromCard !== false,
    ...(playbookId ? { playbookId } : {}),
    useSuggestedPlaybook: o.useSuggestedPlaybook === true,
    ...(launchLabel ? { launchLabel } : {}),
    rules,
    ...pluginLinkOf(o),
  };
}

function parseStudy(o: Obj, warnings: string[]): JarvisStudyConfig | null {
  const id = idOf(o.id);
  const file = str(o.file, 1000);
  if (!id || !file) {
    warnings.push(`跳过无效的 jarvis.study 条目：${id ?? '(empty)'}（需要 id 和 file）`);
    return null;
  }
  const titles: Record<string, string> = {};
  if (isObj(o.titles)) {
    for (const [k, v] of Object.entries(o.titles)) {
      const t = str(v, 120);
      if (t) titles[k] = t;
    }
  }
  const link = pluginLinkOf(o);
  const opt = {
    fallbackTitle: str(o.fallbackTitle, 120),
    fallbackSubtitle: str(o.fallbackSubtitle, 120),
    project: str(o.project, 1000),
    actionLabel: str(o.actionLabel, 24),
    prompt: str(o.prompt, 2000),
  };
  return {
    id,
    label: str(o.label, 24) ?? id,
    file,
    format: o.format === 'courses' ? 'courses' : 'items',
    titles,
    ...(opt.fallbackTitle ? { fallbackTitle: opt.fallbackTitle } : {}),
    ...(opt.fallbackSubtitle ? { fallbackSubtitle: opt.fallbackSubtitle } : {}),
    ...(opt.project ? { project: opt.project } : {}),
    ...(opt.actionLabel ? { actionLabel: opt.actionLabel } : {}),
    ...(opt.prompt ? { prompt: opt.prompt } : {}),
    ...(link.pluginId ? { pluginId: link.pluginId } : {}),
    ...(link.pluginRoute ? { pluginRoute: link.pluginRoute } : {}),
  };
}

export function parseJarvisConfig(raw: unknown, warnings: string[]): JarvisConfig {
  if (raw === undefined || raw === null) return DEFAULT_JARVIS_CONFIG;
  if (!isObj(raw)) {
    warnings.push('jarvis 必须为 JSON 对象，已忽略');
    return DEFAULT_JARVIS_CONFIG;
  }
  const d = isObj(raw.daily) ? raw.daily : {};
  const def = DEFAULT_JARVIS_CONFIG.daily;
  const sources: JarvisSourceConfig[] = [];
  for (const s of Array.isArray(raw.sources) ? raw.sources.slice(0, MAX_SOURCES) : []) {
    const parsed = isObj(s) ? parseSource(s, warnings) : null;
    if (!parsed) continue;
    if (sources.some(x => x.id === parsed.id)) warnings.push(`跳过重复的 jarvis.sources ID：${parsed.id}`);
    else sources.push(parsed);
  }
  const study: JarvisStudyConfig[] = [];
  for (const s of Array.isArray(raw.study) ? raw.study.slice(0, MAX_STUDY) : []) {
    const parsed = isObj(s) ? parseStudy(s, warnings) : null;
    if (parsed && !study.some(x => x.id === parsed.id)) study.push(parsed);
  }
  let review: JarvisReviewConfig | undefined;
  if (isObj(raw.review)) {
    const project = str(raw.review.project, 1000);
    const playbookId = idOf(raw.review.playbookId);
    review = {
      label: str(raw.review.label, 40) ?? '定时复盘',
      idleSummary: str(raw.review.idleSummary, 120) ?? '今日无到期复盘',
      ...(project ? { project } : {}),
      ...(playbookId ? { playbookId } : {}),
      ...(isObj(raw.review.playbookParams) ? { playbookParams: { ...raw.review.playbookParams } } : {}),
      ...pluginLinkOf(raw.review),
    };
  }
  return {
    daily: {
      playbookId: idOf(d.playbookId) ?? def.playbookId,
      label: str(d.label, 24) ?? def.label,
      intro: str(d.intro, 2000) ?? def.intro,
      rules: str(d.rules, 2000) ?? def.rules,
    },
    siteProbe: isObj(raw.siteProbe) ? pluginLinkOf(raw.siteProbe) : {},
    sources,
    ...(review ? { review } : {}),
    study,
  };
}

const matchesId = (patterns: readonly string[], id: string): boolean =>
  patterns.some(p => (p.endsWith('*') ? id.startsWith(p.slice(0, -1)) : id === p));

export function findJarvisSource(
  cfg: JarvisConfig,
  card: { sourceId: string; id: string },
): JarvisSourceConfig | undefined {
  const sid = card.sourceId.toLowerCase();
  const cid = card.id.toLowerCase();
  return cfg.sources.find(s => matchesId(s.sourceIds, sid) || matchesId(s.cardIds, cid));
}

export interface JarvisItemVerdict extends JarvisPluginLink {
  include: boolean;
  source: string;
  category: JarvisAlertCategory;
  severity: JarvisAlertSeverity;
  playbookId?: string;
  launchLabel?: string;
  useReviewProject?: boolean;
}

/** Applies a configured (non-quiet) source to one card item. */
export function classifyWithSource(
  src: JarvisSourceConfig,
  card: { severity?: string; suggestedPlaybook?: { playbookId: string } },
  item: {
    title: string; badge?: string; tone?: string; category?: JarvisAlertCategory;
    pluginId?: string; pluginRoute?: string; playbookId?: string; launchLabel?: string;
  },
): JarvisItemVerdict {
  const badge = (item.badge ?? '').trim();
  const text = `${badge} ${item.title}`;
  const rule = src.rules.find(r => (r.category && item.category === r.category) || r.pattern?.test(text));
  const matched =
    Boolean(rule) ||
    Boolean(item.tone && src.tones.includes(item.tone)) ||
    Boolean(badge && src.badges.includes(badge)) ||
    Boolean(src.pattern?.test(text));
  const include = matched || Boolean(card.severity && src.cardSeverities.includes(card.severity));
  // Listed only because the card as a whole warns, while the item itself says it is fine: routine, not a to-do
  const routine = !matched && (item.tone === 'neutral' || item.tone === 'ok' || item.tone === 'info');
  const urgent =
    item.tone === 'danger' ||
    Boolean(badge && src.urgentBadges.includes(badge)) ||
    (src.urgentFromCard && card.severity === 'urgent');
  const pluginId = item.pluginId ?? src.pluginId;
  const pluginRoute = item.pluginRoute ?? rule?.pluginRoute ?? src.pluginRoute;
  const playbookId =
    item.playbookId ?? rule?.playbookId ?? src.playbookId ??
    (src.useSuggestedPlaybook ? card.suggestedPlaybook?.playbookId : undefined);
  const launchLabel = item.launchLabel ?? rule?.launchLabel ?? src.launchLabel;
  const category = item.category ?? rule?.category ?? src.category ?? 'exception';
  return {
    include,
    source: src.id,
    category,
    severity: urgent ? 'urgent' : routine ? 'info' : 'warn',
    ...(pluginId ? { pluginId } : {}),
    ...(pluginRoute ? { pluginRoute } : {}),
    ...(src.pluginLabel ? { pluginLabel: src.pluginLabel } : {}),
    ...(playbookId ? { playbookId } : {}),
    ...(launchLabel ? { launchLabel } : {}),
    ...(src.rules.some(r => r.useReviewProject && (r.category ? r.category === category : r === rule)) ? { useReviewProject: true } : {}),
  };
}
