import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentKind,
  TaskUsageAnomaly,
  TaskUsageBlockKind,
  TaskUsageBreakdownItem,
  TaskUsageContentBlock,
  TaskUsageContentResponse,
  TaskUsageDetail,
  TaskUsageStep,
  TaskUsageStepToolRef,
  TaskUsageSystemAsset,
  TaskUsageToolSchemaEntry,
  TaskUsageToolStat,
  TaskUsageTrack,
  TokenEstimateAccuracy,
  UsageCounts,
  UsageImpactBreakdown,
} from '../shared/protocol.ts';
import { AGENT_LABEL, piQuotaBucketForModel, usageCacheHitRate, usageTotal, usageWeightedCost } from '../shared/protocol.ts';
import { summarizeToolCall } from './activity.ts';
import { inferContextWindowSize } from './quota.ts';
import { cleanAgyUserInput } from './transcript.ts';
import { parseUsageLine, readCodexRolloutMeta } from './usage.ts';
import type { Usage, UsageTaskSnapshot } from './usage.ts';

export const USAGE_DETAIL_DETECTOR_VERSION = 2;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

const zero = (): UsageCounts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0 });
const addCounts = (a: UsageCounts, b: UsageCounts) => {
  a.input += b.input;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
  a.reasoning += b.reasoning;
  a.requests += b.requests;
};

const INLINE_PREVIEW_MAX = 4_000;
const DEFAULT_CONTENT_LIMIT = 512_000;
const MAX_CONTENT_LIMIT = 1_000_000;
const MAX_VAULT_MEMORY_CHARS = 4 * 1024 * 1024; // hard per-task in-memory cap (~4M chars); overflow loads on demand from disk
const CHUNK_READ_BYTES = 4 * 1024 * 1024;
const DETAIL_CACHE_MAX = 8;
const END_SLACK = 60_000;
const MAX_STEP_DURATION_MS = 600_000;
const CODEX_DUP_WINDOW_MS = 10_000;
const SKIP_CLAUDE_USER_PREFIX = ['<command-', '<local-command', '<system-reminder>', '<task-notification>'];
const CLAUDE_COMPACT_SUMMARY_RE = /^This session is being continued from a previous conversation that ran out of context\./i;
const AGY_SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

function adaptContextWindow(baseCw: number, observedContext: number, agent: AgentKind): number {
  if (observedContext <= baseCw) return baseCw;
  const tiers = agent === 'claude'
    ? [200_000, 1_000_000, 2_000_000]
    : [200_000, 256_000, 400_000, 1_048_576, 2_000_000];
  for (const t of tiers) {
    if (observedContext <= t) return t;
  }
  return Math.ceil(observedContext / 100_000) * 100_000;
}

// CJK-aware heuristic token estimator (~1.47 CJK chars/tok, ~3.7 ASCII chars/tok).
export function estimateTokens(text: string): number {
  const len = text.length;
  if (!len) return 0;
  const sampleLimit = 65_536;
  const step = len > sampleLimit ? Math.ceil(len / sampleLimit) : 1;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < len; i += step) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80) cjk++;
    else other++;
  }
  return Math.max(1, Math.round((cjk * 0.68 + other * 0.27) * step));
}

function clipOneLine(text: string, max = 110): string {
  const one = text.replace(/\s+/g, ' ').trim();
  if (!one) return '';
  const cps = [...one];
  return cps.length > max ? cps.slice(0, max).join('') + '…' : one;
}

function parseMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

function stringifyCompact(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v ?? '');
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (typeof b === 'string') parts.push(b);
    else if (isObj(b)) {
      if (typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'image' || b.type === 'input_image') parts.push('[图片附件]');
      else if (b.type === 'document') parts.push('[文档附件]');
    }
  }
  return parts.join('\n');
}

interface DraftBlock {
  kind: TaskUsageBlockKind;
  label: string;
  text: string;
  toolName?: string;
  toolCallId?: string;
  status?: 'ok' | 'error';
  meta?: string;
  estimatedTokens?: number;
}

interface ContentStoreItem {
  label: string;
  kind: TaskUsageBlockKind;
  text?: string; // undefined when evicted/skipped due to memory budget; resolved on demand via re-parse
  chars: number;
}

const INLINE_BASE64_MEDIA_RE = /data:(image|audio|video)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{100,}/gi;
const ESTIMATED_TOKENS_PER_MEDIA = 1_200;

// Strips inline base64 media payloads (e.g. Codex view_image data:image/png;base64,...) before text token estimation
// so a single PNG is not miscounted as 300K+ text tokens.
export function estimatePayloadWithMedia(text: string): { tokens: number; mediaCount: number; mediaBytes: number } {
  if (!text) return { tokens: 0, mediaCount: 0, mediaBytes: 0 };
  if (!text.includes(';base64,')) {
    return { tokens: estimateTokens(text), mediaCount: 0, mediaBytes: 0 };
  }
  let mediaCount = 0;
  let mediaBytes = 0;
  const stripped = text.replace(INLINE_BASE64_MEDIA_RE, (match) => {
    mediaCount++;
    const comma = match.indexOf(',');
    const b64Len = comma >= 0 ? match.length - comma - 1 : match.length;
    mediaBytes += Math.round((b64Len * 3) / 4);
    return '[inline-media]';
  });
  if (mediaCount === 0) {
    return { tokens: estimateTokens(text), mediaCount: 0, mediaBytes: 0 };
  }
  const textTokens = stripped.trim() ? estimateTokens(stripped) : 0;
  return { tokens: textTokens + mediaCount * ESTIMATED_TOKENS_PER_MEDIA, mediaCount, mediaBytes };
}

// Content-addressed vault with a strict in-memory byte cap (MAX_VAULT_MEMORY_CHARS).
// Overflow blocks keep only metadata + deterministic SHA-256 ref and are streamed on demand when requested.
class ContentVault {
  private seq = 0;
  private cachedChars = 0;
  readonly items = new Map<string, ContentStoreItem>();
  private readonly targetRef?: string;
  capturedTarget: ContentStoreItem | null = null;

  constructor(targetRef?: string) {
    this.targetRef = targetRef;
  }

  commit(draft: DraftBlock): TaskUsageContentBlock {
    const raw = draft.text ?? '';
    const chars = raw.length;
    let est = draft.estimatedTokens;
    let meta = draft.meta;
    if (est === undefined) {
      const pm = estimatePayloadWithMedia(raw);
      est = pm.tokens;
      if (pm.mediaCount > 0) {
        const kb = Math.max(1, Math.round(pm.mediaBytes / 1024));
        const mediaNote = `含 ${pm.mediaCount} 个内联媒体 (~${kb} KB，按视觉 token 估算)`;
        meta = meta ? `${meta} · ${mediaNote}` : mediaNote;
      }
    }
    const id = `blk-${this.seq++}`;
    const truncated = chars > INLINE_PREVIEW_MAX;
    const preview = truncated ? raw.slice(0, INLINE_PREVIEW_MAX) : raw;
    let contentRef: string | undefined;
    if (truncated) {
      const hash = crypto
        .createHash('sha256')
        .update(draft.kind)
        .update('\0')
        .update(draft.label)
        .update('\0')
        .update(raw)
        .digest('hex')
        .slice(0, 16);
      contentRef = `c_${hash}`;
      if (this.targetRef && contentRef === this.targetRef) {
        this.capturedTarget = { label: draft.label, kind: draft.kind, text: raw, chars };
      } else if (!this.targetRef && !this.items.has(contentRef)) {
        if (this.cachedChars + chars <= MAX_VAULT_MEMORY_CHARS) {
          this.items.set(contentRef, { label: draft.label, kind: draft.kind, text: raw, chars });
          this.cachedChars += chars;
        } else {
          // Keep ref registered as valid for this task without retaining large text on the heap.
          this.items.set(contentRef, { label: draft.label, kind: draft.kind, chars });
        }
      }
    }
    return {
      id,
      kind: draft.kind,
      label: draft.label,
      ...(draft.toolName ? { toolName: draft.toolName } : {}),
      ...(draft.toolCallId ? { toolCallId: draft.toolCallId } : {}),
      ...(draft.status ? { status: draft.status } : {}),
      chars,
      estimatedTokens: est,
      preview,
      truncated,
      ...(contentRef ? { contentRef } : {}),
      ...(meta ? { meta } : {}),
    };
  }
}

type OwnerEntry = UsageTaskSnapshot['fileOwners'][string][number];

function pickOwner(owners: OwnerEntry[], t: number): OwnerEntry | null {
  let best: OwnerEntry | null = null;
  for (const s of owners) {
    if (t >= s.start && t <= s.end && (!best || s.start > best.start)) best = s;
  }
  return best;
}

function modelAt(models: [number, string][], t: number): string {
  let m = '';
  for (const [at, name] of models) {
    if (at <= t + END_SLACK || !m) m = name;
  }
  return m;
}

// Stream-read lines from a JSONL file in 4MB chunks without any file-size truncation cap.
function forEachFileLine(filePath: string, onLine: (line: string, index: number) => void): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return false;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return true;
    const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_READ_BYTES, size));
    let pos = 0;
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let lineIndex = 0;

    while (pos < size) {
      const toRead = Math.min(chunkBuf.length, size - pos);
      const n = fs.readSync(fd, chunkBuf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;
      const view = carry.length > 0 ? Buffer.concat([carry, chunkBuf.subarray(0, n)]) : chunkBuf.subarray(0, n);
      let start = 0;
      while (start < view.length) {
        const nl = view.indexOf(0x0a, start);
        if (nl < 0) break;
        const lineEnd = nl > start && view[nl - 1] === 0x0d ? nl - 1 : nl;
        if (lineEnd > start) {
          onLine(view.subarray(start, lineEnd).toString('utf8'), lineIndex++);
        }
        start = nl + 1;
      }
      carry = start < view.length ? Buffer.from(view.subarray(start)) : Buffer.alloc(0);
    }
    if (carry.length > 0) {
      const text = carry.toString('utf8').trim();
      if (text) onLine(text, lineIndex++);
    }
    return true;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function readHeadLines(filePath: string, maxLines = 30, maxBytes = 256 * 1024): string[] | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, n).toString('utf8').split('\n').filter(l => l.trim().length > 0).slice(0, maxLines);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function shouldSkipClaudeRawLine(line: string): boolean {
  return (
    line.includes('"type":"api-request-blob"')
    || line.includes('"type":"api-request"')
    || line.includes('"type":"file-history-snapshot"')
    || line.includes('"type":"file-history-delta"')
    || line.includes('"type":"last-prompt"')
    || line.includes('"type":"atis-latch"')
    || line.includes('"type":"session-owner"')
    || line.includes('"type":"permission-mode"')
    || line.includes('"type":"tools-used"')
  );
}

interface ParsedTrackResult {
  track: TaskUsageTrack;
  steps: TaskUsageStep[];
  systemAsset: TaskUsageSystemAsset | null;
  systemToolsTokens: number;
  systemToolsAccuracy: TokenEstimateAccuracy;
  developerTokens: number;
  userPromptTokens: number;
  toolResultTokens: number;
  explicitOutputAccuracyAllExact: boolean;
}

function splitOutputTokens(
  counts: UsageCounts,
  thinkingChars: number,
  thinkingEst: number,
  toolCallEst: number,
  assistantEst: number,
): {
  reasoningTokens: number;
  reasoningAccuracy: TokenEstimateAccuracy;
  toolCallTokens: number;
  assistantTextTokens: number;
} {
  const out = counts.output;
  if (counts.reasoning > 0) {
    const r = Math.min(counts.reasoning, out || counts.reasoning);
    const rem = Math.max(0, out - r);
    const nonReasSum = toolCallEst + assistantEst;
    if (rem === 0 || nonReasSum === 0) {
      return {
        reasoningTokens: r,
        reasoningAccuracy: 'exact',
        toolCallTokens: toolCallEst > 0 ? rem : 0,
        assistantTextTokens: toolCallEst > 0 ? 0 : rem,
      };
    }
    const tc = Math.round((rem * toolCallEst) / nonReasSum);
    return {
      reasoningTokens: r,
      reasoningAccuracy: 'exact',
      toolCallTokens: tc,
      assistantTextTokens: Math.max(0, rem - tc),
    };
  }
  if (out === 0) {
    return {
      reasoningTokens: thinkingEst,
      reasoningAccuracy: thinkingChars > 0 ? 'estimated' : 'exact',
      toolCallTokens: toolCallEst,
      assistantTextTokens: assistantEst,
    };
  }
  const totalEst = thinkingEst + toolCallEst + assistantEst;
  if (totalEst <= 0) {
    return {
      reasoningTokens: 0,
      reasoningAccuracy: 'exact',
      toolCallTokens: 0,
      assistantTextTokens: out,
    };
  }
  const r = thinkingChars > 0 ? Math.round((out * thinkingEst) / totalEst) : 0;
  const tc = toolCallEst > 0 ? Math.round((out * toolCallEst) / totalEst) : 0;
  const at = Math.max(0, out - r - tc);
  return {
    reasoningTokens: r,
    reasoningAccuracy: thinkingChars > 0 ? 'estimated' : 'exact',
    toolCallTokens: tc,
    assistantTextTokens: at,
  };
}

function inferTrigger(inputs: TaskUsageContentBlock[]): { kind: TaskUsageStep['triggerKind']; summary: string } {
  const userBlocks = inputs.filter(b => b.kind === 'user');
  if (userBlocks.length > 0) {
    return { kind: 'user', summary: clipOneLine(userBlocks.at(-1)!.preview, 100) || '用户输入' };
  }
  const toolBlocks = inputs.filter(b => b.kind === 'tool_result');
  if (toolBlocks.length > 0) {
    const names = [...new Set(toolBlocks.map(b => b.toolName || 'tool'))];
    const errCount = toolBlocks.filter(b => b.status === 'error').length;
    const prefix = toolBlocks.length === 1
      ? `${names[0]} 返回`
      : `${toolBlocks.length} 个工具返回（${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}）`;
    return {
      kind: 'tool_result',
      summary: errCount > 0 ? `${prefix} · ${errCount} 项失败` : prefix,
    };
  }
  const sysBlocks = inputs.filter(b => b.kind === 'developer' || b.kind === 'system_notice' || b.kind === 'attachment');
  if (sysBlocks.length > 0) {
    return { kind: 'system', summary: clipOneLine(sysBlocks[0].label + ': ' + sysBlocks[0].preview, 100) };
  }
  return { kind: 'continuation', summary: '继续执行 / 上下文续接' };
}

