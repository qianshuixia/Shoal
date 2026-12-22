import { parseSlashCommand } from '../../../shared/protocol.ts';
import type { SlashCommandItem } from '../../../shared/protocol.ts';

export type SlashMenuTab = 'all' | 'skills' | 'design' | 'verify' | 'growth' | 'builtin';

export const SLASH_MENU_TABS: readonly { id: SlashMenuTab; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'skills', label: '技能' },
  { id: 'design', label: '理需求' },
  { id: 'verify', label: '写与验' },
  { id: 'growth', label: '增长内容' },
  { id: 'builtin', label: 'CLI' },
];

const DESIGN_NAMES = new Set([
  'grilling',
  'grill-me',
  'reframe',
  'sharpen',
  'plan',
  'boost',
  'deep-research',
  'ai-niche-mining',
  'web-ui-craft',
  'sakurai',
  'gemini-frontend-design',
]);

const VERIFY_NAMES = new Set([
  'create-verification-skill',
  'maintain-verification-skill',
  'tdd-bugfix',
  'correct',
  'review',
  'review-loop',
  'cloudflare-audit-optimize',
  'learn',
  'web-perf',
  'workers-best-practices',
]);

const GROWTH_NAMES = new Set([
  'seo-geo-writing',
  'agy-prepublish-review',
  'daily-growth-run',
  'hot-site-growth',
  'site-data-review',
  'reddit-warmup',
  'gefei-seo-agent',
  'seogroup-research',
  'gemini-web',
]);

const RECENT_SKILLS_KEY = 'shoal.recentSkills.v1';
const MAX_RECENT_SKILLS = 8;

/**
 * Formats the display/inserted command token for an item (Codex skills use '$', others use '/').
 */
export function formatCommandToken(item: Pick<SlashCommandItem, 'name' | 'prefix'>): string {
  return `${item.prefix ?? '/'}${item.name}`;
}

/**
 * Extracts the active slash (or Codex '$' skill) query while the user is typing a command token
 * at the start of a single-line composer input (e.g. "/" -> "", "/co" -> "co", "$gr" -> "gr").
 * Returns null once the user types whitespace (arguments) or newlines.
 */
export function extractSlashQuery(input: string): string | null {
  if ((!input.startsWith('/') && !input.startsWith('$')) || input.includes('\n') || input.includes('\r')) return null;
  const rest = input.slice(1);
  if (/\s/.test(rest)) return null;
  return rest;
}

export function matchesSlashTab(item: SlashCommandItem, tab: SlashMenuTab): boolean {
  if (tab === 'all') return true;
  if (tab === 'builtin') return item.source === 'builtin';
  if (tab === 'skills') return Boolean(item.isSkill);
  const name = item.name.toLowerCase();
  if (tab === 'design') return DESIGN_NAMES.has(name);
  if (tab === 'verify') return VERIFY_NAMES.has(name) || name.startsWith('verify-');
  if (tab === 'growth') return GROWTH_NAMES.has(name);
  return true;
}

export function readRecentSkills(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_SKILLS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function recordRecentSkill(name: string): string[] {
  const clean = name.trim().toLowerCase();
  if (!clean) return readRecentSkills();
  const next = [clean, ...readRecentSkills().filter((x) => x !== clean)].slice(0, MAX_RECENT_SKILLS);
  try {
    globalThis.localStorage?.setItem(RECENT_SKILLS_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
  return next;
}

export function filterSlashCommands(
  commands: readonly SlashCommandItem[],
  query: string,
  opts?: { tab?: SlashMenuTab; recent?: readonly string[]; onlyDollarSkills?: boolean },
): SlashCommandItem[] {
  const tab = opts?.tab ?? 'all';
  const recentOrder = new Map<string, number>();
  (opts?.recent ?? []).forEach((name, i) => recentOrder.set(name.toLowerCase(), i));

  const scoped = commands.filter((item) => {
    if (opts?.onlyDollarSkills && !item.isSkill) return false;
    return matchesSlashTab(item, tab);
  });

  const q = query.trim().toLowerCase();
  if (!q) {
    if (tab === 'all' && !opts?.onlyDollarSkills) return [...scoped];
    // In skill/scene tabs, float: recent skills -> project verify-* / project skills -> user skills -> builtins
    return [...scoped].sort((a, b) => {
      const ra = recentOrder.has(a.name.toLowerCase()) ? recentOrder.get(a.name.toLowerCase())! : 999;
      const rb = recentOrder.has(b.name.toLowerCase()) ? recentOrder.get(b.name.toLowerCase())! : 999;
      if (ra !== rb) return ra - rb;
      const pa = a.source === 'project' ? (a.name.startsWith('verify-') ? 0 : 1) : a.isSkill ? 2 : 3;
      const pb = b.source === 'project' ? (b.name.startsWith('verify-') ? 0 : 1) : b.isSkill ? 2 : 3;
      if (pa !== pb) return pa - pb;
      return a.name.localeCompare(b.name);
    });
  }

  const ranked: Array<{ item: SlashCommandItem; rank: number; recentRank: number; idx: number }> = [];
  for (let i = 0; i < scoped.length; i++) {
    const item = scoped[i];
    const name = item.name.toLowerCase();
    const desc = item.description.toLowerCase();
    let rank = -1;
    if (name === q) rank = 0;
    else if (name.startsWith(q)) rank = 1;
    else if (name.includes(q)) rank = 2;
    else if (desc.includes(q)) rank = 3;
    if (rank >= 0) {
      const recentRank = recentOrder.has(name) ? recentOrder.get(name)! : 999;
      ranked.push({ item, rank, recentRank, idx: i });
    }
  }
  ranked.sort((a, b) => a.rank - b.rank || a.recentRank - b.recentRank || a.idx - b.idx);
  return ranked.map((r) => r.item);
}

/**
 * Whether pressing Enter/Click on a highlighted menu item should fill the command token + space
 * for arguments instead of immediately submitting an empty command.
 */
export function shouldAutoFillArgsOnEnter(item: SlashCommandItem): boolean {
  if (item.isSkill) return true;
  return item.behavior === 'chat' && Boolean(item.argHint?.trim().startsWith('<'));
}

export interface ResolvedSlashExecution {
  mode: 'chat' | 'control' | 'terminal';
  command: string;
  item?: SlashCommandItem;
}

/**
 * Resolves how a submitted composer text should be executed when it is a single-line slash command.
 * Returns null for regular messages or multi-line input.
 */
export function resolveSlashExecution(
  input: string,
  commands: readonly SlashCommandItem[],
): ResolvedSlashExecution | null {
  const parsed = parseSlashCommand(input);
  if (!parsed) return null;
  const key = parsed.name.toLowerCase();
  const item = commands.find((c) => c.name.toLowerCase() === key);
  if (!item) {
    return { mode: 'chat', command: parsed.raw };
  }
  if (item.behavior === 'terminal') {
    // Interactive TUI pickers (e.g. /model, /permissions, /mcp) need terminal view when called without args;
    // when the user explicitly supplies arguments (e.g. "/model sonnet"), send directly without forcing a view switch.
    return {
      mode: parsed.args ? 'control' : 'terminal',
      command: parsed.raw,
      item,
    };
  }
  if (item.behavior === 'control') {
    return { mode: 'control', command: parsed.raw, item };
  }
  return { mode: 'chat', command: parsed.raw, item };
}
