import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AgentKind, DelegationMode, Project, SessionContext, SessionInfo, Task, TaskMetrics, TelemetrySummary, UsageCounts, UsageReport, UsageRow } from '../shared/protocol.ts';
import { AGENT_LABEL, usageTotal, vendorOf } from '../shared/protocol.ts';
import { inferContextWindowSize } from './quota.ts';
import {
  extractAgyConvId,
  extractCodexThreadId,
  findSessionOwner,
  normalizeLegacySeenKey,
  normPath,
  parseCoreUsageLine,
  streamPlainLinesSync,
} from './usageParsers.ts';

export { normPath };

// Token usage of workbench sessions, read from the CLIs' own transcripts:
//   claude  ~/.claude/projects/<slug>/<id>.jsonl (+ <id>/subagents/*.jsonl): assistant lines' message.usage, one per message.id
//   codex   ~/.codex/sessions/**/rollout-*.jsonl: token_usage_record per response (older files: event_msg token_count),
//           model from the preceding turn_context
//   agy     ~/.gemini/antigravity-cli/brain/<conv>/.system_generated/logs/transcript_full.jsonl: PLANNER_RESPONSE per step,
//           model from the hook payload's modelName
// Which files belong to which session (and when the session ran) comes from events.jsonl and the store. Files are read
// incrementally by byte offset; per-hour totals are kept in <stateDir>/usage.json, so they survive deleted tasks and
// transcripts the CLIs clean up later.

export interface UsageTaskSessionMeta {
  id: string;
  agent: AgentKind;
  taskId: string;
  start: number;
  end: number; // effective runEnd(id, s, live)
  lastAt: number;
  models: [number, string][];
  primaryFile?: string;
  files: Array<{ path: string; isSubagent: boolean }>;
}

export interface UsageTaskSnapshot {
  taskId: string;
  exists: boolean;
  title: string;
  projectId: string;
  project: string;
  deleted: boolean;
  liveSessionId: string | null;
  bucketTotal: UsageCounts;
  agentsFromBuckets: AgentKind[];
  modelsFromBuckets: string[];
  sessions: UsageTaskSessionMeta[];
  // For each file referenced by this task, all sessions (possibly from other tasks/runs) that also touch it,
  // so detail parsing applies the exact same owner() attribution window as scan().
  fileOwners: Record<string, Array<{ id: string; taskId?: string; start: number; end: number; agent: AgentKind; models: [number, string][] }>>;
  relatedTasks: Array<{
    taskId: string;
    relation: 'parent' | 'child';
    title: string;
    agents: AgentKind[];
    mode?: DelegationMode;
    totalTokens: number;
    requests: number;
    deleted: boolean;
  }>;
}

export interface UsageSource {
  sessions(): SessionInfo[];
  tasks(): Task[];
  projects(): Project[];
}

interface SessState {
  agent: AgentKind;
  taskId?: string;
  start: number;
  lastAt: number;
  end?: number; // exit event
  done?: boolean; // finished long enough ago and scanned once since: its files are skipped until it shows up again
  files: string[];
  models: [number, string][]; // model changes reported by hooks, by time
}

interface FileState {
  offset: number;
  model?: string; // codex: model of the latest turn_context
  records?: boolean; // codex: has token_usage_record lines, so token_count events are duplicates
  lastTotal?: number; // codex token_count: cumulative total of the last counted event
  legacySeq?: number; // codex token_count: stream-order event sequence for drop-resilient x2 keys
  lastPromptAt?: number; // ms epoch of preceding user prompt / tool result for step speed
  agyRanges?: [number, number][]; // sorted disjoint closed [lo, hi] intervals of counted AGY step_index compacted out of `st.seen`
}

interface ClaudeSnapshotEntry {
  bucketKey: string;
  sessionId: string;
  c: UsageCounts;
}

export interface ShoalOwnershipSnapshot {
  shoalEpoch: string;
  shoalGen: number;
  scannedAt: number;
  sessions: Record<string, {
    id: string;
    agent: AgentKind;
    taskId?: string;
    start: number;
    end: number;
    files: string[];
    models: [number, string][];
  }>;
  knownFilePaths: string[];
  codexThreadIds: string[];
  shoalKeys: string[];
  agyConvRanges: Record<string, [number, number][]>;
  buckets: Record<string, UsageCounts>;
  tasks: Record<string, { title: string; projectId: string }>;
  projects: Record<string, string>;
  liveTaskMeta: Record<string, { title: string; projectId: string }>;
  liveProjectNames: Record<string, string>;
}

function hasStepInRanges(ranges: readonly [number, number][] | undefined, step: number): boolean {
  if (!ranges?.length) return false;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [a, b] = ranges[mid];
    if (step < a) hi = mid - 1;
    else if (step > b) lo = mid + 1;
    else return true;
  }
  return false;
}

function mergeStepsIntoRanges(existing: readonly [number, number][] | undefined, steps: number[]): [number, number][] {
  if (!steps.length) return existing ? existing.map(([a, b]) => [a, b]) : [];
  const intervals: [number, number][] = existing ? existing.map(([a, b]) => [a, b]) : [];
  for (const s of steps) intervals.push([s, s]);
  intervals.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: [number, number][] = [];
  for (const [a, b] of intervals) {
    const last = out.at(-1);
    if (!last || a > last[1] + 1) out.push([a, b]);
    else if (b > last[1]) last[1] = b;
  }
  return out;
}

interface TaskSpeedState {
  samples: [number, number][]; // recent [outputTokens, durationMs] pairs (capped at 5)
  updatedAt: number; // ms epoch of last recorded response
}

interface UsageFile {
  version: 1;
  eventsOffset: number;
  sessions: Record<string, SessState>;
  files: Record<string, FileState>;
  seen: string[];
  tasks: Record<string, { title: string; projectId: string }>;
  projects: Record<string, string>;
  buckets: Record<string, UsageCounts>; // `${hourStart}|${agent}|${model}|${taskId}`
  taskSpeed?: Record<string, TaskSpeedState>;
  claudeSnapshots?: Record<string, ClaudeSnapshotEntry>;
  shoalGen?: number;
  codexSubagentsBackfilled?: boolean;
  codexLegacyKeysBackfilled?: boolean;
  codexLegacyKeysBackfillVer?: number;
  piBackfilled?: boolean;
  claudeSnapshotBackfilled?: boolean;
}

export interface UsageHit {
  t: number;
  key?: string; // dedupe key (claude message id, codex response id, agy step, pi id)
  legacyKey?: string; // backwards-compatible path-based key for checking existing usage.json seen entries
  replaceMode?: 'once' | 'replace'; // claude streaming message.id uses last-snapshot replacement
  agyStep?: number; // non-negative integer AGY step_index for high-water deduplication
  model?: string;
  c: UsageCounts;
  coarseTime?: boolean; // agy created_at has 1s granularity
  contextWindowSize?: number; // explicit window size when reported (e.g. codex model_context_window)
}

const MAX_SPEED_SAMPLES = 5;
const MAX_STEP_MS = 600_000;

