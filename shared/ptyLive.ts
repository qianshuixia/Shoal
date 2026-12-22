import type { AgentKind, InteractiveKey, LiveStreamTail, SessionActivity, SessionInfo, StreamBlock, StreamSubagent } from './protocol.ts';

export interface TermLineSample {
  startRow: number;
  text: string;
  muted?: boolean;
  /** True when a background color spans the whole row. Pi paints user messages and tool blocks this way, never replies. */
  filled?: boolean;
  /** True when the text after a leading prompt glyph (`>` / `❯` / `›`) is dim/muted placeholder text. */
  promptTextMuted?: boolean;
}

export interface XtermCellLike {
  isBgDefault?(): boolean;
  getChars(): string;
  isDim(): number | boolean;
  isItalic(): number | boolean;
  isInverse(): number | boolean;
  isFgRGB(): boolean;
  getFgColor(): number;
}

export interface XtermBufferLineLike {
  isWrapped: boolean;
  length: number;
  translateToString(trimRight?: boolean): string;
  getCell(x: number, cell?: XtermCellLike): XtermCellLike | undefined;
}

export interface XtermBufferLike {
  type: string;
  baseY: number;
  length: number;
  getLine(y: number): XtermBufferLineLike | undefined;
  getNullCell(): XtermCellLike;
}

// Reads ONLY the clean active viewport (`baseY..baseY+rows`) from an xterm.js / @xterm/headless buffer.
// Supports alternate screen buffers (e.g. Claude Code fullscreen mode `\x1b[?1049h`) so interactive TUI pickers
// remain visible while downstream extractors decide individually whether to consume alternate-screen frames.
// Guards against Windows ConPTY full-width space-padded rows and horizontal rules that falsely mark subsequent
// rows as `isWrapped = true`.
export function readTermBufferSnapshot(
  b: XtermBufferLike,
  rows: number,
): { lines: TermLineSample[]; isAlternate: boolean } {
  const isAlternate = b.type === 'alternate';
  const start = Math.max(0, b.baseY);
  const end = Math.min(b.length, start + rows);
  const lines: TermLineSample[] = [];
  const probe = b.getNullCell();

  const isCellMuted = (cell: XtermCellLike): boolean => {
    if (cell.isDim() || cell.isItalic()) return true;
    if (cell.isFgRGB()) {
      const c = cell.getFgColor();
      const r = (c >> 16) & 0xff;
      const g = (c >> 8) & 0xff;
      const bl = c & 0xff;
      const sat = Math.max(r, g, bl) - Math.min(r, g, bl);
      const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
      // Classify low-saturation gray (dark #9aa0a6 or Tokyo Night #565f89/#7e86ad) as muted,
      // without misclassifying colored Tokyo Night headings (#bb9af7) or code (#7aa2f7).
      if (sat < 48 && lum < 172) return true;
    }
    return false;
  };

  let prevContinues = false;
  for (let i = start; i < end; i++) {
    const line = b.getLine(i);
    if (!line) {
      prevContinues = false;
      continue;
    }
    const next = i + 1 < end ? b.getLine(i + 1) : undefined;
    const trimmed = line.translateToString(true);
    const trimmedRight = trimmed.trimEnd();
    const raw = !isAlternate && next?.isWrapped ? line.translateToString(false) : '';
    const trimmedNonEmpty = trimmedRight.trim();
    const continuesNext =
      !isAlternate &&
      !!next?.isWrapped &&
      trimmedNonEmpty.length > 0 &&
      !RULE_RE.test(trimmedNonEmpty) &&
      raw.length - trimmedRight.length <= 1;
    const text = continuesNext ? raw : trimmedRight;
    if (prevContinues && lines.length > 0) {
      lines[lines.length - 1].text += text;
      prevContinues = continuesNext;
      continue;
    }
    prevContinues = continuesNext;

    let muted = false;
    let promptTextMuted: boolean | undefined;
    const len = Math.min(line.length, 64);
    let firstX = -1;
    let firstCh = '';
    for (let x = 0; x < len; x++) {
      const cell = line.getCell(x, probe);
      if (!cell) continue;
      const ch = cell.getChars();
      if (!ch || ch === ' ' || ch === '\u00a0') continue;
      firstX = x;
      firstCh = ch;
      muted = isCellMuted(cell);
      break;
    }
    // For CLI prompt rows (`>`, `❯`, `›`), inspect text cells AFTER the prompt glyph (skipping any single
    // inverse-video cursor cell when followed by further text) so bright glyphs + dim placeholders are detected accurately.
    if (firstX >= 0 && (firstCh === '>' || firstCh === '❯' || firstCh === '›')) {
      let seenFirstAfter = false;
      let firstAfterMuted = false;
      let firstAfterInverse = false;
      for (let x = firstX + 1; x < len; x++) {
        const cell = line.getCell(x, probe);
        if (!cell) continue;
        const ch = cell.getChars();
        if (!ch || ch === ' ' || ch === '\u00a0') continue;
        const cellMuted = isCellMuted(cell);
        if (!seenFirstAfter) {
          seenFirstAfter = true;
          firstAfterMuted = cellMuted;
          firstAfterInverse = Boolean(cell.isInverse());
          if (!firstAfterInverse) {
            promptTextMuted = firstAfterMuted;
            break;
          }
        } else {
          // Second non-space char after an inverse cursor cell reveals whether the placeholder text is dim.
          promptTextMuted = cellMuted;
          break;
        }
      }
      if (seenFirstAfter && promptTextMuted === undefined) {
        promptTextMuted = firstAfterMuted;
      }
    }
    const hasBg = (x: number) => line.getCell(x, probe)?.isBgDefault?.() === false;
    const filled = line.length > 0 && hasBg(0) && hasBg(line.length - 1);
    lines.push({ startRow: i, text, muted, ...(filled ? { filled } : {}), ...(promptTextMuted !== undefined ? { promptTextMuted } : {}) });
  }
  while (lines.length > 0 && !lines[lines.length - 1].text.trim()) lines.pop();
  return { lines, isAlternate };
}

export interface PtyLiveSubagent {
  kind: 'subagent' | 'swarm';
  name: string;
  role?: string;
  model?: string;
  summary?: string;
  elapsedText?: string;
  status: 'running' | 'done' | 'error';
}

export interface PtyPromptDraft {
  text: string;
  multiline: boolean;
  hasOpaqueToken: boolean;
}

export interface PtyPromptState {
  found: boolean;
  draft: PtyPromptDraft | null;
}

export interface PtyQuestionOption {
  index: number;
  number?: string;
  label: string;
  description?: string;
  recommended?: boolean;
  selected: boolean;
  checked?: boolean;
  answered?: boolean;
  isWriteIn?: boolean;
  /** True when focusing this option directly activates an inline text input without Enter (e.g. Claude `Type something.`). */
  inlineWriteIn?: boolean;
  isSubmit?: boolean;
  isBack?: boolean;
}

export interface PtyQuestionAction {
  id: 'prev' | 'next' | 'confirm' | 'submit' | 'skip' | 'back' | 'cancel' | 'review';
  label: string;
  keyHint: string;
  key: InteractiveKey;
}

export interface PtyInteractivePrompt {
  mode: 'select' | 'multi' | 'write-in' | 'review';
  progress?: { current: number; total: number };
  title: string;
  subtitle?: string;
  options: PtyQuestionOption[];
  selectedIndex: number;
  writeInText?: string;
  /** Key to return from write-in mode to the option list without cancelling the dialog (`'up'` for Claude inline write-in). */
  writeInBackKey?: 'esc' | 'up';
  actions: PtyQuestionAction[];
  rawHint: string;
  rawLines: string[];
  fingerprint: string;
}

export interface PtyLiveExtract {
  thinkingText?: string;
  answerText?: string;
  spinnerText?: string;
  subagents?: PtyLiveSubagent[];
  /**
   * Visible reply rows when the reply's first row has already scrolled above the viewport. The rows alone are not a
   * complete answer: `createLiveStitcher` joins them onto the text captured while the first row was still visible.
   */
  continuation?: string;
  /** Read from a fullscreen screen, which the user can scroll: rows that do not line up may be older text. */
  fullscreen?: boolean;
  /** Pi only: a painted block (user message or tool call) was visible, so this theme does paint them. */
  painted?: boolean;
  /** True when a turn/tool boundary is visible with no answer after it, so earlier captured text is finished. */
  boundary?: boolean;
}

export interface PtyBgTasksState {
  /** Number of active background shells/scripts/monitors observed in the CLI bottom status footer. */
  count: number;
  /** Concise matched footer label(s), e.g. "1 shell" or "2 shells · 1 monitor". */
  label?: string;
  /** True when the CLI's idle status footer was positively observed with zero background scripts/tasks. */
  footerClear: boolean;
}

const MAX_LIVE_TEXT = 16_000;

const capLive = (s: string, max = MAX_LIVE_TEXT): string =>
  s.length > max ? `${s.slice(0, max)}…` : s;