function summarizeAssistantStep(outputs: TaskUsageContentBlock[]): { thinkingSummary?: string; assistantSummary?: string } {
  const th = outputs.find(b => b.kind === 'thinking');
  const as = outputs.find(b => b.kind === 'assistant');
  return {
    ...(th ? { thinkingSummary: clipOneLine(th.preview, 100) } : {}),
    ...(as ? { assistantSummary: clipOneLine(as.preview, 120) } : {}),
  };
}

function detectFormat(lines: string[], agent: AgentKind): 'claude' | 'codex' | 'agy' | 'pi' {
  if (agent === 'claude' || agent === 'codex' || agent === 'agy' || agent === 'pi') return agent;
  for (let i = 0; i < Math.min(lines.length, 30); i++) {
    try {
      const v = JSON.parse(lines[i]);
      if (!isObj(v)) continue;
      if (v.type === 'PLANNER_RESPONSE' || v.type === 'USER_INPUT' || v.type === 'GENERIC') return 'agy';
      if (v.type === 'token_usage_record' || v.type === 'turn_context' || v.type === 'session_meta' || v.type === 'response_item') return 'codex';
      if (v.type === 'session' || v.type === 'model_change' || v.type === 'thinking_level_change') return 'pi';
      if (v.type === 'assistant' || v.type === 'api-request-shape') return 'claude';
    } catch { /* keep sniffing */ }
  }
  return 'claude';
}

function parseAgyUserParts(raw: string): { userText: string; metaText: string } {
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  if (!reqMatch) {
    const cleaned = cleanAgyUserInput(raw);
    const meta = cleaned.length < raw.length * 0.85 ? raw.replace(cleaned, '').trim() : '';
    return { userText: cleaned, metaText: meta };
  }
  const userText = reqMatch[1].trim();
  const metaText = raw.replace(reqMatch[0], '').trim();
  return { userText, metaText };
}

function extractSubagentLabelFromPrompt(text: string, fallback: string): string {
  const clean = text
    .replace(/The following is a\s*<SYSTEM_MESSAGE>[^\n]*\n?/gi, '')
    .replace(/It is provided by the system as important information to pay attention to\.?\s*/gi, '')
    .replace(/<\/?SYSTEM_MESSAGE>/gi, '')
    .replace(/^\[Message\][^\n]*?\bcontent=/im, '')
    .replace(/^You have just started\.[^\n]*\n?/im, '')
    .replace(/^sender=[0-9a-f-]+\s*/im, '')
    .replace(/^content=/im, '')
    .trim();
  const lines = clean.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).filter(Boolean);
  const meaningful = lines.find(l => !/^(\[Message\]|timestamp=|priority=|sender=)/i.test(l)) ?? '';
  if (!meaningful) return fallback;
  return clipOneLine(meaningful, 36);
}

function agyConvIdOfPath(filePath: string): string {
  return path.basename(path.dirname(path.dirname(path.dirname(filePath))));
}

function detectAgySubagent(
  filePath: string,
  headLines: string[],
  primaryFile?: string,
  peerConvIds?: ReadonlySet<string>,
): { isSubagent: boolean; roleHint: string } {
  const selfConv = agyConvIdOfPath(filePath).toLowerCase();
  const isNotPrimary = Boolean(primaryFile && path.resolve(primaryFile).toLowerCase() !== path.resolve(filePath).toLowerCase());
  let firstType = '';
  let sawPlannerResponse = false;
  for (let i = 0; i < Math.min(headLines.length, 25); i++) {
    let obj: unknown;
    try { obj = JSON.parse(headLines[i]); } catch { continue; }
    if (!isObj(obj)) continue;
    const type = str(obj.type);
    if (i === 0) firstType = type;
    if (type === 'PLANNER_RESPONSE') {
      sawPlannerResponse = true;
      continue;
    }
    if (type === 'SYSTEM_MESSAGE') {
      const content = str(obj.content);
      // Case 1: starts with SYSTEM_MESSAGE (fresh subagent / swarm worker)
      if (i === 0) {
        return { isSubagent: true, roleHint: extractSubagentLabelFromPrompt(content, '') };
      }
      // Case 2: forked swarm worker copies step 0 USER_EXPLICIT from coordinator, followed by a bootstrap
      // SYSTEM_MESSAGE BEFORE emitting any PLANNER_RESPONSE of its own (never misclassify a main session
      // that already issued a PLANNER_RESPONSE and later receives a subagent reply).
      if (firstType === 'USER_INPUT' && !sawPlannerResponse) {
        const sender = AGY_SENDER_RE.exec(content)?.[1]?.toLowerCase() ?? '';
        const isCoordinatorBootstrap =
          /You have just started\./i.test(content)
          || (isNotPrimary && Boolean(sender) && sender !== selfConv && Boolean(peerConvIds?.has(sender)));
        if (isCoordinatorBootstrap) {
          return { isSubagent: true, roleHint: extractSubagentLabelFromPrompt(content, '') };
        }
      }
    }
  }
  return { isSubagent: false, roleHint: '' };
}

