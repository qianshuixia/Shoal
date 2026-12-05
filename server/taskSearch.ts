import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentKind, SessionInfo, Task, TaskSearchServerHit, TaskSearchServerResponse } from '../shared/protocol.ts';
import { cleanPreviewText, delegationHandle } from '../shared/protocol.ts';
import {
  extractSearchSnippet,
  matchTokenInText,
  normalizeSearchText,
  TASK_SEARCH_QUERY_MAX,
  tokenizeSearchQuery,
  type TaskSearchScope,
} from '../shared/taskSearch.ts';
import type { SessionManager } from './sessions.ts';
import type { Store } from './store.ts';
import { parseTranscript } from './transcript.ts';

const MAX_CACHE_ENTRIES = 120;
const MAX_READ_FULL_BYTES = 1536 * 1024; // 1.5 MB full read per transcript
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1024 * 1024;
// Keep both earliest turns (initial requirements) and latest turns (recent discussion) when a transcript is huge.
const HEAD_TEXT_BUDGET = 64_000;
const TAIL_TEXT_BUDGET = 128_000;
const SUBAGENT_HEAD_PROBE_BYTES = 32 * 1024;
const DEFAULT_LIMIT = 40;
const DEFAULT_BUDGET_MS = 450;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_SENDER_PARENT_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

interface TranscriptCacheEntry {
  mtimeMs: number;
  size: number;
  rawText: string;
  normText: string;
  omittedMiddle: boolean;
}

async function existingNonEmptyFile(file: string | undefined): Promise<string | undefined> {
  if (!file) return undefined;
  try {
    const st = await fs.stat(file);
    return st.isFile() && st.size > 0 ? file : undefined;
  } catch {
    return undefined;
  }
}

async function agyTranscriptPathAsync(id: string | null | undefined): Promise<string | undefined> {
  if (!id || !UUID_RE.test(id)) return undefined;
  const logsDir = path.join(
    process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    'brain', id, '.system_generated', 'logs',
  );
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const found = await existingNonEmptyFile(path.join(logsDir, name));
    if (found) return found;
  }
  return undefined;
}

// Lightweight async parent-conversation probe for subagent-poisoned agy transcripts (reads <= 32KB head only, never 16 MiB).
async function probeAgyParentIdsAsync(file: string): Promise<string[]> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(file, 'r');
    const buf = Buffer.alloc(SUBAGENT_HEAD_PROBE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SUBAGENT_HEAD_PROBE_BYTES, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    const ids = new Set<string>();
    let m: RegExpExecArray | null;
    AGY_SENDER_PARENT_RE.lastIndex = 0;
    while ((m = AGY_SENDER_PARENT_RE.exec(head)) !== null) {
      ids.add(m[1]);
      if (ids.size >= 4) break;
    }
    return [...ids];
  } catch {
    return [];
  } finally {
    await fh?.close().catch(() => {});
  }
}

// Async transcript path resolver: verifies transcriptPath exists, falls back to agy nativeSessionId when missing/stale,
// and also probes parent coordinator transcripts if an agy path points to a subagent log.
async function resolveTranscriptPathsAsync(session: SessionInfo | undefined): Promise<string[]> {
  if (!session) return [];
  const out: string[] = [];
  const addUnique = (p: string | undefined) => {
    if (p && !out.includes(p)) out.push(p);
  };

  const primary = await existingNonEmptyFile(session.transcriptPath);
  addUnique(primary);

  if (session.agent === 'agy') {
    if (session.nativeSessionId) {
      addUnique(await agyTranscriptPathAsync(session.nativeSessionId));
    }
    if (primary) {
      const parentIds = await probeAgyParentIdsAsync(primary);
      for (const pid of parentIds) {
        addUnique(await agyTranscriptPathAsync(pid));
      }
    }
  }
  return out;
}

