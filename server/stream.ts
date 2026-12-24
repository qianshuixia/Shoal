import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentKind, Card, PromptView, SessionActivity, SessionInfo, SessionStreamState,
  StreamBgTask, StreamBgTaskKind, StreamBgTaskStatus,
  StreamBlock, StreamSubagent, StreamSubagentStatus, StreamSubagentStep, StreamTodoItem, StreamTodoStatus, StreamToolEntry, Task,
} from '../shared/protocol.ts';
import {
  composeLiveTail, dedupeLiveAnswer, extractPtyBgTasks, extractPtyInteractivePrompt, extractPtyLiveFromLines, extractPtyPromptDraft,
  extractPtyPromptState, parsePtySubagentLine,
} from '../shared/ptyLive.ts';
import { FALLBACK_CARD_SKEW_MS, PENDING_TRANSCRIPT_ADVANCE_MS, PENDING_USER_CLOCK_SKEW_MS, feedbackMatchesUserText } from '../shared/textMatch.ts';
import { classifyTurnError, codexTurnFailure, extractHookTurnError } from '../shared/turnError.ts';
import { resolveLiveTranscript, summarizeToolCall, unquoteArg } from './activity.ts';
import { readPrompt } from './prompt.ts';
import type { PendingUserInput } from './sessions.ts';
import { cleanAgyUserInput } from './transcript.ts';
import { readTranscriptRaw } from './stream/incrementalReader.ts';
import type { TranscriptRead } from './stream/incrementalReader.ts';

export {
  composeLiveTail, dedupeLiveAnswer, extractPtyBgTasks, extractPtyInteractivePrompt, extractPtyLiveFromLines, extractPtyPromptDraft,
  extractPtyPromptState, parsePtySubagentLine,
};

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

const MAX_BLOCK_TEXT = 64_000;
const MAX_THINKING_TEXT = 24_000;
const SUBAGENT_TAIL_BYTES = 64 * 1024;
const BG_OUTPUT_TAIL_BYTES = 8 * 1024;
const MAX_BG_OUTPUT_CHARS = 4_000;
const MAX_BG_OUTPUT_LINES = 24;
const MAX_VISIBLE_SUBAGENTS = 8;
const MAX_VISIBLE_BG_TASKS = 8;
const TRANSCRIPT_POLL_MS = 120;
const PROMPT_POLL_MS = 350;
// The CLI may flush its last transcript record after the PTY has already exited.
const EXIT_FLUSH_MS = 5_000;

const SKIP_USER_PREFIX = ['<command-', '<local-command', '<system-reminder>', '<task-notification'];
const CLAUDE_USER_INTERRUPTED_RE = /^\[Request interrupted by user(?:\s+for\s+tool\s+use)?\]$/i;
const CLAUDE_COMPACT_SUMMARY_RE = /^This session is being continued from a previous conversation that ran out of context\./i;

function isClaudeCompactSummary(v: Obj, text: string): boolean {
  return v.isCompactSummary === true || CLAUDE_COMPACT_SUMMARY_RE.test(text);
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBAGENT_RECEIPT_START_RE = /(?:^|\r?\n)Created the following subagent:\s*\{/i;
const SUBAGENT_RECEIPT_CONV_RE = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const SYSTEM_SENDER_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![/\w-])/i;
const SYSTEM_BG_TASK_SENDER_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/task-[^\s]+)/i;
const SYSTEM_TIMESTAMP_RE = /\[Message\]\s+timestamp=([^\s]+)/i;
const SYSTEM_CONTENT_RE = /\bcontent=([\s\S]+)$/;
const AGY_BG_TASK_ID_RE = /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?Tool is running as a background task with task id:\s*([^\r\n]+)/i;
const AGY_BG_TASK_DESC_RE = /Task Description:\s*([\s\S]*?)(?:\r?\nTask logs are available at:[^\r\n]*|$)/i;
const AGY_BG_TASK_LOG_RE = /(?:^|\r?\n)Task logs are available at:\s*([^\r\n]+)/i;
const AGY_BG_FINISHED_RE = /Task id "([^"]+)" finished with result:/i;
const AGY_BG_FINISH_LOG_RE = /(?:^|\r?\n)Log:\s*(file:\/\/[^\r\n]+\/task-[a-zA-Z0-9._-]+\.log|(?:[A-Za-z]:[\\/]|\/)[^\r\n]+[\\/]task-[a-zA-Z0-9._-]+\.log)\s*$/i;
const AGY_EXIT_CODE_RE = /Command exited with code\s+(-?\d+)/i;
const AGY_DURATION_RE = /(?:^|\r?\n)Duration:\s*([^\r\n]+)/i;
const CLAUDE_BG_ID_RE = /(?:Command|Monitor|Shell|Task)\s+(?:is\s+)?running in background with ID:\s*([a-zA-Z0-9_-]+)/i;
const TASK_NOTIFICATION_BLOCK_RE = /<task-notification\b[^>]*>[\s\S]*?<\/task-notification>/gi;
const CLAUDE_BG_OUTPUT_FILE_RE = /Output is being written to:\s*(.+?\.output)(?=\.(?:\s|$)|\s|$)/i;
const CLAUDE_EXITED_MARKER_RE = /^\[exited with code\s+(-?\d+)\]$/i;
const CLAUDE_SUMMARY_EXIT_RE = /exit code\s+(-?\d+)/i;
const CODEX_BG_RUNNING_RE = /Process running with session ID\s+(\d+)/i;
const CODEX_BG_EXITED_RE = /Process exited with code\s+(-?\d+)/i;
const CODEX_BG_GONE_RE = /(?:Unknown session|No running process|session\s+\d+\s+not found)/i;
const ANSI_ESC_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const BG_OUTPUT_BASENAME_RE = /^[a-zA-Z0-9._-]+\.output$/i;
const AGY_BG_OUTPUT_BASENAME_RE = /^task-[a-zA-Z0-9._-]+\.log$/i;

// Extracts the spawned subagent conversation UUID from agy's GENERIC receipt content.
// Real agy wraps the JSON payload with leading `Created At:`/`Completed At:` lines and trailing guidance text,
// and compact `transcript.jsonl` may truncate `workspaceUris` after `"conversationId"`.
function extractAgySubagentReceiptConvId(content: string, allowRawJson: boolean): { convId: string; isReceipt: boolean } {
  const m = SUBAGENT_RECEIPT_START_RE.exec(content);
  if (m) {
    const braceStart = content.indexOf('{', m.index);
    const tail = braceStart >= 0 ? content.slice(braceStart) : content.slice(m.index);
    // Try parsing the balanced JSON object first when untrimmed/untruncated.
    let depth = 0;
    let inStr = false;
    let esc = false;
    let braceEnd = -1;
    for (let i = 0; i < tail.length; i++) {
      const ch = tail[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          braceEnd = i;
          break;
        }
      }
    }
    if (braceEnd > 0) {
      try {
        const data: unknown = JSON.parse(tail.slice(0, braceEnd + 1));
        if (isObj(data) && UUID_RE.test(str(data.conversationId))) {
          return { convId: str(data.conversationId), isReceipt: true };
        }
      } catch { /* fall through to truncated-receipt regex */ }
    }
    const idMatch = SUBAGENT_RECEIPT_CONV_RE.exec(tail.slice(0, 512));
    if (idMatch && UUID_RE.test(idMatch[1])) {
      return { convId: idMatch[1], isReceipt: true };
    }
    return { convId: '', isReceipt: true };
  }
  if (allowRawJson) {
    try {
      const data: unknown = JSON.parse(content.trim());
      if (isObj(data) && UUID_RE.test(str(data.conversationId))) {
        return { convId: str(data.conversationId), isReceipt: true };
      }
    } catch { /* not a structured spawn receipt */ }
  }
  return { convId: '', isReceipt: false };
}

const cap = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, max)}…\n（内容过长已截断）` : s;

function clipSummary(raw: string, max = 96): string {
  const first = raw
    .replace(/<\/?SYSTEM_MESSAGE>/gi, '')
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s+/, '').replace(/[*_`]/g, '').trim())
    .find(Boolean) ?? '';
  const oneLine = first.replace(/\s+/g, ' ').trim();
  const cps = [...oneLine];
  return cps.length > max ? cps.slice(0, max).join('') + '…' : oneLine;
}

function unquoteObj(raw: unknown): Obj {
  const u = isObj(raw) ? raw : unquoteArg(raw);
  if (!isObj(u)) return {};
  const out: Obj = {};
  for (const [k, v] of Object.entries(u)) out[k] = unquoteArg(v);
  return out;
}

const isUnc = (file: string) => /^[\\/]{2}/.test(file);
const inside = (root: string, file: string) => {
  const relative = process.platform === 'win32'
    ? path.win32.relative(root.toLowerCase(), file.toLowerCase())
    : path.relative(root, file);
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const segEq = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function claudeTempRoot(): string {
  return path.resolve(os.tmpdir(), 'claude');
}

export interface BgOutputScope {
  nativeSessionId?: string | null;
  taskId?: string;
  agent?: AgentKind;
}

function fileUriToFsPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return '';
    }
  }
  return path.isAbsolute(trimmed) ? trimmed : '';
}

function parseAgyDurationMs(raw: string): number | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const m = /^(?:(\d+(?:\.\d+)?)h)?\s*(?:(\d+(?:\.\d+)?)m(?!s))?\s*(?:(\d+(?:\.\d+)?)s)?\s*(?:(\d+(?:\.\d+)?)ms)?$/i.exec(s);
  if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return undefined;
  const ms = (m[1] ? Number(m[1]) * 3_600_000 : 0)
    + (m[2] ? Number(m[2]) * 60_000 : 0)
    + (m[3] ? Number(m[3]) * 1_000 : 0)
    + (m[4] ? Number(m[4]) : 0);
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : undefined;
}

function sessionBgIdOf(session: SessionInfo | undefined): string | null {
  if (!session) return null;
  if (session.nativeSessionId?.trim()) return session.nativeSessionId.trim();
  if (session.transcriptPath) {
    if (session.agent === 'agy') {
      const m = /[\\/]brain[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]\.system_generated[\\/]/i.exec(session.transcriptPath);
      if (m) return m[1];
    }
    const base = path.basename(session.transcriptPath, path.extname(session.transcriptPath)).trim();
    if (base) return base;
  }
  return null;
}

interface CheckedBgOutput {
  filePath: string;
  stat: fs.BigIntStats;
}

function verifySymlinkFreePath(file: string, root: string, segments: string[]): CheckedBgOutput | undefined {
  // Walk UP from the original input path `file` to `root` checking `lstatSync` at every component
  // so neither `file` itself nor any intermediate directory under `root` can be a symlink or junction.
  let probe = path.resolve(file);
  let reachedRoot = false;
  for (let depth = 0; depth <= segments.length; depth++) {
    const st = fs.lstatSync(probe, { bigint: true });
    if (st.isSymbolicLink()) return undefined;
    const probeReal = fs.realpathSync.native(probe);
    if (segEq(probeReal, root)) {
      reachedRoot = true;
      break;
    }
    if (!inside(root, probeReal)) return undefined;
    const parent = path.dirname(probe);
    if (parent === probe) return undefined;
    probe = parent;
  }
  if (!reachedRoot) return undefined;

  // Also walk DOWN from `root` along canonical segments and capture the leaf `lstatSync`.
  let cur = root;
  let leafStat: fs.BigIntStats | undefined;
  for (let i = 0; i < segments.length; i++) {
    const next = path.join(cur, segments[i]);
    const st = fs.lstatSync(next, { bigint: true });
    if (st.isSymbolicLink()) return undefined;
    cur = fs.realpathSync.native(next);
    if (isUnc(cur) || !inside(root, cur)) return undefined;
    if (i === segments.length - 1) leafStat = st;
  }
  if (!leafStat || !leafStat.isFile()) return undefined;
  return { filePath: cur, stat: leafStat };
}

function checkedBgOutputPathWithStat(file: string, scope?: BgOutputScope): CheckedBgOutput | undefined {
  if (!file || isUnc(file) || !path.isAbsolute(file)) return undefined;
  const base = path.basename(file);
  const isClaudeOut = BG_OUTPUT_BASENAME_RE.test(base);
  const isAgyLog = !isClaudeOut && AGY_BG_OUTPUT_BASENAME_RE.test(base);
  if (!isClaudeOut && !isAgyLog) return undefined;
  if (scope?.agent === 'claude' && !isClaudeOut) return undefined;
  if (scope?.agent === 'agy' && !isAgyLog) return undefined;
  if (scope?.agent && scope.agent !== 'claude' && scope.agent !== 'agy') return undefined;

  const rootDir = isAgyLog ? agyBrainRoot() : claudeTempRoot();
  if (isUnc(rootDir)) return undefined;
  try {
    const root = fs.realpathSync.native(rootDir);
    if (isUnc(root)) return undefined;
    // Resolve 8.3 short paths (e.g. ADMINI~1 on Windows) before verifying containment.
    const real = fs.realpathSync.native(file);
    if (isUnc(real) || !inside(root, real)) return undefined;
    const rel = process.platform === 'win32'
      ? path.win32.relative(root, real)
      : path.relative(root, real);
    const segments = rel.split(path.sep).filter(Boolean);

    if (isAgyLog) {
      // agy layout: <agyBrainRoot>/<convUuid>/.system_generated/tasks/task-<id>.log
      if (
        segments.length !== 4 ||
        !UUID_RE.test(segments[0]) ||
        !segEq(segments[1], '.system_generated') ||
        !segEq(segments[2], 'tasks') ||
        !AGY_BG_OUTPUT_BASENAME_RE.test(segments[3])
      ) {
        return undefined;
      }
      if (scope) {
        const wantSession = scope.nativeSessionId?.trim();
        const wantTask = scope.taskId?.trim();
        if (!wantSession || !UUID_RE.test(wantSession) || !segEq(segments[0], wantSession)) return undefined;
        if (wantTask) {
          if (wantTask.includes('/')) {
            const parts = wantTask.split('/');
            if (parts.length !== 2 || !segEq(parts[0], wantSession) || !segEq(segments[3], `${parts[1]}.log`)) {
              return undefined;
            }
          } else if (!segEq(segments[3], `${wantTask}.log`)) {
            return undefined;
          }
        }
      }
      return verifySymlinkFreePath(file, root, segments);
    }

    // Claude layout: <tmpdir>/claude/<project-key>/<nativeSessionId>/tasks/<taskId>.output
    // (or <tmpdir>/claude/<nativeSessionId>/tasks/<taskId>.output)
    if ((segments.length !== 3 && segments.length !== 4) || !segEq(segments[segments.length - 2], 'tasks')) {
      return undefined;
    }
    if (scope) {
      const wantSession = scope.nativeSessionId?.trim();
      const wantTask = scope.taskId?.trim();
      if (!wantSession || !segEq(segments[segments.length - 3], wantSession)) return undefined;
      if (wantTask && !segEq(segments[segments.length - 1], `${wantTask}.output`)) return undefined;
    }
    return verifySymlinkFreePath(file, root, segments);
  } catch {
    return undefined;
  }
}

export function checkedBgOutputPath(file: string, scope?: BgOutputScope): string | undefined {
  return checkedBgOutputPathWithStat(file, scope)?.filePath;
}

function openCheckedBgOutput(file: string, scope?: BgOutputScope): { fd: number; filePath: string; stat: fs.BigIntStats } {
  const pre = checkedBgOutputPathWithStat(file, scope);
  if (!pre) throw new Error('Invalid background output path');
  const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : (fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0)));
  const fd = fs.openSync(pre.filePath, flags);
  try {
    const actual = fs.fstatSync(fd, { bigint: true });
    // Verify opened fd matches BOTH pre-open and post-open symlink-free `lstatSync` identities so neither
    // a pre-open swap nor a post-open symlink swap can bypass containment.
    if (!actual.isFile() || actual.dev !== pre.stat.dev || actual.ino !== pre.stat.ino) {
      throw new Error('Background output identity mismatch');
    }
    const post = checkedBgOutputPathWithStat(file, scope);
    if (post && actual.dev === post.stat.dev && actual.ino === post.stat.ino) {
      return { fd, filePath: post.filePath, stat: actual };
    }
    throw new Error('Background output identity mismatch');
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

interface BgOutputTailInfo {
  filePath: string;
  fileSig: string;
  outputTail?: string;
  lastLine?: string;
  exitedCode?: number;
  bytes: number;
  updatedAt: number;
}

const BG_OUTPUT_CACHE_MAX = 64;
const bgOutputTailCache = new Map<string, { sig: string; info: BgOutputTailInfo }>();

function formatOutputTail(raw: string): { outputTail?: string; lastLine?: string; exitedCode?: number } {
  if (!raw) return {};
  const cleaned = raw.replace(ANSI_ESC_RE, '').replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n').map(l => {
    // Handle carriage-return progress bars: keep the final overwritten frame on each line.
    const cr = l.lastIndexOf('\r');
    return (cr >= 0 ? l.slice(cr + 1) : l).trimEnd();
  });
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  if (lines.length === 0) return {};
  const kept = lines.slice(-MAX_BG_OUTPUT_LINES);
  const tailLine = kept[kept.length - 1]?.trim() ?? '';
  const exitMatch = CLAUDE_EXITED_MARKER_RE.exec(tailLine);
  const exitedCode = exitMatch ? Number(exitMatch[1]) : undefined;
  let outputTail = kept.join('\n').trim();
  if (outputTail.length > MAX_BG_OUTPUT_CHARS) {
    outputTail = `…\n${outputTail.slice(outputTail.length - MAX_BG_OUTPUT_CHARS)}`;
  }
  let lastLine: string | undefined;
  for (let i = kept.length - 1; i >= 0; i--) {
    const t = kept[i].trim();
    if (!t || CLAUDE_EXITED_MARKER_RE.test(t)) continue;
    lastLine = compactCommandName(t, 96);
    break;
  }
  return {
    ...(outputTail ? { outputTail } : {}),
    ...(lastLine ? { lastLine } : {}),
    ...(exitedCode !== undefined ? { exitedCode } : {}),
  };
}