function parseFileTrack(opts: {
  filePath: string;
  fileIndex: number;
  sessionId: string;
  agent: AgentKind;
  isSubagentHint: boolean;
  primaryFile?: string;
  peerAgyConvIds?: ReadonlySet<string>;
  taskId: string;
  owners: OwnerEntry[];
  from: number | null;
  to: number | null;
  vault: ContentVault;
}): ParsedTrackResult | null {
  const { filePath, fileIndex, sessionId, agent, isSubagentHint, primaryFile, peerAgyConvIds, taskId, owners, from, to, vault } = opts;
  const trackId = `trk-${fileIndex}`;
  const fileName = path.basename(filePath);
  const headLines = readHeadLines(filePath);
  if (headLines === null) {
    return {
      track: {
        id: trackId,
        sessionId,
        agent,
        kind: isSubagentHint ? 'subagent' : 'main',
        label: isSubagentHint ? `子代理 · ${fileName}` : `${AGENT_LABEL[agent] ?? agent} · 文件缺失`,
        models: [],
        startedAt: null,
        endedAt: null,
        counts: zero(),
        stepCount: 0,
        peakContextTokens: 0,
        contextWindowSize: inferContextWindowSize('', agent),
        anomalyCount: 0,
        fileMissing: true,
        fileName,
      },
      steps: [],
      systemAsset: null,
      systemToolsTokens: 0,
      systemToolsAccuracy: 'estimated',
      developerTokens: 0,
      userPromptTokens: 0,
      toolResultTokens: 0,
      explicitOutputAccuracyAllExact: true,
    };
  }

  const format = detectFormat(headLines, agent);

  let isSubagent = isSubagentHint;
  let subagentRoleHint = '';
  if (format === 'agy' && headLines.length > 0) {
    const det = detectAgySubagent(filePath, headLines, primaryFile, peerAgyConvIds);
    if (det.isSubagent) {
      isSubagent = true;
      subagentRoleHint = det.roleHint;
    }
  }
  if (format === 'codex') {
    const cxMeta = readCodexRolloutMeta(filePath);
    if (cxMeta?.isSubagent) {
      isSubagent = true;
      if (cxMeta.roleHint) subagentRoleHint = cxMeta.roleHint;
    }
  }
  if (format === 'claude' && isSubagent && headLines.length > 0) {
    for (let i = 0; i < Math.min(headLines.length, 15); i++) {
      try {
        const v = JSON.parse(headLines[i]);
        if (isObj(v) && v.type === 'user' && isObj(v.message)) {
          const txt = extractTextFromContent(v.message.content).trim();
          if (txt && v.isCompactSummary !== true && !CLAUDE_COMPACT_SUMMARY_RE.test(txt) && !SKIP_CLAUDE_USER_PREFIX.some(p => txt.startsWith(p))) {
            subagentRoleHint = extractSubagentLabelFromPrompt(txt, '');
            break;
          }
        }
      } catch { /* ignore */ }
    }
  }

  const convShort = format === 'agy'
    ? agyConvIdOfPath(filePath).slice(0, 8)
    : fileName.replace(/\.jsonl$/i, '').slice(0, 12);
  const trackLabel = isSubagent
    ? `子代理 · ${subagentRoleHint || convShort}`
    : `主会话 · ${AGENT_LABEL[agent] ?? agent}`;

  const steps: TaskUsageStep[] = [];
  const modelsSet = new Set<string>();
  const totalCounts = zero();
  let trackCtxWin = inferContextWindowSize('', agent);
  let peakContext = 0;
  let startedAt: number | null = null;
  let endedAt: number | null = null;

  // Draft system blocks (committed to vault ONLY if this track owns at least one step for taskId)
  const sysDrafts: DraftBlock[] = [];
  const toolSchemas: TaskUsageToolSchemaEntry[] = [];
  let systemChars = 0;
  let systemTokens = 0;
  let toolsChars = 0;
  let toolsTokens = 0;
  let developerChars = 0;
  let developerTokens = 0;
  let userPromptTokens = 0;
  let toolResultTokens = 0;
  let hasExplicitSystem = false;
  let hasExplicitTools = false;
  let sawOwnedStep = false;
  let inferredSystemTokens = 0;
  let allReasoningExact = true;

  // Ownership check helpers (prevent shared-transcript cross-task leaks for both user inputs and system assets)
  const isSharedAcrossTasks = owners.some(o => o.taskId !== taskId);
  const isOwnedAt = (at: number): boolean => {
    if (!Number.isFinite(at)) return !isSharedAcrossTasks;
    const own = pickOwner(owners, at);
    return Boolean(own && own.taskId === taskId);
  };
  const isSystemOwnedAt = (at: number): boolean =>
    Number.isFinite(at) ? isOwnedAt(at) : !isSharedAcrossTasks;

  let pendingInputs: DraftBlock[] = [];
  let lastPromptAt: number | null = null;

  const commitStep = (params: {
    at: number;
    model: string;
    counts: UsageCounts;
    inputs: DraftBlock[];
    outputs: DraftBlock[];
    toolRefs: TaskUsageStepToolRef[];
    thinkingChars: number;
    thinkingEst: number;
    toolCallEst: number;
    assistantEst: number;
    contextWindowSize?: number;
    durationMs?: number | null;
    stopReason?: string;
    coarseTime?: boolean;
  }): TaskUsageStep | null => {
    const { at, counts, toolRefs } = params;
    const own = pickOwner(owners, at);
    if (!own || own.taskId !== taskId) {
      lastPromptAt = at;
      return null;
    }

    const model = params.model || modelAt(own.models, at) || '';
    const contextTokens = counts.input + counts.cacheRead + counts.cacheWrite;
    const baseCw = params.contextWindowSize || inferContextWindowSize(model, agent);
    const cw = adaptContextWindow(baseCw, contextTokens, agent);
    if (cw > trackCtxWin) trackCtxWin = cw;

    const prevStep = steps.at(-1);
    const deltaContextTokens = prevStep ? contextTokens - prevStep.contextTokens : null;

    if (!sawOwnedStep) {
      sawOwnedStep = true;
      if (format === 'agy' && !hasExplicitSystem && contextTokens > 0) {
        const firstInputEst = params.inputs.reduce((s, b) => s + (b.estimatedTokens ?? estimateTokens(b.text)), 0);
        const inferred = Math.max(0, contextTokens - firstInputEst);
        if (inferred > 0) inferredSystemTokens = inferred;
      }
    }

    const inRange = (from === null || at >= from) && (to === null || at < to);
    if (!inRange) {
      lastPromptAt = at;
      return null;
    }

    let durationMs: number | null = params.durationMs ?? null;
    if (durationMs === null && lastPromptAt !== null && Number.isFinite(at)) {
      const rawDt = at - lastPromptAt;
      if (params.coarseTime) {
        if (rawDt >= 0 && rawDt <= MAX_STEP_DURATION_MS) durationMs = Math.max(rawDt, 1000);
      } else if (rawDt >= 50 && rawDt <= MAX_STEP_DURATION_MS) {
        durationMs = rawDt;
      }
    }
    lastPromptAt = at;

    // Commit input & output blocks to ContentVault ONLY after ownership & time-range checks pass
    const committedInputs = params.inputs.map(d => vault.commit(d));
    const committedOutputs = params.outputs.map(d => vault.commit(d));

    const split = splitOutputTokens(counts, params.thinkingChars, params.thinkingEst, params.toolCallEst, params.assistantEst);
    if (split.reasoningTokens > 0 && split.reasoningAccuracy !== 'exact') allReasoningExact = false;

    const trigger = inferTrigger(committedInputs);
    const { thinkingSummary, assistantSummary } = summarizeAssistantStep(committedOutputs);
    const trackSeq = steps.length + 1;
    const step: TaskUsageStep = {
      id: `${trackId}-s${trackSeq}`,
      seq: 0,
      trackSeq,
      trackId,
      trackKind: isSubagent ? 'subagent' : 'main',
      trackLabel,
      sessionId: own.id,
      agent,
      model,
      at,
      durationMs,
      counts: { ...counts },
      contextTokens,
      deltaContextTokens,
      contextWindowSize: cw,
      cacheHitRate: usageCacheHitRate(counts),
      reasoningTokens: split.reasoningTokens,
      reasoningAccuracy: split.reasoningAccuracy,
      toolCallTokens: split.toolCallTokens,
      assistantTextTokens: split.assistantTextTokens,
      triggerKind: trigger.kind,
      triggerSummary: trigger.summary,
      ...(thinkingSummary ? { thinkingSummary } : {}),
      ...(assistantSummary ? { assistantSummary } : {}),
      tools: toolRefs,
      inputs: committedInputs,
      outputs: committedOutputs,
      anomalyIds: [],
      ...(params.stopReason ? { stopReason: params.stopReason } : {}),
    };

    for (const inp of committedInputs) {
      if (inp.kind === 'user') userPromptTokens += inp.estimatedTokens;
      else if (inp.kind === 'tool_result') toolResultTokens += inp.estimatedTokens;
      else if (inp.kind === 'developer' || inp.kind === 'attachment' || inp.kind === 'system_notice') {
        developerTokens += inp.estimatedTokens;
        developerChars += inp.chars;
      }
    }

    steps.push(step);
    addCounts(totalCounts, counts);
    if (model) modelsSet.add(model);
    if (contextTokens > peakContext) peakContext = contextTokens;
    startedAt = startedAt === null ? at : Math.min(startedAt, at);
    endedAt = endedAt === null ? at : Math.max(endedAt, at);
    return step;
  };

  if (format === 'claude') {
    // Accumulate by message.id across the whole file so interleaved A -> B -> A blocks merge losslessly.
    interface ClaudeMsgAcc {
      id: string;
      at: number;
      promptAt: number | null;
      model: string;
      counts: UsageCounts;
      stopReason?: string;
      thinkingDurationMs?: number;
      inputs: DraftBlock[];
      thinkingParts: string[];
      textParts: string[];
      toolCalls: Array<{ id: string; name: string; input: unknown }>;
    }
    const msgMap = new Map<string, ClaudeMsgAcc>();
    const msgOrder: string[] = [];
    const seenShapeHashes = new Set<string>();
    let anonSeq = 0;

    forEachFileLine(filePath, (line) => {
      if (shouldSkipClaudeRawLine(line)) return;
      let v: unknown;
      try { v = JSON.parse(line); } catch { return; }
      if (!isObj(v)) return;
      const type = str(v.type);
      const lineAt = parseMs(v.timestamp);

      if (type === 'api-request-shape' && isObj(v.shape)) {
        if (!isSystemOwnedAt(lineAt)) return;
        const hash = str(v.shapeHash) || String(seenShapeHashes.size);
        if (seenShapeHashes.has(hash)) return;
        seenShapeHashes.add(hash);
        const shape = v.shape;
        if (Array.isArray(shape.system)) {
          hasExplicitSystem = true;
          const sysTexts: string[] = [];
          for (const item of shape.system) {
            if (typeof item === 'string') sysTexts.push(item);
            else if (isObj(item) && typeof item.text === 'string') sysTexts.push(item.text);
          }
          const fullSys = sysTexts.join('\n\n---\n\n');
          if (fullSys && fullSys.length > systemChars) {
            const est = estimateTokens(fullSys);
            systemChars = fullSys.length;
            systemTokens = est;
            const existingIdx = sysDrafts.findIndex(b => b.kind === 'system');
            const blk: DraftBlock = { kind: 'system', label: `系统提示词（${sysTexts.length} 段）`, text: fullSys, estimatedTokens: est };
            if (existingIdx >= 0) sysDrafts[existingIdx] = blk;
            else sysDrafts.push(blk);
          }
        } else if (typeof shape.system === 'string' && shape.system.trim() && shape.system.length > systemChars) {
          hasExplicitSystem = true;
          const est = estimateTokens(shape.system);
          systemChars = shape.system.length;
          systemTokens = est;
          const existingIdx = sysDrafts.findIndex(b => b.kind === 'system');
          const blk: DraftBlock = { kind: 'system', label: '系统提示词', text: shape.system, estimatedTokens: est };
          if (existingIdx >= 0) sysDrafts[existingIdx] = blk;
          else sysDrafts.push(blk);
        }
        if (Array.isArray(shape.tools) && shape.tools.length > 0) {
          hasExplicitTools = true;
          const rawToolsJson = JSON.stringify(shape.tools, null, 2);
          if (rawToolsJson.length > toolsChars) {
            const estAll = estimateTokens(rawToolsJson);
            toolsChars = rawToolsJson.length;
            toolsTokens = estAll;
            toolSchemas.length = 0;
            for (const tool of shape.tools) {
              if (!isObj(tool)) continue;
              const nm = str(tool.name) || 'tool';
              const ser = JSON.stringify(tool);
              toolSchemas.push({
                name: nm,
                chars: ser.length,
                estimatedTokens: estimateTokens(ser),
                ...(str(tool.description) ? { description: clipOneLine(str(tool.description), 120) } : {}),
              });
            }
            toolSchemas.sort((a, b) => b.estimatedTokens - a.estimatedTokens);
            const existingIdx = sysDrafts.findIndex(b => b.kind === 'tool_schema');
            const blk: DraftBlock = {
              kind: 'tool_schema',
              label: `工具定义 Schema（${shape.tools.length} 个工具）`,
              text: rawToolsJson,
              estimatedTokens: estAll,
              meta: `${shape.tools.length} tools`,
            };
            if (existingIdx >= 0) sysDrafts[existingIdx] = blk;
            else sysDrafts.push(blk);
          }
        }
        return;
      }

      if (type === 'attachment' && v.renderedRole === 'system' && Array.isArray(v.rendered)) {
        if (Number.isFinite(lineAt) && !isOwnedAt(lineAt)) return;
        const txt = v.rendered.filter(isObj).map(x => extractTextFromContent(x.content)).filter(Boolean).join('\n').trim();
        if (txt) {
          const attObj = isObj(v.attachment) ? v.attachment : {};
          const attLabel = str(attObj.hookEvent) || str(attObj.type) || '系统附件';
          pendingInputs.push({ kind: 'attachment', label: `系统注入 · ${attLabel}`, text: txt });
        }
        return;
      }

      if (type === 'user') {
        if (Number.isFinite(lineAt) && !isOwnedAt(lineAt)) {
          pendingInputs = [];
          return;
        }
        if (Number.isFinite(lineAt)) lastPromptAt = lineAt;
        const msg = isObj(v.message) ? v.message : {};
        const content = msg.content;
        if (typeof content === 'string') {
          const trimmed = content.trim();
          if (trimmed) {
            const isCompact = v.isCompactSummary === true || CLAUDE_COMPACT_SUMMARY_RE.test(trimmed);
            const isSys = isCompact || v.isMeta === true || SKIP_CLAUDE_USER_PREFIX.some(p => trimmed.startsWith(p));
            pendingInputs.push({
              kind: isSys ? 'system_notice' : 'user',
              label: isCompact ? '上下文压缩摘要' : isSys ? '系统/命令上下文注入' : '用户输入',
              text: trimmed,
            });
          }
        } else if (Array.isArray(content)) {
          const userTexts: string[] = [];
          for (const b of content) {
            if (!isObj(b)) continue;
            if (b.type === 'tool_result') {
              const resText = extractTextFromContent(b.content);
              const isErr = b.is_error === true;
              pendingInputs.push({
                kind: 'tool_result',
                label: `tool 返回${isErr ? '（错误）' : ''}`,
                toolCallId: str(b.tool_use_id) || undefined,
                status: isErr ? 'error' : 'ok',
                text: resText,
              });
            } else if (b.type === 'text') {
              const t = str(b.text).trim();
              if (!t) continue;
              const isCompact = v.isCompactSummary === true || CLAUDE_COMPACT_SUMMARY_RE.test(t);
              if (isCompact || v.isMeta === true || SKIP_CLAUDE_USER_PREFIX.some(p => t.startsWith(p))) {
                pendingInputs.push({ kind: 'system_notice', label: isCompact ? '上下文压缩摘要' : '系统/Hook 上下文注入', text: t });
              } else {
                userTexts.push(t);
              }
            } else if (b.type === 'image') {
              userTexts.push('[图片附件]');
            }
          }
          if (userTexts.length > 0) {
            pendingInputs.push({ kind: 'user', label: '用户输入', text: userTexts.join('\n\n') });
          }
        }
        return;
      }

      if (type === 'assistant' && isObj(v.message) && isObj(v.message.usage)) {
        const m = v.message;
        const model = str(m.model);
        if (model === '<synthetic>') return;
        const at = lineAt;
        if (!isOwnedAt(at)) {
          pendingInputs = [];
          return;
        }
        const mid = str(m.id) || `anon-${anonSeq++}`;
        const u = m.usage as Obj;
        const details = isObj(u.output_tokens_details) ? u.output_tokens_details : {};
        const c: UsageCounts = {
          input: num(u.input_tokens),
          cacheWrite: num(u.cache_creation_input_tokens),
          cacheRead: num(u.cache_read_input_tokens),
          output: num(u.output_tokens),
          reasoning: num(details.thinking_tokens),
          requests: 1,
        };

        let acc = msgMap.get(mid);
        if (!acc) {
          acc = {
            id: mid,
            at,
            promptAt: lastPromptAt,
            model,
            counts: c,
            stopReason: str(m.stop_reason) || undefined,
            thinkingDurationMs: num(v.thinkingDurationMs) || undefined,
            inputs: pendingInputs,
            thinkingParts: [],
            textParts: [],
            toolCalls: [],
          };
          pendingInputs = [];
          msgMap.set(mid, acc);
          msgOrder.push(mid);
        } else {
          // Merge later/interleaved blocks of the same message id; retain max usage snapshot
          acc.counts.input = Math.max(acc.counts.input, c.input);
          acc.counts.cacheRead = Math.max(acc.counts.cacheRead, c.cacheRead);
          acc.counts.cacheWrite = Math.max(acc.counts.cacheWrite, c.cacheWrite);
          acc.counts.output = Math.max(acc.counts.output, c.output);
          acc.counts.reasoning = Math.max(acc.counts.reasoning, c.reasoning);
          if (str(m.stop_reason)) acc.stopReason = str(m.stop_reason);
          if (num(v.thinkingDurationMs)) acc.thinkingDurationMs = Math.max(acc.thinkingDurationMs ?? 0, num(v.thinkingDurationMs));
          if (Number.isFinite(at) && (!Number.isFinite(acc.at) || at < acc.at)) acc.at = at;
        }

        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (!isObj(b)) continue;
            if (b.type === 'thinking' && str(b.thinking).trim()) {
              acc.thinkingParts.push(str(b.thinking).trim());
            } else if (b.type === 'text' && str(b.text).trim()) {
              acc.textParts.push(str(b.text).trim());
            } else if (b.type === 'tool_use') {
              acc.toolCalls.push({
                id: str(b.id) || `tu-${acc.toolCalls.length}`,
                name: str(b.name) || 'tool',
                input: b.input,
              });
            }
          }
        }
      }
    });

    // Commit accumulated Claude messages in chronological order
    lastPromptAt = null;
    for (const mid of msgOrder) {
      const m = msgMap.get(mid)!;
      if (!Number.isFinite(m.at) || usageTotal(m.counts) === 0) continue;
      const outputs: DraftBlock[] = [];
      const toolRefs: TaskUsageStepToolRef[] = [];
      let thinkingChars = 0;
      let thinkingEst = 0;
      let toolCallEst = 0;
      let assistantEst = 0;

      const th = m.thinkingParts.join('\n\n').trim();
      if (th) {
        thinkingChars = th.length;
        thinkingEst = estimateTokens(th);
        outputs.push({
          kind: 'thinking',
          label: '模型推理 (Thinking)',
          text: th,
          estimatedTokens: thinkingEst,
          meta: m.thinkingDurationMs ? `思考 ${Math.round(m.thinkingDurationMs / 100) / 10}s` : undefined,
        });
      }
      for (const tc of m.toolCalls) {
        const argText = stringifyCompact(tc.input ?? {});
        const est = estimateTokens(`${tc.name}\n${argText}`);
        toolCallEst += est;
        const parsed = summarizeToolCall(tc.name, tc.input);
        outputs.push({
          kind: 'tool_call',
          label: `调用工具 · ${tc.name}`,
          toolName: tc.name,
          toolCallId: tc.id,
          text: argText,
          estimatedTokens: est,
          meta: parsed.summary,
        });
        toolRefs.push({
          id: tc.id,
          name: tc.name,
          summary: parsed.summary,
          status: 'pending',
          argChars: argText.length,
          argTokens: est,
          resultChars: 0,
          resultTokens: 0,
          amplifiedTokens: 0,
        });
      }
      const txt = m.textParts.join('\n\n').trim();
      if (txt) {
        assistantEst = estimateTokens(txt);
        outputs.push({
          kind: 'assistant',
          label: '助手输出',
          text: txt,
          estimatedTokens: assistantEst,
        });
      }

      if (m.promptAt !== null) lastPromptAt = m.promptAt;
      commitStep({
        at: m.at,
        model: m.model,
        counts: m.counts,
        inputs: m.inputs,
        outputs,
        toolRefs,
        thinkingChars,
        thinkingEst,
        toolCallEst,
        assistantEst,
        stopReason: m.stopReason,
      });
    }
  } else if (format === 'codex') {
    const fileState: { offset: number; model?: string; records?: boolean; lastTotal?: number } = { offset: 0 };
    const seenRespIds = new Set<string>();
    const usageSig = (c: UsageCounts) => `${c.input}|${c.cacheRead}|${c.cacheWrite}|${c.output}`;
    let lastCodexUsage: { kind: 'record' | 'count'; sig: string; at: number } | null = null;
    let curThinking: string[] = [];
    let curTexts: string[] = [];
    let curToolCalls: Array<{ id: string; name: string; input: unknown; rawText: string }> = [];
    let sawFirstTurn = false;

    forEachFileLine(filePath, (line) => {
      let v: unknown;
      try { v = JSON.parse(line); } catch { return; }
      if (!isObj(v)) return;
      const p = isObj(v.payload) ? v.payload : null;
      const type = str(v.type);
      const at = parseMs(v.timestamp);

      if (type === 'session_meta' && p) {
        const cw = num(p.context_window);
        if (cw > trackCtxWin) trackCtxWin = cw;
        if (!isSystemOwnedAt(at)) return;
        const baseText = isObj(p.base_instructions) ? str(p.base_instructions.text) : str(p.base_instructions);
        if (baseText.trim()) {
          hasExplicitSystem = true;
          const est = estimateTokens(baseText);
          systemChars += baseText.length;
          systemTokens += est;
          sysDrafts.push({ kind: 'system', label: '基础系统提示词 (base_instructions)', text: baseText, estimatedTokens: est });
        }
        return;
      }

      if (type === 'turn_context' && p) {
        if (str(p.model)) fileState.model = str(p.model);
        if (!isSystemOwnedAt(at)) return;
        const ui = str(p.user_instructions);
        if (ui.trim() && !sawFirstTurn) {
          const est = estimateTokens(ui);
          developerChars += ui.length;
          developerTokens += est;
          sysDrafts.push({ kind: 'developer', label: '用户指令配置 (user_instructions)', text: ui, estimatedTokens: est });
        }
        return;
      }

      if (type === 'event_msg' && p && (p.type === 'user_message' || p.type === 'task_started')) {
        if (Number.isFinite(at) && isOwnedAt(at)) lastPromptAt = at;
        return;
      }

      if (type === 'response_item' && p) {
        const pt = str(p.type);
        const owned = isOwnedAt(at);
        if (pt === 'message') {
          const role = str(p.role);
          const text = extractTextFromContent(p.content).trim();
          if (!text) return;
          if (role === 'developer' || role === 'system') {
            if (!isSystemOwnedAt(at)) return;
            if (!sawFirstTurn) {
              const est = estimateTokens(text);
              developerChars += text.length;
              developerTokens += est;
              sysDrafts.push({ kind: 'developer', label: '开发者/环境指令 (developer)', text, estimatedTokens: est });
            } else if (owned) {
              pendingInputs.push({ kind: 'developer', label: '开发者指令注入', text });
            }
          } else if (role === 'user') {
            const isInjected = text.startsWith('# AGENTS.md instructions') || text.startsWith('<environment_context>') || text.startsWith('<permissions');
            if (isInjected && !sawFirstTurn) {
              if (!isSystemOwnedAt(at)) return;
              const est = estimateTokens(text);
              developerChars += text.length;
              developerTokens += est;
              sysDrafts.push({
                kind: 'developer',
                label: text.startsWith('# AGENTS.md') ? 'AGENTS.md 规则注入' : '环境上下文注入',
                text,
                estimatedTokens: est,
              });
            } else if (owned) {
              if (Number.isFinite(at)) lastPromptAt = at;
              pendingInputs.push({
                kind: isInjected ? 'developer' : 'user',
                label: isInjected ? '上下文规则注入' : '用户输入',
                text,
              });
            } else {
              pendingInputs = [];
            }
          } else if (role === 'assistant') {
            if (owned) curTexts.push(text);
          }
          return;
        }
        if (pt === 'reasoning') {
          if (!owned) return;
          const summary = Array.isArray(p.summary)
            ? p.summary.filter(isObj).map(x => str(x.text)).filter(Boolean).join('\n')
            : str(p.summary);
          if (summary.trim()) curThinking.push(summary.trim());
          return;
        }
        if (pt === 'function_call' || pt === 'custom_tool_call' || pt === 'tool_search_call') {
          if (!owned) return;
          const nm = str(p.name) || (pt === 'tool_search_call' ? 'tool_search' : 'tool');
          const rawArg = typeof p.arguments === 'string' ? p.arguments : typeof p.input === 'string' ? p.input : stringifyCompact(p.arguments ?? p.input ?? {});
          let parsedArg: unknown = rawArg;
          if (typeof rawArg === 'string') {
            try { parsedArg = JSON.parse(rawArg); } catch { /* keep string */ }
          }
          curToolCalls.push({
            id: str(p.call_id) || `cx-${steps.length}-${curToolCalls.length}`,
            name: nm,
            input: parsedArg,
            rawText: typeof parsedArg === 'string' ? parsedArg : stringifyCompact(parsedArg),
          });
          return;
        }
        if (pt === 'function_call_output' || pt === 'custom_tool_call_output' || pt === 'tool_search_output') {
          if (!owned) {
            pendingInputs = [];
            return;
          }
          if (Number.isFinite(at)) lastPromptAt = at;
          const outText = typeof p.output === 'string' ? p.output : stringifyCompact(p.output ?? '');
          const isErr = /"exit_code"\s*:\s*[1-9]|(?:Process exited with code|Exit code:?)\s*[1-9]|^Error:/i.test(outText.slice(0, 400));
          pendingInputs.push({
            kind: 'tool_result',
            label: `tool 返回${isErr ? '（错误）' : ''}`,
            toolCallId: str(p.call_id) || undefined,
            status: isErr ? 'error' : 'ok',
            text: outText,
          });
          return;
        }
      }

      if (type === 'event_msg' && p?.type === 'token_count' && isObj(p.info)) {
        const cw = num(p.info.model_context_window);
        if (cw > trackCtxWin) trackCtxWin = cw;
      }

      if (type === 'token_usage_record' || (type === 'event_msg' && p?.type === 'token_count')) {
        // Parse without permanently locking out legacy token_count events so mixed rollouts work cleanly.
        const prevRecordsFlag = fileState.records;
        fileState.records = false;
        const hit = parseUsageLine(v, fileState, filePath);
        fileState.records = prevRecordsFlag;
        if (!hit || !Number.isFinite(hit.t) || usageTotal(hit.c) === 0) return;
        if (hit.key) {
          if (seenRespIds.has(hit.key)) return;
          seenRespIds.add(hit.key);
        }

        const kind: 'record' | 'count' = type === 'token_usage_record' ? 'record' : 'count';
        const sig = usageSig(hit.c);
        const hasFreshOutput = curThinking.length > 0 || curTexts.length > 0 || curToolCalls.length > 0;
        // Deduplicate paired token_usage_record <-> token_count for the same response in either order.
        if (
          lastCodexUsage
          && lastCodexUsage.kind !== kind
          && !hasFreshOutput
          && Math.abs(hit.t - lastCodexUsage.at) <= CODEX_DUP_WINDOW_MS
          && lastCodexUsage.sig === sig
        ) {
          lastCodexUsage = { kind, sig, at: hit.t };
          return;
        }
        lastCodexUsage = { kind, sig, at: hit.t };
        sawFirstTurn = true;

        const stepInputs = pendingInputs;
        pendingInputs = [];

        const outputs: DraftBlock[] = [];
        const toolRefs: TaskUsageStepToolRef[] = [];
        let thinkingChars = 0;
        let thinkingEst = 0;
        let toolCallEst = 0;
        let assistantEst = 0;

        const th = curThinking.join('\n\n').trim();
        if (th) {
          thinkingChars = th.length;
          thinkingEst = estimateTokens(th);
          outputs.push({ kind: 'thinking', label: '推理摘要 (Reasoning)', text: th, estimatedTokens: thinkingEst });
        } else if (hit.c.reasoning > 0) {
          outputs.push({
            kind: 'thinking',
            label: '隐藏推理 (Reasoning Tokens)',
            text: `模型消耗了 ${hit.c.reasoning.toLocaleString('en-US')} 个推理 Token（Codex 未返回明文思维链摘要）。`,
            estimatedTokens: hit.c.reasoning,
          });
        }

        for (const tc of curToolCalls) {
          const est = estimateTokens(`${tc.name}\n${tc.rawText}`);
          toolCallEst += est;
          const parsed = summarizeToolCall(tc.name, tc.input);
          outputs.push({
            kind: 'tool_call',
            label: `调用工具 · ${tc.name}`,
            toolName: tc.name,
            toolCallId: tc.id,
            text: tc.rawText,
            estimatedTokens: est,
            meta: parsed.summary,
          });
          toolRefs.push({
            id: tc.id,
            name: tc.name,
            summary: parsed.summary,
            status: 'pending',
            argChars: tc.rawText.length,
            argTokens: est,
            resultChars: 0,
            resultTokens: 0,
            amplifiedTokens: 0,
          });
        }

        const txt = curTexts.join('\n\n').trim();
        if (txt) {
          assistantEst = estimateTokens(txt);
          outputs.push({ kind: 'assistant', label: '助手输出', text: txt, estimatedTokens: assistantEst });
        }

        curThinking = [];
        curTexts = [];
        curToolCalls = [];

        commitStep({
          at: hit.t,
          model: hit.model ?? fileState.model ?? '',
          counts: hit.c,
          inputs: stepInputs,
          outputs,
          toolRefs,
          thinkingChars,
          thinkingEst,
          toolCallEst,
          assistantEst,
          contextWindowSize: hit.contextWindowSize ?? trackCtxWin,
        });
      }
    });
  } else if (format === 'agy') {
    // Antigravity (agy) transcript_full.jsonl
    const seenStepKeys = new Set<string>();
    forEachFileLine(filePath, (line) => {
      let v: unknown;
      try { v = JSON.parse(line); } catch { return; }
      if (!isObj(v)) return;
      const type = str(v.type);
      const status = str(v.status).toUpperCase();
      const stepIdx = typeof v.step_index === 'number' ? v.step_index : -1;
      const at = parseMs(v.created_at);
      const owned = isOwnedAt(at);

      if (type === 'USER_INPUT') {
        if (stepIdx >= 0) {
          const k = `u:${stepIdx}`;
          if (seenStepKeys.has(k)) return;
          seenStepKeys.add(k);
        }
        if (!owned) {
          pendingInputs = [];
          return;
        }
        if (Number.isFinite(at)) lastPromptAt = at;
        const raw = str(v.content);
        if (!raw.trim()) return;
        const { userText, metaText } = parseAgyUserParts(raw);
        if (userText) pendingInputs.push({ kind: 'user', label: '用户输入', text: userText });
        if (metaText) pendingInputs.push({ kind: 'system_notice', label: '附加元信息与设置注入', text: metaText });
        return;
      }

      if (type === 'SYSTEM_MESSAGE') {
        if (!owned) {
          pendingInputs = [];
          return;
        }
        if (Number.isFinite(at)) lastPromptAt = at;
        const content = str(v.content).trim();
        if (!content) return;
        pendingInputs.push({
          kind: 'system_notice',
          label: isSubagent && steps.length === 0 ? '子代理任务指令 (SYSTEM_MESSAGE)' : '系统/子代理消息',
          text: content,
        });
        return;
      }

      if (type === 'GENERIC') {
        if (status === 'RUNNING' || status === 'PENDING') return;
        if (stepIdx >= 0) {
          const k = `g:${stepIdx}`;
          if (seenStepKeys.has(k)) return;
          seenStepKeys.add(k);
        }
        if (!owned) {
          pendingInputs = [];
          return;
        }
        if (Number.isFinite(at)) lastPromptAt = at;
        const content = str(v.content);
        const mediaCount = Array.isArray(v.media) ? v.media.length : 0;
        const isErr = status === 'ERROR' || status === 'FAILED';
        const callId = (str(v.tool_call_id) || str(v.call_id)).trim() || undefined;
        const metaParts: string[] = [];
        if (mediaCount > 0) metaParts.push(`含 ${mediaCount} 个媒体/图片`);
        if (Array.isArray(v.truncated_fields) && v.truncated_fields.length > 0) metaParts.push('日志内有截断字段');
        pendingInputs.push({
          kind: 'tool_result',
          label: `tool 返回${isErr ? '（错误）' : ''}`,
          toolCallId: callId,
          status: isErr ? 'error' : 'ok',
          text: content || (mediaCount > 0 ? `[返回 ${mediaCount} 个媒体附件]` : '(空返回)'),
          meta: metaParts.length ? metaParts.join(' · ') : undefined,
        });
        return;
      }

      if (type === 'PLANNER_RESPONSE') {
        if (status === 'RUNNING' || status === 'PENDING') return;
        const inTok = num(v.input_tokens);
        const cacheTok = num(v.cache_read_tokens);
        const outTok = num(v.output_tokens);
        if (!inTok && !outTok) return;
        const dedupe = stepIdx >= 0 ? `p:${stepIdx}` : '';
        if (dedupe && seenStepKeys.has(dedupe)) return;
        if (dedupe) seenStepKeys.add(dedupe);

        const stepInputs = pendingInputs;
        pendingInputs = [];
        if (!owned) return;

        const counts: UsageCounts = {
          input: inTok,
          cacheRead: cacheTok,
          cacheWrite: 0,
          output: outTok,
          reasoning: 0,
          requests: 1,
        };
        const outputs: DraftBlock[] = [];
        const toolRefs: TaskUsageStepToolRef[] = [];
        let thinkingChars = 0;
        let thinkingEst = 0;
        let toolCallEst = 0;
        let assistantEst = 0;

        const th = str(v.thinking).trim();
        if (th) {
          thinkingChars = th.length;
          thinkingEst = estimateTokens(th);
          outputs.push({ kind: 'thinking', label: '模型思考 (Thinking)', text: th, estimatedTokens: thinkingEst });
        }
        const calls = Array.isArray(v.tool_calls) ? v.tool_calls.filter(isObj) : [];
        for (let idx = 0; idx < calls.length; idx++) {
          const c = calls[idx];
          const nm = str(c.name) || 'tool';
          const cid = str(c.id) || `agy-${stepIdx}-${idx}`;
          const argText = stringifyCompact(c.args ?? {});
          const est = estimateTokens(`${nm}\n${argText}`);
          toolCallEst += est;
          const parsed = summarizeToolCall(nm, c.args);
          outputs.push({
            kind: 'tool_call',
            label: `调用工具 · ${nm}`,
            toolName: nm,
            toolCallId: cid,
            text: argText,
            estimatedTokens: est,
            meta: parsed.summary,
          });
          toolRefs.push({
            id: cid,
            name: nm,
            summary: parsed.summary,
            status: 'pending',
            argChars: argText.length,
            argTokens: est,
            resultChars: 0,
            resultTokens: 0,
            amplifiedTokens: 0,
          });
        }
        const ct = str(v.content).trim();
        if (ct) {
          assistantEst = estimateTokens(ct);
          outputs.push({ kind: 'assistant', label: '助手输出', text: ct, estimatedTokens: assistantEst });
        }

        commitStep({
          at,
          model: str(v.model),
          counts,
          inputs: stepInputs,
          outputs,
          toolRefs,
          thinkingChars,
          thinkingEst,
          toolCallEst,
          assistantEst,
          coarseTime: true,
        });
      }
    });
  } else if (format === 'pi') {
    let pendingInputs: DraftBlock[] = [];
    let curModel = '';
    const seenIds = new Set<string>();
    const extractPiText = (content: unknown): string => {
      if (typeof content === 'string') return content.trim();
      if (!Array.isArray(content)) return '';
      return content.filter(isObj).filter(b => b.type === 'text').map(b => str(b.text)).filter(Boolean).join('\n').trim();
    };
    forEachFileLine(filePath, (line) => {
      let v: unknown;
      try { v = JSON.parse(line); } catch { return; }
      if (!isObj(v)) return;
      const type = str(v.type);
      const at = Date.parse(str(v.timestamp));
      if (type === 'model_change' && str(v.modelId)) {
        const prov = str(v.provider);
        curModel = prov ? `${prov}/${str(v.modelId)}` : str(v.modelId);
        return;
      }
      if (type === 'compaction' || type === 'branch_summary') {
        const sum = str(v.summary).trim();
        if (sum) {
          pendingInputs.push({ kind: 'system_notice', label: type === 'compaction' ? '上下文压缩摘要' : '分支摘要', text: sum });
        }
        return;
      }
      if (type !== 'message' || !isObj(v.message)) return;
      const msg = v.message;
      const role = str(msg.role);
      if (role === 'system') {
        if (!hasExplicitSystem && isSystemOwnedAt(at)) {
          hasExplicitSystem = true;
          const parts: string[] = [];
          if (typeof msg.content === 'string' && msg.content.trim()) parts.push(msg.content.trim());
          if (isObj(msg.sections)) {
            for (const [k, val] of Object.entries(msg.sections)) {
              if (typeof val === 'string' && val.trim()) parts.push(`[${k}]\n${val.trim()}`);
            }
          }
          const sysText = parts.join('\n\n').trim();
          if (sysText) {
            const est = estimateTokens(sysText);
            systemChars += sysText.length;
            systemTokens += est;
            sysDrafts.push({ kind: 'system', label: 'Pi 系统提示词与规则', text: sysText, estimatedTokens: est });
          }
          if (Array.isArray(v.toolsAdded) && v.toolsAdded.length > 0) {
            hasExplicitTools = true;
            for (const t of v.toolsAdded) {
              if (!isObj(t)) continue;
              const nm = str(t.name) || 'tool';
              const rawSchema = stringifyCompact(t);
              const tEst = estimateTokens(rawSchema);
              toolsChars += rawSchema.length;
              toolsTokens += tEst;
              toolSchemas.push({ name: nm, chars: rawSchema.length, estimatedTokens: tEst });
            }
          }
        }
        return;
      }
      if (role === 'user') {
        if (Number.isFinite(at)) lastPromptAt = at;
        const text = extractPiText(msg.content);
        if (text) pendingInputs.push({ kind: 'user', label: '用户输入', text });
        return;
      }
      if (role === 'toolResult') {
        if (Number.isFinite(at)) lastPromptAt = at;
        const outText = extractPiText(msg.content) || stringifyCompact(msg.content ?? '');
        const isErr = msg.isError === true;
        const tName = str(msg.toolName) || 'tool';
        pendingInputs.push({
          kind: 'tool_result',
          label: `${tName} 返回${isErr ? '（错误）' : ''}`,
          toolName: tName,
          toolCallId: str(msg.toolCallId) || undefined,
          status: isErr ? 'error' : 'ok',
          text: outText,
        });
        return;
      }
      if (role === 'assistant' && isObj(msg.usage)) {
        const id = str(v.id);
        if (id) {
          if (seenIds.has(id)) return;
          seenIds.add(id);
        }
        const u = msg.usage as Obj;
        const counts: UsageCounts = {
          input: num(u.input),
          cacheRead: num(u.cacheRead),
          cacheWrite: num(u.cacheWrite),
          output: num(u.output),
          reasoning: num(u.reasoning),
          requests: 1,
        };
        if (usageTotal(counts) === 0) return;
        const prov = str(msg.provider);
        const mod = str(msg.model);
        const model = mod ? (prov && !mod.includes('/') ? `${prov}/${mod}` : mod) : curModel;
        const stepInputs = pendingInputs;
        pendingInputs = [];
        const outputs: DraftBlock[] = [];
        const toolRefs: TaskUsageStepToolRef[] = [];
        let thinkingChars = 0;
        let thinkingEst = 0;
        let toolCallEst = 0;
        let assistantEst = 0;
        const content = Array.isArray(msg.content) ? msg.content.filter(isObj) : [];
        let callIdx = 0;
        for (const b of content) {
          if (b.type === 'thinking') {
            const th = str(b.thinking).trim();
            if (th) {
              thinkingChars += th.length;
              const est = estimateTokens(th);
              thinkingEst += est;
              outputs.push({ kind: 'thinking', label: '模型思考 (Thinking)', text: th, estimatedTokens: est });
            }
          } else if (b.type === 'toolCall') {
            const nm = str(b.name) || 'tool';
            const cid = str(b.id) || `pi-${steps.length}-${callIdx++}`;
            const argText = stringifyCompact(b.arguments ?? {});
            const est = estimateTokens(`${nm}\n${argText}`);
            toolCallEst += est;
            const parsed = summarizeToolCall(nm, b.arguments);
            outputs.push({
              kind: 'tool_call',
              label: `调用工具 · ${nm}`,
              toolName: nm,
              toolCallId: cid,
              text: argText,
              estimatedTokens: est,
              meta: parsed.summary,
            });
            toolRefs.push({
              id: cid,
              name: nm,
              summary: parsed.summary,
              status: 'pending',
              argChars: argText.length,
              argTokens: est,
              resultChars: 0,
              resultTokens: 0,
              amplifiedTokens: 0,
            });
          } else if (b.type === 'text') {
            const ct = str(b.text).trim();
            if (ct) {
              const est = estimateTokens(ct);
              assistantEst += est;
              outputs.push({ kind: 'assistant', label: '助手输出', text: ct, estimatedTokens: est });
            }
          }
        }
        const dur = num(msg.durationMs);
        commitStep({
          at: Number.isFinite(at) ? at : num(msg.timestamp),
          model,
          counts,
          inputs: stepInputs,
          outputs,
          toolRefs,
          thinkingChars,
          thinkingEst,
          toolCallEst,
          assistantEst,
          ...(dur > 0 ? { durationMs: dur } : {}),
          ...(str(msg.stopReason) ? { stopReason: str(msg.stopReason) } : {}),
        });
      }
    });
  }

  // Post-pass 1: Link every tool_result block back to its issuing tool call (by id, or FIFO queue for id-less agy GENERIC)
  // and update human-readable tool labels & trigger summaries.
  const toolRefById = new Map<string, TaskUsageStepToolRef>();
  const pendingQueue: TaskUsageStepToolRef[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    let updatedTrigger = false;
    for (const inp of step.inputs) {
      if (inp.kind !== 'tool_result') continue;
      let tr: TaskUsageStepToolRef | undefined;
      if (inp.toolCallId) {
        tr = toolRefById.get(inp.toolCallId);
        if (tr) {
          const qi = pendingQueue.indexOf(tr);
          if (qi >= 0) pendingQueue.splice(qi, 1);
        }
      } else if (pendingQueue.length > 0) {
        tr = pendingQueue.shift();
      }
      if (tr) {
        tr.status = inp.status === 'error' ? 'error' : 'ok';
        tr.resultChars = inp.chars;
        tr.resultTokens = inp.estimatedTokens;
        inp.toolName = tr.name;
        inp.toolCallId = tr.id;
        inp.label = `${tr.name} 返回${inp.status === 'error' ? '（错误）' : ''}`;
        updatedTrigger = true;
      } else if (!inp.toolName) {
        inp.toolName = 'tool';
      }
    }
    if (updatedTrigger) {
      const trig = inferTrigger(step.inputs);
      step.triggerKind = trig.kind;
      step.triggerSummary = trig.summary;
    }
    for (const tr of step.tools) {
      if (tr.id) toolRefById.set(tr.id, tr);
      pendingQueue.push(tr);
    }
  }

  // Post-pass 2: Compute amplified context impact of each tool_result, stopping if context shrinks/compacts.
  for (let i = 0; i < steps.length; i++) {
    for (const inp of steps[i].inputs) {
      if (inp.kind !== 'tool_result') continue;
      let carriedSteps = 1; // this step itself
      for (let j = i + 1; j < steps.length; j++) {
        const prevCtx = steps[j - 1].contextTokens;
        const curCtx = steps[j].contextTokens;
        // Stop accumulating if compaction / reset shrank context sharply or dropped below this tool payload.
        if ((prevCtx > 0 && curCtx < prevCtx * 0.65) || curCtx < inp.estimatedTokens) break;
        carriedSteps++;
      }
      const amplified = inp.estimatedTokens * carriedSteps;
      inp.amplifiedTokens = amplified;
      if (inp.toolCallId) {
        const tr = toolRefById.get(inp.toolCallId);
        if (tr) tr.amplifiedTokens += amplified;
      }
    }
  }

  // Build system asset ONLY when this track actually owns steps for this task (prevents shared-file leaks).
  let systemAsset: TaskUsageSystemAsset | null = null;
  let systemToolsTokens = 0;
  let systemToolsAccuracy: TokenEstimateAccuracy = 'estimated';
  if (sawOwnedStep) {
    if (hasExplicitSystem || hasExplicitTools || sysDrafts.length > 0) {
      const committedSysBlocks = sysDrafts.map(d => vault.commit(d));
      systemToolsTokens = systemTokens + toolsTokens;
      systemToolsAccuracy = 'estimated';
      systemAsset = {
        id: `sys-${trackId}`,
        trackId,
        trackLabel,
        agent,
        source: 'explicit',
        systemChars,
        systemTokens,
        systemAccuracy: 'estimated',
        toolsCount: toolSchemas.length,
        toolsChars,
        toolsTokens,
        toolsAccuracy: 'estimated',
        developerChars,
        developerTokens,
        toolSchemas,
        blocks: committedSysBlocks,
      };
    } else if (inferredSystemTokens > 0 && steps.length > 0) {
      systemToolsTokens = inferredSystemTokens;
      systemToolsAccuracy = 'inferred';
      systemAsset = {
        id: `sys-${trackId}`,
        trackId,
        trackLabel,
        agent,
        source: 'inferred',
        systemChars: 0,
        systemTokens: inferredSystemTokens,
        systemAccuracy: 'inferred',
        toolsCount: 0,
        toolsChars: 0,
        toolsTokens: 0,
        toolsAccuracy: 'inferred',
        developerChars,
        developerTokens,
        note: `${AGENT_LABEL[agent] ?? agent} CLI 未在 transcript 日志中落盘系统提示词与工具声明原文；此处按首轮总输入（${steps[0].contextTokens.toLocaleString('en-US')}）扣除显式输入后反推基线约 ${inferredSystemTokens.toLocaleString('en-US')} tokens（含系统提示词、全局规则、Skills 列表与工具声明）。`,
        toolSchemas: [],
        blocks: [],
      };
    }
  }

  const track: TaskUsageTrack = {
    id: trackId,
    sessionId,
    agent,
    kind: isSubagent ? 'subagent' : 'main',
    label: trackLabel,
    models: [...modelsSet],
    startedAt,
    endedAt,
    counts: totalCounts,
    stepCount: steps.length,
    peakContextTokens: peakContext,
    contextWindowSize: trackCtxWin,
    anomalyCount: 0,
    fileName,
  };

  return {
    track,
    steps,
    systemAsset,
    systemToolsTokens,
    systemToolsAccuracy,
    developerTokens,
    userPromptTokens,
    toolResultTokens,
    explicitOutputAccuracyAllExact: allReasoningExact,
  };
}

