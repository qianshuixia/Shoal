import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentKind,
  Card,
  SessionInfo,
  Task,
  TaskSearchIndexState,
  TaskSearchServerHit,
  TaskSearchServerResponse,
} from '../shared/protocol.ts';
import { agentLabel, cleanPreviewText, delegationHandle } from '../shared/protocol.ts';
import {
  extractSearchSnippet,
  matchTokenInText,
  normalizeSearchText,
  parseSearchQuery,
  TASK_SEARCH_QUERY_MAX,
  type TaskSearchKind,
  type TaskSearchScope,
} from '../shared/taskSearch.ts';
import type { SessionManager } from './sessions.ts';
import type { Store } from './store.ts';
import { cleanAgyUserInput } from './transcript.ts';

const INDEX_SCHEMA_VERSION = '1';
const DEFAULT_MAX_EXTRACTED_CHARS = 1_024_000; // 1 MB of pure extracted user/assistant text per file
const SUBAGENT_HEAD_PROBE_BYTES = 32 * 1024;
const DEFAULT_LIMIT = 80;
const DEFAULT_BUDGET_MS = 600;
const ACTIVE_SESSION_STAT_TTL_MS = 3_000;
const LIVE_HUGE_FILE_BYTES = 10 * 1024 * 1024; // 10 MB raw JSONL threshold for live-session search re-index cooldown
const LIVE_HUGE_REINDEX_COOLDOWN_MS = 15_000;
const BG_LIVE_REINDEX_COOLDOWN_MS = 5_000;
const MIN_STAGE1_QUERY_BUDGET_MS = 250;
const BG_START_DELAY_MS = 1_500;
const BG_PERIODIC_SYNC_MS = 45_000;
const BG_DEBOUNCE_SYNC_MS = 2_000;
const BG_FILE_YIELD_MS = 8;
const BG_COMMIT_BATCH = 10;
const STAGE2_YIELD_INTERVAL = 12;

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_SENDER_PARENT_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const SKIP_USER_PREFIX = ['<command-', '<local-command', '<system-reminder>', '<task-notification'];
const CLAUDE_COMPACT_SUMMARY_RE = /^This session is being continued from a previous conversation that ran out of context\./i;
const CORRUPT_SQLITE_RE = /corrupt|malformed|not a database|file is not a database|sqlite_corrupt|sqlite_notadb/i;
const MOBILE_PLACEHOLDER_NORM = normalizeSearchText('[本机路径]');

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const codePointLength = (s: string): number => Array.from(s).length;