export function parsePromptAt(v: Obj): number | null {
  if (v.type === 'user') {
    const t = Date.parse(str(v.timestamp));
    return Number.isFinite(t) ? t : null;
  }
  const p = isObj(v.payload) ? v.payload : null;
  if (
    (v.type === 'response_item' && p && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || (p.type === 'message' && p.role === 'user'))) ||
    (v.type === 'event_msg' && p && (p.type === 'user_message' || p.type === 'task_started'))
  ) {
    const t = Date.parse(str(v.timestamp));
    return Number.isFinite(t) ? t : null;
  }
  if (v.type === 'USER_INPUT' || v.type === 'GENERIC') {
    const t = Date.parse(str(v.created_at));
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function calcTps(samples: [number, number][] | undefined): number | null {
  if (!samples?.length) return null;
  let out = 0;
  let ms = 0;
  for (const [o, d] of samples) { out += o; ms += d; }
  return ms > 0 ? Math.round((out / (ms / 1000)) * 10) / 10 : null;
}

const HOUR = 3_600_000;
const START_SLACK = 2 * 60_000; // the first hook arrives a moment after the CLI starts
const END_SLACK = 60_000;
const OPEN_END = 10 * 60_000; // session died without an exit event (server killed): last hook + this
const SETTLE = HOUR; // a session is done this long after the end of its run (owner() attributes nothing to it after that)
export const EVENTS_ROTATE_BYTES = 10 * 1024 * 1024; // events.jsonl is moved to events.1.jsonl once read past this
const SEEN_MAX = 300_000;
const SCAN_MIN_MS = 2000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const zero = (): UsageCounts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0 });
const add = (a: UsageCounts, b: UsageCounts) => {
  a.input += b.input; a.output += b.output; a.cacheRead += b.cacheRead; a.cacheWrite += b.cacheWrite;
  a.reasoning += b.reasoning; a.requests += b.requests;
  if (b.unallocated) a.unallocated = (a.unallocated ?? 0) + b.unallocated;
};

const CODEX_ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CODEX_DATE_DIR_RE = /^(\d{4})[/\\](\d{2})[/\\](\d{2})$/;

export interface CodexRolloutMeta {
  threadId: string | null;
  parentThreadId: string | null;
  isSubagent: boolean;
  roleHint: string;
}

const codexHeaderCache = new Map<string, { sig: string; meta: CodexRolloutMeta }>();
const codexDirCache = new Map<string, { mtimeMs: number; childrenByParent: Map<string, string[]>; metaByFile: Map<string, CodexRolloutMeta> }>();

const CODEX_HEAD_ID_RE = /"id"\s*:\s*"([0-9a-f-]{36})"/i;
const CODEX_HEAD_PARENT_RE = /"parent_thread_id"\s*:\s*"([0-9a-f-]{36})"/i;
const CODEX_HEAD_SESS_RE = /"session_id"\s*:\s*"([0-9a-f-]{36})"/i;
const CODEX_HEAD_SUBAGENT_RE = /"source"\s*:\s*\{\s*"subagent"\s*:/i;
const CODEX_HEAD_ROLE_RE = /"(?:agent_role|agent_nickname|other)"\s*:\s*"([^"]{1,60})"/i;

export function readCodexRolloutMeta(filePath: string): CodexRolloutMeta | null {
  let st0: fs.Stats;
  try { st0 = fs.statSync(filePath); } catch { return null; }
  const sig = `${st0.size}:${Math.trunc(st0.mtimeMs)}`;
  const hit = codexHeaderCache.get(filePath);
  if (hit && hit.sig === sig) return hit.meta;

  let headText = '';
  let completeLine = false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const len = Math.min(st0.size, 8192);
    if (len > 0) {
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      const text = buf.subarray(0, n).toString('utf8');
      const nl = text.indexOf('\n');
      if (nl >= 0) {
        headText = text.slice(0, nl).trim();
        completeLine = true;
      } else {
        headText = text.trim();
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }

  let threadId = CODEX_ROLLOUT_UUID_RE.exec(path.basename(filePath))?.[1]?.toLowerCase() ?? null;
  let parentThreadId: string | null = null;
  let isSubagent = false;
  let roleHint = '';

  let parsedOk = false;
  if (completeLine && headText) {
    try {
      const v = JSON.parse(headText);
      if (isObj(v) && v.type === 'session_meta' && isObj(v.payload)) {
        parsedOk = true;
        const p = v.payload;
        const pid = str(p.id).toLowerCase();
        if (pid) threadId = pid;
        const src = isObj(p.source) ? p.source : null;
        const sub = src && isObj(src.subagent) ? src.subagent : null;
        const spawnObj = sub && isObj(sub.thread_spawn) ? sub.thread_spawn : null;
        const directParent = str(p.parent_thread_id).toLowerCase();
        const spawnParent = spawnObj ? str(spawnObj.parent_thread_id).toLowerCase() : '';
        const sessParent = str(p.session_id).toLowerCase();
        parentThreadId = directParent || spawnParent || (sessParent && threadId && sessParent !== threadId ? sessParent : '') || null;
        isSubagent = Boolean(sub || parentThreadId);
        if (spawnObj) {
          roleHint = str(spawnObj.agent_role) || str(spawnObj.agent_nickname) || '';
        } else if (sub) {
          roleHint = str(sub.other) || '';
        }
      }
    } catch { /* fall through to head regex extraction */ }
  }

  // Fallback for session_meta lines longer than 8KB (e.g. embedded base_instructions):
  // metadata fields always precede base_instructions in the leading 8KB.
  if (!parsedOk && headText.includes('"session_meta"')) {
    const idM = CODEX_HEAD_ID_RE.exec(headText);
    if (idM) threadId = idM[1].toLowerCase();
    const pM = CODEX_HEAD_PARENT_RE.exec(headText);
    const sM = CODEX_HEAD_SESS_RE.exec(headText);
    const directParent = pM?.[1]?.toLowerCase() ?? '';
    const sessParent = sM?.[1]?.toLowerCase() ?? '';
    parentThreadId = directParent || (sessParent && threadId && sessParent !== threadId ? sessParent : '') || null;
    const hasSub = CODEX_HEAD_SUBAGENT_RE.test(headText);
    isSubagent = Boolean(hasSub || parentThreadId);
    if (hasSub) {
      const subSlice = headText.slice(headText.search(CODEX_HEAD_SUBAGENT_RE), headText.search(CODEX_HEAD_SUBAGENT_RE) + 400);
      roleHint = CODEX_HEAD_ROLE_RE.exec(subSlice)?.[1] ?? '';
    }
  }

  const meta: CodexRolloutMeta = { threadId, parentThreadId, isSubagent, roleHint };
  if (codexHeaderCache.size > 4000) codexHeaderCache.clear();
  codexHeaderCache.set(filePath, { sig, meta });
  return meta;
}

function getCodexDirIndex(dir: string): { childrenByParent: Map<string, string[]>; metaByFile: Map<string, CodexRolloutMeta> } | null {
  let stDir: fs.Stats;
  try { stDir = fs.statSync(dir); } catch { return null; }
  const mtimeMs = Math.trunc(stDir.mtimeMs);
  const cached = codexDirCache.get(dir);
  if (cached && cached.mtimeMs === mtimeMs) return cached;

  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const childrenByParent = new Map<string, string[]>();
  const metaByFile = new Map<string, CodexRolloutMeta>();
  for (const n of names) {
    if (!n.startsWith('rollout-') || !n.endsWith('.jsonl')) continue;
    const full = normPath(path.join(dir, n));
    const meta = readCodexRolloutMeta(full);
    if (!meta) continue;
    metaByFile.set(full, meta);
    if (meta.isSubagent && meta.parentThreadId) {
      const arr = childrenByParent.get(meta.parentThreadId) ?? [];
      arr.push(full);
      childrenByParent.set(meta.parentThreadId, arr);
    }
  }
  const entry = { mtimeMs, childrenByParent, metaByFile };
  if (codexDirCache.size > 256) codexDirCache.clear();
  codexDirCache.set(dir, entry);
  return entry;
}

// Discovers Codex native subagent rollout files linked by parent_thread_id in the parent's date dir (and next day dir).
export function findCodexSubagentFiles(parentFile: string): string[] {
  const normParent = normPath(parentFile);
  if (!normParent.toLowerCase().endsWith('.jsonl')) return [];
  const parentMeta = readCodexRolloutMeta(normParent);
  const rootThreadId = parentMeta?.threadId ?? CODEX_ROLLOUT_UUID_RE.exec(path.basename(normParent))?.[1]?.toLowerCase() ?? null;
  if (!rootThreadId) return [];

  const dir = path.dirname(normParent);
  const candidateDirs: string[] = [dir];
  const rel3 = path.relative(path.dirname(path.dirname(path.dirname(dir))), dir);
  const dm = CODEX_DATE_DIR_RE.exec(rel3);
  if (dm) {
    const dt = new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]) + 1));
    const nextDir = path.join(
      path.dirname(path.dirname(path.dirname(dir))),
      String(dt.getUTCFullYear()),
      String(dt.getUTCMonth() + 1).padStart(2, '0'),
      String(dt.getUTCDate()).padStart(2, '0'),
    );
    if (nextDir !== dir) candidateDirs.push(nextDir);
  }

  const indexes = candidateDirs.map(getCodexDirIndex).filter((x): x is NonNullable<typeof x> => x !== null);
  if (indexes.length === 0) return [];

  // BFS to capture direct and nested Codex subagents belonging to rootThreadId.
  const ownedThreads = new Set<string>([rootThreadId]);
  const queue = [rootThreadId];
  const found: string[] = [];
  const seen = new Set<string>([normParent]);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const idx of indexes) {
      const children = idx.childrenByParent.get(pid);
      if (!children) continue;
      for (const childFile of children) {
        if (seen.has(childFile)) continue;
        seen.add(childFile);
        found.push(childFile);
        const childTid = idx.metaByFile.get(childFile)?.threadId;
        if (childTid && !ownedThreads.has(childTid)) {
          ownedThreads.add(childTid);
          queue.push(childTid);
        }
      }
    }
  }
  found.sort();
  return found;
}