function collectHeadAndTailTurns(lines: string[]): { text: string; omittedMiddle: boolean } {
  const totalLen = lines.reduce((sum, l) => sum + l.length + 1, 0);
  if (totalLen <= HEAD_TEXT_BUDGET + TAIL_TEXT_BUDGET) {
    return { text: lines.join('\n'), omittedMiddle: false };
  }
  const head: string[] = [];
  let headUsed = 0;
  let headCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (headUsed + line.length + 1 > HEAD_TEXT_BUDGET) {
      if (headUsed === 0) head.push(line.slice(0, HEAD_TEXT_BUDGET));
      break;
    }
    head.push(line);
    headUsed += line.length + 1;
    headCount = i + 1;
  }

  const tail: string[] = [];
  let tailUsed = 0;
  let tailCount = 0;
  for (let i = lines.length - 1; i >= headCount; i--) {
    const line = lines[i];
    if (tailUsed + line.length + 1 > TAIL_TEXT_BUDGET) {
      if (tailUsed === 0) tail.push(line.slice(-TAIL_TEXT_BUDGET));
      break;
    }
    tail.push(line);
    tailUsed += line.length + 1;
    tailCount++;
  }
  tail.reverse();
  const omittedMiddle = headCount + tailCount < lines.length;
  return { text: [...head, ...tail].join('\n'), omittedMiddle };
}

async function readTranscriptTextAsync(
  agent: AgentKind,
  file: string,
  size: number,
): Promise<{ rawText: string; omittedMiddle: boolean }> {
  const fh = await fs.open(file, 'r');
  try {
    let raw: string;
    let fileSliced = false;
    if (size <= MAX_READ_FULL_BYTES) {
      const buf = Buffer.alloc(size);
      const { bytesRead } = await fh.read(buf, 0, size, 0);
      raw = buf.subarray(0, bytesRead).toString('utf8');
    } else {
      fileSliced = true;
      const head = Buffer.alloc(HEAD_BYTES);
      const tail = Buffer.alloc(TAIL_BYTES);
      const [hRes, tRes] = await Promise.all([
        fh.read(head, 0, HEAD_BYTES, 0),
        fh.read(tail, 0, TAIL_BYTES, Math.max(0, size - TAIL_BYTES)),
      ]);
      const h = head.subarray(0, hRes.bytesRead).toString('utf8');
      const t = tail.subarray(0, tRes.bytesRead).toString('utf8');
      raw = h.slice(0, h.lastIndexOf('\n') + 1) + t.slice(t.indexOf('\n') + 1);
    }
    const turns = parseTranscript(agent, raw);
    const lines: string[] = [];
    for (const turn of turns) {
      if (turn.role !== 'user' && turn.role !== 'assistant') continue;
      const cleaned = turn.text.replace(/\s+/g, ' ').trim();
      if (cleaned) lines.push(cleaned);
    }
    const collected = collectHeadAndTailTurns(lines);
    return {
      rawText: collected.text,
      omittedMiddle: fileSliced || collected.omittedMiddle,
    };
  } finally {
    await fh.close();
  }
}

function taskSortStamp(t: Task): number {
  return Math.max(t.lastActiveAt ?? 0, t.phaseSince ?? 0, t.createdAt);
}

export interface TaskSearchOptions {
  limit?: number;
  timeBudgetMs?: number;
  scope?: TaskSearchScope;
  includeLocalPaths?: boolean;
  sanitize?: (text: string) => string;
  signal?: AbortSignal;
}

export interface TaskSearcher {
  search(rawQuery: string, opts?: TaskSearchOptions): Promise<TaskSearchServerResponse>;
}