// Normalizes Markdown syntax away so PTY-rendered plain text cleanly matches committed transcript Markdown.
export function normForDedupe(s: string): string {
  return s
    .replace(/```[a-zA-Z0-9_-]*\n?/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/g, '$1')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t:-]*$/gm, ' ')
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, (row) => row.replaceAll('|', ' '))
    .replace(/[│┌┐└┘├┤┬┴┼─]/g, ' ')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const RULE_RE = /^[\s─━═\-]{10,}$/;
const EMBEDDED_RULE_RE = /[─━═]{10,}/;
// Table borders drawn by the CLIs. Kept in live answers so `liveTextToMarkdown` can rebuild the table.
const TABLE_BORDER_RE = /^[┌├└][─┬┼┴]+[┐┤┘]$/;
const BRAILLE_SPINNER_RE = /^([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷])(?:\s+(.*))?$/;
const STEP_PREFIX_RE = /^\d+\/\d+\s+steps?\s*·\s*/i;
const CLAUDE_SPINNER_RE = /^([✢✳✶✻✽·*⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷])\s+(.+)$/;
const GENERIC_SPINNER_RE =
  /^(?:Generating|Loading|Thinking|Working|Running(?:\s+command)?|Editing(?:\s+files)?|Reading|Searching|Waiting|Planning|Processing|Analyzing|Compacting|Executing|Finishing)\b/i;
const TIP_LINE_RE = /^(?:└\s*)?Tip:\s|^(?:Use\s+\/[a-z0-9_-]+\b|Press\s+(?:ctrl\+|esc|tab|enter)\b)/i;
const AGY_STATS_RE = /^\d+(?:\.\d+)?[smhk]?\s+in\s*\|/i;
const PI_FOOTER_STATS_RE = /(?:↑\d[\d.]*[kM]?\s+↓\d[\d.]*[kM]?|\b\d+(?:\.\d+)?%\/\d+[kM]?\b(?:\s+\(auto\))?)/;
const PI_HINT_RE = /^(?:ctrl\+c to clear|ctrl\+d to exit|alt\+enter|shift\+tab to cycle)/i;
const AGY_PROMO_RE = /^┃(?:\s|$)/;
const AGY_PLACEHOLDER_PROMPT_RE = /^>\s+(?:Auto mode:|Plan mode:|Type a message|Ask anything)/i;
const AGY_TODO_LINE_RE = /^(?:⎿\s+)?[✓✔●○✗✕⊘–-]\s+\S/;
const FOOTER_NOISE_RE =
  /(esc to (cancel|interrupt|dismiss)|for shortcuts|ctrl\+o to|Tip:\s|context left|auto\s*·\s*Gemini|Gemini\s+\d|\b\d+(?:\.\d+)?\s+(?:Neon|Carbon|Hydrogen|Pro|Flash)\s*·\s*(?:low|medium|high|xhigh|max)\b|Claude\s+|Auto-accept|bypass permissions|accept edits on|plan mode on|↓\s+to\s+manage|^\s*\d+\s+background\s+terminals?\s+running\s*·|Effort set to\b|[●○]\s+(?:Running|Editing|Loading|Working)\b)/i;
const AGY_MARKER_RE = /^[▸▾○●◆◇✓✗]\s/;
const AGY_BANNER_RE = /^(?:[▄▀█░▒▓\s]{3,}|Antigravity CLI\s|\S+@\S+\s*\()/;
const AGY_SUBAGENT_BAR_WITH_META_RE = /^([●○◉◐◓◑◒✓✗!⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷])\s+(Agent|Swarm)\((.+)\)\s*·\s*(.+)$/;
const AGY_SUBAGENT_BAR_PLAIN_RE = /^([●○◉◐◓◑◒✓✗!⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷])\s+(Agent|Swarm)\(([^)]+)\)\s*$/;
const SUBAGENT_ELAPSED_RE = /\s*·\s*(\d+(?:h\d+m|m\d+s|m|s))\s*$/;
const MENU_OPTION_RE = /^[>❯›][\s\u00a0]+\d+[.)](?:\s|$)/;
const OPAQUE_TOKEN_RE = /\[(?:Image|Pasted text|Attachment|File)\s*#?\d*[^\]]*\]/i;
const CLAUDE_PLACEHOLDER_RE = /^❯[\s\u00a0]+Try\s+"/i;
const CODEX_PLACEHOLDER_RE = /^›[\s\u00a0]+(?:Improve documentation|Summarize recent commits|Explain this codebase|Write tests|Find and fix|Ask Codex|Type a message)/i;
const PROMPT_FOOTER_EXTRA_RE = /^(?:\?\s+for\s+shortcuts|shift\+tab\b|\d+%\s+context\s+left\b|press\s+esc\b)/i;
const OUTPUT_STOP_RE = /^(?:[●⏺•▸▾✓✗]\s|reply:|FAKE AGENT\b|Allow\?|Do you (?:want|trust)\b|Press Enter\b|Hooks need review\b|Interrupted$|Escaped$|RESUMED\b)/i;
const CLI_INTERRUPTED_PREFIX_RE = /^(?:[⎿└][\s\u00a0]+Interrupted(?:[\s\u00a0]|·|$)|■[\s\u00a0]+Conversation\b)/i;
const CODEX_INTERRUPTED_KNOWN_FULL_RE =
  /^■[\s\u00a0]+Conversation interrupted[\s\u00a0]*[-–—·][\s\u00a0]*(?:use \/feedback if something went wrong|tell the model what to do differently)\.?$/i;
const CLI_INTERRUPTED_LINE_RE =
  /^(?:[⎿└][\s\u00a0]+Interrupted[\s\u00a0]*·[\s\u00a0]*What should (?:Antigravity CLI|Claude) do instead\?|■[\s\u00a0]+Conversation interrupted(?:\s*[-–—·].*)?)$/i;
const CLAUDE_TOOL_HEADER_RE =
  /^[⏺●]\s+(?:[A-Z][A-Za-z0-9_]*\(|(?:Reading|Searching(?:\s+for)?|Running|Editing|Writing|Updating|Fetching|Exploring|Listing|Deleting|Moving|Copying|Checking|Waiting|Ran|Read|Edited|Wrote|Searched)\s+\d+\s+(?:files?|shell\s+commands?|commands?|patterns?|matches?|tools?|agents?|tasks?|directories|lines?)(?:\s*·\s*\d+\s+(?:failed|errors?|warnings?))?…?$)/;

// Matches a 1..3-line CLI interrupted banner (supporting both word-boundary wraps and mid-word hard wraps).
function matchWrappedCliInterrupted(lines: TermLineSample[], startIdx: number): number {
  const norm = (i: number) => lines[i].text.replace(/\u00a0/g, ' ').trim();
  const first = norm(startIdx);
  if (!first) return -1;
  // For Codex banners, prefer consuming the full wrapped suffix (`... went` + `wrong`) before falling back to line 0.
  if (/^■[\s\u00a0]+Conversation\b/i.test(first)) {
    for (let span = Math.min(3, lines.length - startIdx); span >= 2; span--) {
      const parts: string[] = [];
      let valid = true;
      for (let k = 0; k < span; k++) {
        const t = norm(startIdx + k);
        if (!t) {
          valid = false;
          break;
        }
        parts.push(t);
      }
      if (!valid) continue;
      const cands = span === 2
        ? [parts[0] + parts[1], `${parts[0]} ${parts[1]}`]
        : [
            parts[0] + parts[1] + parts[2],
            `${parts[0]} ${parts[1]}${parts[2]}`,
            `${parts[0]}${parts[1]} ${parts[2]}`,
            `${parts[0]} ${parts[1]} ${parts[2]}`,
          ];
      if (cands.some((c) => CODEX_INTERRUPTED_KNOWN_FULL_RE.test(c))) return startIdx + span - 1;
    }
  }
  if (CLI_INTERRUPTED_LINE_RE.test(first)) return startIdx;
  if (!CLI_INTERRUPTED_PREFIX_RE.test(first)) return -1;
  for (let span = 2; span <= 3 && startIdx + span <= lines.length; span++) {
    const parts: string[] = [];
    let valid = true;
    for (let k = 0; k < span; k++) {
      const t = norm(startIdx + k);
      if (!t) {
        valid = false;
        break;
      }
      parts.push(t);
    }
    if (!valid) break;
    const cands = span === 2
      ? [parts[0] + parts[1], `${parts[0]} ${parts[1]}`]
      : [
          parts[0] + parts[1] + parts[2],
          `${parts[0]} ${parts[1]}${parts[2]}`,
          `${parts[0]}${parts[1]} ${parts[2]}`,
          `${parts[0]} ${parts[1]} ${parts[2]}`,
        ];
    if (cands.some((c) => CLI_INTERRUPTED_LINE_RE.test(c))) return startIdx + span - 1;
  }
  return -1;
}

// Parses agy's live bottom subagent status line, e.g.:
// `● Agent(gemini-reviewer: E-⑧ 首领破绽节奏只读评审员) · Gemini 4 Neon   The inconsistent break dama... · 3m48s`
export function parsePtySubagentLine(raw: string): PtyLiveSubagent | null {
  const t = raw.trim();
  if (!t || t.includes('(ctrl+o') || t.includes(')(')) return null;
  const m = AGY_SUBAGENT_BAR_WITH_META_RE.exec(t) ?? AGY_SUBAGENT_BAR_PLAIN_RE.exec(t);
  if (!m) return null;
  const dot = m[1];
  const kind: 'subagent' | 'swarm' = m[2].toLowerCase() === 'swarm' ? 'swarm' : 'subagent';
  const inside = m[3].trim();
  if (!inside) return null;
  const colon = inside.indexOf(':');
  const name = colon >= 0 ? inside.slice(0, colon).trim() || inside : inside;
  const role = colon >= 0 ? inside.slice(colon + 1).trim() || undefined : undefined;

  let rest = (m[4] ?? '').trim();
  let elapsedText: string | undefined;
  const em = SUBAGENT_ELAPSED_RE.exec(rest);
  if (em) {
    elapsedText = em[1];
    rest = rest.slice(0, em.index).trim();
  }
  let model: string | undefined;
  let summary: string | undefined;
  if (rest) {
    const gapSplit = rest.split(/\s{2,}/);
    if (gapSplit.length >= 2) {
      model = gapSplit[0].trim() || undefined;
      summary = gapSplit.slice(1).join(' ').trim() || undefined;
    } else if (rest.includes(' · ')) {
      const parts = rest.split(/\s+·\s+/);
      model = parts[0].trim() || undefined;
      summary = parts.slice(1).join(' · ').trim() || undefined;
    } else if (/^(?:Gemini|Claude|GPT|o\d|Qwen|DeepSeek|Kimi)/i.test(rest)) {
      model = rest;
    } else {
      summary = rest;
    }
  }
  const status: PtyLiveSubagent['status'] = dot === '✓' ? 'done' : (dot === '✗' || dot === '!') ? 'error' : 'running';
  return {
    kind,
    name,
    ...(role ? { role } : {}),
    ...(model ? { model } : {}),
    ...(summary ? { summary } : {}),
    ...(elapsedText ? { elapsedText } : {}),
    status,
  };
}

function cleanSpinnerMessage(raw: string): { spinnerText?: string; thinkingText?: string } {
  const msg = raw.trim();
  if (!msg || EMBEDDED_RULE_RE.test(msg)) return {};
  const withoutSteps = msg.replace(STEP_PREFIX_RE, '').trim();
  const effective = withoutSteps || msg;
  const isGeneric = GENERIC_SPINNER_RE.test(effective) || /^\d+\/\d+\s+steps?$/i.test(effective);
  return {
    spinnerText: effective,
    ...(!isGeneric && effective.length >= 3 ? { thinkingText: effective } : {}),
  };
}

function isChromeLine(agent: AgentKind, raw: string): boolean {
  const t = raw.trim();
  if (!t) return true;
  if (RULE_RE.test(t) || EMBEDDED_RULE_RE.test(t)) return true;
  if (TIP_LINE_RE.test(t) || FOOTER_NOISE_RE.test(t) || CLI_INTERRUPTED_LINE_RE.test(t)) return true;
  if (agent === 'agy' && (AGY_STATS_RE.test(t) || AGY_MARKER_RE.test(t) || AGY_BANNER_RE.test(t))) return true;
  if (agent === 'pi' && (PI_FOOTER_STATS_RE.test(t) || PI_HINT_RE.test(t))) return true;
  if ((agent === 'agy' || agent === 'fake') && (AGY_PROMO_RE.test(t) || AGY_PLACEHOLDER_PROMPT_RE.test(t) || AGY_TODO_LINE_RE.test(t))) return true;
  if (BRAILLE_SPINNER_RE.test(t)) return true;
  if (agent === 'claude' && CLAUDE_SPINNER_RE.test(t)) return true;
  if ((agent === 'agy' || agent === 'fake') && (t === '>' || /^>\s*$/.test(t))) return true;
  if (agent === 'claude' && (t === '❯' || /^❯\s*$/.test(t))) return true;
  if (agent === 'codex' && (t === '›' || /^›\s*$/.test(t))) return true;
  return false;
}

// Paragraph breaks and table borders look like chrome but carry the reply's layout.
function keepAnswerLayoutLine(raw: string, out: string[]): boolean {
  if (out.length === 0) return false;
  const t = raw.trim();
  if (!t) {
    out.push('');
    return true;
  }
  if (!TABLE_BORDER_RE.test(t)) return false;
  out.push(raw.replace(/^ {2}/, ''));
  return true;
}

// Claude Code frames its input box with rules and prints the user's own status line (any text) below it.
// Returns the row where that area starts, so none of it is mistaken for reply text.
function claudeComposerTop(lines: TermLineSample[]): number {
  for (let i = lines.length - 1; i > 0 && i >= lines.length - 24; i--) {
    if (!/^\s*❯/.test(lines[i].text) || !RULE_RE.test(lines[i - 1].text.trim())) continue;
    if (lines.slice(i + 1).some((l) => RULE_RE.test(l.text.trim()))) return i - 1;
  }
  return lines.length;
}

// `✻ Noodling… (4m 20s · ↓ 9.1k tokens)` at column 0. Replies are always indented, so this cannot be a list item.
const CLAUDE_STATUS_ROW_RE = /^[✢✳✶✻✽·*]\s+\S.*…/;

/** Row just below the status line, so that the tips and task list hanging under it do not count as reply text, or -1. */
function claudeStatusTop(lines: TermLineSample[], end: number): number {
  for (let i = end - 1; i >= 0 && i >= end - 30; i--) {
    if (/^[⏺●]/.test(lines[i].text)) break;
    if (CLAUDE_STATUS_ROW_RE.test(lines[i].text)) return i + 1;
  }
  return -1;
}

const CLAUDE_TOOL_SUMMARY_RE =
  /^ {2}(?:Ran|Read|Searched|Edited|Wrote|Created|Updated|Deleted|Moved|Copied|Listed|Fetched|Called|Used|Launched|Loaded|Found|Explored|Checked|Waited|Thought|Recalled|Queried)\b/;

// `  Running 1 shell command…`, `  Calling exa 3 times, running 2 shell commands…`
const CLAUDE_TOOL_RUNNING_RE =
  /^ {2}(?:(?:Running|Reading|Searching(?: for)?|Editing|Writing|Updating|Fetching|Listing|Launching|Using|Creating|Deleting) \d+ |Calling )\S.*…$/;
// Progress notes that Claude Code writes itself. They never reach the transcript, so they are shown as thinking.
const CLAUDE_PROGRESS_NOTE_RE = /(?:^|\s)·\s+summary\s*$/;
const CLAUDE_NOTICE_RE = /^[⏺●]\s+Background (?:command|task|agent) ".*" (?:completed|failed|stopped|was)\b/;

/**
 * Newer Claude Code groups tool calls under an indented, unmarked title: `  Running 2 shell commands…`, later `  Ran …`.
 * Tool bullets and `⎿` rows are painted dim, unlike a reply's bullet or a `⎿` quoted in a reply.
 */
function isClaudeToolRow(lines: TermLineSample[], i: number): boolean {
  if (lines[i].muted && /^(?:[⏺●]\s| {2,}⎿\s)/.test(lines[i].text)) return !CLI_INTERRUPTED_PREFIX_RE.test(lines[i].text.trim());
  if (!/^ {2}\S/.test(lines[i].text) || (i > 0 && lines[i - 1].text.trim())) return false;
  if (lines[i].muted && CLAUDE_TOOL_SUMMARY_RE.test(lines[i].text)) return true;
  if (CLAUDE_TOOL_RUNNING_RE.test(lines[i].text)) return true;
  const next = lines[i + 1]?.text ?? '';
  return lines[i + 1]?.muted !== false && /^ {2,}⎿\s{2}\S/.test(next) && !CLI_INTERRUPTED_PREFIX_RE.test(next.trim());
}

// Pure extractor operating on unwrapped lines from a clean live terminal buffer (browser xterm.js).
// Never scrapes alternate-screen interactive menus/pickers, and strictly filters TUI chrome, todolists & spinners.
export function extractPtyLiveFromLines(
  agent: AgentKind,
  lines: TermLineSample[],
  lastUserPrompt?: string,
  isAlternate = false,
): PtyLiveExtract {
  // Claude's fullscreen screen has the same layout as its normal one. Other CLIs only use it for pickers and pagers.
  if ((isAlternate && agent !== 'claude') || lines.length === 0) return {};

  // 1. Strip bottom TUI chrome (status footer, subagent bars, prompt box, promo banner, todolist panel, rules, tips, spinners).
  let end = lines.length;
  if (agent === 'claude') {
    end = claudeComposerTop(lines);
    const statusEnd = claudeStatusTop(lines, end);
    // The status line ends the conversation. Without it the fullscreen view is scrolled up and shows older replies.
    // An indented copy of it means the screen is garbled (truncated history, wrong width) until the next full repaint.
    if (isAlternate && (statusEnd < 0 || lines.some((l) => /^\s+[✢✳✶✻✽·]\s\S+…\s+\(/.test(l.text)))) return {};
    if (statusEnd >= 0) end = statusEnd;
  }
  let spinnerText: string | undefined;
  let spinnerThinking: string | undefined;
  const subagents: PtyLiveSubagent[] = [];
  let scanned = 0;

  while (end > 0 && scanned < 36) {
    const raw = lines[end - 1].text;
    const t = raw.trim();
    scanned++;
    if (!t) {
      end--;
      continue;
    }
    const subBar = parsePtySubagentLine(t);
    if (subBar) {
      subagents.unshift(subBar);
      end--;
      continue;
    }
    if (
      CLI_INTERRUPTED_LINE_RE.test(t) ||
      (end >= 2 && matchWrappedCliInterrupted(lines, end - 2) === end - 1) ||
      (end >= 3 && matchWrappedCliInterrupted(lines, end - 3) === end - 1)
    ) {
      break;
    }
    if (RULE_RE.test(t) || EMBEDDED_RULE_RE.test(t) || TIP_LINE_RE.test(t) || FOOTER_NOISE_RE.test(t)) {
      end--;
      continue;
    }
    if (agent === 'pi' && (PI_FOOTER_STATS_RE.test(t) || PI_HINT_RE.test(t))) {
      end--;
      continue;
    }
    if ((agent === 'agy' || agent === 'fake') && (AGY_PROMO_RE.test(t) || AGY_PLACEHOLDER_PROMPT_RE.test(t))) {
      end--;
      continue;
    }
    // Strip agy's live todolist panel (`  ⎿  ✓ ...` / `     ● ...` / `     ○ ...`) sitting right below the spinner!
    if ((agent === 'agy' || agent === 'fake') && /^\s{2,}/.test(raw) && AGY_TODO_LINE_RE.test(t)) {
      end--;
      continue;
    }
    if ((agent === 'agy' || agent === 'fake') && (t === '>' || /^>\s*$/.test(t))) {
      end--;
      continue;
    }
    if (agent === 'claude' && (t === '❯' || /^❯\s*$/.test(t))) {
      end--;
      continue;
    }
    if (agent === 'codex' && (t === '›' || /^›\s*$/.test(t))) {
      end--;
      continue;
    }
    const braille = BRAILLE_SPINNER_RE.exec(t);
    if (braille) {
      const parsed = cleanSpinnerMessage(braille[2] ?? '');
      if (parsed.spinnerText) spinnerText = parsed.spinnerText;
      if (parsed.thinkingText) spinnerThinking = parsed.thinkingText;
      end--;
      continue;
    }
    if (agent === 'claude') {
      const cs = CLAUDE_PROGRESS_NOTE_RE.test(t) ? null : CLAUDE_SPINNER_RE.exec(t);
      if (cs) {
        const parsed = cleanSpinnerMessage(cs[2] ?? '');
        if (parsed.spinnerText) spinnerText = parsed.spinnerText;
        if (parsed.thinkingText) spinnerThinking = parsed.thinkingText;
        end--;
        continue;
      }
    }
    break;
  }

  const subPatch = subagents.length > 0 ? { subagents } : {};
  // Never leak an active interactive question/choice TUI picker into live Markdown answer prose.
  if (extractPtyInteractivePrompt(agent, lines, isAlternate)) {
    return subPatch;
  }
  const body = lines.slice(0, end);
  if (body.length === 0) {
    return {
      ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
      ...(spinnerText ? { spinnerText } : {}),
      ...subPatch,
    };
  }

  const promptNorm = lastUserPrompt ? normForDedupe(lastUserPrompt) : '';
  const promptFirstLine = lastUserPrompt ? normForDedupe(lastUserPrompt.split(/\r?\n/)[0]).slice(0, 18) : '';

  if (agent === 'agy') {
    // Anchor at the latest tool/thought/stats marker or explicit user prompt line.
    let anchor = -1;
    for (let i = body.length - 1; i >= 0; i--) {
      const t = body[i].text.trim();
      if (!t) continue;
      if (AGY_MARKER_RE.test(t) || AGY_STATS_RE.test(t) || (!TABLE_BORDER_RE.test(t) && (RULE_RE.test(t) || EMBEDDED_RULE_RE.test(t))) || AGY_BANNER_RE.test(t)) {
        anchor = i + 1;
        break;
      }
      if (t.startsWith('> ')) {
        const lineAfter = normForDedupe(t.slice(2));
        if (!promptFirstLine || lineAfter.includes(promptFirstLine) || (lineAfter.length >= 6 && promptNorm.startsWith(lineAfter))) {
          anchor = i + 1;
          break;
        }
      }
    }
    const unanchored = anchor < 0;
    if (unanchored) anchor = 0;

    const mutedLines: string[] = [];
    const answerLines: string[] = [];
    const agySlice = body.slice(anchor);
    for (let i = 0; i < agySlice.length; i++) {
      const intEnd = matchWrappedCliInterrupted(agySlice, i);
      if (intEnd >= 0) {
        i = intEnd;
        continue;
      }
      const l = agySlice[i];
      const t = l.text.trim();
      if (keepAnswerLayoutLine(l.text, answerLines) || !t) continue;
      const sp = BRAILLE_SPINNER_RE.exec(t);
      if (sp) {
        const parsed = cleanSpinnerMessage(sp[2] ?? '');
        if (parsed.spinnerText) spinnerText = parsed.spinnerText;
        if (parsed.thinkingText) spinnerThinking = parsed.thinkingText;
        continue;
      }
      if (isChromeLine('agy', l.text)) continue;
      // Skip wrapped continuation lines of the user's own multi-line prompt.
      const lineNorm = normForDedupe(t);
      if (promptNorm && lineNorm.length >= 6 && promptNorm.includes(lineNorm)) continue;
      const cleaned = l.text.replace(/^ {2}/, '');
      // Dim/muted lines while a spinner is active are live thought previews, not primary answer prose.
      if (l.muted && answerLines.length === 0) {
        mutedLines.push(cleaned.trim());
      } else {
        answerLines.push(cleaned);
      }
    }

    const thinkingText = mutedLines.join('\n').trim() || spinnerThinking;
    const answerText = answerLines.join('\n').trim();
    if (unanchored) {
      return {
        ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
        ...(answerText ? { continuation: answerText } : {}),
        ...(spinnerText ? { spinnerText } : {}),
        ...subPatch,
      };
    }
    return {
      ...(thinkingText ? { thinkingText: capLive(thinkingText, 6_000) } : {}),
      ...(answerText ? { answerText: capLive(answerText) } : { boundary: true }),
      ...(spinnerText ? { spinnerText } : {}),
      ...subPatch,
    };
  }

  if (agent === 'claude') {
    let anchor = -1;
    for (let i = body.length - 1; i >= 0; i--) {
      const t = body[i].text.trim();
      if (isClaudeToolRow(body, i)) {
        // Every reply starts with its own bullet, so nothing below a tool call belongs to one yet.
        return {
          boundary: true,
          ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
          ...(spinnerText ? { spinnerText } : {}),
          ...subPatch,
        };
      }
      if (/^[⏺●]\s/.test(t)) {
        anchor = i;
        break;
      }
      // The user's own prompt is echoed at column 0; an indented `❯` is quoted inside the reply.
      if (/^❯\s+\S/.test(body[i].text)) {
        anchor = i + 1;
        break;
      }
    }
    const unanchored = anchor < 0;
    if (unanchored) anchor = 0;
    if (anchor >= body.length) {
      return {
        boundary: true,
        ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
        ...(spinnerText ? { spinnerText } : {}),
        ...subPatch,
      };
    }
    const first = body[anchor].text.trim();
    if (!unanchored && (CLAUDE_TOOL_HEADER_RE.test(first) || CLAUDE_NOTICE_RE.test(first))) {
      return {
        boundary: true,
        ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
        ...(spinnerText ? { spinnerText } : {}),
        ...subPatch,
      };
    }
    // Replies are indented, so a row at column 0 (`✻ Brewed for 7m`, `※ recap: …`) comes after the reply.
    const after = isAlternate ? body.findIndex((l, i) => i > anchor && /^\S/.test(l.text)) : -1;
    const claudeSlice = after < 0 ? body.slice(anchor) : body.slice(anchor, after);
    // Newer Claude Code titles a running tool with its description (`⏺ Running tests · 3s`), so the header alone looks
    // like prose. A tool call has an indented `⎿` result row below its title and command, with no blank row between.
    const firstBlank = claudeSlice.findIndex((l) => !l.text.trim());
    const belowTitle = claudeSlice.slice(1, firstBlank < 0 ? undefined : firstBlank);
    if (!unanchored && (
      belowTitle.some(({ text, muted }) => muted !== false && /^\s{2,}⎿\s{2}\S/.test(text) && !CLI_INTERRUPTED_PREFIX_RE.test(text.trim())) ||
      claudeSlice.some(({ text }) => text.trim() === '(ctrl+b to run in background)')
    )) {
      return {
        boundary: true,
        ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
        ...(spinnerText ? { spinnerText } : {}),
        ...subPatch,
      };
    }
    const linesOut: string[] = [];
    for (let i = 0; i < claudeSlice.length; i++) {
      const intEnd = matchWrappedCliInterrupted(claudeSlice, i);
      if (intEnd >= 0) {
        i = intEnd;
        continue;
      }
      if (keepAnswerLayoutLine(claudeSlice[i].text, linesOut)) continue;
      if ((i > 0 || !/^[⏺●]\s/.test(claudeSlice[i].text.trim())) && isChromeLine('claude', claudeSlice[i].text)) continue;
      linesOut.push(i === 0 ? claudeSlice[i].text.trim().replace(/^[⏺●]\s+/, '') : claudeSlice[i].text.replace(/^ {2}/, ''));
    }
    const answerText = linesOut.join('\n').trim();
    if (CLAUDE_PROGRESS_NOTE_RE.test(claudeSlice.findLast((l) => l.text.trim())?.text ?? '')) {
      const note = answerText.replace(CLAUDE_PROGRESS_NOTE_RE, '').trim();
      return {
        boundary: true,
        thinkingText: capLive(note, 6_000),
        ...(spinnerText ? { spinnerText } : {}),
        ...subPatch,
      };
    }
    return {
      ...(isAlternate ? { fullscreen: true } : {}),
      ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
      ...(answerText ? (unanchored ? { continuation: answerText } : { answerText: capLive(answerText) }) : {}),
      ...(spinnerText ? { spinnerText } : {}),
      ...subPatch,
    };
  }

  if (agent === 'codex') {
    let anchor = -1;
    for (let i = body.length - 1; i >= 0; i--) {
      const t = body[i].text.trim();
      if (/^[•]\s/.test(t)) {
        anchor = i;
        break;
      }
      if (/^›\s+\S/.test(t)) {
        anchor = i + 1;
        break;
      }
    }
    const unanchored = anchor < 0;
    if (unanchored) anchor = 0;
    if (anchor >= body.length) {
      return {
        boundary: true,
        ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
        ...(spinnerText ? { spinnerText } : {}),
        ...subPatch,
      };
    }
    const first = body[anchor].text.trim();
    if (!unanchored && /^•\s+(Ran|Explored|Edited|Created|Working|Thinking)\b/.test(first)) {
      return {
        boundary: true,
        ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
        ...(spinnerText ? { spinnerText } : {}),
        ...subPatch,
      };
    }
    const codexSlice = body.slice(anchor);
    const linesOut: string[] = [];
    for (let i = 0; i < codexSlice.length; i++) {
      const intEnd = matchWrappedCliInterrupted(codexSlice, i);
      if (intEnd >= 0) {
        i = intEnd;
        continue;
      }
      if (keepAnswerLayoutLine(codexSlice[i].text, linesOut)) continue;
      if ((i > 0 || !/^•\s/.test(codexSlice[i].text.trim())) && isChromeLine('codex', codexSlice[i].text)) continue;
      linesOut.push(i === 0 ? codexSlice[i].text.trim().replace(/^•\s+/, '') : codexSlice[i].text.replace(/^ {2}/, ''));
    }
    const answerText = linesOut.join('\n').trim();
    return {
      ...(spinnerThinking ? { thinkingText: spinnerThinking } : {}),
      ...(answerText ? (unanchored ? { continuation: answerText } : { answerText: capLive(answerText) }) : {}),
      ...(spinnerText ? { spinnerText } : {}),
      ...subPatch,
    };
  }

  if (agent === 'pi') {
    let anchor = 0;
    let unanchored = true;
    const painted = body.some((l) => l.filled);
    for (let i = body.length - 1; i >= 0; i--) {
      const t = body[i].text.trim();
      if (!t && !body[i].filled) continue;
      if (body[i].filled || (promptFirstLine && normForDedupe(t).includes(promptFirstLine))) {
        anchor = i + 1;
        unanchored = false;
        break;
      }
      if (!TABLE_BORDER_RE.test(t) && (RULE_RE.test(t) || EMBEDDED_RULE_RE.test(t))) {
        anchor = i + 1;
        unanchored = false;
        break;
      }
    }
    const mutedLines: string[] = [];
    const answerLines: string[] = [];
    const piSlice = body.slice(anchor);
    for (let i = 0; i < piSlice.length; i++) {
      const intEnd = matchWrappedCliInterrupted(piSlice, i);
      if (intEnd >= 0) {
        i = intEnd;
        continue;
      }
      const l = piSlice[i];
      if (keepAnswerLayoutLine(l.text, answerLines)) continue;
      if (isChromeLine('pi', l.text)) continue;
      if (l.muted && answerLines.length === 0) {
        mutedLines.push(l.text.trim());
      } else {
        answerLines.push(l.text);
      }
    }
    const thinkingText = mutedLines.join('\n').trim() || spinnerThinking;
    const answerText = answerLines.join('\n').trim();
    return {
      ...(thinkingText ? { thinkingText: capLive(thinkingText) } : {}),
      ...(answerText
        ? { answerText: capLive(answerText), ...(unanchored ? { continuation: answerText } : {}) }
        : unanchored ? {} : { boundary: true }),
      ...(painted ? { painted } : {}),
      ...(spinnerText ? { spinnerText } : {}),
      ...subPatch,
    };
  }

  if (agent === 'fake') {
    let anchor = 0;
    for (let i = body.length - 1; i >= 0; i--) {
      const t = body[i].text.trim();
      if (t.startsWith('> ') || AGY_MARKER_RE.test(t)) {
        anchor = i + 1;
        break;
      }
    }
    let fakeThinking = spinnerThinking;
    const answerLines: string[] = [];
    const fakeSlice = body.slice(anchor);
    for (let i = 0; i < fakeSlice.length; i++) {
      const intEnd = matchWrappedCliInterrupted(fakeSlice, i);
      if (intEnd >= 0) {
        i = intEnd;
        continue;
      }
      const l = fakeSlice[i];
      const t = l.text.trim();
      if (keepAnswerLayoutLine(l.text, answerLines)) continue;
      if (!t || AGY_MARKER_RE.test(t) || TIP_LINE_RE.test(t) || FOOTER_NOISE_RE.test(t) || RULE_RE.test(t) || CLI_INTERRUPTED_LINE_RE.test(t)) continue;
      if (t.startsWith('thinking:')) {
        fakeThinking = t.slice('thinking:'.length).trim();
        continue;
      }
      const sp = BRAILLE_SPINNER_RE.exec(t);
      if (sp) {
        const msg = (sp[2] ?? '').trim();
        if (msg && !GENERIC_SPINNER_RE.test(msg)) fakeThinking = msg;
        continue;
      }
      answerLines.push(l.text.replace(/^ {2}/, ''));
    }
    const answerText = answerLines.join('\n').trim();
    return {
      ...(fakeThinking ? { thinkingText: fakeThinking } : {}),
      ...(answerText ? { answerText: capLive(answerText) } : {}),
      ...(spinnerText ? { spinnerText } : {}),
      ...subPatch,
    };
  }

  return subPatch;
}

function isPromptFooterLine(raw: string): boolean {
  const t = raw.trim();
  if (!t) return true;
  if (parsePtySubagentLine(t)) return true;
  if (FOOTER_NOISE_RE.test(t) || TIP_LINE_RE.test(t) || AGY_PROMO_RE.test(t) || PROMPT_FOOTER_EXTRA_RE.test(t)) return true;
  if (BRAILLE_SPINNER_RE.test(t)) return true;
  return false;
}

const NUMBERED_ITEM_RE = /^\s*(?:[>❯›][\s\u00a0]+)?(\d+)[.)]\s+\S/;
const BARE_NUMBERED_ITEM_RE = /^(?:\s+|[>❯›][\s\u00a0]+)(\d+)[.)]\s*$/;

function isInteractiveMenuSlice(slice: TermLineSample[], inFramedBox: boolean): boolean {
  const firstNorm = slice[0].text.replace(/\u00a0/g, ' ').trimStart();
  if (!MENU_OPTION_RE.test(firstNorm)) return false;
  // Outside a framed composer box, any leading `❯ 1. ...` / `> 1. ...` is treated conservatively as a menu.
  if (!inFramedBox) return true;
  // Inside a framed composer box (`──── ... ────`), a single numbered line like `> 1. Write the tests`
  // is a real user draft unless followed by consecutive numbered menu options (`2. ...`).
  if (slice.length >= 2) {
    for (let i = 1; i < slice.length; i++) {
      const norm = slice[i].text.replace(/\u00a0/g, ' ');
      const m =
        NUMBERED_ITEM_RE.exec(norm) ??
        (i + 1 < slice.length && slice[i + 1].text.replace(/\u00a0/g, ' ').trim()
          ? BARE_NUMBERED_ITEM_RE.exec(norm)
          : null);
      if (m && m[1] === '2') return true;
    }
  }
  return false;
}

function parsePromptLines(
  agent: AgentKind,
  slice: TermLineSample[],
  glyph: '>' | '❯' | '›',
  inFramedBox = false,
): PtyPromptState {
  const trimmed = [...slice];
  while (trimmed.length > 0 && !trimmed[0].text.replace(/\u00a0/g, ' ').trim()) trimmed.shift();
  while (trimmed.length > 0 && !trimmed[trimmed.length - 1].text.replace(/\u00a0/g, ' ').trim()) trimmed.pop();
  if (trimmed.length === 0) return { found: false, draft: null };

  const first = trimmed[0];
  const firstNorm = first.text.replace(/\u00a0/g, ' ').trimStart();
  if (!firstNorm.startsWith(glyph)) return { found: false, draft: null };
  if (isInteractiveMenuSlice(trimmed, inFramedBox)) return { found: false, draft: null };

  const afterGlyph = firstNorm.slice(glyph.length);
  // Real prompts are either bare glyph or glyph followed by whitespace.
  if (afterGlyph.length > 0 && afterGlyph[0] !== ' ') return { found: false, draft: null };
  const firstBody = afterGlyph.startsWith(' ') ? afterGlyph.slice(1) : afterGlyph;

  if (trimmed.length === 1) {
    if (!firstBody.trim()) return { found: true, draft: null };
    if (first.promptTextMuted === true) return { found: true, draft: null };
    // Never misclassify explicitly bright user text (`promptTextMuted === false`, e.g. user literally typing
    // "Type a message") as a muted CLI placeholder; only apply placeholder regexes when muted or style is unknown.
    if (first.promptTextMuted !== false) {
      if ((agent === 'agy' || agent === 'fake') && AGY_PLACEHOLDER_PROMPT_RE.test(firstNorm)) return { found: true, draft: null };
      if (agent === 'claude' && CLAUDE_PLACEHOLDER_RE.test(firstNorm)) return { found: true, draft: null };
      if (agent === 'codex' && CODEX_PLACEHOLDER_RE.test(firstNorm)) return { found: true, draft: null };
    }
  }

  const outLines = [
    firstBody.trimEnd(),
    ...trimmed.slice(1).map((l) => l.text.replace(/\u00a0/g, ' ').replace(/^ {2}/, '').trimEnd()),
  ];
  while (outLines.length > 0 && !outLines[outLines.length - 1].trim()) outLines.pop();
  const text = outLines.join('\n');
  if (!text.trim()) return { found: true, draft: null };
  return {
    found: true,
    draft: {
      text,
      multiline: outLines.length > 1,
      hasOpaqueToken: OPAQUE_TOKEN_RE.test(text),
    },
  };
}

// Reads the active bottom CLI composer box from a live xterm.js viewport snapshot.
// Returns `{ found: true, draft: null }` when the prompt is definitely visible and empty/placeholder-only,
// `{ found: true, draft }` when unsent user text is present, or `{ found: false, draft: null }` when obscured.
export function extractPtyPromptState(
  agent: AgentKind,
  lines: TermLineSample[],
  isAlternate = false,
): PtyPromptState {
  if (isAlternate || lines.length === 0) return { found: false, draft: null };
  const glyph: '>' | '❯' | '›' = agent === 'claude' ? '❯' : agent === 'codex' ? '›' : '>';

  // 1. Strip bottom status/shortcut/subagent footer rows beneath the input box.
  let end = lines.length;
  let scanned = 0;
  while (end > 0 && scanned < 20) {
    const raw = lines[end - 1].text;
    const t = raw.trim();
    scanned++;
    if (!t || isPromptFooterLine(raw)) {
      end--;
      continue;
    }
    break;
  }
  if (end <= 0) return { found: false, draft: null };

  // 2. Framed input box (agy & claude): bounded by two horizontal rules (`────`), supporting tall multi-line drafts.
  if (RULE_RE.test(lines[end - 1].text.trim())) {
    const bottomRule = end - 1;
    let topRule = -1;
    for (let i = bottomRule - 1; i >= Math.max(0, bottomRule - 64); i--) {
      if (RULE_RE.test(lines[i].text.trim())) {
        topRule = i;
        break;
      }
    }
    if (topRule >= 0 && topRule < bottomRule - 1) {
      const box = parsePromptLines(agent, lines.slice(topRule + 1, bottomRule), glyph, true);
      if (box.found) return box;
    }
    // Single rule directly beneath an unframed prompt: step past it for the unframed check below.
    end = bottomRule;
  }

  // 3. Unframed bottom prompt (codex `›`, fake `>`, or partially scrolled agy/claude).
  const minScan = Math.max(0, end - 24);
  for (let i = end - 1; i >= minScan; i--) {
    const norm = lines[i].text.replace(/\u00a0/g, ' ').trimStart();
    if (!norm) continue;
    if (RULE_RE.test(norm) || EMBEDDED_RULE_RE.test(norm) || AGY_STATS_RE.test(norm) || OUTPUT_STOP_RE.test(norm) || CLI_INTERRUPTED_LINE_RE.test(norm)) {
      break;
    }
    if (norm.startsWith(glyph)) {
      if (norm.trim() === glyph && i > minScan) {
        const prevRaw = lines[i - 1].text.replace(/\u00a0/g, ' ');
        const prevNorm = prevRaw.trimStart();
        // A bare glyph immediately beneath an indented continuation line (`  ...`) belongs to an unframed multi-line
        // draft rather than a fresh empty prompt: keep scanning upward to the real opening prompt line.
        if (/^ {2,}\S/.test(prevRaw)) continue;
        // A bare glyph immediately beneath another non-empty glyph-prefixed line (e.g. `["› first line", "› "]`)
        // is ambiguous (could be a 2-line draft whose 2nd line starts with the glyph): never misclassify as empty!
        if (prevNorm.startsWith(glyph) && prevNorm.trim() !== glyph) return { found: false, draft: null };
      }
      const slice = lines.slice(i, end).filter((l) => !RULE_RE.test(l.text.trim()));
      return parsePromptLines(agent, slice, glyph, false);
    }
  }
  return { found: false, draft: null };
}

export function extractPtyPromptDraft(
  agent: AgentKind,
  lines: TermLineSample[],
  isAlternate = false,
): PtyPromptDraft | null {
  return extractPtyPromptState(agent, lines, isAlternate).draft;
}

const CLAUDE_BG_FOOTER_CHROME_RE = /(?:↓\s*to\s+manage|\bto\s+manage\b|\bto\s+view\b|bypass\s+permissions\s+on|accept\s+edits\s+on|auto-accept\s+edits\s+on|plan\s+mode\s+on|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts)/i;
const CLAUDE_IDLE_FOOTER_RE = /(?:bypass\s+permissions\s+on|accept\s+edits\s+on|auto-accept\s+edits\s+on|plan\s+mode\s+on|\?\s+for\s+shortcuts)/i;
const CLAUDE_BG_ITEM_RE = /\b(\d+)\s+(?:local\s+)?(shells?|bash(?:es)?|monitors?|background\s+tasks?|background\s+shells?|background\s+commands?|daemons?)\b/gi;
const CLAUDE_ANY_MANAGE_ITEM_RE = /(?:↓\s*to\s+manage|\b\d+\s+(?:local\s+)?(?:shells?|bash(?:es)?|monitors?|background\s+(?:tasks?|shells?|commands?)|daemons?|local\s+agents?|agents?)\b)/i;
const CODEX_BG_TERM_WITH_CHROME_RE = /^(\d+)\s+background\s+terminals?\s+running\s*·.*$/i;
const CODEX_BG_TERM_PLAIN_RE = /^(\d+)\s+background\s+terminals?\s+running$/i;
const AGY_BG_TASK_LINE_RE = /^(?:[●○◉▸]\s+)?(\d+)\s+background\s+(?:tasks?|shells?|commands?)(?:\s+(?:running|active))?(?:\s*·.*)?$/i;
const AGY_BG_RUNNING_LINE_RE = /^[●○◉◐◓◑◒⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\[\d{2}:\d{2}:\d{2}\]\s+(.+?)\s+running$/i;

// Reads background script/shell/monitor indicators from the live CLI status footer (below the input box).
// Runs in both `working` and idle (`needs_you`/`idle`) states so background scripts that outlive a turn remain visible.
export function extractPtyBgTasks(
  agent: AgentKind,
  lines: TermLineSample[],
  isAlternate = false,
): PtyBgTasksState {
  if (isAlternate || lines.length === 0) return { count: 0, footerClear: false };

  let count = 0;
  const labels: string[] = [];
  let sawIdleFooter = false;
  let sawAnyManageHint = false;

  // Locate a reliable composer/footer boundary so conversation prose or multi-line drafts can never trigger false positives.
  let minFooterIdx = 0;
  let codexHasActiveDraft = false;
  if (agent === 'agy' || agent === 'fake') {
    let lastPromptIdx = -1;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 36); i--) {
      const t = lines[i].text.replace(/\u00a0/g, ' ').trim();
      if (/^>(?:\s|$)/.test(t)) {
        lastPromptIdx = i;
        break;
      }
    }
    if (lastPromptIdx >= 0) {
      let bottomRuleIdx = -1;
      for (let i = lastPromptIdx + 1; i < lines.length; i++) {
        if (RULE_RE.test(lines[i].text.replace(/\u00a0/g, ' ').trim())) {
          bottomRuleIdx = i;
          break;
        }
      }
      // Strictly scan only below the framed composer bottom rule; if unframed or no prompt box, scan nothing.
      minFooterIdx = bottomRuleIdx >= 0 ? bottomRuleIdx + 1 : lines.length;
    } else {
      minFooterIdx = lines.length;
    }
  } else if (agent === 'codex') {
    let lastPromptIdx = -1;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 36); i--) {
      const t = lines[i].text.replace(/\u00a0/g, ' ').trimStart();
      if (/^›(?:\s|$)/.test(t)) {
        lastPromptIdx = i;
        break;
      }
    }
    if (lastPromptIdx < 0) {
      minFooterIdx = lines.length;
    } else {
      const promptLine = lines[lastPromptIdx];
      const promptNorm = promptLine.text.replace(/\u00a0/g, ' ').trim();
      codexHasActiveDraft =
        promptNorm !== '›'
        && !CODEX_PLACEHOLDER_RE.test(promptNorm)
        && !promptLine.promptTextMuted
        && !promptLine.muted;
      let cursor = lastPromptIdx + 1;
      if (codexHasActiveDraft) {
        // Advance past indented multi-line draft continuations (`  ...`) before scanning footer rows.
        while (cursor < lines.length) {
          const raw = lines[cursor].text.replace(/\u00a0/g, ' ');
          const trimmed = raw.trim();
          if (!trimmed) break;
          if (
            CODEX_BG_TERM_WITH_CHROME_RE.test(trimmed)
            || PROMPT_FOOTER_EXTRA_RE.test(trimmed)
            || /\bcontext\s+left\b/i.test(trimmed)
          ) {
            break;
          }
          if (/^ {2,}\S/.test(raw)) {
            cursor++;
            continue;
          }
          break;
        }
      }
      minFooterIdx = cursor;
    }
  }

  const maxScan = agent === 'claude' ? 12 : 10;
  let nonEmpty = 0;
  for (let i = lines.length - 1; i >= minFooterIdx && nonEmpty < maxScan; i--) {
    const raw = lines[i].text.replace(/\u00a0/g, ' ');
    const t = raw.trim();
    if (!t) continue;
    // Stop strictly at the composer boundary (horizontal rule for claude/codex, prompt glyph for all CLIs)
    // so regular conversation prose or multi-line drafts can never trigger false positives.
    if (agent !== 'agy' && agent !== 'fake' && RULE_RE.test(t)) break;
    if (agent === 'codex' && /^›(?:\s|$)/.test(t)) break;
    if ((agent === 'agy' || agent === 'fake') && /^>(?:\s|$)/.test(t)) break;
    if (agent === 'claude' && /^❯(?:\s|$)/.test(t)) break;
    if (RULE_RE.test(t)) continue;
    nonEmpty++;

    if (agent === 'claude') {
      if (!CLAUDE_BG_FOOTER_CHROME_RE.test(t)) continue;
      if (CLAUDE_IDLE_FOOTER_RE.test(t)) sawIdleFooter = true;
      if (CLAUDE_ANY_MANAGE_ITEM_RE.test(t)) sawAnyManageHint = true;
      CLAUDE_BG_ITEM_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = CLAUDE_BG_ITEM_RE.exec(t)) !== null) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > 0) {
          count += n;
          labels.push(`${n} ${m[2].toLowerCase()}`);
        }
      }
    } else if (agent === 'codex') {
      if (/\bcontext\s+left\b|\?\s+for\s+shortcuts/i.test(t)) sawIdleFooter = true;
      const cm = CODEX_BG_TERM_WITH_CHROME_RE.exec(t)
        ?? (!codexHasActiveDraft && (sawIdleFooter || !/^ {2,}\S/.test(raw)) ? CODEX_BG_TERM_PLAIN_RE.exec(t) : null);
      if (cm) {
        const n = Number(cm[1]);
        if (Number.isFinite(n) && n > 0) {
          count += n;
          labels.push(`${n} background terminal${n > 1 ? 's' : ''}`);
        }
      }
    } else if (agent === 'agy' || agent === 'fake') {
      const agyRun = AGY_BG_RUNNING_LINE_RE.exec(t);
      if (agyRun) {
        count += 1;
        labels.push(agyRun[1].trim());
        continue;
      }
      const am = AGY_BG_TASK_LINE_RE.exec(t);
      if (am) {
        const n = Number(am[1]);
        if (Number.isFinite(n) && n > 0) {
          count += n;
          labels.push(`${n} background task${n > 1 ? 's' : ''}`);
        }
        continue;
      }
      if (agent === 'fake' && CLAUDE_BG_FOOTER_CHROME_RE.test(t)) {
        CLAUDE_BG_ITEM_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = CLAUDE_BG_ITEM_RE.exec(t)) !== null) {
          if (m[2].toLowerCase().startsWith('background')) continue;
          const n = Number(m[1]);
          if (Number.isFinite(n) && n > 0) {
            count += n;
            labels.push(`${n} ${m[2].toLowerCase()}`);
          }
        }
      }
    }
  }

  return {
    count,
    ...(labels.length > 0 ? { label: labels.join(' · ') } : {}),
    footerClear: count === 0 && sawIdleFooter && !sawAnyManageHint,
  };
}

// ---- Live Interactive Question / Choice TUI Extractor ----
// Extracts active interactive question/choice pickers (e.g. agy `ask_question`, Claude `AskUserQuestion`,
// Codex `request_user_input`) directly from the browser's clean xterm.js viewport so Dialog mode renders a real
// interactive card instead of leaking raw TUI menus into LiveTail Markdown.

const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const PANEL_FRAME_TOP_RE = /^\s*[╭┌][─━═]+[╮┐]\s*$/;
const PANEL_FRAME_BOTTOM_RE = /^\s*[╰└][─━═]+[╯┘]\s*$/;
const QUESTION_HEADER_RE = /^Question\s+(\d+)\s*\/\s*(\d+)(?:\s*\([^)]*\))?\s*(?:[:：]\s*(.*))?$/i;
const PICKER_CURSOR_RE = /^(\s*)([>❯›▸▶→])(?:\s+(.*)|)$/;
const NUMBERED_OPT_RE = /^(\d+)[.)](?:\s+(?:(?:\[([ xX✓✔√])\]|([☐☑☒])|([✓✔√]))(?:\s+(.*?))?|(.*?)))?\s*$/;
const CHECKBOX_OPT_RE = /^(?:\[([ xX✓✔√])\]|([☐☑☒])|([✓✔√]))(?:\s+(?:(\d+)[.)](?:\s+(.*?))?|(.*?)))?\s*$/;
const RECOMMENDED_PREFIX_RE = /^(?:\(Recommended\)|[（(]推荐[）)]|\[Recommended\])\s*/i;
const RECOMMENDED_SUFFIX_RE = /\s*(?:\(Recommended\)|[（(]推荐[）)]|\[Recommended\])$/i;
const WRITE_IN_LABEL_RE = /^(?:write-in\b|other\b|type\s+something\b|type\s+your\s+(?:own\s+)?answer\b|custom\s+answer\b|其他[（(]?自定义|自定义回答)/i;
const STRUCTURAL_WRITE_IN_LABEL_RE = /^(?:write-in(?:\.{3}|…)?|type\s+your\s+(?:own\s+)?answer|custom\s+answer|自定义回答)\s*[:：]?$/i;
const CLAUDE_INLINE_WRITE_IN_RE = /^type\s+something\.?$/i;
const SUBMIT_LABEL_RE = /^(?:submit(?:\s+all|\s+answers)?|confirm\s*&?\s*submit|提交|全部提交)$/i;
const BACK_LABEL_RE = /^(?:back|go\s+back|return|返回)$/i;
const UNNUMBERED_ACTION_RE = /^(?:submit(?:\s+all|\s+answers)?|confirm(?:\s+all)?|proceed|back|go\s+back|return\s+to\s+the\s+first\s+unanswered\s+question|cancel|edit|review|skip|yes\b.*|no\b.*)$/i;
const CONTINUATION_BOUNDARY_ACTION_RE = /^(?:submit(?:\s+all|\s+answers)?|confirm(?:\s+all)?|back|go\s+back|cancel)$/i;
const REVIEW_TITLE_RE = /^(?:(?:review(?:\s+(?:your\s+)?answers|\s*&\s*submit)?|summary|submit\s+with\s+\d+\s+unanswered)\b|核对|确认提交)/i;
const CLAUDE_READY_SUBMIT_RE = /^ready\s+to\s+submit(?:\s+your\s+answers)?\??$/i;
const TAB_ICON_RE = '(?:\\[[ xX✓✔√]\\]|[☐☑☒✓✔√□■])';
const TAB_BAR_RE = new RegExp(`^(?:←\\s+)?(?:${TAB_ICON_RE}\\s+\\S+(?: \\S+)*(?:\\s{2,}${TAB_ICON_RE}\\s+\\S+(?: \\S+)*)+)(?:\\s+→)?$`);
const SINGLE_TAB_BADGE_RE = /^(?:\[[ xX✓✔√]\]|[☐☑☒□■])\s+\S+(?: \S+){0,3}$/;
const WRITE_IN_INPUT_LINE_RE = /^(?:>\s*|›\s*|❯\s*|│\s*)(.*)$/;
const CLAUDE_CHAT_OPTION_RE = /^(?:[>❯›▸▶]\s+)?(?:\d+[.)]\s+)?chat\s+about\s+this$/i;
const CODEX_NOTES_PROMPT_RE = /^(?:optionally,\s*add\s+details\s+in\s+notes(?:\s*\(tab\))?|type\s+your\s+answer(?:\s*\(optional\))?|add\s+notes|select\s+an\s+option\s+to\s+add\s+notes)$/i;

interface ParsedHintBar {
  raw: string;
  hasNavigate: boolean;
  prevKey?: 'left' | 'shift+tab';
  nextKey?: 'right' | 'tab';
  hasToggle: boolean;
  hasSelect: boolean;
  hasConfirm: boolean;
  hasSubmit: boolean;
  hasSkip: boolean;
  hasBack: boolean;
  hasCancel: boolean;
  hasReview: boolean;
  hasTabNotes: boolean;
  count: number;
}

function unboxPanelLine(raw: string): string {
  const norm = raw.replace(/\u00a0/g, ' ');
  return norm.replace(/^\s*[│┃║▏▎]\s?/, '').replace(/\s?[│┃║]\s*$/, '');
}

function joinWrappedLine(prev: string, next: string): string {
  const a = prev.trimEnd();
  const b = next.trimStart();
  if (!a) return b;
  if (!b) return a;
  const lastCh = a[a.length - 1];
  const firstCh = b[0];
  if (
    CJK_CHAR_RE.test(lastCh) ||
    CJK_CHAR_RE.test(firstCh) ||
    lastCh === '“' || lastCh === '‘' ||
    firstCh === '”' || firstCh === '’'
  ) {
    return a + b;
  }
  return `${a} ${b}`;
}

const HINT_GLOBAL_CHROME_RE = /\b(?:auto\s*·\s*Gemini|Gemini\s+\d|context\s+left|for\s+shortcuts|Auto-accept|bypass\s+permissions)\b/i;

function parseHintLineTokens(raw: string): ParsedHintBar | null {
  const t = raw.replace(/\u00a0/g, ' ').trim();
  if (!t || t.length > 260) return null;
  if (HINT_GLOBAL_CHROME_RE.test(t)) return null;
  // Strip leading/trailing bar separators produced when a narrow terminal hard-wraps a hint bar across lines.
  const stripped = t.replace(/^[·•|│]+\s*/, '').replace(/\s*[·•|│]+$/, '').trim();
  if (!stripped || /[.。!?;:]$/.test(stripped)) return null;

  const segments = stripped.split(/\s*(?:[·•|│]|\s{2,})\s*/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return null;

  let hasNavigate = false;
  let prevKey: 'left' | 'shift+tab' | undefined;
  let nextKey: 'right' | 'tab' | undefined;
  let hasToggle = false;
  let hasSelect = false;
  let hasConfirm = false;
  let hasSubmit = false;
  let hasSkip = false;
  let hasBack = false;
  let hasCancel = false;
  let hasReview = false;
  let hasTabNotes = false;

  // Every segment must be a compact anchored `<key> [to] <action>` hint token — never ordinary prose sentences.
  for (const seg of segments) {
    if (seg.length > 56) return null;
    if (/^--\s*(?:INSERT|NORMAL|VISUAL|REPLACE)\s*--$/i.test(seg)) {
      // Valid Claude Code vim-mode badge prefix in hint bar.
      continue;
    }
    if (/^(?:(?:tab\/)?(?:↑↓|↑\/↓|↓\/↑|j\/k|arrow\s*keys?)\s+(?:to\s+)?(?:navigate|move|select)|navigate\s+(?:↑↓|↑\/↓|↓\/↑))$/i.test(seg)) {
      hasNavigate = true;
      if (/^tab\//i.test(seg)) {
        prevKey ??= 'left';
        nextKey ??= 'right';
      }
    } else if (/^(?:←\/→|left\/right)\s+(?:to\s+)?(?:prev(?:ious)?\/next|next\/prev|back\/next|next\/back|questions?|switch(?:\s+questions?)?|navigate(?:\s+questions?)?|move|change(?:\s+questions?)?)$/i.test(seg)) {
      prevKey = 'left';
      nextKey = 'right';
    } else if (/^(?:←|left)\s+(?:to\s+)?(?:prev(?:ious)?|back|switch)$/i.test(seg)) {
      prevKey = 'left';
    } else if (/^shift\+tab\s+(?:to\s+)?(?:prev(?:ious)?|back|switch)$/i.test(seg)) {
      prevKey ??= 'shift+tab';
    } else if (/^(?:→|right)\s+(?:to\s+)?(?:next|switch)$/i.test(seg)) {
      nextKey = 'right';
    } else if (/^tab\s+(?:to\s+)?(?:next|switch(?:\s+questions?)?)$/i.test(seg)) {
      if (/switch\s+questions?/i.test(seg)) prevKey ??= 'shift+tab';
      nextKey ??= 'tab';
    } else if (/^(?:tab|n)\s+(?:to\s+)?add\s+notes(?:\s+or\s+esc\s+(?:to\s+)?clear\s+notes)?$/i.test(seg)) {
      hasTabNotes = true;
    } else if (/^space\s+(?:to\s+)?(?:toggle|select|check)$/i.test(seg)) {
      hasToggle = true;
    } else if (/^(?:space\/enter|enter\/space)\s+(?:to\s+)?(?:toggle|select)$/i.test(seg)) {
      hasToggle = true;
      hasSelect = true;
    } else if (/^enter\s+(?:to\s+)?(?:select|choose|edit|open)$/i.test(seg)) {
      hasSelect = true;
    } else if (/^enter\s+(?:to\s+)?(?:confirm|save|continue|done|next|send|apply|finish)$/i.test(seg)) {
      hasConfirm = true;
    } else if (/^enter\s+(?:to\s+)?submit(?:\s+(?:all|answer|answers))?$/i.test(seg)) {
      hasSubmit = true;
    } else if (/^esc\s+(?:to\s+)?skip$/i.test(seg)) {
      hasSkip = true;
    } else if (/^esc\s+(?:to\s+)?(?:back|go\s+back|return)$/i.test(seg)) {
      hasBack = true;
    } else if (/^(?:esc(?:ape)?(?:\/ctrl\+c)?|ctrl\+c)\s+(?:to\s+)?(?:cancel|close|interrupt|dismiss|discard|exit|skip(?:\s+setup)?)$/i.test(seg)) {
      hasCancel = true;
    } else if (/^ctrl\+r\s+(?:to\s+)?review(?:\s*(?:&|and)\s*submit)?$/i.test(seg)) {
      hasReview = true;
    } else if (/^ctrl\+g\s+(?:to\s+)?edit(?:\s+in\s+\S+(?:\s+\S+){0,4})?$/i.test(seg)) {
      // Valid external-editor shortcut segment (e.g. Claude `ctrl+g to edit in VS Code`).
    } else if (/^(?:shift\+enter|alt\+enter|ctrl\+j)\s+(?:to\s+)?(?:new\s*line|newline|insert\s+newline)$/i.test(seg)) {
      // Valid write-in multiline shortcut segment.
    } else if (/^[0-9][-–][0-9]\s+(?:to\s+)?(?:quick\s+)?(?:select|choose)$/i.test(seg)) {
      // Valid numeric quick-select shortcut segment.
    } else {
      return null;
    }
  }

  const count = [
    hasNavigate, !!prevKey, !!nextKey, hasToggle, hasSelect, hasConfirm, hasSubmit,
    hasSkip, hasBack, hasCancel, hasReview, hasTabNotes,
  ].filter(Boolean).length;
  if (count === 0) return null;

  return {
    raw: t,
    hasNavigate,
    prevKey,
    nextKey,
    hasToggle,
    hasSelect,
    hasConfirm,
    hasSubmit,
    hasSkip,
    hasBack,
    hasCancel,
    hasReview,
    hasTabNotes,
    count,
  };
}

function mergeParsedHints(parts: ParsedHintBar[]): ParsedHintBar | null {
  if (parts.length === 0) return null;
  let hasNavigate = false;
  let prevKey: 'left' | 'shift+tab' | undefined;
  let nextKey: 'right' | 'tab' | undefined;
  let hasToggle = false;
  let hasSelect = false;
  let hasConfirm = false;
  let hasSubmit = false;
  let hasSkip = false;
  let hasBack = false;
  let hasCancel = false;
  let hasReview = false;
  let hasTabNotes = false;

  for (const p of parts) {
    if (p.hasNavigate) hasNavigate = true;
    if (p.prevKey === 'left' || (!prevKey && p.prevKey)) prevKey = p.prevKey;
    if (p.nextKey === 'right' || (!nextKey && p.nextKey)) nextKey = p.nextKey;
    if (p.hasToggle) hasToggle = true;
    if (p.hasSelect) hasSelect = true;
    if (p.hasConfirm) hasConfirm = true;
    if (p.hasSubmit) hasSubmit = true;
    if (p.hasSkip) hasSkip = true;
    if (p.hasBack) hasBack = true;
    if (p.hasCancel) hasCancel = true;
    if (p.hasReview) hasReview = true;
    if (p.hasTabNotes) hasTabNotes = true;
  }

  const count = [
    hasNavigate, !!prevKey, !!nextKey, hasToggle, hasSelect, hasConfirm, hasSubmit,
    hasSkip, hasBack, hasCancel, hasReview, hasTabNotes,
  ].filter(Boolean).length;
  if (count < 2) return null;
  const hasActionVerb = hasNavigate || hasToggle || hasSelect || hasConfirm || hasSubmit || hasReview || hasSkip || hasBack || hasTabNotes;
  if (!hasActionVerb) return null;

  return {
    raw: parts.map((p) => p.raw).join(' '),
    hasNavigate,
    prevKey,
    nextKey,
    hasToggle,
    hasSelect,
    hasConfirm,
    hasSubmit,
    hasSkip,
    hasBack,
    hasCancel,
    hasReview,
    hasTabNotes,
    count,
  };
}

function matchHintWindow(texts: string[]): ParsedHintBar | null {
  // 1. Whole window joined with spaces (handles tokens broken across any line boundary in 1–3 wrapped rows).
  const whole = parseHintLineTokens(texts.join(' '));
  if (whole) {
    const merged = mergeParsedHints([whole]);
    if (merged) return merged;
  }
  // 2. Each row independently valid, merged together (handles multi-line wrapping without inter-line separators).
  const directParts: ParsedHintBar[] = [];
  for (const t of texts) {
    const p = parseHintLineTokens(t);
    if (!p) {
      directParts.length = 0;
      break;
    }
    directParts.push(p);
  }
  if (directParts.length === texts.length) {
    const merged = mergeParsedHints(directParts);
    if (merged) return merged;
  }
  // 3. Three-row window where one adjacent pair broke mid-token while the remaining row is complete.
  if (texts.length === 3) {
    const ab = parseHintLineTokens(`${texts[0]} ${texts[1]}`);
    const c = parseHintLineTokens(texts[2]);
    if (ab && c) {
      const merged = mergeParsedHints([ab, c]);
      if (merged) return merged;
    }
    const a = parseHintLineTokens(texts[0]);
    const bc = parseHintLineTokens(`${texts[1]} ${texts[2]}`);
    if (a && bc) {
      const merged = mergeParsedHints([a, bc]);
      if (merged) return merged;
    }
  }
  return null;
}

function cleanRecommended(raw: string): { label: string; recommended: boolean } {
  let label = raw.trim();
  let recommended = false;
  if (RECOMMENDED_PREFIX_RE.test(label)) {
    recommended = true;
    const stripped = label.replace(RECOMMENDED_PREFIX_RE, '').trim();
    if (stripped) label = stripped;
  } else if (RECOMMENDED_SUFFIX_RE.test(label)) {
    recommended = true;
    const stripped = label.replace(RECOMMENDED_SUFFIX_RE, '').trim();
    if (stripped) label = stripped;
  }
  return { label, recommended };
}

interface ParsedOptionStart {
  cursor: boolean;
  number?: string;
  explicitChecked?: boolean;
  bareCheckmark?: boolean;
  label: string;
  numbered: boolean;
}

function parseOptionStart(raw: string): ParsedOptionStart | null {
  const unboxed = unboxPanelLine(raw);
  if (!unboxed.trim()) return null;
  const indented = /^\s+/.test(unboxed);
  const cm = PICKER_CURSOR_RE.exec(unboxed);
  const cursor = !!cm;
  const body = (cm ? (cm[3] ?? '') : unboxed.trimStart()).trim();
  if (!body) return null;

  const nm = NUMBERED_OPT_RE.exec(body);
  if (nm) {
    const boxMark = nm[2] ?? nm[3];
    const explicitChecked = boxMark !== undefined ? boxMark !== ' ' && boxMark !== '☐' : undefined;
    const bareCheckmark = nm[4] !== undefined ? true : undefined;
    const label = (nm[5] ?? nm[6] ?? '').trim();
    // Guard bare numbered headers (`  2.`, `> 2.`, `2. [ ]`, `2. ✓`) against unindented wrapped prose lines like `2.`.
    if (!label && !cursor && explicitChecked === undefined && !bareCheckmark && !indented) return null;
    return {
      cursor,
      number: nm[1],
      ...(explicitChecked !== undefined ? { explicitChecked } : {}),
      ...(bareCheckmark ? { bareCheckmark: true } : {}),
      label,
      numbered: true,
    };
  }
  const cbm = CHECKBOX_OPT_RE.exec(body);
  if (cbm) {
    const boxMark = cbm[1] ?? cbm[2];
    const explicitChecked = boxMark !== undefined ? boxMark !== ' ' && boxMark !== '☐' : undefined;
    const bareCheckmark = cbm[3] !== undefined ? true : undefined;
    const label = (cbm[5] ?? cbm[6] ?? '').trim();
    if (!label && bareCheckmark && !cursor && !cbm[4]) return null;
    return {
      cursor,
      number: cbm[4],
      ...(explicitChecked !== undefined ? { explicitChecked } : {}),
      ...(bareCheckmark ? { bareCheckmark: true } : {}),
      label,
      numbered: !!cbm[4],
    };
  }
  return null;
}

function buildQuestionActions(
  hint: ParsedHintBar | null,
  mode: PtyInteractivePrompt['mode'],
  hasGlobalCancel: boolean,
): PtyQuestionAction[] {
  const actions: PtyQuestionAction[] = [];
  if (hint?.prevKey) {
    actions.push({
      id: 'prev',
      label: '上一题',
      keyHint: hint.prevKey === 'shift+tab' ? 'Shift+Tab' : '←',
      key: hint.prevKey,
    });
  }
  if (hint?.nextKey) {
    actions.push({
      id: 'next',
      label: '下一题',
      keyHint: hint.nextKey === 'tab' ? 'Tab' : '→',
      key: hint.nextKey,
    });
  }
  if (mode === 'multi') {
    actions.push({ id: 'confirm', label: '确认本题', keyHint: 'Enter', key: 'enter' });
  } else if (mode === 'review' && (hint?.hasSubmit || hint?.hasConfirm)) {
    actions.push({ id: 'submit', label: '提交全部', keyHint: 'Enter', key: 'enter' });
  }
  if (hint?.hasReview) actions.push({ id: 'review', label: '核对提交', keyHint: 'Ctrl+R', key: 'ctrl+r' });
  if (hint?.hasSkip) {
    actions.push({ id: 'skip', label: '跳过', keyHint: 'Esc', key: 'esc' });
  } else if (hint?.hasBack) {
    actions.push({ id: 'back', label: '返回', keyHint: 'Esc', key: 'esc' });
  } else if (hint?.hasCancel || hasGlobalCancel) {
    actions.push({ id: 'cancel', label: '取消', keyHint: 'Esc', key: 'esc' });
  }
  return actions;
}

// Claude Code's `✔ Submit` review tab in fullscreen mode renders `Review your answers` + summary bullets +
// `Ready to submit your answers?` + `❯ 1. Submit answers` / `  2. Cancel` with NO trailing shortcut hint line.
// Detect this exact structural screen strictly so Dialog mode stays interactive through final submission while
// still rejecting ordinary Markdown replies.
function detectClaudeReviewHint(lines: TermLineSample[], end: number): ParsedHintBar | null {
  let i = end - 1;
  while (i >= 0 && !unboxPanelLine(lines[i].text).trim()) i--;
  if (i < 0) return null;

  const optsRev: ParsedOptionStart[] = [];
  let firstOptRow = i;
  while (i >= 0 && optsRev.length < 6) {
    const t = unboxPanelLine(lines[i].text).trim();
    if (!t) break;
    const opt = parseOptionStart(lines[i].text);
    if (!opt || !opt.numbered || !opt.label) break;
    optsRev.push(opt);
    firstOptRow = i;
    i--;
  }
  if (optsRev.length < 2) return null;
  const opts = optsRev.reverse();
  let cursorCount = 0;
  let hasSubmitOpt = false;
  for (let k = 0; k < opts.length; k++) {
    if (Number(opts[k].number) !== k + 1) return null;
    if (opts[k].cursor) cursorCount++;
    if (SUBMIT_LABEL_RE.test(cleanRecommended(opts[k].label).label)) hasSubmitOpt = true;
  }
  if (cursorCount !== 1 || !hasSubmitOpt) return null;

  let hasTabBar = false;
  let hasReviewTitle = false;
  let hasReadySubmit = false;
  const minScan = Math.max(0, firstOptRow - 48);
  for (let r = firstOptRow - 1; r >= minScan; r--) {
    const raw = lines[r].text;
    const t = unboxPanelLine(raw).trim();
    if (!t) continue;
    if (RULE_RE.test(t) || EMBEDDED_RULE_RE.test(t) || PANEL_FRAME_TOP_RE.test(raw)) break;
    if (
      (AGY_MARKER_RE.test(t) || AGY_STATS_RE.test(t) || AGY_BANNER_RE.test(t) || OUTPUT_STOP_RE.test(t) || CLI_INTERRUPTED_LINE_RE.test(t)) &&
      !/^\s+(?:[│┃║▏▎]\s*)?●\s/.test(raw)
    ) {
      break;
    }
    if (TAB_BAR_RE.test(t)) hasTabBar = true;
    if (REVIEW_TITLE_RE.test(t)) hasReviewTitle = true;
    if (CLAUDE_READY_SUBMIT_RE.test(t)) hasReadySubmit = true;
  }

  if (!((hasTabBar && (hasReviewTitle || hasReadySubmit)) || (hasReviewTitle && hasReadySubmit))) {
    return null;
  }
  return {
    raw: '',
    hasNavigate: true,
    ...(hasTabBar ? { prevKey: 'left' as const, nextKey: 'right' as const } : {}),
    hasToggle: false,
    hasSelect: true,
    hasConfirm: false,
    hasSubmit: true,
    hasSkip: false,
    hasBack: false,
    hasCancel: true,
    hasReview: false,
    hasTabNotes: false,
    count: hasTabBar ? 6 : 4,
  };
}

// Extracts an active interactive question/choice TUI picker from the browser's live xterm.js viewport.
// Allows alternate-screen buffers for fullscreen TUIs (`claude` `"tui": "fullscreen"` / `codex` / `fake`) while
// returning `null` for `agy` alternate screens, normal CLI prompts, or ordinary output.
export function extractPtyInteractivePrompt(
  agent: AgentKind,
  lines: TermLineSample[],
  isAlternate = false,
): PtyInteractivePrompt | null {
  const allowsAlternate = agent === 'claude' || agent === 'codex' || agent === 'fake';
  if ((isAlternate && !allowsAlternate) || lines.length === 0) return null;

  // 1. Strip bottom global chrome (blank rows, status/model footers, subagent bars, closing frame/rules)
  //    while preserving any single-line or narrow-wrapped interactive navigation hint bar.
  let end = lines.length;
  let scanned = 0;
  let hint: ParsedHintBar | null = null;
  const hintRowIndices: number[] = [];
  let hasGlobalCancel = false;
  let sawPiStatsFooter = false;

  while (end > 0 && scanned < 24) {
    const raw = lines[end - 1].text;
    const unboxed = unboxPanelLine(raw);
    const t = unboxed.trim();
    scanned++;
    if (!t) {
      end--;
      continue;
    }
    if (parsePtySubagentLine(t)) {
      end--;
      continue;
    }
    // Try matching the longest valid contiguous shortcut hint window (3 -> 2 -> 1 rows) so narrow-screen
    // 2–3 line wrapped hint bars are consumed completely without leaving line 1 inside `slice`.
    let matchedWindow: { parsed: ParsedHintBar; rows: number[] } | null = null;
    for (let k = Math.min(3, end); k >= 1; k--) {
      const rows: number[] = [];
      const texts: string[] = [];
      let contiguous = true;
      for (let r = end - k; r < end; r++) {
        const rt = unboxPanelLine(lines[r].text).trim();
        if (!rt) {
          contiguous = false;
          break;
        }
        rows.push(r);
        texts.push(rt);
      }
      if (!contiguous) continue;
      const parsed = matchHintWindow(texts);
      if (parsed) {
        matchedWindow = { parsed, rows };
        break;
      }
    }
    if (matchedWindow) {
      hint = matchedWindow.parsed;
      hintRowIndices.push(...matchedWindow.rows);
      end = matchedWindow.rows[0];
      break;
    }
    if (RULE_RE.test(t) || PANEL_FRAME_BOTTOM_RE.test(raw)) {
      end--;
      continue;
    }
    if (FOOTER_NOISE_RE.test(t) || TIP_LINE_RE.test(t) || AGY_PROMO_RE.test(t) || PROMPT_FOOTER_EXTRA_RE.test(t)) {
      if (/\besc to cancel\b/i.test(t)) hasGlobalCancel = true;
      end--;
      continue;
    }
    if (BRAILLE_SPINNER_RE.test(t)) {
      end--;
      continue;
    }
    if (agent === 'pi') {
      if (PI_FOOTER_STATS_RE.test(t) || PI_HINT_RE.test(t)) {
        if (PI_FOOTER_STATS_RE.test(t)) sawPiStatsFooter = true;
        end--;
        continue;
      }
      // Pi's default footer renders `pwd (branch)` immediately below the selector's closing rule and above `↑.. ↓..`.
      if (sawPiStatsFooter && end - 2 >= 0 && RULE_RE.test(unboxPanelLine(lines[end - 2].text).trim())) {
        end--;
        continue;
      }
    }
    // Strip agy's live todolist panel (`  ⎿  ✓ ...` / `     ● ...` / `     ○ ...`) if rendered below the hint bar.
    if ((agent === 'agy' || agent === 'fake') && /^\s{2,}/.test(raw) && AGY_TODO_LINE_RE.test(t)) {
      end--;
      continue;
    }
    break;
  }

  // A live interactive shortcut hint bar is mandatory (except Claude's structural `Review your answers` /
  // `Ready to submit your answers?` Submit screen which omits the hint line): ordinary Markdown replies
  // (e.g. `Question 1/2:` + blockquote `> 1. JSON` + `  2. YAML`) must NEVER be swallowed as an interactive picker.
  if (end > 0 && !hint && (agent === 'claude' || agent === 'fake')) {
    hint = detectClaudeReviewHint(lines, end);
  }
  if (end <= 0 || !hint) return null;

  // 2. Locate the top boundary of the interactive panel (bounded by horizontal rule, box top, or CLI output anchor).
  const minStart = Math.max(0, end - 64);
  let start = minStart;
  for (let i = end - 1; i >= minStart; i--) {
    const raw = lines[i].text;
    const unboxed = unboxPanelLine(raw);
    const t = unboxed.trim();
    if (!t) continue;
    if (RULE_RE.test(t) || EMBEDDED_RULE_RE.test(t) || PANEL_FRAME_TOP_RE.test(raw)) {
      // Claude Code draws an internal horizontal divider right above its trailing `N. Chat about this` / `Chat about this`
      // option; do NOT treat that internal divider as the top border of the interactive panel.
      if (RULE_RE.test(t)) {
        const belowNonEmpty: string[] = [];
        for (let j = i + 1; j < end && belowNonEmpty.length <= 3; j++) {
          const bt = unboxPanelLine(lines[j].text).trim();
          if (bt) belowNonEmpty.push(bt);
        }
        if (belowNonEmpty.length >= 1 && belowNonEmpty.length <= 2 && belowNonEmpty.some((bt) => CLAUDE_CHAT_OPTION_RE.test(bt))) {
          continue;
        }
      }
      start = i + 1;
      break;
    }
    if (AGY_MARKER_RE.test(t) || AGY_STATS_RE.test(t) || AGY_BANNER_RE.test(t) || OUTPUT_STOP_RE.test(t) || CLI_INTERRUPTED_LINE_RE.test(t)) {
      // Do not truncate indented leading-checkmark options (`  ✓ 1. Option` / `  ✓ Option`) or Claude Review
      // summary bullets (` ● <question>` / ` │ ● <question>`) as column-0 CLI output markers.
      const isIndentedOption = /^\s+/.test(unboxed) && !!parseOptionStart(raw);
      const isIndentedReviewBullet = (agent === 'claude' || agent === 'fake') && /^\s+(?:[│┃║▏▎]\s*)?●\s/.test(raw);
      if (!isIndentedOption && !isIndentedReviewBullet) {
        start = i + 1;
        break;
      }
    }
    if (QUESTION_HEADER_RE.test(t)) {
      start = i;
      // Preserve a Claude-style multi-question tab header immediately above the Question line when present.
      if (i > minStart && TAB_BAR_RE.test(unboxPanelLine(lines[i - 1].text).trim())) {
        start = i - 1;
      }
      break;
    }
  }

  const slice = lines.slice(start, end);
  while (slice.length > 0 && !unboxPanelLine(slice[0].text).trim()) slice.shift();
  while (slice.length > 0 && !unboxPanelLine(slice[slice.length - 1].text).trim()) slice.pop();
  if (slice.length === 0) return null;

  // 3. Scan for numbered / checkbox option groups; prefer the bottom-most group that holds the TUI selection cursor
  //    so numbered summary lines in a Review screen (`1. Q1: ...`) never shadow `> Submit All` / `Back` below.
  interface RawOpt {
    rowIdx: number;
    cursor: boolean;
    number?: string;
    explicitChecked?: boolean;
    bareCheckmark?: boolean;
    label: string;
    description?: string;
    numbered: boolean;
  }

  let rawOpts: RawOpt[] = [];
  let firstOptIdx = -1;
  let lastOptEndIdx = -1;

  const isWriteInHint = !!hint && !hint.hasNavigate && !hint.hasTabNotes && (hint.hasSubmit || hint.hasConfirm) && (hint.hasBack || hint.hasCancel);

  let curOpts: RawOpt[] = [];
  let curFirst = -1;
  let curLast = -1;
  const commitGroup = () => {
    if (curOpts.length > 0 && curOpts.some((o) => o.cursor)) {
      rawOpts = curOpts;
      firstOptIdx = curFirst;
      lastOptEndIdx = curLast;
    }
    curOpts = [];
    curFirst = -1;
    curLast = -1;
  };

  for (let i = 0; i < slice.length; i++) {
    const sample = slice[i];
    const unboxed = unboxPanelLine(sample.text);
    const t = unboxed.trim();
    if (!t || RULE_RE.test(t)) {
      // Keep the active option group open across a blank separator line or Claude's internal horizontal divider
      // above `N. Chat about this` when the next non-empty line directly continues this option sequence.
      let keepsGroup = false;
      if (curOpts.length > 0) {
        let nextIdx = i + 1;
        while (nextIdx < slice.length) {
          const nt = unboxPanelLine(slice[nextIdx].text).trim();
          if (nt && !RULE_RE.test(nt)) break;
          nextIdx++;
        }
        if (nextIdx < slice.length) {
          const nextTrim = unboxPanelLine(slice[nextIdx].text).trim();
          const nextOpt = parseOptionStart(slice[nextIdx].text);
          if (nextOpt) {
            const lastOpt = curOpts[curOpts.length - 1];
            if (nextOpt.numbered && lastOpt.numbered) {
              keepsGroup = Number(nextOpt.number) === Number(lastOpt.number) + 1;
            } else if (
              !nextOpt.numbered &&
              !lastOpt.numbered &&
              nextOpt.explicitChecked !== undefined &&
              lastOpt.explicitChecked !== undefined
            ) {
              keepsGroup = true;
            }
          } else if (RULE_RE.test(t) && CLAUDE_CHAT_OPTION_RE.test(nextTrim)) {
            keepsGroup = true;
          }
        }
      }
      if (!keepsGroup) commitGroup();
      continue;
    }
    let parsed = parseOptionStart(sample.text);
    // Claude Code's preview layout renders an unnumbered `Chat about this` option below a horizontal divider.
    if (!parsed && curOpts.length > 0 && CLAUDE_CHAT_OPTION_RE.test(t)) {
      const cm = PICKER_CURSOR_RE.exec(unboxed);
      parsed = {
        cursor: !!cm,
        label: (cm ? (cm[3] ?? '') : t).trim(),
        numbered: false,
      };
    }
    // A bare option header (`  2.` / `> 2.` / `  2. [ ]` / `  2. ✓` produced when a TUI word-wraps a long
    // CJK/unbroken label onto the next row) is only valid when non-empty continuation text follows on `i + 1`.
    if (parsed && !parsed.label) {
      const nextSample = i + 1 < slice.length ? slice[i + 1] : undefined;
      const nextUnboxed = nextSample ? unboxPanelLine(nextSample.text) : '';
      const nextTrim = nextUnboxed.trim();
      const hasNextText =
        !!nextTrim &&
        !PICKER_CURSOR_RE.test(nextUnboxed) &&
        !WRITE_IN_INPUT_LINE_RE.test(nextTrim) &&
        !parseOptionStart(nextSample!.text) &&
        !TAB_BAR_RE.test(nextTrim) &&
        !QUESTION_HEADER_RE.test(nextTrim) &&
        !REVIEW_TITLE_RE.test(nextTrim);
      if (!hasNextText) parsed = null;
    }
    if (parsed) {
      if (parsed.numbered) {
        const expected = curOpts.length === 0 ? 1 : Number(curOpts[curOpts.length - 1].number) + 1;
        const got = Number(parsed.number);
        if (got !== expected) {
          commitGroup();
          if (got !== 1) continue;
        }
      }
      if (curFirst < 0) curFirst = i;
      curOpts.push({ rowIdx: i, ...parsed });
      curLast = i;
      continue;
    }
    if (curOpts.length > 0) {
      const prev = curOpts[curOpts.length - 1];
      const isCursorOrPrompt = PICKER_CURSOR_RE.test(unboxed);
      const prevTrimmed = prev.label.trim();
      const prevHasBodyLabel =
        prevTrimmed.length > 0 &&
        !(RECOMMENDED_PREFIX_RE.test(prevTrimmed) && !prevTrimmed.replace(RECOMMENDED_PREFIX_RE, '').trim());
      const prevCleanLabel = cleanRecommended(prev.label).label;
      const prevIsWriteIn = prevHasBodyLabel && WRITE_IN_LABEL_RE.test(prevCleanLabel);
      const isIndented = /^\s+/.test(unboxed);
      const isBoundaryLine =
        isCursorOrPrompt ||
        CODEX_NOTES_PROMPT_RE.test(t) ||
        (isWriteInHint && prevIsWriteIn) ||
        (!isIndented &&
          (prevIsWriteIn ||
            (prevHasBodyLabel && CONTINUATION_BOUNDARY_ACTION_RE.test(t)) ||
            TAB_BAR_RE.test(t) ||
            QUESTION_HEADER_RE.test(t) ||
            REVIEW_TITLE_RE.test(t) ||
            (prevHasBodyLabel && STRUCTURAL_WRITE_IN_LABEL_RE.test(t)) ||
            WRITE_IN_INPUT_LINE_RE.test(t)));
      if (isBoundaryLine) {
        commitGroup();
        continue;
      }
      if (prevHasBodyLabel && sample.muted && (/^\s{2,}/.test(unboxed) || prev.description !== undefined)) {
        prev.description = prev.description ? joinWrappedLine(prev.description, t) : t;
      } else {
        // Accept both indented and narrow-screen hard-wrapped unindented continuations inside a hint-verified panel.
        prev.label = joinWrappedLine(prev.label, t);
      }
      curLast = i;
    }
  }
  commitGroup();

  // Fallback for unnumbered cursor action rows (e.g. Review screen: `> Submit All` / `  Back`) when a hint bar is present.
  if (rawOpts.length === 0 && hint) {
    let cursorRow = -1;
    for (let i = slice.length - 1; i >= 0; i--) {
      const unboxed = unboxPanelLine(slice[i].text);
      const cm = PICKER_CURSOR_RE.exec(unboxed);
      if (cm && UNNUMBERED_ACTION_RE.test((cm[3] ?? '').trim())) {
        cursorRow = i;
        break;
      }
    }
    if (cursorRow >= 0) {
      let blockStart = cursorRow;
      while (blockStart > 0) {
        const u = unboxPanelLine(slice[blockStart - 1].text).trim();
        if (!u || !UNNUMBERED_ACTION_RE.test(u.replace(/^[>❯›▸▶→]\s+/, ''))) break;
        blockStart--;
      }
      let blockEnd = cursorRow;
      while (blockEnd + 1 < slice.length) {
        const u = unboxPanelLine(slice[blockEnd + 1].text).trim();
        if (!u || !UNNUMBERED_ACTION_RE.test(u.replace(/^[>❯›▸▶→]\s+/, ''))) break;
        blockEnd++;
      }
      const onlyCursorSubmit =
        blockEnd === blockStart &&
        SUBMIT_LABEL_RE.test(unboxPanelLine(slice[cursorRow].text).trim().replace(/^[>❯›▸▶→]\s+/, ''));
      if (blockEnd > blockStart || onlyCursorSubmit) {
        firstOptIdx = blockStart;
        lastOptEndIdx = blockEnd;
        for (let i = blockStart; i <= blockEnd; i++) {
          const u = unboxPanelLine(slice[i].text);
          const cm = PICKER_CURSOR_RE.exec(u);
          rawOpts.push({
            rowIdx: i,
            cursor: !!cm,
            label: (cm ? (cm[3] ?? '') : u).trim(),
            numbered: false,
          });
        }
      }
    }
  }

  // Fallback for Pi CLI's unnumbered `→ <option>` selector lists (e.g. ExtensionSelectorComponent / TrustSelectorComponent).
  if (rawOpts.length === 0 && agent === 'pi' && hint && hint.hasNavigate && (hint.hasSelect || hint.hasConfirm) && !hint.hasToggle) {
    let blockEnd = slice.length - 1;
    while (blockEnd >= 0 && !unboxPanelLine(slice[blockEnd].text).trim()) blockEnd--;
    if (blockEnd >= 0 && /^\(\d+\/\d+\)$/.test(unboxPanelLine(slice[blockEnd].text).trim())) {
      blockEnd--;
      while (blockEnd >= 0 && !unboxPanelLine(slice[blockEnd].text).trim()) blockEnd--;
    }
    if (blockEnd >= 0) {
      let blockStart = blockEnd;
      while (blockStart > 0 && unboxPanelLine(slice[blockStart - 1].text).trim() && !RULE_RE.test(unboxPanelLine(slice[blockStart - 1].text).trim())) {
        blockStart--;
      }
      const piCursorRe = /^(\s*)→\s+(.+?)\s*$/;
      let cursorCount = 0;
      let cursorIndent = -1;
      for (let i = blockStart; i <= blockEnd; i++) {
        const m = piCursorRe.exec(unboxPanelLine(slice[i].text));
        if (m) {
          cursorCount++;
          cursorIndent = m[1].length;
        }
      }
      if (cursorCount === 1 && cursorIndent >= 0) {
        const piOpts: RawOpt[] = [];
        let piFirst = -1;
        let valid = true;
        for (let i = blockStart; i <= blockEnd; i++) {
          const u = unboxPanelLine(slice[i].text);
          const m = piCursorRe.exec(u);
          if (m) {
            if (piFirst < 0) piFirst = i;
            piOpts.push({ rowIdx: i, cursor: true, label: m[2], numbered: false });
            continue;
          }
          const trimmed = u.trim();
          const indent = u.length - u.trimStart().length;
          if (indent >= cursorIndent + 1 && indent <= cursorIndent + 4) {
            if (piFirst < 0) piFirst = i;
            piOpts.push({ rowIdx: i, cursor: false, label: trimmed, numbered: false });
          } else if (piOpts.length > 0 && (indent === cursorIndent || indent > cursorIndent + 4)) {
            piOpts[piOpts.length - 1].label = joinWrappedLine(piOpts[piOpts.length - 1].label, trimmed);
          } else if (piOpts.length > 0) {
            valid = false;
            break;
          }
        }
        if (valid && piOpts.length >= 2 && piFirst >= 0) {
          rawOpts = piOpts;
          firstOptIdx = piFirst;
          lastOptEndIdx = blockEnd;
        }
      }
    }
  }

  // 4. Parse header lines above the options (or the entire panel when in write-in / review mode without options).
  const headerSlice = firstOptIdx >= 0 ? slice.slice(0, firstOptIdx) : slice;
  const trailingSlice = lastOptEndIdx >= 0 && lastOptEndIdx + 1 < slice.length ? slice.slice(lastOptEndIdx + 1) : [];

  // Prefer `promptTextMuted` (measured on the text cells after `>`/`❯`/`›`) over `muted` (measured on the first
  // glyph/border cell) so a dim prompt glyph or gray box border never wipes bright user-typed Write-in text.
  const isWriteInLineMuted = (sample: TermLineSample): boolean =>
    sample.promptTextMuted !== undefined
      ? sample.promptTextMuted
      : !!sample.muted && !/^\s*[│┃║▏▎]/.test(sample.text);

  let progress: { current: number; total: number } | undefined;
  const titleLines: string[] = [];
  const subtitleEntries: Array<{ text: string; muted: boolean }> = [];
  let inTitle = false;

  const hasNonEmptyHeaderAfter = (idx: number): boolean => {
    for (let j = idx + 1; j < headerSlice.length; j++) {
      const nt = unboxPanelLine(headerSlice[j].text).trim();
      if (nt && !RULE_RE.test(nt)) return true;
    }
    return false;
  };

  for (let idx = 0; idx < headerSlice.length; idx++) {
    const sample = headerSlice[idx];
    const t = unboxPanelLine(sample.text).trim();
    if (!t || RULE_RE.test(t)) {
      if (titleLines.length > 0) inTitle = false;
      continue;
    }
    const muted = isWriteInLineMuted(sample);
    if (
      TAB_BAR_RE.test(t) ||
      (titleLines.length === 0 && t.length <= 32 && SINGLE_TAB_BADGE_RE.test(t) && hasNonEmptyHeaderAfter(idx))
    ) {
      subtitleEntries.push({ text: t, muted });
      continue;
    }
    const qm = QUESTION_HEADER_RE.exec(t);
    if (qm) {
      progress = { current: Number(qm[1]), total: Number(qm[2]) };
      const rest = (qm[3] ?? '').trim();
      if (rest) titleLines.push(rest);
      inTitle = true;
      continue;
    }
    if (titleLines.length === 0) {
      titleLines.push(t);
      inTitle = true;
    } else if (inTitle && (!!progress || !REVIEW_TITLE_RE.test(titleLines[0]))) {
      titleLines[titleLines.length - 1] = joinWrappedLine(titleLines[titleLines.length - 1], t);
    } else {
      subtitleEntries.push({ text: t, muted });
    }
  }

  // Distinguish genuine multi-select checkboxes (`[ ]`/`[x]`/`☐`/`☑` or `space Toggle` hint) from single-select
  // already-answered checkmarks (`1. ✓ ...` shown by agy when revisiting a question via `← Back`).
  const hasExplicitCheckbox = rawOpts.some((o) => o.explicitChecked !== undefined);
  const isMultiByHintOrBox = hasExplicitCheckbox || hint.hasToggle;

  const options: PtyQuestionOption[] = rawOpts
    .filter((opt) => !!opt.label.trim())
    .map((opt, index) => {
      const { label, recommended } = cleanRecommended(opt.label);
      const isWriteIn = WRITE_IN_LABEL_RE.test(label);
      const inlineWriteIn = isWriteIn && (agent === 'claude' || agent === 'fake') && CLAUDE_INLINE_WRITE_IN_RE.test(label);
      const isSubmit = SUBMIT_LABEL_RE.test(label);
      const isBack = BACK_LABEL_RE.test(label);
      let checked: boolean | undefined;
      let answered: boolean | undefined;
      if (isMultiByHintOrBox) {
        if (opt.explicitChecked !== undefined) checked = opt.explicitChecked;
        else if (opt.bareCheckmark) checked = true;
        else if (hint.hasToggle && !hasExplicitCheckbox && !isWriteIn && !isSubmit && !isBack) checked = false;
      } else if (opt.bareCheckmark) {
        answered = true;
      }
      return {
        index,
        ...(opt.number ? { number: opt.number } : {}),
        label,
        ...(opt.description ? { description: opt.description } : {}),
        ...(recommended ? { recommended: true } : {}),
        selected: opt.cursor,
        ...(checked !== undefined ? { checked } : {}),
        ...(answered ? { answered: true } : {}),
        ...(isWriteIn ? { isWriteIn: true } : {}),
        ...(inlineWriteIn ? { inlineWriteIn: true } : {}),
        ...(isSubmit ? { isSubmit: true } : {}),
        ...(isBack ? { isBack: true } : {}),
      };
    });

  const selectedIndex = options.findIndex((o) => o.selected);
  const title = titleLines.join('\n').trim();
  const trailingEntries = trailingSlice
    .map((l) => ({ text: unboxPanelLine(l.text).trim(), muted: isWriteInLineMuted(l) }))
    .filter((e) => !!e.text);
  const trailingText = trailingEntries.map((e) => e.text);
  const subtitleLines = subtitleEntries.map((e) => e.text);

  // 5. Classify mode with strict anti-false-positive guards.
  let mode: PtyInteractivePrompt['mode'] | null = null;
  let writeInText: string | undefined;
  let writeInBackKey: PtyInteractivePrompt['writeInBackKey'];

  const selectedIsWriteIn = selectedIndex >= 0 && options[selectedIndex]?.isWriteIn === true;
  const selectedIsInlineWriteIn = selectedIndex >= 0 && options[selectedIndex]?.inlineWriteIn === true;
  const hasTrailingInput = trailingText.some(
    (t) => !CODEX_NOTES_PROMPT_RE.test(t) && (WRITE_IN_LABEL_RE.test(t) || WRITE_IN_INPUT_LINE_RE.test(t)),
  );
  const hasSubtitleInput = subtitleLines.some((t) => WRITE_IN_INPUT_LINE_RE.test(t));
  // Match ONLY standalone structural prompt headers, never arbitrary substrings inside a user's Review summary answers.
  const hasStructuralWriteInHeader =
    STRUCTURAL_WRITE_IN_LABEL_RE.test(title) ||
    subtitleLines.some((t) => STRUCTURAL_WRITE_IN_LABEL_RE.test(t));
  const isReviewScreen =
    !selectedIsWriteIn &&
    !hasTrailingInput &&
    !options.some((o) => o.isWriteIn) &&
    (options.some((o) => o.isSubmit) ||
      (!progress && REVIEW_TITLE_RE.test(title) && (options.length > 0 || hint.hasSubmit || hint.hasConfirm)) ||
      (!progress && !hasSubtitleInput && !hasStructuralWriteInHeader && hint.hasSubmit && !hint.hasNavigate && options.length === 0 && (subtitleLines.length > 0 || title.length > 0)));

  if (isReviewScreen) {
    mode = 'review';
  } else if (selectedIsInlineWriteIn) {
    mode = 'write-in';
    writeInText = '';
    writeInBackKey = selectedIndex > 0 ? 'up' : 'esc';
  } else if (
    isWriteInHint &&
    (selectedIsWriteIn || hasTrailingInput || hasSubtitleInput || hasStructuralWriteInHeader || (options.length === 0 && !!progress))
  ) {
    mode = 'write-in';
    const inputCandidates = trailingEntries.length > 0 ? trailingEntries : subtitleEntries;
    for (let i = inputCandidates.length - 1; i >= 0; i--) {
      const m = WRITE_IN_INPUT_LINE_RE.exec(inputCandidates[i].text);
      if (m) {
        writeInText = inputCandidates[i].muted ? '' : m[1].trim();
        if (inputCandidates === subtitleEntries) subtitleLines.splice(i, 1);
        break;
      }
    }
    // Drop a lone `Write-in:` label from subtitle when the card itself already shows the Write-in header.
    for (let i = subtitleLines.length - 1; i >= 0; i--) {
      if (/^write-in\s*[:：]?$/i.test(subtitleLines[i])) subtitleLines.splice(i, 1);
    }
  } else if (options.length >= 2 && selectedIndex >= 0) {
    mode = isMultiByHintOrBox ? 'multi' : 'select';
  }

  if (!mode) return null;

  // In Review mode with no explicit title, keep a clean heading and move lines into subtitle.
  let finalTitle = title;
  const finalSubLines = [...subtitleLines];
  if (mode === 'review' && !finalTitle) {
    finalTitle = '核对并提交回答';
  } else if (mode === 'write-in' && !finalTitle) {
    finalTitle = '输入自定义回答';
  }
  if (mode === 'review' && trailingText.length > 0) {
    finalSubLines.push(...trailingText);
  }
  const subtitle = finalSubLines.length > 0 ? finalSubLines.join('\n') : undefined;
  const actions = buildQuestionActions(hint, mode, hasGlobalCancel);
  const rawLines = [
    ...slice.map((l) => l.text.trimEnd()),
    ...hintRowIndices.map((idx) => lines[idx].text.trimEnd()),
  ];
  const fingerprint = JSON.stringify([
    mode,
    progress?.current ?? 0,
    progress?.total ?? 0,
    finalTitle,
    subtitle ?? '',
    selectedIndex,
    options.map((o) => [o.number ?? '', o.label, o.checked ?? null, o.answered ?? null, o.selected]),
    writeInText ?? '',
    writeInBackKey ?? '',
    hint?.raw ?? '',
  ]);

  return {
    mode,
    ...(progress ? { progress } : {}),
    title: finalTitle || '请选择',
    ...(subtitle ? { subtitle } : {}),
    options,
    selectedIndex,
    ...(writeInText !== undefined ? { writeInText } : {}),
    ...(writeInBackKey ? { writeInBackKey } : {}),
    actions,
    rawHint: hint?.raw ?? '',
    rawLines,
    fingerprint,
  };
}

// Removes live PTY answer text (whole or leading lines) once the authoritative transcript has already committed
// those assistant messages, and guards against replaying previous-turn prose before the CLI echoes a new prompt.
/**
 * Smallest prefix length of `raw` whose normalized text is exactly `lead`, or -1.
 * Normalized length is not monotonic (a link shrinks once its URL is closed), so this walks forward instead of bisecting.
 */
function committedLeadEnd(raw: string, lead: string): number {
  let cut = lead.length;
  for (let tries = 0; cut <= raw.length && tries < 400; tries++) {
    const norm = normForDedupe(raw.slice(0, cut));
    if (norm === lead) return cut;
    // One more raw character adds at most one normalized character, plus a space that was trimmed.
    const short = lead.length - norm.length;
    if (short > 1) {
      cut += short - 1;
      continue;
    }
    const link = /\[[^\]]+\]\([^)]*$/.exec(raw.slice(Math.max(0, cut - 2_000), cut));
    const close = link ? raw.indexOf(')', cut) : -1;
    cut = close >= 0 ? close + 1 : cut + 1;
  }
  return -1;
}

/** Drops markers that close formatting opened in `before`, but keeps ones that open new formatting (`` `HEAD` ``). */
function dropClosingMarkers(before: string, after: string): string {
  // Markers inside inline code are literal text.
  const counted = before.replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, '');
  let rest = after;
  for (;;) {
    const mark = /^(?:\*{1,3}|_{1,3}|`+|~~)/.exec(rest)?.[0];
    if (!mark || counted.split(mark).length % 2 === 1) return rest;
    rest = rest.slice(mark.length);
  }
}

