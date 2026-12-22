import fs from 'node:fs';
import type { AgentKind } from '../shared/protocol.ts';
import { CARD_MAX, stripUnsafeControlChars } from '../shared/protocol.ts';
import { feedbackMatchesUserText } from '../shared/textMatch.ts';

const TAIL_BYTES = 1024 * 1024;

export interface AgyTurnMatch {
  reply: string;
  userStepIndex: number;
  replyStepIndex: number;
  fileSize: number;
}

function unwrapAgyUserRequest(raw: string): string {
  const cleaned = stripUnsafeControlChars(raw).trim();
  const m = cleaned.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : cleaned).trim();
}

// Strict turn-anchored agy transcript reader used by zero-hook fallback settlement.
// Requires the tail of the turn (starting at minByteOffset) to contain a matching USER_INPUT followed by a final
// DONE PLANNER_RESPONSE with non-empty text and no pending tool_calls, ensuring resumed sessions never bleed a prior turn.
export function readAgyCompletedTurnReply(opts: {
  transcriptPath: string;
  minByteOffset?: number;
  expectedUserText?: string;
}): AgyTurnMatch | null {
  const { transcriptPath, expectedUserText } = opts;
  const minOffset = Math.max(0, Math.floor(opts.minByteOffset ?? 0));
  let text: string;
  let size: number;
  let fd: number;
  try {
    fd = fs.openSync(transcriptPath, 'r');
  } catch {
    return null;
  }
  try {
    size = fs.fstatSync(fd).size;
    if (size <= minOffset) return null;
    const start = Math.max(minOffset, size - TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const got = fs.readSync(fd, buf, 0, len, start);
    text = buf.subarray(0, got).toString('utf8');
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }

  interface AgyStep {
    step_index?: unknown;
    source?: unknown;
    type?: unknown;
    status?: unknown;
    content?: unknown;
    tool_calls?: unknown;
    error?: unknown;
  }

  const nonEmptyLines = text.split('\n').map(l => l.trim()).filter(Boolean);
  if (nonEmptyLines.length === 0) return null;

  // Reject immediately if the trailing line is a torn/incomplete JSON write (e.g. a truncated ERROR_MESSAGE).
  try {
    const tailParsed = JSON.parse(nonEmptyLines[nonEmptyLines.length - 1]);
    if (!tailParsed || typeof tailParsed !== 'object') return null;
  } catch {
    return null;
  }

  const steps: AgyStep[] = [];
  for (let i = 0; i < nonEmptyLines.length; i++) {
    try {
      const parsed = JSON.parse(nonEmptyLines[i]) as AgyStep;
      if (parsed && typeof parsed === 'object') steps.push(parsed);
    } catch {
      // Only tolerate a cut first line when clamped by TAIL_BYTES; any later malformed line invalidates the slice.
      if (i > 0) return null;
    }
  }
  if (steps.length === 0) return null;

  // Reject if the latest step is still running/pending, errored, missing explicit DONE, or invoking tools.
  const last = steps[steps.length - 1];
  const lastType = typeof last.type === 'string' ? last.type : '';
  const lastStatus = typeof last.status === 'string' ? last.status : '';
  if (lastType === 'ERROR_MESSAGE') return null;
  if (typeof last.error === 'string' && last.error.trim()) return null;
  if (lastType !== 'PLANNER_RESPONSE') return null;
  if (lastStatus !== 'DONE') return null;
  if (Array.isArray(last.tool_calls) && last.tool_calls.length > 0) return null;
  if (typeof last.content !== 'string' || !last.content.trim()) return null;

  const replyIdx = typeof last.step_index === 'number' ? last.step_index : steps.length - 1;

  // Find the latest explicit user turn preceding this final reply inside this slice.
  let matchedUserStepIndex = -1;
  for (let i = steps.length - 2; i >= 0; i--) {
    const st = steps[i];
    if (st.type !== 'USER_INPUT' && st.source !== 'USER_EXPLICIT') continue;
    const idx = typeof st.step_index === 'number' ? st.step_index : i;
    if (expectedUserText && expectedUserText.trim()) {
      const userBody = typeof st.content === 'string' ? unwrapAgyUserRequest(st.content) : '';
      const want = stripUnsafeControlChars(expectedUserText).trim();
      if (!userBody || !feedbackMatchesUserText(want, userBody)) return null;
    }
    matchedUserStepIndex = idx;
    break;
  }
  if (matchedUserStepIndex < 0 || replyIdx <= matchedUserStepIndex) return null;

  return {
    reply: last.content,
    userStepIndex: matchedUserStepIndex,
    replyStepIndex: replyIdx,
    fileSize: size,
  };
}

// Returns true when the latest complete step in the current turn slice is an explicit error (so fallback stops retrying).
export function isAgyTranscriptTerminalError(transcriptPath: string, minByteOffset = 0): boolean {
  let fd: number;
  try { fd = fs.openSync(transcriptPath, 'r'); } catch { return false; }
  try {
    const size = fs.fstatSync(fd).size;
    const minOff = Math.max(0, Math.floor(minByteOffset));
    if (size <= minOff) return false;
    const start = Math.max(minOff, size - TAIL_BYTES);
    const buf = Buffer.allocUnsafe(size - start);
    const got = fs.readSync(fd, buf, 0, size - start, start);
    const lines = buf.subarray(0, got).toString('utf8').split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return false;
    const last = JSON.parse(lines[lines.length - 1]) as { type?: unknown; error?: unknown };
    return Boolean(last && (last.type === 'ERROR_MESSAGE' || (typeof last.error === 'string' && last.error.trim())));
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// Last line of an agy transcript (JSONL) that is a PLANNER_RESPONSE with text; tool-only steps have empty content.
function agyReply(transcriptPath: string): string | undefined {
  const fd = fs.openSync(transcriptPath, 'r');
  let text: string;
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    text = buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l) continue;
    let v: { type?: unknown; content?: unknown };
    try { v = JSON.parse(l); } catch { continue; } // a cut first line of the tail, or a torn write
    if (v && v.type === 'PLANNER_RESPONSE' && typeof v.content === 'string' && v.content.trim()) return v.content;
  }
  return undefined;
}

// Last line of a pi session JSONL that is an assistant message with text.
function piReply(transcriptPath: string): string | undefined {
  const fd = fs.openSync(transcriptPath, 'r');
  let text: string;
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    text = buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l) continue;
    let v: { type?: unknown; message?: { role?: unknown; content?: unknown } };
    try { v = JSON.parse(l); } catch { continue; }
    if (v?.type !== 'message' || v.message?.role !== 'assistant') continue;
    const c = v.message.content;
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (Array.isArray(c)) {
      const parts = c
        .filter((b): b is { type?: unknown; text?: unknown } => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text')
        .map((b) => (typeof b.text === 'string' ? b.text.trim() : ''))
        .filter(Boolean);
      if (parts.length) return parts.join('\n').trim();
    }
  }
  return undefined;
}

// The agent's last reply of a finished turn, from a Stop hook payload. Never throws.
export function lastReply(agent: AgentKind | string, payload: unknown): string | undefined {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  try {
    if (agent === 'agy') {
      if (p._synthetic === true && typeof p.last_assistant_message === 'string' && p.last_assistant_message.trim()) {
        return p.last_assistant_message;
      }
      return typeof p.transcriptPath === 'string' && p.transcriptPath ? agyReply(p.transcriptPath) : undefined;
    }
    const m = p.last_assistant_message;
    if (typeof m === 'string' && m.trim()) return m;
    if (agent === 'pi') {
      const tp = typeof p.transcript_path === 'string' ? p.transcript_path : (typeof p.transcriptPath === 'string' ? p.transcriptPath : '');
      return tp ? piReply(tp) : undefined;
    }
    return undefined;
  } catch (e) {
    console.warn(`[cards] 读取最后回复失败：${(e as Error).message}`);
    return undefined;
  }
}

export function capBody(body: string): string {
  return body.length > CARD_MAX ? body.slice(0, CARD_MAX) + '\n…（已截断）' : body;
}