export function createTaskSearcher(deps: { store: Store; sessions: SessionManager }): TaskSearcher {
  const cache = new Map<string, TranscriptCacheEntry>();

  const getCached = (key: string): TranscriptCacheEntry | undefined => {
    const hit = cache.get(key);
    if (!hit) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  };

  const setCached = (key: string, entry: TranscriptCacheEntry) => {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  async function loadTranscript(agent: AgentKind, file: string): Promise<TranscriptCacheEntry | null> {
    try {
      const st = await fs.stat(file);
      if (!st.isFile() || st.size === 0) return null;
      const existing = getCached(file);
      if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
        return existing;
      }
      const { rawText, omittedMiddle } = await readTranscriptTextAsync(agent, file, st.size);
      const entry: TranscriptCacheEntry = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        rawText,
        normText: normalizeSearchText(rawText),
        omittedMiddle,
      };
      setCached(file, entry);
      return entry;
    } catch {
      return null;
    }
  }

  return {
    async search(rawQuery, opts = {}) {
      const query = rawQuery.trim().slice(0, TASK_SEARCH_QUERY_MAX);
      const terms = tokenizeSearchQuery(query);
      if (!terms.length || (!CJK_RE.test(query) && query.length < 2)) {
        return { query, hits: [], scanned: 0, truncated: false };
      }

      const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, 100));
      const budgetMs = opts.timeBudgetMs ?? DEFAULT_BUDGET_MS;
      const scope: TaskSearchScope = opts.scope === 'active' || opts.scope === 'archived' ? opts.scope : 'all';
      const includeLocalPaths = opts.includeLocalPaths ?? true;
      const sanitize = opts.sanitize;
      const signal = opts.signal;
      const deadline = Date.now() + budgetMs;

      const projectsById = new Map(deps.store.projects().map((p) => [p.id, p]));
      const allSessions = deps.sessions.list();
      const sessionsById = new Map(allSessions.map((s) => [s.id, s]));
      const sessionsByTask = new Map<string, SessionInfo[]>();
      for (const s of allSessions) {
        const list = sessionsByTask.get(s.taskId);
        if (list) list.push(s);
        else sessionsByTask.set(s.taskId, [s]);
      }

      const cardsByTask = new Map<string, string[]>();
      for (const c of deps.store.cards()) {
        if (!c.body) continue;
        const arr = cardsByTask.get(c.taskId);
        if (arr) arr.push(c.body);
        else cardsByTask.set(c.taskId, [c.body]);
      }

      const regularTasks = deps.store.tasks().filter((t) => !t.roomId);
      const tasksById = new Map(regularTasks.map((t) => [t.id, t]));

      const openChildParentIds = new Set<string>();
      for (const t of regularTasks) {
        if (t.delegation && t.phase !== 'archived') openChildParentIds.add(t.delegation.parentTaskId);
      }
      const isTaskActive = (t: Task): boolean => {
        if (t.phase === 'archived') return false;
        if (openChildParentIds.has(t.id) || t.delegation || t.phase === 'review') return true;
        if (t.phase !== 'active') return false;
        const s = t.sessionId ? sessionsById.get(t.sessionId) : undefined;
        return Boolean(s && s.status !== 'exited');
      };

      const tasks = regularTasks
        .filter((t) => {
          if (scope === 'archived') return t.phase === 'archived';
          if (scope === 'active') return isTaskActive(t);
          return true;
        })
        .sort((a, b) => {
          const aa = a.phase === 'archived' ? 1 : 0;
          const bb = b.phase === 'archived' ? 1 : 0;
          if (aa !== bb) return aa - bb;
          return taskSortStamp(b) - taskSortStamp(a);
        });

      const scrub = (text: string): string => (sanitize ? sanitize(text) : text);

      const hits: TaskSearchServerHit[] = [];
      let scanned = 0;
      let truncated = false;
      let stopNow = false;

      for (let i = 0; i < tasks.length; i++) {
        if (signal?.aborted || Date.now() > deadline || hits.length >= limit) {
          truncated = true;
          break;
        }
        if (i > 0 && i % 10 === 0) {
          await new Promise<void>((r) => setImmediate(r));
          if (signal?.aborted || Date.now() > deadline) {
            truncated = true;
            break;
          }
        }

        const task = tasks[i];
        scanned++;

        const project = projectsById.get(task.projectId);
        const currentSession = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
        const parentTask = task.delegation ? tasksById.get(task.delegation.parentTaskId) : undefined;

        // Sanitize all source text BEFORE matching when running under mobile gateway to eliminate path-oracle leaks.
        const titleSafe = scrub(task.title);
        const projectNameSafe = project?.name ?? '';
        const lastPromptSafe = scrub(cleanPreviewText(task.lastPrompt ?? ''));
        const briefSafe = scrub(task.delegation?.brief ?? '');
        const promptSafe = scrub(cleanPreviewText(task.prompt ?? ''));
        const parentTitleSafe = parentTask?.title ? scrub(parentTask.title) : '';
        const cardListSafe = (cardsByTask.get(task.id) ?? []).map(scrub);
        const cardJoinedSafe = cardListSafe.join('\n');

        const conciseFields = [titleSafe, projectNameSafe, lastPromptSafe, briefSafe, parentTitleSafe].filter(Boolean);
        const exactMetaParts = [
          promptSafe,
          task.agent,
          currentSession?.agent ?? '',
          task.model ?? '',
          delegationHandle(task.id),
          task.id,
          task.sessionId ?? '',
          ...(includeLocalPaths && project?.path ? [project.path] : []),
        ].filter(Boolean);
        const exactMetaNorm = normalizeSearchText([...conciseFields, ...exactMetaParts].join('\n'));
        const cardNorm = cardJoinedSafe ? normalizeSearchText(cardJoinedSafe) : '';

        const termInMeta = (term: string): boolean =>
          exactMetaNorm.includes(term) || conciseFields.some((f) => matchTokenInText(term, f, true));
        const termInCard = (term: string): boolean => Boolean(cardNorm && cardNorm.includes(term));

        const missingFromMeta = terms.filter((term) => !termInMeta(term));
        if (missingFromMeta.length === 0) {
          continue;
        }

        let matchedSource: TaskSearchServerHit['source'] | null = null;
        let snippetSourceText = '';
        let sawOmittedMiddle = false;

        if (missingFromMeta.every(termInCard)) {
          matchedSource = 'card';
          snippetSourceText =
            cardListSafe.find((b) => missingFromMeta.some((term) => normalizeSearchText(b).includes(term))) ?? cardJoinedSafe;
        } else {
          const candidateSessions: SessionInfo[] = [];
          if (currentSession) candidateSessions.push(currentSession);
          const extra = sessionsByTask.get(task.id);
          if (extra) {
            for (const s of extra) {
              if (s.id !== currentSession?.id) candidateSessions.push(s);
            }
          }
          const seenPaths = new Set<string>();
          for (const sess of candidateSessions) {
            if (signal?.aborted || Date.now() > deadline) {
              truncated = true;
              stopNow = true;
              break;
            }
            const paths = await resolveTranscriptPathsAsync(sess);
            if (signal?.aborted || Date.now() > deadline) {
              truncated = true;
              stopNow = true;
              break;
            }
            for (const tp of paths) {
              if (seenPaths.has(tp)) continue;
              seenPaths.add(tp);
              if (signal?.aborted || Date.now() > deadline) {
                truncated = true;
                stopNow = true;
                break;
              }
              const entry = await loadTranscript(sess.agent ?? task.agent, tp);
              // Re-check abort/deadline IMMEDIATELY after async disk I/O before emitting any hit.
              if (signal?.aborted || Date.now() > deadline) {
                truncated = true;
                stopNow = true;
                break;
              }
              if (!entry || !entry.rawText) continue;
              if (entry.omittedMiddle) sawOmittedMiddle = true;

              const searchableRaw = sanitize ? sanitize(entry.rawText) : entry.rawText;
              const searchableNorm = sanitize ? normalizeSearchText(searchableRaw) : entry.normText;
              if (!searchableNorm) continue;

              const allCovered = missingFromMeta.every((term) => termInCard(term) || searchableNorm.includes(term));
              if (!allCovered) continue;

              matchedSource = 'transcript';
              const lines = searchableRaw.split('\n');
              let bestLine = '';
              let bestHits = 0;
              for (const line of lines) {
                const ln = normalizeSearchText(line);
                let count = 0;
                for (const term of missingFromMeta) {
                  if (ln.includes(term)) count++;
                }
                if (count > bestHits) {
                  bestHits = count;
                  bestLine = line;
                  if (count === missingFromMeta.length) break;
                }
              }
              snippetSourceText = bestLine || searchableRaw;
              break;
            }
            if (stopNow || matchedSource) break;
          }
          if (stopNow) break;
        }

        if (!matchedSource && sawOmittedMiddle) {
          // Part of this transcript's middle turns was omitted; never present partial coverage as complete.
          truncated = true;
        }

        if (matchedSource && snippetSourceText) {
          const snippet = extractSearchSnippet(snippetSourceText, terms, 100).snippet;
          if (snippet) {
            hits.push({ taskId: task.id, source: matchedSource, snippet });
          }
        }
      }

      return { query, hits, scanned, truncated };
    },
  };
}
