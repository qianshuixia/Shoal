import type {
  Card,
  CliToolInfo,
  Project,
  SessionActivity,
  SessionInfo,
  Task,
  TaskSearchServerHit,
} from './protocol.ts';
import {
  agentLabel,
  cleanPreviewText,
  DELEGATION_LABEL,
  DELEGATION_MODE_LABEL,
  delegationDisplayTitle,
  delegationHandle,
  delegationState,
} from './protocol.ts';

export type TaskSearchScope = 'all' | 'active' | 'archived';
export type TaskSearchKind = 'all' | 'main' | 'delegated';
export type TaskSearchSort = 'relevance' | 'recent';

export const TASK_SEARCH_QUERY_MAX = 200;

export type TextRange = [number, number];

export type MatchSourceKey =
  | 'title'
  | 'project'
  | 'lastPrompt'
  | 'brief'
  | 'prompt'
  | 'parent'
  | 'agent'
  | 'status'
  | 'activity'
  | 'path'
  | 'id'
  | 'card'
  | 'transcript';

export const MATCH_SOURCE_LABEL: Record<MatchSourceKey, string> = {
  title: '标题',
  project: '项目',
  lastPrompt: '最近指令',
  brief: '委派说明',
  prompt: '任务需求',
  parent: '所属主任务',
  agent: '工具/模型',
  status: '状态',
  activity: '进行中',
  path: '目录',
  id: '会话 ID',
  card: '历史卡片',
  transcript: '对话记录',
};

export interface ParsedSearchQuery {
  raw: string;
  terms: string[];
  fullTextNorm: string;
  projectFilters: string[];
  agentFilters: string[];
  scopeOverride?: TaskSearchScope;
  kindOverride?: TaskSearchKind;
}

export interface TaskSearchResult {
  task: Task;
  session?: SessionInfo;
  project?: Project;
  parentTask?: Task;
  displayTitle: string;
  score: number;
  recency: number;
  titleRanges: TextRange[];
  projectRanges: TextRange[];
  matchSource?: MatchSourceKey;
  snippet?: string;
  snippetRanges?: TextRange[];
  isActive: boolean;
}

export interface TaskSearchOutput {
  results: TaskSearchResult[];
  totalScoped: number;
  counts: { all: number; active: number; archived: number };
}

