import { LIVE_GAP_MARK, type PtyLiveExtract } from '../../../shared/ptyLive.ts';

const MAX_STITCHED_CHARS = 64_000;
// ~400 ms of 50 ms samples: long enough to rule out a half-drawn ConPTY frame.
const RESYNC_AFTER_MISSES = 8;
const MIN_CAPTURED_ROWS = 5;
const MIN_CAPTURED_CHARS = 80;
const VOLATILE_ROWS = 3;

export interface LiveStitcher {
  /** `tool` identifies the running tool call. Rows without a visible anchor may be its output, so they are never joined. */
  push(ext: PtyLiveExtract, tool?: string | null): PtyLiveExtract;
  reset(): void;
}

const filledRows = (rows: string[]): number[] => rows.flatMap((row, i) => (row.trim() ? [i] : []));

/**
 * One paragraph can be taller than the screen: its start scrolls out while its end is still growing.
 * Returns where in `old` the visible part `cur` begins, or -1.
 */
function cutAndGrown(old: string, cur: string): number {
  const probe = cur.slice(0, 12);
  if (probe.length < 12) return -1;
  for (let at = old.indexOf(probe); at >= 0; at = old.indexOf(probe, at + 1)) {
    if (cur.startsWith(old.slice(at))) return at;
  }
  return -1;
}

/**
 * Joins the visible rows of a scrolled reply (`next`) onto the rows already captured (`prev`).
 * Returns null when the two do not overlap convincingly. Blank rows are ignored because repaints add and drop them,
 * and the last few captured rows may still have been changing.
 */
export function stitchLines(prev: string[], next: string[]): string[] | null {
  const a = filledRows(prev);
  const b = filledRows(next);
  if (b.length === 0) return null;
  let best = -1;
  let bestScore = 0;
  for (let p = 0; p < a.length; p++) {
    // Scrolling never removes captured rows, apart from a few that a repaint may drop at the end.
    if (p + b.length < a.length - VOLATILE_ROWS) continue;
    const span = Math.min(a.length - p, b.length);
    let evidence = 0;
    // Prefer the alignment that keeps every captured row, so repeated identical rows are not collapsed.
    let score = -Math.max(0, a.length - p - b.length);
    let ok = true;
    for (let i = 0; i < span; i++) {
      const old = prev[a[p + i]].trim();
      const cur = next[b[i]].trim();
      // The viewport can start halfway through a soft-wrapped row, and the last row may still be growing.
      const last = p + i === a.length - 1;
      const same = old === cur || (i === 0 && cur.length >= 4 && old.endsWith(cur)) || (last && cur.startsWith(old)) || (i === 0 && last && cutAndGrown(old, cur) >= 0);
      if (same) {
        // Table borders repeat, so they do not show that two rows are the same place.
        if (/[\p{L}\p{N}]/u.test(cur)) evidence += Math.min(old.length, cur.length);
        score++;
      } else if (i === 0 || p + i < a.length - VOLATILE_ROWS) {
        ok = false;
        break;
      } else {
        score -= 2;
      }
    }
    if (ok && evidence >= 8 && score > bestScore) {
      best = p;
      bestScore = score;
    }
  }
  if (best < 0) return null;
  const head = prev.slice(0, a[best]);
  const tail = next.slice(b[0]);
  const old = prev[a[best]].trim();
  const cur = tail[0].trim();
  if (old !== cur && old.endsWith(cur)) return [...head, prev[a[best]], ...tail.slice(1)];
  const cut = best === a.length - 1 && !cur.startsWith(old) ? cutAndGrown(old, cur) : -1;
  return cut >= 0 ? [...head, old.slice(0, cut) + cur, ...tail.slice(1)] : [...head, ...tail];
}

/** Keeps the whole reply on screen after its first rows scroll out of the terminal viewport. */
const MIN_REALIGN_ROWS = 3;
const MAX_LOST_SHARE = 0.25; // rows that a repaint garbled or that have grown since

/**
 * Fallback when `stitchLines` keeps failing because some rows were repainted differently (a half-drawn row, a table
 * whose columns changed width): continues from the first visible row that, with later rows, was captured in this order.
 */
function realign(prev: string[], next: string[]): string[] | null {
  const captured = prev.map((row) => row.trim());
  const visible = next.map((row) => row.trim());
  const telling = (row: string) => row.length >= 8 && /[\p{L}\p{N}]/u.test(row);
  for (let from = 0; from < visible.length; from++) {
    if (!telling(visible[from])) continue;
    const at = captured.lastIndexOf(visible[from]);
    if (at < 0) continue;
    let hits = 1;
    let pos = at;
    for (let i = from + 1; i < visible.length && hits < MIN_REALIGN_ROWS; i++) {
      const found = telling(visible[i]) ? captured.indexOf(visible[i], pos + 1) : -1;
      if (found < 0) continue;
      pos = found;
      hits++;
    }
    // Sections can share rows. If many captured rows are no longer visible, this is another place.
    const replaced = captured.slice(at).filter(telling);
    const kept = visible.slice(from);
    const lost = replaced.filter((row) => !kept.includes(row)).length;
    if (hits >= MIN_REALIGN_ROWS && lost <= replaced.length * MAX_LOST_SHARE) return [...prev.slice(0, at), ...next.slice(from)];
  }
  return null;
}