function buildToolStats(steps: TaskUsageStep[]): TaskUsageToolStat[] {
  const map = new Map<string, {
    calls: number;
    errors: number;
    argChars: number;
    argTokens: number;
    resultChars: number;
    resultTokens: number;
    maxResultTokens: number;
    amplifiedTokens: number;
    deltaSum: number;
    deltaCount: number;
  }>();

  const ensure = (name: string) => {
    let e = map.get(name);
    if (!e) {
      e = { calls: 0, errors: 0, argChars: 0, argTokens: 0, resultChars: 0, resultTokens: 0, maxResultTokens: 0, amplifiedTokens: 0, deltaSum: 0, deltaCount: 0 };
      map.set(name, e);
    }
    return e;
  };

  for (const s of steps) {
    for (const tr of s.tools) {
      const e = ensure(tr.name);
      e.calls++;
      if (tr.status === 'error') e.errors++;
      e.argChars += tr.argChars;
      e.argTokens += tr.argTokens;
      e.resultChars += tr.resultChars;
      e.resultTokens += tr.resultTokens;
      if (tr.resultTokens > e.maxResultTokens) e.maxResultTokens = tr.resultTokens;
      e.amplifiedTokens += tr.amplifiedTokens;
    }
    if (s.deltaContextTokens !== null && s.deltaContextTokens > 0) {
      const toolInputs = s.inputs.filter(b => b.kind === 'tool_result' && b.toolName);
      const distinctNames = new Set(toolInputs.map(b => b.toolName!));
      if (distinctNames.size === 1) {
        const only = ensure([...distinctNames][0]);
        only.deltaSum += s.deltaContextTokens;
        only.deltaCount++;
      }
    }
  }

  return [...map.entries()]
    .map(([name, e]) => ({
      name,
      calls: e.calls,
      errors: e.errors,
      argChars: e.argChars,
      argTokens: e.argTokens,
      resultChars: e.resultChars,
      resultTokens: e.resultTokens,
      maxResultTokens: e.maxResultTokens,
      amplifiedTokens: e.amplifiedTokens,
      avgDeltaContextTokens: e.deltaCount > 0 ? Math.round(e.deltaSum / e.deltaCount) : null,
    }))
    .sort((a, b) => (b.amplifiedTokens - a.amplifiedTokens) || (b.resultTokens - a.resultTokens) || (b.calls - a.calls));
}