export interface TaskSearchInput {
  tasks: readonly Task[];
  projects: readonly Project[];
  sessionsById: ReadonlyMap<string, SessionInfo>;
  cards?: readonly Card[];
  activityById?: Readonly<Record<string, SessionActivity>>;
  cliTools?: readonly CliToolInfo[];
  query: string;
  scope?: TaskSearchScope;
  projectId?: string;
  agent?: string;
  kind?: TaskSearchKind;
  sort?: TaskSearchSort;
  serverHits?: ReadonlyMap<string, TaskSearchServerHit>;
  limit?: number;
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const COMBINING_MARK_RE = /^\p{M}$/u;
const SEP_CHAR_RE = /[-_./:\\\s\u3000·•—–,，。、!！?？()（）【】[\]「」『』《》"'`~@#$%^&*+=|;；:：<>]/;
const SEP_CHAR_GLOBAL_RE = /[-_./:\\\s\u3000·•—–,，。、!！?？()（）【】[\]「」『』《》"'`~@#$%^&*+=|;；:：<>]/g;
const ASCII_ALNUM_RE = /^[a-z0-9]+$/;
const BOUNDARY_PREV_RE = /[\s\u3000\-_./:\\()（）【】[\]「」『』,，。、:：]/;
const RAW_TOKEN_RE = /(?:[^\s"']+|"[^"]*"|'[^']*')+/g;
const STATUS_SEARCH_LABEL: Record<SessionInfo['status'], string> = {
  starting: '启动中',
  idle: '就绪',
  working: '工作中 运行中',
  needs_you: '需要你',
  exited: '已退出',
};

export function normalizeSearchText(text: string): string {
  if (!text) return '';
  if (!NON_ASCII_RE.test(text)) return text.toLowerCase();
  return text.normalize('NFKC').toLowerCase();
}

function unquote(s: string): string {
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Parse structured directives (`project:`, `p:`, `agent:`, `a:`, `is:active|archived|main|sub`) alongside free-text terms. */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const bounded = raw.trim().slice(0, TASK_SEARCH_QUERY_MAX);
  if (!bounded) {
    return { raw: '', terms: [], fullTextNorm: '', projectFilters: [], agentFilters: [] };
  }

  const terms: string[] = [];
  const projectFilters: string[] = [];
  const agentFilters: string[] = [];
  let scopeOverride: TaskSearchScope | undefined;
  let kindOverride: TaskSearchKind | undefined;

  const rawTokens = bounded.match(RAW_TOKEN_RE) ?? [];
  for (const tok of rawTokens) {
    const colonIdx = tok.indexOf(':');
    if (colonIdx > 0) {
      const prefix = tok.slice(0, colonIdx).toLowerCase();
      const rawVal = tok.slice(colonIdx + 1);
      // Never swallow Windows drive-letter paths (e.g. `A:\Repo\demo`, `P:\work\foo`) or URLs (`foo://...`).
      const looksLikePath = rawVal.startsWith('\\') || rawVal.startsWith('/');
      const val = looksLikePath ? '' : normalizeSearchText(unquote(rawVal).trim());
      if (!looksLikePath && (prefix === 'project' || prefix === 'p')) {
        if (val) projectFilters.push(val);
        continue;
      }
      if (!looksLikePath && (prefix === 'agent' || prefix === 'a')) {
        if (val) agentFilters.push(val);
        continue;
      }
      if (!looksLikePath && prefix === 'is') {
        if (val === 'active' || val === '活跃') { scopeOverride = 'active'; continue; }
        if (val === 'archived' || val === '归档' || val === '已归档') { scopeOverride = 'archived'; continue; }
        if (val === 'main' || val === '主任务') { kindOverride = 'main'; continue; }
        if (val === 'sub' || val === 'delegated' || val === 'child' || val === '子任务' || val === '委派') {
          kindOverride = 'delegated';
          continue;
        }
        // Unrecognized `is:<unknown>` (e.g. `is:ready`) falls through as a normal search term.
      }
    }

    const norm = normalizeSearchText(unquote(tok)).trim();
    if (!norm) continue;
    for (const piece of norm.split(/\s+/)) {
      if (piece && terms.length < 8) terms.push(piece);
    }
  }

  return {
    raw: bounded,
    terms,
    fullTextNorm: terms.join(' '),
    projectFilters,
    agentFilters,
    scopeOverride,
    kindOverride,
  };
}

export function tokenizeSearchQuery(raw: string): string[] {
  return parseSearchQuery(raw).terms;
}

export function hasSearchableFreeText(query: string): boolean {
  const parsed = parseSearchQuery(query);
  if (!parsed.terms.length) return false;
  return parsed.terms.some((t) => CJK_RE.test(t) || t.length >= 2) || parsed.fullTextNorm.length >= 2;
}

// ---- Per-object & concise-string normalization caches (O(1) reference-validated) ----

const cardNormCache = new WeakMap<Card, { raw: string; norm: string }>();

function getCardNorm(card: Card): string {
  const raw = card.body;
  if (!raw) return '';
  const hit = cardNormCache.get(card);
  if (hit && hit.raw === raw) return hit.norm;
  const norm = normalizeSearchText(raw);
  cardNormCache.set(card, { raw, norm });
  return norm;
}

interface TaskCardBucket {
  cards: Card[];
  joinedNorm: string;
}

const cardsIndexCache = new WeakMap<
  readonly Card[],
  { len: number; first: Card | undefined; last: Card | undefined; byTask: Map<string, TaskCardBucket> }
>();

function getCardsByTask(cards: readonly Card[]): Map<string, TaskCardBucket> {
  const len = cards.length;
  const first = cards[0];
  const last = cards[len - 1];
  const hit = cardsIndexCache.get(cards);
  if (hit && hit.len === len && hit.first === first && hit.last === last) {
    return hit.byTask;
  }
  const byTask = new Map<string, TaskCardBucket>();
  const normsByTask = new Map<string, string[]>();
  for (const c of cards) {
    if (!c.body) continue;
    const bucket = byTask.get(c.taskId);
    const norm = getCardNorm(c);
    if (bucket) {
      bucket.cards.push(c);
      normsByTask.get(c.taskId)!.push(norm);
    } else {
      byTask.set(c.taskId, { cards: [c], joinedNorm: '' });
      normsByTask.set(c.taskId, [norm]);
    }
  }
  for (const [taskId, bucket] of byTask) {
    const norms = normsByTask.get(taskId)!;
    bucket.joinedNorm = norms.length === 1 ? norms[0] : norms.join('\n');
  }
  cardsIndexCache.set(cards, { len, first, last, byTask });
  return byTask;
}

interface TaskNormalizedCache {
  rawTitle: string;
  rawDisplayTitle: string;
  rawPrompt: string;
  rawLastPrompt: string;
  rawBrief: string;
  cleanPrompt: string;
  cleanPromptNorm: string;
  cleanLastPrompt: string;
  cleanLastPromptNorm: string;
  brief: string;
  briefNorm: string;
}

const taskNormCache = new WeakMap<Task, TaskNormalizedCache>();

function getTaskNormalized(task: Task, displayTitle: string): TaskNormalizedCache {
  const rawTitle = task.title;
  const rawPrompt = task.prompt ?? '';
  const rawLastPrompt = task.lastPrompt ?? '';
  const rawBrief = task.delegation?.brief ?? '';
  const hit = taskNormCache.get(task);
  if (
    hit &&
    hit.rawTitle === rawTitle &&
    hit.rawDisplayTitle === displayTitle &&
    hit.rawPrompt === rawPrompt &&
    hit.rawLastPrompt === rawLastPrompt &&
    hit.rawBrief === rawBrief
  ) {
    return hit;
  }
  const cleanLastPrompt = rawLastPrompt ? cleanPreviewText(rawLastPrompt) : '';
  const cleanPromptRaw = rawPrompt ? cleanPreviewText(rawPrompt) : '';
  const cleanPrompt = cleanPromptRaw && cleanPromptRaw !== cleanLastPrompt ? cleanPromptRaw : '';
  const entry: TaskNormalizedCache = {
    rawTitle,
    rawDisplayTitle: displayTitle,
    rawPrompt,
    rawLastPrompt,
    rawBrief,
    cleanPrompt,
    cleanPromptNorm: cleanPrompt ? normalizeSearchText(cleanPrompt) : '',
    cleanLastPrompt,
    cleanLastPromptNorm: cleanLastPrompt ? normalizeSearchText(cleanLastPrompt) : '',
    brief: rawBrief,
    briefNorm: rawBrief ? normalizeSearchText(rawBrief) : '',
  };
  taskNormCache.set(task, entry);
  return entry;
}

interface ConciseTextCache {
  norm: string;
  stripped: string;
  asciiBoundaries: number[]; // indices in `norm` that begin an ASCII alnum word (incl. camelCase)
  isPureAscii: boolean;
}

const CONCISE_CACHE_MAX = 4096;
const CONCISE_MAX_LEN = 320;
const conciseTextCache = new Map<string, ConciseTextCache>();

function computeAsciiBoundaries(raw: string, norm: string, isPureAscii: boolean): number[] {
  const out: number[] = [];
  const sameLen = isPureAscii || raw.length === norm.length;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charCodeAt(i);
    const isAlnum = (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57);
    if (!isAlnum) continue;
    if (i === 0 || BOUNDARY_PREV_RE.test(norm[i - 1])) {
      out.push(i);
      continue;
    }
    if (sameLen) {
      const rc = raw.charCodeAt(i);
      const prc = raw.charCodeAt(i - 1);
      if (rc >= 65 && rc <= 90 && prc >= 97 && prc <= 122) {
        out.push(i);
      }
    }
  }
  return out;
}

function getConciseCache(raw: string): ConciseTextCache {
  const hit = conciseTextCache.get(raw);
  if (hit) return hit;
  const isPureAscii = !NON_ASCII_RE.test(raw);
  const norm = isPureAscii ? raw.toLowerCase() : raw.normalize('NFKC').toLowerCase();
  const stripped = norm.length <= CONCISE_MAX_LEN ? norm.replace(SEP_CHAR_GLOBAL_RE, '') : '';
  const asciiBoundaries = norm.length <= CONCISE_MAX_LEN ? computeAsciiBoundaries(raw, norm, isPureAscii) : [];
  const entry: ConciseTextCache = { norm, stripped, asciiBoundaries, isPureAscii };
  if (conciseTextCache.size >= CONCISE_CACHE_MAX) {
    const oldest = conciseTextCache.keys().next().value;
    if (oldest !== undefined) conciseTextCache.delete(oldest);
  }
  conciseTextCache.set(raw, entry);
  return entry;
}

// ---- Exact raw-offset NormMap (ONLY invoked on final <= 80 displayed items & snippet extraction) ----

interface NormMap {
  raw: string;
  norm: string;
  rawStart: number[];
  rawEnd: number[];
}

// Group each base code point together with any trailing Unicode combining marks (\p{M}) before NFKC
// so NFD sequences like `e\u0301` normalize identically to NFC `é` while preserving exact raw ranges.
function buildNormMap(raw: string): NormMap {
  if (!NON_ASCII_RE.test(raw)) {
    const len = raw.length;
    const rawStart = new Array<number>(len);
    const rawEnd = new Array<number>(len);
    for (let i = 0; i < len; i++) {
      rawStart[i] = i;
      rawEnd[i] = i + 1;
    }
    return { raw, norm: raw.toLowerCase(), rawStart, rawEnd };
  }
  let norm = '';
  const rawStart: number[] = [];
  const rawEnd: number[] = [];
  for (let i = 0; i < raw.length; ) {
    const start = i;
    const cp = raw.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    while (i < raw.length) {
      const nextCp = raw.codePointAt(i)!;
      const nextStep = nextCp > 0xffff ? 2 : 1;
      const nextChar = raw.slice(i, i + nextStep);
      if (!COMBINING_MARK_RE.test(nextChar)) break;
      i += nextStep;
    }
    const piece = raw.slice(start, i).normalize('NFKC').toLowerCase();
    for (let j = 0; j < piece.length; j++) {
      norm += piece[j];
      rawStart.push(start);
      rawEnd.push(i);
    }
  }
  return { raw, norm, rawStart, rawEnd };
}

export function mergeRanges(ranges: readonly TextRange[]): TextRange[] {
  if (ranges.length <= 1) return ranges.filter(([s, e]) => e > s).map(([s, e]) => [s, e]);
  const sorted = ranges
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: TextRange[] = [];
  for (const [s, e] of sorted) {
    const prev = out[out.length - 1];
    if (prev && s <= prev[1]) {
      if (e > prev[1]) prev[1] = e;
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

export function splitHighlightSegments(text: string, ranges: readonly TextRange[] | undefined): { text: string; hit: boolean }[] {
  if (!text) return [];
  const merged = ranges?.length ? mergeRanges(ranges) : [];
  if (!merged.length) return [{ text, hit: false }];
  const out: { text: string; hit: boolean }[] = [];
  let pos = 0;
  for (const [rawS, rawE] of merged) {
    const s = Math.max(0, Math.min(text.length, rawS));
    const e = Math.max(s, Math.min(text.length, rawE));
    if (s > pos) out.push({ text: text.slice(pos, s), hit: false });
    if (e > s) out.push({ text: text.slice(s, e), hit: true });
    pos = Math.max(pos, e);
  }
  if (pos < text.length) out.push({ text: text.slice(pos), hit: false });
  return out;
}

interface TokenFieldMatch {
  tier: number;
  ranges: TextRange[];
  spanStart: number;
  spanEnd: number;
}

function toRange(map: NormMap, startIdx: number, endIdxExclusive: number): TextRange {
  if (startIdx >= endIdxExclusive || !map.norm.length) return [0, 0];
  const s = map.rawStart[Math.max(0, startIdx)] ?? 0;
  const e = map.rawEnd[Math.min(map.rawEnd.length - 1, endIdxExclusive - 1)] ?? map.raw.length;
  return [s, e];
}

function isWordBoundary(raw: string, normMap: NormMap, normIdx: number): boolean {
  if (normIdx <= 0) return true;
  const prevNorm = normMap.norm[normIdx - 1];
  if (BOUNDARY_PREV_RE.test(prevNorm)) return true;
  const rawIdx = normMap.rawStart[normIdx];
  const prevRawIdx = normMap.rawStart[normIdx - 1];
  if (rawIdx > 0 && rawIdx !== prevRawIdx) {
    const ch = raw[rawIdx];
    const prevCh = raw[rawIdx - 1];
    if (ch >= 'A' && ch <= 'Z' && prevCh >= 'a' && prevCh <= 'z') return true;
  }
  return false;
}

function isWordBoundaryFast(raw: string, norm: string, idx: number, sameLen: boolean): boolean {
  if (idx <= 0) return true;
  if (BOUNDARY_PREV_RE.test(norm[idx - 1])) return true;
  if (sameLen) {
    const ch = raw.charCodeAt(idx);
    const prev = raw.charCodeAt(idx - 1);
    if (ch >= 65 && ch <= 90 && prev >= 97 && prev <= 122) return true;
  }
  return false;
}

function matchCompactSubsequenceFast(token: string, norm: string, maxGap: number, maxSpan: number): boolean {
  if (token.length < 2 || norm.length < token.length) return false;
  let startsChecked = 0;
  const first = token[0];
  for (let start = 0; start <= norm.length - token.length && startsChecked < 24; start++) {
    if (norm[start] !== first) continue;
    startsChecked++;
    let prev = start;
    let ok = true;
    for (let ti = 1; ti < token.length; ti++) {
      const ch = token[ti];
      const limit = Math.min(norm.length - 1, prev + 1 + maxGap);
      let found = -1;
      for (let j = prev + 1; j <= limit; j++) {
        if (norm[j] === ch) {
          found = j;
          break;
        }
      }
      if (found === -1) {
        ok = false;
        break;
      }
      prev = found;
    }
    if (ok && prev - start + 1 <= maxSpan) return true;
  }
  return false;
}

function matchAsciiInitialsFast(token: string, norm: string, boundaries: readonly number[]): boolean {
  if (token.length < 2 || boundaries.length < token.length) return false;
  const maxSpan = Math.max(token.length * 16, 32);
  for (let bi = 0; bi <= boundaries.length - token.length; bi++) {
    if (norm[boundaries[bi]] !== token[0]) continue;
    const first = boundaries[bi];
    let last = first;
    let ti = 1;
    for (let bj = bi + 1; bj < boundaries.length && ti < token.length; bj++) {
      if (norm[boundaries[bj]] === token[ti]) {
        last = boundaries[bj];
        ti++;
      }
    }
    if (ti === token.length && last - first + 1 <= maxSpan) return true;
  }
  return false;
}

interface PreparedTerm {
  token: string;
  stripped: string;
  isCjk: boolean;
  isAsciiAlnum: boolean;
}

function prepareTerm(token: string): PreparedTerm {
  return {
    token,
    stripped: token.replace(SEP_CHAR_GLOBAL_RE, ''),
    isCjk: CJK_RE.test(token),
    isAsciiAlnum: ASCII_ALNUM_RE.test(token),
  };
}

/** Fast tier-only matcher for hot scan loop (zero NormMap / zero range array allocation). */
function scoreTokenInConcise(pt: PreparedTerm, raw: string, cache: ConciseTextCache, allowFuzzy: boolean): number {
  const { norm } = cache;
  const { token } = pt;
  if (!norm || !token) return 0;

  if (norm === token) return 100;

  const firstIdx = norm.indexOf(token);
  if (firstIdx !== -1) {
    if (firstIdx === 0) return 88;
    const sameLen = cache.isPureAscii || raw.length === norm.length;
    if (isWordBoundaryFast(raw, norm, firstIdx, sameLen)) return 80;
    let probe = norm.indexOf(token, firstIdx + 1);
    let hops = 0;
    while (probe !== -1 && hops < 8) {
      hops++;
      if (isWordBoundaryFast(raw, norm, probe, sameLen)) return 80;
      probe = norm.indexOf(token, probe + 1);
    }
    return 72;
  }

  if (pt.stripped.length >= 2 && cache.stripped && cache.stripped.includes(pt.stripped)) {
    return 60;
  }

  if (!allowFuzzy || token.length < 2) return 0;

  if (pt.isCjk) {
    return matchCompactSubsequenceFast(token, norm, 6, Math.max(token.length * 4, token.length + 10)) ? 44 : 0;
  }
  if (pt.isAsciiAlnum) {
    if (matchAsciiInitialsFast(token, norm, cache.asciiBoundaries)) return 46;
    if (token.length >= 3 && matchCompactSubsequenceFast(token, norm, 4, token.length * 3)) return 40;
  }
  return 0;
}

/** Fast substring-only tier matcher for long body fields (cards, prompts, activity). */
function scoreTokenInBody(pt: PreparedTerm, norm: string): number {
  const { token } = pt;
  if (!norm || !token) return 0;
  const idx = norm.indexOf(token);
  if (idx === -1) return 0;
  if (idx === 0) return norm.length === token.length ? 100 : 88;
  if (BOUNDARY_PREV_RE.test(norm[idx - 1])) return 80;
  return 72;
}

function matchCompactSubsequence(
  token: string,
  map: NormMap,
  maxGap: number,
  maxSpan: number,
  tier: number,
): TokenFieldMatch | null {
  const { norm } = map;
  if (token.length < 2 || norm.length < token.length) return null;
  let bestPos: number[] | null = null;
  let bestSpan = Infinity;
  let startsChecked = 0;

  for (let start = 0; start <= norm.length - token.length && startsChecked < 24; start++) {
    if (norm[start] !== token[0]) continue;
    startsChecked++;
    const positions = [start];
    let prev = start;
    let ok = true;
    for (let ti = 1; ti < token.length; ti++) {
      const ch = token[ti];
      const limit = Math.min(norm.length - 1, prev + 1 + maxGap);
      let found = -1;
      for (let j = prev + 1; j <= limit; j++) {
        if (norm[j] === ch) {
          found = j;
          break;
        }
      }
      if (found === -1) {
        ok = false;
        break;
      }
      positions.push(found);
      prev = found;
    }
    if (!ok) continue;
    const span = positions[positions.length - 1] - positions[0] + 1;
    if (span <= maxSpan && span < bestSpan) {
      bestSpan = span;
      bestPos = positions;
    }
  }
  if (!bestPos) return null;
  const ranges = mergeRanges(bestPos.map((p) => toRange(map, p, p + 1)));
  return {
    tier,
    ranges,
    spanStart: ranges[0][0],
    spanEnd: ranges[ranges.length - 1][1],
  };
}

function matchAsciiInitials(token: string, map: NormMap): TokenFieldMatch | null {
  if (token.length < 2 || !ASCII_ALNUM_RE.test(token)) return null;
  const boundaries: number[] = [];
  for (let i = 0; i < map.norm.length; i++) {
    if (isWordBoundary(map.raw, map, i) && /[a-z0-9]/.test(map.norm[i])) {
      boundaries.push(i);
    }
  }
  if (boundaries.length < token.length) return null;
  let best: number[] | null = null;
  let bestSpan = Infinity;
  for (let bi = 0; bi <= boundaries.length - token.length; bi++) {
    if (map.norm[boundaries[bi]] !== token[0]) continue;
    const picked = [boundaries[bi]];
    let ti = 1;
    for (let bj = bi + 1; bj < boundaries.length && ti < token.length; bj++) {
      if (map.norm[boundaries[bj]] === token[ti]) {
        picked.push(boundaries[bj]);
        ti++;
      }
    }
    if (ti === token.length) {
      const span = picked[picked.length - 1] - picked[0] + 1;
      if (span <= Math.max(token.length * 16, 32) && span < bestSpan) {
        bestSpan = span;
        best = picked;
      }
    }
  }
  if (!best) return null;
  const ranges = mergeRanges(best.map((p) => toRange(map, p, p + 1)));
  return {
    tier: 46,
    ranges,
    spanStart: ranges[0][0],
    spanEnd: ranges[ranges.length - 1][1],
  };
}

function matchTokenInMap(token: string, map: NormMap, allowFuzzy: boolean): TokenFieldMatch | null {
  const { norm } = map;
  if (!norm || !token) return null;

  if (norm === token) {
    const r = toRange(map, 0, norm.length);
    return { tier: 100, ranges: [r], spanStart: r[0], spanEnd: r[1] };
  }

  const firstIdx = norm.indexOf(token);
  if (firstIdx !== -1) {
    if (firstIdx === 0) {
      const r = toRange(map, 0, token.length);
      return { tier: 88, ranges: [r], spanStart: r[0], spanEnd: r[1] };
    }
    let boundaryIdx = isWordBoundary(map.raw, map, firstIdx) ? firstIdx : -1;
    if (boundaryIdx === -1) {
      let probe = norm.indexOf(token, firstIdx + 1);
      let hops = 0;
      while (probe !== -1 && hops < 8) {
        hops++;
        if (isWordBoundary(map.raw, map, probe)) {
          boundaryIdx = probe;
          break;
        }
        probe = norm.indexOf(token, probe + 1);
      }
    }
    const picked = boundaryIdx !== -1 ? boundaryIdx : firstIdx;
    const r = toRange(map, picked, picked + token.length);
    return {
      tier: boundaryIdx !== -1 ? 80 : 72,
      ranges: [r],
      spanStart: r[0],
      spanEnd: r[1],
    };
  }

  const strippedToken = token.replace(SEP_CHAR_GLOBAL_RE, '');
  if (strippedToken.length >= 2 && norm.length <= CONCISE_MAX_LEN) {
    let stripped = '';
    const normIdx: number[] = [];
    for (let i = 0; i < norm.length; i++) {
      if (!SEP_CHAR_RE.test(norm[i])) {
        stripped += norm[i];
        normIdx.push(i);
      }
    }
    const pos = stripped.indexOf(strippedToken);
    if (pos !== -1) {
      const startN = normIdx[pos];
      const endN = normIdx[pos + strippedToken.length - 1] + 1;
      const r = toRange(map, startN, endN);
      return { tier: 60, ranges: [r], spanStart: r[0], spanEnd: r[1] };
    }
  }

  if (!allowFuzzy || token.length < 2) return null;

  if (CJK_RE.test(token)) {
    return matchCompactSubsequence(token, map, 6, Math.max(token.length * 4, token.length + 10), 44);
  }
  const acronym = matchAsciiInitials(token, map);
  if (acronym) return acronym;
  if (token.length >= 3 && ASCII_ALNUM_RE.test(token)) {
    return matchCompactSubsequence(token, map, 4, token.length * 3, 40);
  }
  return null;
}

/** Shared single-token matcher (used by server search to keep initials/fuzzy/NFKC parity with client). */
export function matchTokenInText(token: string, rawText: string, allowFuzzy: boolean): boolean {
  if (!token || !rawText) return false;
  const pt = prepareTerm(token);
  if (rawText.length <= CONCISE_MAX_LEN) {
    return scoreTokenInConcise(pt, rawText, getConciseCache(rawText), allowFuzzy) > 0;
  }
  return scoreTokenInBody(pt, normalizeSearchText(rawText)) > 0;
}

/** Extract a concise single-line snippet centered around the matched terms, with highlight ranges. */
export function extractSearchSnippet(
  rawText: string,
  terms: readonly string[],
  maxChars = 88,
): { snippet: string; ranges: TextRange[] } {
  const clean = rawText.replace(/\s+/g, ' ').trim();
  if (!clean) return { snippet: '', ranges: [] };

  // Fast pre-slice around the first match when rawText is very long (e.g. a 20KB card body)
  // so buildNormMap never allocates arrays for tens of thousands of characters outside the snippet window.
  let windowBase = clean;
  let preTruncatedHead = false;
  let preTruncatedTail = false;
  if (clean.length > 600) {
    const cleanNorm = normalizeSearchText(clean);
    let anchor = -1;
    for (const term of terms) {
      const idx = cleanNorm.indexOf(term);
      if (idx !== -1 && (anchor === -1 || idx < anchor)) anchor = idx;
    }
    if (anchor === -1) anchor = 0;
    const approxRatio = cleanNorm.length ? clean.length / cleanNorm.length : 1;
    const rawAnchor = Math.min(clean.length, Math.floor(anchor * approxRatio));
    let sliceStart = Math.max(0, rawAnchor - 200);
    let sliceEnd = Math.min(clean.length, rawAnchor + maxChars + 260);
    if (sliceStart > 0 && clean.charCodeAt(sliceStart) >= 0xdc00 && clean.charCodeAt(sliceStart) <= 0xdfff) sliceStart++;
    if (sliceEnd < clean.length && clean.charCodeAt(sliceEnd - 1) >= 0xd800 && clean.charCodeAt(sliceEnd - 1) <= 0xdbff) sliceEnd--;
    preTruncatedHead = sliceStart > 0;
    preTruncatedTail = sliceEnd < clean.length;
    windowBase = clean.slice(sliceStart, sliceEnd);
  }

  const map = buildNormMap(windowBase);
  const hits: TextRange[] = [];
  for (const term of terms) {
    const m = matchTokenInMap(term, map, false) ?? matchTokenInMap(term, map, true);
    if (m) hits.push(...m.ranges);
  }
  const merged = mergeRanges(hits);
  const anchorStart = merged[0]?.[0] ?? 0;
  const anchorEnd = merged[0]?.[1] ?? Math.min(windowBase.length, maxChars);

  if (windowBase.length <= maxChars && !preTruncatedHead && !preTruncatedTail) {
    return { snippet: windowBase, ranges: merged };
  }

  const lead = Math.min(22, Math.floor((maxChars - Math.min(maxChars - 10, anchorEnd - anchorStart)) / 2));
  let winStart = Math.max(0, anchorStart - lead);
  let winEnd = Math.min(windowBase.length, winStart + maxChars);
  if (winEnd - winStart < maxChars) {
    winStart = Math.max(0, winEnd - maxChars);
  }
  if (winStart > 0 && windowBase.charCodeAt(winStart) >= 0xdc00 && windowBase.charCodeAt(winStart) <= 0xdfff) {
    winStart++;
  }
  if (winEnd < windowBase.length && windowBase.charCodeAt(winEnd - 1) >= 0xd800 && windowBase.charCodeAt(winEnd - 1) <= 0xdbff) {
    winEnd--;
  }

  const prefix = winStart > 0 || preTruncatedHead ? '…' : '';
  const suffix = winEnd < windowBase.length || preTruncatedTail ? '…' : '';
  const slice = windowBase.slice(winStart, winEnd);
  const offset = prefix.length - winStart;
  const shifted: TextRange[] = [];
  for (const [s, e] of merged) {
    const cs = Math.max(winStart, s);
    const ce = Math.min(winEnd, e);
    if (ce > cs) shifted.push([cs + offset, ce + offset]);
  }
  return {
    snippet: `${prefix}${slice}${suffix}`,
    ranges: shifted,
  };
}

export function taskRecency(task: Task, session?: SessionInfo): number {
  const base = Math.max(task.lastActiveAt ?? 0, session?.startedAt ?? 0, task.createdAt);
  if (!session || session.status === 'exited') {
    return Math.max(base, session?.statusSince ?? 0, task.phaseSince ?? 0);
  }
  return base;
}

// 0: needs_you/working/starting live, 1: review/idle live, 2: approved live, 3: exited/unstarted, 4: archived.
function browseTierFast(task: Task, session: SessionInfo | undefined): number {
  if (task.phase === 'archived') return 4;
  if (session && session.status !== 'exited') {
    if (session.blocked || session.limit || session.status === 'needs_you') return 0;
    if (session.status === 'working' || session.status === 'starting') return 0;
    if (task.phase === 'approved') return 2;
    return 1;
  }
  if (task.phase === 'review') return 1;
  return 3;
}

interface CandidateMatch {
  task: Task;
  session?: SessionInfo;
  project?: Project;
  parentTask?: Task;
  displayTitle: string;
  score: number;
  tier: number;
  recency: number;
  isActive: boolean;
  matchSource?: MatchSourceKey;
  snippetRaw?: string;
  snippetMaxChars?: number;
  serverHit?: TaskSearchServerHit;
}

function projectMatchesFilter(filterToken: string, project: Project | undefined): boolean {
  if (!project) return false;
  const pt = prepareTerm(filterToken);
  if (project.name && scoreTokenInConcise(pt, project.name, getConciseCache(project.name), true) > 0) return true;
  if (project.path && scoreTokenInConcise(pt, project.path, getConciseCache(project.path), false) > 0) return true;
  return false;
}

function agentMatchesFilter(filterToken: string, agent: string, agentText: string): boolean {
  if (agent.toLowerCase() === filterToken) return true;
  const pt = prepareTerm(filterToken);
  return scoreTokenInConcise(pt, agentText, getConciseCache(agentText), false) > 0;
}

function computeHighlightRanges(raw: string, tokens: readonly string[], allowFuzzy: boolean): TextRange[] {
  if (!raw || !tokens.length) return [];
  const map = buildNormMap(raw);
  const ranges: TextRange[] = [];
  for (const t of tokens) {
    const hit = matchTokenInMap(t, map, allowFuzzy);
    if (hit) ranges.push(...hit.ranges);
  }
  return mergeRanges(ranges);
}

export function searchTasks(input: TaskSearchInput): TaskSearchOutput {
  const {
    tasks,
    projects,
    sessionsById,
    cards = [],
    activityById = {},
    cliTools,
    query,
    scope: rawScope = 'all',
    projectId,
    agent: agentFilterProp,
    kind: rawKind = 'all',
    sort = 'relevance',
    serverHits,
    limit = 80,
  } = input;

  // Room member tasks belong to ChatRooms and cannot be opened/unarchived as regular tasks.
  const regularTasks = tasks.filter((t) => !t.roomId);
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const tasksById = new Map(regularTasks.map((t) => [t.id, t]));

  const openChildParentIds = new Set<string>();
  for (const t of regularTasks) {
    if (t.delegation && t.phase !== 'archived') openChildParentIds.add(t.delegation.parentTaskId);
  }

  const isTaskActive = (t: Task, s?: SessionInfo): boolean => {
    if (t.phase === 'archived') return false;
    if (openChildParentIds.has(t.id)) return true;
    if (t.delegation) return true;
    if (t.phase === 'review') return true;
    if (t.phase !== 'active') return false;
    return Boolean(s && s.status !== 'exited');
  };

  const parsed = parseSearchQuery(query);
  const effectiveScope: TaskSearchScope = parsed.scopeOverride ?? rawScope;
  const effectiveKind: TaskSearchKind = parsed.kindOverride ?? rawKind;
  const terms = parsed.terms;
  const preparedTerms = terms.map(prepareTerm);
  const fullQueryNorm = parsed.fullTextNorm;

  // Only index cards by taskId when there are actual free-text terms to match.
  const cardsByTaskId = terms.length > 0 && cards.length > 0 ? getCardsByTask(cards) : null;

  const matchedAll: CandidateMatch[] = [];
  const normAgentProp = agentFilterProp ? normalizeSearchText(agentFilterProp) : '';

  for (const task of regularTasks) {
    if (projectId && task.projectId !== projectId) continue;
    if (effectiveKind === 'main' && task.delegation) continue;
    if (effectiveKind === 'delegated' && !task.delegation) continue;

    const session = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
    const project = projectsById.get(task.projectId);

    if (parsed.projectFilters.length > 0) {
      let ok = true;
      for (const pf of parsed.projectFilters) {
        if (!projectMatchesFilter(pf, project)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    const agent = session?.agent ?? task.agent;
    const act = session ? activityById[session.id] : undefined;
    const agentText = [
      agent,
      agentLabel(agent, cliTools),
      task.model ?? '',
      act?.model ?? '',
    ].filter(Boolean).join(' ');

    if (normAgentProp && agent.toLowerCase() !== normAgentProp) continue;
    if (parsed.agentFilters.length > 0) {
      let ok = true;
      for (const af of parsed.agentFilters) {
        if (!agentMatchesFilter(af, agent, agentText)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    const parentTask = task.delegation ? tasksById.get(task.delegation.parentTaskId) : undefined;
    const delegSt = delegationState(task, session);
    const displayTitle = delegSt ? delegationDisplayTitle(task.title) : task.title;
    const active = isTaskActive(task, session);
    const tier = browseTierFast(task, session);
    const recency = taskRecency(task, session);

    if (preparedTerms.length === 0) {
      matchedAll.push({
        task,
        session,
        project,
        parentTask,
        displayTitle,
        score: 0,
        tier,
        recency,
        isActive: active,
      });
      continue;
    }

    const cachedTask = getTaskNormalized(task, displayTitle);
    const titleCache = getConciseCache(displayTitle);
    const rawTitleCache = task.title !== displayTitle ? getConciseCache(task.title) : null;
    const projectCache = project?.name ? getConciseCache(project.name) : null;
    const lastPromptCache = cachedTask.cleanLastPrompt && cachedTask.cleanLastPrompt.length <= CONCISE_MAX_LEN
      ? getConciseCache(cachedTask.cleanLastPrompt)
      : null;
    const briefCache = cachedTask.brief && cachedTask.brief.length <= CONCISE_MAX_LEN
      ? getConciseCache(cachedTask.brief)
      : null;
    const parentCache = parentTask?.title ? getConciseCache(parentTask.title) : null;
    const agentCache = agentText ? getConciseCache(agentText) : null;

    const idParts = [
      session?.nativeSessionId ?? '',
      delegationHandle(task.id),
      task.id,
      task.sessionId ?? '',
    ].filter(Boolean);
    const idText = idParts.join(' ');
    const idCache = idText ? getConciseCache(idText) : null;
    const pathCache = project?.path ? getConciseCache(project.path) : null;

    let statusText = '';
    let statusCache: ConciseTextCache | null = null;
    const ensureStatus = () => {
      if (statusCache) return statusCache;
      const statusParts: string[] = [];
      if (task.phase === 'archived') statusParts.push('已归档 archived');
      else if (task.phase === 'approved') statusParts.push('已通过 approved');
      else if (task.phase === 'review') statusParts.push('待验收 review');
      if (session) statusParts.push(STATUS_SEARCH_LABEL[session.status]);
      else if (task.phase !== 'archived') statusParts.push('已退出 未启动');
      if (task.delegation) {
        statusParts.push('子任务 委派 delegated');
        if (task.delegation.mode) statusParts.push(DELEGATION_MODE_LABEL[task.delegation.mode]);
        if (delegSt) statusParts.push(DELEGATION_LABEL[delegSt]);
      }
      statusText = statusParts.join(' ');
      statusCache = getConciseCache(statusText);
      return statusCache;
    };

    let actRaw: string | null = null;
    let actNorm = '';
    const ensureAct = () => {
      if (actRaw !== null) return actNorm;
      const actParts: string[] = [];
      if (act?.summary) actParts.push(act.summary);
      if (act?.filesWritten?.length) actParts.push(act.filesWritten.join(' '));
      if (act?.filesRead?.length) actParts.push(act.filesRead.join(' '));
      actRaw = actParts.join(' ');
      actNorm = actRaw ? normalizeSearchText(actRaw) : '';
      return actNorm;
    };

    const taskCards = cardsByTaskId?.get(task.id);

    let totalScore = 0;
    let localMatchedCount = 0;
    let allLocalMatched = true;
    let allInTitle = true;
    let bestNonTitle: { key: MatchSourceKey; raw: string; score: number } | null = null;

    for (const pt of preparedTerms) {
      let bestTermScore = 0;
      let bestKey: MatchSourceKey | null = null;
      let bestRaw = '';

      const titleTier = scoreTokenInConcise(pt, displayTitle, titleCache, true);
      if (titleTier > 0) {
        bestTermScore = titleTier * 1.0;
        bestKey = 'title';
        bestRaw = displayTitle;
      } else {
        allInTitle = false;
      }

      if (rawTitleCache && bestTermScore < 96) {
        const t = scoreTokenInConcise(pt, task.title, rawTitleCache, true);
        const s = t * 0.96;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'title';
          bestRaw = task.title;
        }
      }

      if (projectCache && project?.name && bestTermScore < 86) {
        const t = scoreTokenInConcise(pt, project.name, projectCache, true);
        const s = t * 0.86;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'project';
          bestRaw = project.name;
        }
      }

      if (cachedTask.cleanLastPrompt && bestTermScore < 80) {
        const t = lastPromptCache
          ? scoreTokenInConcise(pt, cachedTask.cleanLastPrompt, lastPromptCache, true)
          : scoreTokenInBody(pt, cachedTask.cleanLastPromptNorm);
        const s = t * 0.80;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'lastPrompt';
          bestRaw = cachedTask.cleanLastPrompt;
        }
      }

      if (cachedTask.brief && bestTermScore < 80) {
        const t = briefCache
          ? scoreTokenInConcise(pt, cachedTask.brief, briefCache, true)
          : scoreTokenInBody(pt, cachedTask.briefNorm);
        const s = t * 0.80;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'brief';
          bestRaw = cachedTask.brief;
        }
      }

      if (cachedTask.cleanPrompt && bestTermScore < 76) {
        const t = scoreTokenInBody(pt, cachedTask.cleanPromptNorm);
        const s = t * 0.76;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'prompt';
          bestRaw = cachedTask.cleanPrompt;
        }
      }

      if (idCache && bestTermScore < 75) {
        const t = scoreTokenInConcise(pt, idText, idCache, false);
        const s = t * 0.75;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'id';
          // Prefer displaying the specific matched ID (nativeSessionId first) rather than concatenating all 4 IDs.
          bestRaw = idParts.find((part) => normalizeSearchText(part).includes(pt.token))
            ?? idParts.find((part) => part.toLowerCase().replace(SEP_CHAR_GLOBAL_RE, '').includes(pt.stripped))
            ?? idParts[0]
            ?? idText;
        }
      }

      if (parentCache && parentTask?.title && bestTermScore < 72) {
        const t = scoreTokenInConcise(pt, parentTask.title, parentCache, true);
        const s = t * 0.72;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'parent';
          bestRaw = parentTask.title;
        }
      }

      if (agentCache && bestTermScore < 68) {
        const t = scoreTokenInConcise(pt, agentText, agentCache, false);
        const s = t * 0.68;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'agent';
          bestRaw = agentText;
        }
      }

      if (act && bestTermScore < 66) {
        const an = ensureAct();
        if (an) {
          const t = scoreTokenInBody(pt, an);
          const s = t * 0.66;
          if (s > bestTermScore) {
            bestTermScore = s;
            bestKey = 'activity';
            bestRaw = actRaw ?? '';
          }
        }
      }

      if (pathCache && project?.path && bestTermScore < 62) {
        const t = scoreTokenInConcise(pt, project.path, pathCache, false);
        const s = t * 0.62;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'path';
          bestRaw = project.path;
        }
      }

      if (bestTermScore < 60) {
        const sc = ensureStatus();
        const t = scoreTokenInConcise(pt, statusText, sc, false);
        const s = t * 0.60;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestKey = 'status';
          bestRaw = statusText;
        }
      }

      if (taskCards && bestTermScore < 58 && taskCards.joinedNorm.includes(pt.token)) {
        for (let ci = taskCards.cards.length - 1; ci >= 0; ci--) {
          const card = taskCards.cards[ci];
          const t = scoreTokenInBody(pt, getCardNorm(card));
          if (t === 0) continue;
          const s = t * 0.58;
          if (s > bestTermScore) {
            bestTermScore = s;
            bestKey = 'card';
            bestRaw = card.body;
            if (t >= 88) break;
          }
        }
      }

      if (!bestKey) {
        allLocalMatched = false;
        continue;
      }

      localMatchedCount++;
      totalScore += bestTermScore;
      if (bestKey !== 'title' && (!bestNonTitle || bestTermScore > bestNonTitle.score)) {
        bestNonTitle = { key: bestKey, raw: bestRaw, score: bestTermScore };
      }
    }

    const serverHit = serverHits?.get(task.id);
    const livenessBoost = tier === 0 ? 4 : tier === 1 ? 3 : tier === 2 ? 2 : tier === 3 ? 1 : 0;

    if (!allLocalMatched) {
      if (!serverHit) continue;
      const serverTerms = preparedTerms.length - localMatchedCount;
      const blendedAvg = (totalScore + serverTerms * 34) / preparedTerms.length;
      const sourceKey: MatchSourceKey =
        serverHit.source === 'transcript' ? 'transcript' : serverHit.source === 'card' ? 'card' : 'prompt';
      matchedAll.push({
        task,
        session,
        project,
        parentTask,
        displayTitle,
        score: Math.min(68, blendedAvg) + livenessBoost,
        tier,
        recency,
        isActive: active,
        matchSource: sourceKey,
        snippetRaw: serverHit.snippet,
        snippetMaxChars: 96,
        serverHit,
      });
      continue;
    }

    let avgScore = totalScore / preparedTerms.length;
    if (allInTitle) avgScore += 14;
    if (preparedTerms.length > 1 && fullQueryNorm) {
      if (titleCache.norm.includes(fullQueryNorm)) avgScore += 22;
      else if (cachedTask.cleanLastPromptNorm && cachedTask.cleanLastPromptNorm.includes(fullQueryNorm)) avgScore += 10;
      else if (cachedTask.cleanPromptNorm && cachedTask.cleanPromptNorm.includes(fullQueryNorm)) avgScore += 8;
    }

    let matchSource: MatchSourceKey | undefined;
    let snippetRaw: string | undefined;
    let snippetMaxChars: number | undefined;
    if (bestNonTitle) {
      matchSource = bestNonTitle.key;
      if (
        matchSource === 'prompt' ||
        matchSource === 'lastPrompt' ||
        matchSource === 'brief' ||
        matchSource === 'card' ||
        matchSource === 'activity' ||
        matchSource === 'path' ||
        matchSource === 'parent' ||
        matchSource === 'id'
      ) {
        snippetRaw = bestNonTitle.raw;
        snippetMaxChars = 88;
      }
    }

    matchedAll.push({
      task,
      session,
      project,
      parentTask,
      displayTitle,
      score: avgScore + livenessBoost,
      tier,
      recency,
      isActive: active,
      matchSource,
      snippetRaw,
      snippetMaxChars,
      serverHit,
    });
  }

  let activeCount = 0;
  let archivedCount = 0;
  for (const r of matchedAll) {
    if (r.task.phase === 'archived') archivedCount++;
    else if (r.isActive) activeCount++;
  }

  const scoped = matchedAll.filter((r) => {
    if (effectiveScope === 'active') return r.isActive;
    if (effectiveScope === 'archived') return r.task.phase === 'archived';
    return true;
  });

  if (sort === 'recent') {
    scoped.sort((a, b) =>
      b.recency - a.recency ||
      b.score - a.score ||
      a.tier - b.tier ||
      b.task.createdAt - a.task.createdAt,
    );
  } else if (preparedTerms.length === 0) {
    scoped.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      return (
        b.recency - a.recency ||
        (b.session?.startedAt ?? 0) - (a.session?.startedAt ?? 0) ||
        b.task.createdAt - a.task.createdAt
      );
    });
  } else {
    scoped.sort((a, b) => {
      const diff = b.score - a.score;
      if (Math.abs(diff) > 0.01) return diff;
      if (a.tier !== b.tier) return a.tier - b.tier;
      return b.recency - a.recency || b.task.createdAt - a.task.createdAt;
    });
  }

  // Defer NormMap highlighting & snippet extraction to ONLY the final displayed slice (<= limit).
  const projectHighlightTerms = parsed.projectFilters.length ? [...terms, ...parsed.projectFilters] : terms;
  const results: TaskSearchResult[] = scoped.slice(0, limit).map((c) => {
    const titleRanges = terms.length ? computeHighlightRanges(c.displayTitle, terms, true) : [];
    const projectRanges = c.project?.name && projectHighlightTerms.length
      ? computeHighlightRanges(c.project.name, projectHighlightTerms, true)
      : [];

    let matchSource = c.matchSource;
    let snippet: string | undefined;
    let snippetRanges: TextRange[] | undefined;

    if (c.snippetRaw && terms.length) {
      const sn = extractSearchSnippet(c.snippetRaw, terms, c.snippetMaxChars ?? 88);
      snippet = sn.snippet;
      snippetRanges = sn.ranges;
    } else if (!titleRanges.length && c.serverHit && terms.length) {
      matchSource = c.serverHit.source === 'transcript' ? 'transcript' : c.serverHit.source === 'card' ? 'card' : 'prompt';
      const sn = extractSearchSnippet(c.serverHit.snippet, terms, 96);
      snippet = sn.snippet;
      snippetRanges = sn.ranges;
    }

    return {
      task: c.task,
      session: c.session,
      project: c.project,
      parentTask: c.parentTask,
      displayTitle: c.displayTitle,
      score: c.score,
      recency: c.recency,
      titleRanges,
      projectRanges,
      matchSource,
      snippet,
      snippetRanges,
      isActive: c.isActive,
    };
  });

  return {
    results,
    totalScoped: scoped.length,
    counts: {
      all: matchedAll.length,
      active: activeCount,
      archived: archivedCount,
    },
  };
}