/**
 * Written by `createLiveStitcher` where rows were lost between two samples. The invisible word joiner tells it apart
 * from an ellipsis that the agent wrote on a line of its own.
 */
export const LIVE_GAP_MARK = '\u2060…';
const LIVE_GAP = `\n\n${LIVE_GAP_MARK}\n\n`;

export function dedupeLiveAnswer(answerText: string | undefined, blocks: StreamBlock[]): string | undefined {
  if (!answerText) return undefined;
  if (answerText.includes(LIVE_GAP)) {
    // Either side of a gap can be committed on its own, or both within one block.
    const parts = answerText.split(LIVE_GAP).map((part) => dedupeLiveAnswer(part, blocks) ?? '');
    while (parts.length > 0 && !parts[parts.length - 1]) parts.pop();
    return parts.join(LIVE_GAP).trim() || undefined;
  }
  const recentCommitted: string[] = [];
  for (let i = blocks.length - 1; i >= 0 && recentCommitted.length < 6; i--) {
    const b = blocks[i];
    if (b.kind === 'user' && !b.pending) break;
    if (b.kind !== 'assistant') continue;
    const normCommitted = normForDedupe(b.text);
    if (normCommitted) recentCommitted.push(normCommitted);
  }
  if (recentCommitted.length === 0) return answerText;

  const matchesCommitted = (normText: string): boolean =>
    recentCommitted.some((c) => c === normText || c.startsWith(normText) || (normText.length >= 10 && c.includes(normText.slice(0, 48))));

  // Cuts committed text off the front of `raw`, keeping whatever was streamed after it on the same line.
  const stripCommittedLead = (raw: string): string | null => {
    const norm = normForDedupe(raw);
    for (const c of recentCommitted) {
      let lead = c.length >= 16 && norm.startsWith(c) ? c : '';
      if (!lead && norm.length > 48) {
        const at = c.indexOf(norm.slice(0, 48));
        const tail = at >= 0 ? c.slice(at) : '';
        if (tail && norm.startsWith(tail)) lead = tail;
      }
      if (!lead) continue;
      const cut = committedLeadEnd(raw, lead);
      if (cut < 0) continue;
      return dropClosingMarkers(raw.slice(0, cut), raw.slice(cut)).trim();
    }
    return null;
  };

  // Matches a short wrapped trailing fragment (e.g. standalone "评审结论。" when the first half of the wrapped line
  // scrolled off or sat above an anchor) against the exact tail of a recently committed assistant block.
  const isCommittedWrappedTail = (normFrag: string): boolean => {
    if (normFrag.length < 4) return false;
    const hasTailBoundary = /[。！？.!?…）)\]]$/.test(normFrag) || normFrag.length >= 8;
    if (!hasTailBoundary) return false;
    return recentCommitted.some((c) => c.length > normFrag.length && c.endsWith(normFrag));
  };

  // 0. Check exact/prefix/wrapped-tail containment of the whole joined block first (never `normWhole.startsWith(c)`,
  // because a longer multi-line tail may contain brand-new streamed lines after earlier committed narration).
  const normWhole = normForDedupe(answerText);
  if (
    !normWhole ||
    recentCommitted.some((c) => c === normWhole || c.startsWith(normWhole)) ||
    isCommittedWrappedTail(normWhole)
  ) {
    return undefined;
  }

  // 1. Greedily strip leading committed blocks (spanning 1..N wrapped lines) that were already flushed to transcript.
  const rawLines = answerText.split('\n');
  let startIdx = 0;
  while (startIdx < rawLines.length) {
    if (!normForDedupe(rawLines[startIdx])) {
      startIdx++;
      continue;
    }
    let matchedEnd = -1;
    const maxEnd = Math.min(rawLines.length, startIdx + 12);
    for (let endIdx = maxEnd; endIdx > startIdx; endIdx--) {
      const seg = normForDedupe(rawLines.slice(startIdx, endIdx).join('\n'));
      if (!seg) continue;
      const hit = recentCommitted.some(
        (c) => c === seg || c.startsWith(seg) || (seg.length >= 10 && c.includes(seg)),
      ) || (startIdx === 0 && endIdx === 1 && isCommittedWrappedTail(seg));
      if (hit) {
        matchedEnd = endIdx;
        break;
      }
    }
    if (matchedEnd > startIdx) startIdx = matchedEnd;
    else break;
  }
  let remaining = rawLines.slice(startIdx).join('\n').trim();
  for (let i = 0; i < recentCommitted.length && remaining; i++) {
    const rest = stripCommittedLead(remaining);
    if (rest === null) break;
    remaining = rest;
  }
  if (!remaining) return undefined;

  // 2. Compare the remaining live tail against recently committed full blocks.
  const normRem = normForDedupe(remaining);
  if (!normRem || matchesCommitted(normRem) || isCommittedWrappedTail(normRem)) return undefined;
  return remaining;
}