const BENIGN_REPEAT_TOOLS = new Set(['update_steps', 'todowrite', 'taskupdate', 'taskcreate']);
const ORCHESTRATOR_MODEL_RE = /orchestrator|flash-worker/i;

function zeroBreakdown(): UsageImpactBreakdown {
  return { uncachedInput: 0, cacheWrite: 0, output: 0, cacheRead: 0, weightedTokens: 0 };
}

function addBreakdown(a: UsageImpactBreakdown, b: UsageImpactBreakdown): void {
  a.uncachedInput += b.uncachedInput;
  a.cacheWrite += b.cacheWrite;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.weightedTokens += b.weightedTokens;
}

function breakdownFromSteps(steps: readonly TaskUsageStep[]): UsageImpactBreakdown {
  const b = zeroBreakdown();
  for (const s of steps) {
    b.uncachedInput += s.counts.input;
    b.cacheWrite += s.counts.cacheWrite;
    b.output += s.counts.output;
    b.cacheRead += s.counts.cacheRead;
    b.weightedTokens += usageWeightedCost(s.counts);
  }
  return b;
}

function isOrchestratorAutoSwitch(a: string, b: string): boolean {
  return Boolean(a && b && a !== b && (ORCHESTRATOR_MODEL_RE.test(a) || ORCHESTRATOR_MODEL_RE.test(b)));
}