// Usage carried by one transcript line, delegating directly to the shared single-source parser `parseCoreUsageLine`.
export function parseUsageLine(v: Obj, file: FileState, fileKey: string): UsageHit | null {
  const ev = parseCoreUsageLine(v, file, fileKey);
  if (!ev) return null;
  if (ev.agent === 'agy' && ev.agyStep !== undefined) {
    const stepStr = String(v.step_index);
    return {
      t: ev.t,
      key: `a:${fileKey}:${stepStr}`,
      legacyKey: ev.dedupeKey,
      agyStep: ev.agyStep,
      ...(ev.model ? { model: ev.model } : {}),
      c: ev.c,
      coarseTime: ev.coarseTime,
    };
  }
  if (ev.agent === 'pi') {
    const entryId = str(v.id);
    const legacyPrefix = v.type === 'usage' ? 'pi-u:' : 'pi:';
    return {
      t: ev.t,
      key: ev.dedupeKey,
      legacyKey: entryId ? `${legacyPrefix}${fileKey}:${entryId}` : undefined,
      ...(ev.model ? { model: ev.model } : {}),
      c: ev.c,
    };
  }
  return {
    t: ev.t,
    key: ev.dedupeKey,
    replaceMode: ev.replaceMode,
    ...(ev.model ? { model: ev.model } : {}),
    c: ev.c,
    ...(ev.contextWindowSize ? { contextWindowSize: ev.contextWindowSize } : {}),
  };
}

// Complete lines appended to `file` since `offset`; restarts from 0 if the file shrank. null if it cannot be read.
function readNew(file: string, offset: number): { text: string; next: number; complete: boolean } | null {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size < offset) offset = 0;
    if (size === offset) return { text: '', next: offset, complete: true };
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    const nl = buf.lastIndexOf(0x0a);
    if (nl < 0) return { text: '', next: offset, complete: false };
    return { text: buf.subarray(0, nl + 1).toString('utf8'), next: offset + nl + 1, complete: nl + 1 === buf.length };
  } catch (e) {
    console.warn(`[usage] 读取 ${file} 失败：${(e as Error).message}`);
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function loadFile(file: string): UsageFile {
  const empty: UsageFile = { version: 1, eventsOffset: 0, sessions: {}, files: {}, seen: [], tasks: {}, projects: {}, buckets: {} };
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return empty; }
  try {
    const v = JSON.parse(raw);
    if (v?.version !== 1 || !isObj(v.buckets) || !isObj(v.sessions) || !isObj(v.files)) throw new Error('unexpected format');
    return { ...empty, ...v };
  } catch (e) {
    const keep = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, keep); } catch { /* keep going from empty */ }
    console.warn(`[usage] ${file} 已损坏（${(e as Error).message}），已保留为 ${keep}，重新统计`);
    return empty;
  }
}

