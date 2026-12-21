import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type { AgentKind, Settings, UsageCompleteness, UsageCounts } from '../shared/protocol.ts';
import { usageTotal } from '../shared/protocol.ts';
import { detectCustomCodex, resolveCustomCodexHomes } from './cliRegistry.ts';

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
export const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export const zeroCounts = (): UsageCounts => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  requests: 0,
});

export function addCounts(a: UsageCounts, b: UsageCounts): void {
  a.input += b.input;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
  a.reasoning += b.reasoning;
  a.requests += b.requests;
  if (b.unallocated) a.unallocated = (a.unallocated ?? 0) + b.unallocated;
}

export function subtractCounts(a: UsageCounts, b: UsageCounts): void {
  a.input = Math.max(0, a.input - b.input);
  a.output = Math.max(0, a.output - b.output);
  a.cacheRead = Math.max(0, a.cacheRead - b.cacheRead);
  a.cacheWrite = Math.max(0, a.cacheWrite - b.cacheWrite);
  a.reasoning = Math.max(0, a.reasoning - b.reasoning);
  a.requests = Math.max(0, a.requests - b.requests);
  if (a.unallocated || b.unallocated) {
    a.unallocated = Math.max(0, (a.unallocated ?? 0) - (b.unallocated ?? 0));
  }
}

export interface OwnerWindow {
  id: string;
  agent: AgentKind;
  taskId?: string;
  start: number;
  end: number;
  models: [number, string][];
}

/** Shared pure ownership attribution: returns latest-started Shoal session window covering timestamp `t`. */
export function findSessionOwner(windows: readonly OwnerWindow[], t: number): OwnerWindow | null {
  let best: OwnerWindow | null = null;
  for (const w of windows) {
    if (t >= w.start && t <= w.end && (!best || w.start > best.start)) best = w;
  }
  return best;
}

/** Normalize path (strips Windows verbatim \\?\ prefix) and optionally folds case on win32. */
export function normPath(p: string): string {
  return path.resolve(p.replace(/^\\\\\?\\/, ''));
}

export function canonicalPathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const n = normPath(p).replace(/[\\/]+$/, '');
  return platform === 'win32' ? n.toLowerCase() : n;
}

export function realpathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  let resolved = normPath(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Path may not exist yet; keep lexical resolution
  }
  resolved = resolved.replace(/[\\/]+$/, '');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// ---- Canonical identity helpers ----

const CODEX_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl(?:\.zst)?)?$/i;

export function extractCodexThreadId(filePath: string): string | null {
  const base = path.basename(filePath);
  const m = CODEX_UUID_RE.exec(base);
  return m ? m[1].toLowerCase() : null;
}

export function extractAgyConvId(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  // Match .../brain/<convId>/.system_generated/logs/... or .../subagents/<subId>/...
  const subM = /\/brain\/([^/]+)\/.*?subagents\/([^/]+)\//i.exec(norm);
  if (subM) return `${subM[1]}/sub:${subM[2]}`;
  const mainM = /\/brain\/([^/]+)\//i.exec(norm);
  if (mainM) return mainM[1];
  return path.basename(path.dirname(filePath)) || path.basename(filePath);
}

export function extractPiSessionKey(filePath: string): string {
  const base = path.basename(filePath, '.jsonl');
  // Pi filenames often look like 2026-12-10T..._<uuid>.jsonl
  const uuidM = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
  return uuidM ? uuidM[1].toLowerCase() : base;
}

export function canonicalAgyKey(filePath: string, stepStr: string): string {
  return `a:${extractAgyConvId(filePath)}:${stepStr}`;
}

export function canonicalPiKey(filePath: string, entryId: string): string {
  return `pi:${extractPiSessionKey(filePath)}:${entryId}`;
}

/** Normalize legacy usage.ts seen keys (`a:<fullPath>:<step>`, `pi:<fullPath>:<id>`) to canonical cross-path form. */
export function normalizeLegacySeenKey(key: string): string {
  if (key.startsWith('a:')) {
    const lastColon = key.lastIndexOf(':');
    if (lastColon > 2) {
      const mid = key.slice(2, lastColon);
      const step = key.slice(lastColon + 1);
      if (mid.includes('/') || mid.includes('\\')) {
        return `a:${extractAgyConvId(mid)}:${step}`;
      }
    }
  } else if (key.startsWith('pi:') || key.startsWith('pi-u:')) {
    const prefix = key.startsWith('pi-u:') ? 'pi-u:' : 'pi:';
    const lastColon = key.lastIndexOf(':');
    if (lastColon > prefix.length) {
      const mid = key.slice(prefix.length, lastColon);
      const id = key.slice(lastColon + 1);
      if (mid.includes('/') || mid.includes('\\')) {
        return `${prefix}${extractPiSessionKey(mid)}:${id}`;
      }
    }
  }
  return key;
}

// ---- Privacy & path sanitization (server-side allowlist projection) ----