function effectiveCacheAgent(agent: AgentKind, model?: string): AgentKind {
  if (agent === 'pi') {
    const mapped = piQuotaBucketForModel(model);
    if (mapped) return mapped;
    if (/gemini|google-ai-ultra/i.test(model ?? '')) return 'agy';
    return 'pi';
  }
  return agent;
}

function cliCacheTtlMinutes(agent: AgentKind, model?: string): number {
  const eff = effectiveCacheAgent(agent, model);
  if (eff === 'claude') return 25; // empirical & official 1h/30m cliff
  if (eff === 'agy') return 4.5;   // empirical 5m cliff (50% hit drop)
  return 10;
}

function normalizeFullCallSig(step: TaskUsageStep, tr: TaskUsageStepToolRef): string {
  const outBlock = step.outputs.find(o => o.kind === 'tool_call' && ((tr.id && o.toolCallId === tr.id) || (o.toolName === tr.name && o.meta === tr.summary)));
  if (outBlock?.contentRef) return `${tr.name}|ref:${outBlock.contentRef}`;
  if (outBlock?.preview) {
    const norm = outBlock.preview.replace(/\s+/g, ' ').trim();
    const h = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
    return `${tr.name}|h:${h}`;
  }
  return `${tr.name}|${tr.summary}`;
}