// Prevents stale thinking snippets (e.g. from an already-committed step) from repeating inside LiveTailView.
export function dedupeLiveThinking(thinkingText: string | undefined, blocks: StreamBlock[]): string | undefined {
  if (!thinkingText) return undefined;
  const normTh = normForDedupe(thinkingText);
  if (!normTh) return undefined;

  let checked = 0;
  for (let i = blocks.length - 1; i >= 0 && checked < 3; i--) {
    const b = blocks[i];
    if (b.kind === 'step' && b.thinking) {
      checked++;
      const normStep = normForDedupe(b.thinking);
      if (normStep === normTh || normStep.startsWith(normTh) || (normTh.length >= 12 && normStep.includes(normTh.slice(0, 48)))) {
        return undefined;
      }
    } else if (b.kind === 'assistant') {
      checked++;
      const normAsst = normForDedupe(b.text);
      if (normAsst === normTh || normAsst.startsWith(normTh) || (normTh.length >= 12 && normAsst.includes(normTh.slice(0, 48)))) {
        return undefined;
      }
    }
  }
  return thinkingText;
}

export function composeLiveTail(opts: {
  session: SessionInfo;
  blocks: StreamBlock[];
  activity: SessionActivity | null;
  ptyExtract: PtyLiveExtract | null;
  subagents?: StreamSubagent[];
  now: number;
}): LiveStreamTail | null {
  const { session, blocks, activity, ptyExtract, subagents, now } = opts;
  if (session.status !== 'working') return null;
  const startedAt = activity?.turnStartedAt ?? session.statusSince ?? now;
  const answerText = dedupeLiveAnswer(ptyExtract?.answerText, blocks);
  const ptyThinking = dedupeLiveThinking(ptyExtract?.thinkingText, blocks);
  const actThinking = dedupeLiveThinking(activity?.thinkingSnippet, blocks);
  const thinkingText = ptyThinking || actThinking || undefined;
  const activeStep = [...blocks].reverse().find((b): b is Extract<StreamBlock, { kind: 'step' }> => b.kind === 'step' && b.active === true);
  const hasRunningStep = !!activeStep;
  const hasRunningNonSubagentTool = !!activeStep?.tools.some((t) => t.status === 'running' && !t.subagentId);
  const runningSubs = (subagents ?? []).filter((s) => s.status === 'running');
  const ptyRunningSubs = (ptyExtract?.subagents ?? []).filter((s) => s.status === 'running');
  const activeSubCount = Math.max(runningSubs.length, ptyRunningSubs.length);

  if (answerText) {
    return {
      phase: 'answering',
      ...(ptyThinking ? { thinkingText: ptyThinking } : {}),
      answerText,
      startedAt,
      updatedAt: now,
      source: 'pty',
    };
  }
  if (activity?.phase === 'error') {
    return {
      phase: 'error',
      toolSummary: activity.summary || '连接异常，正在重试…',
      startedAt,
      updatedAt: now,
      source: 'activity',
    };
  }
  if (!hasRunningNonSubagentTool && (activity?.phase === 'subagent' || activeSubCount > 0)) {
    const lead = runningSubs[0] ?? ptyRunningSubs[0];
    const leadLabel = lead ? (lead.role ? `${lead.name}: ${lead.role}` : lead.name) : '';
    const subSummary = activeSubCount > 1
      ? `正在等待 ${activeSubCount} 个子代理完成…`
      : leadLabel
        ? `等待子代理：${leadLabel}`
        : activity?.summary || '等待子代理或后台任务完成…';
    return {
      phase: 'subagent',
      ...(ptyThinking ? { thinkingText: ptyThinking } : {}),
      toolSummary: subSummary,
      startedAt,
      updatedAt: now,
      source: ptyRunningSubs.length > 0 ? 'pty' : 'activity',
    };
  }
  if (hasRunningStep || activity?.phase === 'tool') {
    return {
      phase: 'tool',
      ...(ptyThinking ? { thinkingText: ptyThinking } : {}),
      toolSummary: activity?.summary || '正在调用工具…',
      startedAt,
      updatedAt: now,
      source: ptyThinking ? 'pty' : 'activity',
    };
  }
  if (thinkingText || ptyExtract?.spinnerText || activity?.phase === 'thinking') {
    return {
      phase: 'thinking',
      ...(thinkingText ? { thinkingText } : {}),
      startedAt,
      updatedAt: now,
      source: ptyThinking ? 'pty' : 'activity',
    };
  }
  return {
    phase: 'preparing',
    startedAt,
    updatedAt: now,
    source: 'activity',
  };
}
