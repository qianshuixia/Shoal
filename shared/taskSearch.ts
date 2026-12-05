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
  isActionableReview,
} from './protocol.ts';

export type TaskSearchScope = 'all' | 'active' | 'archived';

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
  id: '标识',
  card: '历史卡片',
  transcript: '对话记录',
};

export interface TaskSearchResult {
  task: Task;
  session?: SessionInfo;
  project?: Project;
  parentTask?: Task;
  displayTitle: string;
  score: number;
  titleRanges: TextRange[];
  projectRanges: TextRange[];
  matchSource?: MatchSourceKey;
  snippet?: string;
  snippetRanges?: TextRange[];
  isActive: boolean;
}

export interface TaskSearchOutput {
  results: TaskSearchResult[];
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
  serverHits?: ReadonlyMap<string, TaskSearchServerHit>;
  limit?: number;
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const COMBINING_MARK_RE = /^\p{M}$/u;
const SEP_CHAR_RE = /[-_./:\\\s\u3000·•—–,，。、!！?？()（）【】[\]「」『』《》"'`~@#$%^&*+=|;；:：<>]/;
const ASCII_ALNUM_RE = /^[a-z0-9]+$/;
const BOUNDARY_PREV_RE = /[\s\u3000\-_./:\\()（）【】[\]「」『』,，。、:：]/;
const STATUS_SEARCH_LABEL: Record<SessionInfo['status'], string> = {
  starting: '启动中',
  idle: '就绪',
  working: '工作中 运行中',
  needs_you: '需要你',
  exited: '已退出',
};

export function normalizeSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

export function tokenizeSearchQuery(raw: string): string[] {
  const norm = normalizeSearchText(raw.trim().slice(0, TASK_SEARCH_QUERY_MAX)).trim();
  if (!norm) return [];
  return norm.split(/\s+/).filter(Boolean).slice(0, 8);
}

interface NormMap {
  raw: string;
  norm: string;
  rawStart: number[];
  rawEnd: number[];
}

// Group each base code point together with any trailing Unicode combining marks (\p{M}) before NFKC
// so NFD sequences like `e\u0301` normalize identically to NFC `é` while preserving exact raw ranges.
function buildNormMap(raw: string): NormMap {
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

  // 1. Exact full-field match
  if (norm === token) {
    const r = toRange(map, 0, norm.length);
    return { tier: 100, ranges: [r], spanStart: r[0], spanEnd: r[1] };
  }

  // 2. Contiguous substring match (preferring prefix or word-boundary occurrence)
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

  // 3. Separator-agnostic contiguous match (e.g. "agentworkbench" <-> "agent-workbench")
  const strippedToken = [...token].filter((ch) => !SEP_CHAR_RE.test(ch)).join('');
  if (strippedToken.length >= 2) {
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

  // 4. Compact ordered subsequence for concise fields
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
  return matchTokenInMap(token, buildNormMap(rawText), allowFuzzy) !== null;
}

/** Extract a concise single-line snippet centered around the matched terms, with highlight ranges. */
export function extractSearchSnippet(
  rawText: string,
  terms: readonly string[],
  maxChars = 76,
): { snippet: string; ranges: TextRange[] } {
  const clean = rawText.replace(/\s+/g, ' ').trim();
  if (!clean) return { snippet: '', ranges: [] };
  const map = buildNormMap(clean);
  const hits: TextRange[] = [];
  for (const term of terms) {
    const m = matchTokenInMap(term, map, false) ?? matchTokenInMap(term, map, true);
    if (m) hits.push(...m.ranges);
  }
  const merged = mergeRanges(hits);
  const anchorStart = merged[0]?.[0] ?? 0;
  const anchorEnd = merged[0]?.[1] ?? Math.min(clean.length, maxChars);

  if (clean.length <= maxChars) {
    return { snippet: clean, ranges: merged };
  }

  const lead = Math.min(20, Math.floor((maxChars - Math.min(maxChars - 10, anchorEnd - anchorStart)) / 2));
  let winStart = Math.max(0, anchorStart - lead);
  let winEnd = Math.min(clean.length, winStart + maxChars);
  if (winEnd - winStart < maxChars) {
    winStart = Math.max(0, winEnd - maxChars);
  }
  if (winStart > 0 && clean.charCodeAt(winStart) >= 0xdc00 && clean.charCodeAt(winStart) <= 0xdfff) {
    winStart++;
  }
  if (winEnd < clean.length && clean.charCodeAt(winEnd - 1) >= 0xd800 && clean.charCodeAt(winEnd - 1) <= 0xdbff) {
    winEnd--;
  }

  const prefix = winStart > 0 ? '…' : '';
  const suffix = winEnd < clean.length ? '…' : '';
  const slice = clean.slice(winStart, winEnd);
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

function taskRecency(task: Task, session?: SessionInfo): number {
  const base = Math.max(task.lastActiveAt ?? 0, session?.startedAt ?? 0, task.createdAt);
  if (!session || session.status === 'exited') {
    return Math.max(base, session?.statusSince ?? 0, task.phaseSince ?? 0);
  }
  return base;
}

// 0: needs_you/working/starting live, 1: review/idle live, 2: approved live, 3: exited/unstarted, 4: archived.
function browseTier(
  task: Task,
  session: SessionInfo | undefined,
  tasks: readonly Task[],
  sessionsById: ReadonlyMap<string, SessionInfo>,
): number {
  if (task.phase === 'archived') return 4;
  if (session && session.status !== 'exited') {
    if (session.blocked || session.limit || session.status === 'needs_you') return 0;
    if (session.status === 'working' || session.status === 'starting') return 0;
    if (isActionableReview(task, tasks, sessionsById, false)) return 1;
    if (task.phase === 'approved') return 2;
    return 1;
  }
  if (task.phase === 'review') return 1;
  return 3;
}

interface SearchField {
  key: MatchSourceKey;
  raw: string;
  weight: number;
  allowFuzzy: boolean;
  map?: NormMap;
}

function getFieldMap(f: SearchField): NormMap {
  if (!f.map) f.map = buildNormMap(f.raw);
  return f.map;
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
    scope = 'all',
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

  const cardsByTaskId = new Map<string, Card[]>();
  for (const c of cards) {
    const list = cardsByTaskId.get(c.taskId);
    if (list) list.push(c);
    else cardsByTaskId.set(c.taskId, [c]);
  }

  const boundedQuery = query.trim().slice(0, TASK_SEARCH_QUERY_MAX);
  const terms = tokenizeSearchQuery(boundedQuery);
  const fullQueryNorm = normalizeSearchText(boundedQuery).trim();

  const matchedAll: TaskSearchResult[] = [];

  for (const task of regularTasks) {
    const session = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
    const project = projectsById.get(task.projectId);
    const parentTask = task.delegation ? tasksById.get(task.delegation.parentTaskId) : undefined;
    const delegSt = delegationState(task, session);
    const displayTitle = delegSt ? delegationDisplayTitle(task.title) : task.title;
    const active = isTaskActive(task, session);

    if (terms.length === 0) {
      matchedAll.push({
        task,
        session,
        project,
        parentTask,
        displayTitle,
        score: 0,
        titleRanges: [],
        projectRanges: [],
        isActive: active,
      });
      continue;
    }

    const act = session ? activityById[session.id] : undefined;
    const agent = session?.agent ?? task.agent;
    const agentText = [
      agent,
      agentLabel(agent, cliTools),
      task.model ?? '',
      act?.model ?? '',
    ].filter(Boolean).join(' ');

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

    const actParts: string[] = [];
    if (act?.summary) actParts.push(act.summary);
    if (act?.filesWritten?.length) actParts.push(act.filesWritten.join(' '));
    if (act?.filesRead?.length) actParts.push(act.filesRead.join(' '));

    const taskCards = cardsByTaskId.get(task.id) ?? [];
    const fields: SearchField[] = [
      { key: 'title', raw: displayTitle, weight: 1.0, allowFuzzy: true },
    ];
    if (task.title !== displayTitle) {
      fields.push({ key: 'title', raw: task.title, weight: 0.96, allowFuzzy: true });
    }
    if (project?.name) {
      fields.push({ key: 'project', raw: project.name, weight: 0.86, allowFuzzy: true });
    }
    const cleanLastPrompt = task.lastPrompt ? cleanPreviewText(task.lastPrompt) : '';
    if (cleanLastPrompt) {
      fields.push({ key: 'lastPrompt', raw: cleanLastPrompt, weight: 0.80, allowFuzzy: true });
    }
    if (task.delegation?.brief) {
      fields.push({ key: 'brief', raw: task.delegation.brief, weight: 0.80, allowFuzzy: true });
    }
    const cleanPrompt = task.prompt ? cleanPreviewText(task.prompt) : '';
    if (cleanPrompt && cleanPrompt !== cleanLastPrompt) {
      fields.push({ key: 'prompt', raw: cleanPrompt, weight: 0.76, allowFuzzy: false });
    }
    if (parentTask?.title) {
      fields.push({ key: 'parent', raw: parentTask.title, weight: 0.72, allowFuzzy: true });
    }
    if (agentText) {
      fields.push({ key: 'agent', raw: agentText, weight: 0.68, allowFuzzy: false });
    }
    const idText = [delegationHandle(task.id), task.id, task.sessionId ?? ''].filter(Boolean).join(' ');
    if (idText) {
      fields.push({ key: 'id', raw: idText, weight: 0.70, allowFuzzy: false });
    }
    if (actParts.length) {
      fields.push({ key: 'activity', raw: actParts.join(' '), weight: 0.66, allowFuzzy: false });
    }
    if (project?.path) {
      fields.push({ key: 'path', raw: project.path, weight: 0.62, allowFuzzy: false });
    }
    if (statusParts.length) {
      fields.push({ key: 'status', raw: statusParts.join(' '), weight: 0.60, allowFuzzy: false });
    }
    for (let ci = taskCards.length - 1; ci >= 0; ci--) {
      const body = taskCards[ci].body;
      if (body) fields.push({ key: 'card', raw: body, weight: 0.58, allowFuzzy: false });
    }

    const titleMap = getFieldMap(fields[0]);
    const projectField = fields.find((f) => f.key === 'project');
    const titleRanges: TextRange[] = [];
    const projectRanges: TextRange[] = [];

    let totalScore = 0;
    let localMatchedCount = 0;
    let allLocalMatched = true;
    let allInTitle = true;
    let bestNonTitle: { field: SearchField; score: number } | null = null;

    for (const term of terms) {
      let bestTermScore = 0;
      let bestField: SearchField | null = null;

      const titleHit = matchTokenInMap(term, titleMap, true);
      if (titleHit) {
        titleRanges.push(...titleHit.ranges);
        const s = titleHit.tier * fields[0].weight;
        bestTermScore = s;
        bestField = fields[0];
      } else {
        allInTitle = false;
      }

      if (projectField) {
        const projHit = matchTokenInMap(term, getFieldMap(projectField), true);
        if (projHit) {
          projectRanges.push(...projHit.ranges);
          const s = projHit.tier * projectField.weight;
          if (s > bestTermScore) {
            bestTermScore = s;
            bestField = projectField;
          }
        }
      }

      for (const f of fields) {
        if (f === fields[0] || f === projectField) continue;
        if (bestTermScore >= 100 * f.weight) continue;
        const hit = matchTokenInMap(term, getFieldMap(f), f.allowFuzzy);
        if (!hit) continue;
        const s = hit.tier * f.weight;
        if (s > bestTermScore) {
          bestTermScore = s;
          bestField = f;
        }
      }

      if (!bestField) {
        allLocalMatched = false;
        continue;
      }

      localMatchedCount++;
      totalScore += bestTermScore;
      if (bestField.key !== 'title' && (!bestNonTitle || bestTermScore > bestNonTitle.score)) {
        bestNonTitle = { field: bestField, score: bestTermScore };
      }
    }

    const serverHit = serverHits?.get(task.id);
    const tier = browseTier(task, session, regularTasks, sessionsById);
    const livenessBoost = tier === 0 ? 4 : tier === 1 ? 3 : tier === 2 ? 2 : tier === 3 ? 1 : 0;

    if (!allLocalMatched) {
      if (!serverHit) continue;
      // Same per-term average scale as local hits: transcript/server terms contribute 34 each,
      // capped strictly below exact local title hits regardless of query length.
      const serverTerms = terms.length - localMatchedCount;
      const blendedAvg = (totalScore + serverTerms * 34) / terms.length;
      const snippetInfo = extractSearchSnippet(serverHit.snippet, terms, 84);
      const sourceKey: MatchSourceKey =
        serverHit.source === 'transcript' ? 'transcript' : serverHit.source === 'card' ? 'card' : 'prompt';
      matchedAll.push({
        task,
        session,
        project,
        parentTask,
        displayTitle,
        score: Math.min(68, blendedAvg) + livenessBoost,
        titleRanges: mergeRanges(titleRanges),
        projectRanges: mergeRanges(projectRanges),
        matchSource: sourceKey,
        snippet: snippetInfo.snippet,
        snippetRanges: snippetInfo.ranges,
        isActive: active,
      });
      continue;
    }

    let avgScore = totalScore / terms.length;
    if (allInTitle) avgScore += 14;
    if (terms.length > 1) {
      if (titleMap.norm.includes(fullQueryNorm)) avgScore += 22;
      else if (cleanLastPrompt && normalizeSearchText(cleanLastPrompt).includes(fullQueryNorm)) avgScore += 10;
      else if (cleanPrompt && normalizeSearchText(cleanPrompt).includes(fullQueryNorm)) avgScore += 8;
    }

    let matchSource: MatchSourceKey | undefined;
    let snippet: string | undefined;
    let snippetRanges: TextRange[] | undefined;

    const mergedTitleRanges = mergeRanges(titleRanges);
    if (bestNonTitle) {
      matchSource = bestNonTitle.field.key;
      if (
        matchSource === 'prompt' ||
        matchSource === 'lastPrompt' ||
        matchSource === 'brief' ||
        matchSource === 'card' ||
        matchSource === 'activity' ||
        matchSource === 'path' ||
        matchSource === 'parent'
      ) {
        const sn = extractSearchSnippet(bestNonTitle.field.raw, terms, 76);
        snippet = sn.snippet;
        snippetRanges = sn.ranges;
      }
    } else if (!mergedTitleRanges.length && serverHit) {
      matchSource = serverHit.source === 'transcript' ? 'transcript' : serverHit.source === 'card' ? 'card' : 'prompt';
      const sn = extractSearchSnippet(serverHit.snippet, terms, 84);
      snippet = sn.snippet;
      snippetRanges = sn.ranges;
    }

    matchedAll.push({
      task,
      session,
      project,
      parentTask,
      displayTitle,
      score: avgScore + livenessBoost,
      titleRanges: mergedTitleRanges,
      projectRanges: mergeRanges(projectRanges),
      matchSource,
      snippet,
      snippetRanges,
      isActive: active,
    });
  }

  let activeCount = 0;
  let archivedCount = 0;
  for (const r of matchedAll) {
    if (r.task.phase === 'archived') archivedCount++;
    else if (r.isActive) activeCount++;
  }

  const scoped = matchedAll.filter((r) => {
    if (scope === 'active') return r.isActive;
    if (scope === 'archived') return r.task.phase === 'archived';
    return true;
  });

  if (terms.length === 0) {
    scoped.sort((a, b) => {
      const ta = browseTier(a.task, a.session, regularTasks, sessionsById);
      const tb = browseTier(b.task, b.session, regularTasks, sessionsById);
      if (ta !== tb) return ta - tb;
      return (
        taskRecency(b.task, b.session) - taskRecency(a.task, a.session) ||
        (b.session?.startedAt ?? 0) - (a.session?.startedAt ?? 0) ||
        b.task.createdAt - a.task.createdAt
      );
    });
  } else {
    scoped.sort((a, b) => {
      const diff = b.score - a.score;
      if (Math.abs(diff) > 0.01) return diff;
      const ta = browseTier(a.task, a.session, regularTasks, sessionsById);
      const tb = browseTier(b.task, b.session, regularTasks, sessionsById);
      if (ta !== tb) return ta - tb;
      return taskRecency(b.task, b.session) - taskRecency(a.task, a.session) || b.task.createdAt - a.task.createdAt;
    });
  }

  return {
    results: scoped.slice(0, limit),
    counts: {
      all: matchedAll.length,
      active: activeCount,
      archived: archivedCount,
    },
  };
}
