import fs from 'node:fs';
import type { AgentKind } from '../shared/protocol.ts';
import { CARD_MAX } from '../shared/protocol.ts';

const TAIL_BYTES = 1024 * 1024;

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