function bgStatSig(filePath: string, st: fs.BigIntStats): string {
  return `${filePath}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function readBgOutputTail(rawPath: string, scope?: BgOutputScope): BgOutputTailInfo | null {
  const checked = checkedBgOutputPathWithStat(rawPath, scope);
  if (!checked) return null;
  const preSt = checked.stat;
  const preSig = `${preSt.dev}:${preSt.ino}:${preSt.size}:${preSt.mtimeNs}:${preSt.ctimeNs}`;
  const cached = bgOutputTailCache.get(checked.filePath);
  if (cached && cached.sig === preSig) return { ...cached.info };
  try {
    const { fd, filePath, stat } = openCheckedBgOutput(rawPath, scope);
    let text = '';
    try {
      const size = Number(stat.size);
      if (size > 0) {
        if (size <= BG_OUTPUT_TAIL_BYTES) {
          const buf = Buffer.allocUnsafe(size);
          const n = fs.readSync(fd, buf, 0, size, 0);
          text = buf.subarray(0, n).toString('utf8');
        } else {
          const buf = Buffer.allocUnsafe(BG_OUTPUT_TAIL_BYTES);
          const n = fs.readSync(fd, buf, 0, BG_OUTPUT_TAIL_BYTES, size - BG_OUTPUT_TAIL_BYTES);
          const rawStr = buf.subarray(0, n).toString('utf8');
          const nl = rawStr.indexOf('\n');
          text = nl >= 0 ? rawStr.slice(nl + 1) : rawStr;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    const sig = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const { outputTail, lastLine, exitedCode } = formatOutputTail(text);
    const info: BgOutputTailInfo = {
      filePath,
      fileSig: bgStatSig(filePath, stat),
      ...(outputTail ? { outputTail } : {}),
      ...(lastLine ? { lastLine } : {}),
      ...(exitedCode !== undefined ? { exitedCode } : {}),
      bytes: Number(stat.size),
      updatedAt: Number(stat.mtimeMs),
    };
    bgOutputTailCache.set(filePath, { sig, info });
    if (bgOutputTailCache.size > BG_OUTPUT_CACHE_MAX) {
      const oldest = bgOutputTailCache.keys().next().value;
      if (oldest) bgOutputTailCache.delete(oldest);
    }
    return { ...info };
  } catch {
    return null;
  }
}

function compactCommandName(raw: string, max = 48): string {
  const first = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean) ?? '';
  const oneLine = first.replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  const cps = [...oneLine];
  return cps.length > max ? cps.slice(0, max).join('') + '…' : oneLine;
}

function extractXmlTag(text: string, tag: string): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(text);
  return m ? m[1].trim() : '';
}

function agyBrainRoot(): string {
  return path.resolve(process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'), 'brain');
}

function checkedChildPath(file: string): string | undefined {
  const brain = agyBrainRoot();
  if (isUnc(brain) || isUnc(file) || !path.isAbsolute(file)) return undefined;
  try {
    const root = fs.realpathSync.native(brain);
    if (isUnc(root)) return undefined;
    const logicalRoot = inside(brain, file) ? brain : root;
    if (!inside(logicalRoot, file)) return undefined;
    const segments = path.relative(logicalRoot, file).split(path.sep);
    let resolved = root;
    for (const segment of segments) {
      const next = path.join(resolved, segment);
      if (fs.lstatSync(next).isSymbolicLink()) return undefined;
      resolved = fs.realpathSync.native(next);
      if (isUnc(resolved) || !inside(root, resolved)) return undefined;
    }
    if (!fs.lstatSync(resolved).isFile()) return undefined;
    return resolved;
  } catch {
    return undefined;
  }
}

function resolveAgySubagentTranscript(convId: string): string | undefined {
  if (!UUID_RE.test(convId)) return undefined;
  const logsDir = path.join(agyBrainRoot(), convId, '.system_generated', 'logs');
  return checkedChildPath(path.join(logsDir, 'transcript.jsonl')) ?? checkedChildPath(path.join(logsDir, 'transcript_full.jsonl'));
}

function openChildTranscript(file: string): number {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NONBLOCK));
  try {
    const actual = fs.fstatSync(fd, { bigint: true });
    const checked = checkedChildPath(file);
    if (actual.isFile() && checked) {
      const expected = fs.statSync(checked, { bigint: true });
      if (expected.isFile() && actual.dev === expected.dev && actual.ino === expected.ino) return fd;
    }
    throw new Error('Invalid subagent transcript');
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readTailText(file: string, maxBytes = SUBAGENT_TAIL_BYTES): string | null {
  try {
    const fd = openChildTranscript(file);
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= 0) return '';
      if (size <= maxBytes) {
        const buf = Buffer.alloc(size);
        fs.readSync(fd, buf, 0, size, 0);
        return buf.toString('utf8');
      }
      const start = size - maxBytes;
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, start);
      const text = buf.toString('utf8');
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

interface SubagentTailInfo {
  model?: string;
  summary?: string;
  stepCount: number;
  recentSteps: StreamSubagentStep[];
  files: string[];
  updatedAt?: number;
  settled?: boolean;
  settledAt?: number;
  filePath: string;
  fileSig: string;
}

const SUBAGENT_TAIL_CACHE_MAX = 64;
const subagentTailCache = new Map<string, { sig: string; info: SubagentTailInfo }>();
const subagentPromptCache = new Map<string, { sig: string; text: string }>();

function readHeadText(file: string, maxBytes = 65_536): string {
  try {
    const fd = openChildTranscript(file);
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      if (len <= 0) return '';
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function extractChildPromptText(file: string): string {
  let sig = '';
  try {
    const st = fs.statSync(file);
    sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return '';
  }
  const cached = subagentPromptCache.get(file);
  if (cached && cached.sig === sig) return cached.text;

  const head = readHeadText(file, 65_536);
  if (!head) return '';
  let text = '';
  const nl = head.indexOf('\n');
  const firstLine = (nl >= 0 ? head.slice(0, nl) : head).trim();
  if (firstLine) {
    try {
      const obj: unknown = JSON.parse(firstLine);
      if (isObj(obj) && typeof obj.content === 'string') {
        const contentMatch = SYSTEM_CONTENT_RE.exec(obj.content);
        const body = (contentMatch ? contentMatch[1] : obj.content).replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, '');
        text = body.replace(/\s+/g, ' ').trim();
      }
    } catch { /* truncated first line (>16KB): fall back to raw normalized head */ }
  }
  if (!text) {
    const rawMatch = SYSTEM_CONTENT_RE.exec(head);
    const rawBody = (rawMatch ? rawMatch[1] : head).replace(/(?:\\r?\\n|\s)*<\/SYSTEM_MESSAGE>[\s\S]*$/i, '');
    text = rawBody.replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\s+/g, ' ').trim();
  }
  if (subagentPromptCache.size >= SUBAGENT_TAIL_CACHE_MAX) {
    const oldest = subagentPromptCache.keys().next().value;
    if (oldest) subagentPromptCache.delete(oldest);
  }
  subagentPromptCache.set(file, { sig, text });
  return text;
}

function readAgySubagentTail(convId: string, logPath?: string): SubagentTailInfo | null {
  if (!UUID_RE.test(convId)) return null;
  const file = resolveAgySubagentTranscript(convId) ?? (logPath && checkedChildPath(logPath));
  if (!file) return null;
  let sig = '';
  try {
    const st = fs.statSync(file);
    sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return null;
  }
  const cached = subagentTailCache.get(file);
  if (cached && cached.sig === sig) {
    return {
      ...cached.info,
      recentSteps: cached.info.recentSteps.map(s => ({ ...s, ...(s.files ? { files: [...s.files] } : {}) })),
      files: [...cached.info.files],
    };
  }
  const raw = readTailText(file);
  if (raw === null) return null;

  let model: string | undefined;
  let stepCount = 0;
  let maxStepIdx = 0;
  let latestThinking = '';
  let latestContent = '';
  let updatedAt: number | undefined;
  let settled = false;
  let settledAt: number | undefined;
  const recentSteps: StreamSubagentStep[] = [];
  const filesWritten: string[] = [];
  const filesRead: string[] = [];
  const seenKeys = new Set<string>();

  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let v: unknown;
    try { v = JSON.parse(t); } catch { continue; }
    if (!isObj(v)) continue;

    const type = str(v.type);
    const stepIdx = typeof v.step_index === 'number' ? v.step_index : -1;
    const status = str(v.status).toUpperCase();
    const at = parseMs(v.created_at);
    if (at) updatedAt = Math.max(updatedAt ?? 0, at);
    if (str(v.model)) model = str(v.model);
    if (stepIdx > maxStepIdx) maxStepIdx = stepIdx;

    if (type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') {
      // A new turn was dispatched to this subagent: drop previous round's settled summary while it thinks.
      latestThinking = '';
      latestContent = '';
      settled = false;
      settledAt = undefined;
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const th = str(v.thinking).trim();
      const ct = str(v.content).trim();
      if (th) latestThinking = clipSummary(th, 96);
      if (ct) latestContent = clipSummary(ct, 96);
      // A still-running planner turn clears any earlier round's `settled` flag without locking `stepIdx:PR`
      // so the subsequent `DONE` record for the same step is still parsed cleanly.
      if (status === 'RUNNING' || status === 'PENDING') {
        settled = false;
        settledAt = undefined;
        continue;
      }
      if (stepIdx >= 0) {
        const key = `${stepIdx}:PR`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      for (const s of recentSteps) if (s.status === 'running') s.status = 'done';
      const calls = Array.isArray(v.tool_calls) ? v.tool_calls.filter(isObj) : [];
      if (calls.length > 0) {
        settled = false;
        settledAt = undefined;
        for (const c of calls) {
          const parsed = summarizeToolCall(str(c.name) || 'tool', c.args);
          stepCount++;
          filesRead.push(...parsed.filesRead);
          filesWritten.push(...parsed.filesWritten);
          recentSteps.push({
            summary: parsed.summary,
            status: 'running',
            detail: toolDetail(str(c.name) || 'tool', c.args),
            files: mergeUniqueFiles(parsed.filesRead, parsed.filesWritten),
          });
          if (recentSteps.length > 6) recentSteps.shift();
        }
      } else {
        stepCount++;
        if (status === 'DONE') {
          settled = true;
          settledAt = at ?? updatedAt;
        } else {
          settled = false;
          settledAt = undefined;
        }
      }
    } else if (type === 'GENERIC') {
      if (status === 'RUNNING' || status === 'PENDING') {
        settled = false;
        settledAt = undefined;
        continue;
      }
      if (stepIdx >= 0) {
        const key = `${stepIdx}:G`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      const running = recentSteps.find(s => s.status === 'running');
      if (running) running.status = status === 'ERROR' || status === 'FAILED' ? 'error' : 'done';
    }
  }

  const runningStep = recentSteps.find(s => s.status === 'running');
  if (runningStep) {
    settled = false;
    settledAt = undefined;
  }
  const summary = runningStep?.summary || latestThinking || latestContent || recentSteps.at(-1)?.summary || undefined;
  const files = (mergeUniqueFiles(filesWritten, filesRead) ?? []).slice(0, 6);
  const info: SubagentTailInfo = {
    ...(model ? { model } : {}),
    ...(summary ? { summary } : {}),
    stepCount: Math.max(stepCount, maxStepIdx > 0 ? Math.ceil(maxStepIdx / 2) : 0),
    recentSteps,
    files,
    ...(updatedAt ? { updatedAt } : {}),
    ...(settled ? { settled: true, ...(settledAt ? { settledAt } : {}) } : {}),
    filePath: file,
    fileSig: `${checkedChildPath(file) ?? file}:${sig}`,
  };
  subagentTailCache.set(file, { sig, info });
  if (subagentTailCache.size > SUBAGENT_TAIL_CACHE_MAX) {
    const oldest = subagentTailCache.keys().next().value;
    if (oldest) subagentTailCache.delete(oldest);
  }
  return {
    ...info,
    recentSteps: info.recentSteps.map(s => ({ ...s, ...(s.files ? { files: [...s.files] } : {}) })),
    files: [...info.files],
  };
}

function parseMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

function calcThinkingSec(prevAt: number | undefined, curAt: number | undefined): number | undefined {
  if (!prevAt || !curAt || curAt <= prevAt) return undefined;
  const deltaMs = curAt - prevAt;
  if (deltaMs < 400 || deltaMs > 60 * 60 * 1000) return undefined;
  return Math.max(1, Math.round(deltaMs / 1000));
}

function toolDetail(name: string, rawArgs: unknown): string | undefined {
  const args = isObj(rawArgs) ? rawArgs : {};
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = unquoteArg(args[k]);
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };
  const val = pick('CommandLine', 'command', 'cmd', 'Path', 'TargetFile', 'file_path', 'path', 'Query', 'query', 'pattern', 'Pattern');
  if (!val) return undefined;
  const oneLine = val.replace(/\s+/g, ' ').trim();
  const cps = [...oneLine];
  const clipped = cps.length > 140 ? cps.slice(0, 140).join('') + '…' : oneLine;
  return `${name}: ${clipped}`;
}

function mergeUniqueFiles(a: string[], b: string[]): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...a, ...b]) {
    const clean = raw.replace(/^\\\\\?\\/, '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.length ? out : undefined;
}

function normalizeTodoStatus(raw: unknown): StreamTodoStatus {
  const s = str(raw).toLowerCase();
  if (s === 'done' || s === 'completed') return 'done';
  if (s === 'in_progress' || s === 'running' || s === 'active') return 'in_progress';
  if (s === 'skipped' || s === 'cancelled' || s === 'canceled') return 'skipped';
  if (s === 'failed' || s === 'error') return 'failed';
  return 'pending';
}

// Extracts latest live checklist items from agy (`update_steps`), Claude (`TodoWrite`), or Codex (`update_plan`).
export function extractTodosFromToolCall(rawName: string, rawArgs: unknown): StreamTodoItem[] | null {
  const shortName = rawName.replace(/^mcp_[^_]+_/, '').split(':').pop() ?? rawName;
  const unwrapped = isObj(rawArgs) ? rawArgs : unquoteArg(rawArgs);
  if (!isObj(unwrapped)) return null;

  let list: unknown = null;
  if (shortName === 'update_steps') list = unquoteArg(unwrapped.steps);
  else if (shortName === 'TodoWrite') list = unquoteArg(unwrapped.todos);
  else if (shortName === 'update_plan') list = unquoteArg(unwrapped.plan);
  else return null;

  if (!Array.isArray(list)) return null;
  const items: StreamTodoItem[] = [];
  for (const rawItem of list) {
    const item = isObj(rawItem) ? rawItem : unquoteArg(rawItem);
    if (!isObj(item)) continue;
    const title = str(item.title || item.content || item.step || item.activeForm).trim();
    if (!title) continue;
    items.push({ title, status: normalizeTodoStatus(item.status) });
  }
  return items;
}

function todoToolSummary(items: StreamTodoItem[]): string {
  if (items.length === 0) return '清空任务清单';
  const done = items.filter(i => i.status === 'done').length;
  return done > 0 ? `更新任务清单（已完成 ${done}/${items.length}）` : `更新任务清单（共 ${items.length} 项）`;
}

export interface SubagentHookState {
  conversationId: string;
  status: StreamSubagentStatus;
  model?: string;
  transcriptPath?: string;
  updatedAt: number;
  hookAt: number;
  eventRank: number;
  initialNumSteps?: number;
}

interface RawSubagent extends StreamSubagent {
  logPath?: string;
  turnIdx: number;
  lastDispatchAt?: number;
  repliedAt?: number;
  replySummary?: string;
}

interface RawBgTask extends StreamBgTask {
  toolUseId?: string;
  rawOutputFile?: string;
  completionSummary?: string;
  turnIdx: number;
  completedTurnIdx?: number;
  startedSeq?: number;
  settledSeq?: number;
  inTruncatedHead?: boolean;
  completedInTruncatedHead?: boolean;
}

export interface ParsedTranscriptStream {
  blocks: StreamBlock[];
  todos: StreamTodoItem[];
  subagents: StreamSubagent[];
  bgTasks: StreamBgTask[];
}

function createTranscriptParser(agent: AgentKind, keyPrefix: string) {
  const blocks: StreamBlock[] = [];
  let latestTodos: StreamTodoItem[] = [];
  let latestTodosTurnIdx: number | undefined;
  let latestTodosSeq: number | undefined;
  let latestTodosInTruncatedHead = false;
  const toolIndex = new Map<string, { step: Extract<StreamBlock, { kind: 'step' }>; entry: StreamToolEntry }>();
  const rawSubagents: RawSubagent[] = [];
  const subagentsById = new Map<string, RawSubagent>();
  const rawBgTasks: RawBgTask[] = [];
  const bgTasksById = new Map<string, RawBgTask>();
  const bgTasksByToolUse = new Map<string, RawBgTask>();
  let bgEventSeq = 0;
  const claudePendingCmds = new Map<string, {
    kind: StreamBgTaskKind;
    name: string;
    command?: string;
    startedAt?: number;
    entry: StreamToolEntry;
  }>();
  const claudePendingStops = new Map<string, string>();
  const pendingAgyCmds: Array<{
    callId: string;
    stepIdx: number;
    kind: StreamBgTaskKind;
    name: string;
    command?: string;
    startedAt?: number;
    entry: StreamToolEntry;
    step?: Extract<StreamBlock, { kind: 'step' }>;
  }> = [];
  const pendingAgyKills: Array<{ callId: string; stepIdx: number; totalTools: number; taskId: string }> = [];
  const codexPendingCmds = new Map<string, {
    name: string;
    command?: string;
    startedAt?: number;
    entry: StreamToolEntry;
  }>();
  const codexPendingStdin = new Map<string, string>();
  const pendingAgySpawns: Array<{
    sub: RawSubagent;
    entry: StreamToolEntry;
    step?: Extract<StreamBlock, { kind: 'step' }>;
    callId: string;
    promptFull: string;
    promptTail: string;
  }> = [];
  const unresolvedAgyReceipts = new Map<string, { convId: string; at?: number; failed: boolean; candidates: typeof pendingAgySpawns }>();
  const repliedAgySenders = new Map<string, { at?: number; summary?: string }>();
  const dispatchedAgyRecipients = new Map<string, { at: number; turnIdx: number }>();
  let userTurnIdx = 0;
  let recordOffset = 0;
  let recordId = '';
  let recordToolSeq = 0;
  let lastEventAt: number | undefined;
  let appendingTruncatedHead = false;
  let pendingCodexThinking = '';
  let pendingCodexAt: number | undefined;
  const seenAgyKeys = new Set<string>();

  const nextId = (kind: string) => `${keyPrefix}-${kind}-${recordId}${kind === 'tool' ? `-${recordToolSeq++}` : ''}`;
  const registerSubagent = (sub: RawSubagent) => {
    const key = sub.id.toLowerCase();
    const existing = subagentsById.get(key);
    if (existing) {
      Object.assign(existing, sub);
      return existing;
    }
    rawSubagents.push(sub);
    subagentsById.set(key, sub);
    return sub;
  };
  const lookupSubagent = (id: string): RawSubagent | undefined => subagentsById.get(id.toLowerCase());
  const registerBgTask = (bg: RawBgTask) => {
    const key = bg.id.toLowerCase();
    const existing = bgTasksById.get(key);
    if (existing) {
      const sameRunningRun = existing.status === 'running' && bg.status === 'running' && existing.turnIdx === bg.turnIdx;
      const prevStartedSeq = sameRunningRun ? existing.startedSeq : undefined;
      if (!sameRunningRun) {
        delete existing.recovered;
        delete existing.settledSeq;
        delete existing.exitCode;
        delete existing.completionSummary;
        delete existing.completedTurnIdx;
        delete existing.summary;
        delete existing.outputTail;
        delete existing.outputFile;
        delete existing.rawOutputFile;
        delete existing.outputBytes;
        delete existing.inTruncatedHead;
        delete existing.completedInTruncatedHead;
        existing.startedSeq = ++bgEventSeq;
      }
      Object.assign(existing, bg);
      if (prevStartedSeq !== undefined) existing.startedSeq = prevStartedSeq;
      if (bg.toolUseId) bgTasksByToolUse.set(bg.toolUseId, existing);
      return existing;
    }
    if (bg.startedSeq === undefined) bg.startedSeq = ++bgEventSeq;
    rawBgTasks.push(bg);
    bgTasksById.set(key, bg);
    if (bg.toolUseId) bgTasksByToolUse.set(bg.toolUseId, bg);
    return bg;
  };
  const lookupBgTask = (id: string): RawBgTask | undefined => bgTasksById.get(id.toLowerCase());
  const lookupBgTaskByToolUse = (toolUseId: string): RawBgTask | undefined => bgTasksByToolUse.get(toolUseId);
  const recordTodoUpdate = (items: StreamTodoItem[]) => {
    latestTodos = items;
    latestTodosTurnIdx = userTurnIdx;
    latestTodosSeq = ++bgEventSeq;
    latestTodosInTruncatedHead = appendingTruncatedHead;
  };
  const isLongLivedBgKind = (k: StreamBgTaskKind) => k === 'daemon' || k === 'monitor';
  const normBgText = (s: string | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const GENERIC_SHELL_RUNNERS = new Set([
    'node', 'python', 'python3', 'py', 'pwsh', 'powershell', 'bash', 'sh', 'zsh', 'cmd', 'env', 'tsx', 'ts-node', 'ego-browser',
  ]);
  const SUBCOMMAND_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo', 'go', 'git', 'docker', 'kubectl', 'wrangler', 'uv']);
  const READONLY_PROBE_CMDS = new Set([
    'ls', 'dir', 'pwd', 'echo', 'cat', 'type', 'get-childitem', 'get-content', 'stat', 'find',
    'rg', 'grep', 'head', 'tail', 'wc', 'which', 'where', 'list-directory', 'printenv', 'whoami', 'id', 'uname', 'date',
  ]);
  const bgWorkKeys = (bg: RawBgTask): Set<string> => {
    const keys = new Set<string>();
    const cmd = bg.command?.trim() ?? '';
    if (!cmd) return keys;
    // 1. Strip leading `Set-Location ...;` / `cd ... &&` wrappers and check main command FIRST so read-only
    //    inspection commands (e.g. `cat ./tools/verify.mjs`) can NEVER recover an earlier execution failure.
    const stripped = cmd
      .replace(/^(?:(?:set-location|sl|cd)\s+[^;&\r\n]+[;&]+\s*)+/i, '')
      .trim();
    const tokens = stripped
      .split(/\s+/)
      .map(t => t.replace(/^["'`]+|["'`;,&|]+$/g, '').toLowerCase())
      .filter(Boolean);
    const t0 = tokens[0] ? path.basename(tokens[0]).replace(/\.exe$/i, '') : '';
    if (!t0 || READONLY_PROBE_CMDS.has(t0)) return keys;

    // 2. Extract full normalized script paths (never bare basenames or arbitrary project parent dirs).
    //    Only scripts inside a `.tmp/` task scratch subdir share a same-runner scratch-dir key (iterative temp scripts).
    const pathRe = /(?:file:\/\/\/|[A-Za-z]:[\\/]|(?:\.\.?|\/)[^\s"'`()]*?[\\/]|[\w.-]+[\\/])[^\s"'`();&|]+\.(?:m?js|cjs|tsx?|py|ps1|sh|bash|rb|go|rs)\b/gi;
    let pm: RegExpExecArray | null;
    while ((pm = pathRe.exec(cmd)) !== null) {
      const clean = pm[0]
        .replace(/^file:\/\/\//i, '')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .toLowerCase();
      if (!clean) continue;
      keys.add(`path:${clean}`);
      const slashIdx = clean.lastIndexOf('/');
      if (slashIdx > 0) {
        const parentDir = clean.slice(0, slashIdx);
        if (/(?:^|\/)\.tmp\/.+/.test(parentDir)) {
          keys.add(`tmpdir:${t0}|${parentDir}`);
        }
      }
    }

    // 3. Derive specific tool+subcommand fingerprint for non-generic runners.
    if (!GENERIC_SHELL_RUNNERS.has(t0)) {
      if (SUBCOMMAND_RUNNERS.has(t0)) {
        const t1 = tokens[1] && !tokens[1].startsWith('-') ? tokens[1] : '';
        const t2 = (t1 === 'run' || t1 === 'exec') && tokens[2] && !tokens[2].startsWith('-') ? tokens[2] : '';
        if (t2) keys.add(`cmd:${t0} ${t1} ${t2}`);
        else if (t1) keys.add(`cmd:${t0} ${t1}`);
      } else if (!t0.includes('/') && !t0.includes('\\')) {
        keys.add(`cmd:${t0}`);
      }
    }
    return keys;
  };
  const isRelatedBgWork = (prev: RawBgTask, next: RawBgTask): boolean => {
    const prevCmd = normBgText(prev.command);
    const nextCmd = normBgText(next.command);
    const prevName = normBgText(prev.name);
    const nextName = normBgText(next.name);
    const bothHaveCmd = Boolean(prevCmd && nextCmd);
    if (isLongLivedBgKind(prev.kind)) {
      if (prev.kind !== next.kind) return false;
      // When both daemons/monitors have explicit commands, require exact command match (never collapse by generic title like "Dev server").
      if (bothHaveCmd) return prevCmd === nextCmd;
      return Boolean(prevName && nextName && prevName === nextName);
    }
    if (isLongLivedBgKind(next.kind)) return false;
    if (bothHaveCmd) {
      if (prevCmd === nextCmd) return true;
      const prevKeys = bgWorkKeys(prev);
      if (prevKeys.size === 0) return false;
      for (const k of bgWorkKeys(next)) {
        if (prevKeys.has(k)) return true;
      }
      return false;
    }
    return Boolean(prevName && nextName && prevName === nextName);
  };
  const markBgSettled = (bg: RawBgTask) => {
    if (bg.settledSeq === undefined) bg.settledSeq = ++bgEventSeq;
    bg.completedInTruncatedHead = appendingTruncatedHead;
    if (bg.status !== 'done') return;
    for (const prev of rawBgTasks) {
      if (prev === bg || prev.status !== 'error' || prev.recovered) continue;
      // Never auto-recover across the >4MB HEAD/TAIL truncation gap where intervening turns may have been omitted.
      if (prev.inTruncatedHead || prev.completedInTruncatedHead || bg.inTruncatedHead) continue;
      const sameTurn = prev.turnIdx === bg.turnIdx
        || (prev.completedTurnIdx !== undefined && bg.completedTurnIdx !== undefined && prev.completedTurnIdx === bg.completedTurnIdx);
      if (!sameTurn) continue;
      if (!isRelatedBgWork(prev, bg)) continue;
      const hasSeq = bg.startedSeq !== undefined && prev.settledSeq !== undefined;
      const hasTime = bg.startedAt !== undefined && prev.updatedAt !== undefined;
      if (!hasSeq && !hasTime) continue;
      if (hasSeq && bg.startedSeq! <= prev.settledSeq!) continue;
      if (hasTime && bg.startedAt! < prev.updatedAt!) continue;
      prev.recovered = true;
    }
  };

  const applyClaudeTaskNotification = (raw: string, at?: number): boolean => {
    if (!raw.includes('<task-notification')) return false;
    const segments = raw.match(TASK_NOTIFICATION_BLOCK_RE) ?? [raw];
    for (const seg of segments) {
      const taskId = extractXmlTag(seg, 'task-id');
      const toolUseId = extractXmlTag(seg, 'tool-use-id');
      const outputFile = extractXmlTag(seg, 'output-file');
      const rawStatus = extractXmlTag(seg, 'status').toLowerCase();
      const summaryRaw = extractXmlTag(seg, 'summary');
      const exitMatch = CLAUDE_SUMMARY_EXIT_RE.exec(summaryRaw);
      const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
      let nextStatus: StreamBgTaskStatus = 'done';
      if (rawStatus === 'failed' || rawStatus === 'error') nextStatus = 'error';
      else if (rawStatus === 'killed' || rawStatus === 'stopped' || rawStatus === 'canceled' || rawStatus === 'cancelled') nextStatus = 'stopped';
      else if (exitCode !== undefined && exitCode !== 0) nextStatus = 'error';

      const bg = (taskId ? lookupBgTask(taskId) : undefined) ?? (toolUseId ? lookupBgTaskByToolUse(toolUseId) : undefined);
      if (bg) {
        // Ignore stale late notifications belonging to an earlier run of a reused task ID.
        if (toolUseId && bg.toolUseId && bg.toolUseId !== toolUseId) continue;
        if (at !== undefined && bg.startedAt !== undefined && at < bg.startedAt - 1_000) continue;
        bg.status = nextStatus;
        if (exitCode !== undefined) bg.exitCode = exitCode;
        if (outputFile && !bg.rawOutputFile) bg.rawOutputFile = outputFile;
        if (summaryRaw) bg.completionSummary = compactCommandName(summaryRaw, 96);
        if (at) bg.updatedAt = Math.max(bg.updatedAt ?? 0, at);
        bg.completedTurnIdx = userTurnIdx;
        markBgSettled(bg);
        continue;
      }

      const sub = (toolUseId ? lookupSubagent(toolUseId) : undefined) ?? (taskId ? lookupSubagent(taskId) : undefined);
      if (sub) {
        sub.status = nextStatus === 'error' ? 'error' : 'done';
        if (at) sub.updatedAt = Math.max(sub.updatedAt ?? 0, at);
        if (summaryRaw) sub.replySummary = clipSummary(summaryRaw, 96);
      }
    }
    return true;
  };

  const markLatestStepAllDone = () => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === 'step') {
        if (b.active) {
          b.active = false;
          for (const t of b.tools) if (t.status === 'running') t.status = 'done';
        }
        break;
      }
      if (b.kind === 'user') break;
    }
  };

  const markToolEntry = (target: { step: Extract<StreamBlock, { kind: 'step' }>; entry: StreamToolEntry }, failed: boolean) => {
    target.entry.status = failed ? 'error' : 'done';
    if (target.step.tools.every(t => t.status !== 'running')) target.step.active = false;
  };

  const markTrailingErrorRecovered = () => {
    const prev = blocks.at(-1);
    if (prev && prev.kind === 'error' && !prev.recovered) {
      prev.recovered = true;
    }
  };

  const pushErrorBlock = (opts: { id: string; raw: string; reason?: string; code?: string; at?: number }) => {
    const parsed = classifyTurnError(opts.raw, { reason: opts.reason, code: opts.code });
    const prev = blocks.at(-1);
    if (prev && prev.kind === 'error' && !prev.recovered && prev.severity === parsed.severity) {
      prev.attempts = Math.max((prev.attempts ?? 1) + 1, parsed.attempt ?? 1);
      prev.summary = parsed.summary;
      if (parsed.detail) prev.detail = cap(parsed.detail, MAX_BLOCK_TEXT);
      if (opts.at) prev.at = opts.at;
      return;
    }
    blocks.push({
      id: opts.id,
      kind: 'error',
      severity: parsed.severity,
      summary: parsed.summary,
      ...(parsed.detail ? { detail: cap(parsed.detail, MAX_BLOCK_TEXT) } : {}),
      ...(parsed.attempt && parsed.attempt > 1 ? { attempts: parsed.attempt } : {}),
      ...(opts.at ? { at: opts.at } : {}),
    });
  };

  function bindAgySpawn(index: number, convId: string, failed: boolean, at?: number): boolean {
    if (index < 0 || lookupSubagent(convId)) return false;
    const [spawned] = pendingAgySpawns.splice(index, 1);
    const key = convId.toLowerCase();
    subagentsById.delete(spawned.sub.id.toLowerCase());
    spawned.sub.id = spawned.entry.subagentId = convId;
    if (failed) spawned.sub.status = 'error';
    if (at) spawned.sub.updatedAt = at;
    // Apply any follow-up `send_message` that arrived before the spawn receipt resolved.
    const priorDispatch = dispatchedAgyRecipients.get(key);
    dispatchedAgyRecipients.delete(key);
    if (priorDispatch) {
      spawned.sub.lastDispatchAt = Math.max(spawned.sub.lastDispatchAt ?? 0, priorDispatch.at);
      spawned.sub.turnIdx = Math.max(spawned.sub.turnIdx, priorDispatch.turnIdx);
      spawned.sub.updatedAt = Math.max(spawned.sub.updatedAt ?? 0, priorDispatch.at);
    }
    // Apply any SYSTEM_MESSAGE reply from this subagent that arrived before the receipt resolved,
    // then release the consumed entry so stale replies cannot leak across re-dispatches.
    const priorReply = repliedAgySenders.get(key);
    repliedAgySenders.delete(key);
    const replyValid = priorReply && !failed && (
      !spawned.sub.lastDispatchAt ||
      (priorReply.at !== undefined && priorReply.at >= spawned.sub.lastDispatchAt)
    );
    if (replyValid) {
      spawned.sub.status = 'done';
      spawned.sub.repliedAt = priorReply.at ?? spawned.sub.updatedAt ?? Date.now();
      if (priorReply.at) spawned.sub.updatedAt = Math.max(spawned.sub.updatedAt ?? 0, priorReply.at);
      if (priorReply.summary) spawned.sub.replySummary = priorReply.summary;
    }
    subagentsById.set(key, spawned.sub);
    if (spawned.step) markToolEntry({ step: spawned.step, entry: spawned.entry }, failed);
    return true;
  }

  function matchSpawnAgainstChildPrompt(
    candidates: typeof pendingAgySpawns,
    childPrompt: string,
  ): (typeof pendingAgySpawns)[number] | undefined {
    if (!childPrompt) return undefined;
    // Rank candidates with strict hierarchical tiers so a shorter prompt quoted inside a longer
    // sibling prompt (even with its role name mentioned) can NEVER outscore the true prompt:
    //   Tier 4: exact equality with full prompt
    //   Tier 3: anchored start match + tail match (disambiguates >2048-char shared headers)
    //   Tier 2: anchored start match or anchored end match
    //   Tier 1: unanchored full-prompt containment (fallback only when child has wrapper text)
    // Role presence only breaks an exact (tier, primaryScore) tie.
    const scored = candidates.map((spawn) => {
      const full = spawn.promptFull;
      const tail = spawn.promptTail;
      let tier = 0;
      let primary = 0;
      if (full.length >= 8) {
        const startsWithFull = childPrompt.startsWith(full);
        const fullStartsWithChild = full.startsWith(childPrompt) && childPrompt.length >= 8;
        const endsWithTail = tail.length >= 16 && childPrompt.endsWith(tail);
        const hasTail = tail.length >= 16 && childPrompt.includes(tail);
        if (childPrompt === full) {
          tier = 4;
          primary = full.length;
        } else if (startsWithFull && (endsWithTail || hasTail)) {
          tier = 3;
          primary = full.length + tail.length;
        } else if (startsWithFull || fullStartsWithChild) {
          tier = 2;
          primary = Math.min(full.length, childPrompt.length);
        } else if (endsWithTail) {
          tier = 2;
          primary = tail.length;
        } else if (childPrompt.includes(full)) {
          tier = 1;
          primary = full.length;
        }
      } else if (tail.length >= 16 && childPrompt.endsWith(tail)) {
        tier = 2;
        primary = tail.length;
      }
      const roleTie = spawn.sub.role && spawn.sub.role.length >= 4 && childPrompt.includes(spawn.sub.role) ? 1 : 0;
      return { spawn, tier, primary, roleTie };
    });

    const cmp = (
      a: { tier: number; primary: number; roleTie: number },
      b: { tier: number; primary: number; roleTie: number },
    ) => (a.tier - b.tier) || (a.primary - b.primary) || (a.roleTie - b.roleTie);

    let best: (typeof scored)[number] | undefined;
    for (const s of scored) {
      if (s.tier <= 0) continue;
      if (!best || cmp(s, best) > 0) best = s;
    }
    if (!best) return undefined;
    const winners = scored.filter((s) => s.tier > 0 && cmp(s, best!) === 0);
    return winners.length === 1 ? winners[0].spawn : undefined;
  }

  function resolvePendingReceipts(hooks?: ReadonlyMap<string, SubagentHookState>): boolean {
    let changed = false;
    let progress = true;
    while (progress) {
      progress = false;
      for (const [id, receipt] of unresolvedAgyReceipts) {
        const candidates = receipt.candidates.filter(spawn => pendingAgySpawns.includes(spawn));
        if (!candidates.length || lookupSubagent(id)) {
          unresolvedAgyReceipts.delete(id);
          continue;
        }
        const hinted = hooks?.get(id)?.transcriptPath;
        const childFile = resolveAgySubagentTranscript(receipt.convId) ?? (hinted && checkedChildPath(hinted));
        let winner: (typeof pendingAgySpawns)[number] | undefined;
        if (childFile) {
          const childPrompt = extractChildPromptText(childFile);
          winner = matchSpawnAgainstChildPrompt(candidates, childPrompt);
        } else if (candidates.length === 1 && receipt.candidates.length > 1) {
          // All sibling candidates in the same batch were already matched unambiguously -> last one left is unique.
          winner = candidates[0];
        }
        if (winner && bindAgySpawn(pendingAgySpawns.indexOf(winner), receipt.convId, receipt.failed, receipt.at)) {
          unresolvedAgyReceipts.delete(id);
          changed = true;
          progress = true;
        }
      }
    }
    return changed;
  }

  // Marks one running tool in the latest active step complete (for per-tool GENERIC DONE/ERROR records).
  const markNextRunningTool = (failed: boolean) => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === 'step') {
        if (b.active) {
          const running = b.tools.find(t => t.status === 'running');
          if (running) running.status = failed ? 'error' : 'done';
          if (b.tools.every(t => t.status !== 'running')) b.active = false;
        }
        break;
      }
      if (b.kind === 'user') break;
    }
  };

  const applyAgy = (v: Obj) => {
    const type = str(v.type);
    const stepIdx = typeof v.step_index === 'number'
      ? v.step_index
      : typeof v.step_index === 'string' && /^\d+$/.test(v.step_index)
        ? Number(v.step_index)
        : -1;
    const status = str(v.status).toUpperCase();
    const at = parseMs(v.created_at);
    const model = str(v.model) || undefined;

    if (type === 'USER_INPUT') {
      if (v.source !== 'USER_EXPLICIT') return;
      if (stepIdx >= 0) {
        const key = `${stepIdx}:USER_INPUT`;
        if (seenAgyKeys.has(key)) return;
        seenAgyKeys.add(key);
      }
      markLatestStepAllDone();
      const text = cleanAgyUserInput(str(v.content));
      if (text) {
        userTurnIdx++;
        blocks.push({
          id: stepIdx >= 0 ? `${keyPrefix}-agy-u-${stepIdx}` : nextId('u'),
          kind: 'user',
          text: cap(text, MAX_BLOCK_TEXT),
          at,
        });
      }
      if (at) lastEventAt = at;
      return;
    }

    if (type === 'SYSTEM_MESSAGE') {
      const content = str(v.content);
      // Parse message routing strictly from the `[Message] ... content=` envelope so command stdout
      // quoting `sender=<UUID>` can never hijack a background-task completion into the subagent branch.
      const msgIdx = content.indexOf('[Message]');
      const contentIdx = content.indexOf('content=', msgIdx >= 0 ? msgIdx : 0);
      const envelope = contentIdx >= 0 ? content.slice(msgIdx >= 0 ? msgIdx : 0, contentIdx) : '';
      const bodyAfterContent = contentIdx >= 0 ? content.slice(contentIdx + 'content='.length) : content;
      const bgSender = envelope ? SYSTEM_BG_TASK_SENDER_RE.exec(envelope)?.[1] : undefined;
      const sender = !bgSender && envelope ? SYSTEM_SENDER_RE.exec(envelope)?.[1] : undefined;
      if (sender) {
        const key = sender.toLowerCase();
        const snippet = clipSummary(bodyAfterContent, 96);
        const prevReply = repliedAgySenders.get(key);
        const pendingDispatch = dispatchedAgyRecipients.get(key);
        const staleVsPrev = prevReply?.at !== undefined && (at === undefined || at < prevReply.at);
        const staleVsDispatch = pendingDispatch !== undefined && (at === undefined || at < pendingDispatch.at);
        if (!staleVsPrev && !staleVsDispatch) {
          repliedAgySenders.set(key, { at, ...(snippet ? { summary: snippet } : {}) });
        }
        const sub = lookupSubagent(sender);
        if (sub) {
          const staleForSub =
            (sub.lastDispatchAt !== undefined && at !== undefined && at < sub.lastDispatchAt) ||
            (sub.repliedAt !== undefined && at !== undefined && at < sub.repliedAt);
          if (!staleForSub) {
            sub.status = 'done';
            sub.repliedAt = at ?? sub.updatedAt ?? Date.now();
            if (at) sub.updatedAt = Math.max(sub.updatedAt ?? 0, at);
            if (snippet) sub.replySummary = snippet;
          }
        }
        return;
      }
      const bodyNoEndTag = bodyAfterContent.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, '');
      const finishLogMatch = AGY_BG_FINISH_LOG_RE.exec(bodyNoEndTag);
      const finishLogPath = finishLogMatch ? fileUriToFsPath(finishLogMatch[1]) : '';
      const bodyClean = finishLogMatch && finishLogPath ? bodyNoEndTag.slice(0, finishLogMatch.index) : bodyNoEndTag;
      const outMatch = /Command output:\r?\n/i.exec(bodyClean);
      const header = outMatch ? bodyClean.slice(0, outMatch.index) : bodyClean;
      const bgId = bgSender ?? AGY_BG_FINISHED_RE.exec(header)?.[1];
      if (bgId) {
        const bg = lookupBgTask(bgId.trim());
        if (bg) {
          const msgAt = parseMs(SYSTEM_TIMESTAMP_RE.exec(envelope)?.[1]);
          const doneAt = msgAt ?? at;
          // Ignore stale late SYSTEM_MESSAGE from an earlier run when a task ID is reused in a newer turn.
          if (bg.startedAt !== undefined && doneAt !== undefined && doneAt < bg.startedAt - 1_000) return;
          if (finishLogPath && !bg.rawOutputFile) bg.rawOutputFile = finishLogPath;
          const rawOut = outMatch ? bodyClean.slice(outMatch.index + outMatch[0].length) : '';
          const exitMatch = AGY_EXIT_CODE_RE.exec(header);
          const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
          const durationMatch = AGY_DURATION_RE.exec(header);
          const durationMs = durationMatch ? parseAgyDurationMs(durationMatch[1]) : undefined;
          const formatted = formatOutputTail(rawOut);
          bg.status = exitCode !== undefined && exitCode !== 0 ? 'error' : 'done';
          if (exitCode !== undefined) bg.exitCode = exitCode;
          if (formatted.outputTail) bg.outputTail = formatted.outputTail;
          bg.completionSummary = formatted.lastLine || (exitCode !== undefined ? `已退出（退出码 ${exitCode}）` : '后台任务已完成');
          if (doneAt !== undefined) {
            bg.updatedAt = Math.max(bg.startedAt ?? 0, doneAt);
            if (durationMs !== undefined) bg.startedAt = Math.max(0, bg.updatedAt - durationMs);
          }
          bg.completedTurnIdx = userTurnIdx;
          markBgSettled(bg);
        }
      }
      return;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (stepIdx >= 0) {
        const key = `${stepIdx}:PLANNER_RESPONSE`;
        if (seenAgyKeys.has(key)) return;
        seenAgyKeys.add(key);
      }
      markLatestStepAllDone();
      markTrailingErrorRecovered();
      pendingAgyKills.length = 0;
      const thinking = str(v.thinking).trim();
      const content = str(v.content).trim();
      const calls = Array.isArray(v.tool_calls) ? v.tool_calls.filter(isObj) : [];
      const tools: StreamToolEntry[] = calls.map((c, idx) => {
        const rawName = str(c.name) || 'tool';
        const shortName = rawName.replace(/^mcp_[^_]+_/, '').split(':').pop() ?? rawName;
        const todoUpdate = extractTodosFromToolCall(rawName, c.args);
        if (todoUpdate) recordTodoUpdate(todoUpdate);
        const parsed = summarizeToolCall(rawName, c.args);
        const callId = str(c.id) || `agy-${stepIdx}-${idx}`;
        const entry: StreamToolEntry = {
          id: callId,
          name: rawName,
          summary: todoUpdate ? todoToolSummary(todoUpdate) : parsed.summary,
          detail: todoUpdate ? undefined : toolDetail(rawName, c.args),
          status: 'running',
          files: mergeUniqueFiles(parsed.filesRead, parsed.filesWritten),
        };

        if (shortName === 'invoke_subagent') {
          const a = unquoteObj(c.args);
          const typeName = str(a.TypeName || a.typeName).trim();
          const role = str(a.Role || a.role).trim();
          const mArg = str(a.Model || a.model).trim();
          const tempId = `${keyPrefix}-sub-${stepIdx >= 0 ? stepIdx : recordId}-${idx}`;
          const name = typeName || role || 'subagent';
          const sub = registerSubagent({
            id: tempId,
            kind: 'subagent',
            name,
            ...(role && role !== name ? { role } : {}),
            ...(mArg && mArg !== 'inherit' ? { model: mArg } : model ? { model } : {}),
            status: 'running',
            startedAt: at,
            updatedAt: at,
            lastDispatchAt: at,
            turnIdx: userTurnIdx,
          });
          const rawPrompt = str(a.Prompt || a.prompt).replace(/\s+/g, ' ').trim();
          const promptFull = rawPrompt.slice(0, 65_536);
          const promptTail = rawPrompt.length > 256 ? rawPrompt.slice(-256) : '';
          entry.subagentId = sub.id;
          pendingAgySpawns.push({ sub, entry, callId, promptFull, promptTail });
        } else if (shortName === 'swarm') {
          const a = unquoteObj(c.args);
          const act = str(a.action).toLowerCase();
          if (act === 'add') {
            const base = str(a.name).trim() || 'worker';
            const mArg = str(a.model).trim() || model;
            const brief = clipSummary(str(a.brief), 56) || undefined;
            const tasksList = Array.isArray(a.tasks) ? a.tasks : null;
            const nVal = typeof a.n === 'number' && Number.isFinite(a.n) && a.n > 1 ? Math.min(12, Math.floor(a.n)) : 1;
            const names = tasksList && tasksList.length > 0
              ? tasksList.map((_, i) => `${base}-${i + 1}`)
              : nVal > 1
                ? Array.from({ length: nVal }, (_, i) => `${base}-${i + 1}`)
                : [base];
            names.forEach((nm, i) => {
              const sid = `swarm:${nm}`;
              const taskRole = tasksList && typeof tasksList[i] === 'string' ? clipSummary(tasksList[i], 56) : brief;
              registerSubagent({
                id: sid,
                kind: 'swarm',
                name: nm,
                ...(taskRole ? { role: taskRole } : {}),
                ...(mArg ? { model: mArg } : {}),
                status: 'running',
                startedAt: at,
                updatedAt: at,
                lastDispatchAt: at,
                turnIdx: userTurnIdx,
              });
              if (i === 0) entry.subagentId = sid;
            });
          } else if (act === 'kill') {
            const nm = str(a.name).trim();
            if (nm) {
              const sub = lookupSubagent(`swarm:${nm}`) ?? rawSubagents.find(s => s.kind === 'swarm' && s.name === nm);
              if (sub) {
                sub.status = 'done';
                if (at) sub.updatedAt = at;
              }
            }
          }
        } else if (shortName === 'manage_subagents') {
          const a = unquoteObj(c.args);
          const act = str(a.Action || a.action).toLowerCase();
          if (act === 'kill_all') {
            for (const s of rawSubagents) {
              if (s.kind === 'subagent' && s.status === 'running') {
                s.status = 'done';
                if (at) s.updatedAt = at;
              }
            }
          } else if (act === 'kill') {
            const ids = Array.isArray(a.ConversationIds) ? a.ConversationIds : [];
            for (const rawId of ids) {
              const sub = typeof rawId === 'string' ? lookupSubagent(rawId) : undefined;
              if (sub) {
                sub.status = 'done';
                if (at) sub.updatedAt = at;
              }
            }
          }
        } else if (shortName === 'send_message') {
          const a = unquoteObj(c.args);
          const recipient = str(a.Recipient || a.recipient).trim();
          const sub = recipient ? lookupSubagent(recipient) : undefined;
          if (sub) {
            repliedAgySenders.delete(sub.id.toLowerCase());
            sub.status = 'running';
            sub.lastDispatchAt = at ?? Date.now();
            if (at) sub.updatedAt = at;
            sub.turnIdx = userTurnIdx;
            delete sub.repliedAt;
            delete sub.replySummary;
            entry.subagentId = sub.id;
          } else if (recipient && UUID_RE.test(recipient)) {
            // Re-dispatch arrived before the spawn receipt bound `recipient`: wipe any stale round-1 reply
            // and record the new dispatch timestamp so `bindAgySpawn` keeps the subagent `running`.
            const key = recipient.toLowerCase();
            repliedAgySenders.delete(key);
            dispatchedAgyRecipients.set(key, { at: at ?? Date.now(), turnIdx: userTurnIdx });
            entry.subagentId = recipient;
          }
        } else if (shortName === 'run_command' || shortName === 'schedule') {
          const a = unquoteObj(c.args);
          const cmd = str(a.CommandLine || a.command || a.Prompt || a.prompt).trim();
          const summaryName = str(a.toolSummary).trim() || compactCommandName(cmd) || (shortName === 'schedule' ? '定时任务' : '后台命令');
          const kind: StreamBgTaskKind = a.IsDaemon === true ? 'daemon' : shortName === 'schedule' ? 'task' : 'shell';
          pendingAgyCmds.push({
            callId,
            stepIdx,
            kind,
            name: summaryName,
            ...(cmd ? { command: cap(cmd, 500) } : {}),
            startedAt: at,
            entry,
          });
          if (pendingAgyCmds.length > 24) pendingAgyCmds.shift();
        } else if (shortName === 'manage_task') {
          const a = unquoteObj(c.args);
          const act = str(a.Action || a.action).toLowerCase();
          if (act === 'kill') {
            const tid = str(a.TaskId || a.taskId).trim();
            if (tid) {
              pendingAgyKills.push({ callId, stepIdx, totalTools: calls.length, taskId: tid });
              if (pendingAgyKills.length > 24) pendingAgyKills.shift();
            }
          }
        }

        return entry;
      });
      const thinkingSec = calcThinkingSec(lastEventAt, at);
      if (thinking || tools.length > 0) {
        const stepBlock: Extract<StreamBlock, { kind: 'step' }> = {
          id: stepIdx >= 0 ? `${keyPrefix}-agy-step-${stepIdx}` : nextId('step'),
          kind: 'step',
          ...(thinking ? { thinking: cap(thinking, MAX_THINKING_TEXT) } : {}),
          ...(thinkingSec ? { thinkingSec } : {}),
          tools,
          model,
          at,
          active: tools.length > 0,
        };
        blocks.push(stepBlock);
        for (const t of tools) toolIndex.set(t.id, { step: stepBlock, entry: t });
        for (const p of pendingAgySpawns) {
          if (!p.step && tools.includes(p.entry)) p.step = stepBlock;
        }
        for (const c of pendingAgyCmds) {
          if (!c.step && tools.includes(c.entry)) c.step = stepBlock;
        }
      }
      if (content) {
        blocks.push({
          id: stepIdx >= 0 ? `${keyPrefix}-agy-a-${stepIdx}` : nextId('a'),
          kind: 'assistant',
          text: cap(content, MAX_BLOCK_TEXT),
          model,
          at,
        });
      }
      if (at) lastEventAt = at;
      return;
    }

    if (type === 'GENERIC') {
      const explicitCallId = (str(v.tool_call_id) || str(v.call_id)).trim();
      const content = str(v.content);
      const byCmdCall = explicitCallId ? pendingAgyCmds.findIndex(c => c.callId === explicitCallId) : -1;
      // Only treat GENERIC content as a background-task launch receipt when it belongs to a pending
      // `run_command`/`schedule` call (or has status=RUNNING/PENDING without an explicit call_id),
      // so `read_file` or other completed tools quoting receipt text can NEVER hijack a pending command.
      const canBeBgReceipt = pendingAgyCmds.length > 0 && (explicitCallId ? byCmdCall >= 0 : (status === 'RUNNING' || status === 'PENDING'));
      const bgMatch = canBeBgReceipt ? AGY_BG_TASK_ID_RE.exec(content) : null;
      if (bgMatch) {
        const bgId = bgMatch[1].trim();
        const desc = (AGY_BG_TASK_DESC_RE.exec(content)?.[1] ?? '').trim();
        const logMatch = AGY_BG_TASK_LOG_RE.exec(content);
        const logPath = logMatch ? fileUriToFsPath(logMatch[1]) : '';
        let matchIdx = byCmdCall;
        if (matchIdx < 0 && stepIdx >= 0) {
          matchIdx = pendingAgyCmds.findIndex(c => c.stepIdx >= 0 && stepIdx >= c.stepIdx + 1 && stepIdx <= c.stepIdx + 8);
        }
        if (matchIdx < 0 && desc) {
          const head = desc.slice(0, 48);
          matchIdx = pendingAgyCmds.findIndex(c => c.command && c.command.startsWith(head));
        }
        if (matchIdx < 0 && pendingAgyCmds.length > 0) matchIdx = pendingAgyCmds.length - 1;
        const matched = matchIdx >= 0 ? pendingAgyCmds.splice(matchIdx, 1)[0] : undefined;
        const startedAt = at ?? matched?.startedAt;
        registerBgTask({
          id: bgId,
          ...(explicitCallId ? { toolUseId: explicitCallId } : {}),
          kind: matched?.kind ?? 'shell',
          name: matched?.name || compactCommandName(desc) || '后台脚本',
          ...(matched?.command ? { command: matched.command } : desc ? { command: cap(desc, 500) } : {}),
          ...(logPath ? { rawOutputFile: logPath } : {}),
          status: 'running',
          startedAt,
          updatedAt: startedAt,
          turnIdx: userTurnIdx,
          ...(appendingTruncatedHead ? { inTruncatedHead: true } : {}),
        });
        if (matched) {
          matched.entry.bgTaskId = bgId;
          if (matched.step) markToolEntry({ step: matched.step, entry: matched.entry }, false);
        }
        if (at) lastEventAt = at;
        return;
      }
      // Real agy 1.5.x writes GENERIC with status=RUNNING while a tool starts, and status=DONE/ERROR once finished.
      if (status === 'RUNNING' || status === 'PENDING') return;
      if (stepIdx >= 0) {
        const key = `${stepIdx}:GENERIC:FINAL:${explicitCallId || recordOffset}`;
        if (seenAgyKeys.has(key)) return;
        seenAgyKeys.add(key);
      }
      const failed = status === 'ERROR' || status === 'FAILED';
      // Synchronous run_command/schedule completed directly without backgrounding: drop from pendingCmds.
      if (byCmdCall >= 0) pendingAgyCmds.splice(byCmdCall, 1);
      // Settle pending `manage_task(kill)` ONLY when the kill tool itself succeeded (never on ERROR/FAILED),
      // and when `tool_call_id` is absent in a parallel tool batch, require content to explicitly identify the
      // killed task so an earlier sibling tool (e.g. `read_file` DONE) can never hijack the kill confirmation.
      if (pendingAgyKills.length > 0) {
        let killIdx = explicitCallId ? pendingAgyKills.findIndex(k => k.callId === explicitCallId) : -1;
        if (killIdx < 0 && !explicitCallId) {
          const contentLower = content.toLowerCase();
          const looksLikeFileRead = /^Showing lines \d+/i.test(content);
          const hasKillOutcome = /\b(?:kill(?:ed|ing)?|terminat(?:ed|ing)?|cancel(?:led|ed)?|stopp?ed)\b/i.test(content);
          killIdx = pendingAgyKills.findIndex(k => {
            if (k.totalTools === 1 && stepIdx >= 0 && k.stepIdx >= 0 && stepIdx === k.stepIdx + 1) return true;
            return !looksLikeFileRead && hasKillOutcome && contentLower.includes(k.taskId.toLowerCase());
          });
        }
        if (killIdx >= 0) {
          const [killReq] = pendingAgyKills.splice(killIdx, 1);
          if (!failed) {
            const bg = lookupBgTask(killReq.taskId);
            if (bg) {
              bg.status = 'stopped';
              if (at) bg.updatedAt = Math.max(bg.updatedAt ?? 0, at);
              bg.completedTurnIdx = userTurnIdx;
              markBgSettled(bg);
            }
          }
        }
      }
      let matchedTool = explicitCallId ? toolIndex.get(explicitCallId) : undefined;
      const byCall = explicitCallId ? pendingAgySpawns.findIndex(p => p.callId === explicitCallId) : -1;
      // If `explicitCallId` is present for a non-spawn tool (e.g. `read_file`), its content must NEVER
      // hijack a pending `invoke_subagent` spawn even if the read file quotes receipt-like text.
      const canBeSubagentReceipt = pendingAgySpawns.length > 0 && (!explicitCallId || byCall >= 0);
      const receipt = canBeSubagentReceipt
        ? extractAgySubagentReceiptConvId(content, byCall >= 0)
        : { convId: '', isReceipt: false };
      const convId = receipt.convId;
      if (convId && canBeSubagentReceipt) {
        const matchIdx = byCall >= 0 ? byCall : (!explicitCallId && pendingAgySpawns.length === 1) ? 0 : -1;
        if (matchIdx >= 0) bindAgySpawn(matchIdx, convId, failed, at);
        else if (unresolvedAgyReceipts.size < 24) {
          unresolvedAgyReceipts.set(convId.toLowerCase(), { convId, at, failed, candidates: [...pendingAgySpawns] });
          resolvePendingReceipts();
        }
        if (at) lastEventAt = at;
        return;
      } else if (failed && byCall >= 0) {
        const [spawned] = pendingAgySpawns.splice(byCall, 1);
        spawned.sub.status = 'error';
        if (at) spawned.sub.updatedAt = at;
        if (spawned.step) matchedTool = { step: spawned.step, entry: spawned.entry };
      }
      if (matchedTool) markToolEntry(matchedTool, failed);
      else if (!explicitCallId && !receipt.isReceipt) markNextRunningTool(failed);
      if (at) lastEventAt = at;
      return;
    }

    if (type === 'ERROR_MESSAGE') {
      if (stepIdx >= 0) {
        const key = `${stepIdx}:ERROR_MESSAGE`;
        if (seenAgyKeys.has(key)) return;
        seenAgyKeys.add(key);
      }
      const rawErr = (str(v.error) || str(v.content) || str(v.message)).trim();
      pushErrorBlock({
        id: stepIdx >= 0 ? `${keyPrefix}-agy-err-${stepIdx}` : nextId('err'),
        raw: rawErr,
        at,
      });
      if (at) lastEventAt = at;
    }
  };

  const applyClaude = (v: Obj) => {
    if (v.isSidechain === true) return;
    const at = parseMs(v.timestamp);

    if (v.type === 'queue-operation') {
      const qContent = str(v.content);
      if (qContent.includes('<task-notification')) {
        applyClaudeTaskNotification(qContent, at);
        if (at) lastEventAt = at;
      }
      return;
    }

    const message = isObj(v.message) ? v.message : {};
    const content = message.content;

    if (v.type === 'user') {
      if (v.isMeta === true) return;
      if (v.isCompactSummary === true) {
        const rawParts = typeof content === 'string'
          ? [content]
          : Array.isArray(content)
            ? content.filter((b): b is Obj => isObj(b) && b.type === 'text').map(b => str(b.text))
            : [];
        const summary = rawParts.map(p => p.trim()).filter(Boolean).join('\n\n').trim();
        markLatestStepAllDone();
        blocks.push({ id: nextId('cmp'), kind: 'compact', summary: cap(summary, MAX_BLOCK_TEXT), at });
        if (at) lastEventAt = at;
        return;
      }
      if (Array.isArray(content)) {
        let sawResult = false;
        const userParts: string[] = [];
        const tur = isObj(v.toolUseResult) ? v.toolUseResult : null;
        for (const b of content) {
          if (!isObj(b)) continue;
          if (b.type === 'tool_result') {
            sawResult = true;
            const id = str(b.tool_use_id);
            const hit = id ? toolIndex.get(id) : undefined;
            if (hit) {
              hit.entry.status = b.is_error === true ? 'error' : 'done';
              if (hit.step.tools.every(t => t.status !== 'running')) hit.step.active = false;
            }
            const resText = typeof b.content === 'string'
              ? b.content
              : Array.isArray(b.content)
                ? b.content.filter(isObj).map(x => str(x.text)).filter(Boolean).join('\n')
                : '';
            const stopTarget = id ? claudePendingStops.get(id) : undefined;
            if (stopTarget) {
              claudePendingStops.delete(id);
              if (b.is_error !== true) {
                const bg = lookupBgTask(stopTarget);
                if (bg) {
                  bg.status = 'stopped';
                  if (at) bg.updatedAt = Math.max(bg.updatedAt ?? 0, at);
                  bg.completedTurnIdx = userTurnIdx;
                } else {
                  const stoppedSub = lookupSubagent(stopTarget);
                  if (stoppedSub) {
                    stoppedSub.status = 'done';
                    if (at) stoppedSub.updatedAt = Math.max(stoppedSub.updatedAt ?? 0, at);
                  }
                }
              }
            }
            const cmdMeta = id ? claudePendingCmds.get(id) : undefined;
            const bgId = b.is_error !== true
              ? (str(tur?.backgroundTaskId).trim() || CLAUDE_BG_ID_RE.exec(resText)?.[1]?.trim() || '')
              : '';
            if (bgId) {
              if (id) claudePendingCmds.delete(id);
              const rawOutputFile = (str(tur?.outputFile).trim() || CLAUDE_BG_OUTPUT_FILE_RE.exec(resText)?.[1]?.trim() || '') || undefined;
              registerBgTask({
                id: bgId,
                ...(id ? { toolUseId: id } : {}),
                kind: cmdMeta?.kind ?? 'shell',
                name: cmdMeta?.name || '后台脚本',
                ...(cmdMeta?.command ? { command: cmdMeta.command } : {}),
                status: 'running',
                startedAt: cmdMeta?.startedAt ?? at,
                updatedAt: at,
                ...(rawOutputFile ? { rawOutputFile } : {}),
                turnIdx: userTurnIdx,
                ...(appendingTruncatedHead ? { inTruncatedHead: true } : {}),
              });
              if (hit) hit.entry.bgTaskId = bgId;
            } else if (id && cmdMeta) {
              claudePendingCmds.delete(id);
            }
            const sub = id ? lookupSubagent(id) : undefined;
            if (sub) {
              const isAsyncLaunch = !b.is_error && /async agent launched|running in the background/i.test(resText);
              if (!isAsyncLaunch) {
                sub.status = b.is_error === true ? 'error' : 'done';
                if (at) sub.updatedAt = at;
                const snippet = clipSummary(resText, 96);
                if (snippet) sub.replySummary = snippet;
              }
            }
          } else if (b.type === 'text') {
            const t = str(b.text).trim();
            if (t.startsWith('<task-notification')) {
              applyClaudeTaskNotification(t, at);
            } else if (t && !SKIP_USER_PREFIX.some(p => t.startsWith(p))) {
              userParts.push(t);
            }
          }
        }
        if (sawResult && userParts.length === 0) {
          if (at) lastEventAt = at;
          return;
        }
        const text = userParts.join('\n').trim();
        if (text) {
          if (isClaudeCompactSummary(v, text)) {
            markLatestStepAllDone();
            blocks.push({ id: nextId('cmp'), kind: 'compact', summary: cap(text, MAX_BLOCK_TEXT), at });
          } else if (CLAUDE_USER_INTERRUPTED_RE.test(text)) {
            markLatestStepAllDone();
            pushErrorBlock({ id: nextId('err'), raw: text, reason: 'interrupted', at });
          } else {
            markLatestStepAllDone();
            userTurnIdx++;
            blocks.push({ id: nextId('u'), kind: 'user', text: cap(text, MAX_BLOCK_TEXT), at });
          }
        }
      } else if (typeof content === 'string') {
        const text = content.trim();
        if (text.startsWith('<task-notification')) {
          applyClaudeTaskNotification(text, at);
        } else if (text && !SKIP_USER_PREFIX.some(p => text.startsWith(p))) {
          if (isClaudeCompactSummary(v, text)) {
            markLatestStepAllDone();
            blocks.push({ id: nextId('cmp'), kind: 'compact', summary: cap(text, MAX_BLOCK_TEXT), at });
          } else if (CLAUDE_USER_INTERRUPTED_RE.test(text)) {
            markLatestStepAllDone();
            pushErrorBlock({ id: nextId('err'), raw: text, reason: 'interrupted', at });
          } else {
            markLatestStepAllDone();
            userTurnIdx++;
            blocks.push({ id: nextId('u'), kind: 'user', text: cap(text, MAX_BLOCK_TEXT), at });
          }
        }
      }
      if (at) lastEventAt = at;
      return;
    }

    if (v.type === 'assistant') {
      if (v.isApiErrorMessage === true) {
        const errText = Array.isArray(content)
          ? content.filter((b): b is Obj => isObj(b) && b.type === 'text').map(b => str(b.text)).join('\n').trim()
          : '';
        const rawErr = errText || str(v.apiError) || str(v.error);
        if (rawErr) {
          pushErrorBlock({
            id: nextId('err'),
            raw: rawErr,
            code: str(v.error) || str(v.apiError) || undefined,
            at,
          });
        }
        if (at) lastEventAt = at;
        return;
      }
      if (!Array.isArray(content)) return;
      markTrailingErrorRecovered();
      const model = str(message.model) || undefined;
      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const tools: StreamToolEntry[] = [];

      for (const b of content) {
        if (!isObj(b)) continue;
        if (b.type === 'thinking') {
          const th = str(b.thinking).trim();
          if (th) thinkingParts.push(th);
        } else if (b.type === 'text') {
          const t = str(b.text).trim();
          if (t) textParts.push(t);
        } else if (b.type === 'tool_use') {
          const rawName = str(b.name) || 'tool';
          const todoUpdate = extractTodosFromToolCall(rawName, b.input);
          if (todoUpdate) recordTodoUpdate(todoUpdate);
          const parsed = summarizeToolCall(rawName, b.input);
          const id = str(b.id) || nextId('tool');
          const entry: StreamToolEntry = {
            id,
            name: rawName,
            summary: todoUpdate ? todoToolSummary(todoUpdate) : parsed.summary,
            detail: todoUpdate ? undefined : toolDetail(rawName, b.input),
            status: 'running',
            files: mergeUniqueFiles(parsed.filesRead, parsed.filesWritten),
          };
          if (rawName === 'Agent' || rawName === 'Task') {
            const inp = isObj(b.input) ? b.input : {};
            const name = str(inp.subagent_type || inp.name).trim() || 'Agent';
            const role = str(inp.description).trim() || undefined;
            const mArg = str(inp.model).trim() || model;
            registerSubagent({
              id,
              kind: 'subagent',
              name,
              ...(role && role !== name ? { role } : {}),
              ...(mArg ? { model: mArg } : {}),
              status: 'running',
              startedAt: at,
              updatedAt: at,
              lastDispatchAt: at,
              turnIdx: userTurnIdx,
            });
            entry.subagentId = id;
          } else if (rawName === 'Bash' || rawName === 'Monitor') {
            const inp = isObj(b.input) ? b.input : {};
            const cmd = str(inp.command || inp.cmd).trim();
            const desc = str(inp.description).trim();
            claudePendingCmds.set(id, {
              kind: rawName === 'Monitor' ? 'monitor' : 'shell',
              name: desc || compactCommandName(cmd) || (rawName === 'Monitor' ? '后台监听' : '后台脚本'),
              ...(cmd ? { command: cap(cmd, 500) } : {}),
              startedAt: at,
              entry,
            });
            if (claudePendingCmds.size > 48) {
              const oldest = claudePendingCmds.keys().next().value;
              if (oldest) claudePendingCmds.delete(oldest);
            }
          } else if (rawName === 'TaskStop') {
            const inp = isObj(b.input) ? b.input : {};
            const targetId = str(inp.task_id || inp.taskId).trim();
            if (targetId) claudePendingStops.set(id, targetId);
          }
          tools.push(entry);
        }
      }

      const thinking = thinkingParts.join('\n\n').trim();
      const thinkingSec = calcThinkingSec(lastEventAt, at);
      if (thinking || tools.length > 0) {
        const step: Extract<StreamBlock, { kind: 'step' }> = {
          id: nextId('step'),
          kind: 'step',
          ...(thinking ? { thinking: cap(thinking, MAX_THINKING_TEXT) } : {}),
          ...(thinkingSec ? { thinkingSec } : {}),
          tools,
          model,
          at,
          active: tools.length > 0,
        };
        blocks.push(step);
        for (const entry of tools) toolIndex.set(entry.id, { step, entry });
      }
      const text = textParts.join('\n\n').trim();
      if (text) {
        const prev = blocks.at(-1);
        if (prev && prev.kind === 'assistant' && !thinking && tools.length === 0) {
          prev.text = cap(`${prev.text}\n\n${text}`, MAX_BLOCK_TEXT);
        } else {
          blocks.push({ id: nextId('a'), kind: 'assistant', text: cap(text, MAX_BLOCK_TEXT), model, at });
        }
      }
      if (at) lastEventAt = at;
    }
  };

  const applyCodex = (v: Obj) => {
    const at = parseMs(v.timestamp);
    if (v.type === 'event_msg' && isObj(v.payload)) {
      const ep = v.payload;
      const failure = codexTurnFailure(ep);
      if (failure || ep.type === 'turn_aborted' || ep.type === 'error' || ep.type === 'stream_error') {
        markLatestStepAllDone();
        const reason = str(ep.reason) || (ep.type === 'turn_aborted' ? 'interrupted' : '');
        const rawErr = (failure?.message || str(ep.message) || str(ep.error) || reason).trim();
        pushErrorBlock({
          id: nextId('err'),
          raw: rawErr,
          reason: reason || undefined,
          at,
        });
        if (at) lastEventAt = at;
      } else if (ep.type === 'item_completed' && isObj(ep.item) && ep.item.type === 'CommandExecution') {
        const procId = str(ep.item.process_id).trim();
        const callId = str(ep.item.id).trim();
        const bg = (procId ? lookupBgTask(`codex-proc-${procId}`) : undefined)
          ?? (callId ? lookupBgTaskByToolUse(callId) : undefined);
        if (bg) {
          if (callId && bg.toolUseId && bg.toolUseId !== callId) return;
          if (at !== undefined && bg.startedAt !== undefined && at < bg.startedAt - 1_000) return;
          const exitCode = typeof ep.item.exit_code === 'number' ? ep.item.exit_code : undefined;
          const st = str(ep.item.status).toLowerCase();
          bg.status = st === 'failed' || (exitCode !== undefined && exitCode !== 0) ? 'error' : 'done';
          if (exitCode !== undefined) bg.exitCode = exitCode;
          if (at) bg.updatedAt = Math.max(bg.updatedAt ?? 0, at);
          bg.completedTurnIdx = userTurnIdx;
          if (!bg.completionSummary && exitCode !== undefined) {
            bg.completionSummary = `已退出（退出码 ${exitCode}）`;
          }
          markBgSettled(bg);
        }
      }
      return;
    }
    if (v.type !== 'response_item' || !isObj(v.payload)) return;
    const p = v.payload;

    if (p.type === 'reasoning') {
      markTrailingErrorRecovered();
      const summary = Array.isArray(p.summary)
        ? p.summary.filter(isObj).map(x => str(x.text)).filter(Boolean).join('\n')
        : str(p.summary);
      if (summary.trim()) {
        pendingCodexThinking = pendingCodexThinking ? `${pendingCodexThinking}\n${summary.trim()}` : summary.trim();
        pendingCodexAt = at ?? pendingCodexAt;
      }
      return;
    }

    if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      markTrailingErrorRecovered();
      const rawName = str(p.name) || 'tool';
      let args: unknown = p.arguments ?? p.input;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { /* keep string */ }
      }
      const todoUpdate = extractTodosFromToolCall(rawName, args);
      if (todoUpdate) recordTodoUpdate(todoUpdate);
      const parsed = summarizeToolCall(rawName, args);
      const id = str(p.call_id) || nextId('tool');
      const entry: StreamToolEntry = {
        id,
        name: rawName,
        summary: todoUpdate ? todoToolSummary(todoUpdate) : parsed.summary,
        detail: todoUpdate ? undefined : toolDetail(rawName, args),
        status: 'running',
        files: mergeUniqueFiles(parsed.filesRead, parsed.filesWritten),
      };
      if (rawName === 'spawn_agent') {
        const a = isObj(args) ? args : {};
        const name = str(a.agent_type || a.nickname).trim() || 'subagent';
        const role = str(a.nickname || clipSummary(str(a.message), 48)).trim() || undefined;
        registerSubagent({
          id,
          kind: 'subagent',
          name,
          ...(role && role !== name ? { role } : {}),
          ...(str(a.model) ? { model: str(a.model) } : {}),
          status: 'running',
          startedAt: at,
          updatedAt: at,
          lastDispatchAt: at,
          turnIdx: userTurnIdx,
        });
        entry.subagentId = id;
      } else if (rawName === 'close_agent') {
        const a = isObj(args) ? args : {};
        const targetId = str(a.id || a.agent_id).trim();
        const sub = targetId ? lookupSubagent(targetId) : undefined;
        if (sub) {
          sub.status = 'done';
          if (at) sub.updatedAt = at;
        }
      } else if (rawName === 'exec_command') {
        const a = isObj(args) ? args : {};
        const cmd = str(a.cmd || a.command).trim();
        codexPendingCmds.set(id, {
          name: compactCommandName(cmd) || '后台命令',
          ...(cmd ? { command: cap(cmd, 500) } : {}),
          startedAt: at,
          entry,
        });
        if (codexPendingCmds.size > 48) {
          const oldest = codexPendingCmds.keys().next().value;
          if (oldest) codexPendingCmds.delete(oldest);
        }
      } else if (rawName === 'write_stdin') {
        const a = isObj(args) ? args : {};
        const sid = a.session_id !== undefined && a.session_id !== null ? String(a.session_id).trim() : '';
        if (sid) codexPendingStdin.set(id, sid);
      }
      const prev = blocks.at(-1);
      if (prev && prev.kind === 'step' && prev.active && !pendingCodexThinking) {
        prev.tools.push(entry);
        toolIndex.set(id, { step: prev, entry });
      } else {
        const step: Extract<StreamBlock, { kind: 'step' }> = {
          id: nextId('step'),
          kind: 'step',
          ...(pendingCodexThinking ? { thinking: cap(pendingCodexThinking, MAX_THINKING_TEXT) } : {}),
          ...(calcThinkingSec(lastEventAt, at ?? pendingCodexAt) ? { thinkingSec: calcThinkingSec(lastEventAt, at ?? pendingCodexAt) } : {}),
          tools: [entry],
          at: at ?? pendingCodexAt,
          active: true,
        };
        pendingCodexThinking = '';
        pendingCodexAt = undefined;
        blocks.push(step);
        toolIndex.set(id, { step, entry });
      }
      if (at) lastEventAt = at;
      return;
    }

    if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const id = str(p.call_id);
      const hit = id ? toolIndex.get(id) : undefined;
      if (hit) {
        hit.entry.status = 'done';
        if (hit.step.tools.every(t => t.status !== 'running')) hit.step.active = false;
      }
      const sub = id ? lookupSubagent(id) : undefined;
      if (sub && typeof p.output === 'string') {
        try {
          const outObj = JSON.parse(p.output) as unknown;
          if (isObj(outObj) && typeof outObj.agent_id === 'string' && outObj.agent_id) {
            subagentsById.set(outObj.agent_id.toLowerCase(), sub);
          }
        } catch { /* ignore */ }
      }
      if (typeof p.output === 'string') {
        const outStr = p.output;
        // Parse Codex lifecycle markers strictly from the metadata header BEFORE `Output:\n` so command stdout
        // quoting "Process running with session ID" can never spoof a background process.
        const outBodyMatch = /(?:^|\r?\n)Output:\r?\n/.exec(outStr);
        const outHeader = outBodyMatch ? outStr.slice(0, outBodyMatch.index) : outStr;
        const outBody = outBodyMatch ? outStr.slice(outBodyMatch.index + outBodyMatch[0].length) : '';
        const stdinSid = id ? codexPendingStdin.get(id) : undefined;
        if (stdinSid) {
          codexPendingStdin.delete(id);
          const bg = lookupBgTask(`codex-proc-${stdinSid}`);
          if (bg) {
            if (at !== undefined && bg.startedAt !== undefined && at < bg.startedAt - 1_000) return;
            const formatted = formatOutputTail(outBody);
            if (formatted.outputTail) bg.outputTail = formatted.outputTail;
            if (formatted.lastLine) bg.summary = formatted.lastLine;
            if (at) bg.updatedAt = Math.max(bg.updatedAt ?? 0, at);
            const exitedMatch = CODEX_BG_EXITED_RE.exec(outHeader);
            if (exitedMatch) {
              const exitCode = Number(exitedMatch[1]);
              bg.status = exitCode !== 0 ? 'error' : 'done';
              bg.exitCode = exitCode;
              bg.completedTurnIdx = userTurnIdx;
              if (!formatted.lastLine) bg.completionSummary = `已退出（退出码 ${exitCode}）`;
              markBgSettled(bg);
            } else if (CODEX_BG_GONE_RE.test(outHeader)) {
              // Preserve any already-known terminal state (e.g. exit code 9 failure);
              // when exit code is unknown, settle as `stopped` rather than falsely claiming `done` success.
              if (bg.status === 'running') {
                bg.status = 'stopped';
                bg.completedTurnIdx = userTurnIdx;
                markBgSettled(bg);
              }
            }
          }
        } else {
          const cmdMeta = id ? codexPendingCmds.get(id) : undefined;
          if (id && cmdMeta) codexPendingCmds.delete(id);
          const alreadyExited = CODEX_BG_EXITED_RE.test(outHeader);
          const runMatch = alreadyExited ? null : CODEX_BG_RUNNING_RE.exec(outHeader);
          if (runMatch) {
            const bgId = `codex-proc-${runMatch[1]}`;
            const formatted = formatOutputTail(outBody);
            registerBgTask({
              id: bgId,
              ...(id ? { toolUseId: id } : {}),
              kind: 'shell',
              name: cmdMeta?.name || '后台命令',
              ...(cmdMeta?.command ? { command: cmdMeta.command } : {}),
              status: 'running',
              startedAt: cmdMeta?.startedAt ?? at,
              updatedAt: at,
              ...(formatted.outputTail ? { outputTail: formatted.outputTail } : {}),
              ...(formatted.lastLine ? { summary: formatted.lastLine } : {}),
              turnIdx: userTurnIdx,
              ...(appendingTruncatedHead ? { inTruncatedHead: true } : {}),
            });
            if (hit) hit.entry.bgTaskId = bgId;
          }
        }
      }
      if (at) lastEventAt = at;
      return;
    }

    if (p.type === 'message') {
      if (p.role !== 'user' && p.role !== 'assistant') return;
      const text = (Array.isArray(p.content) ? p.content : [])
        .filter((b): b is Obj => isObj(b) && (b.type === 'input_text' || b.type === 'output_text'))
        .map(b => str(b.text)).join('').trim();
      if (!text) return;
      if (p.role === 'user') {
        if (text.startsWith('# AGENTS.md instructions') || text.startsWith('<')) return;
        markLatestStepAllDone();
        pendingCodexThinking = '';
        userTurnIdx++;
        blocks.push({ id: nextId('u'), kind: 'user', text: cap(text, MAX_BLOCK_TEXT), at });
      } else {
        markTrailingErrorRecovered();
        if (pendingCodexThinking) {
          blocks.push({
            id: nextId('step'),
            kind: 'step',
            thinking: cap(pendingCodexThinking, MAX_THINKING_TEXT),
            ...(calcThinkingSec(lastEventAt, at ?? pendingCodexAt) ? { thinkingSec: calcThinkingSec(lastEventAt, at ?? pendingCodexAt) } : {}),
            tools: [],
            at: at ?? pendingCodexAt,
            active: false,
          });
          pendingCodexThinking = '';
          pendingCodexAt = undefined;
        }
        blocks.push({ id: nextId('a'), kind: 'assistant', text: cap(text, MAX_BLOCK_TEXT), at });
      }
      if (at) lastEventAt = at;
    }
  };

  const applyFake = (v: Obj) => {
    if (v.type === 'PLANNER_RESPONSE' || v.type === 'GENERIC' || v.type === 'USER_INPUT' || v.type === 'SYSTEM_MESSAGE' || v.type === 'ERROR_MESSAGE') {
      applyAgy(v);
      return;
    }
    const role = str(v.role);
    const text = str(v.text).trim();
    const thinking = str(v.thinking).trim();
    const at = parseMs(v.at);
    if (role === 'user' && text) {
      markLatestStepAllDone();
      userTurnIdx++;
      blocks.push({ id: nextId('u'), kind: 'user', text: cap(text, MAX_BLOCK_TEXT), at });
    } else if (role === 'assistant') {
      markLatestStepAllDone();
      if (thinking) {
        blocks.push({
          id: nextId('step'),
          kind: 'step',
          thinking: cap(thinking, MAX_THINKING_TEXT),
          thinkingSec: calcThinkingSec(lastEventAt, at) ?? 1,
          tools: [],
          at,
          active: false,
        });
      }
      if (text) blocks.push({ id: nextId('a'), kind: 'assistant', text: cap(text, MAX_BLOCK_TEXT), at });
    }
    if (at) lastEventAt = at;
  };

  const applyPi = (v: Obj) => {
    const at = parseMs(v.timestamp);
    if (v.type === 'compaction' || v.type === 'branch_summary') {
      const summary = str(v.summary).trim();
      markLatestStepAllDone();
      blocks.push({ id: nextId('cmp'), kind: 'compact', summary: cap(summary || '上下文已压缩', MAX_BLOCK_TEXT), at });
      if (at) lastEventAt = at;
      return;
    }
    if (v.type !== 'message' || !isObj(v.message)) return;
    const msg = v.message;
    const role = str(msg.role);
    const content = msg.content;
    if (role === 'user') {
      const parts = typeof content === 'string'
        ? [content]
        : Array.isArray(content)
          ? content.filter((b): b is Obj => isObj(b) && b.type === 'text').map(b => str(b.text))
          : [];
      const text = parts.join('\n').trim();
      if (text) {
        markLatestStepAllDone();
        userTurnIdx++;
        blocks.push({ id: nextId('u'), kind: 'user', text: cap(text, MAX_BLOCK_TEXT), at });
      }
      if (at) lastEventAt = at;
      return;
    }
    if (role === 'toolResult') {
      const id = str(msg.toolCallId);
      const hit = id ? toolIndex.get(id) : undefined;
      if (hit) {
        hit.entry.status = msg.isError === true ? 'error' : 'done';
        if (hit.step.tools.every(t => t.status !== 'running')) hit.step.active = false;
      }
      if (at) lastEventAt = at;
      return;
    }
    if (role === 'assistant') {
      const prov = str(msg.provider);
      const mod = str(msg.model);
      const model = mod ? (prov && !mod.includes('/') ? `${prov}/${mod}` : mod) : undefined;
      if (msg.stopReason === 'error' || str(msg.errorMessage)) {
        const rawErr = str(msg.errorMessage) || '请求失败';
        pushErrorBlock({ id: nextId('err'), raw: rawErr, at });
        if (at) lastEventAt = at;
        return;
      }
      markTrailingErrorRecovered();
      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const tools: StreamToolEntry[] = [];
      if (typeof content === 'string') {
        if (content.trim()) textParts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (!isObj(b)) continue;
          if (b.type === 'thinking') {
            const th = str(b.thinking).trim();
            if (th) thinkingParts.push(th);
          } else if (b.type === 'text') {
            const t = str(b.text).trim();
            if (t) textParts.push(t);
          } else if (b.type === 'toolCall') {
            const rawName = str(b.name) || 'tool';
            const parsed = summarizeToolCall(rawName, b.arguments);
            const id = str(b.id) || nextId('tool');
            tools.push({
              id,
              name: rawName,
              summary: parsed.summary,
              detail: toolDetail(rawName, b.arguments),
              status: 'running',
              files: mergeUniqueFiles(parsed.filesRead, parsed.filesWritten),
            });
          }
        }
      }
      const thinking = thinkingParts.join('\n\n').trim();
      const thinkingSec = calcThinkingSec(lastEventAt, at);
      if (thinking || tools.length > 0) {
        const step: Extract<StreamBlock, { kind: 'step' }> = {
          id: nextId('step'),
          kind: 'step',
          ...(thinking ? { thinking: cap(thinking, MAX_THINKING_TEXT) } : {}),
          ...(thinkingSec ? { thinkingSec } : {}),
          tools,
          model,
          at,
          active: tools.length > 0,
        };
        blocks.push(step);
        for (const entry of tools) toolIndex.set(entry.id, { step, entry });
      }
      const text = textParts.join('\n\n').trim();
      if (text) {
        const prev = blocks.at(-1);
        if (prev && prev.kind === 'assistant' && !thinking && tools.length === 0) {
          prev.text = cap(`${prev.text}\n\n${text}`, MAX_BLOCK_TEXT);
        } else {
          blocks.push({ id: nextId('a'), kind: 'assistant', text: cap(text, MAX_BLOCK_TEXT), model, at });
        }
      }
      if (at) lastEventAt = at;
    }
  };

  const each = agent === 'claude' ? applyClaude : agent === 'codex' ? applyCodex : agent === 'agy' ? applyAgy : agent === 'pi' ? applyPi : applyFake;
  return {
    append(raw: string, offset = 0, truncatedHead = false) {
      appendingTruncatedHead = truncatedHead;
      for (const line of raw.split('\n')) {
        recordOffset = offset;
        offset += Buffer.byteLength(line) + 1;
        if (!line.trim()) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (!isObj(parsed)) continue;
        const payload = isObj(parsed.payload) ? parsed.payload : {};
        const sourceId = str(parsed.uuid) || str(parsed.id) || str(payload.id) || str(payload.call_id);
        recordId = sourceId ? `event-${sourceId}` : `byte-${recordOffset}`;
        recordToolSeq = 0;
        each(parsed);
      }
      appendingTruncatedHead = false;
    },
    resolvePendingReceipts,
    snapshot: (): ParsedParentCache => ({
      blocks,
      todos: latestTodos,
      ...(latestTodosTurnIdx !== undefined ? { latestTodosTurnIdx } : {}),
      ...(latestTodosSeq !== undefined ? { latestTodosSeq } : {}),
      ...(latestTodosInTruncatedHead ? { latestTodosInTruncatedHead: true } : {}),
      rawSubagents,
      rawBgTasks,
      lastUserTurnIdx: userTurnIdx,
    }),
  };
}