function detectAnomalies(
  tracks: TaskUsageTrack[],
  trackStepsMap: Map<string, TaskUsageStep[]>,
  systemAssets: TaskUsageSystemAsset[],
  total: UsageCounts,
): { anomalies: TaskUsageAnomaly[]; deduplicatedImpact: UsageImpactBreakdown } {
  const anomalies: TaskUsageAnomaly[] = [];
  const affectedStepIds = new Set<string>();
  let seq = 1;
  const stepById = new Map<string, TaskUsageStep>();
  const trackById = new Map<string, TaskUsageTrack>(tracks.map(t => [t.id, t]));
  for (const list of trackStepsMap.values()) {
    for (const s of list) stepById.set(s.id, s);
  }

  const push = (a: Omit<TaskUsageAnomaly, 'id'>, extraAffectedStepIds?: readonly string[]) => {
    const id = `anom-${seq++}`;
    anomalies.push({ id, ...a });
    for (const sid of a.stepIds) {
      affectedStepIds.add(sid);
      const st = stepById.get(sid);
      if (st && !st.anomalyIds.includes(id)) st.anomalyIds.push(id);
    }
    if (extraAffectedStepIds) {
      for (const sid of extraAffectedStepIds) affectedStepIds.add(sid);
    }
    if (a.trackId) {
      const tr = trackById.get(a.trackId);
      if (tr) tr.anomalyCount++;
    }
  };

  for (const track of tracks) {
    const list = trackStepsMap.get(track.id) ?? [];
    if (list.length === 0) continue;

    // 1. Cache Miss Spike / Prefix Invalidation (CLI-calibrated TTL + per-step reason breakdown)
    const trackModel = track.models[0] ?? list[0]?.model;
    const ttlMin = cliCacheTtlMinutes(track.agent, trackModel);
    const cacheSpikeSteps: Array<{ step: TaskUsageStep; prevHit: number; curHit: number; uncached: number; reasonKey: string; reason: string }> = [];
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      const prevHit = prev.cacheHitRate;
      const curHit = cur.cacheHitRate;
      const uncached = cur.counts.input + cur.counts.cacheWrite;
      if (cur.contextTokens >= 15_000 && prevHit !== null && curHit !== null && prevHit >= 0.72 && curHit < 0.45 && uncached >= 12_000) {
        const gapMin = (cur.at - prev.at) / 60_000;
        let reasonKey = 'prefix_change';
        let reason = '前缀上下文发生变化或触发压缩';
        if (prev.model && cur.model && prev.model !== cur.model) {
          if (isOrchestratorAutoSwitch(prev.model, cur.model)) {
            reasonKey = 'orchestrator_route';
            reason = `Orchestrator 自动跨模路由（${prev.model} → ${cur.model}）`;
          } else {
            reasonKey = 'model_switch';
            reason = `切换模型（${prev.model} → ${cur.model}）`;
          }
        } else if (gapMin >= ttlMin) {
          reasonKey = 'ttl_gap';
          reason = `间隔 ${Math.round(gapMin)} 分钟后缓存可能已过期`;
        }
        cacheSpikeSteps.push({ step: cur, prevHit, curHit, uncached, reasonKey, reason });
      }
    }
    if (cacheSpikeSteps.length > 0) {
      const impact = cacheSpikeSteps.reduce((s, x) => s + x.uncached, 0);
      const bd = zeroBreakdown();
      for (const x of cacheSpikeSteps) {
        bd.uncachedInput += x.step.counts.input;
        bd.cacheWrite += x.step.counts.cacheWrite;
        bd.weightedTokens += Math.round(x.step.counts.input + x.step.counts.cacheWrite * 1.25);
      }
      const worst = cacheSpikeSteps.reduce((a, b) => (b.uncached > a.uncached ? b : a));
      const effAgent = effectiveCacheAgent(track.agent, worst.step.model ?? trackModel);
      const ttlLabel = effAgent === 'claude' ? '30 分钟' : effAgent === 'agy' ? '5 分钟' : '10 分钟';
      push({
        code: 'cache_miss_spike',
        severity: bd.weightedTokens >= 60_000 || cacheSpikeSteps.length >= 3 ? 'high' : 'warn',
        title: `缓存命中率骤降（${cacheSpikeSteps.length} 次前缀失效）`,
        summary: `${track.label} 在步骤 #${worst.step.seq} 等处缓存命中率从 ${Math.round(worst.prevHit * 100)}% 骤降至 ${Math.round(worst.curHit * 100)}%，额外触发 ${impact.toLocaleString('en-US')} 未缓存输入/缓存写入（主诱因：${worst.reason}）。`,
        suggestion: `同一任务中固定单模型与档位，高水位下间隔超过 ${ttlLabel} 续聊前优先使用阶段接力重开轻装会话，避免重付大额冷缓存输入。`,
        stepIds: cacheSpikeSteps.map(x => x.step.id),
        trackId: track.id,
        impactTokens: impact,
        impactBreakdown: bd,
        signature: `cache_miss_spike:${track.agent}:${worst.reasonKey}`,
      });
    }

    // 2. Oversized Tool Output & Amplification (calibrated raw floor >= 3K so tiny edit_file is never mislabeled)
    const hugeOutputs: Array<{ step: TaskUsageStep; toolName: string; tokens: number; amplified: number; carriedSteps: number }> = [];
    for (const s of list) {
      for (const inp of s.inputs) {
        if (inp.kind !== 'tool_result') continue;
        const amp = inp.amplifiedTokens ?? inp.estimatedTokens;
        if (inp.estimatedTokens >= 8_000 || (inp.estimatedTokens >= 3_000 && amp >= 120_000)) {
          const carried = inp.estimatedTokens > 0 ? Math.max(1, Math.round(amp / inp.estimatedTokens)) : 1;
          hugeOutputs.push({ step: s, toolName: inp.toolName || 'tool', tokens: inp.estimatedTokens, amplified: amp, carriedSteps: carried });
        }
      }
    }
    if (hugeOutputs.length > 0) {
      hugeOutputs.sort((a, b) => b.amplified - a.amplified);
      const top = hugeOutputs[0];
      const totalRaw = hugeOutputs.reduce((s, x) => s + x.tokens, 0);
      const totalAmp = hugeOutputs.reduce((s, x) => s + x.amplified, 0);
      const totalCarriedCache = Math.max(0, totalAmp - totalRaw);
      const bd: UsageImpactBreakdown = {
        uncachedInput: totalRaw,
        cacheWrite: 0,
        output: 0,
        cacheRead: totalCarriedCache,
        weightedTokens: Math.round(totalRaw + totalCarriedCache * 0.1),
      };
      const uniqueStepIds = [...new Set(hugeOutputs.map(x => x.step.id))];
      push({
        code: 'oversized_tool_output',
        severity: bd.weightedTokens >= 80_000 || top.tokens >= 20_000 ? 'high' : 'warn',
        title: `超大工具载荷灌入（${hugeOutputs.length} 次，原始 ~${Math.round(totalRaw / 1000)}K / 携带放大 ~${Math.round(totalAmp / 1000)}K）`,
        summary: `${track.label} 中 ${top.toolName} 单次原始载荷约 ${top.tokens.toLocaleString('en-US')} tokens（步骤 #${top.step.seq}），随后被携带 ${top.carriedSteps} 步累计放大约 ${top.amplified.toLocaleString('en-US')} tokens（加权等效 ~${bd.weightedTokens.toLocaleString('en-US')}）。`,
        suggestion: '读大文件时优先定位行号后按区间切片读取，长命令/测试输出落盘到日志再按需检索报错段，避免整段灌入上下文。',
        stepIds: uniqueStepIds,
        trackId: track.id,
        impactTokens: totalAmp,
        impactBreakdown: bd,
        signature: `oversized_tool_output:${top.toolName}`,
      });
    }

    // 3. Long Context Compounding (calibrated for 1M vs 200K windows + cost breakdown)
    const highCtxThreshold = track.contextWindowSize <= 260_000
      ? Math.round(track.contextWindowSize * 0.55)
      : Math.min(180_000, Math.round(track.contextWindowSize * 0.45));
    const highCtxSteps = list.filter(s => s.contextTokens >= highCtxThreshold);
    if (highCtxSteps.length >= 12) {
      const highCtxSpend = highCtxSteps.reduce((s, x) => s + usageTotal(x.counts), 0);
      const bd = breakdownFromSteps(highCtxSteps);
      const peakPct = Math.round((track.peakContextTokens / Math.max(1, track.contextWindowSize)) * 100);
      push({
        code: 'long_context_compounding',
        severity: highCtxSteps.length >= 30 || peakPct >= 75 || bd.weightedTokens >= 500_000 ? 'high' : 'warn',
        title: `高上下文长尾复利（${highCtxSteps.length} 步处于高水位）`,
        summary: `${track.label} 上下文峰值达 ${track.peakContextTokens.toLocaleString('en-US')}（窗口 ${peakPct}%），并在高水位下持续运行 ${highCtxSteps.length} 步，累计总计 ${highCtxSpend.toLocaleString('en-US')} tokens（其中未缓存+写入 ${(bd.uncachedInput + bd.cacheWrite).toLocaleString('en-US')}，缓存读取 ${bd.cacheRead.toLocaleString('en-US')}，加权等效 ${bd.weightedTokens.toLocaleString('en-US')}）。`,
        suggestion: '在完成阶段里程碑后使用同 CLI 无损阶段接力（或 /compact）切出轻装新轨，避免单会话跨多阶段持续高水位复利。',
        stepIds: [highCtxSteps[0].id, highCtxSteps.at(-1)!.id],
        trackId: track.id,
        impactTokens: highCtxSpend,
        impactBreakdown: bd,
        signature: `long_context_compounding:${track.agent}`,
      }, highCtxSteps.map(s => s.id));
    }

    // 4. Tool Retry / Error Loop (call_id paired + full normalized arg signature + result-change guard)
    const resultByCallId = new Map<string, { status: 'ok' | 'error'; resultSig: string }>();
    for (const s of list) {
      for (const inp of s.inputs) {
        if (inp.kind !== 'tool_result' || !inp.toolCallId) continue;
        const rSig = inp.contentRef
          ? `ref:${inp.contentRef}`
          : crypto.createHash('sha1').update((inp.preview || '').slice(0, 300)).digest('hex').slice(0, 10);
        resultByCallId.set(inp.toolCallId, { status: inp.status === 'error' ? 'error' : 'ok', resultSig: rSig });
      }
    }

    const retryStepIds = new Set<string>();
    const retryToolCounts = new Map<string, number>();
    let consecutiveErrors = 0;
    let errRunStart = 0;
    for (let i = 0; i < list.length; i++) {
      const errBlocks = list[i].inputs.filter(b => b.kind === 'tool_result' && b.status === 'error');
      if (errBlocks.length > 0) {
        if (consecutiveErrors === 0) errRunStart = i;
        consecutiveErrors++;
        if (consecutiveErrors >= 3) {
          for (let j = errRunStart; j <= i; j++) {
            retryStepIds.add(list[j].id);
            for (const b of list[j].inputs) {
              if (b.kind === 'tool_result' && b.status === 'error') {
                const nm = b.toolName || 'tool';
                retryToolCounts.set(nm, (retryToolCounts.get(nm) ?? 0) + 1);
              }
            }
          }
        }
      } else {
        consecutiveErrors = 0;
      }
    }
    for (let i = 0; i < list.length; i++) {
      const win = list.slice(i, i + 6);
      const sigHits = new Map<string, Array<{ stepId: string; toolName: string; errored: boolean; resultSig: string }>>();
      for (const s of win) {
        for (const tr of s.tools) {
          if (BENIGN_REPEAT_TOOLS.has(tr.name.toLowerCase()) && tr.status !== 'error') continue;
          const sig = normalizeFullCallSig(s, tr);
          const paired = tr.id ? resultByCallId.get(tr.id) : undefined;
          const arr = sigHits.get(sig) ?? [];
          arr.push({
            stepId: s.id,
            toolName: tr.name,
            errored: tr.status === 'error' || paired?.status === 'error',
            resultSig: paired?.resultSig ?? '',
          });
          sigHits.set(sig, arr);
        }
      }
      for (const [, hits] of sigHits) {
        if (hits.length < 3) continue;
        // Require either errors OR stuck identical results (filter out progressing polls whose output advances).
        const hasErr = hits.some(h => h.errored);
        const uniqueResults = new Set(hits.map(h => h.resultSig).filter(Boolean));
        const stuckSameOutput = uniqueResults.size <= 1;
        if (!hasErr && !stuckSameOutput) continue;
        for (const h of hits) {
          retryStepIds.add(h.stepId);
          retryToolCounts.set(h.toolName, (retryToolCounts.get(h.toolName) ?? 0) + 1);
        }
      }
    }
    if (retryStepIds.size > 0) {
      const ids = [...retryStepIds];
      const stepsMatched = ids.map(id => stepById.get(id)!).filter(Boolean);
      const impact = stepsMatched.reduce((s, st) => s + usageTotal(st.counts), 0);
      const bd = breakdownFromSteps(stepsMatched);
      const topTool = [...retryToolCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'tool';
      push({
        code: 'tool_retry_loop',
        severity: ids.length >= 5 || bd.weightedTokens >= 80_000 ? 'high' : 'warn',
        title: `工具连续报错或空转重试（${topTool} 等，涉及 ${ids.length} 步）`,
        summary: `${track.label} 出现连续 3 步以上工具报错或同参数无进展重复调用（主因工具：${topTool}），累计消耗 ${impact.toLocaleString('en-US')} tokens（加权等效 ${bd.weightedTokens.toLocaleString('en-US')}）。`,
        suggestion: '核查失败工具参数与前置环境假设，区分环境问题与代码问题，避免原样反复重试或空转轮询。',
        stepIds: ids,
        trackId: track.id,
        impactTokens: impact,
        impactBreakdown: bd,
        signature: `tool_retry_loop:${track.agent}:${topTool}`,
      });
    }

    // 5. High Reasoning Overhead
    const heavyReasSteps = list.filter(s => s.reasoningTokens >= 3_000 && s.counts.output > 0 && s.reasoningTokens / s.counts.output >= 0.78);
    if (heavyReasSteps.length >= 2) {
      const reasSum = heavyReasSteps.reduce((s, x) => s + x.reasoningTokens, 0);
      const bd: UsageImpactBreakdown = {
        uncachedInput: 0,
        cacheWrite: 0,
        output: reasSum,
        cacheRead: 0,
        weightedTokens: Math.round(reasSum * 4),
      };
      push({
        code: 'reasoning_overhead',
        severity: reasSum >= 25_000 ? 'warn' : 'info',
        title: `高推理占比步骤偏多（${heavyReasSteps.length} 步推理占输出 ≥ 78%）`,
        summary: `${track.label} 中有 ${heavyReasSteps.length} 步单步推理超过 3K tokens 且占输出 78% 以上，累计推理约 ${reasSum.toLocaleString('en-US')} tokens（按输出 4x 加权等效 ${bd.weightedTokens.toLocaleString('en-US')}）。`,
        suggestion: '对于清晰、机械或已定接口的局部改动，可在委派或新任务中指定中低推理档位或轻量模型。',
        stepIds: heavyReasSteps.map(s => s.id),
        trackId: track.id,
        impactTokens: reasSum,
        impactBreakdown: bd,
        signature: `reasoning_overhead:${track.agent}`,
      });
    }

    // 8. Model Thrashing within a single main track (separate Orchestrator auto-routing from manual switching)
    if (track.kind === 'main' && list.length >= 4) {
      let manualSwitches = 0;
      let autoSwitches = 0;
      const switchStepIds: string[] = [];
      let prevModel = '';
      for (const s of list) {
        if (!s.model) continue;
        if (prevModel && s.model !== prevModel) {
          if (isOrchestratorAutoSwitch(prevModel, s.model)) autoSwitches++;
          else manualSwitches++;
          switchStepIds.push(s.id);
        }
        prevModel = s.model;
      }
      if (manualSwitches >= 3 || autoSwitches >= 6) {
        const isAutoOnly = manualSwitches < 3;
        const totalSw = manualSwitches + autoSwitches;
        const bd = breakdownFromSteps(switchStepIds.map(id => stepById.get(id)!).filter(Boolean));
        push({
          code: 'model_thrashing',
          severity: 'warn',
          title: isAutoOnly
            ? `Orchestrator 自动跨模路由频繁（${autoSwitches} 次）`
            : `主会话内频繁切换模型（切换 ${totalSw} 次）`,
          summary: isAutoOnly
            ? `${track.label} 使用 Orchestrator 自动路由触发了 ${autoSwitches} 次跨模型切换（${track.models.join(' / ')}），交互式多轮对话容易反复击穿前缀缓存。`
            : `${track.label} 在同一对话轨内多次切换模型（${track.models.join(' / ')}），容易导致跨模型前缀缓存失效。`,
          suggestion: isAutoOnly
            ? '多轮交互式任务建议固定单模型以保住 90%+ 前缀缓存，将 Orchestrator 留给单次长跑自主任务。'
            : '同一主对话建议固定单模型以维持 90%+ 前缀缓存命中率，需要异模型分工时优先通过委派隔离。',
          stepIds: switchStepIds,
          trackId: track.id,
          impactBreakdown: bd,
          signature: `model_thrashing:${track.agent}:${isAutoOnly ? 'orchestrator' : 'manual'}`,
        });
      }
    }
  }

  // 6. Heavy System / Tool Baseline (distinguish explicit schema vs inferred first-turn baseline)
  for (const sa of systemAssets) {
    const baseTokens = sa.systemTokens + sa.toolsTokens;
    if (baseTokens >= 22_000) {
      const trSteps = trackStepsMap.get(sa.trackId) ?? [];
      const isInferred = sa.source === 'inferred';
      const bd: UsageImpactBreakdown = {
        uncachedInput: baseTokens,
        cacheWrite: 0,
        output: 0,
        cacheRead: 0,
        weightedTokens: baseTokens,
      };
      push({
        code: 'heavy_system_baseline',
        severity: baseTokens >= 40_000 ? 'warn' : 'info',
        title: isInferred
          ? `首轮反推固定基线偏重（约 ${Math.round(baseTokens / 1000)}K tok）`
          : `系统提示词与工具声明基线偏重（约 ${Math.round(baseTokens / 1000)}K tok）`,
        summary: isInferred
          ? `${sa.trackLabel} 首轮反推固定上下文基线约 ${baseTokens.toLocaleString('en-US')} tokens（该日志未暴露独立工具 Schema，无法拆分 MCP 占比），每次冷缓存或新开会话都会重复支付。`
          : `${sa.trackLabel} 首轮固定开销约 ${baseTokens.toLocaleString('en-US')} tokens${sa.toolsCount > 0 ? `（含 ${sa.toolsCount} 个工具定义约 ${sa.toolsTokens.toLocaleString('en-US')} tok）` : ''}，每次缓存未命中或新开会话都会重复支付。`,
        suggestion: '定期清理不常用的常驻 MCP 服务器与冗余全局规则，采用按需读取的 Skill/条件规则而非全量常驻注入。',
        stepIds: trSteps[0] ? [trSteps[0].id] : [],
        trackId: sa.trackId,
        impactTokens: baseTokens,
        impactBreakdown: bd,
        signature: `heavy_system_baseline:${sa.agent}:${sa.source}`,
      });
    }
  }

  // 7. Subagent Spend Spike
  const grandTotal = usageTotal(total);
  const subTracks = tracks.filter(t => t.kind === 'subagent');
  if (subTracks.length > 0 && grandTotal > 0) {
    const subSum = subTracks.reduce((s, t) => s + usageTotal(t.counts), 0);
    const share = subSum / grandTotal;
    if (subSum >= 1_000_000 && share >= 0.35) {
      const topSub = [...subTracks].sort((a, b) => usageTotal(b.counts) - usageTotal(a.counts))[0];
      const topSubSteps = trackStepsMap.get(topSub.id) ?? [];
      const subCounts = zero();
      for (const t of subTracks) addCounts(subCounts, t.counts);
      const bd: UsageImpactBreakdown = {
        uncachedInput: subCounts.input,
        cacheWrite: subCounts.cacheWrite,
        output: subCounts.output,
        cacheRead: subCounts.cacheRead,
        weightedTokens: usageWeightedCost(subCounts),
      };
      push({
        code: 'subagent_spend_spike',
        severity: share >= 0.6 ? 'high' : 'warn',
        title: `子代理开销占比过高（占任务总量 ${Math.round(share * 100)}%）`,
        summary: `共 ${subTracks.length} 个子代理累计消耗 ${subSum.toLocaleString('en-US')} tokens（加权等效 ${bd.weightedTokens.toLocaleString('en-US')}），其中最高为「${topSub.label}」（${usageTotal(topSub.counts).toLocaleString('en-US')} tokens）。`,
        suggestion: '给子代理派活时缩小文件范围、明确验收与停止条件，机械性搜索/测试优先通过 --model/--effort 指定轻量模型。',
        stepIds: topSubSteps[0] ? [topSubSteps[0].id] : [],
        trackId: topSub.id,
        impactTokens: subSum,
        impactBreakdown: bd,
        signature: `subagent_spend_spike:${topSub.agent}`,
      });
    }
  }

  // Consolidate repetitive subagent anomalies of the same code so multi-subagent tasks stay scannable.
  const mainAnomalies: TaskUsageAnomaly[] = [];
  const subByCode = new Map<TaskUsageAnomaly['code'], TaskUsageAnomaly[]>();
  for (const a of anomalies) {
    const tr = a.trackId ? trackById.get(a.trackId) : undefined;
    if (tr?.kind === 'subagent' && a.code !== 'subagent_spend_spike') {
      const list = subByCode.get(a.code) ?? [];
      list.push(a);
      subByCode.set(a.code, list);
    } else {
      mainAnomalies.push(a);
    }
  }

  const order = { high: 0, warn: 1, info: 2 };
  const merged: TaskUsageAnomaly[] = [...mainAnomalies];
  for (const [code, list] of subByCode) {
    if (list.length <= 1) {
      merged.push(...list);
      continue;
    }
    list.sort((a, b) => (order[a.severity] - order[b.severity]) || ((b.impactBreakdown?.weightedTokens ?? b.impactTokens ?? 0) - (a.impactBreakdown?.weightedTokens ?? a.impactTokens ?? 0)));
    const top = list[0];
    const mergedId = top.id;
    const totalImpact = list.reduce((s, x) => s + (x.impactTokens ?? 0), 0);
    const mergedBd = zeroBreakdown();
    let hasBd = false;
    for (const x of list) {
      if (x.impactBreakdown) { addBreakdown(mergedBd, x.impactBreakdown); hasBd = true; }
    }
    const allStepIds: string[] = [];
    const oldIds = new Set(list.map(x => x.id));
    for (const item of list) {
      for (const sid of item.stepIds) {
        if (!allStepIds.includes(sid)) allStepIds.push(sid);
        const st = stepById.get(sid);
        if (st) {
          st.anomalyIds = st.anomalyIds.filter(id => !oldIds.has(id));
          if (!st.anomalyIds.includes(mergedId)) st.anomalyIds.push(mergedId);
        }
      }
    }
    const labelMap: Record<TaskUsageAnomaly['code'], string> = {
      cache_miss_spike: '子代理缓存命中率骤降',
      oversized_tool_output: '子代理超大工具载荷灌入',
      long_context_compounding: '子代理高上下文长尾复利',
      tool_retry_loop: '子代理工具连续报错或空转重试',
      reasoning_overhead: '子代理高推理占比步骤偏多',
      heavy_system_baseline: '子代理系统提示词基线偏重',
      subagent_spend_spike: '子代理开销占比过高',
      model_thrashing: '子代理模型频繁切换',
    };
    merged.push({
      id: mergedId,
      code,
      severity: top.severity,
      title: `${labelMap[code]}（涉及 ${list.length} 个子代理）`,
      summary: `共有 ${list.length} 个子代理轨道触发同类异常，累计影响约 ${totalImpact.toLocaleString('en-US')} tokens${hasBd ? `（加权等效 ${mergedBd.weightedTokens.toLocaleString('en-US')}）` : ''}；最显著：${top.summary}`,
      suggestion: top.suggestion,
      stepIds: allStepIds.slice(0, 24),
      impactTokens: totalImpact || top.impactTokens,
      ...(hasBd ? { impactBreakdown: mergedBd } : {}),
      signature: top.signature ? `subagent:${top.signature}` : `subagent:${code}`,
    });
  }

  merged.sort((a, b) =>
    (order[a.severity] - order[b.severity])
    || ((b.impactBreakdown?.weightedTokens ?? b.impactTokens ?? 0) - (a.impactBreakdown?.weightedTokens ?? a.impactTokens ?? 0)),
  );
  const dedupSteps: TaskUsageStep[] = [];
  for (const sid of affectedStepIds) {
    const st = stepById.get(sid);
    if (st) dedupSteps.push(st);
  }
  return { anomalies: merged, deduplicatedImpact: breakdownFromSteps(dedupSteps) };
}