function normalizeFileKey(file: string): string {
  const resolved = path.resolve(file.replace(/^\\\\\?\\/, ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

type FileStatProbe =
  | { kind: 'ok'; file: string; mtimeMs: number; size: number }
  | { kind: 'missing' }
  | { kind: 'error' };

async function probeFileStat(file: string | undefined): Promise<FileStatProbe> {
  if (!file) return { kind: 'missing' };
  try {
    const st = await fsp.stat(file);
    if (!st.isFile() || st.size === 0) return { kind: 'missing' };
    return { kind: 'ok', file, mtimeMs: Math.trunc(st.mtimeMs), size: st.size };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    return { kind: 'error' };
  }
}

async function statNonEmptyFile(file: string | undefined): Promise<{ file: string; mtimeMs: number; size: number } | undefined> {
  const probed = await probeFileStat(file);
  return probed.kind === 'ok' ? { file: probed.file, mtimeMs: probed.mtimeMs, size: probed.size } : undefined;
}

async function agyTranscriptPathAsync(id: string | null | undefined): Promise<string | undefined> {
  if (!id || !UUID_RE.test(id)) return undefined;
  const logsDir = path.join(
    process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    'brain', id, '.system_generated', 'logs',
  );
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const found = await statNonEmptyFile(path.join(logsDir, name));
    if (found) return found.file;
  }
  return undefined;
}

// Lightweight async parent-conversation probe for subagent-poisoned agy transcripts (reads <= 32KB head only).
async function probeAgyParentIdsAsync(file: string): Promise<string[]> {
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(file, 'r');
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

async function resolveTranscriptPathsAsync(session: SessionInfo | undefined): Promise<string[]> {
  if (!session) return [];
  const out: string[] = [];
  const addUnique = (p: string | undefined) => {
    if (p && !out.includes(p)) out.push(p);
  };

  const primary = (await statNonEmptyFile(session.transcriptPath))?.file;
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

// Fast pre-filtered JSONL line extractor: skips giant tool_result / progress / reasoning lines BEFORE JSON.parse.
function extractTranscriptLine(agent: AgentKind, line: string, out: string[]): void {
  const l = line.trim();
  if (!l || l[0] !== '{') return;

  if (agent === 'codex') {
    if (!l.includes('"response_item"') || !l.includes('"message"')) return;
  } else if (agent === 'agy') {
    if (!l.includes('"USER_INPUT"') && !l.includes('"PLANNER_RESPONSE"')) return;
  } else if (agent === 'claude') {
    if (!l.includes('"user"') && !l.includes('"assistant"')) return;
    if (l.includes('"file-history-snapshot"') || l.includes('"type":"progress"') || l.includes('"type": "progress"')) return;
    if (
      l.length > 400_000 &&
      (l.includes('"type":"tool_result"') || l.includes('"type": "tool_result"')) &&
      !l.includes('"type":"text"') &&
      !l.includes('"type": "text"')
    ) return;
  } else if (agent === 'pi') {
    if (!l.includes('"type":"message"') && !l.includes('"type": "message"')) return;
    if (!l.includes('"role":"user"') && !l.includes('"role": "user"') && !l.includes('"role":"assistant"') && !l.includes('"role": "assistant"')) return;
  } else if (agent !== 'fake') {
    return;
  }

  let v: unknown;
  try { v = JSON.parse(l); } catch { return; }
  if (!isObj(v)) return;

  if (agent === 'claude') {
    if (v.isSidechain === true) return;
    const message = isObj(v.message) ? v.message : {};
    const content = message.content;
    if (v.type === 'user') {
      if (v.isMeta === true || v.isCompactSummary === true) return;
      const parts = typeof content === 'string'
        ? [content]
        : Array.isArray(content)
          ? content.filter((b): b is Obj => isObj(b) && b.type === 'text').map(b => str(b.text))
          : [];
      const text = parts.join(' ').replace(/\s+/g, ' ').trim();
      if (text && !CLAUDE_COMPACT_SUMMARY_RE.test(text) && !SKIP_USER_PREFIX.some(p => text.startsWith(p))) {
        out.push(text);
      }
    } else if (v.type === 'assistant') {
      if (v.isApiErrorMessage === true || !Array.isArray(content)) return;
      for (const b of content) {
        if (isObj(b) && b.type === 'text') {
          const text = str(b.text).replace(/\s+/g, ' ').trim();
          if (text) out.push(text);
        }
      }
    }
  } else if (agent === 'codex') {
    if (v.type !== 'response_item' || !isObj(v.payload)) return;
    const p = v.payload;
    if (p.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant')) return;
    const text = (Array.isArray(p.content) ? p.content : [])
      .filter((b): b is Obj => isObj(b) && (b.type === 'input_text' || b.type === 'output_text'))
      .map(b => str(b.text))
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return;
    if (p.role === 'user' && (text.startsWith('# AGENTS.md instructions') || text.startsWith('<'))) return;
    out.push(text);
  } else if (agent === 'agy') {
    if (v.type === 'USER_INPUT') {
      if (v.source !== 'USER_EXPLICIT') return;
      const text = cleanAgyUserInput(str(v.content)).replace(/\s+/g, ' ').trim();
      if (text) out.push(text);
    } else if (v.type === 'PLANNER_RESPONSE') {
      const text = str(v.content).replace(/\s+/g, ' ').trim();
      if (text) out.push(text);
    }
  } else if (agent === 'pi') {
    if (v.type !== 'message' || !isObj(v.message)) return;
    const role = str(v.message.role);
    if (role !== 'user' && role !== 'assistant') return;
    const content = v.message.content;
    const parts = typeof content === 'string'
      ? [content]
      : Array.isArray(content)
        ? content.filter((b): b is Obj => isObj(b) && b.type === 'text').map(b => str(b.text))
        : [];
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (text) out.push(text);
  } else if (agent === 'fake') {
    if ((v.role === 'user' || v.role === 'assistant') && str(v.text)) {
      const text = str(v.text).replace(/\s+/g, ' ').trim();
      if (text) out.push(text);
    }
  }
}

function collectHeadAndTailTurns(lines: string[], maxChars: number): { text: string; omittedMiddle: boolean } {
  const totalLen = lines.reduce((sum, l) => sum + l.length + 1, 0);
  if (totalLen <= maxChars) {
    return { text: lines.join('\n'), omittedMiddle: false };
  }
  const headBudget = Math.max(1024, Math.floor(maxChars * 0.35));
  const tailBudget = Math.max(1024, maxChars - headBudget);

  const head: string[] = [];
  let headUsed = 0;
  let headCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (headUsed + line.length + 1 > headBudget) {
      if (headUsed === 0) head.push(line.slice(0, headBudget));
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
    if (tailUsed + line.length + 1 > tailBudget) {
      if (tailUsed === 0) tail.push(line.slice(-tailBudget));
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

async function streamExtractTranscriptAsync(
  agent: AgentKind,
  file: string,
  maxExtractedChars: number,
): Promise<{ rawText: string; omittedMiddle: boolean }> {
  const lines: string[] = [];
  const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 128 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      extractTranscriptLine(agent, line, lines);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  const collected = collectHeadAndTailTurns(lines, maxExtractedChars);
  return { rawText: collected.text, omittedMiddle: collected.omittedMiddle };
}

function taskSortStamp(t: Task): number {
  return Math.max(t.lastActiveAt ?? 0, t.phaseSince ?? 0, t.createdAt);
}

function isCorruptionError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return CORRUPT_SQLITE_RE.test(msg);
}

function setupSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS index_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const verRow = db.prepare(`SELECT value FROM index_meta WHERE key = 'schema_version'`).get() as { value?: string } | undefined;
  if (verRow?.value && verRow.value !== INDEX_SCHEMA_VERSION) {
    db.exec(`
      DROP TRIGGER IF EXISTS transcript_docs_ai;
      DROP TRIGGER IF EXISTS transcript_docs_ad;
      DROP TRIGGER IF EXISTS transcript_docs_au;
      DROP TABLE IF EXISTS transcript_fts;
      DROP TABLE IF EXISTS transcript_docs;
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_key TEXT NOT NULL UNIQUE,
      file_path TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL,
      omitted_middle INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL,
      content_norm TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(
      content_norm,
      content='transcript_docs',
      content_rowid='id',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS transcript_docs_ai AFTER INSERT ON transcript_docs BEGIN
      INSERT INTO transcript_fts(rowid, content_norm) VALUES (new.id, new.content_norm);
    END;
    CREATE TRIGGER IF NOT EXISTS transcript_docs_ad AFTER DELETE ON transcript_docs BEGIN
      INSERT INTO transcript_fts(transcript_fts, rowid, content_norm) VALUES ('delete', old.id, old.content_norm);
    END;
    CREATE TRIGGER IF NOT EXISTS transcript_docs_au AFTER UPDATE ON transcript_docs BEGIN
      INSERT INTO transcript_fts(transcript_fts, rowid, content_norm) VALUES ('delete', old.id, old.content_norm);
      INSERT INTO transcript_fts(rowid, content_norm) VALUES (new.id, new.content_norm);
    END;
  `);
  db.prepare(`INSERT OR REPLACE INTO index_meta(key, value) VALUES ('schema_version', ?)`).run(INDEX_SCHEMA_VERSION);
}

function initDatabase(dbPath: string): DatabaseSync {
  const openAndSetup = (targetPath: string): DatabaseSync => {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(targetPath);
      setupSchema(db);
      return db;
    } catch (err) {
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
      throw err;
    }
  };

  try {
    return openAndSetup(dbPath);
  } catch (err) {
    // Only delete and recreate on explicit database corruption; lock/busy/permission errors preserve the existing file and fall back to memory.
    if (dbPath !== ':memory:' && isCorruptionError(err)) {
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(`${dbPath}${suffix}`, { force: true }); } catch { /* ignore */ }
      }
      try {
        return openAndSetup(dbPath);
      } catch {
        return openAndSetup(':memory:');
      }
    }
    return openAndSetup(':memory:');
  }
}

function escapeFtsPhrase(term: string): string {
  const cleaned = term.replace(/\0/g, '').replace(/"/g, '""');
  return `"${cleaned}"`;
}

function pickBestSnippetLine(rawText: string, terms: readonly string[]): string {
  const lines = rawText.split('\n');
  let bestLine = '';
  let bestHits = 0;
  for (const line of lines) {
    const ln = normalizeSearchText(line);
    let count = 0;
    for (const term of terms) {
      if (ln.includes(term)) count++;
    }
    if (count > bestHits) {
      bestHits = count;
      bestLine = line;
      if (count === terms.length) break;
    }
  }
  return bestLine || rawText;
}

export interface TaskSearchOptions {
  limit?: number;
  timeBudgetMs?: number;
  scope?: TaskSearchScope;
  projectId?: string;
  agent?: string;
  kind?: TaskSearchKind;
  includeLocalPaths?: boolean;
  sanitize?: (text: string) => string;
  signal?: AbortSignal;
}

export interface TaskSearcherDeps {
  store: Store;
  sessions: SessionManager;
  stateDir?: string;
  maxExtractedChars?: number;
}

export interface TaskSearcher {
  search(rawQuery: string, opts?: TaskSearchOptions): Promise<TaskSearchServerResponse>;
  startBackgroundIndexing(): void;
  notifyTaskChanged(): void;
  syncNow(): Promise<void>;
  close(): void;
}

interface IndexedFileMeta {
  mtimeMs: number;
  size: number;
  omittedMiddle: boolean;
  hasContent: boolean;
  indexedAt: number;
}

interface SessionPathCacheEntry {
  transcriptPath?: string;
  nativeSessionId: string | null;
  checkedAt: number;
  live: boolean;
  paths: string[];
}

export function createTaskSearcher(deps: TaskSearcherDeps): TaskSearcher {
  const maxExtractedChars = deps.maxExtractedChars ?? DEFAULT_MAX_EXTRACTED_CHARS;
  const dbPath = deps.stateDir ? path.join(deps.stateDir, 'search-index.sqlite') : ':memory:';
  if (deps.stateDir) {
    try { fs.mkdirSync(deps.stateDir, { recursive: true }); } catch { /* ignore */ }
  }
  let db = initDatabase(dbPath);
  let closed = false;

  const indexedMeta = new Map<string, IndexedFileMeta>();

  const prepareStatements = (conn: DatabaseSync) => ({
    upsert: conn.prepare(`
      INSERT INTO transcript_docs(file_key, file_path, mtime_ms, size, omitted_middle, content, content_norm, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_key) DO UPDATE SET
        file_path = excluded.file_path,
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        omitted_middle = excluded.omitted_middle,
        content = excluded.content,
        content_norm = excluded.content_norm,
        updated_at = excluded.updated_at
    `),
    deleteByKey: conn.prepare(`DELETE FROM transcript_docs WHERE file_key = ?`),
    getByKey: conn.prepare(`SELECT content, omitted_middle FROM transcript_docs WHERE file_key = ?`),
  });

  let stmts = prepareStatements(db);

  const loadExistingMeta = () => {
    indexedMeta.clear();
    const existingRows = db
      .prepare(`SELECT file_key, mtime_ms, size, omitted_middle, length(content) AS len, updated_at FROM transcript_docs`)
      .all() as Array<{ file_key: string; mtime_ms: number; size: number; omitted_middle: number; len: number; updated_at: number }>;
    for (const r of existingRows) {
      indexedMeta.set(r.file_key, {
        mtimeMs: r.mtime_ms,
        size: r.size,
        omittedMiddle: r.omitted_middle !== 0,
        hasContent: (r.len ?? 0) > 0,
        indexedAt: r.updated_at ?? 0,
      });
    }
  };
  loadExistingMeta();

  const recoverFromRuntimeCorruption = (err: unknown) => {
    if (closed || !isCorruptionError(err)) return;
    try { db.close(); } catch { /* ignore */ }
    if (dbPath !== ':memory:') {
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(`${dbPath}${suffix}`, { force: true }); } catch { /* ignore */ }
      }
    }
    db = initDatabase(dbPath);
    stmts = prepareStatements(db);
    indexedMeta.clear();
  };

  const sessionPathCache = new Map<string, SessionPathCacheEntry>();
  const inFlightIndex = new Map<string, Promise<IndexedFileMeta | null>>();
  const serverCardNormCache = new WeakMap<Card, { raw: string; norm: string }>();
  const getServerCardNorm = (card: Card): string => {
    const raw = card.body;
    if (!raw) return '';
    const hit = serverCardNormCache.get(card);
    if (hit && hit.raw === raw) return hit.norm;
    const norm = normalizeSearchText(raw);
    serverCardNormCache.set(card, { raw, norm });
    return norm;
  };

  let bgRunning = false;
  let bgPending = false;
  let forceRefreshPaths = false;
  let bgStartTimer: ReturnType<typeof setTimeout> | null = null;
  let bgPeriodicTimer: ReturnType<typeof setInterval> | null = null;
  let bgDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let indexTotal = 0;
  let indexDone = 0;

  async function resolveSessionPathsCached(session: SessionInfo, forceRefresh = false): Promise<string[]> {
    const live = session.status !== 'exited';
    const cached = sessionPathCache.get(session.id);
    const now = Date.now();
    if (
      !forceRefresh &&
      cached &&
      cached.live === live &&
      cached.transcriptPath === session.transcriptPath &&
      cached.nativeSessionId === session.nativeSessionId &&
      (!live || now - cached.checkedAt < ACTIVE_SESSION_STAT_TTL_MS) &&
      (cached.paths.length > 0 || !live)
    ) {
      return cached.paths;
    }
    // Warm-boot fast path: non-agy exited sessions already present in SQLite avoid 1,000+ fs.stat() calls on first search.
    // agy sessions always run full parent-probe once per process so subagent-poisoned coordinator logs are never pruned.
    if (!forceRefresh && !live && session.agent !== 'agy' && session.transcriptPath) {
      const key = normalizeFileKey(session.transcriptPath);
      if (indexedMeta.has(key)) {
        const paths = [session.transcriptPath];
        sessionPathCache.set(session.id, {
          transcriptPath: session.transcriptPath,
          nativeSessionId: session.nativeSessionId,
          checkedAt: now,
          live,
          paths,
        });
        return paths;
      }
    }
    const paths = await resolveTranscriptPathsAsync(session);
    sessionPathCache.set(session.id, {
      transcriptPath: session.transcriptPath,
      nativeSessionId: session.nativeSessionId,
      checkedAt: now,
      live,
      paths,
    });
    return paths;
  }

  function deleteIndexedKey(key: string): void {
    if (closed) return;
    try {
      stmts.deleteByKey.run(key);
    } catch (err) {
      recoverFromRuntimeCorruption(err);
    }
    indexedMeta.delete(key);
  }

  async function indexFileIfNeeded(
    agent: AgentKind,
    file: string,
    opts?: { forceStat?: boolean; signal?: AbortSignal; allowHugeCooldown?: boolean; minCooldownMs?: number; maxWaitMs?: number },
  ): Promise<{ meta: IndexedFileMeta | null; missing?: boolean; timedOut?: boolean }> {
    if (closed || opts?.signal?.aborted) return { meta: null };
    const key = normalizeFileKey(file);
    const existing = indexedMeta.get(key);
    if (existing && !opts?.forceStat) {
      return { meta: existing };
    }
    const now = Date.now();
    if (existing && opts?.minCooldownMs && now - existing.indexedAt < opts.minCooldownMs) {
      return { meta: existing };
    }
    if (
      existing &&
      opts?.allowHugeCooldown &&
      existing.size >= LIVE_HUGE_FILE_BYTES &&
      now - existing.indexedAt < LIVE_HUGE_REINDEX_COOLDOWN_MS
    ) {
      return { meta: existing };
    }
    let work = inFlightIndex.get(key);
    if (!work) {
      // Never couple shared inFlightIndex work to a transient per-request AbortSignal so fast typing does not cancel indexing.
      work = (async (): Promise<IndexedFileMeta | null> => {
        try {
          const probed = await probeFileStat(file);
          if (closed) return null;
          if (probed.kind === 'missing') {
            // File genuinely disappeared or was truncated to empty: purge stale indexed content.
            if (indexedMeta.has(key)) deleteIndexedKey(key);
            return null;
          }
          if (probed.kind === 'error') {
            // Transient lock/permission error (e.g. EBUSY): preserve existing valid index entry.
            return indexedMeta.get(key) ?? null;
          }
          const cur = indexedMeta.get(key);
          if (cur && cur.mtimeMs === probed.mtimeMs && cur.size === probed.size) {
            return cur;
          }
          const extracted = await streamExtractTranscriptAsync(agent, probed.file, maxExtractedChars);
          if (closed) return null;
          const norm = normalizeSearchText(extracted.rawText);
          const stamped = Date.now();
          try {
            stmts.upsert.run(
              key,
              probed.file,
              probed.mtimeMs,
              probed.size,
              extracted.omittedMiddle ? 1 : 0,
              extracted.rawText,
              norm,
              stamped,
            );
          } catch (err) {
            recoverFromRuntimeCorruption(err);
            return indexedMeta.get(key) ?? null;
          }
          const meta: IndexedFileMeta = {
            mtimeMs: probed.mtimeMs,
            size: probed.size,
            omittedMiddle: extracted.omittedMiddle,
            hasContent: extracted.rawText.length > 0,
            indexedAt: stamped,
          };
          indexedMeta.set(key, meta);
          return meta;
        } catch {
          return indexedMeta.get(key) ?? null;
        } finally {
          inFlightIndex.delete(key);
        }
      })();
      inFlightIndex.set(key, work);
    }

    const sig = opts?.signal;
    const maxWaitMs = opts?.maxWaitMs;
    if (!sig && (maxWaitMs === undefined || maxWaitMs <= 0)) {
      const meta = await work;
      return { meta, missing: !meta && !indexedMeta.has(key) };
    }
    return new Promise<{ meta: IndexedFileMeta | null; missing?: boolean; timedOut?: boolean }>((resolve) => {
      if (sig?.aborted) {
        resolve({ meta: indexedMeta.get(key) ?? null });
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (val: { meta: IndexedFileMeta | null; missing?: boolean; timedOut?: boolean }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        sig?.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => done({ meta: indexedMeta.get(key) ?? null });
      sig?.addEventListener('abort', onAbort, { once: true });
      if (maxWaitMs !== undefined && maxWaitMs > 0) {
        timer = setTimeout(() => done({ meta: indexedMeta.get(key) ?? null, timedOut: true }), maxWaitMs);
        timer.unref?.();
      }
      void work.then(
        (res) => done({ meta: res, missing: !res && !indexedMeta.has(key) }),
        () => done({ meta: indexedMeta.get(key) ?? null }),
      );
    });
  }

  function currentIndexState(tasksCountWithTranscript?: number, indexedCount?: number): TaskSearchIndexState {
    const total = tasksCountWithTranscript ?? indexTotal;
    const indexed = indexedCount ?? Math.min(indexDone, total);
    return {
      indexed,
      total,
      indexing: bgRunning,
    };
  }

  async function runBackgroundSync(): Promise<void> {
    if (closed) return;
    if (bgRunning) {
      bgPending = true;
      return;
    }
    bgRunning = true;
    bgPending = false;
    const forcePaths = forceRefreshPaths;
    forceRefreshPaths = false;
    try {
      if (forcePaths) sessionPathCache.clear();
      const regularTasks = deps.store.tasks().filter((t) => !t.roomId);
      const allSessions = deps.sessions.list();
      const sessionsById = new Map(allSessions.map((s) => [s.id, s]));
      const sessionsByTask = new Map<string, SessionInfo[]>();
      for (const s of allSessions) {
        const list = sessionsByTask.get(s.taskId);
        if (list) list.push(s);
        else sessionsByTask.set(s.taskId, [s]);
      }

      const sortedTasks = [...regularTasks].sort((a, b) => {
        const aa = a.phase === 'archived' ? 1 : 0;
        const bb = b.phase === 'archived' ? 1 : 0;
        if (aa !== bb) return aa - bb;
        return taskSortStamp(b) - taskSortStamp(a);
      });

      const liveKeys = new Set<string>();
      const jobs: Array<{ agent: AgentKind; file: string; key: string; live: boolean }> = [];

      for (let ti = 0; ti < sortedTasks.length; ti++) {
        if (closed) return;
        const task = sortedTasks[ti];
        const current = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
        const candidates: SessionInfo[] = [];
        if (current) candidates.push(current);
        const extra = sessionsByTask.get(task.id);
        if (extra) {
          for (const s of extra) if (s.id !== current?.id) candidates.push(s);
        }
        for (const sess of candidates) {
          // Background sync verifies paths on disk (including archived/exited sessions & agy parents) so moved/deleted files stay fresh.
          const paths = await resolveSessionPathsCached(sess, forcePaths || sess.status !== 'exited');
          const isLive = sess.status !== 'exited';
          for (const tp of paths) {
            const key = normalizeFileKey(tp);
            if (liveKeys.has(key)) continue;
            liveKeys.add(key);
            jobs.push({ agent: sess.agent ?? task.agent, file: tp, key, live: isLive });
          }
        }
        if (ti > 0 && ti % 25 === 0) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }

      indexTotal = jobs.length;
      let done = 0;
      let dirtyCount = 0;
      for (let ji = 0; ji < jobs.length; ji++) {
        if (closed) return;
        const job = jobs[ji];
        const already = indexedMeta.get(job.key);
        const prevMtime = already?.mtimeMs;
        const prevSize = already?.size;
        const res = await indexFileIfNeeded(job.agent, job.file, {
          forceStat: true,
          allowHugeCooldown: !forcePaths && job.live,
          minCooldownMs: !forcePaths && job.live ? BG_LIVE_REINDEX_COOLDOWN_MS : undefined,
        });
        if (res.missing) {
          // Only prune from liveKeys when source file genuinely disappeared (ENOENT), never on transient EBUSY locks.
          liveKeys.delete(job.key);
        } else if (res.meta && (res.meta.mtimeMs !== prevMtime || res.meta.size !== prevSize)) {
          dirtyCount++;
          if (dirtyCount % BG_COMMIT_BATCH === 0) {
            await new Promise<void>((r) => setTimeout(r, BG_FILE_YIELD_MS));
          } else {
            await new Promise<void>((r) => setImmediate(r));
          }
        } else if (ji > 0 && ji % 25 === 0) {
          await new Promise<void>((r) => setImmediate(r));
        }
        done++;
        indexDone = done;
      }

      // Prune orphaned index rows whose sessions/tasks were permanently removed or whose source files disappeared.
      if (!closed) {
        for (const key of [...indexedMeta.keys()]) {
          if (!liveKeys.has(key)) {
            deleteIndexedKey(key);
          }
        }
        for (const sid of [...sessionPathCache.keys()]) {
          if (!sessionsById.has(sid)) sessionPathCache.delete(sid);
        }
      }
    } finally {
      bgRunning = false;
      if (bgPending && !closed) {
        bgPending = false;
        setTimeout(() => { void runBackgroundSync(); }, 250).unref();
      }
    }
  }

  // Stage 1: Lightweight key-only SQL query scoped to `allowedKeys` via `json_each` — NEVER pulls full document text into V8!
  function queryCandidateKeys(
    missingTerms: readonly string[],
    allowedKeys: ReadonlySet<string>,
    hasSanitizer: boolean,
  ): Set<string> {
    if (closed || !missingTerms.length || !allowedKeys.size) return new Set();

    // Mobile post-sanitization parity: only widen to full Stage-2 sanitized scan when the query explicitly targets
    // the `[本机路径]` placeholder (contains `[` / `]` or equals `本机路径`), avoiding unnecessary slowdowns on ordinary terms like `路径`.
    if (
      hasSanitizer &&
      missingTerms.some(
        (t) => (t.includes('[') || t.includes(']') || t === '本机路径') && MOBILE_PLACEHOLDER_NORM.includes(t),
      )
    ) {
      return new Set(allowedKeys);
    }

    // Use Unicode code-point length (not UTF-16 length) so emoji/surrogate pairs like `😀a` (2 code points) don't enter FTS5 trigram.
    const ftsTerms = missingTerms.filter((t) => codePointLength(t) >= 3);
    const allowedJson = JSON.stringify([...allowedKeys]);
    const out = new Set<string>();

    let usedFts = false;
    if (ftsTerms.length > 0) {
      const ftsQuery = ftsTerms.map(escapeFtsPhrase).join(' AND ');
      const instrClauses = missingTerms.map(() => `instr(d.content_norm, ?) > 0`).join(' AND ');
      try {
        const rows = db
          .prepare(`
            SELECT d.file_key
            FROM transcript_fts f
            JOIN transcript_docs d ON d.id = f.rowid
            WHERE transcript_fts MATCH ?
              AND d.file_key IN (SELECT value FROM json_each(?))
              AND ${instrClauses}
          `)
          .all(ftsQuery, allowedJson, ...missingTerms) as Array<{ file_key: string }>;
        for (const r of rows) out.add(r.file_key);
        usedFts = true;
      } catch (err) {
        recoverFromRuntimeCorruption(err);
        usedFts = false;
      }
    }

    if (!usedFts && !closed) {
      const instrClauses = missingTerms.map(() => `instr(content_norm, ?) > 0`).join(' AND ');
      try {
        const rows = db
          .prepare(`
            SELECT file_key
            FROM transcript_docs
            WHERE file_key IN (SELECT value FROM json_each(?))
              AND ${instrClauses}
          `)
          .all(allowedJson, ...missingTerms) as Array<{ file_key: string }>;
        for (const r of rows) out.add(r.file_key);
      } catch (err) {
        recoverFromRuntimeCorruption(err);
      }
    }

    return out;
  }

  return {
    startBackgroundIndexing() {
      if (closed || bgStartTimer || bgPeriodicTimer) return;
      bgStartTimer = setTimeout(() => {
        bgStartTimer = null;
        void runBackgroundSync();
      }, BG_START_DELAY_MS);
      bgStartTimer.unref();
      bgPeriodicTimer = setInterval(() => {
        void runBackgroundSync();
      }, BG_PERIODIC_SYNC_MS);
      bgPeriodicTimer.unref();
    },

    notifyTaskChanged() {
      if (closed) return;
      forceRefreshPaths = true;
      if (bgDebounceTimer) clearTimeout(bgDebounceTimer);
      bgDebounceTimer = setTimeout(() => {
        bgDebounceTimer = null;
        void runBackgroundSync();
      }, BG_DEBOUNCE_SYNC_MS);
      bgDebounceTimer.unref();
    },

    async syncNow() {
      if (closed) return;
      forceRefreshPaths = true;
      await runBackgroundSync();
    },

    close() {
      if (closed) return;
      closed = true;
      if (bgStartTimer) clearTimeout(bgStartTimer);
      if (bgPeriodicTimer) clearInterval(bgPeriodicTimer);
      if (bgDebounceTimer) clearTimeout(bgDebounceTimer);
      bgStartTimer = null;
      bgPeriodicTimer = null;
      bgDebounceTimer = null;
      try { db.close(); } catch { /* ignore */ }
    },

    async search(rawQuery, opts = {}) {
      const query = rawQuery.trim().slice(0, TASK_SEARCH_QUERY_MAX);
      if (closed) {
        return { query, hits: [], scanned: 0, truncated: true, indexState: currentIndexState() };
      }
      const parsed = parseSearchQuery(query);
      const terms = parsed.terms;
      if (!terms.length || (!terms.some((t) => CJK_RE.test(t) || t.length >= 2) && parsed.fullTextNorm.length < 2)) {
        return { query, hits: [], scanned: 0, truncated: false, indexState: currentIndexState() };
      }

      const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, 120));
      const budgetMs = opts.timeBudgetMs ?? DEFAULT_BUDGET_MS;
      const rawScope: TaskSearchScope = opts.scope === 'active' || opts.scope === 'archived' ? opts.scope : 'all';
      const scope: TaskSearchScope = parsed.scopeOverride ?? rawScope;
      const kind: TaskSearchKind = parsed.kindOverride ?? (opts.kind === 'main' || opts.kind === 'delegated' ? opts.kind : 'all');
      const projectIdFilter = opts.projectId?.trim() || '';
      const agentFilterProp = opts.agent ? normalizeSearchText(opts.agent.trim()) : '';
      const includeLocalPaths = opts.includeLocalPaths ?? true;
      const sanitize = opts.sanitize;
      const signal = opts.signal;
      const deadline = Date.now() + budgetMs;

      if (signal?.aborted) {
        return { query, hits: [], scanned: 0, truncated: true, indexState: currentIndexState() };
      }

      const projectsById = new Map(deps.store.projects().map((p) => [p.id, p]));
      const allSessions = deps.sessions.list();
      const sessionsById = new Map(allSessions.map((s) => [s.id, s]));
      const sessionsByTask = new Map<string, SessionInfo[]>();
      for (const s of allSessions) {
        const list = sessionsByTask.get(s.taskId);
        if (list) list.push(s);
        else sessionsByTask.set(s.taskId, [s]);
      }

      const cardsByTask = new Map<string, Card[]>();
      for (const c of deps.store.cards()) {
        if (!c.body) continue;
        const arr = cardsByTask.get(c.taskId);
        if (arr) arr.push(c);
        else cardsByTask.set(c.taskId, [c]);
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
          if (scope === 'archived' && t.phase !== 'archived') return false;
          if (scope === 'active' && !isTaskActive(t)) return false;
          if (kind === 'main' && t.delegation) return false;
          if (kind === 'delegated' && !t.delegation) return false;
          if (projectIdFilter && t.projectId !== projectIdFilter) return false;

          const project = projectsById.get(t.projectId);
          if (parsed.projectFilters.length > 0) {
            if (!project) return false;
            for (const pf of parsed.projectFilters) {
              const nameMatch = project.name ? matchTokenInText(pf, project.name, true) : false;
              const pathMatch = includeLocalPaths && project.path ? matchTokenInText(pf, project.path, false) : false;
              if (!nameMatch && !pathMatch) return false;
            }
          }

          const currentSession = t.sessionId ? sessionsById.get(t.sessionId) : undefined;
          const effAgent = currentSession?.agent ?? t.agent;
          if (agentFilterProp && effAgent.toLowerCase() !== agentFilterProp) return false;
          if (parsed.agentFilters.length > 0) {
            const aText = [effAgent, agentLabel(effAgent), t.model ?? ''].filter(Boolean).join(' ');
            for (const af of parsed.agentFilters) {
              if (effAgent.toLowerCase() !== af && !matchTokenInText(af, aText, false)) return false;
            }
          }
          return true;
        })
        .sort((a, b) => {
          const aa = a.phase === 'archived' ? 1 : 0;
          const bb = b.phase === 'archived' ? 1 : 0;
          if (aa !== bb) return aa - bb;
          return taskSortStamp(b) - taskSortStamp(a);
        });

      const scrub = (text: string): string => (sanitize ? sanitize(text) : text);

      interface PendingTranscriptTask {
        task: Task;
        orderIdx: number;
        missingFromMeta: string[];
        missingTranscriptOnly: string[];
        candidateSessions: SessionInfo[];
        fileKeys: string[];
        unindexedFiles: Array<{ agent: AgentKind; file: string; key: string; live: boolean }>;
      }

      const cardHitsByOrder = new Map<number, TaskSearchServerHit>();
      const pendingByOrder = new Map<number, PendingTranscriptTask>();
      const pendingTasks: PendingTranscriptTask[] = [];
      let scanned = 0;
      let truncated = false;

      // 1. Fast metadata + card pass (pure memory).
      for (let i = 0; i < tasks.length; i++) {
        if (signal?.aborted) {
          truncated = true;
          break;
        }
        const task = tasks[i];
        scanned++;

        const project = projectsById.get(task.projectId);
        const currentSession = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
        const parentTask = task.delegation ? tasksById.get(task.delegation.parentTaskId) : undefined;

        const titleSafe = scrub(task.title);
        const projectNameSafe = project?.name ?? '';
        const lastPromptSafe = scrub(cleanPreviewText(task.lastPrompt ?? ''));
        const briefSafe = scrub(task.delegation?.brief ?? '');
        const promptSafe = scrub(cleanPreviewText(task.prompt ?? ''));
        const parentTitleSafe = parentTask?.title ? scrub(parentTask.title) : '';
        const rawCards = cardsByTask.get(task.id) ?? [];
        const cardListSafe = sanitize ? rawCards.map((c) => sanitize(c.body)) : null;
        const cardNorm = sanitize
          ? (cardListSafe!.length ? normalizeSearchText(cardListSafe!.join('\n')) : '')
          : (rawCards.length === 1 ? getServerCardNorm(rawCards[0]) : rawCards.length > 1 ? rawCards.map(getServerCardNorm).join('\n') : '');

        const conciseFields = [titleSafe, projectNameSafe, lastPromptSafe, briefSafe, parentTitleSafe].filter(Boolean);
        const exactMetaParts = [
          promptSafe,
          task.agent,
          currentSession?.agent ?? '',
          task.model ?? '',
          currentSession?.nativeSessionId ?? '',
          delegationHandle(task.id),
          task.id,
          task.sessionId ?? '',
          ...(includeLocalPaths && project?.path ? [project.path] : []),
        ].filter(Boolean);
        const exactMetaNorm = normalizeSearchText([...conciseFields, ...exactMetaParts].join('\n'));

        const termInMeta = (term: string): boolean =>
          exactMetaNorm.includes(term) || conciseFields.some((f) => matchTokenInText(term, f, true));
        const termInCard = (term: string): boolean => Boolean(cardNorm && cardNorm.includes(term));

        const missingFromMeta = terms.filter((term) => !termInMeta(term));
        if (missingFromMeta.length === 0) continue;

        if (missingFromMeta.every(termInCard)) {
          const snippetSource = sanitize
            ? (cardListSafe!.find((b) => missingFromMeta.some((term) => normalizeSearchText(b).includes(term))) ?? cardListSafe!.join('\n'))
            : (rawCards.find((c) => missingFromMeta.some((term) => getServerCardNorm(c).includes(term)))?.body ?? rawCards.map((c) => c.body).join('\n'));
          const snippet = extractSearchSnippet(snippetSource, terms, 100).snippet;
          if (snippet) {
            cardHitsByOrder.set(i, { taskId: task.id, source: 'card', snippet });
          }
          continue;
        }

        const missingTranscriptOnly = missingFromMeta.filter((t) => !termInCard(t));
        const candidateSessions: SessionInfo[] = [];
        if (currentSession) candidateSessions.push(currentSession);
        const extra = sessionsByTask.get(task.id);
        if (extra) {
          for (const s of extra) {
            if (s.id !== currentSession?.id) candidateSessions.push(s);
          }
        }
        if (candidateSessions.length > 0) {
          const pt: PendingTranscriptTask = {
            task,
            orderIdx: i,
            missingFromMeta,
            missingTranscriptOnly,
            candidateSessions,
            fileKeys: [],
            unindexedFiles: [],
          };
          pendingTasks.push(pt);
          pendingByOrder.set(i, pt);
        }
      }

      if (signal?.aborted || closed) {
        return { query, hits: [], scanned, truncated: true, indexState: currentIndexState() };
      }

      // 2. Resolve transcript file keys for pending tasks (cached in memory for archived sessions).
      let totalFilesSeen = 0;
      let alreadyIndexedFiles = 0;
      const seenFilesForCount = new Set<string>();

      for (let pi = 0; pi < pendingTasks.length; pi++) {
        if (signal?.aborted || closed || Date.now() > deadline) {
          truncated = true;
          break;
        }
        const pt = pendingTasks[pi];
        const seenKeys = new Set<string>();
        for (const sess of pt.candidateSessions) {
          const paths = await resolveSessionPathsCached(sess, false);
          if (signal?.aborted || closed || Date.now() > deadline) {
            truncated = true;
            break;
          }
          const isLive = sess.status !== 'exited';
          for (const tp of paths) {
            const key = normalizeFileKey(tp);
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            pt.fileKeys.push(key);
            const isIndexed = indexedMeta.has(key);
            if (!seenFilesForCount.has(key)) {
              seenFilesForCount.add(key);
              totalFilesSeen++;
              if (isIndexed) alreadyIndexedFiles++;
            }
            if (!isIndexed || isLive) {
              pt.unindexedFiles.push({ agent: sess.agent ?? pt.task.agent, file: tp, key, live: isLive });
            }
          }
        }
      }

      // 3. Lazily index any unindexed or live-session files within a dedicated sub-budget so one slow live log
      //    NEVER starves Stage-1/Stage-2 querying of already-indexed transcripts!
      let unindexedRemaining = false;
      const refreshDeadline = Math.max(Date.now() + 80, deadline - MIN_STAGE1_QUERY_BUDGET_MS);
      const attemptedKeys = new Set<string>();
      for (const pt of pendingTasks) {
        for (const u of pt.unindexedFiles) {
          if (attemptedKeys.has(u.key)) continue;
          const remainingRefreshMs = refreshDeadline - Date.now();
          if (signal?.aborted || closed || remainingRefreshMs <= 0) {
            unindexedRemaining = true;
            truncated = true;
            break;
          }
          attemptedKeys.add(u.key);
          const wasIndexed = indexedMeta.has(u.key);
          const res = await indexFileIfNeeded(u.agent, u.file, {
            forceStat: true,
            signal,
            allowHugeCooldown: u.live && wasIndexed,
            maxWaitMs: remainingRefreshMs,
          });
          if (signal?.aborted || closed) {
            if (!wasIndexed && !indexedMeta.has(u.key)) unindexedRemaining = true;
            truncated = true;
            break;
          }
          if (res.timedOut) {
            unindexedRemaining = true;
            truncated = true;
            break;
          }
          if (!wasIndexed && res.meta) alreadyIndexedFiles++;
        }
        if (unindexedRemaining) break;
      }

      // Always reserve a guaranteed query budget for already-indexed SQLite rows even if lazy refresh timed out.
      const queryDeadline = Math.max(deadline, Date.now() + MIN_STAGE1_QUERY_BUDGET_MS);

      // 4. Stage-1 key-only SQLite queries (grouped by unique missing-terms signature; zero full-body transfer!).
      const groups = new Map<string, { terms: string[]; allowedKeys: Set<string> }>();
      const taskGroupKey = new Map<number, string>();
      for (const pt of pendingTasks) {
        if (!pt.fileKeys.length) continue;
        const gKey = pt.missingTranscriptOnly.join('\0');
        taskGroupKey.set(pt.orderIdx, gKey);
        let group = groups.get(gKey);
        if (!group) {
          group = { terms: pt.missingTranscriptOnly, allowedKeys: new Set() };
          groups.set(gKey, group);
        }
        for (const fk of pt.fileKeys) group.allowedKeys.add(fk);
      }

      const matchedKeysByGroup = new Map<string, Set<string>>();
      for (const [gKey, group] of groups) {
        if (signal?.aborted || closed || Date.now() > queryDeadline) {
          truncated = true;
          break;
        }
        matchedKeysByGroup.set(gKey, queryCandidateKeys(group.terms, group.allowedKeys, Boolean(sanitize)));
      }

      // 5. Stage-2 priority-ordered lazy fetch: read ONLY 1 row's `content` per winning candidate via `stmts.getByKey`,
      //    stop immediately once `limit` valid hits are collected, and yield periodically to keep the event loop smooth.
      const orderedIndices = [...new Set([...cardHitsByOrder.keys(), ...pendingByOrder.keys()])].sort((a, b) => a - b);
      const hits: TaskSearchServerHit[] = [];
      let sawOmittedMiddleOnMiss = false;
      let fetchedCount = 0;

      for (const orderIdx of orderedIndices) {
        if (signal?.aborted || closed) {
          truncated = true;
          break;
        }

        const cardHit = cardHitsByOrder.get(orderIdx);
        if (cardHit) {
          if (hits.length >= limit) {
            truncated = true;
            break;
          }
          hits.push(cardHit);
          continue;
        }

        const pt = pendingByOrder.get(orderIdx);
        if (!pt || !pt.fileKeys.length) continue;
        const gKey = taskGroupKey.get(orderIdx);
        const groupMatched = gKey ? matchedKeysByGroup.get(gKey) : undefined;
        const candidateKeys = groupMatched ? pt.fileKeys.filter((fk) => groupMatched.has(fk)) : [];

        if (!candidateKeys.length) {
          if (pt.fileKeys.some((fk) => indexedMeta.get(fk)?.omittedMiddle)) {
            sawOmittedMiddleOnMiss = true;
          }
          continue;
        }

        if (hits.length >= limit) {
          // For desktop (no sanitizer), a matched candidate key guarantees another valid hit past `limit`.
          if (!sanitize) {
            truncated = true;
            break;
          }
          // For mobile, verify whether at least one remaining candidate survives sanitization before marking truncated.
        }

        if (Date.now() > queryDeadline) {
          truncated = true;
          break;
        }

        let matchedSnippet = '';
        let taskSawOmitted = pt.fileKeys.some((fk) => indexedMeta.get(fk)?.omittedMiddle);

        for (const fk of candidateKeys) {
          if (signal?.aborted || closed || Date.now() > queryDeadline) {
            truncated = true;
            break;
          }
          if (fetchedCount > 0 && fetchedCount % STAGE2_YIELD_INTERVAL === 0) {
            await new Promise<void>((r) => setImmediate(r));
            if (signal?.aborted || closed || Date.now() > queryDeadline) {
              truncated = true;
              break;
            }
          }
          fetchedCount++;
          let row: { content: string; omitted_middle: number } | undefined;
          try {
            row = stmts.getByKey.get(fk) as { content: string; omitted_middle: number } | undefined;
          } catch (err) {
            recoverFromRuntimeCorruption(err);
            row = undefined;
          }
          if (!row?.content) continue;
          if (row.omitted_middle) taskSawOmitted = true;

          // Mobile security invariant: scrub content BEFORE confirming match and BEFORE extracting snippet (zero path-oracle leaks).
          const effectiveRaw = sanitize ? sanitize(row.content) : row.content;
          if (sanitize) {
            const safeNorm = normalizeSearchText(effectiveRaw);
            if (!pt.missingTranscriptOnly.every((t) => safeNorm.includes(t))) continue;
          }
          const bestLine = pickBestSnippetLine(effectiveRaw, pt.missingTranscriptOnly);
          const sn = extractSearchSnippet(bestLine, terms, 100).snippet;
          if (sn) {
            matchedSnippet = sn;
            break;
          }
        }

        if (matchedSnippet) {
          if (hits.length >= limit) {
            truncated = true;
            break;
          }
          hits.push({ taskId: pt.task.id, source: 'transcript', snippet: matchedSnippet });
        } else if (taskSawOmitted) {
          sawOmittedMiddleOnMiss = true;
        }
      }

      if (sawOmittedMiddleOnMiss && hits.length < limit) {
        truncated = true;
      }

      const state = currentIndexState(
        Math.max(indexTotal, totalFilesSeen),
        Math.max(indexDone, alreadyIndexedFiles),
      );
      if (unindexedRemaining && !bgRunning && deps.stateDir) {
        void runBackgroundSync();
      }

      return { query, hits, scanned, truncated, indexState: state };
    },
  };
}