function parseStreamDataInternal(agent: AgentKind, raw: string, keyPrefix = 's', tail?: TranscriptRead['tail']): ParsedParentCache {
  const parser = createTranscriptParser(agent, keyPrefix);
  parser.append(raw, 0, Boolean(tail));
  if (tail) parser.append(tail.raw, tail.offset, false);
  parser.resolvePendingReceipts();
  return parser.snapshot();
}

function finalizeSubagent(raw: RawSubagent, working: boolean): StreamSubagent {
  const status: StreamSubagentStatus = !working && raw.status === 'running' ? 'done' : raw.status;
  const recentSteps = raw.recentSteps?.map(s => ({
    ...s,
    status: !working && s.status === 'running' ? 'done' : s.status,
  }));
  const summary = status === 'done' && raw.replySummary ? raw.replySummary : raw.summary || raw.replySummary;
  return {
    id: raw.id,
    kind: raw.kind,
    name: raw.name,
    ...(raw.role ? { role: raw.role } : {}),
    ...(raw.model ? { model: raw.model } : {}),
    status,
    ...(raw.startedAt ? { startedAt: raw.startedAt } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    ...(summary ? { summary } : {}),
    ...(raw.stepCount ? { stepCount: raw.stepCount } : {}),
    ...(recentSteps && recentSteps.length > 0 ? { recentSteps } : {}),
    ...(raw.files && raw.files.length > 0 ? { files: raw.files } : {}),
  };
}

function isRecoveredByCurrentTurnTodos(
  raw: RawBgTask,
  parsed: Pick<ParsedParentCache, 'todos' | 'lastUserTurnIdx' | 'latestTodosTurnIdx' | 'latestTodosSeq' | 'latestTodosInTruncatedHead'>,
  hasRunningBg: boolean,
): boolean {
  if (raw.status !== 'error' || raw.recovered) return false;
  if (hasRunningBg || raw.inTruncatedHead || raw.completedInTruncatedHead) return false;
  if (raw.kind !== 'shell' && raw.kind !== 'task') return false;
  if (parsed.todos.length === 0 || !parsed.todos.every(t => t.status === 'done' || t.status === 'skipped')) return false;
  if (parsed.latestTodosInTruncatedHead || parsed.latestTodosTurnIdx !== parsed.lastUserTurnIdx) return false;
  if (parsed.latestTodosSeq === undefined || raw.settledSeq === undefined) return false;
  const sameTurn = raw.turnIdx === parsed.latestTodosTurnIdx || raw.completedTurnIdx === parsed.latestTodosTurnIdx;
  return sameTurn && parsed.latestTodosSeq > raw.settledSeq;
}

function finalizeBgTask(raw: RawBgTask, exited: boolean, recoveredOverride = false): StreamBgTask {
  const status: StreamBgTaskStatus = exited && raw.status === 'running' ? 'stopped' : raw.status;
  const recovered = status === 'error' && (raw.recovered || recoveredOverride);
  const summary = status === 'running'
    ? (raw.summary || undefined)
    : (raw.summary || raw.completionSummary || (raw.exitCode !== undefined ? `已退出（退出码 ${raw.exitCode}）` : undefined));
  return {
    id: raw.id,
    kind: raw.kind,
    name: raw.name,
    ...(raw.command ? { command: raw.command } : {}),
    status,
    ...(recovered ? { recovered: true } : {}),
    ...(raw.startedAt ? { startedAt: raw.startedAt } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    ...(raw.exitCode !== undefined ? { exitCode: raw.exitCode } : {}),
    ...(summary ? { summary } : {}),
    ...(raw.outputTail ? { outputTail: raw.outputTail } : {}),
    ...(raw.outputFile ? { outputFile: raw.outputFile } : {}),
    ...(raw.outputBytes !== undefined ? { outputBytes: raw.outputBytes } : {}),
  };
}

// Parses a CLI transcript (JSONL) into rich video-style blocks + latest live todo checklist + subagents + background tasks.
export function parseStreamData(agent: AgentKind, raw: string, keyPrefix = 's'): ParsedTranscriptStream {
  const res = parseStreamDataInternal(agent, raw, keyPrefix);
  const kept = res.rawSubagents
    .filter(s => s.status === 'running' || s.turnIdx === res.lastUserTurnIdx)
    .slice(-MAX_VISIBLE_SUBAGENTS)
    .map(s => finalizeSubagent(s, true));
  const keptBgs = res.rawBgTasks
    .filter(b => !b.inTruncatedHead && (b.status === 'running' || b.turnIdx === res.lastUserTurnIdx || b.completedTurnIdx === res.lastUserTurnIdx))
    .slice(-MAX_VISIBLE_BG_TASKS);
  const hasRunningBg = keptBgs.some(b => b.status === 'running');
  const bgTasks = keptBgs.map(b => finalizeBgTask(b, false, isRecoveredByCurrentTurnTodos(b, res, hasRunningBg)));
  return { blocks: res.blocks, todos: res.todos, subagents: kept, bgTasks };
}

export function parseStreamBlocks(agent: AgentKind, raw: string, keyPrefix = 's'): StreamBlock[] {
  return parseStreamData(agent, raw, keyPrefix).blocks;
}

interface ParsedParentCache {
  blocks: StreamBlock[];
  todos: StreamTodoItem[];
  latestTodosTurnIdx?: number;
  latestTodosSeq?: number;
  latestTodosInTruncatedHead?: boolean;
  rawSubagents: RawSubagent[];
  rawBgTasks: RawBgTask[];
  lastUserTurnIdx: number;
  truncated?: boolean;
}

function appendPendingUserBlocks(
  blocks: StreamBlock[],
  parsedBlocks: StreamBlock[],
  session: SessionInfo | undefined,
  taskCards: Card[],
  pendingInputs?: PendingUserInput[],
): void {
  const parsedUsers = parsedBlocks.filter(
    (b): b is Extract<StreamBlock, { kind: 'user' }> => b.kind === 'user',
  );
  let latestTranscriptAt: number | undefined;
  let latestUserAt: number | undefined;
  for (const b of parsedBlocks) {
    if (b.kind !== 'card' && typeof b.at === 'number') {
      if (latestTranscriptAt === undefined || b.at > latestTranscriptAt) latestTranscriptAt = b.at;
      if (b.kind === 'user' && (latestUserAt === undefined || b.at > latestUserAt)) latestUserAt = b.at;
    }
  }

  // Live runtime path: use SessionManager's exact queue + recently delivered human inputs so stale feedback cards
  // from earlier turns NEVER resurrect at the bottom after later terminal inputs or delegation forwards.
  if (pendingInputs !== undefined) {
    if (pendingInputs.length === 0 || session?.status === 'exited') return;
    let lastAssistantIdx = -1;
    for (let i = parsedBlocks.length - 1; i >= 0; i--) {
      if (parsedBlocks[i].kind === 'assistant') {
        lastAssistantIdx = i;
        break;
      }
    }
    const trailingUntimestampedUsers = parsedBlocks
      .slice(lastAssistantIdx + 1)
      .filter((b): b is Extract<StreamBlock, { kind: 'user' }> => b.kind === 'user' && b.at === undefined);
    const consumedUntimestamped = new Set<number>();

    for (const item of pendingInputs) {
      const pendingBlock: StreamBlock = {
        id: `pending-${item.id}`, kind: 'user', text: cap(item.text, MAX_BLOCK_TEXT), at: item.at,
        pending: item.state, pendingId: item.id, ...(item.reason && { pendingReason: item.reason }),
      };
      if (item.state !== 'sending') {
        blocks.push(pendingBlock);
        continue;
      }
      // `state === 'sending'`: check whether CLI already finished this turn or already flushed USER_INPUT.
      if (session && session.status !== 'working' && session.statusSince > item.at) continue;
      const landedTimestamped = parsedUsers.some(
        u => typeof u.at === 'number' && u.at >= item.at - PENDING_USER_CLOCK_SKEW_MS && (
          feedbackMatchesUserText(item.text, u.text) ||
          (latestTranscriptAt !== undefined && latestTranscriptAt >= item.at + PENDING_TRANSCRIPT_ADVANCE_MS)
        ),
      );
      if (landedTimestamped) continue;

      let landedUntimestamped = false;
      for (let i = trailingUntimestampedUsers.length - 1; i >= 0; i--) {
        if (consumedUntimestamped.has(i)) continue;
        if (feedbackMatchesUserText(item.text, trailingUntimestampedUsers[i].text)) {
          consumedUntimestamped.add(i);
          landedUntimestamped = true;
          break;
        }
      }
      if (landedUntimestamped) continue;

      blocks.push(pendingBlock);
    }
    return;
  }

  // Fallback path (offline snapshot / unit tests without live SessionManager queue):
  // Match current-session feedback cards monotonically forward across ALL transcript user turns, and never
  // resurrect a card superseded by newer transcript events.
  if (session?.status === 'exited') return;
  const sessionFeedbacks = taskCards.filter(
    c => c.kind === 'feedback' && (!session || c.sessionId === session.id),
  );
  let uCursor = 0;
  let lastMatchedFbIdx = -1;
  for (let i = 0; i < sessionFeedbacks.length; i++) {
    const fb = sessionFeedbacks[i];
    let matchedIdx = -1;
    for (let j = uCursor; j < parsedUsers.length; j++) {
      if (feedbackMatchesUserText(fb.body, parsedUsers[j].text)) {
        matchedIdx = j;
        break;
      }
    }
    if (matchedIdx >= 0) {
      uCursor = matchedIdx + 1;
      lastMatchedFbIdx = i;
    } else if (uCursor > 0 && feedbackMatchesUserText(fb.body, parsedUsers[uCursor - 1].text)) {
      lastMatchedFbIdx = i;
    }
  }
  const hasQueued = (session?.queued ?? 0) > 0;
  for (const fb of sessionFeedbacks.slice(lastMatchedFbIdx + 1)) {
    if (latestUserAt !== undefined && fb.createdAt + FALLBACK_CARD_SKEW_MS < latestUserAt) continue;
    if (!hasQueued && latestTranscriptAt !== undefined && fb.createdAt + FALLBACK_CARD_SKEW_MS < latestTranscriptAt) continue;
    blocks.push({
      id: `card-${fb.id}`,
      kind: 'user',
      text: cap(fb.body, MAX_BLOCK_TEXT),
      at: fb.createdAt,
      ...(hasQueued ? { pending: 'queued' as const } : {}),
    });
  }
}

interface WatchedBgOutput {
  filePath: string;
  taskId: string;
  nativeSessionId: string | null;
  agent?: AgentKind;
}

interface MissingBgOutput {
  rawPath: string;
  taskId: string;
  nativeSessionId: string | null;
  agent?: AgentKind;
}

interface BuiltStreamData extends ParsedTranscriptStream {
  subagentFiles: string[];
  observedSubagentFileSigs: string[];
  missingSubagents: Array<{ id: string; logPath?: string }>;
  bgOutputFiles: WatchedBgOutput[];
  observedBgOutputFileSigs: string[];
  missingBgOutputFiles: MissingBgOutput[];
  truncated?: boolean;
}

function buildStreamDataFromParsed(opts: {
  task: Task;
  session: SessionInfo | undefined;
  cards: Card[];
  parsed: ParsedParentCache;
  subagentHooks?: ReadonlyMap<string, SubagentHookState>;
  pendingInputs?: PendingUserInput[];
}): BuiltStreamData {
  const { task, session, parsed, subagentHooks, pendingInputs } = opts;
  const taskCards = opts.cards.filter(c => c.taskId === task.id).sort((a, b) => a.createdAt - b.createdAt);
  const agent = session?.agent ?? task.agent;
  // Clone blocks because settling non-working sessions mutates active/running flags.
  const blocks: StreamBlock[] = [];

  if (parsed.blocks.length > 0) {
    const cards = taskCards.filter(c => c.kind === 'handoff' || c.kind === 'forward');
    let cardIndex = 0;
    const appendCards = (until: number) => {
      while (cards[cardIndex]?.createdAt <= until) {
        const card = cards[cardIndex++];
        blocks.push({ id: `card-${card.id}`, kind: 'card', card });
      }
    };
    const hasTimestamps = parsed.blocks.some(b => b.kind !== 'card' && typeof b.at === 'number');
    if (!hasTimestamps) appendCards(Infinity);
    if (!parsed.blocks.some(b => b.kind === 'user') && task.prompt.trim()) {
      appendCards(task.createdAt);
      blocks.push({ id: 'prompt-0', kind: 'user', text: cap(task.prompt.trim(), MAX_BLOCK_TEXT), at: task.createdAt });
    }
    for (const b of parsed.blocks) {
      if (b.kind !== 'card' && b.at !== undefined) appendCards(b.at);
      blocks.push(b.kind === 'step' ? { ...b, tools: b.tools.map(t => ({ ...t })) } : { ...b });
    }
    appendCards(Infinity);

    appendPendingUserBlocks(blocks, parsed.blocks, session, taskCards, pendingInputs);
  } else {
    if (task.prompt.trim()) {
      blocks.push({ id: 'prompt-0', kind: 'user', text: cap(task.prompt.trim(), MAX_BLOCK_TEXT), at: task.createdAt });
    }
    for (const c of taskCards) {
      if (c.kind === 'feedback') {
        if (pendingInputs === undefined || session?.status === 'exited' || c.sessionId !== session?.id) {
          blocks.push({ id: `card-${c.id}`, kind: 'user', text: cap(c.body, MAX_BLOCK_TEXT), at: c.createdAt });
        }
      }
      else if (c.kind === 'result') blocks.push({ id: `card-${c.id}`, kind: 'assistant', text: cap(c.body, MAX_BLOCK_TEXT), at: c.createdAt });
      else blocks.push({ id: `card-${c.id}`, kind: 'card', card: c });
    }
    if (pendingInputs !== undefined) appendPendingUserBlocks(blocks, [], session, taskCards, pendingInputs);
  }

  const working = session?.status === 'working';
  const sessionFailed = Boolean(
    !working && (
      (session?.turnError && !session.limit) ||
      (session?.status === 'exited' && session.exitCode !== null && session.exitCode !== 0)
    ),
  );
  if (!working) {
    for (const b of blocks) {
      if (b.kind === 'step' && b.active) {
        b.active = false;
        for (const t of b.tools) if (t.status === 'running') t.status = sessionFailed ? 'error' : 'done';
      }
    }
  }

  // Ensure a terminal runtime/network error or abnormal exit is always surfaced in the conversation flow,
  // even when the CLI did not flush an error record to its transcript (e.g. StopFailure, Ctrl+C, or crash).
  if (!working && session) {
    // Insert right after the latest non-pending block (so queued/pending user drafts stay at the bottom).
    let tailIdx = blocks.length - 1;
    while (tailIdx >= 0) {
      const b = blocks[tailIdx];
      if (b.kind === 'user' && b.pending) tailIdx--;
      else break;
    }
    const tailBlock = tailIdx >= 0 ? blocks[tailIdx] : undefined;

    if (session.turnError && !session.limit) {
      const te = session.turnError;
      if (tailBlock && tailBlock.kind === 'error') {
        if (tailBlock.recovered) delete tailBlock.recovered;
        if (!tailBlock.detail && te.detail) tailBlock.detail = cap(te.detail, MAX_BLOCK_TEXT);
      } else {
        blocks.splice(tailIdx + 1, 0, {
          id: `session-err-${session.id}-${te.at}`,
          kind: 'error',
          severity: te.kind,
          summary: te.message,
          ...(te.detail ? { detail: cap(te.detail, MAX_BLOCK_TEXT) } : {}),
          at: te.at,
        });
      }
    } else if (session.status === 'exited' && session.exitCode !== null && session.exitCode !== 0) {
      if (!tailBlock || tailBlock.kind !== 'error') {
        blocks.splice(tailIdx + 1, 0, {
          id: `session-exit-${session.id}-${session.statusSince}`,
          kind: 'error',
          severity: 'error',
          summary: `CLI 进程异常退出（退出码 ${session.exitCode}）`,
          at: session.statusSince,
        });
      }
    }
  }

  const keptRaw: RawSubagent[] = parsed.rawSubagents
    .filter(s => {
      if (s.turnIdx === parsed.lastUserTurnIdx) return true;
      if (s.status !== 'running') return false;
      // An unbound agy temp-id spawn from an earlier turn can never receive a SYSTEM_MESSAGE or Stop hook;
      // never leave unbindable historical ghosts stuck in `running` across later user turns.
      if ((agent === 'agy' || agent === 'fake') && s.kind === 'subagent' && !UUID_RE.test(s.id) && !s.logPath) {
        return false;
      }
      return true;
    })
    .slice(-MAX_VISIBLE_SUBAGENTS)
    .map(s => ({ ...s }));
  const byId = new Map(keptRaw.map(s => [s.id.toLowerCase(), s]));

  if (subagentHooks && subagentHooks.size > 0) {
    for (const [key, hk] of subagentHooks) {
      const existing = byId.get(key);
      if (existing) {
        if (hk.model) existing.model = hk.model;
        if (hk.transcriptPath && !existing.logPath) existing.logPath = hk.transcriptPath;
        if (hk.hookAt >= (existing.lastDispatchAt ?? 0) && hk.hookAt >= (existing.repliedAt ?? 0)) {
          existing.status = hk.status;
        }
        existing.updatedAt = Math.max(existing.updatedAt ?? 0, hk.updatedAt);
      } else if (working && hk.status === 'running') {
        const synth: RawSubagent = {
          id: hk.conversationId,
          kind: 'subagent',
          name: 'subagent',
          ...(hk.model ? { model: hk.model } : {}),
          status: 'running',
          startedAt: hk.updatedAt,
          updatedAt: hk.updatedAt,
          logPath: hk.transcriptPath,
          turnIdx: parsed.lastUserTurnIdx,
        };
        keptRaw.push(synth);
        byId.set(key, synth);
      }
    }
  }

  // Enforce display cap BEFORE reading child transcripts on disk so I/O stays strictly bounded.
  const boundedRaw = keptRaw.slice(-MAX_VISIBLE_SUBAGENTS);
  const subagentFiles: string[] = [];
  const observedSubagentFileSigs: string[] = [];
  const missingSubagents: Array<{ id: string; logPath?: string }> = [];
  if (agent === 'agy' || agent === 'fake') {
    for (const sub of boundedRaw) {
      if (!UUID_RE.test(sub.id) && !sub.logPath) continue;
      const tail = readAgySubagentTail(sub.id, sub.logPath);
      if (!tail) {
        // Track bound subagents whose child transcript has not yet appeared on disk so the
        // watcher detects late-arriving child logs even when parent transcript & hooks stay idle.
        missingSubagents.push({ id: sub.id, ...(sub.logPath ? { logPath: sub.logPath } : {}) });
        continue;
      }
      subagentFiles.push(tail.filePath);
      observedSubagentFileSigs.push(tail.fileSig);
      if (tail.model) sub.model = tail.model;
      if (tail.summary) sub.summary = tail.summary;
      if (tail.stepCount > 0) sub.stepCount = tail.stepCount;
      if (tail.recentSteps.length > 0) sub.recentSteps = tail.recentSteps;
      if (tail.files.length > 0) sub.files = tail.files;
      if (tail.updatedAt) sub.updatedAt = Math.max(sub.updatedAt ?? 0, tail.updatedAt);
      if (sub.status === 'running' && tail.settled) {
        const hk = subagentHooks?.get(sub.id.toLowerCase());
        const settledAt = tail.settledAt ?? tail.updatedAt ?? 0;
        const dispatchFresh = !sub.lastDispatchAt || settledAt >= sub.lastDispatchAt;
        const hookNotNewer = !hk || hk.status !== 'running' || hk.hookAt <= settledAt;
        if (dispatchFresh && hookNotNewer) {
          sub.status = 'done';
          if (settledAt) sub.repliedAt = Math.max(sub.repliedAt ?? 0, settledAt);
        }
      }
    }
  }

  // Drop earlier-turn subagents that just settled via hooks or child transcript inspection so completed
  // historical subagents disappear cleanly instead of lingering in later turns.
  const visibleRaw = boundedRaw.filter(s => s.status === 'running' || s.turnIdx === parsed.lastUserTurnIdx);
  const subagents = visibleRaw.map(s => finalizeSubagent(s, working));

  // Background scripts/shells outlive individual turns (can stay running while CLI is idle/needs_you),
  // but processes launched by a previous CLI instance before `--resume` cannot still be alive in this session.
  // For >4MB truncated logs, drop historical HEAD items while preserving a running task started in THIS session.
  const sessionExited = session?.status === 'exited';
  const sessionStartedAt = session && session.startedAt > 0 ? session.startedAt : 0;
  // Tight 1s tolerance strictly for whole-second ISO timestamp truncation so fast resumes (<10s) never leak old processes.
  const isFromPriorProcess = (bg: RawBgTask) =>
    Boolean(sessionStartedAt > 0 && bg.startedAt !== undefined && bg.startedAt < sessionStartedAt - 1_000);
  const boundedBg = parsed.rawBgTasks
    .filter(bg => {
      if (bg.inTruncatedHead) {
        // Keep a HEAD task if it JUST completed in the latest TAIL turn (preserving done state + `.output` watcher),
        // or if it is still `running` and verifiably started by this live CLI process.
        if (!bg.completedInTruncatedHead && bg.completedTurnIdx === parsed.lastUserTurnIdx) return true;
        if (bg.status !== 'running' || sessionStartedAt <= 0 || bg.startedAt === undefined || isFromPriorProcess(bg)) {
          return false;
        }
        return true;
      }
      if (bg.status === 'running' && isFromPriorProcess(bg)) return false;
      return bg.status === 'running' || bg.turnIdx === parsed.lastUserTurnIdx || bg.completedTurnIdx === parsed.lastUserTurnIdx;
    })
    .slice(-MAX_VISIBLE_BG_TASKS)
    .map(bg => ({ ...bg }));

  const bgSessionScopeId = sessionBgIdOf(session);
  const bgAgent = session?.agent ?? task.agent;
  const bgOutputFiles: WatchedBgOutput[] = [];
  const observedBgOutputFileSigs: string[] = [];
  const missingBgOutputFiles: MissingBgOutput[] = [];
  for (const bg of boundedBg) {
    if (!bg.rawOutputFile) continue;
    const scope: BgOutputScope = { nativeSessionId: bgSessionScopeId, taskId: bg.id, agent: bgAgent };
    const tail = readBgOutputTail(bg.rawOutputFile, scope);
    if (!tail) {
      // Keep watching both running AND recently-completed visible tasks while the session is alive so late
      // `.output` creation after `<task-notification>` is still captured on the next watcher poll.
      if (!sessionExited) {
        missingBgOutputFiles.push({ rawPath: bg.rawOutputFile, taskId: bg.id, nativeSessionId: bgSessionScopeId, agent: bgAgent });
      }
      continue;
    }
    bg.outputFile = tail.filePath;
    if (tail.outputTail) bg.outputTail = tail.outputTail;
    if (tail.lastLine) bg.summary = tail.lastLine;
    bg.outputBytes = tail.bytes;
    if (tail.updatedAt && (bg.status === 'running' || !bg.updatedAt)) {
      bg.updatedAt = Math.max(bg.updatedAt ?? 0, tail.updatedAt);
    }
    // If a current-session HEAD task's `<task-notification>` fell into the dropped >4MB middle, its `.output`
    // trailing `[exited with code N]` marker settles it cleanly without stranding it in `running`.
    if (bg.inTruncatedHead && bg.status === 'running' && tail.exitedCode !== undefined) {
      bg.status = tail.exitedCode === 0 ? 'done' : 'error';
      bg.exitCode = tail.exitedCode;
    }
    if (!sessionExited) {
      bgOutputFiles.push({ filePath: tail.filePath, taskId: bg.id, nativeSessionId: bgSessionScopeId, agent: bgAgent });
      observedBgOutputFileSigs.push(tail.fileSig);
    }
  }
  const visibleRawBgs = boundedBg
    .filter(bg => !(bg.inTruncatedHead && bg.status !== 'running' && bg.turnIdx !== parsed.lastUserTurnIdx && bg.completedTurnIdx !== parsed.lastUserTurnIdx));
  const hasRunningBg = !sessionExited && visibleRawBgs.some(bg => bg.status === 'running');
  const bgTasks = visibleRawBgs.map(bg => finalizeBgTask(bg, sessionExited, isRecoveredByCurrentTurnTodos(bg, parsed, hasRunningBg)));

  return {
    blocks,
    todos: parsed.todos,
    subagents,
    bgTasks,
    subagentFiles,
    observedSubagentFileSigs,
    missingSubagents,
    bgOutputFiles,
    observedBgOutputFileSigs,
    missingBgOutputFiles,
    ...(parsed.truncated && { truncated: true }),
  };
}

export function buildStreamData(opts: {
  task: Task;
  session: SessionInfo | undefined;
  cards: Card[];
  subagentHooks?: ReadonlyMap<string, SubagentHookState>;
  pendingInputs?: PendingUserInput[];
}): BuiltStreamData {
  const { task, session } = opts;
  const tp = session ? resolveLiveTranscript(session, { preferFull: true }) : undefined;
  const raw = tp ? readTranscriptRaw(tp) : null;
  const parsed: ParsedParentCache = raw
    ? { ...parseStreamDataInternal(session?.agent ?? task.agent, raw.truncated ? raw.complete : raw.raw, session?.id ?? 's', raw.tail), truncated: raw.truncated }
    : { blocks: [], todos: [], rawSubagents: [], rawBgTasks: [], lastUserTurnIdx: 0 };
  return buildStreamDataFromParsed({ ...opts, parsed });
}

export function buildStreamBlocks(opts: {
  task: Task;
  session: SessionInfo | undefined;
  cards: Card[];
}): StreamBlock[] {
  return buildStreamData(opts).blocks;
}

// ---- Lightweight On-Demand Transcript & Prompt Watcher ----
// Live PTY tail is read directly from the browser's uncorrupted live @xterm/xterm buffer (zero slice corruption,
// zero duplicate server headless terminals, zero 65ms WS full-history rebroadcasts).

export interface StreamWatcherClient {
  readyState: number;
  send(data: string): void;
}

interface WatchedSession {
  sessionId: string;
  clients: Set<StreamWatcherClient>;
  lastTranscriptSig: string;
  lastParentFileSig: string;
  parentRead?: TranscriptRead;
  parentParser?: ReturnType<typeof createTranscriptParser>;
  lastSessionSig: string;
  cachedParentParsed: ParsedParentCache;
  cachedBlocks: StreamBlock[];
  cachedTodos: StreamTodoItem[];
  cachedSubagents: StreamSubagent[];
  cachedBgTasks: StreamBgTask[];
  subagentFiles: string[];
  missingSubagents: Array<{ id: string; logPath?: string }>;
  bgOutputFiles: WatchedBgOutput[];
  missingBgOutputFiles: MissingBgOutput[];
  prompt: PromptView | null;
  promptSeq: number;
  lastPromptKey: string;
  rev: number;
  lastSentJson: string;
  lastFrame: string;
  disposed: boolean;
  /** The closing read after `EXIT_FLUSH_MS` has been done. */
  exitSettled: boolean;
}

export interface StreamWatcherDeps {
  getSession(sessionId: string): SessionInfo | undefined;
  getTask(taskId: string): Task | undefined;
  getCards(): Card[];
  getActivity(sessionId: string): SessionActivity | null;
  getPromptWait(sessionId: string): { info: SessionInfo; waitSeq: number; outSeq: number; replay: string | null } | null;
  getPendingInputs?(sessionId: string): PendingUserInput[];
  now?: () => number;
}

export function createStreamWatcher(deps: StreamWatcherDeps) {
  const now = deps.now ?? (() => Date.now());
  const watched = new Map<string, WatchedSession>();
  const clientSessions = new Map<StreamWatcherClient, Set<string>>();
  const subagentHooks = new Map<string, Map<string, SubagentHookState>>();
  const emptyParent = (): ParsedParentCache => ({ blocks: [], todos: [], rawSubagents: [], rawBgTasks: [], lastUserTurnIdx: 0 });

  const fileSig = (f: string | undefined): string => {
    if (!f) return '';
    try {
      const st = fs.statSync(f);
      return `${f}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      return '';
    }
  };

  const subagentSig = (w: WatchedSession): string => {
    const parts: string[] = [];
    for (const file of w.subagentFiles) parts.push(fileSig(checkedChildPath(file)));
    for (const m of w.missingSubagents) {
      const f = (UUID_RE.test(m.id) ? resolveAgySubagentTranscript(m.id) : undefined)
        ?? (m.logPath && checkedChildPath(m.logPath));
      parts.push(f ? fileSig(f) : `missing:${m.id}`);
    }
    const hooks = subagentHooks.get(w.sessionId);
    if (hooks) {
      for (const [k, v] of hooks) parts.push(`${k}:${v.status}:${v.updatedAt}`);
    }
    for (const item of w.bgOutputFiles) {
      const hit = checkedBgOutputPathWithStat(item.filePath, { nativeSessionId: item.nativeSessionId, taskId: item.taskId, agent: item.agent });
      parts.push(hit ? bgStatSig(hit.filePath, hit.stat) : '');
    }
    for (const item of w.missingBgOutputFiles) {
      const hit = checkedBgOutputPathWithStat(item.rawPath, { nativeSessionId: item.nativeSessionId, taskId: item.taskId, agent: item.agent });
      parts.push(hit ? bgStatSig(hit.filePath, hit.stat) : `missing-bg:${item.taskId}:${item.rawPath}`);
    }
    return parts.join(',');
  };

  const pendingSignature = (inputs: PendingUserInput[] | undefined) => inputs?.map(p => `${p.id}:${p.state}:${p.reason ?? ''}`).join(',') ?? '';
  const sessionSignature = (s: SessionInfo) => JSON.stringify([s.taskId, s.agent, s.status, s.statusSince, s.exitCode, s.blocked,
    s.queued, s.transcriptPath, s.nativeSessionId, s.hasTerminalDraft, s.limit?.at, s.turnError?.kind, s.turnError?.at, s.turnError?.message]);

  const refreshBlocks = (w: WatchedSession, force = false, pendingInputs = deps.getPendingInputs?.(w.sessionId)): boolean => {
    const session = deps.getSession(w.sessionId);
    const task = session ? deps.getTask(session.taskId) : undefined;
    if (!session || !task) return false;
    const tp = resolveLiveTranscript(session, { preferFull: true });
    const parentFileSig = `${session.agent}|${fileSig(tp)}`;
    const cards = deps.getCards().filter(c => c.taskId === task.id);
    const lastCard = cards.at(-1);
    const sessionSig = `${sessionSignature(session)}|${pendingSignature(pendingInputs)}`;
    const prefix = `${parentFileSig}|${sessionSig}|${cards.length}:${lastCard?.id ?? ''}:${lastCard?.createdAt ?? 0}`;
    const sig = `${prefix}|${subagentSig(w)}`;
    w.lastSessionSig = sessionSig;
    const hooks = subagentHooks.get(w.sessionId);
    if (!force && sig === w.lastTranscriptSig && !w.parentParser?.resolvePendingReceipts(hooks)) return false;
    // Re-read and re-parse the parent transcript ONLY when the parent file itself changed, never on child-only updates.
    if (parentFileSig !== w.lastParentFileSig) {
      const previous = w.lastParentFileSig.startsWith(`${session.agent}|`) ? w.parentRead : undefined;
      const read = tp ? readTranscriptRaw(tp, previous) : null;
      if (!read) {
        w.parentRead = w.parentParser = undefined;
        w.cachedParentParsed = emptyParent();
      } else if (read.truncated) {
        w.parentRead = w.parentParser = undefined;
        w.cachedParentParsed = { ...parseStreamDataInternal(session.agent, read.complete, session.id, read.tail), truncated: true };
      } else {
        if (!read.appended || !w.parentParser) w.parentParser = createTranscriptParser(session.agent, session.id);
        w.parentParser.append(read.appended ? read.added : read.complete, read.appended && previous ? previous.size - previous.partial.length : 0);
        w.parentRead = read;
        // Some writers omit the final newline. Reuse completed records unless that last record is valid JSON.
        let finalRecord = false;
        if (read.partial.length && read.partial.at(-1) === 125) {
          try { finalRecord = isObj(JSON.parse(read.partial.toString('utf8'))); } catch { /* Incomplete write. */ }
        }
        w.cachedParentParsed = finalRecord ? parseStreamDataInternal(session.agent, read.raw, session.id) : w.parentParser.snapshot();
      }
      w.lastParentFileSig = parentFileSig;
    }
    w.parentParser?.resolvePendingReceipts(hooks);
    const built = buildStreamDataFromParsed({
      task,
      session,
      cards,
      parsed: w.cachedParentParsed,
      subagentHooks: hooks,
      pendingInputs,
    });
    w.cachedBlocks = built.blocks;
    w.cachedTodos = built.todos;
    w.cachedSubagents = built.subagents;
    w.cachedBgTasks = built.bgTasks;
    w.subagentFiles = built.subagentFiles;
    w.missingSubagents = built.missingSubagents;
    w.bgOutputFiles = built.bgOutputFiles;
    w.missingBgOutputFiles = built.missingBgOutputFiles;
    // Save the exact subagent & bg-output file signatures observed DURING `buildStreamDataFromParsed` instead of
    // re-statting disk afterward, eliminating the TOCTOU window where a child file appearing mid-build
    // would be cached alongside the stale `running` snapshot and skipped by subsequent polls.
    const hookSigParts: string[] = [];
    if (hooks) {
      for (const [k, v] of hooks) hookSigParts.push(`${k}:${v.status}:${v.updatedAt}`);
    }
    const observedSubSig = [
      ...built.observedSubagentFileSigs,
      ...built.missingSubagents.map(m => `missing:${m.id}`),
      ...hookSigParts,
      ...built.observedBgOutputFileSigs,
      ...built.missingBgOutputFiles.map(m => `missing-bg:${m.taskId}:${m.rawPath}`),
    ].join(',');
    w.lastTranscriptSig = `${prefix}|${observedSubSig}`;
    return true;
  };

  const clearPrompt = (w: WatchedSession): boolean => {
    w.promptSeq++;
    w.lastPromptKey = '';
    if (w.prompt !== null) {
      w.prompt = null;
      return true;
    }
    return false;
  };

  const refreshPrompt = (w: WatchedSession) => {
    const session = deps.getSession(w.sessionId);
    if (!session?.blocked) {
      if (clearPrompt(w)) emitState(w);
      return;
    }
    const wait = deps.getPromptWait(w.sessionId);
    if (!wait) return;
    const key = `${wait.waitSeq}:${wait.outSeq}`;
    if (key === w.lastPromptKey) return;
    w.lastPromptKey = key;
    const seq = ++w.promptSeq;
    void readPrompt(wait.info, wait.waitSeq, wait.replay, t => t)
      .then(view => {
        if (w.disposed || seq !== w.promptSeq) return;
        if (!deps.getSession(w.sessionId)?.blocked) {
          if (clearPrompt(w)) emitState(w);
          return;
        }
        w.prompt = view;
        emitState(w);
      })
      .catch(() => {
        if (w.lastPromptKey === key) w.lastPromptKey = '';
      });
  };

  const buildPayload = (w: WatchedSession): Omit<SessionStreamState, 'rev'> | null => {
    const session = deps.getSession(w.sessionId);
    if (!session) return null;
    const live = composeLiveTail({
      session,
      blocks: w.cachedBlocks,
      activity: deps.getActivity(w.sessionId),
      ptyExtract: null,
      subagents: w.cachedSubagents,
      now: now(),
    });
    return {
      sessionId: session.id,
      taskId: session.taskId,
      agent: session.agent,
      blocks: w.cachedBlocks,
      ...(w.cachedParentParsed.truncated && { truncated: true }),
      ...(w.cachedTodos.length > 0 ? { todos: w.cachedTodos } : {}),
      ...(w.cachedSubagents.length > 0 ? { subagents: w.cachedSubagents } : {}),
      ...(w.cachedBgTasks.length > 0 ? { bgTasks: w.cachedBgTasks } : {}),
      live,
      prompt: session.blocked ? w.prompt : null,
    };
  };

  const emitState = (w: WatchedSession, targetClient?: StreamWatcherClient) => {
    if (w.disposed || w.clients.size === 0) return;
    const next = buildPayload(w);
    if (!next) return;
    const { live, ...rest } = next;
    const liveJson = live ? JSON.stringify({ ...live, updatedAt: undefined }) : 'null';
    const stateJson = JSON.stringify(rest);
    const compareJson = `${stateJson}${liveJson}`;
    if (compareJson !== w.lastSentJson) {
      w.rev++;
      w.lastSentJson = compareJson;
      const wireLive = live ? `${liveJson.slice(0, -1)},"updatedAt":${live.updatedAt}}` : liveJson;
      w.lastFrame = `{"t":"stream","state":{"rev":${w.rev},${stateJson.slice(1, -1)},"live":${wireLive}}}`;
      for (const c of w.clients) if (c.readyState === 1) c.send(w.lastFrame);
      return;
    }
    if (targetClient?.readyState === 1) targetClient.send(w.lastFrame);
  };

  const disposeWatcher = (sessionId: string) => {
    const w = watched.get(sessionId);
    if (!w) return;
    w.disposed = true;
    for (const c of w.clients) {
      const set = clientSessions.get(c);
      if (set) {
        set.delete(sessionId);
        if (set.size === 0) clientSessions.delete(c);
      }
    }
    w.clients.clear();
    watched.delete(sessionId);
  };

  let pollTimer: NodeJS.Timeout | undefined;
  let quietPolls = 0;
  let lastPromptPoll = -Infinity;
  const schedulePoll = (delay: number) => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = watched.size ? setTimeout(poll, delay) : undefined;
    pollTimer?.unref();
  };
  const resetPoll = () => {
    quietPolls = 0;
    schedulePoll(TRANSCRIPT_POLL_MS);
  };
  function poll() {
    const at = now();
    const checkPrompts = at - lastPromptPoll >= PROMPT_POLL_MS;
    if (checkPrompts) lastPromptPoll = at;
    let changed = false;
    for (const w of watched.values()) {
      const session = deps.getSession(w.sessionId);
      if (!session) continue;
      const pending = deps.getPendingInputs?.(w.sessionId);
      // Read once more after the window closes, so a record written between the last poll and the deadline is not lost.
      const settled = session.status === 'exited' && at - session.statusSince >= EXIT_FLUSH_MS;
      const mayStillFlush = !settled || !w.exitSettled;
      w.exitSettled = settled;
      if (mayStillFlush && refreshBlocks(w, false, pending)) {
        emitState(w);
        changed = true;
      }
      if (checkPrompts && session.blocked) refreshPrompt(w);
    }
    quietPolls = changed ? 0 : Math.min(quietPolls + 1, 6);
    schedulePoll(TRANSCRIPT_POLL_MS * (1 + Math.floor(quietPolls / 3)));
  }

  return {
    watch(client: StreamWatcherClient, sessionId: string) {
      if (!sessionId) return;
      let set = clientSessions.get(client);
      if (!set) {
        set = new Set();
        clientSessions.set(client, set);
      }
      set.add(sessionId);

      let w = watched.get(sessionId);
      if (!w) {
        w = {
          sessionId,
          clients: new Set(),
          lastTranscriptSig: '',
          lastParentFileSig: '__init__',
          lastSessionSig: '',
          cachedParentParsed: { blocks: [], todos: [], rawSubagents: [], rawBgTasks: [], lastUserTurnIdx: 0 },
          cachedBlocks: [],
          cachedTodos: [],
          cachedSubagents: [],
          cachedBgTasks: [],
          subagentFiles: [],
          missingSubagents: [],
          bgOutputFiles: [],
          missingBgOutputFiles: [],
          prompt: null,
          promptSeq: 0,
          lastPromptKey: '',
          rev: 0,
          lastSentJson: '',
          lastFrame: '',
          disposed: false,
          exitSettled: false,
        };
        watched.set(sessionId, w);
      }
      w.clients.add(client);
      resetPoll();

      const session = deps.getSession(sessionId);
      if (session) {
        refreshBlocks(w, true);
        emitState(w, client);
        if (session.blocked) refreshPrompt(w);
      }
    },

    unwatch(client: StreamWatcherClient, sessionId: string) {
      const set = clientSessions.get(client);
      if (set) {
        set.delete(sessionId);
        if (set.size === 0) clientSessions.delete(client);
      }
      const w = watched.get(sessionId);
      if (!w) return;
      w.clients.delete(client);
      if (w.clients.size === 0) disposeWatcher(sessionId);
    },

    unwatchClient(client: StreamWatcherClient) {
      const set = clientSessions.get(client);
      if (!set) return;
      for (const sid of [...set]) {
        const w = watched.get(sid);
        if (!w) continue;
        w.clients.delete(client);
        if (w.clients.size === 0) disposeWatcher(sid);
      }
      clientSessions.delete(client);
    },

    onSessionChange(session: SessionInfo) {
      if (session.status === 'exited') subagentHooks.delete(session.id);
      const w = watched.get(session.id);
      if (!w || w.disposed) return;
      const pending = deps.getPendingInputs?.(session.id);
      const key = `${sessionSignature(session)}|${pendingSignature(pending)}`;
      if (key === w.lastSessionSig) return;
      refreshBlocks(w, false, pending);
      resetPoll();
      if (session.blocked) refreshPrompt(w);
      else clearPrompt(w);
      emitState(w);
    },

    onHook(sessionId: string) {
      const w = watched.get(sessionId);
      if (!w || w.disposed) return;
      resetPoll();
      refreshBlocks(w, true);
      emitState(w);
    },

    onSubagentHook(sessionId: string, event: string, payload: Record<string, unknown>, hookAt?: number) {
      const convId = str(payload.conversationId).trim();
      const parent = deps.getSession(sessionId);
      if (!UUID_RE.test(convId) || !parent || parent.status === 'exited') return;
      let status: StreamSubagentStatus | null = null;
      let eventRank = 0;
      if (event === 'SessionStart') {
        status = 'running';
        eventRank = 0;
      } else if (event === 'PreInvocation') {
        status = 'running';
        eventRank = 1;
      } else if (event === 'PostInvocation') {
        status = 'running';
        eventRank = 2;
      } else if (event === 'Stop' || event === 'StopFailure') {
        const turnErr = extractHookTurnError(event, payload);
        const hasErr = Boolean(turnErr) || (typeof payload.error === 'string' && payload.error.trim() !== '');
        const stillWaiting = !hasErr && (payload.fullyIdle === false || payload.continuationActive === true);
        status = hasErr ? 'error' : stillWaiting ? 'running' : 'done';
        eventRank = 3;
      }
      if (!status) return;
      let map = subagentHooks.get(sessionId);
      if (!map) {
        map = new Map();
        subagentHooks.set(sessionId, map);
      }
      const key = convId.toLowerCase();
      const prev = map.get(key);
      const evAt = typeof hookAt === 'number' && Number.isFinite(hookAt) && hookAt > 0 ? hookAt : now();
      const steps = typeof payload.initialNumSteps === 'number' && Number.isFinite(payload.initialNumSteps)
        ? payload.initialNumSteps
        : undefined;
      // Reject stale/out-of-order hooks so a delayed PreInvocation/PostInvocation never revives a stopped subagent.
      if (prev) {
        if (evAt < prev.hookAt) return;
        if (evAt === prev.hookAt && eventRank < prev.eventRank) return;
        if (steps !== undefined && prev.initialNumSteps !== undefined) {
          if (steps < prev.initialNumSteps) return;
          if (steps === prev.initialNumSteps && prev.status !== 'running' && status === 'running') {
            return;
          }
        }
      }
      const model = str(payload.modelName || payload.model) || prev?.model;
      const candidate = str(payload.transcriptPath || payload.transcript_path);
      const transcriptPath = (candidate && checkedChildPath(candidate) ? candidate : undefined) ?? prev?.transcriptPath;
      map.set(key, {
        conversationId: convId,
        status,
        ...(model ? { model } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
        updatedAt: Math.max(prev?.updatedAt ?? 0, evAt),
        hookAt: evAt,
        eventRank,
        ...(steps !== undefined ? { initialNumSteps: steps } : prev?.initialNumSteps !== undefined ? { initialNumSteps: prev.initialNumSteps } : {}),
      });
      if (map.size > 24) {
        const oldest = map.keys().next().value;
        if (oldest) map.delete(oldest);
      }
      const w = watched.get(sessionId);
      if (w && !w.disposed) {
        resetPoll();
        refreshBlocks(w, true);
        emitState(w);
      }
    },

    knowsSubagent(sessionId: string, convId: string): boolean {
      const key = convId.toLowerCase();
      if (subagentHooks.get(sessionId)?.has(key)) return true;
      const w = watched.get(sessionId);
      return !!w?.cachedSubagents.some(s => s.id.toLowerCase() === key);
    },

    resolveBgOutputFile(sessionId: string, bgTaskId: string): string | undefined {
      const session = deps.getSession(sessionId);
      const task = session ? deps.getTask(session.taskId) : undefined;
      if (!session || !task || !bgTaskId.trim()) return undefined;
      const scope: BgOutputScope = { nativeSessionId: sessionBgIdOf(session), taskId: bgTaskId.trim(), agent: session.agent };
      const w = watched.get(sessionId);
      const list = w && !w.disposed
        ? w.cachedBgTasks
        : buildStreamData({
            task,
            session,
            cards: deps.getCards(),
            subagentHooks: subagentHooks.get(session.id),
            pendingInputs: deps.getPendingInputs?.(session.id),
          }).bgTasks;
      const hit = list.find(t => t.id === bgTaskId.trim());
      if (!hit?.outputFile) return undefined;
      try {
        const opened = openCheckedBgOutput(hit.outputFile, scope);
        fs.closeSync(opened.fd);
        return opened.filePath;
      } catch {
        return undefined;
      }
    },

    onActivity(sessionId: string) {
      const w = watched.get(sessionId);
      if (!w || w.disposed) return;
      refreshBlocks(w);
      emitState(w);
    },

    onTaskChange(taskId: string) {
      for (const w of watched.values()) {
        const s = deps.getSession(w.sessionId);
        if (s?.taskId === taskId) {
          refreshBlocks(w, true);
          emitState(w);
        }
      }
    },

    onRemoveSession(sessionId: string) {
      subagentHooks.delete(sessionId);
      disposeWatcher(sessionId);
    },

    async snapshotFor(task: Task, session: SessionInfo | undefined): Promise<SessionStreamState> {
      const { blocks, todos, subagents, bgTasks, truncated } = buildStreamData({
        task,
        session,
        cards: deps.getCards(),
        subagentHooks: session ? subagentHooks.get(session.id) : undefined,
        pendingInputs: session ? deps.getPendingInputs?.(session.id) : undefined,
      });
      let prompt: PromptView | null = null;
      if (session?.blocked) {
        const wait = deps.getPromptWait(session.id);
        if (wait) prompt = await readPrompt(wait.info, wait.waitSeq, wait.replay, t => t);
      }
      const w = session ? watched.get(session.id) : undefined;
      const live = session
        ? composeLiveTail({
            session,
            blocks,
            activity: deps.getActivity(session.id),
            ptyExtract: null,
            subagents,
            now: now(),
          })
        : null;
      return {
        sessionId: session?.id ?? '',
        taskId: task.id,
        agent: session?.agent ?? task.agent,
        rev: w?.rev ?? 0,
        blocks,
        ...(truncated && { truncated: true }),
        ...(todos.length > 0 ? { todos } : {}),
        ...(subagents.length > 0 ? { subagents } : {}),
        ...(bgTasks.length > 0 ? { bgTasks } : {}),
        live,
        prompt,
      };
    },

    watchedCount: () => watched.size,

    close() {
      if (pollTimer) clearTimeout(pollTimer);
      for (const sid of [...watched.keys()]) disposeWatcher(sid);
      clientSessions.clear();
      subagentHooks.clear();
    },
  };
}