// Matches quoted local paths (allowing spaces, "and", and CJK directory names inside matching quotes),
// plus unquoted Windows drive paths, UNC shares, and common POSIX absolute paths (including CJK directory names).
// Unquoted trailing space-separated words stop before English conjunctions/prepositions or punctuation.
const QUOTED_PATH_RE = /(["'`])(?:[a-zA-Z]:[\\/]|\\\\|\/(?:Users|home|root|var|tmp|opt|etc|mnt|srv|app|data|work|private|Volumes|Workspace|Desktop|Documents|Downloads)\/)[^\r\n"'`<>|]+?\1/g;
const LOCAL_PATH_RE = /(?:[a-zA-Z]:[\\/](?:[^\r\n\\/"'`<>|,;：，。；！？!?()[\]{}（）【】《》]+[\\/])*[^\s\\/"'`<>|,;：，。；！？!?()[\]{}（）【】《》]+(?: (?!and\b|or\b|with\b|from\b|into\b|onto\b|for\b|to\b|in\b|on\b|at\b|by\b|is\b|was\b|are\b|then\b|but\b)[^\s\\/"'`<>|,;：，。；！？!?()[\]{}（）【】《》]+)*|\\\\[^\s"'`<>|]+|\/(?:Users|home|root|var|tmp|opt|etc|mnt|srv|app|data|work|private|Volumes|Workspace|Desktop|Documents|Downloads)\/(?:[^\r\n\\/"'`<>|,;：，。；！？!?()[\]{}（）【】《》]+\/)*[^\s\\/"'`<>|,;：，。；！？!?()[\]{}（）【】《》]+(?: (?!and\b|or\b|with\b|from\b|into\b|onto\b|for\b|to\b|in\b|on\b|at\b|by\b|is\b|was\b|are\b|then\b|but\b)[^\s\\/"'`<>|,;：，。；！？!?()[\]{}（）【】《》]+)*)/g;

const MAX_WHOLE_JSON_BYTES = 64 * 1024 * 1024; // 64 MB safety cap for single-file JSON parsers (Gemini/Factory)

export function looksLikeLocalPath(s: string): boolean {
  QUOTED_PATH_RE.lastIndex = 0;
  LOCAL_PATH_RE.lastIndex = 0;
  return QUOTED_PATH_RE.test(s) || LOCAL_PATH_RE.test(s);
}

export function sanitizeUsageLabel(raw: string, fallback = '外部会话', maxLen = 96): string {
  const trimmed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!trimmed) return fallback;
  QUOTED_PATH_RE.lastIndex = 0;
  LOCAL_PATH_RE.lastIndex = 0;
  const cleaned = trimmed
    .replace(QUOTED_PATH_RE, '[本地路径]')
    .replace(LOCAL_PATH_RE, '[本地路径]')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function hashProjectKey(cwd: string): string {
  const norm = canonicalPathKey(cwd);
  const digest = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
  return `ext:${digest}`;
}

export function safeProjectDisplayName(cwd: string): string {
  const cleaned = cwd.replace(/[\\/]+$/, '');
  if (!cleaned) return '外部工作区';
  const base = path.basename(cleaned);
  if (!base || /^[a-zA-Z]:$/.test(base)) return '根目录';
  return base;
}

// ---- Bounded streaming line readers (OOM-safe for >512MB files & .zst archives) ----

const MAX_SINGLE_LINE_BYTES = 16 * 1024 * 1024; // drop absurd single lines >16MB rather than OOMing V8 string limit
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;

export interface PlainStreamResult {
  nextOffset: number;
  complete: boolean;
  fileSize: number;
}

/**
 * Incrementally streams complete UTF-8 lines from a plain text file starting at `startOffset`.
 * Never allocates the entire file into memory or a single JS string.
 */
export function streamPlainLinesSync(
  filePath: string,
  startOffset: number,
  onLine: (line: string, lineEndOffset: number) => void,
  chunkBytes = DEFAULT_CHUNK_BYTES,
): PlainStreamResult | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const fileSize = fs.fstatSync(fd).size;
    let offset = startOffset > fileSize || startOffset < 0 ? 0 : startOffset;
    if (offset === fileSize) return { nextOffset: offset, complete: true, fileSize };

    const readBuf = Buffer.allocUnsafe(Math.min(chunkBytes, fileSize - offset));
    let carryParts: Buffer[] = [];
    let carryLen = 0;
    let droppingOversized = false;
    let committedOffset = offset;

    while (offset < fileSize) {
      const toRead = Math.min(readBuf.length, fileSize - offset);
      const n = fs.readSync(fd, readBuf, 0, toRead, offset);
      if (n <= 0) break;
      const slice = readBuf.subarray(0, n);
      let pos = 0;

      while (pos < n) {
        const nl = slice.indexOf(0x0a, pos);
        if (nl < 0) {
          const tail = slice.subarray(pos, n);
          if (!droppingOversized) {
            if (carryLen + tail.length > MAX_SINGLE_LINE_BYTES) {
              carryParts = [];
              carryLen = 0;
              droppingOversized = true;
            } else {
              carryParts.push(Buffer.from(tail));
              carryLen += tail.length;
            }
          }
          break;
        }

        const seg = slice.subarray(pos, nl);
        const lineEndOffset = offset + nl + 1;
        if (!droppingOversized) {
          if (carryLen === 0) {
            if (seg.length <= MAX_SINGLE_LINE_BYTES) {
              const line = seg.toString('utf8').replace(/\r$/, '');
              if (line) onLine(line, lineEndOffset);
            }
          } else if (carryLen + seg.length <= MAX_SINGLE_LINE_BYTES) {
            carryParts.push(seg);
            const line = Buffer.concat(carryParts, carryLen + seg.length).toString('utf8').replace(/\r$/, '');
            if (line) onLine(line, lineEndOffset);
          }
        }
        carryParts = [];
        carryLen = 0;
        droppingOversized = false;
        committedOffset = lineEndOffset;
        pos = nl + 1;
      }

      offset += n;
    }

    return {
      nextOffset: committedOffset,
      complete: committedOffset === fileSize,
      fileSize,
    };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

/**
 * Streams a `.zst` / `.zstd` compressed JSONL file line-by-line via Node v24 native `zlib.createZstdDecompress()`.
 * Immune to V8 max string length (~537M UTF-16 units) even on 600MB+ decompressed Codex archives.
 */
export function streamZstdLines(
  filePath: string,
  onLine: (line: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let carryParts: Buffer[] = [];
    let carryLen = 0;
    let droppingOversized = false;
    let settled = false;

    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    const zs = zlib.createZstdDecompress({ chunkSize: 256 * 1024 });

    rs.on('error', (e) => {
      zs.destroy();
      done(e);
    });
    zs.on('error', (e) => {
      rs.destroy();
      done(e);
    });

    zs.on('data', (chunk: Buffer) => {
      let pos = 0;
      const n = chunk.length;
      while (pos < n) {
        const nl = chunk.indexOf(0x0a, pos);
        if (nl < 0) {
          const tail = chunk.subarray(pos, n);
          if (!droppingOversized) {
            if (carryLen + tail.length > MAX_SINGLE_LINE_BYTES) {
              carryParts = [];
              carryLen = 0;
              droppingOversized = true;
            } else {
              carryParts.push(Buffer.from(tail));
              carryLen += tail.length;
            }
          }
          break;
        }
        const seg = chunk.subarray(pos, nl);
        if (!droppingOversized) {
          if (carryLen === 0) {
            if (seg.length <= MAX_SINGLE_LINE_BYTES) {
              const line = seg.toString('utf8').replace(/\r$/, '');
              if (line) onLine(line);
            }
          } else if (carryLen + seg.length <= MAX_SINGLE_LINE_BYTES) {
            carryParts.push(seg);
            const line = Buffer.concat(carryParts, carryLen + seg.length).toString('utf8').replace(/\r$/, '');
            if (line) onLine(line);
          }
        }
        carryParts = [];
        carryLen = 0;
        droppingOversized = false;
        pos = nl + 1;
      }
    });

    zs.on('end', () => {
      if (!droppingOversized && carryLen > 0 && carryLen <= MAX_SINGLE_LINE_BYTES) {
        const line = Buffer.concat(carryParts, carryLen).toString('utf8').replace(/\r$/, '');
        if (line) onLine(line);
      }
      carryParts = [];
      carryLen = 0;
      done();
    });

    rs.pipe(zs);
  });
}

// ---- Shared usage line & whole-file parsers (all 8 native CLI sources) ----

export interface ParserFileState {
  model?: string;
  records?: boolean;
  lastTotal?: number;
  legacySeq?: number;
  threadId?: string;
  sessionId?: string;
  cwd?: string;
  title?: string;
  isSubagent?: boolean;
  parentThreadId?: string;
}

export interface ParsedUsageEvent {
  t: number;
  agent: AgentKind;
  model: string;
  c: UsageCounts;
  dedupeKey?: string;
  replaceMode?: 'once' | 'replace';
  crossFileDedupe?: boolean;
  agyStep?: number;
  coarseTime?: boolean;
  contextWindowSize?: number;
  completeness?: UsageCompleteness;
  granularity?: 'request' | 'session' | 'day';
  calendarDay?: string;
}

// OpenAI-style usage: input_tokens includes cached + cache_write; output_tokens includes reasoning.
export function codexCounts(u: Obj): UsageCounts {
  const cached = num(u.cached_input_tokens);
  const written = num(u.cache_write_input_tokens);
  return {
    input: Math.max(0, num(u.input_tokens) - cached - written),
    cacheRead: cached,
    cacheWrite: written,
    output: num(u.output_tokens),
    reasoning: num(u.reasoning_output_tokens),
    requests: 1,
  };
}

/** Fast line prefilter covering Claude, Codex, AGY, Pi, Kimi, DSH lines without parsing irrelevant tool/blob rows. */
export function isRelevantUsageLine(line: string, source: 'core' | 'kimi' | 'dsh'): boolean {
  if (source === 'kimi') {
    return line.includes('"usage.record"');
  }
  if (source === 'dsh') {
    return (
      line.includes('"assistant/message"') ||
      line.includes('"session/') ||
      line.includes('"user/message"') ||
      line.includes('"model"')
    );
  }
  // Core (Claude, Codex, AGY, Pi):
  return (
    line.includes('_tokens"') ||
    line.includes('"usage":{') ||
    line.includes('"usage": {') ||
    line.includes('"turn_context"') ||
    line.includes('"session_meta"') ||
    line.includes('"model_change"') ||
    line.includes('"type":"session"') ||
    line.includes('"type": "session"') ||
    line.includes('"PLANNER_RESPONSE"') ||
    line.includes('"cwd"')
  );
}

function extractFirstTextSnippet(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string' && part.trim()) return part;
      if (isObj(part) && (part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string' && part.text.trim()) {
        return part.text;
      }
    }
  }
  return '';
}

/**
 * Parses one JSONL line for Claude / Codex / AGY / Pi.
 * Updates `file` metadata (`model`, `records`, `lastTotal`, `legacySeq`, `cwd`, `title`, `threadId`) in-place.
 */
export function parseCoreUsageLine(
  v: Obj,
  file: ParserFileState,
  filePath: string,
  hintAgent?: AgentKind,
): ParsedUsageEvent | null {
  // Capture session cwd/title hints opportunistically
  if (!file.cwd && typeof v.cwd === 'string' && v.cwd) {
    file.cwd = v.cwd;
  }

  // 1. Claude Code JSONL
  if (v.type === 'user' && isObj(v.message) && !file.title) {
    const txt = extractFirstTextSnippet(v.message.content);
    if (txt) file.title = sanitizeUsageLabel(txt, '');
  }
  if (v.type === 'assistant' && isObj(v.message) && isObj(v.message.usage)) {
    const m = v.message;
    const u = m.usage as Obj;
    const model = str(m.model);
    if (model === '<synthetic>') return null;
    const details = isObj(u.output_tokens_details) ? u.output_tokens_details : {};
    const c: UsageCounts = {
      input: num(u.input_tokens),
      cacheWrite: num(u.cache_creation_input_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      output: num(u.output_tokens),
      reasoning: num(details.thinking_tokens),
      requests: 1,
    };
    const msgId = str(m.id);
    return {
      t: Date.parse(str(v.timestamp)),
      agent: hintAgent ?? 'claude',
      model,
      c,
      dedupeKey: msgId ? `c:${msgId}` : undefined,
      replaceMode: msgId ? 'replace' : 'once',
      crossFileDedupe: Boolean(msgId),
    };
  }

  // 2. Codex JSONL / .jsonl.zst
  const p = isObj(v.payload) ? v.payload : null;
  if (v.type === 'session_meta' && p) {
    const pid = str(p.id).toLowerCase();
    if (pid) file.threadId = pid;
    if (str(p.cwd)) file.cwd = str(p.cwd);
    const src = isObj(p.source) ? p.source : null;
    const sub = src && isObj(src.subagent) ? src.subagent : null;
    if (sub) {
      file.isSubagent = true;
      const spawn = isObj(sub.thread_spawn) ? sub.thread_spawn : null;
      const pt = str(p.parent_thread_id) || (spawn ? str(spawn.parent_thread_id) : '');
      if (pt) file.parentThreadId = pt.toLowerCase();
    }
    return null;
  }
  if (v.type === 'turn_context' && p) {
    if (str(p.model)) file.model = str(p.model);
    if (!file.cwd && str(p.cwd)) file.cwd = str(p.cwd);
    return null;
  }
  if (v.type === 'event_msg' && p?.type === 'user_message' && !file.title) {
    const msg = str(p.message) || str(p.text);
    if (msg) file.title = sanitizeUsageLabel(msg, '');
  }
  if (v.type === 'token_usage_record' && p && isObj(p.usage)) {
    file.records = true;
    const rid = str(p.response_id);
    return {
      t: Date.parse(str(v.timestamp)),
      agent: hintAgent ?? 'codex',
      model: file.model ?? '',
      c: codexCounts(p.usage),
      dedupeKey: rid ? `x:${rid}` : undefined,
      replaceMode: 'once',
      crossFileDedupe: Boolean(rid),
    };
  }
  if (v.type === 'event_msg' && p?.type === 'token_count' && isObj(p.info) && isObj(p.info.last_token_usage)) {
    const cw = num(p.info.model_context_window);
    if (file.records) return null;
    const total = isObj(p.info.total_token_usage) ? num(p.info.total_token_usage.total_tokens) : 0;
    // Adjacent equality filters repeated heartbeat snapshots of the same response.
    if (total > 0 && total === file.lastTotal) return null;
    file.lastTotal = total;
    const seq = (file.legacySeq = (file.legacySeq ?? 0) + 1);
    const ts = Date.parse(str(v.timestamp));
    const tid = file.threadId ?? extractCodexThreadId(filePath) ?? canonicalPathKey(filePath);
    // Stream-stable identity immune to both archive path moves and cumulative total drops (e.g. 100 -> 20 -> 100).
    const dedupeKey = Number.isFinite(ts) ? `x2:${tid}:${ts}:${seq}` : `x2:${tid}:seq:${seq}`;
    return {
      t: ts,
      agent: hintAgent ?? 'codex',
      model: file.model ?? '',
      c: codexCounts(p.info.last_token_usage),
      dedupeKey,
      replaceMode: 'once',
      crossFileDedupe: true,
      ...(cw > 0 ? { contextWindowSize: cw } : {}),
    };
  }

  // 3. Antigravity CLI (AGY) transcript_full.jsonl
  if (v.type === 'USER_INPUT' && !file.title) {
    const txt = str(v.text) || str(v.content) || str(v.prompt);
    if (txt) file.title = sanitizeUsageLabel(txt, '');
  }
  if (v.type === 'PLANNER_RESPONSE' && (num(v.input_tokens) || num(v.output_tokens) || num(v.cache_read_tokens))) {
    const c: UsageCounts = {
      ...zeroCounts(),
      input: num(v.input_tokens),
      cacheRead: num(v.cache_read_tokens),
      output: num(v.output_tokens),
      requests: 1,
    };
    const rawStep = v.step_index;
    const stepStr = String(rawStep ?? '');
    const agyStep = typeof rawStep === 'number' && Number.isInteger(rawStep) && rawStep >= 0
      ? rawStep
      : (/^\d+$/.test(stepStr) ? Number(stepStr) : undefined);
    const model = str(v.model) || str(v.model_name) || file.model || '';
    return {
      t: Date.parse(str(v.created_at)),
      agent: hintAgent ?? 'agy',
      model,
      c,
      dedupeKey: stepStr ? canonicalAgyKey(filePath, stepStr) : undefined,
      replaceMode: 'once',
      crossFileDedupe: Boolean(stepStr),
      ...(agyStep !== undefined ? { agyStep } : {}),
      coarseTime: true,
    };
  }

  // 4. Pi CLI sessions/**/*.jsonl
  if (v.type === 'session') {
    if (str(v.id)) file.sessionId = str(v.id);
    if (str(v.cwd)) file.cwd = str(v.cwd);
    return null;
  }
  if (v.type === 'model_change' && str(v.modelId)) {
    const prov = str(v.provider);
    file.model = prov ? `${prov}/${str(v.modelId)}` : str(v.modelId);
    return null;
  }
  if (v.type === 'message' && isObj(v.message)) {
    const m = v.message;
    if (m.role === 'user' && !file.title) {
      const txt = extractFirstTextSnippet(m.content);
      if (txt) file.title = sanitizeUsageLabel(txt, '');
    }
    if (m.role === 'assistant' && isObj(m.usage)) {
      const u = m.usage as Obj;
      const prov = str(m.provider);
      const mod = str(m.model);
      const model = mod ? (prov && !mod.includes('/') ? `${prov}/${mod}` : mod) : (file.model ?? '');
      const c: UsageCounts = {
        input: num(u.input),
        cacheWrite: num(u.cacheWrite),
        cacheRead: num(u.cacheRead),
        output: num(u.output),
        reasoning: num(u.reasoning),
        requests: 1,
      };
      const ts = Date.parse(str(v.timestamp)) || num(m.timestamp);
      const entryId = str(v.id);
      return {
        t: ts,
        agent: hintAgent ?? 'pi',
        model,
        c,
        dedupeKey: entryId ? canonicalPiKey(filePath, entryId) : undefined,
        replaceMode: 'once',
        crossFileDedupe: Boolean(entryId),
      };
    }
  }
  if (v.type === 'usage' && isObj(v.usage)) {
    const u = v.usage as Obj;
    const prov = str(v.provider);
    const mod = str(v.model);
    const model = mod ? (prov && !mod.includes('/') ? `${prov}/${mod}` : mod) : (file.model ?? '');
    const c: UsageCounts = {
      input: num(u.input),
      cacheWrite: num(u.cacheWrite),
      cacheRead: num(u.cacheRead),
      output: num(u.output),
      reasoning: num(u.reasoning),
      requests: 1,
    };
    const entryId = str(v.id);
    return {
      t: Date.parse(str(v.timestamp)),
      agent: hintAgent ?? 'pi',
      model,
      c,
      dedupeKey: entryId ? `pi-u:${extractPiSessionKey(filePath)}:${entryId}` : undefined,
      replaceMode: 'once',
      crossFileDedupe: Boolean(entryId),
    };
  }

  return null;
}

/**
 * 5. Kimi Code (`~/.kimi-code/sessions/<sessionId>/agents/<agent>/wire.jsonl`).
 * Strictly uses `type === 'usage.record'` as the single authoritative source (ignores `step.end`).
 * When records lack explicit `id`/`seq`, derives a line-index-independent content+timestamp fingerprint
 * so head-trimmed or truncated re-reads never double-count surviving records.
 */
export function parseKimiWireLine(
  v: Obj,
  sessionKey: string,
  _lineIdx: number,
  fpCounts?: Map<string, number>,
): ParsedUsageEvent | null {
  if (v.type !== 'usage.record' || !isObj(v.usage)) return null;
  const u = v.usage;
  const c: UsageCounts = {
    input: num(u.inputOther),
    cacheRead: num(u.inputCacheRead),
    cacheWrite: num(u.inputCacheCreation),
    output: num(u.output),
    reasoning: 0,
    requests: 1,
  };
  if (usageTotal(c) === 0) return null;
  const t = typeof v.time === 'number' && Number.isFinite(v.time)
    ? v.time
    : Date.parse(str(v.timestamp));
  if (!Number.isFinite(t)) return null;
  const model = str(v.model) || 'kimi-for-coding';
  let idPart = str(v.id) || (typeof v.seq === 'number' ? `seq:${v.seq}` : '');
  if (!idPart) {
    const baseFp = `t:${t}:${model}:${c.input}:${c.output}:${c.cacheRead}:${c.cacheWrite}`;
    const occ = fpCounts ? (fpCounts.get(baseFp) ?? 0) : 0;
    if (fpCounts) fpCounts.set(baseFp, occ + 1);
    idPart = occ > 0 ? `${baseFp}#${occ}` : baseFp;
  }
  return {
    t,
    agent: 'kimi',
    model,
    c,
    dedupeKey: `kimi:${sessionKey}:${idPart}`,
    replaceMode: 'once',
    crossFileDedupe: false,
  };
}

export function loadKimiWorkspacesMap(kimiRoot: string): Map<string, { root: string; name: string }> {
  const map = new Map<string, { root: string; name: string }>();
  const wsFile = path.join(kimiRoot, 'workspaces.json');
  try {
    const raw = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
    if (isObj(raw) && isObj(raw.workspaces)) {
      for (const [id, entry] of Object.entries(raw.workspaces)) {
        if (isObj(entry) && str(entry.root)) {
          map.set(id, { root: str(entry.root), name: str(entry.name) || safeProjectDisplayName(str(entry.root)) });
        }
      }
    }
  } catch {
    // ignore missing/corrupt workspaces.json
  }
  return map;
}

export function readKimiSessionMeta(
  sessionDir: string,
  wsMap: ReadonlyMap<string, { root: string; name: string }>,
): { cwd?: string; title?: string } {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(sessionDir, 'state.json'), 'utf8'));
    if (!isObj(raw)) return {};
    const wsId = str(raw.workspace_id) || str(raw.workspaceId);
    const directCwd = str(raw.work_dir) || str(raw.cwd) || str(raw.workspace_root);
    const cwd = directCwd || (wsId ? wsMap.get(wsId)?.root : undefined);
    const title = str(raw.title) || str(raw.name) || '';
    return {
      ...(cwd ? { cwd } : {}),
      ...(title ? { title: sanitizeUsageLabel(title, '') } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * 6. Gemini CLI (`~/.gemini/tmp/<hash>/chats/session-*.json`).
 * Verified math: `input` includes `cached`; `tool` tokens map to `input`; `output` combines `output + thoughts`.
 */
export function parseGeminiSessionFile(
  filePath: string,
): { events: ParsedUsageEvent[]; sessionId: string; title: string; cwd?: string } | null {
  let raw: unknown;
  try {
    if (fs.statSync(filePath).size > MAX_WHOLE_JSON_BYTES) return null;
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!isObj(raw) || !Array.isArray(raw.messages)) return null;
  const sessionId = str(raw.sessionId) || path.basename(filePath, '.json');
  const cwd = str(raw.cwd) || str(raw.projectRoot) || undefined;
  let title = '';
  const events: ParsedUsageEvent[] = [];

  for (let i = 0; i < raw.messages.length; i++) {
    const m = raw.messages[i];
    if (!isObj(m)) continue;
    if (!title && (m.type === 'user' || m.role === 'user')) {
      const txt = extractFirstTextSnippet(m.content);
      if (txt) title = sanitizeUsageLabel(txt, '');
    }
    if (!isObj(m.tokens)) continue;
    const tok = m.tokens;
    const rawInput = num(tok.input);
    const cached = num(tok.cached);
    const tool = num(tok.tool);
    const thoughts = num(tok.thoughts);
    const out = num(tok.output);
    const c: UsageCounts = {
      input: Math.max(0, rawInput - cached) + tool,
      cacheRead: cached,
      cacheWrite: 0,
      output: out + thoughts,
      reasoning: thoughts,
      requests: 1,
    };
    if (usageTotal(c) === 0) continue;
    const t = Date.parse(str(m.timestamp)) || Date.parse(str(raw.startTime)) || Date.parse(str(raw.lastUpdated));
    if (!Number.isFinite(t)) continue;
    const msgId = str(m.id) || String(i);
    events.push({
      t,
      agent: 'gemini',
      model: str(m.model),
      c,
      dedupeKey: `gem:${sessionId}:${msgId}`,
      replaceMode: 'once',
      crossFileDedupe: false,
    });
  }
  return { events, sessionId, title, ...(cwd ? { cwd } : {}) };
}

/**
 * 7. Factory Droid (`~/.factory/sessions/<slug>/<uuid>.settings.json`).
 * Session-level replace semantics (`fd:<uuid>`): settings file is overwritten as the session grows.
 * Verified math: `inputTokens` excludes cache.
 */
export function parseFactorySettingsFile(
  filePath: string,
): { event: ParsedUsageEvent; sessionId: string; title: string; cwd?: string } | null {
  let raw: unknown;
  let mtimeMs = 0;
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_WHOLE_JSON_BYTES) return null;
    mtimeMs = st.mtimeMs;
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!isObj(raw) || !isObj(raw.tokenUsage)) return null;
  const u = raw.tokenUsage;
  const thinking = num(u.thinkingTokens);
  const rawOut = num(u.outputTokens);
  // Ensure invariant: output includes reasoning (if thinking > rawOut, provider reported them disjointly).
  const output = rawOut >= thinking ? rawOut : rawOut + thinking;
  const c: UsageCounts = {
    input: num(u.inputTokens),
    cacheRead: num(u.cacheReadTokens),
    cacheWrite: num(u.cacheCreationTokens),
    output,
    reasoning: thinking,
    requests: Math.max(1, num(u.requests) || 1),
  };
  if (usageTotal(c) === 0) return null;
  const sessionId = path.basename(filePath, '.settings.json');
  const t = Date.parse(str(raw.providerLockTimestamp)) || mtimeMs;
  if (!Number.isFinite(t) || t <= 0) return null;

  // Attempt to derive title & cwd from sibling `<uuid>.jsonl` head (first 4KB only, read-only)
  let cwd = str(raw.cwd) || str(raw.workingDirectory) || undefined;
  let title = str(raw.sessionTitle) || '';
  const siblingJsonl = filePath.replace(/\.settings\.json$/i, '.jsonl');
  if ((!cwd || !title) && fs.existsSync(siblingJsonl)) {
    try {
      const fd = fs.openSync(siblingJsonl, 'r');
      try {
        const buf = Buffer.allocUnsafe(4096);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        const head = buf.subarray(0, n).toString('utf8');
        for (const l of head.split(/\r?\n/)) {
          if (!l) continue;
          try {
            const o = JSON.parse(l);
            if (isObj(o)) {
              if (!cwd && str(o.cwd)) cwd = str(o.cwd);
              if (!title && str(o.title)) title = sanitizeUsageLabel(str(o.title), '');
            }
          } catch {
            // partial trailing line in 4KB head
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // ignore
    }
  }

  return {
    sessionId,
    title: sanitizeUsageLabel(title, 'Factory Droid 会话'),
    ...(cwd ? { cwd } : {}),
    event: {
      t,
      agent: 'droid',
      model: str(raw.model),
      c,
      dedupeKey: `fd:${sessionId}`,
      replaceMode: 'replace',
      crossFileDedupe: false,
      granularity: 'session',
    },
  };
}

/**
 * 8. DeepSeek Harness (`~/.dsh/sessions/<id>/session.v4.jsonl.zstd`).
 * Double-verified across 170 files / 122,185 cached samples: `totalTokens === inputTokens + cacheReadTokens + outputTokens`
 * (`inputTokens` excludes cache).
 */
export function parseDshLine(
  v: Obj,
  file: ParserFileState,
  sessionId: string,
  lineIdx: number,
): ParsedUsageEvent | null {
  const data = isObj(v.data) ? v.data : null;
  if (typeof v.type === 'string' && v.type.startsWith('session/') && data) {
    if (!file.cwd) {
      const c = str(data.cwd) || str(data.workdir) || str(data.workspaceDir) || str(data.root);
      if (c) file.cwd = c;
    }
    const m = str(data.model) || (isObj(data.config) ? str(data.config.model) : '');
    if (m) file.model = m;
    if (!file.title && str(data.title)) file.title = sanitizeUsageLabel(str(data.title), '');
    return null;
  }
  if (v.type === 'user/message' && data && !file.title) {
    const msg = isObj(data.message) ? data.message : data;
    const txt = extractFirstTextSnippet(msg.content) || str(data.text);
    if (txt) file.title = sanitizeUsageLabel(txt, '');
    return null;
  }
  if (v.type !== 'assistant/message' || !data || !isObj(data.usage)) return null;
  const u = data.usage;
  const c: UsageCounts = {
    input: num(u.inputTokens),
    output: num(u.outputTokens),
    cacheRead: num(u.cacheReadTokens),
    cacheWrite: num(u.cacheWriteTokens),
    reasoning: num(u.reasoningTokens),
    requests: 1,
  };
  if (usageTotal(c) === 0) return null;
  const t = num(v.time) || Date.parse(str(v.timestamp));
  if (!Number.isFinite(t) || t <= 0) return null;
  const msgObj = isObj(data.message) ? data.message : null;
  const model =
    str(data.model) ||
    (msgObj && str(msgObj.model)) ||
    (msgObj && isObj(msgObj.source) ? str(msgObj.source.model) : '') ||
    file.model ||
    'deepseek-chat';
  const msgId = (msgObj ? str(msgObj.id) : '') || (typeof v.seq === 'number' ? String(v.seq) : String(lineIdx));
  return {
    t,
    agent: 'dsh',
    model,
    c,
    dedupeKey: `dsh:${sessionId}:${msgId}`,
    replaceMode: 'once',
    crossFileDedupe: false,
  };
}

// ---- T3 Historical Partial Readers (strictly read-only!) ----

export interface ClaudeStatsCacheEntry {
  day: string; // YYYY-MM-DD
  model: string;
  /** Verified: dailyModelTokens only sums non-cached input + output (~15.7% of full total). */
  inOutTokens: number;
}

export function parseClaudeStatsCache(filePath: string): ClaudeStatsCacheEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return [];
  }
  if (!isObj(raw) || !Array.isArray(raw.dailyModelTokens)) return [];
  const out: ClaudeStatsCacheEntry[] = [];
  for (const row of raw.dailyModelTokens) {
    if (!isObj(row)) continue;
    const day = str(row.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isObj(row.tokensByModel)) continue;
    for (const [model, val] of Object.entries(row.tokensByModel)) {
      const tokens = num(val);
      if (tokens > 0 && model !== '<synthetic>') {
        out.push({ day, model, inOutTokens: tokens });
      }
    }
  }
  return out;
}

export interface CodexStateThreadRow {
  threadId: string;
  account: string;
  createdAt: number; // ms epoch
  updatedAt: number; // ms epoch
  tokensUsed: number;
  cwd: string;
  source: string;
  title: string;
  isForkChild: boolean;
}

function toEpochMs(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  if (n <= 0) return 0;
  // Codex state_5 stores unix seconds (~1.7e9); normalize to ms
  return n < 1e12 ? n * 1000 : n;
}

export function readCodexStateSqlite(dbPath: string, account: string): CodexStateThreadRow[] {
  if (!fs.existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name),
    );
    if (!tables.has('threads')) return [];

    const spawnChildren = new Set<string>();
    if (tables.has('thread_spawn_edges')) {
      try {
        const edges = db.prepare('SELECT child_thread_id FROM thread_spawn_edges').all() as Array<{ child_thread_id?: string }>;
        for (const e of edges) {
          if (typeof e.child_thread_id === 'string' && e.child_thread_id) {
            spawnChildren.add(e.child_thread_id.toLowerCase());
          }
        }
      } catch {
        // schema variant
      }
    }

    const cols = new Set(
      (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const hasTitle = cols.has('title');
    const hasSource = cols.has('source');
    const hasCwd = cols.has('cwd');
    const sql = `SELECT id, created_at, updated_at, tokens_used${hasCwd ? ', cwd' : ''}${hasSource ? ', source' : ''}${hasTitle ? ', title' : ''} FROM threads WHERE tokens_used > 0`;
    const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;

    const out: CodexStateThreadRow[] = [];
    for (const r of rows) {
      const id = str(r.id).toLowerCase();
      if (!id) continue;
      const tokensUsed = num(r.tokens_used);
      if (tokensUsed <= 0) continue;
      const source = str(r.source);
      const isForkChild = spawnChildren.has(id) || /subagent|thread_spawn/i.test(source);
      out.push({
        threadId: id,
        account,
        createdAt: toEpochMs(r.created_at),
        updatedAt: toEpochMs(r.updated_at) || toEpochMs(r.created_at),
        tokensUsed,
        cwd: str(r.cwd),
        source,
        title: sanitizeUsageLabel(str(r.title), 'Codex 历史线程'),
        isForkChild,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

// ---- Multi-root discovery (independent of quota toggle; realpath + lowercase dedup on Windows) ----

export interface CodexHomeRoot {
  account: string;
  root: string;
}

export function discoverCodexHomes(
  settings?: Settings | null,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): CodexHomeRoot[] {
  const seen = new Set<string>();
  const roots: CodexHomeRoot[] = [];
  const push = (account: string, dir: string) => {
    if (!dir) return;
    const key = realpathKey(dir, platform);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ account, root: normPath(dir) });
  };

  // 1. Default CODEX_HOME
  push('default', env.CODEX_HOME || path.join(home, '.codex'));

  // 2. All configured custom Codex CLIs (independent of whether enabled for quota or currently toggled off!)
  if (settings) {
    try {
      const active = resolveCustomCodexHomes(settings, { env, home, platform });
      for (const ch of active.customHomes) {
        push(ch.id, ch.codexHome);
      }
    } catch {
      // ignore discovery error
    }
    for (const cfg of settings.customClis ?? []) {
      try {
        const det = detectCustomCodex(cfg, null, { env, home, platform });
        if (det.codexHome) push(cfg.id || cfg.label || 'custom', det.codexHome);
      } catch {
        // ignore
      }
    }
  }

  // 3. Also auto-discover sibling ~/.codex-* directories if they contain sessions/ or state_5.sqlite
  try {
    const entries = fs.readdirSync(home, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith('.codex-') || e.name.length <= 7) continue;
      const dir = path.join(home, e.name);
      if (
        fs.existsSync(path.join(dir, 'sessions')) ||
        fs.existsSync(path.join(dir, 'archived_sessions')) ||
        fs.existsSync(path.join(dir, 'state_5.sqlite'))
      ) {
        push(e.name.slice(7), dir);
      }
    }
  } catch {
    // ignore home scan error
  }

  return roots;
}