function capStitched(lines: string[]): string {
  const text = lines.join('\n');
  return text.length > MAX_STITCHED_CHARS ? `${text.slice(0, MAX_STITCHED_CHARS)}…` : text;
}

export function createLiveStitcher(): LiveStitcher {
  let lines: string[] | null = null;
  let misses = 0;
  let staleTool: string | null = null; // the reply appeared while this tool was still reported as running
  let painted = false;
  let sealed = false; // a tool ran after the reply; its output can stay on screen after the tool has finished
  const reset = () => {
    lines = null;
    misses = 0;
    staleTool = null;
    sealed = false;
  };
  return {
    reset,
    push(raw, tool = null) {
      if (raw.painted) painted = true;
      // Pi returns both fields when no block is visible. Without painted blocks, tool output would pile up as prose.
      const ext = raw.answerText && raw.continuation && !painted ? { ...raw, continuation: undefined } : raw;
      // Once that tool is over, the next tool call must seal the reply as usual.
      if (tool !== staleTool) staleTool = null;
      if (ext.boundary) {
        reset();
        return ext;
      }
      if (!ext.continuation) {
        if (ext.answerText) {
          const shown = ext.answerText.split('\n');
          if (!lines || !(shown[0].startsWith(lines[0]) || lines[0].startsWith(shown[0]))) staleTool = tool;
          lines = shown;
          misses = 0;
          sealed = false;
        }
        return ext;
      }
      const next = ext.continuation.split('\n');
      if (!lines) {
        if (ext.answerText) lines = next;
        return ext;
      }
      // A reply that filled the screen was captured nearly whole one sample ago; anything shorter was a stray fragment.
      // Rows are logical lines, so a few long paragraphs that wrap also count as a screenful.
      const captured = filledRows(lines).length;
      const chars = lines.join('').length;
      const fewRows = captured < MIN_CAPTURED_ROWS || captured * 2 < filledRows(next).length;
      const fragment = fewRows && (chars < MIN_CAPTURED_CHARS || chars * 2 < next.join('').length);
      if (tool && tool !== staleTool) sealed = true;
      if (tool || sealed) {
        if (!fragment) return { ...ext, answerText: capStitched(lines) };
        reset();
        return ext;
      }
      const joined = stitchLines(lines, next);
      if (joined) {
        lines = joined;
        misses = 0;
      } else if (fragment) {
        // Nothing connects the two, so do not show it; keep it briefly in case this frame was half drawn.
        if (++misses >= RESYNC_AFTER_MISSES) reset();
        return ext;
      } else if (++misses >= RESYNC_AFTER_MISSES) {
        // More than one screen arrived between two samples: mark the gap instead of freezing.
        lines = realign(lines, next) ?? (ext.fullscreen ? lines : [...lines, '', LIVE_GAP_MARK, '', ...next]);
        misses = 0;
      }
      return { ...ext, answerText: capStitched(lines) };
    },
  };
}

const BORDER_RE = /^\s*[┌├└][─┬┼┴]+[┐┤┘]\s*$/;
const ROW_RE = /^\s*│.*│\s*$/;
const CJK_RE = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function joinCell(a: string, b: string): string {
  if (!a || !b) return a || b;
  return CJK_RE.test(a[a.length - 1]) || CJK_RE.test(b[0]) ? a + b : `${a} ${b}`;
}

function tableToMarkdown(block: string[]): string[] {
  const groups: string[][][] = [];
  let current: string[][] | null = null;
  for (const line of block) {
    if (BORDER_RE.test(line)) {
      current = null;
      continue;
    }
    const cells = line.trim().slice(1, -1).split('│').map((c) => c.trim().replaceAll('|', '\\|'));
    if (current) current.push(cells);
    else groups.push((current = [cells]));
  }
  if (groups.length === 0) return [];
  const merge = (rows: string[][]) => rows.reduce((acc, row) => acc.map((c, i) => joinCell(c, row[i] ?? '')));
  // Borders between every body row mean each group is one (possibly wrapped) row; a single body group lists one row per line.
  const body = groups.length > 2
    ? groups.slice(1).map(merge)
    : (groups[1] ?? []).reduce<string[][]>((rows, row) => {
        if (rows.length > 0 && row[0] === '') rows[rows.length - 1] = merge([rows[rows.length - 1], row]);
        else rows.push(row);
        return rows;
      }, []);
  const fmt = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const header = merge(groups[0]);
  return ['', fmt(header), fmt(header.map(() => '---')), ...body.map(fmt), ''];
}

/** Rebuilds Markdown tables from the box-drawing tables a CLI paints on screen. */
export function liveTextToMarkdown(text: string): string {
  if (!text.includes('│')) return text;
  const out: string[] = [];
  let block: string[] = [];
  const flush = () => {
    if (block.length === 0) return;
    out.push(...(block.some((l) => BORDER_RE.test(l)) ? tableToMarkdown(block) : block));
    block = [];
  };
  let fence = ''; // opening marker of the current code fence
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark && !fence) fence = mark[1];
    else if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = '';
    if (!fence && (BORDER_RE.test(line) || ROW_RE.test(line))) {
      block.push(line);
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out.join('\n');
}