interface CacheEntry {
  fingerprint: string;
  detail: TaskUsageDetail;
  vault: ContentVault;
}

export function createUsageDetailAnalyzer(usage: Usage) {
  const cache = new Map<string, CacheEntry>();

  function fileFingerprint(files: string[]): string {
    const parts: string[] = [];
    for (const f of files) {
      try {
        const st = fs.statSync(f);
        parts.push(`${f}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        parts.push(`${f}:missing`);
      }
    }
    return parts.join('|');
  }

  function analyze(taskId: string, from: number | null, to: number | null): { detail: TaskUsageDetail; vault: ContentVault } | null {
    const snap = usage.taskSnapshot(taskId, from, to);
    if (!snap.exists) return null;

    const uniqueFiles: Array<{
      path: string;
      sessionId: string;
      agent: AgentKind;
      isSubagent: boolean;
      primaryFile?: string;
      peerAgyConvIds?: Set<string>;
    }> = [];
    const seenPaths = new Set<string>();
    for (const s of snap.sessions) {
      const agyPeers = s.agent === 'agy' ? new Set(s.files.map(f => agyConvIdOfPath(f.path).toLowerCase())) : undefined;
      for (const f of s.files) {
        if (seenPaths.has(f.path)) continue;
        seenPaths.add(f.path);
        uniqueFiles.push({
          path: f.path,
          sessionId: s.id,
          agent: s.agent,
          isSubagent: f.isSubagent,
          primaryFile: s.primaryFile,
          peerAgyConvIds: agyPeers,
        });
      }
    }

    const cacheKey = `${taskId}|${from ?? ''}|${to ?? ''}`;
    const fp = `${snap.title}|${snap.project}|${snap.deleted}|${snap.liveSessionId ?? ''}|${usageTotal(snap.bucketTotal)}|${fileFingerprint(uniqueFiles.map(x => x.path))}`;
    const hit = cache.get(cacheKey);
    if (hit && hit.fingerprint === fp) {
      cache.delete(cacheKey);
      cache.set(cacheKey, hit);
      return { detail: hit.detail, vault: hit.vault };
    }

    const vault = new ContentVault();
    const tracks: TaskUsageTrack[] = [];
    const systemAssets: TaskUsageSystemAsset[] = [];
    const trackStepsMap = new Map<string, TaskUsageStep[]>();
    const allSteps: TaskUsageStep[] = [];

    const totalFiles = uniqueFiles.length;
    let availableFiles = 0;
    let missingFiles = 0;

    let sumSystemTools = 0;
    let systemToolsAcc: TokenEstimateAccuracy = 'estimated';
    let sawInferredSystem = false;
    let sumDeveloper = 0;
    let sumUserPrompt = 0;
    let sumToolResults = 0;
    let allReasoningExact = true;

    for (let i = 0; i < uniqueFiles.length; i++) {
      const uf = uniqueFiles[i];
      const res = parseFileTrack({
        filePath: uf.path,
        fileIndex: i,
        sessionId: uf.sessionId,
        agent: uf.agent,
        isSubagentHint: uf.isSubagent,
        primaryFile: uf.primaryFile,
        peerAgyConvIds: uf.peerAgyConvIds,
        taskId,
        owners: snap.fileOwners[uf.path] ?? [],
        from,
        to,
        vault,
      });
      if (!res) continue;
      if (res.track.fileMissing) {
        missingFiles++;
        tracks.push(res.track);
        continue;
      }
      availableFiles++;
      if (res.steps.length === 0 && !res.systemAsset) continue;
      tracks.push(res.track);
      trackStepsMap.set(res.track.id, res.steps);
      allSteps.push(...res.steps);
      if (res.systemAsset) systemAssets.push(res.systemAsset);
      sumSystemTools += res.systemToolsTokens;
      if (res.systemToolsAccuracy === 'inferred') sawInferredSystem = true;
      sumDeveloper += res.developerTokens;
      sumUserPrompt += res.userPromptTokens;
      sumToolResults += res.toolResultTokens;
      if (!res.explicitOutputAccuracyAllExact) allReasoningExact = false;
    }

    if (sawInferredSystem) systemToolsAcc = 'inferred';

    allSteps.sort((a, b) => (a.at - b.at) || a.id.localeCompare(b.id));
    allSteps.forEach((s, idx) => { s.seq = idx + 1; });

    tracks.sort((a, b) => ((a.startedAt ?? Infinity) - (b.startedAt ?? Infinity)) || (a.kind === 'main' ? -1 : 1));

    const parsedTotal = zero();
    const agentsSet = new Set<AgentKind>(snap.agentsFromBuckets);
    const modelsSet = new Set<string>(snap.modelsFromBuckets);
    let startedAt: number | null = null;
    let endedAt: number | null = null;
    let peakContextTokens = 0;
    let contextWindowSize = 200_000;
    let durationSum = 0;
    let durationCount = 0;
    let tpsOut = 0;
    let tpsMs = 0;
    let sumReasoning = 0;
    let sumToolCallsOut = 0;
    let sumAssistantText = 0;

    for (const s of allSteps) {
      addCounts(parsedTotal, s.counts);
      agentsSet.add(s.agent);
      if (s.model) modelsSet.add(s.model);
      startedAt = startedAt === null ? s.at : Math.min(startedAt, s.at);
      endedAt = endedAt === null ? s.at : Math.max(endedAt, s.at);
      if (s.contextTokens > peakContextTokens) peakContextTokens = s.contextTokens;
      if (s.contextWindowSize > contextWindowSize) contextWindowSize = s.contextWindowSize;
      if (s.durationMs !== null) {
        durationSum += s.durationMs;
        durationCount++;
        if (s.counts.output >= 5) {
          tpsOut += s.counts.output;
          tpsMs += s.durationMs;
        }
      }
      sumReasoning += s.reasoningTokens;
      sumToolCallsOut += s.toolCallTokens;
      sumAssistantText += s.assistantTextTokens;
    }

    // When some or all transcript files are missing (or persisted buckets exceed parsed transcript steps),
    // keep `total` equal to the authoritative full task total (`bucketTotal`) so KPIs never under-report.
    const useBucketAsTotal =
      allSteps.length === 0
      || (missingFiles > 0 && (usageTotal(snap.bucketTotal) > usageTotal(parsedTotal) || snap.bucketTotal.requests > parsedTotal.requests));
    const effectiveTotal = useBucketAsTotal ? { ...snap.bucketTotal } : parsedTotal;

    const { anomalies, deduplicatedImpact } = detectAnomalies(tracks, trackStepsMap, systemAssets, effectiveTotal);
    const toolStats = buildToolStats(allSteps);

    const breakdown: TaskUsageBreakdownItem[] = [];
    const ctxParts: Array<{ key: TaskUsageBreakdownItem['key']; label: string; tokens: number; accuracy: TokenEstimateAccuracy; detail?: string }> = [
      {
        key: 'system_tools',
        label: '系统提示词与工具定义',
        tokens: sumSystemTools,
        accuracy: systemToolsAcc,
        detail: systemAssets.length > 0 ? `${systemAssets.length} 个轨道基线` : undefined,
      },
      {
        key: 'tool_results',
        label: '工具返回结果',
        tokens: sumToolResults,
        accuracy: 'estimated',
        detail: toolStats.length > 0 ? `共 ${toolStats.reduce((s, t) => s + t.calls, 0)} 次调用` : undefined,
      },
      { key: 'user_prompt', label: '用户输入提示词', tokens: sumUserPrompt, accuracy: 'estimated' },
      { key: 'developer_inject', label: '规则 / Hook / 系统注入', tokens: sumDeveloper, accuracy: 'estimated' },
    ];
    const ctxDenom = ctxParts.reduce((s, p) => s + p.tokens, 0);
    for (const p of ctxParts) {
      if (p.tokens <= 0) continue;
      breakdown.push({ ...p, side: 'context', share: ctxDenom > 0 ? p.tokens / ctxDenom : 0 });
    }

    const outParts: Array<{ key: TaskUsageBreakdownItem['key']; label: string; tokens: number; accuracy: TokenEstimateAccuracy }> = [
      { key: 'reasoning', label: '模型推理 (Thinking)', tokens: sumReasoning, accuracy: allReasoningExact && parsedTotal.reasoning > 0 ? 'exact' : 'estimated' },
      { key: 'tool_calls_out', label: '工具调用入参生成', tokens: sumToolCallsOut, accuracy: 'estimated' },
      { key: 'assistant_text', label: '助手正文输出', tokens: sumAssistantText, accuracy: 'estimated' },
    ];
    const outDenom = outParts.reduce((s, p) => s + p.tokens, 0);
    for (const p of outParts) {
      if (p.tokens <= 0) continue;
      breakdown.push({ ...p, side: 'output', share: outDenom > 0 ? p.tokens / outDenom : 0 });
    }

    const subTokens = tracks.filter(t => t.kind === 'subagent').reduce((s, t) => s + usageTotal(t.counts), 0);
    const grandTotal = usageTotal(effectiveTotal);
    if (subTokens > 0 && grandTotal > 0) {
      breakdown.push({
        key: 'subagents',
        label: '子代理 / Swarm 总消耗',
        tokens: subTokens,
        accuracy: 'exact',
        share: subTokens / grandTotal,
        side: 'subagent',
        detail: `${tracks.filter(t => t.kind === 'subagent').length} 个子代理轨`,
      });
    }

    const detail: TaskUsageDetail = {
      taskId,
      title: snap.title,
      project: snap.project,
      projectId: snap.projectId,
      deleted: snap.deleted,
      liveSessionId: snap.liveSessionId,
      from,
      to,
      agents: [...agentsSet],
      models: [...modelsSet],
      startedAt,
      endedAt,
      total: effectiveTotal,
      parsedTotal,
      bucketTotal: snap.bucketTotal,
      transcriptCoverage: {
        totalFiles,
        availableFiles,
        missingFiles,
        coverageRatio: totalFiles > 0 ? availableFiles / totalFiles : 0,
      },
      peakContextTokens,
      contextWindowSize,
      avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
      avgTps: tpsMs > 0 ? Math.round((tpsOut / (tpsMs / 1000)) * 10) / 10 : null,
      breakdown,
      tracks,
      systemAssets,
      toolStats,
      anomalies,
      steps: allSteps,
      relatedTasks: snap.relatedTasks,
      detectorVersion: USAGE_DETAIL_DETECTOR_VERSION,
      deduplicatedImpact,
    };

    cache.set(cacheKey, { fingerprint: fp, detail, vault });
    if (cache.size > DETAIL_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    return { detail, vault };
  }

  function resolveOnDemandContent(taskId: string, ref: string, from: number | null, to: number | null): ContentStoreItem | null {
    const snap = usage.taskSnapshot(taskId, from, to);
    if (!snap.exists) return null;
    const seenPaths = new Set<string>();
    const targetVault = new ContentVault(ref);
    let idx = 0;
    for (const s of snap.sessions) {
      const agyPeers = s.agent === 'agy' ? new Set(s.files.map(f => agyConvIdOfPath(f.path).toLowerCase())) : undefined;
      for (const f of s.files) {
        if (seenPaths.has(f.path)) continue;
        seenPaths.add(f.path);
        parseFileTrack({
          filePath: f.path,
          fileIndex: idx++,
          sessionId: s.id,
          agent: s.agent,
          isSubagentHint: f.isSubagent,
          primaryFile: s.primaryFile,
          peerAgyConvIds: agyPeers,
          taskId,
          owners: snap.fileOwners[f.path] ?? [],
          from,
          to,
          vault: targetVault,
        });
        if (targetVault.capturedTarget) return targetVault.capturedTarget;
      }
    }
    return null;
  }

  function getDetail(taskId: string, from: number | null, to: number | null): TaskUsageDetail | null {
    return analyze(taskId, from, to)?.detail ?? null;
  }

  function getContent(
    taskId: string,
    ref: string,
    from: number | null,
    to: number | null,
    offset = 0,
    limit = DEFAULT_CONTENT_LIMIT,
  ): TaskUsageContentResponse | null {
    if (!/^c_[0-9a-f]{16}$/.test(ref)) return null;
    const safeOffset = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(MAX_CONTENT_LIMIT, Math.floor(limit)) : DEFAULT_CONTENT_LIMIT;

    const exactKey = `${taskId}|${from ?? ''}|${to ?? ''}`;
    let entry = cache.get(exactKey);
    if (!entry) {
      const rebuilt = analyze(taskId, from, to);
      if (!rebuilt) return null;
      entry = cache.get(exactKey);
    }
    const meta = entry?.vault.items.get(ref);
    if (!meta) return null;
    let text = meta.text;
    if (text === undefined) {
      // Content exceeded the 4MB in-memory vault budget: stream the single matching block on demand without retaining it.
      const onDemand = resolveOnDemandContent(taskId, ref, from, to);
      if (!onDemand || onDemand.text === undefined) return null;
      text = onDemand.text;
    }
    const sliceEnd = Math.min(meta.chars, safeOffset + safeLimit);
    const slice = text.slice(safeOffset, sliceEnd);
    const nextOffset = sliceEnd < meta.chars ? sliceEnd : null;
    return {
      ref,
      label: meta.label,
      kind: meta.kind,
      text: slice,
      chars: meta.chars,
      offset: safeOffset,
      nextOffset,
      truncated: nextOffset !== null,
    };
  }

  return { getDetail, getContent };
}

export type UsageDetailAnalyzer = ReturnType<typeof createUsageDetailAnalyzer>;