export function createUsage(o: { stateDir: string; source: UsageSource; now?: () => number; asyncSave?: boolean }) {
  const now = o.now ?? Date.now;
  const asyncSave = o.asyncSave === true;
  const file = path.join(o.stateDir, 'usage.json');
  const eventsFile = path.join(o.stateDir, 'events.jsonl');
  const st = loadFile(file);
  const seen = new Set(st.seen);
  let seenDirty = false;
  let prunedInitial = false;
  const liveContexts = new Map<string, SessionContext>();
  const fileContextSize = new Map<string, number>();
  let lastScan = 0;
  const shoalEpoch = crypto.randomBytes(6).toString('hex');
  let shoalGen = Math.max(1, st.shoalGen ?? 1);
  let savePending = false;
  let writingAsync = false;
  let asyncWriteSeq = 0;
  let syncGen = 0;
  let asyncFailures = 0;
  let retryTimer: NodeJS.Timeout | null = null;
  const changeListeners = new Set<(gen: number) => void>();

  const sess = (id: string, agent: AgentKind, at: number) =>
    (st.sessions[id] ??= { agent, start: at - START_SLACK, lastAt: at, files: [], models: [] });
  const addFile = (s: SessState, p: string) => {
    const f = normPath(p);
    if (s.files.includes(f)) return;
    s.files.push(f);
    delete s.done; // a file learned late still gets read
  };

  function readEvents(): boolean {
    const r = readNew(eventsFile, st.eventsOffset);
    if (!r || r.next === st.eventsOffset) return false;
    for (const line of r.text.split('\n')) {
      if (!line) continue;
      let e: Obj;
      try { e = JSON.parse(line); } catch { continue; }
      if (!isObj(e) || typeof e.sessionId !== 'string') continue;
      const at = num(e.at) || now();
      if (e.kind === 'hook') {
        const s = sess(e.sessionId, str(e.agent) as AgentKind, at);
        s.lastAt = Math.max(s.lastAt, at);
        delete s.done;
        const p = isObj(e.payload) ? e.payload : {};
        const tp = str(p.transcript_path) || str(p.transcriptPath);
        if (tp) addFile(s, tp);
        const model = str(s.agent === 'agy' ? p.modelName : p.model);
        if (model && s.models.at(-1)?.[1] !== model) s.models.push([at, model]);
      } else if (e.kind === 'exit' && st.sessions[e.sessionId]) {
        st.sessions[e.sessionId].end = at;
        delete st.sessions[e.sessionId].done;
      }
    }
    st.eventsOffset = r.next;
    return true;
  }

  // Checkpoint all metadata before removing its source events, with offset 0 for the next file. A crash before
  // the rename then replays the old events safely; one after it starts the new file from its beginning.
  // The server appends only on this thread, so nothing can land during this synchronous checkpoint and rename.
  function rotateEvents() {
    if (st.eventsOffset < EVENTS_ROTATE_BYTES) return;
    try {
      if (fs.statSync(eventsFile).size !== st.eventsOffset) return; // a partial last line: wait for the next scan
      const offset = st.eventsOffset;
      st.eventsOffset = 0;
      if (!saveSync()) { st.eventsOffset = offset; return; }
      try {
        fs.renameSync(eventsFile, path.join(o.stateDir, 'events.1.jsonl'));
      } catch (e) {
        st.eventsOffset = offset; // still reading the old file in this process; on disk it is safe to replay
        throw e;
      }
    } catch (e) {
      console.warn(`[usage] 无法轮转 ${eventsFile}：${(e as Error).message}`);
    }
  }

  function syncStore(): boolean {
    let changed = false;
    for (const s of o.source.sessions()) {
      const known = st.sessions[s.id];
      const x = sess(s.id, s.agent, s.startedAt + START_SLACK);
      if (!known || x.taskId !== s.taskId || x.start > s.startedAt) changed = true;
      x.taskId = s.taskId;
      x.start = Math.min(x.start, s.startedAt);
      if (s.transcriptPath) addFile(x, s.transcriptPath);
    }
    for (const t of o.source.tasks()) {
      const old = st.tasks[t.id];
      if (old?.title !== t.title || old.projectId !== t.projectId) { st.tasks[t.id] = { title: t.title, projectId: t.projectId }; changed = true; }
    }
    for (const p of o.source.projects()) if (st.projects[p.id] !== p.name) { st.projects[p.id] = p.name; changed = true; }
    return changed;
  }

  // The session whose run covers time t, latest start first.
  const runEnd = (id: string, s: SessState, live: Set<string>) =>
    s.end !== undefined ? s.end + END_SLACK : live.has(id) ? Infinity : s.lastAt + OPEN_END;

  function owner(ids: string[], t: number, live: Set<string>): [string, SessState] | null {
    const windows = ids.map((id) => {
      const s = st.sessions[id];
      return { id, agent: s.agent, taskId: s.taskId, start: s.start, end: runEnd(id, s, live), models: s.models };
    });
    const best = findSessionOwner(windows, t);
    return best ? [best.id, st.sessions[best.id]] : null;
  }

  const modelAt = (s: SessState, t: number) => {
    let m: string | undefined;
    for (const [at, name] of s.models) if (at <= t + END_SLACK || !m) m = name;
    return m;
  };

  function scanFile(f: string, ids: string[], live: Set<string>): { changed: boolean; complete: boolean } {
    const fs0 = (st.files[f] ??= { offset: 0 });
    const startOffset = fs0.offset;
    let sawLine = false;
    const r = streamPlainLinesSync(f, startOffset, (line) => {
      sawLine = true;
      const relevant = line.includes('_tokens"')
        || line.includes('"usage":{')
        || line.includes('"usage": {')
        || line.includes('"model_change"')
        || line.includes('"PLANNER_RESPONSE"')
        || line.includes('"turn_context"')
        || line.includes('"user"')
        || line.includes('"USER_INPUT"')
        || line.includes('"GENERIC"')
        || line.includes('"function_call_output"')
        || line.includes('"custom_tool_call_output"')
        || line.includes('"user_message"')
        || line.includes('"task_started"');
      if (!relevant) return;
      let v: unknown;
      try { v = JSON.parse(line); } catch { return; }
      if (!isObj(v)) return;
      if (v.type === 'event_msg' && isObj(v.payload) && v.payload.type === 'token_count' && isObj(v.payload.info)) {
        const mcw = num(v.payload.info.model_context_window);
        if (mcw > 0) fileContextSize.set(f, mcw);
      }
      const pt = parsePromptAt(v);
      if (pt !== null) { fs0.lastPromptAt = pt; return; }
      const hit = parseUsageLine(v, fs0, f);
      if (!hit || !Number.isFinite(hit.t) || usageTotal(hit.c) === 0) return;
      if (hit.agyStep !== undefined && hasStepInRanges(fs0.agyRanges, hit.agyStep)) return;

      // Claude streaming message.id replacement: update active snapshot with monotonic max delta (requests stays 1).
      if (hit.replaceMode === 'replace' && hit.key) {
        const snap = st.claudeSnapshots?.[hit.key];
        if (snap) {
          const nextC: UsageCounts = {
            input: Math.max(snap.c.input, hit.c.input),
            output: Math.max(snap.c.output, hit.c.output),
            cacheRead: Math.max(snap.c.cacheRead, hit.c.cacheRead),
            cacheWrite: Math.max(snap.c.cacheWrite, hit.c.cacheWrite),
            reasoning: Math.max(snap.c.reasoning, hit.c.reasoning),
            requests: 1,
          };
          const delta: UsageCounts = {
            input: nextC.input - snap.c.input,
            output: nextC.output - snap.c.output,
            cacheRead: nextC.cacheRead - snap.c.cacheRead,
            cacheWrite: nextC.cacheWrite - snap.c.cacheWrite,
            reasoning: nextC.reasoning - snap.c.reasoning,
            requests: 0,
          };
          if (usageTotal(delta) > 0 || delta.reasoning > 0) {
            add((st.buckets[snap.bucketKey] ??= zero()), delta);
            snap.c = nextC;
          }
          return;
        }
      }

      if (hit.key && (seen.has(hit.key) || (hit.legacyKey && seen.has(hit.legacyKey)))) return;
      const own = owner(ids, hit.t, live);
      if (!own) return; // outside every workbench run of this conversation (e.g. resumed in a plain terminal)
      if (hit.key) { seen.add(hit.key); seenDirty = true; }
      const [sid, s] = own;
      const model = hit.model ?? modelAt(s, hit.t) ?? '';
      const k = `${Math.floor(hit.t / HOUR) * HOUR}|${s.agent}|${model}|${s.taskId ?? ''}`;
      add((st.buckets[k] ??= zero()), hit.c);
      if (hit.replaceMode === 'replace' && hit.key) {
        (st.claudeSnapshots ??= {})[hit.key] = { bucketKey: k, sessionId: sid, c: { ...hit.c } };
      }
      const cachedTokens = hit.c.cacheRead + hit.c.cacheWrite;
      const uncachedTokens = hit.c.input;
      const usedTokens = cachedTokens + uncachedTokens;
      if (usedTokens > 0) {
        const cwSize = hit.contextWindowSize ?? fileContextSize.get(f) ?? inferContextWindowSize(model, s.agent);
        const prevCtx = liveContexts.get(sid);
        const turns = (prevCtx?.turns ?? 0) + 1;
        if (!prevCtx || hit.t >= prevCtx.updatedAt) {
          liveContexts.set(sid, {
            contextWindowSize: cwSize,
            usedTokens,
            cachedTokens,
            uncachedTokens,
            usedPercent: Math.min(100, Math.round((usedTokens / Math.max(1, cwSize)) * 1000) / 10),
            cacheHitRate: usedTokens > 0 ? hit.c.cacheRead / usedTokens : null,
            ...(model ? { model } : {}),
            turns,
            updatedAt: hit.t,
          });
        }
      }
      if (s.taskId) {
        const ts = ((st.taskSpeed ??= {})[s.taskId] ??= { samples: [], updatedAt: 0 });
        ts.updatedAt = Math.max(ts.updatedAt, hit.t);
        if (fs0.lastPromptAt !== undefined && hit.c.output >= 5) {
          const rawDt = hit.t - fs0.lastPromptAt;
          const dt = hit.coarseTime
            ? (rawDt >= 0 && rawDt <= MAX_STEP_MS ? Math.max(rawDt, 1000) : null)
            : (rawDt >= 200 && rawDt <= MAX_STEP_MS ? rawDt : null);
          if (dt !== null) {
            ts.samples.push([hit.c.output, dt]);
            if (ts.samples.length > MAX_SPEED_SAMPLES) ts.samples.shift();
          }
        }
      }
      fs0.lastPromptAt = hit.t;
    });
    if (!r) return { changed: false, complete: false };
    if (r.nextOffset === startOffset && !sawLine) return { changed: false, complete: r.complete };
    fs0.offset = r.nextOffset;
    return { changed: true, complete: r.complete };
  }

  // One-time historical reconciliation for previously scanned Claude files where earlier usage.ts
  // counted only the first streaming snapshot of a message.id instead of the final snapshot.
  function backfillClaudeSnapshots(claudeFiles: Map<string, string[]>, live: Set<string>): boolean {
    if (seen.size === 0 || claudeFiles.size === 0) return false;
    let reconciled = false;
    const alreadyFixed = new Set<string>();
    for (const [f, ids] of claudeFiles) {
      const firstByKey = new Map<string, { t: number; model: string; c: UsageCounts }>();
      const maxByKey = new Map<string, { t: number; model: string; c: UsageCounts }>();
      const dummyState: FileState = { offset: 0 };
      const res = streamPlainLinesSync(f, 0, (line) => {
        if (!line.includes('_tokens"')) return;
        let v: unknown;
        try { v = JSON.parse(line); } catch { return; }
        if (!isObj(v)) return;
        const hit = parseUsageLine(v, dummyState, f);
        if (!hit || hit.replaceMode !== 'replace' || !hit.key || !Number.isFinite(hit.t) || usageTotal(hit.c) === 0) return;
        const prev = maxByKey.get(hit.key);
        if (!prev) {
          firstByKey.set(hit.key, { t: hit.t, model: hit.model ?? '', c: { ...hit.c } });
          maxByKey.set(hit.key, { t: hit.t, model: hit.model ?? '', c: { ...hit.c } });
        } else {
          prev.c = {
            input: Math.max(prev.c.input, hit.c.input),
            output: Math.max(prev.c.output, hit.c.output),
            cacheRead: Math.max(prev.c.cacheRead, hit.c.cacheRead),
            cacheWrite: Math.max(prev.c.cacheWrite, hit.c.cacheWrite),
            reasoning: Math.max(prev.c.reasoning, hit.c.reasoning),
            requests: 1,
          };
          if (hit.model) prev.model = hit.model;
        }
      });
      if (!res) continue;
      for (const [key, maxEntry] of maxByKey) {
        if (alreadyFixed.has(key) || !seen.has(key) || st.claudeSnapshots?.[key]) continue;
        const firstEntry = firstByKey.get(key)!;
        const own = owner(ids, firstEntry.t, live);
        if (!own) continue;
        alreadyFixed.add(key);
        const [sid, s] = own;
        const model = maxEntry.model || modelAt(s, firstEntry.t) || '';
        const k = `${Math.floor(firstEntry.t / HOUR) * HOUR}|${s.agent}|${model}|${s.taskId ?? ''}`;
        const delta: UsageCounts = {
          input: Math.max(0, maxEntry.c.input - firstEntry.c.input),
          output: Math.max(0, maxEntry.c.output - firstEntry.c.output),
          cacheRead: Math.max(0, maxEntry.c.cacheRead - firstEntry.c.cacheRead),
          cacheWrite: Math.max(0, maxEntry.c.cacheWrite - firstEntry.c.cacheWrite),
          reasoning: Math.max(0, maxEntry.c.reasoning - firstEntry.c.reasoning),
          requests: 0,
        };
        if (usageTotal(delta) > 0 || delta.reasoning > 0) {
          add((st.buckets[k] ??= zero()), delta);
          reconciled = true;
        }
        // Preserve active snapshot state for unsettled Claude sessions so subsequent streaming updates replace cleanly!
        if (!s.done) {
          (st.claudeSnapshots ??= {})[key] = { bucketKey: k, sessionId: sid, c: { ...maxEntry.c } };
          reconciled = true;
        }
      }
    }
    return reconciled;
  }

  // One-time migration for pre-upgrade usage.json: old Codex `event_msg/token_count` events were counted into
  // st.buckets without recording x2: keys in st.seen. Re-derive x2: keys strictly up to already-scanned byte offset
  // so MachineUsageEngine knows they are already owned by Shoal and never re-ingests them as shoal_backfill.
  function backfillCodexLegacyKeys(codexFiles: Map<string, string[]>, live: Set<string>): boolean {
    if (codexFiles.size === 0) return false;
    let addedKeys = false;
    for (const [f, ids] of codexFiles) {
      const fs0 = st.files[f];
      // Do NOT skip when fs0.records is true: mixed rollouts may have legacy token_count lines BEFORE token_usage_record!
      if (!fs0 || fs0.offset <= 0) continue;
      const limitOffset = fs0.offset;
      const dummyState: FileState = { offset: 0 };
      const res = streamPlainLinesSync(f, 0, (line, lineEndOffset) => {
        if (lineEndOffset > limitOffset) return;
        if (!line.includes('_tokens"') && !line.includes('"turn_context"') && !line.includes('"session_meta"') && !line.includes('"token_usage_record"')) return;
        let v: unknown;
        try { v = JSON.parse(line); } catch { return; }
        if (!isObj(v)) return;
        const hit = parseUsageLine(v, dummyState, f);
        if (!hit || !hit.key || !hit.key.startsWith('x2:') || !Number.isFinite(hit.t) || usageTotal(hit.c) === 0) return;
        if (!owner(ids, hit.t, live)) return;
        if (!seen.has(hit.key)) {
          seen.add(hit.key);
          seenDirty = true;
          addedKeys = true;
        }
      });
      if (res && dummyState.legacySeq && (!fs0.legacySeq || dummyState.legacySeq > fs0.legacySeq)) {
        fs0.legacySeq = dummyState.legacySeq;
        addedKeys = true;
      }
    }
    return addedKeys;
  }

  function scan() {
    lastScan = now();
    let changed = readEvents();
    if (syncStore()) changed = true;
    const live = new Set(o.source.sessions().filter(s => s.status !== 'exited').map(s => s.id));
    const byFile = new Map<string, string[]>();
    const claudeBackfillFiles = new Map<string, string[]>();
    const codexLegacyFiles = new Map<string, string[]>();
    const link = (f: string, id: string, map: Map<string, string[]> = byFile) => {
      const ids = map.get(f) ?? [];
      if (!ids.includes(id)) ids.push(id);
      map.set(f, ids);
    };
    const settled: [string, SessState][] = [];
    const incomplete = new Set<string>();
    const needCodexBackfill = !st.codexSubagentsBackfilled;
    const needCodexLegacyKeys = (st.codexLegacyKeysBackfillVer ?? 0) < 2;
    const needPiBackfill = !st.piBackfilled;
    const needClaudeSnapshotBackfill = !st.claudeSnapshotBackfilled;

    if (needPiBackfill) {
      for (const s of Object.values(st.sessions)) {
        if (s.agent !== 'pi') continue;
        delete s.done;
        for (const f of s.files) {
          if (st.files[f]) st.files[f].offset = 0;
        }
      }
      st.piBackfilled = true;
      changed = true;
    }

    for (const [id, s] of Object.entries(st.sessions)) {
      if (live.has(id)) delete s.done;
      if (needClaudeSnapshotBackfill && s.agent === 'claude') {
        for (const f of s.files) {
          link(f, id, claudeBackfillFiles);
          if (f.endsWith('.jsonl')) {
            const sub = path.join(f.slice(0, -'.jsonl'.length), 'subagents');
            try {
              for (const n of fs.readdirSync(sub).filter(x => x.endsWith('.jsonl'))) {
                link(path.join(sub, n), id, claudeBackfillFiles);
              }
            } catch { /* ignore */ }
          }
        }
      }
      if (needCodexLegacyKeys && s.agent === 'codex') {
        for (const f of s.files) {
          link(f, id, codexLegacyFiles);
          if (f.endsWith('.jsonl')) {
            for (const sf of findCodexSubagentFiles(f)) link(sf, id, codexLegacyFiles);
          }
        }
      }
      if (s.done && !(needCodexBackfill && s.agent === 'codex')) continue;
      // Only a complete scan may retire this session; unreadable files and partial lines need another attempt.
      if (now() > runEnd(id, s, live) + SETTLE) settled.push([id, s]);
      for (const f of s.files) {
        link(f, id);
        if (s.agent === 'claude' && f.endsWith('.jsonl')) {
          const sub = path.join(f.slice(0, -'.jsonl'.length), 'subagents');
          let names: string[] = [];
          try { names = fs.readdirSync(sub).filter(n => n.endsWith('.jsonl')); } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') incomplete.add(id);
          }
          for (const n of names) link(path.join(sub, n), id);
        } else if (s.agent === 'codex' && f.endsWith('.jsonl')) {
          for (const sf of findCodexSubagentFiles(f)) link(sf, id);
        }
      }
    }
    if (needCodexBackfill) {
      st.codexSubagentsBackfilled = true;
      changed = true;
    }
    if (needCodexLegacyKeys) {
      if (backfillCodexLegacyKeys(codexLegacyFiles, live)) changed = true;
      st.codexLegacyKeysBackfilled = true;
      st.codexLegacyKeysBackfillVer = 2;
      changed = true;
    }
    if (needClaudeSnapshotBackfill) {
      if (backfillClaudeSnapshots(claudeBackfillFiles, live)) changed = true;
      st.claudeSnapshotBackfilled = true;
      changed = true;
    }
    for (const [f, ids] of byFile) {
      const r = scanFile(f, ids, live);
      if (r.changed) changed = true;
      if (!r.complete) for (const id of ids) incomplete.add(id);
    }
    let newlySettled = false;
    for (const [id, s] of settled) if (!incomplete.has(id)) { s.done = true; changed = true; newlySettled = true; }
    if (newlySettled && st.claudeSnapshots) {
      for (const [key, snap] of Object.entries(st.claudeSnapshots)) {
        if (st.sessions[snap.sessionId]?.done) {
          delete st.claudeSnapshots[key];
          changed = true;
        }
      }
      if (Object.keys(st.claudeSnapshots).length === 0) delete st.claudeSnapshots;
    }
    if (newlySettled || !prunedInitial) {
      prunedInitial = true;
      if (pruneSettledSeen()) changed = true;
    }
    if (changed) {
      shoalGen++;
      st.shoalGen = shoalGen;
      for (const fn of changeListeners) {
        try { fn(shoalGen); } catch { /* ignore listener errors */ }
      }
    }
    if ((changed || savePending) && !save()) return;
    rotateEvents();
  }

  // Compact integer AGY per-step dedupe keys (`a:<file>:<step>`) into exact disjoint intervals `st.files[f].agyRanges`
  // once every session touching `<file>` is settled (`done: true`). Preserves exact step membership so even if `<file>`
  // is truncated and re-scanned from offset 0, counted steps are skipped while any never-counted step is still counted.
  function pruneSettledSeen(): boolean {
    if (seen.size === 0) return false;
    let hasAgyKeys = false;
    for (const k of seen) {
      if (k.startsWith('a:')) { hasAgyKeys = true; break; }
    }
    if (!hasAgyKeys) return false;
    const activeFiles = new Set<string>();
    for (const s of Object.values(st.sessions)) {
      if (!s.done) for (const f of s.files) activeFiles.add(f);
    }
    const pendingSteps = new Map<string, number[]>();
    const toDelete: string[] = [];
    for (const k of seen) {
      if (!k.startsWith('a:')) continue;
      const lastColon = k.lastIndexOf(':');
      if (lastColon <= 2) continue;
      const f = k.slice(2, lastColon);
      const stepStr = k.slice(lastColon + 1);
      if (!f || activeFiles.has(f) || !/^\d+$/.test(stepStr)) continue;
      if (!st.files[f]) continue;
      const stepNum = Number(stepStr);
      if (!Number.isSafeInteger(stepNum)) continue;
      const list = pendingSteps.get(f);
      if (list) list.push(stepNum);
      else pendingSteps.set(f, [stepNum]);
      toDelete.push(k);
    }
    if (!toDelete.length) return false;
    for (const [f, steps] of pendingSteps) {
      const fs0 = st.files[f];
      fs0.agyRanges = mergeStepsIntoRanges(fs0.agyRanges, steps);
    }
    for (const k of toDelete) seen.delete(k);
    seenDirty = true;
    return true;
  }

  function prepareStateForSave(): string {
    if (seenDirty || seen.size > SEEN_MAX) {
      let keep = [...seen];
      if (keep.length > SEEN_MAX) {
        // Protect active streaming Claude snapshot keys from LRU eviction
        const protectedKeys = new Set(Object.keys(st.claudeSnapshots ?? {}));
        const tail = keep.slice(-SEEN_MAX);
        const tailSet = new Set(tail);
        const rescued: string[] = [];
        for (const pk of protectedKeys) {
          if (seen.has(pk) && !tailSet.has(pk)) rescued.push(pk);
        }
        keep = rescued.length > 0 ? [...tail.slice(rescued.length), ...rescued] : tail;
        seen.clear();
        for (const k of keep) seen.add(k);
      }
      st.seen = keep;
      seenDirty = false;
    }
    return JSON.stringify(st);
  }

  function clearRetryTimer(): void {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function saveSync(): boolean {
    clearRetryTimer();
    syncGen++;
    asyncFailures = 0;
    const payload = prepareStateForSave();
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, payload);
      fs.renameSync(tmp, file);
      savePending = false;
      return true;
    } catch (e) {
      savePending = true;
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      console.error(`[usage] 写入 ${file} 失败：`, (e as Error).message);
      return false;
    }
  }

  function scheduleAsyncRetry(delayMs: number): void {
    if (retryTimer || writingAsync || !savePending) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      pumpAsyncSave();
    }, delayMs);
    retryTimer.unref?.();
  }

  function pumpAsyncSave(): void {
    if (writingAsync || !savePending || retryTimer) return;
    writingAsync = true;
    savePending = false;
    const gen = syncGen;
    const tmp = `${file}.tmp.${++asyncWriteSeq}`;
    const payload = prepareStateForSave();
    void (async () => {
      let failed = false;
      try {
        await fsp.writeFile(tmp, payload);
        if (gen !== syncGen) {
          await fsp.rm(tmp, { force: true }).catch(() => {});
          return;
        }
        // Check generation and commit rename synchronously in one turn so saveSync()/rotateEvents() cannot be overwritten.
        fs.renameSync(tmp, file);
        asyncFailures = 0;
      } catch (e) {
        failed = true;
        if (gen === syncGen) {
          savePending = true;
          asyncFailures++;
        }
        console.error(`[usage] 异步写入 ${file} 失败：`, (e as Error).message);
        await fsp.rm(tmp, { force: true }).catch(() => {});
      } finally {
        writingAsync = false;
        if (savePending) {
          if (failed) {
            const backoffMs = Math.min(30_000, 1_000 * 2 ** Math.min(asyncFailures - 1, 5));
            scheduleAsyncRetry(backoffMs);
          } else {
            pumpAsyncSave();
          }
        }
      }
    })();
  }

  function save(): boolean {
    if (!asyncSave) return saveSync();
    savePending = true;
    // Respect an active failure backoff timer; only timer expiry or explicit saveSync()/flushSync() should fire.
    if (!retryTimer) pumpAsyncSave();
    return true;
  }

  function flushSync(): void {
    clearRetryTimer();
    if (savePending || writingAsync) saveSync();
  }

  function report(from: number | null, to: number | null): UsageReport {
    if (now() - lastScan >= SCAN_MIN_MS) scan();
    const tasks = new Map(o.source.tasks().map(t => [t.id, t]));
    const projects = new Map(o.source.projects().map(p => [p.id, p]));
    const total = zero();
    const groups = { vendor: new Map<string, UsageRow>(), model: new Map<string, UsageRow>(), agent: new Map<string, UsageRow>(), task: new Map<string, UsageRow>(), project: new Map<string, UsageRow>() };
    const hours = new Map<number, { t: number } & UsageCounts>();
    let since: number | null = null;
    const row = (m: Map<string, UsageRow>, key: string, init: () => Omit<UsageRow, keyof UsageCounts | 'key'>) => {
      let r = m.get(key);
      if (!r) m.set(key, (r = { key, ...init(), ...zero() }));
      return r;
    };
    for (const [k, c] of Object.entries(st.buckets)) {
      const [h, agent0, model, taskId] = k.split('|');
      const hour = Number(h);
      const agent = agent0 as AgentKind;
      since = since === null ? hour : Math.min(since, hour);
      if ((from !== null && hour < from) || (to !== null && hour >= to)) continue;
      add(total, c);
      const vendor = vendorOf(model, agent);
      add(row(groups.vendor, vendor, () => ({ label: vendor })), c);
      add(row(groups.model, model, () => ({ label: model || '未知模型', vendor })), c);
      add(row(groups.agent, agent, () => ({ label: AGENT_LABEL[agent] ?? agent })), c);
      const live = tasks.get(taskId);
      const snap = st.tasks[taskId];
      const projectId = live?.projectId ?? snap?.projectId ?? '';
      const projectName = projects.get(projectId)?.name ?? st.projects[projectId] ?? '';
      const tr = row(groups.task, taskId, () => ({
        // Sessions seen only in events.jsonl: their task was deleted before usage.json first recorded it.
        label: live?.title ?? snap?.title ?? '已删除的任务（标题未记录）',
        project: projectName,
        ...(projectId ? { projectId } : {}),
        deleted: !live,
        agents: [],
      }));
      if (!tr.agents!.includes(agent)) tr.agents!.push(agent);
      add(tr, c);
      const pr = row(groups.project, projectId, () => ({ label: projectName || '未知项目', deleted: !projects.has(projectId), agents: [] }));
      if (!pr.agents!.includes(agent)) pr.agents!.push(agent);
      add(pr, c);
      add((hours.get(hour) ?? (hours.set(hour, { t: hour, ...zero() }), hours.get(hour)!)), c);
    }
    const sorted = (m: Map<string, UsageRow>) => [...m.values()].sort((a, b) => usageTotal(b) - usageTotal(a));
    return {
      from, to, since, scannedAt: lastScan, total,
      byVendor: sorted(groups.vendor), byModel: sorted(groups.model), byAgent: sorted(groups.agent),
      byTask: sorted(groups.task), byProject: sorted(groups.project),
      hours: [...hours.values()].sort((a, b) => a.t - b.t),
    };
  }

  function telemetry(force = false): TelemetrySummary {
    if (force || now() - lastScan >= SCAN_MIN_MS) scan();
    const liveTaskIds = new Set(o.source.tasks().map(t => t.id));
    const d = new Date(now());
    d.setHours(0, 0, 0, 0);
    const todayStart = d.getTime();
    const today = { ...zero(), tps: null as number | null, updatedAt: 0 };
    const byTask: Record<string, TaskMetrics> = {};

    for (const [k, c] of Object.entries(st.buckets)) {
      const [h, , , taskId] = k.split('|');
      const hour = Number(h);
      if (hour >= todayStart) add(today, c);
      if (taskId && liveTaskIds.has(taskId)) {
        const m = (byTask[taskId] ??= { ...zero(), tps: null, updatedAt: 0 });
        add(m, c);
      }
    }

    let latestTpsAt = 0;
    for (const [taskId, ts] of Object.entries(st.taskSpeed ?? {})) {
      const tps = calcTps(ts.samples);
      if (byTask[taskId]) {
        byTask[taskId].tps = tps;
        byTask[taskId].updatedAt = ts.updatedAt;
      }
      if (ts.updatedAt >= todayStart) {
        today.updatedAt = Math.max(today.updatedAt, ts.updatedAt);
        if (tps !== null && ts.updatedAt >= latestTpsAt) {
          latestTpsAt = ts.updatedAt;
          today.tps = tps;
        }
      }
    }
    return { byTask, today };
  }

  function contexts(): Record<string, SessionContext> {
    const out: Record<string, SessionContext> = {};
    const liveIds = new Set(o.source.sessions().map(s => s.id));
    for (const [sid, ctx] of liveContexts) {
      if (liveIds.has(sid)) out[sid] = ctx;
    }
    return out;
  }

  function taskSnapshot(taskId: string, from: number | null, to: number | null): UsageTaskSnapshot {
    if (now() - lastScan >= SCAN_MIN_MS) scan();
    const allTasks = o.source.tasks();
    const tasksById = new Map(allTasks.map(t => [t.id, t]));
    const projectsById = new Map(o.source.projects().map(p => [p.id, p]));
    const liveSessions = o.source.sessions();
    const liveIds = new Set(liveSessions.filter(s => s.status !== 'exited').map(s => s.id));

    const liveTask = tasksById.get(taskId);
    const snapTask = st.tasks[taskId];

    // Aggregate bucket totals for this task and related tasks
    const bucketTotal = zero();
    const agentsSet = new Set<AgentKind>();
    const modelsSet = new Set<string>();
    const taskTotals = new Map<string, { totalTokens: number; requests: number; agents: Set<AgentKind> }>();
    let sawBucket = false;

    for (const [k, c] of Object.entries(st.buckets)) {
      const [h, agent0, model, tid] = k.split('|');
      const hour = Number(h);
      const agent = agent0 as AgentKind;
      if (tid) {
        let agg = taskTotals.get(tid);
        if (!agg) { agg = { totalTokens: 0, requests: 0, agents: new Set() }; taskTotals.set(tid, agg); }
        agg.totalTokens += usageTotal(c);
        agg.requests += c.requests;
        agg.agents.add(agent);
      }
      if (tid !== taskId) continue;
      sawBucket = true;
      if ((from !== null && hour < from) || (to !== null && hour >= to)) continue;
      add(bucketTotal, c);
      agentsSet.add(agent);
      if (model) modelsSet.add(model);
    }

    // Collect sessions belonging to taskId and expand claude subagent files
    const taskSessions: UsageTaskSessionMeta[] = [];
    const referencedFiles = new Set<string>();

    const knownFiles = Object.keys(st.files);
    const expandFiles = (s: SessState): Array<{ path: string; isSubagent: boolean }> => {
      const out: Array<{ path: string; isSubagent: boolean }> = [];
      const seenF = new Set<string>();
      for (const f of s.files) {
        if (!seenF.has(f)) { seenF.add(f); out.push({ path: f, isSubagent: false }); }
        if (s.agent === 'claude' && f.endsWith('.jsonl')) {
          const subDir = normPath(path.join(f.slice(0, -'.jsonl'.length), 'subagents'));
          let names: string[] = [];
          try { names = fs.readdirSync(subDir).filter(n => n.endsWith('.jsonl')).sort(); } catch { /* ignore ENOENT */ }
          for (const n of names) {
            const sf = normPath(path.join(subDir, n));
            if (!seenF.has(sf)) { seenF.add(sf); out.push({ path: sf, isSubagent: true }); }
          }
          // Also retain previously scanned subagent files recorded in st.files even after CLI cleanup.
          const subPrefix = subDir.endsWith(path.sep) ? subDir : subDir + path.sep;
          const subPrefixLow = process.platform === 'win32' ? subPrefix.toLowerCase() : subPrefix;
          for (const kf of knownFiles) {
            const kfCmp = process.platform === 'win32' ? kf.toLowerCase() : kf;
            if (kfCmp.startsWith(subPrefixLow) && kfCmp.endsWith('.jsonl') && !seenF.has(kf)) {
              seenF.add(kf);
              out.push({ path: kf, isSubagent: true });
            }
          }
        } else if (s.agent === 'codex' && f.endsWith('.jsonl')) {
          for (const sf of findCodexSubagentFiles(f)) {
            if (!seenF.has(sf)) { seenF.add(sf); out.push({ path: sf, isSubagent: true }); }
          }
        }
      }
      return out;
    };

    const liveSessionsById = new Map(liveSessions.map(s => [s.id, s]));
    for (const [id, s] of Object.entries(st.sessions)) {
      if (s.taskId !== taskId) continue;
      const files = expandFiles(s);
      for (const f of files) referencedFiles.add(f.path);
      const liveMeta = liveSessionsById.get(id);
      const primaryRaw = liveMeta?.transcriptPath ?? s.files[0];
      taskSessions.push({
        id,
        agent: s.agent,
        taskId,
        start: s.start,
        end: runEnd(id, s, liveIds),
        lastAt: s.lastAt,
        models: [...s.models],
        ...(primaryRaw ? { primaryFile: normPath(primaryRaw) } : {}),
        files,
      });
    }
    taskSessions.sort((a, b) => a.start - b.start);

    // Map every referenced file to ALL sessions touching it (for exact owner() disambiguation).
    // Filter by referenced agents so inspecting an agy task never scans hundreds of unrelated claude/codex sessions.
    const referencedAgents = new Set<AgentKind>(taskSessions.map(s => s.agent));
    const fileOwners: UsageTaskSnapshot['fileOwners'] = {};
    for (const f of referencedFiles) fileOwners[f] = [];
    if (referencedFiles.size > 0) {
      for (const [id, s] of Object.entries(st.sessions)) {
        if (!referencedAgents.has(s.agent)) continue;
        const files = expandFiles(s);
        for (const f of files) {
          if (!referencedFiles.has(f.path)) continue;
          fileOwners[f.path].push({
            id,
            taskId: s.taskId,
            start: s.start,
            end: runEnd(id, s, liveIds),
            agent: s.agent,
            models: [...s.models],
          });
        }
      }
    }

    // Related delegated tasks (parent or children)
    const relatedTasks: UsageTaskSnapshot['relatedTasks'] = [];
    if (liveTask?.delegation?.parentTaskId) {
      const pid = liveTask.delegation.parentTaskId;
      const pt = tasksById.get(pid);
      const ps = st.tasks[pid];
      const agg = taskTotals.get(pid);
      if (pt || ps || agg) {
        relatedTasks.push({
          taskId: pid,
          relation: 'parent',
          title: pt?.title ?? ps?.title ?? '已删除的主任务',
          agents: agg ? [...agg.agents] : pt ? [pt.agent] : [],
          totalTokens: agg?.totalTokens ?? 0,
          requests: agg?.requests ?? 0,
          deleted: !pt,
        });
      }
    }
    for (const t of allTasks) {
      if (t.delegation?.parentTaskId !== taskId) continue;
      const agg = taskTotals.get(t.id);
      relatedTasks.push({
        taskId: t.id,
        relation: 'child',
        title: t.title,
        agents: agg && agg.agents.size ? [...agg.agents] : [t.agent],
        mode: t.delegation.mode,
        totalTokens: agg?.totalTokens ?? 0,
        requests: agg?.requests ?? 0,
        deleted: false,
      });
    }

    const projectId = liveTask?.projectId ?? snapTask?.projectId ?? '';
    const project = projectsById.get(projectId)?.name ?? st.projects[projectId] ?? '';
    const liveSess = liveTask?.sessionId && liveSessions.some(s => s.id === liveTask.sessionId)
      ? liveTask.sessionId
      : liveSessions.find(s => s.taskId === taskId)?.id ?? null;

    return {
      taskId,
      exists: Boolean(liveTask || snapTask || sawBucket || taskSessions.length > 0),
      title: liveTask?.title ?? snapTask?.title ?? '已删除的任务（标题未记录）',
      projectId,
      project,
      deleted: !liveTask,
      liveSessionId: liveSess,
      bucketTotal,
      agentsFromBuckets: [...agentsSet],
      modelsFromBuckets: [...modelsSet],
      sessions: taskSessions,
      fileOwners,
      relatedTasks,
    };
  }

  function ownershipSnapshot(forceScan = false): ShoalOwnershipSnapshot {
    if (forceScan || now() - lastScan >= SCAN_MIN_MS) scan();
    const liveIds = new Set(o.source.sessions().filter(s => s.status !== 'exited').map(s => s.id));
    const sessions: ShoalOwnershipSnapshot['sessions'] = {};
    const codexThreadSet = new Set<string>();
    for (const [id, s] of Object.entries(st.sessions)) {
      sessions[id] = {
        id,
        agent: s.agent,
        taskId: s.taskId,
        start: s.start,
        end: runEnd(id, s, liveIds),
        files: [...s.files],
        models: s.models.map(([at, m]) => [at, m]),
      };
      if (s.agent === 'codex') {
        for (const f of s.files) {
          const tid = extractCodexThreadId(f);
          if (tid) codexThreadSet.add(tid);
        }
      }
    }
    const knownFilePaths = Object.keys(st.files);
    const agyConvRanges: Record<string, [number, number][]> = {};
    for (const [f, fs0] of Object.entries(st.files)) {
      const tid = extractCodexThreadId(f);
      if (tid) codexThreadSet.add(tid);
      if (fs0.agyRanges?.length) {
        const cid = extractAgyConvId(f);
        const combined = [...(agyConvRanges[cid] ?? []), ...fs0.agyRanges.map(([a, b]): [number, number] => [a, b])];
        combined.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
        const merged: [number, number][] = [];
        for (const [a, b] of combined) {
          const last = merged.at(-1);
          if (!last || a > last[1] + 1) merged.push([a, b]);
          else if (b > last[1]) last[1] = b;
        }
        agyConvRanges[cid] = merged;
      }
    }
    const canonicalKeys = new Set<string>();
    for (const k of seen) canonicalKeys.add(normalizeLegacySeenKey(k));
    const buckets: Record<string, UsageCounts> = {};
    for (const [k, c] of Object.entries(st.buckets)) buckets[k] = { ...c };
    const tasks: Record<string, { title: string; projectId: string }> = {};
    for (const [k, v] of Object.entries(st.tasks)) tasks[k] = { ...v };
    const projects: Record<string, string> = { ...st.projects };
    const liveTaskMeta: Record<string, { title: string; projectId: string }> = {};
    for (const t of o.source.tasks()) liveTaskMeta[t.id] = { title: t.title, projectId: t.projectId };
    const liveProjectNames: Record<string, string> = {};
    for (const p of o.source.projects()) liveProjectNames[p.id] = p.name;

    return {
      shoalEpoch,
      shoalGen,
      scannedAt: lastScan,
      sessions,
      knownFilePaths,
      codexThreadIds: [...codexThreadSet],
      shoalKeys: [...canonicalKeys],
      agyConvRanges,
      buckets,
      tasks,
      projects,
      liveTaskMeta,
      liveProjectNames,
    };
  }

  function onScanChanged(fn: (gen: number) => void): () => void {
    changeListeners.add(fn);
    return () => changeListeners.delete(fn);
  }

  return { scan, report, telemetry, contexts, taskSnapshot, flushSync, ownershipSnapshot, onScanChanged, generation: () => shoalGen };
}

export type Usage = ReturnType<typeof createUsage>;
