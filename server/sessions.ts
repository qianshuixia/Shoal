import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import pty from 'node-pty';
import xtermHeadless from '@xterm/headless';
import type { AgentKind, HookBody, InteractiveInputReason, InteractiveKey, PendingInputReason, PendingInputState, PermissionMode, ReasoningEffort, ServerMsg, SessionInfo } from '../shared/protocol.ts';

const { Terminal: HeadlessTerminal } = xtermHeadless;
import { formatCoalescedDelegations, isDeepAgent, isSingleLineSlashCommand, MAX_INTERACTIVE_TEXT, stripUnsafeControlChars } from '../shared/protocol.ts';
import { AGY_READONLY_DIR, agyConversationState, agySessionLogFile, agyTranscriptFile, agyUserStatusLine, buildLaunch, codexPeerAuthPolicy, pruneAgyLogs, userStatusLine } from './agents.ts';
import type { LaunchCliMeta } from './agents.ts';
import { isAgyTranscriptTerminalError, readAgyCompletedTurnReply } from './cards.ts';
import { feedbackMatchesUserText } from '../shared/textMatch.ts';
import { getRefreshedWinPathDirs } from './cliRegistry.ts';
import { detectLimit, readResetsAt } from './quota.ts';
import { prepareScreenReplay, renderScreen, SCREEN_TAIL_BYTES } from './prompt.ts';
import { isStatusHook, isWorkingHook, reduceStatus } from './status.ts';
import type { StatusEvent } from './status.ts';
import { CockpitLockError, type ActiveSessionRef } from './cockpitLock.ts';
import { codexTurnFailure, extractHookTurnError } from '../shared/turnError.ts';
import { readNewLines } from './activity.ts';

const BUF_KEEP = 1024 * 1024;
const BUF_MAX = BUF_KEEP + 256 * 1024; // trim in batches so we do not re-slice on every chunk
const QUIET_MS = 4000;
const AGY_LAUNCH_GATE_TIMEOUT_MS = 20_000;
const AGY_LAUNCH_GATE_POLL_MS = 200;
const AGY_IDLE_FALLBACK_SETTLE_MS = 3_000;
const AGY_QUOTA_FALLBACK_GRACE_MS = 5_000;
const AGY_CYCLE_MODE_SETTLE_MS = 300;
const AGY_FALLBACK_MAX_RETRIES = 2;
const AGY_EXP_REFRESHED_MARKER = 'Experiments refreshed after login';
const AGY_CREATED_CONV_RE = /Created conversation ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function prepareAgyDeferredPrompt(prompt: string, sessionId: string, stateDir: string): string {
  const p = stripUnsafeControlChars(prompt);
  if (p.length > 8000) {
    const file = path.join(stateDir, 'prompts', `${sessionId}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, p);
    return `请先阅读 ${file} 中的任务说明，然后按说明执行。`;
  }
  return p;
}

export interface SyntheticStopEvent {
  sessionId: string;
  agent: AgentKind;
  transcriptPath: string;
  reply: string;
  turnSeq: number;
  systemInjected?: boolean;
  at: number;
}

export interface SyntheticFailureEvent {
  sessionId: string;
  agent: AgentKind;
  kind: 'error' | 'limit';
  message: string;
  turnSeq?: number;
  undelivered?: boolean; // true when launch prompt never reached the CLI (e.g. cold-start gate timeout)
  superseded?: boolean; // the session's next turn has already begun, so it is still at work
  at: number;
}
const CODEX_FAILURE_POLL_MS = 1500;
const CODEX_FAILURE_TAIL_BYTES = 64 * 1024; // read back this far when a turn starts, in case its end is already written
const CODEX_FAILED_TURNS_KEPT = 20;
const SCROLL_SAVE_MS = 30_000; // how often changed terminal output is written to `<stateDir>/scrollback`
const QUEUE_TICK_MS = 250;
const TYPING_QUIET_MS = 5000; // no user keystrokes this long before a queued message is pasted
const DELIVERY_GAP_MS = 2000; // between two deliveries to the same session
// Margin after the Stop hook: it fires as the turn ends, while the TUI may still be redrawing its prompt.
const SETTLE_MS = 1500;
const ENTER_DELAY_MS = 300; // pasted text first, Enter separately
const ENTER_POLL_MS = 50;
const INTERACTIVE_KEY_STEP_MS = 28; // safe per-key cadence for ConPTY + BubbleTea / Ink / crossterm pickers
const INTERACTIVE_NAV_BEFORE_SUBMIT_MS = 60; // extra settle frame after arrow/tab nav before Enter/Space commits focus
const MAX_INTERACTIVE_KEYS = 32;
const INTERACTIVE_KEYS = new Set<InteractiveKey>(['up', 'down', 'left', 'right', 'enter', 'space', 'esc', 'ctrl+r', 'tab', 'shift+tab']);
const INTERACTIVE_NAV_KEYS = new Set<InteractiveKey>(['up', 'down', 'left', 'right', 'tab', 'shift+tab']);

function encodeInteractiveKey(key: InteractiveKey, appCursor: boolean): string {
  switch (key) {
    case 'up': return appCursor ? '\x1bOA' : '\x1b[A';
    case 'down': return appCursor ? '\x1bOB' : '\x1b[B';
    case 'right': return appCursor ? '\x1bOC' : '\x1b[C';
    case 'left': return appCursor ? '\x1bOD' : '\x1b[D';
    case 'enter': return '\r';
    case 'space': return ' ';
    case 'esc': return '\x1b';
    case 'ctrl+r': return '\x12';
    case 'tab': return '\t';
    case 'shift+tab': return '\x1b[Z';
  }
}
const PROMPT_ARROW_SUBMIT_RE = /^(?:\x1b\[[AB])+\r$/;

function splitPromptAnswerChunks(d: string, appCursor: boolean): string[] | null {
  if (!PROMPT_ARROW_SUBMIT_RE.test(d)) return null;
  const chunks: string[] = [];
  for (let i = 0; i < d.length - 1; i += 3) {
    chunks.push(encodeInteractiveKey(d[i + 2] === 'A' ? 'up' : 'down', appCursor));
  }
  chunks.push('\r');
  return chunks;
}
// Codex on Windows drains pastes as per-key console events (~2,000 chars/s) and suppresses Enter for ~120 ms after a
// paste burst so trailing newlines in clipboard pastes do not auto-submit. Wait for both a size-based floor and PTY
// echo silence before sending `\r`, capped so continuous status output cannot starve submission.
const CODEX_ENTER_MS_PER_CHAR = 0.5;
const CODEX_ENTER_FLOOR_CAP_MS = 6000;
const CODEX_ECHO_QUIET_MS = 250;
const ECHO_QUIET_MS = 150;
const ENTER_MAX_WAIT_MS = 12_000;
const CLAUDE_PASTE_POLL_MS = 150;
const CLAUDE_ASYNC_FIRST_ECHO_WAIT_MS = 1500;
const CLAUDE_PASTE_MAX_WAIT_MS = 30_000;
const CLAUDE_POST_ENTER_VERIFY_MS = 2000;
const CLAUDE_POST_ENTER_PASTING_MAX_MS = 10_000;
const CLAUDE_POST_ENTER_QUIET_MAX_MS = 4000;
const POST_ENTER_UNACKED_MS = 6000;
const POST_ENTER_BUSY_POLL_MS = 1000;
const SCREEN_TERM_MAX_PENDING_BYTES = 2 * 1024 * 1024; // well below @xterm/headless's 50 MB WriteBuffer discard threshold
const SCREEN_TERM_CHUNK_BYTES = 256 * 1024;
const CODEX_SANDBOX_WAIT_MS = 15_000;
const CODEX_SANDBOX_SETTLE_MS = 400;
const DELIVERY_INFLIGHT_MS = 8000; // lock queue until UserPromptSubmit/PreInvocation arrives (or lock expires)
const SYSTEM_INJECT_TTL_MS = 15_000;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
// Windows inbox ConPTY (`conhost.exe` VtInputThread) reads its input pipe in 4096-byte ReadFile chunks and flushes
// any incomplete ESC/CSI at each chunk boundary. A bracketed-paste end marker (`\x1b[201~`) or win32-input newline
// (`CODEX_NEWLINE`) straddling N*4096 gets torn apart (e.g. `\x1b[201` dropped, leaving literal `~`), trapping the
// CLI inside an unclosed bracketed paste so the following `\r` becomes a newline instead of submitting.
// Payloads <= 2048B stay single-write (well below 4096B); larger payloads are split into <= 1024B UTF-8 chunks
// (so even 3 coalesced chunks stay <= 3072B < 4096B) with a 20ms inter-chunk drain gap, an isolated `\x1b[201~`
// final chunk preceded by a 50ms drain pause, and atomic escape sequences between 1025B and 4096B isolated intact
// with 50ms drain pauses before and after them. (Windows + node-pty expose no write-side pipe-drain query, so pacing
// + <=1024B chunks provides a wide margin over ConPTY's sub-ms VtInputThread ReadFile loop.)
export const CONPTY_SINGLE_WRITE_MAX_BYTES = 2048;
export const CONPTY_WRITE_CHUNK_BYTES = 1024;
export const CONPTY_MAX_ATOMIC_TOKEN_BYTES = 4096;
export const CONPTY_WRITE_GAP_MS = 20;
export const CONPTY_PASTE_END_GAP_MS = 50;
export const MAX_COALESCE_CHARS = 24_000;
// Claude Code notes its PID when a fullscreen launch starts and clears it 10 s after the first frame. A process killed
// before that counts as a crash, and two of them turn fullscreen (and with it mouse clicks on its menus) off for that version.
const CLAUDE_HEALTHY_MS = 11_000;
export const ENV_STRIP = /^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT|CODEX_SANDBOX|CODEX_THREAD|AGY_SESSION|WORKBENCH_PEER_AUTH_FILE$)/i;
export const STARTUP_BLOCK_RE = /Hooks need review|Trust all and continue|Do you trust the files in this folder|trust this folder|Trust this project|Trust project\?|No,\s*exit/i;
const ESC_INTERRUPT_WINDOW_MS = 15_000;
const ESC_ALT_SETTLE_MS = 750;
const PTY_INTERRUPT_PREINVOCATION_GRACE_MS = 8_000;

const TERM_REPORT_RE = /^(?:\x1b\[(?:[IO]|<\d+(?:;\d+)*[Mm]|\d+(?:;\d+)*R|[?>=]?[\d;]*c|\?[\d;]+\$y)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/;
// SGR mouse button press/release (left/middle/right = 0/1/2, excluding motion 35 and wheel 64/65).
const SGR_MOUSE_CLICK_RE = /\x1b\[<[012];\d+;\d+[Mm]/;

// Auto-generated terminal reports (focus events, SGR mouse, CPR, DA, OSC replies) are NOT user typing.
export function isTerminalReportSequence(d: string): boolean {
  return d === '' || TERM_REPORT_RE.test(d);
}

// Standalone Esc keystroke(s) (`\x1b` or coalesced double-Esc `\x1b\x1b`), never CSI/OSC/SS3/Alt sequences.
export function isBareEscInput(d: string): boolean {
  return /^\x1b+$/.test(d);
}

// Removes ANSI control sequences (expanding CSI cursor-forward into spaces) so TUI trust prompts remain matchable.
export function stripAnsiForMatch(text: string): string {
  return text
    .replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Math.max(1, Number(n) || 1)))
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

// Preserves visual line breaks across cursor-row positioning sequences (CUP/HVP/CNL/CPL/VPA) for whole-line matching.
export function stripAnsiForLineMatch(text: string): string {
  return text
    .replace(/\x1b\[(?:\d+(?:;\d+)?[Hf]|\d*[EFd])/g, '\n')
    .replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Math.max(1, Number(n) || 1)))
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

const AGY_INTERRUPTED_PREFIX_RE = /^[⎿└]\s+Interrupted(?:\s|·|$)/i;
const AGY_INTERRUPTED_FULL_RE = /^[⎿└]\s+Interrupted\s*·\s*What should Antigravity CLI do instead\?$/i;
const CLAUDE_INTERRUPTED_FULL_RE = /^[⎿└]\s+Interrupted\s*·\s*What should Claude do instead\?$/i;
const CODEX_INTERRUPTED_PREFIX_RE = /^■\s+Conversation\b/i;
const CODEX_INTERRUPTED_KNOWN_FULL_RE =
  /^■\s+Conversation interrupted\s*[-–—·]\s*(?:use \/feedback if something went wrong|tell the model what to do differently)\.?$/i;
const CODEX_INTERRUPTED_FULL_RE = /^■\s+Conversation interrupted(?:\s*[-–—·].+)?$/i;
const FAKE_INTERRUPTED_FULL_RE = /^(?:Escaped|Interrupted)$/;
const ACTIVE_TURN_AFTER_LINE_RE = /(?:\besc to (?:interrupt|cancel)\b|^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷](?:\s|$))/i;
// Strict post-prompt resume matcher: explicitly excludes `Esc to cancel` (shown on AskUserQuestion footers).
const MID_TURN_RESUME_LINE_RE = /(?:\besc to interrupt\b|^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷](?:\s|$))/i;
const CLAUDE_SPINNER_AFTER_LINE_RE =
  /^(?:[✢✳✶✻✽·](?:\s|$)|\*(?:$|\s+(?:[^\r\n]*(?:…|\.\.\.|tokens?\)|esc to |running )|Thinking|Working|Generating|Loading|Reading|Searching|Compacting|Planning|Processing|Analyzing|Executing|Finishing)\b))/i;
const CLAUDE_RESUME_SPINNER_LINE_RE =
  /^(?:[✢✳✶✻✽]\s+[^\r\n]*(?:…|\.\.\.|tokens?\)|running |(?:thinking|working|generating|loading|reading|searching|compacting|planning|processing|analyzing|executing|finishing)\b)|[·*]\s+[A-Za-z][A-Za-z0-9_-]*…(?:\s|$))/i;
const OSC_SPINNER_TITLE_RE = /\x1b\]0;[^\x07\x1b]*[◐◑◒◓⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]/;

function matchWrappedBanner(lines: string[], idx: number, prefixRe: RegExp, fullRe: RegExp): number {
  const first = lines[idx];
  if (fullRe.test(first)) return idx;
  if (!prefixRe.test(first)) return -1;
  for (let span = 2; span <= 3 && idx + span <= lines.length; span++) {
    const slice = lines.slice(idx, idx + span);
    const candidates = span === 2
      ? [slice[0] + slice[1], `${slice[0]} ${slice[1]}`]
      : [
          slice[0] + slice[1] + slice[2],
          `${slice[0]} ${slice[1]}${slice[2]}`,
          `${slice[0]}${slice[1]} ${slice[2]}`,
          `${slice[0]} ${slice[1]} ${slice[2]}`,
        ];
    if (candidates.some(c => fullRe.test(c))) return idx + span - 1;
  }
  return -1;
}

function matchCodexBanner(lines: string[], idx: number): number {
  const first = lines[idx];
  if (!CODEX_INTERRUPTED_PREFIX_RE.test(first)) return -1;
  for (let span = Math.min(3, lines.length - idx); span >= 2; span--) {
    const slice = lines.slice(idx, idx + span);
    const candidates = span === 2
      ? [slice[0] + slice[1], `${slice[0]} ${slice[1]}`]
      : [
          slice[0] + slice[1] + slice[2],
          `${slice[0]} ${slice[1]}${slice[2]}`,
          `${slice[0]}${slice[1]} ${slice[2]}`,
          `${slice[0]} ${slice[1]} ${slice[2]}`,
        ];
    if (candidates.some(c => CODEX_INTERRUPTED_KNOWN_FULL_RE.test(c))) return idx + span - 1;
  }
  return matchWrappedBanner(lines, idx, CODEX_INTERRUPTED_PREFIX_RE, CODEX_INTERRUPTED_FULL_RE);
}

function matchesInterruptedLine(agent: AgentKind, lines: string[], idx: number): number {
  const matchAgy = () => matchWrappedBanner(lines, idx, AGY_INTERRUPTED_PREFIX_RE, AGY_INTERRUPTED_FULL_RE);
  const matchClaude = () => matchWrappedBanner(lines, idx, AGY_INTERRUPTED_PREFIX_RE, CLAUDE_INTERRUPTED_FULL_RE);
  const matchCodex = () => matchCodexBanner(lines, idx);

  if (agent === 'agy') return matchAgy();
  if (agent === 'claude') return matchClaude();
  if (agent === 'codex') return matchCodex();
  if (agent === 'fake') {
    if (FAKE_INTERRUPTED_FULL_RE.test(lines[idx])) return idx;
    const mA = matchAgy();
    if (mA >= 0) return mA;
    const mC = matchClaude();
    if (mC >= 0) return mC;
    return matchCodex();
  }
  return -1;
}

function isIdlePromptLineAfterInterrupt(agent: AgentKind, rawLine: string): boolean {
  const norm = rawLine.replace(/\u00a0/g, ' ');
  const trimmed = norm.trim();
  if (!trimmed) return false;
  if (agent === 'agy') return /^>(?:\s|$)/.test(trimmed) && !/^\s{2,}>/.test(norm);
  if (agent === 'claude') return /^❯(?:\s|$)/.test(trimmed);
  if (agent === 'codex') return /^›(?:\s|$)/.test(trimmed);
  if (agent === 'fake') return (/^>(?:\s|$)/.test(trimmed) && !/^\s{2,}>/.test(norm)) || /^[❯›](?:\s|$)/.test(trimmed);
  return false;
}

export function hasActiveTurnOutput(agent: AgentKind, rawChunk: string): boolean {
  if (!rawChunk) return false;
  if (OSC_SPINNER_TITLE_RE.test(rawChunk)) return true;
  const lines = stripAnsiForLineMatch(rawChunk)
    .split(/[\r\n]+/)
    .map(l => l.replace(/\u00a0/g, ' ').trim())
    .filter(Boolean);
  return lines.some(l => ACTIVE_TURN_AFTER_LINE_RE.test(l) || (agent === 'claude' && CLAUDE_SPINNER_AFTER_LINE_RE.test(l)));
}

// Detects confirmed active-turn PTY output after a user answers a mid-turn PermissionRequest / AskUserQuestion.
// Stricter than hasActiveTurnOutput: never matches `Esc to cancel` (which appears in open AskUserQuestion footers).
export function hasMidTurnResumeOutput(agent: AgentKind, rawChunk: string): boolean {
  if (!rawChunk) return false;
  if (OSC_SPINNER_TITLE_RE.test(rawChunk)) return true;
  const lines = stripAnsiForLineMatch(rawChunk)
    .split(/[\r\n]+/)
    .map(l => l.replace(/\u00a0/g, ' ').trim())
    .filter(Boolean);
  return lines.some(
    l => MID_TURN_RESUME_LINE_RE.test(l) || ((agent === 'claude' || agent === 'fake') && CLAUDE_RESUME_SPINNER_LINE_RE.test(l)),
  );
}

// Detects an explicit CLI turn-interrupted PTY status line while:
// 1. Only matching completed (line-terminated) lines so split-chunk prose can never false-trigger mid-line.
// 2. Rejecting historical fullscreen redraws followed by active-turn spinners, OSC titles, or `esc to interrupt`.
// 3. Requiring the CLI's idle prompt line (`>` / `❯` / `›`) after the banner so standalone quoted prose examples never trigger.
export function detectPtyTurnInterrupted(agent: AgentKind, rawTail: string): 'confirmed' | 'active-after' | 'none' {
  if (!rawTail) return 'none';
  const stripped = stripAnsiForLineMatch(rawTail);
  const lastBreak = Math.max(stripped.lastIndexOf('\n'), stripped.lastIndexOf('\r'));
  if (lastBreak < 0) return 'none';
  const rawCompleted = stripped
    .slice(0, lastBreak)
    .split(/[\r\n]+/)
    .filter(l => l.replace(/\u00a0/g, ' ').trim().length > 0);
  const completedLines = rawCompleted.map(l => l.replace(/\u00a0/g, ' ').trim());
  const rawTrailing = stripped.slice(lastBreak + 1);
  const trailingLine = rawTrailing.replace(/\u00a0/g, ' ').trim();
  let matchEndIdx = -1;
  for (let i = 0; i < completedLines.length; i++) {
    const endIdx = matchesInterruptedLine(agent, completedLines, i);
    if (endIdx >= 0) {
      matchEndIdx = endIdx;
      i = endIdx;
    }
  }
  if (matchEndIdx < 0) return 'none';
  const afterLines = completedLines.slice(matchEndIdx + 1);
  const rawAfterLines = rawCompleted.slice(matchEndIdx + 1);
  if (trailingLine) {
    afterLines.push(trailingLine);
    rawAfterLines.push(rawTrailing);
  }
  if (afterLines.some(l => ACTIVE_TURN_AFTER_LINE_RE.test(l) || (agent === 'claude' && CLAUDE_SPINNER_AFTER_LINE_RE.test(l)))) {
    return 'active-after';
  }
  // Mask OSC payloads with equal-length spaces so words like "interrupted" inside window titles
  // (`\x1b]0;◑ Investigating interrupted tasks\x07`) never hijack banner offset lookup.
  const maskedForMarker = rawTail.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, m => ' '.repeat(m.length));
  const lowerMasked = maskedForMarker.toLowerCase();
  const lastMarker = Math.max(lowerMasked.lastIndexOf('interrupted'), maskedForMarker.lastIndexOf('Escaped'));
  if (lastMarker >= 0 && OSC_SPINNER_TITLE_RE.test(rawTail.slice(lastMarker))) {
    return 'active-after';
  }
  if (!rawAfterLines.some(l => isIdlePromptLineAfterInterrupt(agent, l))) {
    return 'none';
  }
  return 'confirmed';
}

// Prepends `dir` to Path/PATH while deduplicating case-variant keys (`Path` vs `PATH` on Windows).
export function prependEnvPath(env: Record<string, string>, dir: string): void {
  if (!dir) return;
  let existing = '';
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'path') {
      if (!existing && env[k]) existing = env[k];
      delete env[k];
    }
  }
  const first = existing.split(path.delimiter)[0];
  const alreadyFirst = first && (process.platform === 'win32' ? first.toLowerCase() === dir.toLowerCase() : first === dir);
  const key = process.platform === 'win32' ? 'Path' : 'PATH';
  env[key] = alreadyFirst ? existing : existing ? `${dir}${path.delimiter}${existing}` : dir;
}

function appendMissingWinPathDirs(env: Record<string, string>, dirs: readonly string[]): void {
  if (process.platform !== 'win32' || !dirs.length) return;
  let key = 'Path';
  let existing = '';
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'path') {
      if (!existing && env[k]) {
        key = k;
        existing = env[k];
      }
      if (k !== key) delete env[k];
    }
  }
  const parts = existing ? existing.split(';').filter(Boolean) : [];
  const seen = new Set(parts.map((p) => p.toLowerCase()));
  let added = false;
  for (const d of dirs) {
    const clean = d.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    parts.push(clean);
    added = true;
  }
  if (added) env[key] = parts.join(';');
}

export interface DeliveryCallbackContext {
  coalesced: boolean;
  batchSeq: number;
}

export interface ExtractedQueuedSystem {
  text: string;
  system: true;
  queuedAt: number;
  tag?: string;
  coalesceGroup?: string;
  shouldDeliver?: () => boolean;
  coalesceWaitMs?: (now: number, queuedAt: number) => number;
  onDelivered?: (ctx?: DeliveryCallbackContext) => void;
  onDeliveryFailed?: () => void;
}

export interface EnqueueOptions {
  system?: boolean;
  silent?: boolean; // direct slash/control command: never creates optimistic pending bubble or system-injection marker
  immediate?: boolean; // explicit desktop StreamView submit: skip stale terminal TYPING_QUIET_MS wait
  draftAction?: 'guard' | 'ignore'; // 'guard' keeps server hasDraft collision lock active instead of clearing it
  draftSeq?: number; // inputSeq observed when client verified empty / confirmed ignore; mismatch keeps lock intact
  queuedAt?: number; // preserves original enqueue timestamp when migrating queued deliveries across phase relay
  tag?: string; // optional correlation tag for pruning/superseding stale queued system deliveries
  coalesceGroup?: string; // consecutive queued system items sharing a group coalesce into one paste
  shouldDeliver?: () => boolean; // checked before delivery/coalescing; false prunes the stale item without pasting
  coalesceWaitMs?: (now: number, queuedAt: number) => number; // optional short grace window to batch near-simultaneous siblings
  onDelivered?: (ctx?: DeliveryCallbackContext) => void;
  onDeliveryFailed?: () => void;
}

export interface PendingUserInput {
  id: string;
  text: string;
  at: number; // queuedAt for 'queued', deliveredAt for 'sending'
  state: PendingInputState;
  reason?: PendingInputReason;
}

type DraftActionResult = Pick<Extract<ServerMsg, { t: 'draft-action-result' }>, 'ok' | 'reason' | 'draftSeq'>;
export type InteractiveInputResult = Pick<Extract<ServerMsg, { t: 'interactive-input-result' }>, 'ok' | 'reason'>;

type InteractiveStep =
  | { kind: 'key'; key: InteractiveKey; delayMs: number }
  | { kind: 'text'; text: string; cleanChars: number };

interface InteractiveActive {
  inputSeq: number;
  waitSeq: number;
  keys: InteractiveKey[];
  hasText: boolean;
  submit: boolean;
  onDone?: (result: InteractiveInputResult) => void;
}

interface PasteChunk {
  data: string;
  afterWrite?: () => void;
}

interface PasteWriter {
  chunks: PasteChunk[];
  timer: NodeJS.Timeout | null;
  hasOpenPaste: boolean;
  source: 'deliver' | 'interactive' | 'input';
}

interface QueuedMessage {
  id: string;
  text: string;
  system: boolean;
  silent?: boolean;
  isLaunchPrompt?: boolean; // exclusive deferred first-turn prompt for agy launch gate (non-system, preserves seededInitialHop)
  queuedAt: number;
  tag?: string;
  coalesceGroup?: string;
  shouldDeliver?: () => boolean;
  coalesceWaitMs?: (now: number, queuedAt: number) => number;
  onDelivered?: (ctx?: DeliveryCallbackContext) => void;
  onDeliveryFailed?: () => void;
}

interface AgyLaunchGate {
  active: boolean;
  startedAt: number;
  logPath: string;
  logOffset: number;
  logTail: string;
  logConvIds: Set<string>;
  expRefreshed: boolean;
  quotaSeenAt: number;
  cycleModeSeenAt: number;
  pendingPrompt: string | null;
  pollTimer: NodeJS.Timeout | null;
}

interface AgyTurnTracker {
  turnSeq: number;
  startedAt: number;
  transcriptMinBytes: number;
  expectedPrompt: string | null;
  systemInjected: boolean;
  lifecycleHookSeen: boolean;
  sawStatuslineWorking: boolean;
  settled: boolean;
  retryCount: number;
  idleTimer: NodeJS.Timeout | null;
}

// The Codex turn being watched for a failed end, which Codex reports only in its transcript (no Stop hook).
interface CodexTurnWatch {
  turnId: string;
  file: string;
  offset: number;
  failure: { message: string; limit: boolean } | null; // seen; settled at the next poll unless a real Stop arrives first
  timer: NodeJS.Timeout | null;
}

interface AgySettledRecord {
  convId: string;
  userText: string | null;
  fileSize: number;
  settledByFallback: boolean;
  settledAt: number;
}

type ScreenTermOp =
  | { kind: 'write'; data: string }
  | { kind: 'resize'; cols: number; rows: number };

const RECENT_DELIVERY_TTL_MS = 15_000;
const INCOMPLETE_DELIVERY_TTL_MS = 30 * 60_000;

function deliveryIsRecent(item: PendingUserInput, now: number): boolean {
  return now - item.at <= (item.state === 'sending' ? RECENT_DELIVERY_TTL_MS : INCOMPLETE_DELIVERY_TTL_MS);
}

interface Live {
  info: SessionInfo;
  cwd: string;
  readOnly?: boolean;
  repoLockKey?: string;
  collabDir?: string; // `<stateDir>/collab/<projectId>`, passed to the CLI as an extra workspace folder
  extraDirs?: string[]; // additional Shoal-managed `--add-dir` paths (e.g. room dir, agy-roles/<roleId>)
  peerToken: string;
  peerAuthFile?: string; // ephemeral 0600 session credential file for Codex shell_environment_policy compatibility
  proc: pty.IPty;
  buf: string;
  quiet: NodeJS.Timeout | null;
  removed: boolean;
  exitWaiters: (() => void)[];
  queue: QueuedMessage[]; // messages waiting to be pasted (FIFO)
  recentDeliveries: PendingUserInput[]; // recently delivered human messages waiting for CLI transcript flush
  pendingSeq: number;
  permBlocked: boolean; // a permission prompt is open, so typed text would answer it
  questionWaiting: boolean; // an interactive question picker (AskUserQuestion/request_user_input) is open
  midTurnWait: boolean; // true while paused on a mid-turn PermissionRequest (not Stop/StopFailure)
  promptResumeArmed: boolean; // user interacted (keyboard/mouse/QuestionCard) while midTurnWait is active
  promptResumeTail: string; // bounded raw PTY tail inspected for active-turn resume while promptResumeArmed
  menuBlocked: boolean; // an interactive menu or survey overlay was observed on screen, pausing queued pastes
  menuBlockedOutSeq: number; // outSeq at last menu observation so drain() re-checks once the screen updates
  startupBlocked: boolean; // a trust / hooks-review startup prompt was detected before first turn
  firstTurnSeen: boolean;
  startupTail: string;
  codexTail: string;
  inputDisabledUntil: number; // Codex composer disabled while `Setting up sandbox...` runs
  hasDraft: boolean; // user typed/pasted uncommitted characters at the prompt
  draftLen: number;
  draftComplex: boolean;
  draftTimer: NodeJS.Timeout | null;
  interruptedByUser: boolean; // user pressed Ctrl+C while messages were queued
  escInterruptUntil: number; // armed after bare Esc while working so CLI PTY interruption settles even without Stop hook
  interruptTail: string; // raw PTY tail accumulated while escInterruptUntil is active
  interruptSettleTimer: NodeJS.Timeout | null; // alternate-screen settle timer rejecting historical redraws
  lastPtyInterruptAt: number; // timestamp of last PTY-confirmed interrupt, guarding against late mid-turn PreInvocation hooks
  lastPtyInterruptConvId: string | null;
  queuePaused?: boolean; // frozen while switching agents so snapshotted queued messages cannot drain twice
  lastInputAt: number; // last keystroke from the user (injected writes & terminal reports do not count)
  lastDeliveryAt: number;
  deliveringUntil: number;
  inputSeq: number;
  pendingClearSeq: number | null; // inputSeq snapshot when clearInput() last wrote control bytes; confirmClearInput requires an exact match
  // Bumped by anything that can answer or replace an on-screen prompt (input, delivery, a new permission request,
  // a detected startup prompt). A phone answer carries the value it saw, so it only lands on that same wait.
  waitSeq: number;
  // Bumped by every PTY output chunk: a prompt answer also needs the screen it was read from to still be the screen.
  outSeq: number;
  totalOutBytes: number; // monotonic PTY output byte counter for post-Enter active-turn diffing
  hookSeen: boolean; // true once any non-RateLimits lifecycle hook has been accepted for this session
  enterTimer: NodeJS.Timeout | null;
  enterPending: boolean; // true while waiting to submit Enter (including async Claude paste screen check)
  enterSystem: boolean; // whether the current in-flight paste/enter delivery is system-originated
  enterDeliveryId: number; // correlation ID for the current in-flight paste/enter delivery
  enterGen: number; // bumped on each delivery / cancel so in-flight async checks self-invalidate
  enterSystemArmed: boolean;
  enterOnRollback: (() => void) | null; // collab rollback callback if an unsubmitted system delivery fails/aborts before Enter
  enteringInput: PendingUserInput | null;
  postEnterTimer: NodeJS.Timeout | null; // post-Enter verification timer for deep-agent stuck-paste / unacked recovery
  postEnterSystemArmed: boolean; // true while a system delivery's post-Enter marker has not yet been consumed
  postEnterPromptEmpty: boolean; // true once post-Enter verify observed an empty idle prompt (bare Enter must rollback)
  postEnterOnRollback: (() => void) | null; // rollback callback if an armed delivery is abandoned/cleared/unacked
  deliveryGen: number; // bumped on delivery / input / turn hooks / exit so stale post-Enter checks bail out
  lastClaudePastingAt: number; // timestamp when Claude PTY output last showed `Pasting…`
  screenTerm: InstanceType<typeof HeadlessTerminal> | null; // live incremental 0-scrollback screen for deep-agent paste/verify checks
  screenOps: ScreenTermOp[]; // bounded FIFO queue so resizes apply strictly after prior writes and never overflow xterm WriteBuffer
  screenPendingBytes: number;
  screenWriting: boolean;
  screenNeedsResync: boolean; // set if a massive burst exceeded SCREEN_TERM_MAX_PENDING_BYTES; rebuilds from s.buf on drain
  screenResyncSeq: number; // bumped whenever screenTerm rebuilds from tail so post-Enter verify treats screen as uncertain
  screenFlushWaiters: (() => void)[];
  pasteWriter: PasteWriter | null;
  systemInjectedPending: number;
  systemInjectedUntil: number;
  subagentWait: boolean; // true while agy main conversation waits for async subagents (intermediate-stop)
  modes: Map<number, boolean>; // last state of each REPLAY_MODES mode the CLI set
  appCursorKeys: boolean; // live DEC mode ?1 (DECCKM) for arrow-key encoding in interactive pickers
  interactiveSteps: InteractiveStep[];
  interactiveTimer: NodeJS.Timeout | null;
  interactiveActive: InteractiveActive | null;
  tail: string; // end of the previous PTY chunk, so a mode switch split across chunks is still seen
  trimmed: boolean; // buf has lost its start
  scrollDirty: boolean; // buf changed since it was last written to disk
  scrollWriting: boolean; // async scrollback write currently in flight
  scrollSaveGen: number; // bumped on sync save or removal so stale async writes never overwrite newer data
  firstOutAt: number; // 0 until the PTY first writes
  lastOutAt: number; // 0 until the PTY writes non-empty output
  initialPromptPending: boolean; // true until the launch prompt's first hook arrives, so spawn jitter cannot reorder tasks
  agyLogFile?: string; // per-session `--log-file` path for agy
  agyGate: AgyLaunchGate | null; // holds agy initial/early prompts until Mendel experiments refresh
  agyHookUnverified: boolean; // true when agyGate opened via timeout fallback
  agyTurnSeq: number;
  agyTurn: AgyTurnTracker | null; // per-turn baseline for zero-hook statusline fallback & idempotent settlement
  agyTurnHookSeen: boolean; // true once PreInvocation/PostInvocation/Stop/StopFailure was accepted (SessionStart alone does not count)
  agyLastSettledBytes: number; // EOF byte offset anchored from resume or last settled turn (prevents cross-turn bleed)
  codexTurn: CodexTurnWatch | null;
  codexFailedTurnIds: string[]; // recent turns settled from the transcript; a late real Stop for one is ignored
  agyLastStopAt: number; // timestamp of last accepted lifecycle Stop/StopFailure (filters out-of-order statusline working)
  agyLastSettledTurn: AgySettledRecord | null; // last settled turn fingerprint so late Stop from Turn A never settles Turn B
}

// DEC private modes that change how the page's terminal behaves: alternate screen, mouse reporting (Claude Code's
// fullscreen mode, whose menus take clicks), focus events and bracketed paste. The replay buffer loses its start once
// it is trimmed, so their last state is sent ahead of it.
const REPLAY_MODES = new Set([47, 1047, 1049, 1000, 1002, 1003, 1005, 1006, 1015, 1004, 2004]);
const MODE_TAIL = 32; // longer than any mode sequence the CLIs send
export function trackModes(modes: Map<number, boolean>, text: string): void {
  for (const m of text.matchAll(/\x1b\[\?([\d;]+)([hl])/g)) {
    for (const n of m[1].split(';').map(Number)) if (REPLAY_MODES.has(n)) modes.set(n, m[2] === 'h');
  }
}
export function modePrefix(modes: Map<number, boolean>): string {
  return [...modes].filter(([, on]) => on).map(([n]) => `\x1b[?${n}h`).join('');
}

export interface SessionManagerConfig {
  port: number;
  token: string;
  stateDir: string;
  conptyChunking?: boolean; // defaults to process.platform === 'win32'
  agyLaunchGateTimeoutMs?: number; // defaults to AGY_LAUNCH_GATE_TIMEOUT_MS (20s)
  agyIdleFallbackMs?: number; // defaults to AGY_IDLE_FALLBACK_SETTLE_MS (3s)
  codexFailurePollMs?: number; // defaults to CODEX_FAILURE_POLL_MS (1.5s)
}

export interface SpawnOptions {
  taskId: string;
  projectId?: string;
  agent: AgentKind;
  cwd: string;
  prompt: string;
  model?: string; // optional CLI model slug (agy --model, claude --model, codex -m)
  reasoningEffort?: ReasoningEffort; // optional CLI reasoning effort override
  cols?: number;
  rows?: number;
  resume?: string; // native session id to reopen
  instructions?: string; // standing instructions appended to the CLI's system prompt (see buildLaunch)
  instructionsDir?: string; // custom directory for agy per-role AGENTS.md
  extraDirs?: string[]; // additional workspace folders granted via --add-dir
  readOnly?: boolean; // enforce CLI-native read-only mode where supported
  readOnlyGuard?: boolean; // with readOnly: add the PreToolUse guard for delegated reviewers/advisors (see buildLaunch)
  disablePeerToken?: boolean; // do not issue WORKBENCH_PEER_TOKEN / collab env (used by room bots)
  permissionMode?: PermissionMode; // default 'full'; 'normal' omits skip-permission flags
  cliMeta?: LaunchCliMeta; // resolved executable & flags for generic/custom CLIs
}

// Hook events that mean a prompt was submitted, i.e. the CLI now has a saved conversation.
const PROMPT_EVENTS = new Set(['UserPromptSubmit', 'PreInvocation']);

// Native conversation id after a hook: the first id is taken from any event; later only SessionStart may change it
// (the CLI switched conversations in-process, e.g. claude /resume). Switching to a resumed conversation makes it
// resumable at once; any other source waits for the next prompt event.
export function nativeIdUpdate(
  current: string | null, event: string, incoming: unknown, source: unknown,
): { id: string; resumable?: boolean } | undefined {
  if (typeof incoming !== 'string' || !incoming || incoming === current) return undefined;
  if (current === null) return { id: incoming };
  if (event !== 'SessionStart') return undefined;
  return { id: incoming, resumable: source === 'resume' };
}

const normPath = (p: string) => {
  const clean = path.resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
};

// Interactive agy sessions launched by Shoal carry both the project cwd and `<stateDir>/agy-hooks` in workspacePaths.
// A nested `agy -p` run inside a shell tool (or a branched worker workspace) lacks the project cwd.
// agy leaves a folder it does not trust yet out of workspacePaths, so a session started in a new folder lists only the
// folders Shoal added (agy-hooks, the project's collab folder, agy-instructions). It counts as primary only when it
// lists our collab folder and nothing else: a branched worker lists its copy of the project.
export function agyPrimaryWorkspaces(
  cwd: string,
  stateDir: string,
  workspacePaths: unknown,
  collabDir?: string,
  extraDirs?: string[],
): boolean {
  if (!Array.isArray(workspacePaths)) return true;
  const have = new Set(workspacePaths.filter((x): x is string => typeof x === 'string' && x.length > 0).map(normPath));
  const hooks = normPath(path.join(stateDir, 'agy-hooks'));
  if (!have.has(hooks)) return false;
  if (have.has(normPath(cwd))) return true;
  const normExtras = (extraDirs ?? []).filter(Boolean).map(normPath);
  const anchorDirs = [
    ...(collabDir ? [normPath(collabDir)] : []),
    ...normExtras,
  ];
  if (anchorDirs.length === 0 || !anchorDirs.some(d => have.has(d))) return false;
  const instrBase = normPath(path.join(stateDir, 'agy-instructions'));
  const isOwnInstructionsDir = (p: string): boolean => {
    if (p === instrBase) return true;
    if (!p.startsWith(`${instrBase}${path.sep}`)) return false;
    const child = p.slice(instrBase.length + 1);
    return /^[0-9a-f]{8}$/.test(child);
  };
  const ours = new Set([hooks, normPath(path.join(stateDir, AGY_READONLY_DIR)), instrBase, ...anchorDirs]);
  return [...have].every(p => ours.has(p) || isOwnInstructionsDir(p));
}

// agy emits Stop with `fullyIdle: false` (or `continuationActive: true`) when the main agent pauses its turn solely to
// wait on async subagents or background commands and will auto-resume without user input.
export function isAgyIntermediateStop(p: Record<string, unknown>): boolean {
  if (typeof p.error === 'string' && p.error.trim() !== '') return false;
  if (extractHookTurnError('Stop', p)) return false;
  if (detectLimit('agy', 'Stop', p)) return false;
  return p.fullyIdle === false || p.continuationActive === true;
}

export type AgyHookAction =
  | { kind: 'ignore' } // subagent, swarm worker, or nested CLI: logged for token usage, ignored for session/task state
  | { kind: 'intermediate-stop'; nativeId?: string; resumable?: boolean }
  | { kind: 'primary'; nativeId?: string; resumable?: boolean };

// Classifies an agy hook so background subagents (`invoke_subagent`), swarm workers, and nested `agy -p` calls never
// hijack `nativeSessionId` / `transcriptPath` or trigger premature `待验收` cards, while genuine in-TUI `/resume` or
// `/new` conversation switches (which enter via SessionStart or PreInvocation with a non-empty lastUserInput) still track.
export function agyHookDisposition(opts: {
  currentId: string | null;
  event: string;
  payload: Record<string, unknown>;
  cwd: string;
  stateDir: string;
  collabDir?: string;
  extraDirs?: string[];
}): AgyHookAction {
  const { currentId, event, payload: p, cwd, stateDir, collabDir, extraDirs } = opts;
  if (event === 'RateLimits') return { kind: 'primary' };
  const conv = typeof p.conversationId === 'string' ? p.conversationId : '';
  if (!conv) return { kind: 'ignore' };
  if (currentId === null) {
    if (!agyPrimaryWorkspaces(cwd, stateDir, p.workspacePaths, collabDir, extraDirs)) return { kind: 'ignore' };
    if (agyConversationState(conv).kind === 'subagent') return { kind: 'ignore' };
    if (event === 'Stop' && isAgyIntermediateStop(p)) return { kind: 'intermediate-stop', nativeId: conv };
    return { kind: 'primary', nativeId: conv };
  }
  if (conv !== currentId) {
    if (event !== 'SessionStart' && event !== 'PreInvocation') return { kind: 'ignore' };
    if (!agyPrimaryWorkspaces(cwd, stateDir, p.workspacePaths, collabDir, extraDirs)) return { kind: 'ignore' };
    if (typeof p.lastUserInput !== 'string' || p.lastUserInput.trim() === '') return { kind: 'ignore' };
    const st = agyConversationState(conv);
    if (st.kind === 'subagent' && !st.hasUserTurn) return { kind: 'ignore' };
    return { kind: 'primary', nativeId: conv, resumable: true };
  }
  if (event === 'Stop' && isAgyIntermediateStop(p)) return { kind: 'intermediate-stop' };
  return { kind: 'primary' };
}

// Text safe to paste: no paste markers or control characters other than newline and tab.
export function sanitizePaste(text: string): string {
  return text
    .replaceAll(PASTE_START, '')
    .replaceAll(PASTE_END, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

// Ctrl+J as a win32-input-mode key record (Vk;Sc;Uc;Kd;Cs;Rc_, down then up; ConPTY enables ?9001h itself).
// Codex on Windows reads key events, not the paste: a \n is kept only inside its ASCII paste-burst heuristic,
// so after Chinese text it was dropped. Ctrl+J is Codex's insert-newline key and works after any text.
// Only used on Windows: on POSIX Codex gets the whole text through bracketed paste, so a plain \n is kept.
export const CODEX_NEWLINE = '\x1b[74;36;10;1;8;1_\x1b[74;36;10;0;8;1_';

// Bytes to write for a paste: one bracketed-paste block, or a single line when the CLI has no bracketed paste.
// Newlines are \n by default, never \r (Codex submits on a \r even inside a paste); claude and agy keep \n in the input.
export function pasteFrame(text: string, bracketed: boolean, newline = '\n'): string {
  const clean = sanitizePaste(text);
  return bracketed ? PASTE_START + clean.replaceAll('\n', newline) + PASTE_END : clean.replace(/\n+/g, ' ');
}

const CONPTY_CSI_RE = /\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/y;
const CONPTY_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;
const CONPTY_ST_RE = /\x1b[PX^_][^\x1b]*\x1b\\/y;
const CONPTY_SS3_RE = /\x1bO[\x20-\x7e]/y;
const CONPTY_NF_RE = /\x1b[ -/]+[\x30-\x7e]/y;
const CONPTY_ESC2_RE = /\x1b[\x30-\x7e]/y;

function utf8CodePointBytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function nextEscapeTokenEnd(data: string, start: number): number {
  if (data.startsWith(CODEX_NEWLINE, start)) return start + CODEX_NEWLINE.length;
  for (const re of [CONPTY_CSI_RE, CONPTY_OSC_RE, CONPTY_ST_RE, CONPTY_SS3_RE, CONPTY_NF_RE, CONPTY_ESC2_RE]) {
    re.lastIndex = start;
    const m = re.exec(data);
    if (m) return start + m[0].length;
  }
  return start + 1;
}

function pushHardSplit(chunks: string[], text: string, limit: number): void {
  let start = 0;
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const b = utf8CodePointBytes(cp);
    if (bytes > 0 && bytes + b > limit) {
      chunks.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += b;
    i += step;
    if (bytes >= limit) {
      chunks.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
  }
  if (start < text.length) chunks.push(text.slice(start));
}

// Splits a PTY write into UTF-8 chunks bounded by `maxBytes` (default 1024B whenever total exceeds 2048B)
// without ever splitting a UTF-16 surrogate pair, multi-byte character, CODEX_NEWLINE, or valid ECMA-48 escape
// sequence that fits inside one 4096-byte ConPTY read block (`CONPTY_MAX_ATOMIC_TOKEN_BYTES`). Atomic escape tokens
// between `maxBytes + 1` and 4096B are isolated intact into their own chunk; only malformed/oversized escape tokens
// exceeding 4096B (or `maxBytes` when a custom small `maxBytes` is explicitly passed) are hard-split on UTF-8
// code-point boundaries. Any bracketed-paste closing marker (`\x1b[201~`) is always isolated into its own chunk.
export function splitConptyChunks(
  data: string,
  maxBytes = CONPTY_WRITE_CHUNK_BYTES,
  fastPathMaxBytes = maxBytes === CONPTY_WRITE_CHUNK_BYTES ? CONPTY_SINGLE_WRITE_MAX_BYTES : maxBytes,
): string[] {
  if (!data) return [];
  const limit = Math.max(1, Math.floor(maxBytes));
  const fastLimit = Math.max(limit, Math.floor(fastPathMaxBytes));
  const atomicLimit = maxBytes === CONPTY_WRITE_CHUNK_BYTES ? CONPTY_MAX_ATOMIC_TOKEN_BYTES : limit;
  if (data.length * 3 <= fastLimit || Buffer.byteLength(data, 'utf8') <= fastLimit) return [data];

  const chunks: string[] = [];
  let chunkStart = 0;
  let chunkEnd = 0;
  let chunkBytes = 0;

  const flush = () => {
    if (chunkEnd > chunkStart) chunks.push(data.slice(chunkStart, chunkEnd));
    chunkStart = chunkEnd;
    chunkBytes = 0;
  };

  let i = 0;
  while (i < data.length) {
    let tokEnd: number;
    let tokBytes: number;
    let isPasteEnd = false;
    if (data.charCodeAt(i) === 0x1b) {
      tokEnd = nextEscapeTokenEnd(data, i);
      const tok = data.slice(i, tokEnd);
      isPasteEnd = tok === PASTE_END;
      tokBytes = Buffer.byteLength(tok, 'utf8');
    } else {
      const cp = data.codePointAt(i)!;
      tokEnd = i + (cp > 0xffff ? 2 : 1);
      tokBytes = utf8CodePointBytes(cp);
    }

    if (isPasteEnd) {
      flush();
      chunks.push(PASTE_END);
      chunkStart = chunkEnd = tokEnd;
      chunkBytes = 0;
      i = tokEnd;
      continue;
    }

    if (tokBytes > atomicLimit) {
      flush();
      pushHardSplit(chunks, data.slice(i, tokEnd), limit);
      chunkStart = chunkEnd = tokEnd;
      chunkBytes = 0;
      i = tokEnd;
      continue;
    }

    if (tokBytes > limit) {
      flush();
      chunks.push(data.slice(i, tokEnd));
      chunkStart = chunkEnd = tokEnd;
      chunkBytes = 0;
      i = tokEnd;
      continue;
    }

    if (chunkBytes > 0 && chunkBytes + tokBytes > limit) flush();
    if (chunkEnd === chunkStart) chunkStart = i;
    chunkEnd = tokEnd;
    chunkBytes += tokBytes;
    if (chunkBytes >= limit) flush();
    i = tokEnd;
  }
  flush();
  return chunks;
}

function stripSubmitNewlines(d: string): string {
  let out = '';
  let inPaste = false;
  for (let i = 0; i < d.length; ) {
    if (!inPaste && d.startsWith(PASTE_START, i)) {
      inPaste = true;
      out += PASTE_START;
      i += PASTE_START.length;
    } else if (inPaste && d.startsWith(PASTE_END, i)) {
      inPaste = false;
      out += PASTE_END;
      i += PASTE_END.length;
    } else {
      const ch = d[i++];
      if (!inPaste && (ch === '\r' || ch === '\n')) continue;
      out += ch;
    }
  }
  return out;
}

function nextOpenPaste(open: boolean, chunk: string): boolean {
  const start = chunk.lastIndexOf(PASTE_START);
  const end = chunk.lastIndexOf(PASTE_END);
  if (start < 0 && end < 0) return open;
  return start > end;
}

export interface DeliveryState {
  status: SessionInfo['status'];
  statusSince: number;
  permBlocked: boolean;
  questionWaiting?: boolean;
  menuBlocked?: boolean;
  lastInputAt: number;
  lastDeliveryAt: number;
  initialPromptPending?: boolean;
  startupBlocked?: boolean;
  deliveringUntil?: number;
  inputDisabledUntil?: number;
  enterPending?: boolean;
  interactivePending?: boolean;
  hasDraft?: boolean;
  interruptedByUser?: boolean;
  queuePaused?: boolean;
  agyLaunchGate?: boolean;
}

export function enterReady(opts: {
  agent: AgentKind;
  chars: number;
  injectAt: number;
  lastOutAt: number;
  now: number;
}): { ready: boolean; nextDelayMs: number } {
  const floor = opts.agent === 'codex'
    ? Math.min(CODEX_ENTER_FLOOR_CAP_MS, ENTER_DELAY_MS + Math.ceil(Math.max(0, opts.chars) * CODEX_ENTER_MS_PER_CHAR))
    : ENTER_DELAY_MS;
  const elapsed = Math.max(0, opts.now - opts.injectAt);
  if (elapsed >= ENTER_MAX_WAIT_MS) return { ready: true, nextDelayMs: 0 };
  const floorRem = Math.max(0, floor - elapsed);
  const quietTarget = opts.agent === 'codex' ? CODEX_ECHO_QUIET_MS : ECHO_QUIET_MS;
  const quietRem = opts.lastOutAt > opts.injectAt
    ? Math.max(0, quietTarget - Math.max(0, opts.now - opts.lastOutAt))
    : 0;
  const wait = Math.max(floorRem, quietRem);
  if (wait <= 0) return { ready: true, nextDelayMs: 0 };
  return { ready: false, nextDelayMs: Math.min(ENTER_MAX_WAIT_MS - elapsed, Math.max(ENTER_POLL_MS, wait)) };
}

// Claude Code's paste handler scans each pasted line for paths ending in an image extension and runs async
// image/clipboard probes (`Promise.all`) while `isPasting` is true (rendering `Pasting…` in the footer).
// Any `\r` arriving while those probes are in flight is buffered and then discarded when the async branch
// finishes, leaving the pasted block stuck in the composer (`❯ [Pasted text #N +M lines]`).
const CLAUDE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const CLAUDE_PATH_SPLIT_RE = / (?=["']?(?:\/|[A-Za-z]:\\))/;
const CLAUDE_PASTING_INDICATOR_RE = /\bPasting(?:…|\.\.\.)/;
const CLAUDE_PASTING_LINE_RE = /(?:^|·\s*)Pasting(?:…|\.\.\.)(?:\s*·|$)/;
const CLAUDE_PROMPT_LINE_RE = /^\s*❯(?:[\s\u00a0]|$)/;
const AGY_PROMPT_LINE_RE = /^ ?>(?:[\s\u00a0]|$)/;
const CODEX_PROMPT_LINE_RE = /^\s*›(?:[\s\u00a0]|$)/;
const CLAUDE_MENU_PROMPT_RE = /^\s*❯[\s\u00a0]+(\d+)[.)](?:\s|$)/;
const AGY_MENU_PROMPT_RE = /^ ?>[\s\u00a0]+(\d+)[.)](?:\s|$)/;
const CODEX_MENU_PROMPT_RE = /^\s*›[\s\u00a0]+(\d+)[.)](?:\s|$)/;
const CLAUDE_NUMBERED_ITEM_RE = /^\s*(?:[❯›>][\s\u00a0]+)?(\d+)[.)](?:\s|$)/;
const CLAUDE_MENU_FOOTER_RE = /\bEnter to select\b|\bto navigate\b|↑\/↓|\bTab to amend\b|\bEsc to cancel\b/i;
const COMMON_MENU_OVERLAY_RE =
  /\bEnter to confirm\b|\benter\s+confirm\b|\bpress enter to (?:continue|confirm|proceed|accept)\b|[([]\s*y\s*\/\s*n\s*[)\]]|\bHow['’]s the CLI experience\b|\b1:\s*Bad\b.*\b0:\s*Dismiss\b|\bDo you trust\b|\bAllow\?\s*$/i;
const AGY_SURVEY_OVERLAY_RE = /\bHow['’]s the CLI experience\b|\b1:\s*Bad\b.*\b0:\s*Dismiss\b/i;
const CLAUDE_PLACEHOLDER_PROMPT_RE = /^Try\s+"/i;
const AGY_PLACEHOLDER_PROMPT_RE = /^(?:Auto mode:|Plan mode:|Ask anything|Type a message|Send a message|Enter a message)/i;
const CODEX_PLACEHOLDER_PROMPT_RE =
  /^(?:Improve documentation|Summarize recent commits|Explain this codebase|Write tests|Find and fix|Ask Codex|Type a message|Implement \{feature\})/i;
const CLAUDE_RULE_LINE_RE = /^[\s─━═\-]{10,}$/;
const CLAUDE_BUSY_SCREEN_RE = /\besc to (?:interrupt|cancel)\b|\brunning\s+\w+\s+hook\b/i;
const AGY_BUSY_FOOTER_RE = /\bPress up to edit queued messages\b/i;
const AGY_BUSY_ABOVE_RE =
  /^(?:▸\s+\S|[●○]\s+(?:Running|Generating|Thinking|Working|Loading|Editing)\b|(?:Generating|Thinking|Working|Loading|Compacting|Executing|Running(?:\s+command)?|Planning|Analyzing)\s*(?:\.{2,3}|…|\(\d+s\b))/i;
const CODEX_BUSY_ABOVE_RE =
  /^(?:[•●○]\s*(?:Working|Thinking|Running|Executing|Planning)\b.*(?:\(\d+s\b|\besc to interrupt\b|…|\.{3})|.*\bInput disabled until setup completes\b)/i;
const CLAUDE_IMAGE_TOKEN_RE = /\[Image\s*#\d+[^\]]*\]/i;
const CLAUDE_PASTED_TOKEN_RE = /\[Pasted text\s*#\d+(?:\s+\+(\d+)\s+lines?)?[^\]]*\]/i;
const PASTED_CHARS_TOKEN_RE = /\[Pasted (?:Content|text)(?:\s*#\d+)?(?:\s+\+\d+\s+lines?)?\s+(\d+)\s+chars?[^\]]*\]/i;
const COALESCED_DELEGATION_HEADER_RE = /^以下\s+\d+\s+个委派任务有新进展/;

function stripMatchingQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

export function claudeTextTriggersImageProbe(text: string): boolean {
  const clean = sanitizePaste(text);
  for (const line of clean.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (CLAUDE_IMAGE_EXT_RE.test(stripMatchingQuotes(trimmed))) return true;
    for (const tok of line.split(CLAUDE_PATH_SPLIT_RE)) {
      const t = tok.trim();
      if (t && CLAUDE_IMAGE_EXT_RE.test(stripMatchingQuotes(t))) return true;
    }
  }
  return false;
}

export interface ClaudePasteScreenState {
  promptRow: number;
  menu: boolean;
  pasting: boolean;
  busy: boolean;
  promptText: string | null;
}

const PI_BUSY_LINE_RE = /^(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(?:Working|Retrying|Compacting|Auto-compacting|Summarizing)|Retrying\s+\(\d+\/\d+\)|Compacting context\.\.\.|Auto-compacting\.\.\.)/i;
const PI_RULE_LINE_RE = /^(?:─{6,}|──\s+.*─{4,})$/;

function isRealDeepTui(agent: AgentKind): boolean {
  return agent === 'claude' || agent === 'codex' || agent === 'agy' || agent === 'pi';
}

function promptLineReFor(agent: AgentKind): RegExp {
  if (agent === 'agy') return AGY_PROMPT_LINE_RE;
  if (agent === 'codex') return CODEX_PROMPT_LINE_RE;
  return CLAUDE_PROMPT_LINE_RE;
}

function menuPromptReFor(agent: AgentKind): RegExp {
  if (agent === 'agy') return AGY_MENU_PROMPT_RE;
  if (agent === 'codex') return CODEX_MENU_PROMPT_RE;
  return CLAUDE_MENU_PROMPT_RE;
}

function isMenuFooterFor(agent: AgentKind, line: string): boolean {
  if (CLAUDE_MENU_FOOTER_RE.test(line)) return true;
  return agent !== 'claude' && COMMON_MENU_OVERLAY_RE.test(line);
}

function isInteractiveMenuAt(agent: AgentKind, lines: string[], row: number, scanBottom: number): boolean {
  const m = menuPromptReFor(agent).exec(lines[row]);
  if (!m) return false;
  const promptRe = promptLineReFor(agent);
  const num = Number(m[1]);
  let hasAdjacentNumbered = false;
  let blockTop = row;
  let blockBottom = row;
  for (let i = row + 1; i <= Math.min(scanBottom, row + 8); i++) {
    const t = lines[i].replace(/\u00a0/g, ' ').trim();
    if (!t) continue;
    if (CLAUDE_RULE_LINE_RE.test(t)) break;
    if (isMenuFooterFor(agent, t)) return true;
    const next = CLAUDE_NUMBERED_ITEM_RE.exec(lines[i]);
    if (next && Number(next[1]) !== num) {
      hasAdjacentNumbered = true;
      blockBottom = i;
    }
  }
  if (num >= 2) {
    for (let i = row - 1; i >= Math.max(0, row - 6); i--) {
      const t = lines[i].replace(/\u00a0/g, ' ').trim();
      if (!t) continue;
      if (CLAUDE_RULE_LINE_RE.test(t)) break;
      const prev = CLAUDE_NUMBERED_ITEM_RE.exec(lines[i]);
      if (prev && Number(prev[1]) < num) {
        hasAdjacentNumbered = true;
        blockTop = i;
      } else {
        break;
      }
    }
  }
  for (let i = Math.max(row + 1, scanBottom - 5); i <= scanBottom; i++) {
    if (isMenuFooterFor(agent, lines[i])) return true;
  }
  if (!hasAdjacentNumbered) return false;

  // Distinguish a multi-line numbered draft inside a `─── ... ───` composer box from an interactive menu:
  // a composer box has a horizontal rule directly above the first prompt line and a horizontal rule below the block,
  // whereas an interactive menu has a question/title line above option 1 and/or footer navigation hints below.
  let hasTopRule = false;
  for (let i = blockTop - 1; i >= Math.max(0, blockTop - 3); i--) {
    const t = lines[i].replace(/\u00a0/g, ' ').trim();
    if (!t) continue;
    hasTopRule = CLAUDE_RULE_LINE_RE.test(t);
    break;
  }
  let hasBottomRule = false;
  for (let i = blockBottom + 1; i <= Math.min(scanBottom, blockBottom + 8); i++) {
    const t = lines[i].replace(/\u00a0/g, ' ').trim();
    if (!t) continue;
    if (CLAUDE_RULE_LINE_RE.test(t)) {
      hasBottomRule = true;
      break;
    }
    if (promptRe.test(lines[i])) break;
  }
  if (hasTopRule && hasBottomRule) return false;
  return true;
}

function hasRuleNearRow(lines: string[], row: number, scanBottom: number): boolean {
  for (let i = Math.max(0, row - 2); i < row; i++) {
    if (CLAUDE_RULE_LINE_RE.test(lines[i].trim())) return true;
  }
  for (let i = row + 1; i <= Math.min(scanBottom, row + 6); i++) {
    if (CLAUDE_RULE_LINE_RE.test(lines[i].trim())) return true;
  }
  return false;
}

export function inspectDeliveryScreen(agent: AgentKind, lines: string[]): ClaudePasteScreenState {
  let scanBottom = lines.length - 1;
  while (scanBottom >= 0 && !lines[scanBottom].replace(/\u00a0/g, ' ').trim()) scanBottom--;
  if (scanBottom < 0) return { promptRow: -1, menu: false, pasting: false, busy: false, promptText: null };

  if (agent === 'pi') {
    let bottomRule = -1;
    let topRule = -1;
    const minScan = Math.max(0, scanBottom - 18);
    for (let i = scanBottom; i >= minScan; i--) {
      const t = lines[i].replace(/\u00a0/g, ' ').trim();
      if (!PI_RULE_LINE_RE.test(t) && !CLAUDE_RULE_LINE_RE.test(t)) continue;
      if (bottomRule < 0) {
        bottomRule = i;
      } else if (bottomRule - i <= 14) {
        topRule = i;
        break;
      }
    }
    let menu = false;
    let busy = false;
    let promptRow = topRule >= 0 && bottomRule > topRule + 1 ? topRule + 1 : -1;
    const footerStart = bottomRule >= 0 ? bottomRule + 1 : Math.max(0, scanBottom - 6);
    for (let i = footerStart; i <= scanBottom; i++) {
      const t = lines[i].replace(/\u00a0/g, ' ').trim();
      if (CLAUDE_BUSY_SCREEN_RE.test(t) || ACTIVE_TURN_AFTER_LINE_RE.test(t) || PI_BUSY_LINE_RE.test(t)) busy = true;
      if (isMenuFooterFor(agent, t)) menu = true;
    }
    if (topRule >= 0) {
      for (let i = Math.max(0, topRule - 5); i < topRule; i++) {
        const t = lines[i].replace(/\u00a0/g, ' ').trim();
        if (CLAUDE_BUSY_SCREEN_RE.test(t) || ACTIVE_TURN_AFTER_LINE_RE.test(t) || PI_BUSY_LINE_RE.test(t)) busy = true;
        if (isMenuFooterFor(agent, t)) menu = true;
      }
    }
    if (menu) promptRow = -1;
    let promptText: string | null = null;
    if (promptRow >= 0) {
      let body = '';
      for (let i = topRule + 1; i < bottomRule; i++) {
        const cont = lines[i].replace(/\u00a0/g, ' ').trim();
        if (cont) {
          promptRow = i;
          body = cont;
          break;
        }
      }
      promptText = body;
    }
    return { promptRow, menu, pasting: false, busy, promptText };
  }

  const promptRe = promptLineReFor(agent);
  let promptRow = -1;
  let menu = false;
  const minScan = Math.max(0, scanBottom - 18);
  for (let i = scanBottom; i >= minScan; i--) {
    const l = lines[i];
    if (!promptRe.test(l)) continue;
    if (isInteractiveMenuAt(agent, lines, i, scanBottom)) {
      menu = true;
      break;
    }
    // For agy (`>`), avoid misclassifying a markdown blockquote high in the scrollback when no composer is visible:
    // accept `>` only when framed by composer rules or within the bottom composer/footer zone.
    if (agent === 'agy' && i < scanBottom - 6 && !hasRuleNearRow(lines, i, scanBottom)) continue;
    promptRow = i;
    break;
  }
  let bottomRule = -1;
  if (promptRow >= 0) {
    for (let i = promptRow + 1; i <= Math.min(scanBottom, promptRow + 12); i++) {
      if (CLAUDE_RULE_LINE_RE.test(lines[i].trim())) {
        bottomRule = i;
        break;
      }
    }
  }
  // Scan footer strictly BELOW any closing composer rule so multi-line drafts inside the composer box
  // (e.g. containing "Press Enter to confirm") are never misclassified as interactive menu footers.
  const footerStart = promptRow >= 0
    ? (bottomRule >= 0 ? bottomRule + 1 : promptRow + 1)
    : Math.max(0, scanBottom - 8);
  let pasting = false;
  let busy = false;
  for (let i = footerStart; i <= scanBottom; i++) {
    const t = lines[i].replace(/\u00a0/g, ' ').trim();
    if (agent === 'claude' && CLAUDE_PASTING_LINE_RE.test(t)) pasting = true;
    if (CLAUDE_BUSY_SCREEN_RE.test(t) || ACTIVE_TURN_AFTER_LINE_RE.test(t)) busy = true;
    if (agent === 'agy' && AGY_BUSY_FOOTER_RE.test(t)) busy = true;
    if (agent === 'codex' && CODEX_BUSY_ABOVE_RE.test(t)) busy = true;
    if (isMenuFooterFor(agent, t)) menu = true;
  }
  if (promptRow >= 0) {
    const aboveBusyMin = Math.max(0, promptRow - 5);
    const aboveSurveyMin = agent === 'agy' ? Math.max(0, promptRow - 8) : aboveBusyMin;
    for (let i = aboveSurveyMin; i < promptRow; i++) {
      const t = lines[i].replace(/\u00a0/g, ' ').trim();
      if (agent === 'agy' && AGY_SURVEY_OVERLAY_RE.test(t)) menu = true;
      if (i < aboveBusyMin) continue;
      if (CLAUDE_BUSY_SCREEN_RE.test(t) || ACTIVE_TURN_AFTER_LINE_RE.test(t)) busy = true;
      if (agent === 'agy') {
        if (AGY_BUSY_ABOVE_RE.test(t) || AGY_BUSY_FOOTER_RE.test(t)) busy = true;
      } else if (agent === 'codex') {
        if (CODEX_BUSY_ABOVE_RE.test(t)) busy = true;
      }
    }
  }
  if (menu) {
    promptRow = -1;
  }
  let promptText: string | null = null;
  if (promptRow >= 0) {
    const norm = lines[promptRow].replace(/\u00a0/g, ' ').trimStart();
    let body = norm.slice(1).trim();
    const placeholderRe =
      agent === 'agy' ? AGY_PLACEHOLDER_PROMPT_RE
        : agent === 'codex' ? CODEX_PLACEHOLDER_PROMPT_RE
          : CLAUDE_PLACEHOLDER_PROMPT_RE;
    if (placeholderRe.test(body)) body = '';
    if (!body && bottomRule > promptRow + 1) {
      for (let i = promptRow + 1; i < bottomRule; i++) {
        const cont = lines[i].replace(/\u00a0/g, ' ').trim();
        if (cont) {
          body = cont;
          break;
        }
      }
    }
    promptText = body;
  }
  return { promptRow, menu, pasting, busy, promptText };
}

export function inspectClaudePasteScreen(lines: string[]): ClaudePasteScreenState {
  return inspectDeliveryScreen('claude', lines);
}

export function deliveryPromptMatches(agent: AgentKind, promptText: string | null, cleanText: string): boolean {
  if (!promptText) return false;
  const got = promptText.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!got) return false;
  const want = cleanText.replace(/\s+/g, ' ').trim();
  if (!want) return false;
  if (agent === 'claude' && CLAUDE_IMAGE_TOKEN_RE.test(got) && claudeTextTriggersImageProbe(cleanText)) return true;
  const pastedChars = PASTED_CHARS_TOKEN_RE.exec(got);
  if (pastedChars) {
    const reported = Number(pastedChars[1]);
    const tol = Math.max(32, Math.ceil(cleanText.length * 0.1));
    return cleanText.length >= 20 && Math.abs(reported - cleanText.length) <= tol;
  }
  const pasted = CLAUDE_PASTED_TOKEN_RE.exec(got);
  if (pasted) {
    const lineCount = cleanText.split('\n').length;
    if (pasted[1] !== undefined) {
      const extraLines = Number(pasted[1]);
      const expectedExtra = lineCount - 1;
      if (lineCount >= 2 && extraLines >= 1 && extraLines <= expectedExtra + 2) {
        if ((agent === 'claude' && claudeTextTriggersImageProbe(cleanText)) || Math.abs(extraLines - expectedExtra) <= 2) return true;
      }
    } else if (lineCount >= 2 || cleanText.length >= 80) {
      return true;
    }
  }
  const probeLen = Math.min(want.length, got.length, 16);
  if (probeLen < Math.min(want.length, 4)) return false;
  const prefix = want.slice(0, probeLen);
  return got.startsWith(prefix) || want.startsWith(got.slice(0, probeLen));
}

export function claudePromptMatchesDelivery(promptText: string | null, cleanText: string): boolean {
  return deliveryPromptMatches('claude', promptText, cleanText);
}

// Detects whether the delivered message was already accepted and rendered into the visible conversation transcript
// above the composer (guarding against misclassifying a missing-start-hook turn as unsubmitted).
export function deliveryEchoedAbovePrompt(lines: string[], promptRow: number, cleanText: string): boolean {
  if (promptRow <= 0) return false;
  const nonEmptyLines = cleanText
    .split('\n')
    .map(l => l.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (nonEmptyLines.length === 0) return false;

  const aboveLines = lines
    .slice(0, promptRow)
    .map(l => l.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (aboveLines.length === 0) return false;

  const above = aboveLines.join(' ');
  const aboveCompact = above.replace(/\s+/g, '');
  const containsProbe = (probe: string): boolean => {
    if (!probe) return false;
    if (above.includes(probe)) return true;
    const compactProbe = probe.replace(/\s+/g, '');
    return compactProbe.length >= 10 && aboveCompact.includes(compactProbe);
  };

  const line1 = nonEmptyLines[0];
  if (line1.length < 6) {
    const exactMatch = aboveLines.some(l => l === line1 || (/^[>❯›]\s+/.test(l) && l.replace(/^[>❯›]\s+/, '') === line1));
    if (!exactMatch) return false;
    const line2 = nonEmptyLines[1];
    return !line2 || containsProbe(line2.slice(0, 160));
  }

  // Keep up to 240 chars of line 1 so full 80-char delegation titles + `(actor，第 N 轮)` stay intact.
  const probe1 = line1.slice(0, 240);
  if (!containsProbe(probe1)) return false;

  if (COALESCED_DELEGATION_HEADER_RE.test(line1)) {
    // Coalesced batches share the same header when child count matches; verify every included child header line
    // (or at least the first substantive non-divider, non-heading line) up to 240 chars.
    const itemLines: string[] = [];
    for (let i = 1; i < nonEmptyLines.length; i++) {
      if (/^###\s+\[\d+\/\d+\]$/.test(nonEmptyLines[i]) && i + 1 < nonEmptyLines.length) {
        itemLines.push(nonEmptyLines[i + 1]);
      }
    }
    if (itemLines.length > 0) {
      // Every item in a coalesced batch must be positively matched above the prompt so an older batch sharing item 1
      // (even after Markdown strips literal `### `) can never mask a swallowed newer batch with a different item 2.
      return itemLines.every(l => containsProbe(l.slice(0, 240)));
    }
    const fallbackLine = nonEmptyLines.slice(1).find(l => !/^[-─━═]{3,}$/.test(l) && !/^#{1,6}\s/.test(l) && l.length >= 8);
    if (fallbackLine && !containsProbe(fallbackLine.slice(0, 240))) return false;
  } else if (line1.length < 30) {
    const line2 = nonEmptyLines.slice(1).find(l => !/^[-─━═]{3,}$/.test(l) && !/^#{1,6}\s/.test(l) && l.length >= 8) ?? nonEmptyLines[1];
    if (line2 && !containsProbe(line2.slice(0, 160))) return false;
  }
  return true;
}

type ClaudePasteGateResult =
  | { status: 'ready' }
  | { status: 'pending'; nextDelayMs: number }
  | { status: 'timed_out' };

interface ClaudePasteProbeCache {
  outSeq: number;
  pending: boolean;
  wasPending: boolean;
}

// Whether the head of a session's queue may be pasted now.
export function deliverable(s: DeliveryState, now: number): boolean {
  return (s.status === 'needs_you' || s.status === 'idle')
    && now - s.statusSince >= SETTLE_MS
    && !s.permBlocked
    && !s.questionWaiting
    && !s.menuBlocked
    && !s.initialPromptPending
    && !s.startupBlocked
    && !s.enterPending
    && !s.interactivePending
    && !s.hasDraft
    && !s.interruptedByUser
    && !s.queuePaused
    && !s.agyLaunchGate
    && now >= (s.deliveringUntil ?? 0)
    && now >= (s.inputDisabledUntil ?? 0)
    && now - s.lastInputAt >= TYPING_QUIET_MS
    && now - s.lastDeliveryAt >= DELIVERY_GAP_MS;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

export interface SessionRepoGuard {
  resolveRepoKey(dir: string): string;
  checkRepoAccess(
    dir: string,
    opts?: { agent?: AgentKind; readOnly?: boolean; cachedLockKey?: string },
  ): { allowed: true; lockKey: string } | { allowed: false; lockKey: string; message: string };
}

export class SessionManager {
  private live = new Map<string, Live>();
  private dead = new Map<string, SessionInfo>(); // restored from disk, no process
  private closingSessions = new Map<string, ActiveSessionRef>(); // dropped sessions awaiting real proc.onExit
  private repoGuard: SessionRepoGuard | null = null;
  private compiledMemoryProvider: ((cwd: string) => { text: string; warnings: string[] } | null) | null = null;
  private onSyntheticStopCb: ((ev: SyntheticStopEvent) => void) | null = null;
  private onSyntheticFailureCb: ((ev: SyntheticFailureEvent) => void) | null = null;
  private peerTokens = new Map<string, string>(); // peerToken -> sessionId
  private listeners = new Set<(m: ServerMsg) => void>();
  private cfg: SessionManagerConfig;
  private queueTimer: NodeJS.Timeout | null = null;
  private deliveryBatchSeq = 0;
  private deliverySeq = 0;
  private lastDesktopActive = 0;
  private scrollTimer: NodeJS.Timeout | null = null;

  constructor(cfg: SessionManagerConfig) {
    this.cfg = cfg;
  }

  setRepoGuard(guard: SessionRepoGuard | null) {
    this.repoGuard = guard;
    if (guard) {
      for (const s of this.live.values()) {
        if (!s.repoLockKey) s.repoLockKey = guard.resolveRepoKey(s.cwd);
      }
    }
  }

  setCompiledMemoryProvider(provider: ((cwd: string) => { text: string; warnings: string[] } | null) | null) {
    this.compiledMemoryProvider = provider;
  }

  setOnSyntheticStop(cb: ((ev: SyntheticStopEvent) => void) | null) {
    this.onSyntheticStopCb = cb;
  }

  setOnSyntheticFailure(cb: ((ev: SyntheticFailureEvent) => void) | null) {
    this.onSyntheticFailureCb = cb;
  }

  activeRepoSessions(): ActiveSessionRef[] {
    const out: ActiveSessionRef[] = [];
    for (const [id, s] of this.live) {
      if (s.info.status === 'exited') continue;
      const lockKey = s.repoLockKey ?? this.repoGuard?.resolveRepoKey(s.cwd);
      if (!lockKey) continue;
      s.repoLockKey = lockKey;
      out.push({ sessionId: id, lockKey, agent: s.info.agent, readOnly: s.readOnly });
    }
    for (const ref of this.closingSessions.values()) {
      out.push(ref);
    }
    return out;
  }

  checkSessionWriteAllowed(id: string): { allowed: true } | { allowed: false; message: string } {
    if (!this.repoGuard) return { allowed: true };
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return { allowed: true };
    const res = this.repoGuard.checkRepoAccess(s.cwd, {
      agent: s.info.agent,
      readOnly: s.readOnly,
      cachedLockKey: s.repoLockKey,
    });
    if (!res.allowed) return { allowed: false, message: res.message };
    return { allowed: true };
  }

  // Terminal output is kept on disk so an exited session can still be shown after Shoal restarts.
  private scrollFile(id: string): string {
    return path.join(this.cfg.stateDir, 'scrollback', `${id}.log`);
  }

  private saveScrollback(s: Live) {
    s.scrollDirty = false;
    s.scrollSaveGen++;
    if (!s.buf) return;
    const file = this.scrollFile(s.info.id);
    const tmp = `${file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, (s.trimmed ? modePrefix(s.modes) : '') + s.buf);
      fs.renameSync(tmp, file);
    } catch (e) {
      s.scrollDirty = true;
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      console.warn('[scrollback]', (e as Error).message);
    }
  }

  private saveScrollbackAsync(s: Live) {
    if (s.scrollWriting || !s.scrollDirty || s.removed) return;
    s.scrollDirty = false;
    if (!s.buf) return;
    s.scrollWriting = true;
    const gen = ++s.scrollSaveGen;
    const file = this.scrollFile(s.info.id);
    const tmp = `${file}.tmp.${gen}`;
    const payload = (s.trimmed ? modePrefix(s.modes) : '') + s.buf;
    void (async () => {
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(tmp, payload);
        if (s.removed || s.scrollSaveGen !== gen) {
          await fsp.rm(tmp, { force: true }).catch(() => {});
          return;
        }
        // Check generation and commit rename synchronously in one turn so killAll()/onExit sync saves cannot be overwritten.
        fs.renameSync(tmp, file);
      } catch (e) {
        if (!s.removed && s.scrollSaveGen === gen) s.scrollDirty = true;
        console.warn('[scrollback]', (e as Error).message);
        await fsp.rm(tmp, { force: true }).catch(() => {});
      } finally {
        s.scrollWriting = false;
      }
    })();
  }

  private deleteScrollback(id: string) {
    fs.rm(this.scrollFile(id), { force: true }, e => { if (e) console.warn('[scrollback]', e.message); });
  }

  private armScrollSave() {
    if (this.scrollTimer) return;
    this.scrollTimer = setInterval(() => {
      const now = Date.now();
      for (const s of this.live.values()) {
        if (s.scrollDirty && !s.removed) this.saveScrollbackAsync(s);
        this.pruneDeliveries(s, now);
      }
    }, SCROLL_SAVE_MS);
    this.scrollTimer.unref?.();
  }

  markDesktopActive(now = Date.now()): void {
    this.lastDesktopActive = now;
  }

  lastDesktopActiveAt(): number {
    return this.lastDesktopActive;
  }

  private syncBlocked(s: Live): boolean {
    const next = s.permBlocked ? 'permission' : s.startupBlocked ? 'startup' : undefined;
    if (s.info.blocked === next) return false;
    if (next) s.info.blocked = next;
    else delete s.info.blocked;
    return true;
  }

  private resetDraft(s: Live) {
    s.hasDraft = false;
    s.draftLen = 0;
    s.draftComplex = false;
    s.pendingClearSeq = null;
  }

  private clearDraftTimer(s: Live) {
    if (s.draftTimer) clearTimeout(s.draftTimer);
    s.draftTimer = null;
  }

  private syncDraft(s: Live, debounceSeq = false): boolean {
    const next = s.hasDraft ? true : undefined;
    const nextSeq = s.hasDraft ? s.inputSeq : undefined;
    if (s.info.hasTerminalDraft === next && s.info.terminalDraftSeq === nextSeq) return false;
    const seqOnly = s.info.hasTerminalDraft === next;
    this.clearDraftTimer(s);
    if (next) {
      s.info.hasTerminalDraft = true;
      s.info.terminalDraftSeq = nextSeq;
    } else {
      delete s.info.hasTerminalDraft;
      delete s.info.terminalDraftSeq;
    }
    if (debounceSeq && seqOnly) {
      s.draftTimer = setTimeout(() => {
        s.draftTimer = null;
        this.emit({ t: 'session', session: s.info });
      }, 35);
      s.draftTimer.unref();
      return false;
    }
    return true;
  }

  flushDraft(id: string): void {
    const s = this.live.get(id);
    if (!s || !s.draftTimer) return;
    this.clearDraftTimer(s);
    this.emit({ t: 'session', session: s.info });
  }

  subscribe(fn: (m: ServerMsg) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(m: ServerMsg) {
    for (const fn of this.listeners) fn(m);
  }

  // Registers exited sessions loaded from the persisted state so they show up in snapshots.
  // Scrollback files of sessions that are no longer in the state are deleted.
  restore(infos: SessionInfo[]) {
    for (const i of infos) this.dead.set(i.id, i);
    const dir = path.join(this.cfg.stateDir, 'scrollback');
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const id = n.replace(/.log(.tmp)?$/, '');
      if (n.endsWith('.tmp') || (!this.dead.has(id) && !this.live.has(id))) fs.rmSync(path.join(dir, n), { force: true });
    }
  }

  // Clears the `interrupted` flag on restored sessions (e.g. when the user dismisses the recovery banner or batch-resumes).
  clearInterrupted(onlyIds?: ReadonlySet<string>): SessionInfo[] {
    const cleared: SessionInfo[] = [];
    for (const [id, info] of this.dead) {
      if (!info.interrupted || (onlyIds && !onlyIds.has(id))) continue;
      const next = { ...info };
      delete next.interrupted;
      this.dead.set(id, next);
      cleared.push(next);
    }
    return cleared;
  }

  list(): SessionInfo[] {
    return [...this.dead.values(), ...[...this.live.values()].map(s => s.info)];
  }

  replays(): { id: string; d: string }[] {
    return [...this.live.values()].filter(s => s.buf).map(s => ({ id: s.info.id, d: (s.trimmed ? modePrefix(s.modes) : '') + s.buf }));
  }

  // The wait a phone prompt answer is bound to: a live, blocked session's current waitSeq plus its replay at the same
  // instant (info is a copy, so a later change cannot leak into a screen read from this instant). Null when nothing waits.
  promptWait(id: string): { info: SessionInfo; waitSeq: number; outSeq: number; replay: string | null } | null {
    const s = this.live.get(id);
    if (!s || s.removed || s.info.status === 'exited' || !s.info.blocked) return null;
    return { info: { ...s.info }, waitSeq: s.waitSeq, outSeq: s.outSeq, replay: this.replayOf(id) };
  }

  // Writes a phone's prompt answer only if the same wait is still open (nothing typed, delivered or re-prompted since
  // `waitSeq` was read) and the screen it was read from is still the screen (no output since `outSeq`). 'redrawn'
  // means only the output moved on: the caller may read the screen again. Synchronous, so nothing can slip between the
  // check and the write.
  answerPrompt(id: string, waitSeq: number, outSeq: number, data: string): 'ok' | 'stale' | 'redrawn' {
    const s = this.live.get(id);
    if (!s || s.removed || s.info.status === 'exited' || !s.info.blocked || s.waitSeq !== waitSeq) return 'stale';
    if (s.outSeq !== outSeq) return 'redrawn';
    this.input(id, data, { fromMobile: true, promptAnswer: true });
    return 'ok';
  }

  // A live session's buffer, or the saved output of a session restored from disk.
  replayOf(id: string): string | null {
    const s = this.live.get(id);
    if (s) return s.buf ? (s.trimmed ? modePrefix(s.modes) : '') + s.buf : null;
    if (!this.dead.has(id)) return null;
    try {
      return fs.readFileSync(this.scrollFile(id), 'utf8') || null;
    } catch {
      return null;
    }
  }

  // True for sessions whose output `replays()` already sends on connect.
  hasLiveBuffer(id: string): boolean {
    return !!this.live.get(id)?.buf;
  }

  private log(obj: unknown) {
    try {
      fs.appendFileSync(path.join(this.cfg.stateDir, 'events.jsonl'), JSON.stringify(obj) + '\n');
    } catch (e) {
      console.error('[events.jsonl]', (e as Error).message);
    }
  }

  resolvePeerToken(token: string): { session: SessionInfo; subagentWait: boolean } | undefined {
    if (!token) return undefined;
    const got = Buffer.from(token);
    for (const [candidate, sid] of this.peerTokens) {
      const want = Buffer.from(candidate);
      if (got.length === want.length && crypto.timingSafeEqual(got, want)) {
        const s = this.live.get(sid);
        if (!s || s.removed || s.info.status === 'exited') return undefined;
        return { session: s.info, subagentWait: s.subagentWait };
      }
    }
    return undefined;
  }

  // Writes an ephemeral, owner-only session peer-auth file with an unpredictable filename, used ONLY when
  // Codex's shell_environment_policy strips inherited WORKBENCH_PORT / WORKBENCH_PEER_TOKEN.
  // Removed immediately on session exit/drop; crashed orphans are pruned after server bind via PID liveness check.
  private writePeerAuthFile(sessionId: string, peerToken: string): string {
    const dir = path.join(this.cfg.stateDir, 'peer-auth');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `peer-${crypto.randomBytes(16).toString('hex')}.json`);
    const payload = JSON.stringify({ version: 1, pid: process.pid, port: this.cfg.port, token: peerToken, sessionId });
    fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    }
    return file;
  }

  private removePeerAuthFile(file?: string): void {
    if (!file) return;
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }

  // Sweeps orphaned peer-*.json files whose owning Shoal PID is no longer alive (safe against concurrent instances).
  pruneStalePeerAuthFiles(): number {
    const dir = path.join(this.cfg.stateDir, 'peer-auth');
    let removed = 0;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException)?.code === 'EPERM';
      }
    };
    const now = Date.now();
    for (const entry of entries) {
      if (!/^peer-[0-9a-f-]+\.json$/i.test(entry)) continue;
      const full = path.join(dir, entry);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as { pid?: unknown; sessionId?: unknown };
        const ownerPid = typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
        if (ownerPid === process.pid) {
          const sid = typeof parsed.sessionId === 'string' ? parsed.sessionId : '';
          if (!sid || !this.live.has(sid)) {
            fs.rmSync(full, { force: true });
            removed++;
          }
        } else if (ownerPid !== null) {
          if (!isPidAlive(ownerPid)) {
            fs.rmSync(full, { force: true });
            removed++;
          }
        } else {
          // Legacy file without PID: only prune if older than 60s to avoid racing a concurrent writer.
          const st = fs.statSync(full);
          if (now - st.mtimeMs > 60_000) {
            fs.rmSync(full, { force: true });
            removed++;
          }
        }
      } catch {
        try {
          const st = fs.statSync(full);
          if (now - st.mtimeMs > 60_000) {
            fs.rmSync(full, { force: true });
            removed++;
          }
        } catch { /* ignore */ }
      }
    }
    return removed;
  }

  spawn(o: SpawnOptions): SessionInfo {
    let cachedRepoLockKey: string | undefined;
    if (this.repoGuard) {
      const check = this.repoGuard.checkRepoAccess(o.cwd, { agent: o.agent, readOnly: o.readOnly });
      if (!check.allowed) {
        throw new CockpitLockError(409, check.message, 'repo-locked-by-run');
      }
      cachedRepoLockKey = check.lockKey;
    }
    const id = crypto.randomUUID();
    const deep = isDeepAgent(o.agent);
    const permissionMode: PermissionMode = o.permissionMode === 'normal' ? 'normal' : 'full';
    const allowPeer = deep && !o.disablePeerToken;
    const peerToken = allowPeer ? crypto.randomBytes(32).toString('hex') : '';
    const collabDir = allowPeer && o.projectId ? path.join(this.cfg.stateDir, 'collab', o.projectId) : undefined;
    const compiledMem = deep && this.compiledMemoryProvider ? this.compiledMemoryProvider(o.cwd) : null;
    if (compiledMem?.warnings?.length) {
      for (const w of compiledMem.warnings) console.warn('[cockpit-memory]', w);
    }
    const effectiveInstructions = deep
      ? [o.instructions?.trim(), compiledMem?.text?.trim()].filter(Boolean).join('\n\n') || undefined
      : undefined;
    const extraDirs = [
      ...(o.extraDirs ?? []),
      ...(o.instructionsDir && effectiveInstructions ? [o.instructionsDir] : []),
    ].filter(Boolean);
    const codexPolicy = allowPeer && o.agent === 'codex' ? codexPeerAuthPolicy(o.cwd) : null;
    const peerAuthFile = codexPolicy?.allowSet && codexPolicy.needsAuthFile
      ? this.writePeerAuthFile(id, peerToken)
      : undefined;
    let launch: ReturnType<typeof buildLaunch>;
    let proc: pty.IPty;
    const cols = clamp(o.cols ?? 120, 20, 500);
    const rows = clamp(o.rows ?? 36, 5, 200);
    const spawnNow = Date.now();
    const deferAgyPrompt = o.agent === 'agy' && !o.resume && Boolean(o.prompt.trim());
    const deferredAgyPromptText = deferAgyPrompt ? prepareAgyDeferredPrompt(o.prompt, id, this.cfg.stateDir) : null;
    const agyLogFile = o.agent === 'agy' ? agySessionLogFile(this.cfg.stateDir, id, spawnNow) : undefined;
    if (agyLogFile) {
      const activeFiles = new Set<string>([agyLogFile]);
      for (const live of this.live.values()) {
        if (live.agyLogFile) activeFiles.add(live.agyLogFile);
      }
      pruneAgyLogs(this.cfg.stateDir, { activeFiles, now: spawnNow });
    }
    try {
      launch = buildLaunch({
        agent: o.agent, sessionId: id, prompt: deferAgyPrompt ? '' : o.prompt, stateDir: this.cfg.stateDir,
        resume: o.resume, model: o.model, reasoningEffort: o.reasoningEffort, collabDir,
        extraDirs: o.extraDirs, instructionsDir: o.instructionsDir,
        instructions: effectiveInstructions,
        readOnly: o.readOnly, readOnlyGuard: o.readOnlyGuard,
        permissionMode, peerAuthFile, logFile: agyLogFile, cliMeta: o.cliMeta,
      });
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !ENV_STRIP.test(k))) as Record<string, string>;
      Object.assign(env, {
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
      });
      appendMissingWinPathDirs(env, getRefreshedWinPathDirs());
      if (deep) {
        // Always on PATH: agy resolves its hook and status line commands (`shoal-hook`, `shoal-statusline`) through PATH,
        // so without it room bots never report lifecycle hooks. `shoal` itself still refuses to run without a peer token.
        prependEnvPath(env, path.join(this.cfg.stateDir, 'bin'));
        // A server started from inside a Shoal session inherits that session's peer env; room bots must not (case-insensitive for Windows).
        if (!allowPeer) {
          for (const k of Object.keys(env)) {
            if (/^(WORKBENCH_PEER_TOKEN|WORKBENCH_PEER_AUTH_FILE|WORKBENCH_COLLAB_DIR|WORKBENCH_PEERS_FILE)$/i.test(k)) delete env[k];
          }
        }
        Object.assign(env, {
          // Claude Code only turns on synchronized output (DEC 2026) for terminals it recognizes; xterm.js supports it, and
          // without it half-drawn frames show the cursor jumping around the spinner and status lines.
          ...(o.agent === 'claude' ? { CLAUDE_CODE_FORCE_SYNC_OUTPUT: '1' } : {}),
          WORKBENCH_SESSION_ID: id,
          WORKBENCH_PORT: String(this.cfg.port),
          WORKBENCH_HOOK_TOKEN: this.cfg.token,
          ...(peerToken ? { WORKBENCH_PEER_TOKEN: peerToken } : {}),
          WORKBENCH_NODE: process.execPath,
          ...(collabDir ? { WORKBENCH_COLLAB_DIR: collabDir, WORKBENCH_PEERS_FILE: path.join(collabDir, 'PEERS.md') } : {}),
        });
      }
      // Our status line (for the rate limits) replaces the user's own; the relay script runs theirs.
      const userSl = o.agent === 'claude' ? userStatusLine(o.cwd) : o.agent === 'agy' ? agyUserStatusLine().command : undefined;
      if (userSl) env.WORKBENCH_USER_STATUSLINE = userSl;
      proc = pty.spawn(launch.file, launch.verbatimArgs ?? launch.args, { name: 'xterm-256color', cols, rows, cwd: o.cwd, env });
    } catch (err) {
      this.removePeerAuthFile(peerAuthFile);
      throw err;
    }
    const now = Date.now();
    const s: Live = {
      info: {
        id, taskId: o.taskId, agent: o.agent, nativeSessionId: launch.nativeSessionId,
        resumable: deep && Boolean(o.resume || o.prompt),
        permissionMode,
        status: 'starting', statusSince: now, startedAt: now, exitCode: null, cols, rows,
      },
      cwd: o.cwd, readOnly: o.readOnly, repoLockKey: cachedRepoLockKey, collabDir, extraDirs: extraDirs.length ? extraDirs : undefined, peerToken, peerAuthFile, proc, buf: '', quiet: null, removed: false, exitWaiters: [],
      queue: [], recentDeliveries: [], pendingSeq: 0, permBlocked: false, questionWaiting: false, midTurnWait: false, promptResumeArmed: false, promptResumeTail: '', menuBlocked: false, menuBlockedOutSeq: 0, startupBlocked: false, firstTurnSeen: false, startupTail: '', codexTail: '', inputDisabledUntil: 0,
      hasDraft: false, draftLen: 0, draftComplex: false, draftTimer: null,
      interruptedByUser: false, escInterruptUntil: 0, interruptTail: '', interruptSettleTimer: null, lastPtyInterruptAt: 0, lastPtyInterruptConvId: null, lastInputAt: 0, lastDeliveryAt: 0, deliveringUntil: 0,
      inputSeq: 0, pendingClearSeq: null, waitSeq: 0, outSeq: 0, totalOutBytes: 0, hookSeen: false, enterTimer: null, enterPending: false, enterSystem: false, enterDeliveryId: 0, enterGen: 0, enterSystemArmed: false, enterOnRollback: null, enteringInput: null, postEnterTimer: null, postEnterSystemArmed: false, postEnterPromptEmpty: false, postEnterOnRollback: null, deliveryGen: 0, lastClaudePastingAt: 0,
      screenTerm: isRealDeepTui(o.agent) ? new HeadlessTerminal({ cols, rows, scrollback: 0, allowProposedApi: true }) : null,
      screenOps: [],
      screenPendingBytes: 0,
      screenWriting: false,
      screenNeedsResync: false,
      screenResyncSeq: 0,
      screenFlushWaiters: [],
      pasteWriter: null,
      systemInjectedPending: 0, systemInjectedUntil: 0, subagentWait: false,
      modes: new Map(), appCursorKeys: false, interactiveSteps: [], interactiveTimer: null, interactiveActive: null, tail: '', trimmed: false, scrollDirty: false, scrollWriting: false, scrollSaveGen: 0, firstOutAt: 0, lastOutAt: 0,
      initialPromptPending: deep && !deferAgyPrompt && Boolean(o.prompt && !o.resume),
      agyLogFile,
      agyGate: agyLogFile
        ? {
            active: true,
            startedAt: now,
            logPath: agyLogFile,
            logOffset: 0,
            logTail: '',
            logConvIds: new Set<string>(),
            expRefreshed: false,
            quotaSeenAt: 0,
            cycleModeSeenAt: 0,
            pendingPrompt: deferredAgyPromptText,
            pollTimer: null,
          }
        : null,
      agyHookUnverified: false,
      agyTurnSeq: 0,
      agyTurn: null,
      agyTurnHookSeen: false,
      agyLastSettledBytes: (() => {
        if (o.agent !== 'agy' || !o.resume) return 0;
        const tp = agyTranscriptFile(o.resume);
        if (!tp) return 0;
        try { return fs.statSync(tp).size; } catch { return 0; }
      })(),
      codexTurn: null,
      codexFailedTurnIds: [],
      agyLastStopAt: 0,
      agyLastSettledTurn: null,
    };
    this.live.set(id, s);
    if (peerToken) this.peerTokens.set(peerToken, id);
    if (s.agyGate) this.startAgyLaunchGate(s);
    this.armQuiet(s);
    this.armScrollSave();
    proc.onData(d => {
      const outNow = Date.now();
      if (!s.firstOutAt) s.firstOutAt = outNow;
      if (d) {
        s.lastOutAt = outNow;
        s.outSeq++;
        s.totalOutBytes += d.length;
      }
      const prevTail = s.tail;
      const joined = prevTail + d;
      trackModes(s.modes, joined);
      for (const m of joined.matchAll(/\x1b\[\?([\d;]+)([hl])/g)) {
        if (m[1].split(';').includes('1')) s.appCursorKeys = m[2] === 'h';
      }
      s.tail = joined.slice(-MODE_TAIL);
      if (s.info.agent === 'claude' && joined.includes('Pasting') && CLAUDE_PASTING_INDICATOR_RE.test(stripAnsiForMatch(joined))) {
        s.lastClaudePastingAt = outNow;
      }
      if (deep && !s.firstTurnSeen) {
        s.startupTail = (s.startupTail + stripAnsiForMatch(prevTail + d)).slice(-1024);
        if (!s.startupBlocked && STARTUP_BLOCK_RE.test(s.startupTail)) {
          s.startupBlocked = true;
          s.waitSeq++;
          this.abortInteractiveSteps(s, 'blocked');
          let stateChanged = false;
          if (s.pasteWriter?.source === 'deliver' || s.enterPending || s.enterTimer !== null) {
            const stage = s.pasteWriter?.source === 'deliver' ? 'paste' : 'enter';
            this.cancelPasteWriter(s, true);
            this.stopEnter(s, 'uncertain', 'interrupted', { stage, reason: 'startup-blocked' });
            s.hasDraft = s.draftComplex = true;
            this.syncDraft(s);
            stateChanged = true;
          } else if (s.pasteWriter) {
            this.cancelPasteWriter(s, true);
            s.hasDraft = s.draftComplex = true;
            stateChanged = this.syncDraft(s);
          }
          if (s.agyGate?.active) {
            // Trust / hooks-review prompt blocks startup: keep the launch gate active (paused while startupBlocked)
            // so pendingPrompt is NEVER delivered before Mendel experiments finish after trust is accepted, while
            // armQuiet immediately surfaces needs_you + blocked:'startup' for the user.
            this.armQuiet(s);
          }
          if ((this.syncBlocked(s) || stateChanged) && !s.removed) this.emit({ t: 'session', session: s.info });
        }
      }
      if (s.info.agent === 'codex') {
        s.codexTail = (s.codexTail + stripAnsiForMatch(prevTail + d)).slice(-1024);
        const disIdx = s.codexTail.lastIndexOf('Input disabled until setup completes');
        const rdyIdx = s.codexTail.lastIndexOf('Sandbox ready');
        if (disIdx >= 0 && rdyIdx < disIdx && s.codexTail.slice(Math.max(0, disIdx - 240), disIdx).includes('Setting up sandbox')) {
          if (s.inputDisabledUntil <= outNow) s.inputDisabledUntil = outNow + CODEX_SANDBOX_WAIT_MS;
        } else if (rdyIdx >= 0 && s.inputDisabledUntil > outNow + CODEX_SANDBOX_SETTLE_MS) {
          s.inputDisabledUntil = outNow + CODEX_SANDBOX_SETTLE_MS;
        }
      }
      if (s.info.status === 'needs_you' && s.midTurnWait && s.promptResumeArmed && d) {
        s.promptResumeTail = (s.promptResumeTail + d).slice(-2048);
        if (hasMidTurnResumeOutput(s.info.agent, s.promptResumeTail)) {
          this.confirmPromptResumed(s, 'pty', outNow);
        }
      }
      if (s.info.status === 'working' && s.escInterruptUntil > outNow) {
        if (s.interruptSettleTimer) {
          if (hasActiveTurnOutput(s.info.agent, prevTail + d)) {
            clearTimeout(s.interruptSettleTimer);
            s.interruptSettleTimer = null;
            s.interruptTail = '';
          }
        } else {
          s.interruptTail = (s.interruptTail + d).slice(-4096);
          const det = detectPtyTurnInterrupted(s.info.agent, s.interruptTail);
          if (det === 'active-after') {
            s.interruptTail = '';
          } else if (det === 'confirmed') {
            const isAltScreen = s.modes.get(1049) === true || s.modes.get(47) === true || s.modes.get(1047) === true;
            if (!isAltScreen) {
              this.confirmPtyInterrupt(s, outNow);
            } else {
              s.interruptSettleTimer = setTimeout(() => {
                s.interruptSettleTimer = null;
                this.confirmPtyInterrupt(s, Date.now());
              }, ESC_ALT_SETTLE_MS);
              s.interruptSettleTimer.unref?.();
            }
          }
        }
      }
      s.buf += d;
      s.scrollDirty = true;
      if (s.buf.length > BUF_MAX) {
        let tail = s.buf.slice(-BUF_KEEP);
        const nl = tail.indexOf('\n');
        if (nl >= 0 && nl < 4096) tail = tail.slice(nl + 1);
        s.buf = tail;
        s.trimmed = true;
      }
      if (d && s.screenTerm) this.feedScreenTerm(s, d);
      if (s.info.status === 'starting') {
        if (!deep && d) this.apply(s, { type: 'ready' });
        else this.armQuiet(s);
      }
      if (!s.removed) this.emit({ t: 'out', id, d });
    });
    proc.onExit(e => {
      this.closingSessions.delete(id);
      if (s.peerToken) this.peerTokens.delete(s.peerToken);
      this.removePeerAuthFile(s.peerAuthFile);
      s.peerAuthFile = undefined;
      if (s.quiet) clearTimeout(s.quiet);
      this.stopAgyLaunchGate(s);
      this.clearAgyTurnTimer(s);
      this.clearCodexTurn(s);
      if (s.agyLogFile) {
        const activeFiles = new Set<string>();
        for (const live of this.live.values()) {
          if (live.info.id !== id && live.agyLogFile) activeFiles.add(live.agyLogFile);
        }
        pruneAgyLogs(this.cfg.stateDir, { activeFiles });
      }
      this.clearEscInterrupt(s);
      this.clearLastPtyInterrupt(s);
      this.clearPromptWait(s);
      this.abortInteractiveSteps(s, 'exited');
      if (s.pasteWriter?.source === 'deliver' || s.enterPending || s.enterTimer !== null) {
        this.log({
          kind: 'inject-aborted',
          deliveryId: s.enterDeliveryId,
          sessionId: s.info.id,
          agent: s.info.agent,
          stage: s.pasteWriter?.source === 'deliver' ? 'paste' : 'enter',
          reason: 'exited',
          system: s.enterSystem,
          at: Date.now(),
        });
      }
      s.enterSystem = false;
      s.enterDeliveryId = 0;
      this.cancelPasteWriter(s, false);
      const enterRb = s.enterOnRollback;
      s.enterOnRollback = null;
      enterRb?.();
      this.clearPostEnter(s, 'rollback');
      this.disposeScreenTerm(s);
      s.enterPending = false;
      s.enterGen++;
      if (s.enterTimer) {
        clearTimeout(s.enterTimer);
        s.enterTimer = null;
      }
      s.deliveringUntil = 0;
      this.clearDraftTimer(s);
      this.resetDraft(s);
      this.syncDraft(s);
      s.info.exitCode = e.exitCode;
      this.log({ kind: 'exit', sessionId: id, agent: o.agent, exitCode: e.exitCode, at: Date.now() });
      if (!s.removed) this.saveScrollback(s);
      this.dropQueue(s);
      this.apply(s, { type: 'exit' });
      const waiters = s.exitWaiters.splice(0);
      for (const w of waiters) w();
    });
    return s.info;
  }

  // (Re)starts the "no output while still starting" timer.
  private armQuiet(s: Live) {
    if (s.quiet) clearTimeout(s.quiet);
    s.quiet = setTimeout(() => {
      // While agy's launch gate is actively waiting for Mendel experiment refresh (typically 7-12s), keep status
      // as `starting` so the 4s quiet fallback never falsely flips a healthy cold-start into `needs_you`.
      if (s.agyGate?.active && !s.startupBlocked) return;
      // Fallback for CLIs that start quietly without emitting UserPromptSubmit: never leave initialPromptPending wedged.
      if (s.info.status === 'starting') s.initialPromptPending = false;
      this.apply(s, isDeepAgent(s.info.agent) ? { type: 'quiet' } : { type: 'ready' });
    }, QUIET_MS);
  }

  private stopAgyLaunchGate(s: Live) {
    const g = s.agyGate;
    if (!g) return;
    g.active = false;
    if (g.pollTimer) {
      clearInterval(g.pollTimer);
      g.pollTimer = null;
    }
  }

  private clearAgyTurnTimer(s: Live) {
    if (s.agyTurn?.idleTimer) {
      clearTimeout(s.agyTurn.idleTimer);
      s.agyTurn.idleTimer = null;
    }
  }

  private clearCodexTurn(s: Live) {
    if (s.codexTurn?.timer) clearTimeout(s.codexTurn.timer);
    s.codexTurn = null;
  }

  private watchCodexTurn(s: Live, turnId: string, file: string) {
    if (s.codexTurn?.turnId === turnId && s.codexTurn.file === file) return; // more input for the running turn
    this.clearCodexTurn(s);
    let offset = 0;
    try { offset = Math.max(0, fs.statSync(file).size - CODEX_FAILURE_TAIL_BYTES); } catch { /* not created yet */ }
    s.codexTurn = { turnId, file, offset, failure: null, timer: null };
    this.scheduleCodexPoll(s, s.codexTurn);
  }

  private scheduleCodexPoll(s: Live, turn: CodexTurnWatch) {
    turn.timer = setTimeout(() => this.pollCodexTurn(s, turn), this.cfg.codexFailurePollMs ?? CODEX_FAILURE_POLL_MS);
    turn.timer.unref?.();
  }

  private pollCodexTurn(s: Live, turn: CodexTurnWatch) {
    if (s.codexTurn !== turn) return;
    turn.timer = null;
    if (s.removed || s.info.status === 'exited') {
      s.codexTurn = null;
      return;
    }
    if (turn.failure) {
      // The user may just have submitted a retry whose UserPromptSubmit is still on its way: let that hook settle this turn.
      if (Date.now() - s.lastInputAt < TYPING_QUIET_MS) this.scheduleCodexPoll(s, turn);
      else this.settleFailedCodexTurn(s, turn, turn.failure);
      return;
    }
    if (this.readCodexTurnEnd(turn) === 'ended') { // a normal end sends Stop, an interrupt is handled from the terminal
      s.codexTurn = null;
      return;
    }
    this.scheduleCodexPoll(s, turn);
  }

  private readCodexTurnEnd(turn: CodexTurnWatch): 'failed' | 'ended' | null {
    const chunk = readNewLines(turn.file, turn.offset);
    if (chunk) turn.offset = chunk.next;
    for (const line of chunk?.lines ?? []) {
      if (!line.includes(turn.turnId) || !(line.includes('"task_complete"') || line.includes('"turn_aborted"'))) continue;
      let rec: { type?: unknown; payload?: Record<string, unknown> | null };
      try { rec = JSON.parse(line); } catch { continue; }
      const p = rec.payload;
      if (rec.type !== 'event_msg' || !p || p.turn_id !== turn.turnId) continue;
      if (p.type !== 'task_complete' && p.type !== 'turn_aborted') continue;
      turn.failure = codexTurnFailure(p);
      return turn.failure ? 'failed' : 'ended';
    }
    return null;
  }

  // The session moves on to another turn or conversation: report the watched turn now if it failed, because a later
  // report would hit the new one.
  private finishCodexTurn(s: Live, superseded: boolean) {
    const turn = s.codexTurn;
    if (!turn) return;
    if (!turn.failure) this.readCodexTurnEnd(turn);
    this.clearCodexTurn(s);
    if (turn.failure) this.settleFailedCodexTurn(s, turn, turn.failure, superseded);
  }

  private settleFailedCodexTurn(s: Live, turn: CodexTurnWatch, failure: { message: string; limit: boolean }, superseded = false) {
    const at = Date.now();
    this.hook({
      sessionId: s.info.id,
      agent: 'codex',
      event: 'StopFailure',
      at,
      payload: {
        session_id: s.info.nativeSessionId,
        turn_id: turn.turnId,
        ...(failure.limit && { error: 'usage_limit' }),
        last_assistant_message: failure.message,
        _synthetic: true,
      },
    });
    s.codexFailedTurnIds = [...s.codexFailedTurnIds, turn.turnId].slice(-CODEX_FAILED_TURNS_KEPT);
    this.onSyntheticFailureCb?.({
      sessionId: s.info.id,
      agent: 'codex',
      kind: failure.limit ? 'limit' : 'error',
      message: failure.message,
      ...(superseded && { superseded: true }),
      at,
    });
  }

  private currentAgyTranscriptSize(s: Live): number {
    const tp = s.info.transcriptPath ?? (s.info.nativeSessionId ? agyTranscriptFile(s.info.nativeSessionId) : undefined);
    if (!tp) return 0;
    try {
      return fs.statSync(tp).size;
    } catch {
      return 0;
    }
  }

  private beginAgyTurn(
    s: Live,
    expectedPrompt: string | null,
    now = Date.now(),
    minBytesOverride?: number,
    systemInjected = false,
  ) {
    if (s.info.agent !== 'agy') return;
    this.clearAgyTurnTimer(s);
    const minBytes = minBytesOverride !== undefined
      ? minBytesOverride
      : Math.max(s.agyLastSettledBytes, this.currentAgyTranscriptSize(s));
    s.agyTurn = {
      turnSeq: ++s.agyTurnSeq,
      startedAt: now,
      transcriptMinBytes: minBytes,
      expectedPrompt: expectedPrompt && expectedPrompt.trim() ? stripUnsafeControlChars(expectedPrompt).trim() : null,
      systemInjected,
      lifecycleHookSeen: false,
      sawStatuslineWorking: false,
      settled: false,
      retryCount: 0,
      idleTimer: null,
    };
  }

  private scanAgySessionLog(s: Live) {
    const g = s.agyGate;
    if (!g || !g.logPath) return;
    let fd: number;
    try {
      fd = fs.openSync(g.logPath, 'r');
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= g.logOffset) return;
      const toRead = Math.min(size - g.logOffset, 256 * 1024);
      const buf = Buffer.allocUnsafe(toRead);
      const got = fs.readSync(fd, buf, 0, toRead, g.logOffset);
      g.logOffset += got;
      const chunk = g.logTail + buf.subarray(0, got).toString('utf8');
      if (!g.expRefreshed && chunk.includes(AGY_EXP_REFRESHED_MARKER)) {
        g.expRefreshed = true;
      }
      AGY_CREATED_CONV_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = AGY_CREATED_CONV_RE.exec(chunk)) !== null) {
        g.logConvIds.add(m[1].toLowerCase());
      }
      g.logTail = chunk.slice(-256);
    } catch { /* ignore transient read errors */ } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  private isAgyTuiPromptReady(s: Live): boolean {
    if (s.startupBlocked || s.permBlocked || s.menuBlocked) return false;
    if (s.screenTerm) {
      if (s.outSeq === 0) return false;
      const lines = this.readSyncedScreenLines(s);
      if (lines === null) {
        if (!s.screenWriting && (s.screenOps.length > 0 || s.screenNeedsResync)) {
          this.drainScreenTerm(s);
        }
        return false;
      }
      const scr = inspectDeliveryScreen('agy', lines);
      if (scr.menu || scr.busy) return false;
      return scr.promptRow >= 0 && scr.promptText === '';
    }
    return s.outSeq > 0;
  }

  private startAgyLaunchGate(s: Live) {
    const g = s.agyGate;
    if (!g || !g.active) return;
    g.pollTimer = setInterval(() => this.tickAgyLaunchGate(s), AGY_LAUNCH_GATE_POLL_MS);
    g.pollTimer.unref?.();
  }

  private releaseAgyLaunchGate(s: Live, reason: 'ready' | 'timeout-fallback' | 'lifecycle-hook', now: number) {
    const g = s.agyGate;
    if (!g || !g.active) return;
    const pending = g.pendingPrompt;
    const startedAt = g.startedAt;
    g.pendingPrompt = null;
    this.stopAgyLaunchGate(s);
    this.log({
      kind: 'agy-gate-open',
      sessionId: s.info.id,
      reason,
      elapsedMs: Math.max(0, now - startedAt),
      hadPrompt: Boolean(pending),
      at: now,
    });
    if (pending) {
      s.queue.unshift({
        id: `p-${++s.pendingSeq}`,
        text: pending,
        system: false,
        silent: true,
        isLaunchPrompt: true,
        queuedAt: startedAt,
      });
      if (s.info.status === 'starting') this.apply(s, { type: 'ready' });
      if (
        !s.removed &&
        s.info.status !== 'exited' &&
        !s.startupBlocked &&
        !s.permBlocked &&
        !s.menuBlocked &&
        !s.enterPending &&
        !s.pasteWriter
      ) {
        this.deliver(s, now);
      }
      // If repoGuard or any transient guard skipped delivery above, keep queueTimer armed so drain() retries.
      if (s.queue.length > 0) {
        this.queueTimer ??= setInterval(() => this.drain(), QUEUE_TICK_MS);
      }
      return;
    }
    if (s.info.status === 'starting' && reason !== 'lifecycle-hook') {
      this.apply(s, { type: 'ready' });
    }
    if (s.queue.length) {
      this.queueTimer ??= setInterval(() => this.drain(), QUEUE_TICK_MS);
      this.drain();
    }
  }

  private tickAgyLaunchGate(s: Live) {
    const g = s.agyGate;
    if (!g || !g.active || s.removed || s.info.status === 'exited') {
      this.stopAgyLaunchGate(s);
      return;
    }
    this.scanAgySessionLog(s);
    if (s.startupBlocked) {
      // Do not burn the startup timeout clock while the user is reading a Trust Folder prompt.
      g.startedAt = Date.now();
      return;
    }
    const now = Date.now();
    const cycleSettleMs = Math.min(AGY_CYCLE_MODE_SETTLE_MS, Math.max(50, Math.floor((this.cfg.agyLaunchGateTimeoutMs ?? AGY_LAUNCH_GATE_TIMEOUT_MS) / 20)));
    const expReady = g.expRefreshed || (g.cycleModeSeenAt > 0 && now - g.cycleModeSeenAt >= cycleSettleMs && g.quotaSeenAt > 0);
    const tuiReady = this.isAgyTuiPromptReady(s);
    if (expReady && tuiReady) {
      this.releaseAgyLaunchGate(s, 'ready', now);
      return;
    }
    const timeoutMs = this.cfg.agyLaunchGateTimeoutMs ?? AGY_LAUNCH_GATE_TIMEOUT_MS;
    if (now - g.startedAt < timeoutMs) return;

    // Timeout reached: if login/quota arrived late (e.g. at 15-20s), grant a bounded grace window for it to settle
    // instead of prematurely dropping pendingPrompt on the very first post-timeout tick.
    const quotaGraceMs = Math.min(AGY_QUOTA_FALLBACK_GRACE_MS, Math.max(50, Math.floor(timeoutMs / 4)));
    if (g.quotaSeenAt > 0) {
      if (now - g.quotaSeenAt < quotaGraceMs) return;
      if (tuiReady) {
        s.agyHookUnverified = true;
        this.releaseAgyLaunchGate(s, 'timeout-fallback', now);
        return;
      }
      if (now - g.startedAt < timeoutMs + quotaGraceMs) return;
    }

    const droppedPrompt = g.pendingPrompt;
    g.pendingPrompt = null;
    this.stopAgyLaunchGate(s);
    this.log({
      kind: 'agy-gate-timeout',
      sessionId: s.info.id,
      elapsedMs: now - g.startedAt,
      expRefreshed: g.expRefreshed,
      quotaSeen: g.quotaSeenAt > 0,
      tuiReady,
      hadPrompt: Boolean(droppedPrompt),
      at: now,
    });
    if (droppedPrompt) {
      const msg = 'Antigravity CLI 启动超时（未完成登录与实验初始化），首轮消息未发送，请检查终端';
      s.info.turnError = { kind: 'error', message: msg, at: now };
      this.apply(s, { type: 'quiet' });
      this.onSyntheticFailureCb?.({ sessionId: s.info.id, agent: 'agy', kind: 'error', message: msg, undelivered: true, at: now });
    } else if (s.info.status === 'starting') {
      this.apply(s, { type: 'quiet' });
    }
  }

  private tryAgyStatuslineFallbackStop(s: Live, turnSeq: number) {
    if (s.removed || s.info.status === 'exited') return;
    const turn = s.agyTurn;
    if (!turn || turn.turnSeq !== turnSeq) return;
    turn.idleTimer = null;
    if (turn.lifecycleHookSeen || turn.settled) return;
    if (s.permBlocked || s.questionWaiting || s.startupBlocked) return;

    const now = Date.now();
    const tp = s.info.transcriptPath ?? (s.info.nativeSessionId ? agyTranscriptFile(s.info.nativeSessionId) : undefined);
    if (tp && !s.info.transcriptPath) {
      s.info.transcriptPath = tp;
    }
    const match = tp
      ? readAgyCompletedTurnReply({
          transcriptPath: tp,
          minByteOffset: turn.transcriptMinBytes,
          expectedUserText: turn.expectedPrompt ?? undefined,
        })
      : null;

    if (!match || !tp) {
      const terminalErr = Boolean(tp && isAgyTranscriptTerminalError(tp, turn.transcriptMinBytes));
      if (!terminalErr && turn.retryCount < AGY_FALLBACK_MAX_RETRIES) {
        turn.retryCount++;
        const settleMs = this.cfg.agyIdleFallbackMs ?? AGY_IDLE_FALLBACK_SETTLE_MS;
        const retryDelay = Math.min(1500, Math.max(50, Math.floor(settleMs / 2)));
        turn.idleTimer = setTimeout(() => this.tryAgyStatuslineFallbackStop(s, turnSeq), retryDelay);
        turn.idleTimer.unref?.();
        return;
      }
      // Exhausted retries or explicit ERROR_MESSAGE: never leave session wedged in `working` or queue blocked.
      turn.settled = true;
      s.agyLastStopAt = Math.max(s.agyLastStopAt, now);
      if (s.postEnterSystemArmed) {
        s.postEnterSystemArmed = false;
        if (s.systemInjectedPending > 0) s.systemInjectedPending--;
        if (s.systemInjectedPending === 0) s.systemInjectedUntil = 0;
      } else if (turn.systemInjected && s.systemInjectedPending > 0) {
        s.systemInjectedPending--;
        if (s.systemInjectedPending === 0) s.systemInjectedUntil = 0;
      }
      s.initialPromptPending = false;
      s.deliveringUntil = 0;
      this.clearPostEnter(s, 'disarm');
      s.firstTurnSeen = true;
      const latestSize = this.currentAgyTranscriptSize(s);
      if (latestSize > s.agyLastSettledBytes) s.agyLastSettledBytes = latestSize;
      const msg = terminalErr
        ? 'Antigravity CLI 本轮执行出错且未触发完成 Hook，请检查终端'
        : 'Antigravity CLI 本轮未收到完成 Hook 且结果待核实，请检查终端';
      s.info.turnError = { kind: 'error', message: msg, at: now };
      this.apply(s, { type: 'hook', event: 'Stop' });
      this.onSyntheticFailureCb?.({ sessionId: s.info.id, agent: 'agy', kind: 'error', message: msg, turnSeq, at: now });
      return;
    }

    turn.settled = true;
    turn.transcriptMinBytes = match.fileSize;
    s.agyLastStopAt = Math.max(s.agyLastStopAt, now);
    s.agyLastSettledBytes = Math.max(s.agyLastSettledBytes, match.fileSize);
    if (s.info.nativeSessionId) {
      s.agyLastSettledTurn = {
        convId: s.info.nativeSessionId.toLowerCase(),
        userText: turn.expectedPrompt,
        fileSize: match.fileSize,
        settledByFallback: true,
        settledAt: now,
      };
    }
    if (s.postEnterSystemArmed) {
      s.postEnterSystemArmed = false;
      if (s.systemInjectedPending > 0) s.systemInjectedPending--;
      if (s.systemInjectedPending === 0) s.systemInjectedUntil = 0;
    } else if (turn.systemInjected && s.systemInjectedPending > 0) {
      s.systemInjectedPending--;
      if (s.systemInjectedPending === 0) s.systemInjectedUntil = 0;
    }
    s.initialPromptPending = false;
    s.deliveringUntil = 0;
    this.clearPostEnter(s, 'disarm');
    s.firstTurnSeen = true;
    if (s.info.turnError) delete s.info.turnError;
    this.log({
      kind: 'agy-synthetic-stop',
      sessionId: s.info.id,
      nativeSessionId: s.info.nativeSessionId,
      turnSeq,
      replyChars: match.reply.length,
      at: now,
    });
    this.apply(s, { type: 'hook', event: 'Stop' });
    this.onSyntheticStopCb?.({
      sessionId: s.info.id,
      agent: 'agy',
      transcriptPath: tp,
      reply: match.reply,
      turnSeq,
      systemInjected: turn.systemInjected,
      at: now,
    });
  }

  private clearLastPtyInterrupt(s: Live) {
    s.lastPtyInterruptAt = 0;
    s.lastPtyInterruptConvId = null;
  }

  private clearEscInterrupt(s: Live) {
    s.escInterruptUntil = 0;
    s.interruptTail = '';
    if (s.interruptSettleTimer) {
      clearTimeout(s.interruptSettleTimer);
      s.interruptSettleTimer = null;
    }
  }

  private armEscInterrupt(s: Live, now = Date.now()) {
    if (s.info.status !== 'working' || s.permBlocked || s.startupBlocked || s.questionWaiting) return;
    if (s.escInterruptUntil <= now) s.interruptTail = '';
    s.escInterruptUntil = now + ESC_INTERRUPT_WINDOW_MS;
  }

  private clearPromptWait(s: Live) {
    s.midTurnWait = false;
    s.promptResumeArmed = false;
    s.promptResumeTail = '';
  }

  private confirmPromptResumed(s: Live, source: 'hook' | 'pty' | 'compact', at = Date.now()) {
    this.clearPromptWait(s);
    s.questionWaiting = false;
    s.permBlocked = false;
    s.menuBlocked = false;
    s.menuBlockedOutSeq = 0;
    const blockedChanged = this.syncBlocked(s);
    if (s.removed || s.info.status === 'exited') return;
    if (s.info.status === 'needs_you') {
      this.log({ kind: 'prompt-resumed', sessionId: s.info.id, agent: s.info.agent, source, at });
      this.apply(s, { type: 'resumed' });
      return;
    }
    if (blockedChanged) this.emit({ t: 'session', session: s.info });
  }

  private confirmPtyInterrupt(s: Live, at: number) {
    this.clearEscInterrupt(s);
    if (s.removed || s.info.status !== 'working') return;
    this.abortInteractiveSteps(s, 'aborted');
    s.firstTurnSeen = true;
    s.startupBlocked = false;
    s.permBlocked = false;
    s.questionWaiting = false;
    this.clearPromptWait(s);
    s.subagentWait = false;
    s.deliveringUntil = 0;
    s.initialPromptPending = false;
    s.lastPtyInterruptAt = at;
    s.lastPtyInterruptConvId = s.info.nativeSessionId;
    this.syncBlocked(s);
    s.info.turnError = { kind: 'interrupted', message: '已手动中断当前任务', at };
    this.log({ kind: 'pty-interrupt', sessionId: s.info.id, agent: s.info.agent, at });
    this.apply(s, { type: 'interrupted' });
  }

  private apply(s: Live, ev: StatusEvent) {
    if (s.removed) return;
    const next = reduceStatus(s.info.status, ev);
    if (next === s.info.status && ev.type !== 'exit') return;
    if (next !== s.info.status) {
      s.info.status = next;
      s.info.statusSince = Date.now();
    }
    if (next !== 'starting' && s.quiet) {
      clearTimeout(s.quiet);
      s.quiet = null;
    }
    this.emit({ t: 'session', session: s.info });
  }

  hook(body: HookBody): false | { userTurn: boolean; intermediateStop?: boolean; systemInjected?: boolean; alreadySettled?: boolean; statuslineBound?: boolean } {
    this.log({ kind: 'hook', ...body });
    const s = this.live.get(body.sessionId);
    if (!s) {
      console.warn(`[hook] unknown session ${body.sessionId} (${body.event})`);
      return false;
    }
    const p = (body.payload ?? {}) as Record<string, unknown>;
    if (s.codexTurn && typeof p.session_id === 'string' && p.session_id) {
      const sameSession = p.session_id === s.info.nativeSessionId;
      const nextTurn = body.event === 'UserPromptSubmit' && sameSession && typeof p.turn_id === 'string' && p.turn_id !== s.codexTurn.turnId;
      if (nextTurn || (body.event === 'SessionStart' && !sameSession)) this.finishCodexTurn(s, nextTurn);
    }
    const beforeStatus = s.info.status;
    const beforeNative = s.info.nativeSessionId;
    let changed = false;
    let alreadySettled = false;
    let statuslineBound = false;
    if (s.info.agent === 'agy') {
      if (body.event === 'RateLimits') {
        const now = Date.now();
        const convId = typeof p.conversation_id === 'string' ? p.conversation_id.trim() : '';
        const agentState = typeof p.agent_state === 'string' ? p.agent_state.trim().toLowerCase() : '';
        const cycleMode = typeof p.cycle_mode === 'string' ? p.cycle_mode.trim() : '';
        const toolConfirm = p.tool_confirmation_pending === true;
        const subagentsActive = typeof p.subagents_active === 'number' && Number.isFinite(p.subagents_active) ? p.subagents_active : 0;
        const taskCount = typeof p.task_count === 'number' && Number.isFinite(p.task_count) ? p.task_count : 0;
        const hasQuota = Boolean(p.quota && typeof p.quota === 'object' && !Array.isArray(p.quota) && Object.keys(p.quota as object).length > 0);

        if (s.agyGate) {
          if (hasQuota && !s.agyGate.quotaSeenAt) s.agyGate.quotaSeenAt = now;
          if (cycleMode && !s.agyGate.cycleModeSeenAt) s.agyGate.cycleModeSeenAt = now;
        }

        // Self-heal nativeSessionId + transcriptPath from agy's own process-scoped statusline when lifecycle hooks
        // were skipped; always derive real transcript path via agyTranscriptFile() (statusline omits `-cli`).
        if (convId && AGY_UUID_RE.test(convId) && s.info.nativeSessionId === null) {
          const st = agyConversationState(convId);
          if (st.kind !== 'subagent' || st.hasUserTurn) {
            const resolvedTp = agyTranscriptFile(convId);
            s.info.nativeSessionId = convId;
            s.info.resumable = true;
            if (resolvedTp) s.info.transcriptPath = resolvedTp;
            changed = true;
            statuslineBound = true;
          }
        } else if (s.info.nativeSessionId && !s.info.transcriptPath) {
          const resolvedTp = agyTranscriptFile(s.info.nativeSessionId);
          if (resolvedTp) {
            s.info.transcriptPath = resolvedTp;
            changed = true;
            statuslineBound = true;
          }
        }

        // Only honor statusline agent_state transitions for the bound primary conversation (never let a different
        // conversationId's idle/working drive this session's fallback timer).
        const convMatches = !convId || !s.info.nativeSessionId || convId.toLowerCase() === s.info.nativeSessionId.toLowerCase();
        const eventAt = typeof body.at === 'number' && Number.isFinite(body.at) ? body.at : now;

        if (convMatches && agentState === 'working') {
          // Ignore out-of-order statusline `working` events older than the last real Stop (prevents ghost turns on
          // healthy hooked sessions where an async statusline child process arrives right after Stop).
          const staleAfterStop = s.agyLastStopAt > 0 && eventAt <= s.agyLastStopAt;
          if (!staleAfterStop) {
            if (!s.agyTurn || s.agyTurn.settled) {
              // Only synthesize a brand-new statusline turn when turn-level lifecycle hooks have not been verified
              // (SessionStart alone does not count, since a session can emit SessionStart then miss PreInvocation/Stop).
              if (!s.agyTurnHookSeen || s.agyHookUnverified) {
                this.beginAgyTurn(s, null, now, s.agyLastSettledBytes);
              }
            }
            if (s.agyTurn && !s.agyTurn.lifecycleHookSeen && !s.agyTurn.settled) {
              s.agyTurn.sawStatuslineWorking = true;
              this.clearAgyTurnTimer(s);
              if (
                (s.info.status === 'starting' || s.info.status === 'idle' || s.info.status === 'needs_you') &&
                !s.permBlocked &&
                !s.questionWaiting &&
                !s.startupBlocked
              ) {
                s.info.status = 'working';
                s.info.statusSince = now;
                if (s.quiet) {
                  clearTimeout(s.quiet);
                  s.quiet = null;
                }
                changed = true;
              }
            }
          }
        } else if (convMatches && agentState === 'idle') {
          const turn = s.agyTurn;
          if (turn && turn.sawStatuslineWorking && !turn.lifecycleHookSeen && !turn.settled) {
            if (toolConfirm || subagentsActive > 0 || taskCount > 0 || s.permBlocked || s.questionWaiting || s.startupBlocked) {
              this.clearAgyTurnTimer(s);
            } else if (!turn.idleTimer) {
              const turnSeq = turn.turnSeq;
              const settleMs = this.cfg.agyIdleFallbackMs ?? AGY_IDLE_FALLBACK_SETTLE_MS;
              turn.idleTimer = setTimeout(() => this.tryAgyStatuslineFallbackStop(s, turnSeq), settleMs);
              turn.idleTimer.unref?.();
            }
          }
        } else if (convMatches && agentState && s.agyTurn?.idleTimer) {
          this.clearAgyTurnTimer(s);
        }

        if (changed) this.emit({ t: 'session', session: s.info });
        if (s.agyGate?.active) this.tickAgyLaunchGate(s);
        return { userTurn: false, ...(statuslineBound && { statuslineBound: true }) };
      }

      const act = agyHookDisposition({
        currentId: s.info.nativeSessionId,
        event: body.event,
        payload: p,
        cwd: s.cwd,
        stateDir: this.cfg.stateDir,
        collabDir: s.collabDir,
        extraDirs: s.extraDirs,
      });
      if (act.kind === 'ignore') return false;
      if (s.agyGate?.active) {
        if (!s.agyGate.pendingPrompt) {
          this.releaseAgyLaunchGate(s, 'lifecycle-hook', Date.now());
        } else if (body.event === 'SessionStart' || body.event === 'PreInvocation' || body.event === 'Stop') {
          // A real lifecycle hook arrived before the deferred launch prompt was sent (e.g. user typed directly or
          // test harness injected hooks): log and clear the gate so it never double-submits or fires a stale timeout.
          this.log({ kind: 'agy-gate-superseded', sessionId: s.info.id, event: body.event, at: Date.now() });
          s.agyGate.pendingPrompt = null;
          this.stopAgyLaunchGate(s);
        }
      }
      if (act.nativeId && act.nativeId !== s.info.nativeSessionId) {
        s.info.nativeSessionId = act.nativeId;
        if (act.resumable !== undefined) s.info.resumable = act.resumable;
        changed = true;
      }
      const tp = p.transcript_path ?? p.transcriptPath;
      if (typeof tp === 'string' && tp && tp !== s.info.transcriptPath) {
        s.info.transcriptPath = tp;
        changed = true;
      }
      const eventConv = (typeof p.conversationId === 'string' ? p.conversationId : s.info.nativeSessionId ?? '').toLowerCase();
      // Guard against a late real Stop from a synthetically-settled Turn A arriving after Turn B has started
      // (whether or not Turn B has already emitted PreInvocation): reject BEFORE mutating Turn B or session status.
      if ((body.event === 'Stop' || body.event === 'StopFailure') && act.kind !== 'intermediate-stop') {
        const lastSettled = s.agyLastSettledTurn;
        const rawInput = typeof p.lastUserInput === 'string' ? stripUnsafeControlChars(p.lastUserInput).trim() : '';
        const curSize = this.currentAgyTranscriptSize(s);
        const isDuplicateOfLastSettled = Boolean(
          lastSettled &&
          lastSettled.settledByFallback &&
          eventConv &&
          lastSettled.convId === eventConv &&
          (
            (s.agyTurn?.settled === true) ||
            (
              s.agyTurn &&
              (
                (rawInput && lastSettled.userText && feedbackMatchesUserText(lastSettled.userText, rawInput) &&
                  (!s.agyTurn.expectedPrompt || !feedbackMatchesUserText(s.agyTurn.expectedPrompt, rawInput))) ||
                (lastSettled.fileSize > 0 && curSize <= lastSettled.fileSize)
              )
            )
          ),
        );
        if (isDuplicateOfLastSettled) {
          if (changed) this.emit({ t: 'session', session: s.info });
          return { userTurn: false, alreadySettled: true };
        }
      }
      // Only mark agyTurnHookSeen / lifecycleHookSeen on turn-progress/completion hooks (NOT SessionStart alone).
      if (body.event !== 'SessionStart') {
        s.agyTurnHookSeen = true;
        if (s.agyTurn) {
          s.agyTurn.lifecycleHookSeen = true;
          this.clearAgyTurnTimer(s);
        }
      }
      if (act.kind === 'intermediate-stop') {
        s.hookSeen = true;
        s.subagentWait = true;
        const prevStatus = s.info.status;
        this.apply(s, { type: 'hook', event: 'PreInvocation' });
        if (changed && s.info.status === prevStatus) this.emit({ t: 'session', session: s.info });
        return { userTurn: false, intermediateStop: true };
      }
      s.subagentWait = false;
      if (body.event === 'PreInvocation' && (!s.agyTurn || s.agyTurn.settled)) {
        const inputText = typeof p.lastUserInput === 'string' ? p.lastUserInput : null;
        this.beginAgyTurn(s, inputText, Date.now(), s.agyLastSettledBytes);
        if (s.agyTurn) s.agyTurn.lifecycleHookSeen = true;
      }
      if (body.event === 'Stop' || body.event === 'StopFailure') {
        const stopAt = typeof body.at === 'number' && Number.isFinite(body.at) ? body.at : Date.now();
        s.agyLastStopAt = Math.max(s.agyLastStopAt, stopAt);
        const curSize = this.currentAgyTranscriptSize(s);
        if (curSize > s.agyLastSettledBytes) s.agyLastSettledBytes = curSize;
        if (s.agyTurn?.settled) {
          alreadySettled = true;
        } else {
          const userText = s.agyTurn?.expectedPrompt ?? (typeof p.lastUserInput === 'string' ? stripUnsafeControlChars(p.lastUserInput).trim() || null : null);
          if (s.agyTurn) {
            s.agyTurn.settled = true;
            s.agyTurn.transcriptMinBytes = s.agyLastSettledBytes;
          }
          if (eventConv) {
            s.agyLastSettledTurn = { convId: eventConv, userText, fileSize: s.agyLastSettledBytes, settledByFallback: false, settledAt: stopAt };
          }
        }
      }
      const isStalePostInterruptPreInvocation =
        body.event === 'PreInvocation' &&
        beforeStatus === 'needs_you' &&
        s.lastPtyInterruptAt > 0 &&
        Date.now() - s.lastPtyInterruptAt < PTY_INTERRUPT_PREINVOCATION_GRACE_MS &&
        typeof p.invocationNum === 'number' &&
        p.invocationNum > 0 &&
        (!s.lastPtyInterruptConvId || s.info.nativeSessionId === s.lastPtyInterruptConvId);
      if (isStalePostInterruptPreInvocation) {
        if (changed) this.emit({ t: 'session', session: s.info });
        return { userTurn: false };
      }
    } else {
      if (s.info.agent === 'codex' && body.event === 'Stop' && typeof p.turn_id === 'string' && s.codexFailedTurnIds.includes(p.turn_id)) {
        return { userTurn: false, alreadySettled: true };
      }
      const nativeUpdate = nativeIdUpdate(s.info.nativeSessionId, body.event, p.session_id, p.source);
      if (nativeUpdate) {
        s.info.nativeSessionId = nativeUpdate.id;
        if (nativeUpdate.resumable !== undefined) s.info.resumable = nativeUpdate.resumable;
        changed = true;
      }
      const tp = p.transcript_path ?? p.transcriptPath;
      if (typeof tp === 'string' && tp && tp !== s.info.transcriptPath) {
        s.info.transcriptPath = tp;
        changed = true;
      }
      if (s.info.agent === 'codex') {
        if (body.event === 'UserPromptSubmit' && typeof p.turn_id === 'string' && p.turn_id && s.info.transcriptPath
          && p.session_id === s.info.nativeSessionId) {
          this.watchCodexTurn(s, p.turn_id, s.info.transcriptPath);
        } else if ((body.event === 'Stop' || body.event === 'StopFailure')
          && (typeof p.turn_id !== 'string' || p.turn_id === s.codexTurn?.turnId)) {
          this.clearCodexTurn(s);
        }
      }
    }
    if (body.event !== 'RateLimits') s.hookSeen = true;
    if (!s.info.resumable && PROMPT_EVENTS.has(body.event)) {
      s.info.resumable = true;
      changed = true;
    }
    let userTurn = false;
    let systemInjected = false;
    if (PROMPT_EVENTS.has(body.event)) {
      const isMidTurnAgyInvocation =
        body.event === 'PreInvocation' &&
        s.info.agent === 'agy' &&
        beforeStatus === 'working' &&
        s.info.nativeSessionId === beforeNative &&
        typeof p.invocationNum === 'number' &&
        p.invocationNum > 0;
      if (!isMidTurnAgyInvocation) {
        this.clearEscInterrupt(s);
        this.clearLastPtyInterrupt(s);
      }
      this.clearPostEnter(s, 'disarm');
      if (body.event === 'UserPromptSubmit' && (s.pasteWriter?.source === 'deliver' || s.enterPending || s.enterTimer !== null)) {
        const stage = s.pasteWriter?.source === 'deliver' ? 'paste' : 'enter';
        this.cancelPasteWriter(s, true);
        this.stopEnter(s, 'uncertain', 'interrupted', { stage, reason: 'user-prompt-submit' });
      }
      this.abortInteractiveSteps(s, 'aborted');
      s.firstTurnSeen = true;
      s.startupBlocked = false;
      s.menuBlocked = false;
      s.menuBlockedOutSeq = 0;
      if (this.syncBlocked(s)) changed = true;
      s.deliveringUntil = 0;
      s.inputDisabledUntil = 0;
      this.resetDraft(s);
      if (this.syncDraft(s)) changed = true;
      s.interruptedByUser = false;
      const now = Date.now();
      if (s.systemInjectedPending > 0 && now <= s.systemInjectedUntil) {
        s.systemInjectedPending--;
        systemInjected = true;
      } else if (s.systemInjectedPending > 0) {
        s.systemInjectedPending = 0;
      }
      if (s.initialPromptPending) {
        s.initialPromptPending = false;
      } else if (!systemInjected && (body.event === 'UserPromptSubmit' || beforeStatus !== 'working' || s.info.nativeSessionId !== beforeNative)) {
        userTurn = true;
      }
    } else if (body.event === 'SessionStart' && beforeNative !== null && s.info.nativeSessionId !== beforeNative) {
      this.clearPostEnter(s, 'rollback');
      this.clearLastPtyInterrupt(s);
      userTurn = true;
    } else if (body.event === 'Stop' || body.event === 'StopFailure') {
      if (s.postEnterSystemArmed) {
        s.postEnterSystemArmed = false;
        if (s.systemInjectedPending > 0) s.systemInjectedPending--;
        if (s.systemInjectedPending === 0) s.systemInjectedUntil = 0;
      }
      this.clearPostEnter(s, 'disarm');
      this.clearEscInterrupt(s);
      this.abortInteractiveSteps(s, 'aborted');
      s.firstTurnSeen = true;
      s.startupBlocked = false;
      s.menuBlocked = false;
      s.menuBlockedOutSeq = 0;
      if (this.syncBlocked(s)) changed = true;
      s.deliveringUntil = 0;
      s.initialPromptPending = false;
    }
    const lim = detectLimit(s.info.agent, body.event, p);
    const turnErr = lim ? null : extractHookTurnError(body.event, p, Date.now());
    if (lim) {
      if (s.info.agent === 'claude' && lim.resetsAt === null && s.info.transcriptPath) lim.resetsAt = readResetsAt(s.info.transcriptPath);
      s.info.limit = { ...lim, at: Date.now() };
      if (s.info.turnError) delete s.info.turnError;
      changed = true;
    } else if (s.info.limit && isWorkingHook(body.event)) {
      delete s.info.limit;
      changed = true;
    }
    if (turnErr) {
      s.info.turnError = turnErr;
      changed = true;
    } else if (s.info.turnError && (isWorkingHook(body.event) || body.event === 'Stop')) {
      delete s.info.turnError;
      changed = true;
    }
    let promptResumedSource: 'hook' | 'compact' | null = null;
    if (body.event === 'PermissionRequest') {
      this.clearPostEnter(s, 'rollback');
      this.clearEscInterrupt(s);
      const payload = body.payload as Record<string, unknown> | undefined;
      const rawTool = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
      const shortTool = (rawTool.includes(':') ? rawTool.slice(rawTool.lastIndexOf(':') + 1) : rawTool).toLowerCase();
      const isInteractiveQuestion = shortTool === 'askuserquestion' || shortTool === 'ask_question' || shortTool === 'request_user_input';
      if (isInteractiveQuestion) {
        s.permBlocked = false;
        s.questionWaiting = true;
      } else {
        s.permBlocked = true;
        s.questionWaiting = false;
      }
      s.midTurnWait = true;
      s.promptResumeArmed = false;
      s.promptResumeTail = '';
      s.waitSeq++;
      if (!isInteractiveQuestion) this.abortInteractiveSteps(s, 'blocked');
      if (s.pasteWriter?.source === 'deliver' || s.enterPending || s.enterTimer !== null) {
        const stage = s.pasteWriter?.source === 'deliver' ? 'paste' : 'enter';
        this.cancelPasteWriter(s, true);
        this.stopEnter(s, 'uncertain', 'interrupted', { stage, reason: 'permission-request' });
        s.hasDraft = s.draftComplex = true;
        this.syncDraft(s);
        changed = true;
      } else if (s.pasteWriter && !isInteractiveQuestion) {
        this.cancelPasteWriter(s, true);
        s.hasDraft = s.draftComplex = true;
        if (this.syncDraft(s)) changed = true;
      }
    }
    else if (body.event === 'PostToolUse' || body.event === 'PostToolUseFailure' || body.event === 'PermissionDenied') {
      // Only recover `needs_you` -> `working` while an active mid-turn wait is open, so a late-arriving
      // PostToolUse after `Stop` can never falsely pull a finished turn back to `working`.
      if (s.midTurnWait) {
        this.clearPromptWait(s);
        s.permBlocked = false;
        s.questionWaiting = false;
        s.menuBlocked = false;
        s.menuBlockedOutSeq = 0;
        if (s.info.status === 'needs_you') promptResumedSource = 'hook';
      } else if (s.questionWaiting) {
        s.questionWaiting = false;
      }
    }
    else if (isStatusHook(body.event)) {
      if (isWorkingHook(body.event)) {
        this.clearPostEnter(s, 'disarm');
        s.menuBlocked = false;
        s.menuBlockedOutSeq = 0;
      }
      s.permBlocked = false;
      if (body.event !== 'Notification') {
        s.questionWaiting = false;
        this.clearPromptWait(s);
      }
    } else if (body.event === 'SessionStart') {
      if (p.source === 'compact' && s.midTurnWait && s.info.status === 'needs_you') {
        this.clearPromptWait(s);
        s.permBlocked = false;
        s.questionWaiting = false;
        s.menuBlocked = false;
        s.menuBlockedOutSeq = 0;
        promptResumedSource = 'compact';
      } else {
        s.questionWaiting = false;
        this.clearPromptWait(s);
      }
    }
    if (this.syncBlocked(s)) changed = true;
    const before = s.info.status;
    if (promptResumedSource) {
      this.log({ kind: 'prompt-resumed', sessionId: s.info.id, agent: s.info.agent, source: promptResumedSource, at: Date.now() });
      this.apply(s, { type: 'resumed' });
    } else {
      this.apply(s, { type: 'hook', event: body.event });
    }
    if (changed && s.info.status === before) this.emit({ t: 'session', session: s.info });
    return {
      userTurn,
      ...(systemInjected && { systemInjected: true }),
      ...(alreadySettled && { alreadySettled: true }),
    };
  }

  private conptyChunks(data: string): string[] {
    if (!data) return [];
    const enabled = this.cfg.conptyChunking ?? process.platform === 'win32';
    return enabled ? splitConptyChunks(data, CONPTY_WRITE_CHUNK_BYTES) : [data];
  }

  private isPtyAlive(s: Live): boolean {
    return !s.removed && s.info.status !== 'exited';
  }

  private cancelPasteWriter(s: Live, closePaste: boolean): void {
    const pw = s.pasteWriter;
    if (!pw) return;
    if (pw.timer) clearTimeout(pw.timer);
    pw.timer = null;
    s.pasteWriter = null;
    if (closePaste && pw.hasOpenPaste && this.isPtyAlive(s)) {
      try {
        s.proc.write(PASTE_END);
      } catch { /* ignore closing write on broken pipe */ }
    }
  }

  private writePaced(
    s: Live,
    chunks: string[],
    source: PasteWriter['source'],
    hooks: {
      guard?: () => boolean;
      onChunk?: (remainingChunks: number) => void;
      onDone?: (finalWriteAt: number) => void;
      onError?: (e: unknown, partialWritten: boolean) => void;
    } = {},
  ): boolean {
    if (chunks.length === 0) {
      hooks.onDone?.(Date.now());
      return true;
    }
    const first = chunks[0];
    const firstWriteAt = Date.now();
    try {
      s.proc.write(first);
    } catch (e) {
      hooks.onError?.(e, false);
      return false;
    }
    if (chunks.length === 1) {
      hooks.onDone?.(firstWriteAt);
      return true;
    }
    const pw: PasteWriter = {
      chunks: chunks.slice(1).map(data => ({ data })),
      timer: null,
      hasOpenPaste: nextOpenPaste(false, first),
      source,
    };
    let prevLarge = Buffer.byteLength(first, 'utf8') > CONPTY_WRITE_CHUNK_BYTES;
    s.pasteWriter = pw;
    hooks.onChunk?.(pw.chunks.length);
    const scheduleNext = () => {
      const next = pw.chunks[0];
      const nextLarge = next !== undefined && Buffer.byteLength(next.data, 'utf8') > CONPTY_WRITE_CHUNK_BYTES;
      const delay = next?.data === PASTE_END || nextLarge || prevLarge ? CONPTY_PASTE_END_GAP_MS : CONPTY_WRITE_GAP_MS;
      pw.timer = setTimeout(() => {
        pw.timer = null;
        if (s.pasteWriter !== pw) return;
        if (hooks.guard && !hooks.guard()) return;
        if (!this.isPtyAlive(s)) {
          s.pasteWriter = null;
          return;
        }
        const chunk = pw.chunks.shift();
        if (chunk === undefined) {
          s.pasteWriter = null;
          hooks.onDone?.(Date.now());
          return;
        }
        const writeAt = Date.now();
        try {
          s.proc.write(chunk.data);
        } catch (e) {
          s.pasteWriter = null;
          if (pw.hasOpenPaste && this.isPtyAlive(s)) {
            try {
              s.proc.write(PASTE_END);
            } catch { /* ignore closing write on broken pipe */ }
          }
          hooks.onError?.(e, true);
          return;
        }
        pw.hasOpenPaste = nextOpenPaste(pw.hasOpenPaste, chunk.data);
        prevLarge = Buffer.byteLength(chunk.data, 'utf8') > CONPTY_WRITE_CHUNK_BYTES;
        if (this.isPtyAlive(s)) chunk.afterWrite?.();
        if (s.pasteWriter !== pw) return;
        if (pw.chunks.length === 0) {
          s.pasteWriter = null;
          hooks.onDone?.(writeAt);
          return;
        }
        hooks.onChunk?.(pw.chunks.length);
        scheduleNext();
      }, delay);
      pw.timer.unref?.();
    };
    scheduleNext();
    return true;
  }

  private applyDraftInput(s: Live, d: string, paste: boolean, wasPermBlocked: boolean): void {
    if (wasPermBlocked || s.startupBlocked || (s.info.status !== 'needs_you' && s.info.status !== 'idle' && s.info.status !== 'working')) return;
    const cleaned = d.replaceAll(PASTE_START, '').replaceAll(PASTE_END, '');
    if (/[^\x08\x7f\x20-\x7e\p{L}\p{N}\p{P}]/u.test(cleaned) || /[\p{Regional_Indicator}\p{Emoji_Modifier}\p{Format}\p{Mark}]/u.test(cleaned)) {
      s.draftComplex = true;
      if (paste || !cleaned.startsWith('\x1b') && /[^\x00-\x1f\x7f]/.test(cleaned)) s.hasDraft = true;
    } else if (!s.draftComplex) {
      for (const char of cleaned) {
        if (char === '\x7f' || char === '\x08') s.draftLen = Math.max(0, s.draftLen - 1);
        else s.draftLen++;
      }
      s.hasDraft = s.draftLen > 0;
    } else if (/[^\x08\x7f]/.test(cleaned)) {
      s.hasDraft = true;
    }
  }

  input(id: string, d: string, opts?: { fromMobile?: boolean; promptAnswer?: boolean }) {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return;
    if (isTerminalReportSequence(d)) {
      // Native mouse clicks in fullscreen Terminal mode (SGR mouse button 0/1/2) can answer an open AskUserQuestion.
      if (s.midTurnWait && s.info.status === 'needs_you' && SGR_MOUSE_CLICK_RE.test(d)) {
        s.promptResumeArmed = true;
        s.promptResumeTail = '';
      }
      if (!s.pasteWriter) s.proc.write(d);
      return;
    }
    if (d !== '\x03' && d !== '\x1b' && this.repoGuard) {
      const access = this.repoGuard.checkRepoAccess(s.cwd, {
        agent: s.info.agent,
        readOnly: s.readOnly,
        cachedLockKey: s.repoLockKey,
      });
      if (!access.allowed) return;
    }
    const hasPasteFrame = d.includes(PASTE_START) || d.includes(PASTE_END);
    const isBareSubmit = !hasPasteFrame && (d === '\r' || d === '\n' || d === '\r\n');
    const isCursorNavKey = !hasPasteFrame && /^(?:[\x01\x02\x05\x06\x0e\x10]+|\x1b\[[0-9;]*[ABCDHF~])$/.test(d);
    let postEnterMode: 'disarm' | 'rollback' | 'pause-timer' = 'rollback';
    if (isCursorNavKey) {
      // Cursor motion (e.g. Ctrl+A before Ctrl+K) pauses the retry timer WITHOUT discarding the rollback callback.
      postEnterMode = 'pause-timer';
    } else if (isBareSubmit) {
      // Bare Enter keeps attribution ONLY when it may be submitting a stuck system draft in the composer;
      // if the prompt is already confirmed empty, roll back so a later manual turn is never misattributed.
      let promptConfirmedEmpty = s.postEnterPromptEmpty;
      if (!promptConfirmedEmpty && (s.postEnterSystemArmed || s.postEnterOnRollback !== null) && isRealDeepTui(s.info.agent) && s.outSeq > 0) {
        const lines = this.readSyncedScreenLines(s);
        if (lines !== null) {
          const screen = inspectDeliveryScreen(s.info.agent, lines);
          if (screen.promptRow >= 0 && screen.promptText === '') promptConfirmedEmpty = true;
        }
      }
      postEnterMode = promptConfirmedEmpty ? 'rollback' : 'disarm';
    }
    this.clearPostEnter(s, postEnterMode);
    this.abortInteractiveSteps(s, 'aborted');
    if (!opts?.fromMobile) this.lastDesktopActive = Date.now();
    const wasPermBlocked = s.permBlocked;
    s.lastInputAt = Date.now();
    s.inputSeq++;
    s.pendingClearSeq = null;
    s.waitSeq++;
    s.permBlocked = false;
    s.menuBlocked = false;
    s.menuBlockedOutSeq = 0;
    const interruptedMidPaste = s.pasteWriter?.source === 'deliver';
    const interrupted = s.enterTimer !== null || s.enterPending || interruptedMidPaste;
    if (interrupted) {
      this.cancelPasteWriter(s, true);
      this.stopEnter(s, 'uncertain', 'interrupted', { stage: interruptedMidPaste ? 'paste' : 'enter', reason: 'user-input' });
      s.hasDraft = true;
      s.draftComplex = true;
    }
    if (interruptedMidPaste && !d.includes('\x03')) {
      // Never submit a half-written delivery via standalone `\r` or batched `text\r`: strip bare CR/LF and keep partial text as draft.
      d = stripSubmitNewlines(d);
      if (!d) {
        const blockedChanged = this.syncBlocked(s);
        const draftChanged = this.syncDraft(s, true);
        if (blockedChanged || draftChanged || interrupted) this.emit({ t: 'session', session: s.info });
        return;
      }
    }
    const paste = d.includes(PASTE_START) || d.includes(PASTE_END);
    const isSubmitEnter = !paste && (d === '\r' || d === '\n' || d === '\r\n');
    const isBareEsc = !paste && isBareEscInput(d);
    const promptKeyChunks = opts?.promptAnswer ? splitPromptAnswerChunks(d, s.appCursorKeys) : null;
    const queuingBehindInputPaste = s.pasteWriter?.source === 'input' && !d.includes('\x03');
    const chunks = promptKeyChunks ?? this.conptyChunks(d);
    let turnErrChanged = false;
    if (d.includes('\x03')) {
      this.clearEscInterrupt(s);
      this.clearPromptWait(s);
      if (s.agyGate?.active && s.agyGate.pendingPrompt) {
        // Cancel the pending launch prompt while keeping the gate active so any follow-up message still waits for expReady.
        s.agyGate.pendingPrompt = null;
      }
      s.questionWaiting = false;
      this.cancelPasteWriter(s, true);
      this.resetDraft(s);
      s.deliveringUntil = 0;
      if (s.queue.length > 0) s.interruptedByUser = true;
      if (s.info.status === 'working') {
        s.info.turnError = { kind: 'interrupted', message: '已手动中断当前任务', at: Date.now() };
        turnErrChanged = true;
      }
    } else if (queuingBehindInputPaste) {
      // Defer draft state transitions until each queued chunk actually reaches the PTY so mid-paste PermissionRequest
      // or a UserPromptSubmit from an earlier queued Enter can never leave stale or missing draft flags.
      const queued: PasteChunk[] = chunks.map(data => ({ data }));
      if (queued.length > 0) {
        if (isSubmitEnter) {
          queued[queued.length - 1].afterWrite = () => {
            this.clearEscInterrupt(s);
            this.resetDraft(s);
            s.interruptedByUser = false;
            if (s.startupBlocked) { s.startupBlocked = false; s.startupTail = ''; s.tail = ''; }
            s.initialPromptPending = false;
            if (this.syncDraft(s)) this.emit({ t: 'session', session: s.info });
          };
        } else if (d === '\x15') {
          queued[queued.length - 1].afterWrite = () => {
            this.resetDraft(s);
            if (this.syncDraft(s)) this.emit({ t: 'session', session: s.info });
          };
        } else if (isBareEsc) {
          queued[queued.length - 1].afterWrite = () => {
            if (s.hasDraft) s.draftComplex = true;
            if (!wasPermBlocked) this.armEscInterrupt(s);
            if (this.syncDraft(s)) this.emit({ t: 'session', session: s.info });
          };
        } else {
          queued[0].afterWrite = () => {
            this.applyDraftInput(s, d, paste, wasPermBlocked);
            if (this.syncDraft(s)) this.emit({ t: 'session', session: s.info });
          };
          for (let i = 1; i < queued.length; i++) {
            queued[i].afterWrite = () => {
              if (!wasPermBlocked && !s.startupBlocked) {
                s.hasDraft = true;
                s.draftComplex = true;
                if (this.syncDraft(s)) this.emit({ t: 'session', session: s.info });
              }
            };
          }
        }
        s.pasteWriter!.chunks.push(...queued);
      }
    } else if (isSubmitEnter) {
      this.clearEscInterrupt(s);
      this.resetDraft(s);
      s.interruptedByUser = false;
      if (s.startupBlocked) { s.startupBlocked = false; s.startupTail = ''; s.tail = ''; }
      s.initialPromptPending = false;
    } else if (d === '\x15') {
      this.resetDraft(s);
    } else if (isBareEsc) {
      if (s.hasDraft) s.draftComplex = true;
      if (!wasPermBlocked) this.armEscInterrupt(s);
      if (opts?.promptAnswer && s.startupBlocked) { s.startupBlocked = false; s.startupTail = ''; s.tail = ''; }
    } else {
      if (opts?.promptAnswer && promptKeyChunks !== null && s.startupBlocked) { s.startupBlocked = false; s.startupTail = ''; s.tail = ''; }
      this.applyDraftInput(s, d, paste, wasPermBlocked);
    }
    if (!d.includes('\x03') && s.midTurnWait && s.info.status === 'needs_you') {
      s.promptResumeArmed = true;
      s.promptResumeTail = '';
    }
    const blockedChanged = this.syncBlocked(s);
    const draftChanged = this.syncDraft(s, true);
    const metaChanged = blockedChanged || draftChanged || interrupted || turnErrChanged;
    const prevStatus = s.info.status;
    if (!queuingBehindInputPaste) {
      this.writePaced(s, chunks, 'input', {
        onError: (e, partialWritten) => {
          console.warn('[input]', (e as Error).message);
          if (partialWritten && this.isPtyAlive(s)) {
            s.hasDraft = s.draftComplex = true;
            if (this.syncDraft(s)) this.emit({ t: 'session', session: s.info });
          }
        },
      });
    }
    this.apply(s, { type: 'input', data: d });
    if (metaChanged && s.info.status === prevStatus) this.emit({ t: 'session', session: s.info });
  }

  private finishInteractiveBatch(s: Live, result: InteractiveInputResult) {
    s.interactiveSteps = [];
    if (s.interactiveTimer) {
      clearTimeout(s.interactiveTimer);
      s.interactiveTimer = null;
    }
    if (s.pasteWriter?.source === 'interactive') {
      this.cancelPasteWriter(s, !result.ok);
    }
    const active = s.interactiveActive;
    s.interactiveActive = null;
    if (active) {
      this.log({
        kind: 'interactive-input',
        sessionId: s.info.id,
        agent: s.info.agent,
        keys: active.keys,
        hasText: active.hasText,
        submit: active.submit,
        ok: result.ok,
        ...(result.reason ? { reason: result.reason } : {}),
        at: Date.now(),
      });
    }
    active?.onDone?.(result);
  }

  private abortInteractiveSteps(s: Live, reason: InteractiveInputReason) {
    if (!s.interactiveActive && s.interactiveSteps.length === 0 && !s.interactiveTimer && s.pasteWriter?.source !== 'interactive') return;
    this.finishInteractiveBatch(s, { ok: false, reason });
  }

  private interactiveGuardFailure(s: Live, active: InteractiveActive | null): InteractiveInputReason | null {
    if (s.removed || s.info.status === 'exited') return 'exited';
    if (s.permBlocked || s.startupBlocked) return 'blocked';
    if (
      !active ||
      s.interactiveActive !== active ||
      s.enterTimer !== null ||
      s.enterPending ||
      (s.pasteWriter !== null && s.pasteWriter.source !== 'interactive') ||
      s.pendingClearSeq !== null ||
      s.inputSeq !== active.inputSeq ||
      s.waitSeq !== active.waitSeq
    ) {
      return 'aborted';
    }
    return null;
  }

  private pumpInteractiveSteps(s: Live) {
    if (s.interactiveTimer || s.pasteWriter?.source === 'interactive' || s.interactiveSteps.length === 0) return;
    const active = s.interactiveActive;
    const guardErr = this.interactiveGuardFailure(s, active);
    if (guardErr) {
      this.abortInteractiveSteps(s, guardErr);
      return;
    }
    const step = s.interactiveSteps.shift()!;
    // Encode keys & paste frames lazily right before writing so mid-batch DECCKM (?1h/?1l) or ?2004 changes apply immediately.
    const data =
      step.kind === 'key'
        ? encodeInteractiveKey(step.key, s.appCursorKeys)
        : pasteFrame(step.text, s.modes.get(2004) === true, s.info.agent === 'codex' && process.platform === 'win32' ? CODEX_NEWLINE : '\n');

    if (step.kind === 'text') {
      const pasteStartAt = Date.now();
      const pasteStartOutSeq = s.outSeq;
      const mayBeAsyncClaudePaste = s.info.agent === 'claude' && claudeTextTriggersImageProbe(step.text);
      const pasteCache: ClaudePasteProbeCache = { outSeq: -1, pending: false, wasPending: false };
      const chunks = this.conptyChunks(data);
      this.writePaced(s, chunks, 'interactive', {
        guard: () => {
          const fail = this.interactiveGuardFailure(s, active);
          if (fail) {
            this.abortInteractiveSteps(s, fail);
            return false;
          }
          return true;
        },
        onError: e => {
          console.warn('[interactive-input]', (e as Error).message);
          this.abortInteractiveSteps(s, 'aborted');
        },
        onDone: injectAt => {
          const fail = this.interactiveGuardFailure(s, active);
          if (fail) {
            this.abortInteractiveSteps(s, fail);
            return;
          }
          if (s.interactiveSteps.length === 0) {
            this.finishInteractiveBatch(s, { ok: true });
            return;
          }
          // Reuse regular delivery's enterReady() floor + PTY echo-quiet gate (plus Claude async paste wait)
          // so Windows Codex paste bursts and Claude async image probes never swallow the trailing Enter.
          const schedulePasteSettle = (delayMs: number) => {
            s.interactiveTimer = setTimeout(() => {
              s.interactiveTimer = null;
              const err = this.interactiveGuardFailure(s, active);
              if (err) {
                this.abortInteractiveSteps(s, err);
                return;
              }
              const r = enterReady({
                agent: s.info.agent,
                chars: step.cleanChars,
                injectAt,
                lastOutAt: s.lastOutAt,
                now: Date.now(),
              });
              if (!r.ready) {
                schedulePasteSettle(r.nextDelayMs);
                return;
              }
              const sawPasting = s.info.agent === 'claude' && s.lastClaudePastingAt >= pasteStartAt;
              if (s.info.agent === 'claude' && (sawPasting || mayBeAsyncClaudePaste)) {
                void this.isClaudePastePending(s, {
                  sawPasting,
                  mayBeAsync: mayBeAsyncClaudePaste,
                  pasteStartAt,
                  finalWriteAt: injectAt,
                  pasteStartOutSeq,
                  cache: pasteCache,
                }).then(
                  res => {
                    if (s.interactiveActive !== active) return;
                    const postErr = this.interactiveGuardFailure(s, active);
                    if (postErr) {
                      this.abortInteractiveSteps(s, postErr);
                      return;
                    }
                    if (res.status === 'pending') {
                      schedulePasteSettle(res.nextDelayMs);
                      return;
                    }
                    if (res.status === 'timed_out') {
                      this.abortInteractiveSteps(s, 'aborted');
                      return;
                    }
                    this.pumpInteractiveSteps(s);
                  },
                  () => {
                    if (s.interactiveActive !== active) return;
                    const postErr = this.interactiveGuardFailure(s, active);
                    if (postErr) {
                      this.abortInteractiveSteps(s, postErr);
                      return;
                    }
                    this.pumpInteractiveSteps(s);
                  },
                );
                return;
              }
              this.pumpInteractiveSteps(s);
            }, delayMs);
            s.interactiveTimer.unref?.();
          };
          const initial = enterReady({
            agent: s.info.agent,
            chars: step.cleanChars,
            injectAt,
            lastOutAt: s.lastOutAt,
            now: injectAt,
          });
          schedulePasteSettle(initial.nextDelayMs);
        },
      });
      return;
    }

    try {
      s.proc.write(data);
    } catch (e) {
      console.warn('[interactive-input]', (e as Error).message);
      this.abortInteractiveSteps(s, 'aborted');
      return;
    }
    if (s.interactiveSteps.length === 0) {
      this.finishInteractiveBatch(s, { ok: true });
      return;
    }
    s.interactiveTimer = setTimeout(() => {
      s.interactiveTimer = null;
      this.pumpInteractiveSteps(s);
    }, step.delayMs);
    s.interactiveTimer.unref?.();
  }

  // Sends navigation / choice / write-in input to an active TUI picker without polluting `hasTerminalDraft`.
  // Strictly single-flight per session and pre-write guarded against permission/startup prompts and message deliveries.
  interactiveInput(
    id: string,
    opts: { keys?: InteractiveKey[]; text?: string; submit?: boolean },
    onDone?: (result: InteractiveInputResult) => void,
  ): boolean {
    const s = this.live.get(id);
    const reject = (reason: InteractiveInputReason) => {
      if (s) {
        this.log({
          kind: 'interactive-input',
          sessionId: s.info.id,
          agent: s.info.agent,
          keys: Array.isArray(opts.keys) ? opts.keys.slice(0, MAX_INTERACTIVE_KEYS) : [],
          hasText: typeof opts.text === 'string' && opts.text.length > 0,
          submit: opts.submit === true,
          ok: false,
          reason,
          at: Date.now(),
        });
      }
      onDone?.({ ok: false, reason });
      return false;
    };
    if (!s || s.removed || s.info.status === 'exited') return reject('exited');
    if (s.permBlocked || s.startupBlocked) return reject('blocked');
    if (s.enterTimer !== null || s.enterPending || s.pasteWriter !== null || s.pendingClearSeq !== null || s.interactiveActive !== null || s.interactiveSteps.length > 0) {
      return reject('busy');
    }
    const steps: InteractiveStep[] = [];
    const loggedKeys: InteractiveKey[] = [];
    if (Array.isArray(opts.keys)) {
      if (opts.keys.length > MAX_INTERACTIVE_KEYS) return reject('invalid');
      for (let i = 0; i < opts.keys.length; i++) {
        const k = opts.keys[i];
        if (!INTERACTIVE_KEYS.has(k)) return reject('invalid');
        loggedKeys.push(k);
        const nextKey = opts.keys[i + 1];
        const delayMs =
          INTERACTIVE_NAV_KEYS.has(k) && (nextKey === 'enter' || nextKey === 'space')
            ? INTERACTIVE_NAV_BEFORE_SUBMIT_MS
            : INTERACTIVE_KEY_STEP_MS;
        steps.push({ kind: 'key', key: k, delayMs });
      }
    }
    const hasText = typeof opts.text === 'string' && opts.text.length > 0;
    if (hasText && typeof opts.text === 'string') {
      if (opts.text.length > MAX_INTERACTIVE_TEXT) return reject('too-large');
      const clean = sanitizePaste(opts.text);
      if (!clean) return reject('invalid');
      steps.push({ kind: 'text', text: opts.text, cleanChars: clean.length });
    }
    if (opts.submit) {
      steps.push({ kind: 'key', key: 'enter', delayMs: INTERACTIVE_KEY_STEP_MS });
    }
    if (steps.length === 0) return reject('invalid');
    this.clearPostEnter(s, 'rollback');
    s.menuBlocked = false;
    s.menuBlockedOutSeq = 0;
    if (s.midTurnWait && s.info.status === 'needs_you') {
      s.promptResumeArmed = true;
      s.promptResumeTail = '';
    }
    this.lastDesktopActive = Date.now();
    s.lastInputAt = this.lastDesktopActive;
    s.inputSeq++;
    s.waitSeq++;
    s.interactiveActive = { inputSeq: s.inputSeq, waitSeq: s.waitSeq, keys: loggedKeys, hasText, submit: opts.submit === true, onDone };
    s.interactiveSteps = steps;
    this.pumpInteractiveSteps(s);
    return true;
  }

  // Phase 1 of verified terminal draft clear: writes ONLY a strictly validated edit/control sequence to PTY.
  // Deliberately keeps `s.hasDraft` and `s.lastInputAt` intact until the client verifies the prompt became empty
  // and sends `confirmClearInput`, so a write error or an uncooperative CLI never unlocks queued delivery!
  clearInput(id: string, d: string): boolean;
  clearInput(id: string, d: string, expectedDraftSeq: number | undefined, requireVersion?: boolean): DraftActionResult;
  clearInput(id: string, d: string, ...args: [number | undefined, boolean?] | []): boolean | DraftActionResult {
    const result = this.clearDraft(id, d, args[0], args[1] === true);
    return args.length ? result : result.ok;
  }

  private clearDraft(id: string, d: string, expectedDraftSeq?: number, requireVersion = false): DraftActionResult {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return { ok: false, reason: 'error' };
    const draftSeq = s.inputSeq;
    const missingRequiredSeq = requireVersion && s.hasDraft && expectedDraftSeq === undefined;
    if (missingRequiredSeq || (expectedDraftSeq !== undefined && (expectedDraftSeq !== draftSeq || !s.hasDraft))) {
      this.flushDraft(id);
      return { ok: false, reason: 'stale', draftSeq };
    }
    if (s.permBlocked || s.startupBlocked) return { ok: false, reason: 'blocked', draftSeq };
    if (s.enterTimer || s.enterPending || s.pasteWriter || s.interactiveActive) return { ok: false, reason: 'busy', draftSeq };
    if (!/^(?:[\x01\x05\x08\x0b\x15\x7f]|\x1b\[[ABCD])+$/.test(d)) return { ok: false, reason: 'error', draftSeq };
    s.pendingClearSeq = null;
    try {
      s.proc.write(d);
    } catch (e) {
      console.warn('[clear-input]', (e as Error).message);
      return { ok: false, reason: 'error', draftSeq };
    }
    this.clearPostEnter(s, 'rollback');
    s.menuBlocked = false;
    s.menuBlockedOutSeq = 0;
    s.pendingClearSeq = draftSeq;
    if (s.hasDraft) s.draftComplex = true;
    return { ok: true, draftSeq };
  }

  // Phase 2 of verified terminal draft clear: releases `s.hasDraft` and `s.lastInputAt` ONLY when a matching
  // `clearInput()` succeeded for this exact `draftSeq` and no newer user input arrived since.
  confirmClearInput(id: string, draftSeq?: number): boolean {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return false;
    if (typeof draftSeq !== 'number' || !Number.isInteger(draftSeq)) return false;
    if (s.pendingClearSeq === null || s.pendingClearSeq !== s.inputSeq || draftSeq !== s.inputSeq) return false;
    return this.confirmEmptyDraft(id, draftSeq);
  }

  confirmEmptyDraft(id: string, draftSeq: number): boolean {
    const s = this.live.get(id);
    if (!s || !s.hasDraft || s.info.status === 'exited' || s.inputSeq !== draftSeq || s.permBlocked || s.startupBlocked) return false;
    this.clearPostEnter(s, 'rollback');
    this.resetDraft(s);
    s.lastInputAt = 0;
    this.syncDraft(s);
    this.emit({ t: 'session', session: s.info });
    return true;
  }

  sendDraft(id: string, expectedDraftSeq?: number, requireVersion = false): DraftActionResult {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return { ok: false, reason: 'error' };
    const draftSeq = s.inputSeq;
    if (!s.hasDraft || (requireVersion && expectedDraftSeq === undefined) || (expectedDraftSeq !== undefined && expectedDraftSeq !== draftSeq)) {
      this.flushDraft(id);
      return { ok: false, reason: 'stale', draftSeq };
    }
    if (s.permBlocked || s.startupBlocked) return { ok: false, reason: 'blocked', draftSeq };
    if ((s.info.status !== 'idle' && s.info.status !== 'needs_you') || s.enterTimer || s.enterPending || s.pasteWriter || s.pendingClearSeq !== null || s.interactiveActive) return { ok: false, reason: 'busy', draftSeq };
    try {
      s.proc.write('\r');
    } catch (e) {
      console.warn('[send-draft]', (e as Error).message);
      return { ok: false, reason: 'error', draftSeq };
    }
    this.clearPostEnter(s, 'disarm');
    s.inputSeq++;
    s.waitSeq++;
    s.lastInputAt = this.lastDesktopActive = Date.now();
    s.interruptedByUser = false;
    this.resetDraft(s);
    this.syncDraft(s);
    const prevStatus = s.info.status;
    this.apply(s, { type: 'input', data: '\r' });
    if (s.info.status === prevStatus) this.emit({ t: 'session', session: s.info });
    return { ok: true, draftSeq: s.inputSeq };
  }

  // Clears prior Ctrl+C pause so explicit room resume / next human trigger is never wedged.
  clearInterrupt(id: string): void {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return;
    s.interruptedByUser = false;
    this.drain();
  }

  // Drops pending queued messages for a session (used by room panic-stop before sending Ctrl+C to busy sessions).
  dropQueued(id: string): void {
    const s = this.live.get(id);
    if (!s) return;
    let changed = false;
    if (s.agyGate?.active && s.agyGate.pendingPrompt) {
      // Cancel pending launch prompt while keeping the gate active so any immediately re-dispatched message still waits for expReady.
      s.agyGate.pendingPrompt = null;
      changed = true;
    }
    if (s.queue.length > 0) {
      const dropped = s.queue.splice(0);
      for (const item of dropped) item.onDeliveryFailed?.();
      changed = true;
    }
    if (!changed) return;
    this.emitQueue(s);
    this.stopQueueTimerIfIdle();
  }

  // Prunes matching queued messages (e.g. stale delegation notices whose child already closed, reworked, or unblocked).
  pruneQueued(id: string, match: (item: { id: string; tag?: string; system: boolean }) => boolean): number {
    const s = this.live.get(id);
    if (!s || s.queue.length === 0) return 0;
    const removed: QueuedMessage[] = [];
    const kept: QueuedMessage[] = [];
    for (const item of s.queue) {
      if (match({ id: item.id, tag: item.tag, system: item.system })) removed.push(item);
      else kept.push(item);
    }
    if (!removed.length) return 0;
    s.queue = kept;
    for (const item of removed) item.onDeliveryFailed?.();
    this.log({ kind: 'inject-pruned', sessionId: s.info.id, count: removed.length, at: Date.now() });
    this.emitQueue(s);
    this.stopQueueTimerIfIdle();
    return removed.length;
  }

  // Extracts queued non-silent system deliveries without firing onDeliveryFailed (used by lossless phase relay
  // so valid already-queued delegation notifications migrate intact into the replacement session).
  extractQueuedSystem(id: string): ExtractedQueuedSystem[] {
    const s = this.live.get(id);
    if (!s || s.queue.length === 0) return [];
    const extracted: ExtractedQueuedSystem[] = [];
    const kept: QueuedMessage[] = [];
    for (const item of s.queue) {
      if (item.system && !item.silent) {
        extracted.push({
          text: item.text,
          system: true,
          queuedAt: item.queuedAt,
          ...(item.tag ? { tag: item.tag } : {}),
          ...(item.coalesceGroup ? { coalesceGroup: item.coalesceGroup } : {}),
          ...(item.shouldDeliver ? { shouldDeliver: item.shouldDeliver } : {}),
          ...(item.coalesceWaitMs ? { coalesceWaitMs: item.coalesceWaitMs } : {}),
          ...(item.onDelivered ? { onDelivered: item.onDelivered } : {}),
          ...(item.onDeliveryFailed ? { onDeliveryFailed: item.onDeliveryFailed } : {}),
        });
      } else {
        kept.push(item);
      }
    }
    if (!extracted.length) return [];
    s.queue = kept;
    this.emitQueue(s);
    this.stopQueueTimerIfIdle();
    return extracted;
  }

  // Queues text to be pasted into the session once it is idle (see deliverable). False if the session is not running.
  enqueue(id: string, text: string, opts?: EnqueueOptions): boolean {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return false;
    if (this.repoGuard) {
      const access = this.repoGuard.checkRepoAccess(s.cwd, {
        agent: s.info.agent,
        readOnly: s.readOnly,
        cachedLockKey: s.repoLockKey,
      });
      if (!access.allowed) {
        throw new CockpitLockError(409, access.message, 'repo-locked-by-run');
      }
    }
    const system = opts?.system === true;
    if (!system) {
      // Explicit human action from UI unfreezes prior Ctrl+C pause.
      // Never blindly clear a live terminal draft: only an explicit `draftAction: 'ignore'` bound to the exact
      // current `draftSeq === s.inputSeq` can unlock `hasDraft`.
      s.interruptedByUser = false;
      const canReleaseDraft = opts?.draftAction === 'ignore'
        && (!s.hasDraft || (typeof opts.draftSeq === 'number' && opts.draftSeq === s.inputSeq));
      if (canReleaseDraft) {
        this.resetDraft(s);
        this.syncDraft(s);
        if (opts?.immediate) s.lastInputAt = 0;
      } else if (opts?.immediate && !s.hasDraft) {
        s.lastInputAt = 0;
      }
    }
    const idSeq = `p-${++s.pendingSeq}`;
    s.queue.push({
      id: idSeq,
      text,
      system,
      silent: opts?.silent === true,
      queuedAt: opts?.queuedAt ?? Date.now(),
      ...(opts?.tag ? { tag: opts.tag } : {}),
      ...(opts?.coalesceGroup ? { coalesceGroup: opts.coalesceGroup } : {}),
      ...(opts?.shouldDeliver ? { shouldDeliver: opts.shouldDeliver } : {}),
      ...(opts?.coalesceWaitMs ? { coalesceWaitMs: opts.coalesceWaitMs } : {}),
      onDelivered: opts?.onDelivered,
      onDeliveryFailed: opts?.onDeliveryFailed,
    });
    s.info.queued = s.queue.length;
    this.emit({ t: 'session', session: s.info });
    this.queueTimer ??= setInterval(() => this.drain(), QUEUE_TICK_MS);
    return true;
  }

  // Returns live human messages currently queued in PTY wait or delivered within RECENT_DELIVERY_TTL_MS.
  // Used by StreamWatcher so optimistic user bubbles reflect exact live queue state and never resurrect old history.
  getPendingInputs(id: string): PendingUserInput[] {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return [];
    const now = Date.now();
    const out = s.recentDeliveries.filter(d => d === s.enteringInput || deliveryIsRecent(d, now));
    const reason = s.hasDraft ? 'terminal-draft' : s.permBlocked || s.startupBlocked || s.menuBlocked ? 'blocked' : 'working';
    for (const q of s.queue) {
      if (!q.system && !q.silent) out.push({ id: q.id, text: q.text, at: q.queuedAt, state: 'queued', reason });
    }
    return out;
  }

  cancelPendingInput(id: string, pendingId: string): boolean {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return false;
    const queued = s.queue.findIndex(item => item.id === pendingId && !item.system);
    const recent = s.recentDeliveries.findIndex(item => item.id === pendingId && (item.state === 'failed' || item.state === 'uncertain'));
    if (queued < 0 && recent < 0) return false;
    if (queued >= 0) s.queue.splice(queued, 1);
    if (recent >= 0) s.recentDeliveries.splice(recent, 1);
    this.emitQueue(s);
    return true;
  }

  // Losslessly re-enqueues a failed/uncertain delivery with its full untruncated original text & attachment paths,
  // removing the old failure entry ONLY after enqueue succeeds.
  retryPendingInput(id: string, pendingId: string): boolean {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited' || s.queuePaused) return false;
    const idx = s.recentDeliveries.findIndex(item => item.id === pendingId && (item.state === 'failed' || item.state === 'uncertain'));
    if (idx < 0) return false;
    const original = s.recentDeliveries[idx];
    const ok = this.enqueue(id, original.text, { immediate: true, draftAction: 'guard' });
    if (!ok) return false;
    const curIdx = s.recentDeliveries.findIndex(item => item.id === pendingId);
    if (curIdx >= 0) s.recentDeliveries.splice(curIdx, 1);
    this.emitQueue(s);
    return true;
  }

  setQueuePaused(id: string, paused: boolean): void {
    const s = this.live.get(id);
    if (!s) return;
    s.queuePaused = paused;
  }

  private emitQueue(s: Live) {
    s.info.queued = s.queue.length;
    this.emit({ t: 'session', session: s.info });
  }

  private pruneDeliveries(s: Live, now: number) {
    s.recentDeliveries = s.recentDeliveries.filter(item => item === s.enteringInput || deliveryIsRecent(item, now));
  }

  private stopQueueTimerIfIdle() {
    if (!this.queueTimer) return;
    for (const s of this.live.values()) {
      if (s.queue.length) return;
    }
    clearInterval(this.queueTimer);
    this.queueTimer = null;
  }

  private pruneStaleQueued(s: Live, now: number): number {
    if (!s.queue.length) return 0;
    let removedCount = 0;
    const removed: QueuedMessage[] = [];
    const kept: QueuedMessage[] = [];
    for (const item of s.queue) {
      if (item.shouldDeliver && !item.shouldDeliver()) {
        removed.push(item);
        removedCount++;
      } else {
        kept.push(item);
      }
    }
    if (!removedCount) return 0;
    s.queue = kept;
    for (const item of removed) item.onDeliveryFailed?.();
    this.log({ kind: 'inject-pruned', sessionId: s.info.id, count: removedCount, at: now });
    this.emitQueue(s);
    return removedCount;
  }

  private drain() {
    const now = Date.now();
    for (const s of this.live.values()) {
      if (s.recentDeliveries.length) this.pruneDeliveries(s, now);
      if (!s.queue.length) continue;
      this.pruneStaleQueued(s, now);
      if (!s.queue.length) continue;
      if (s.menuBlocked && s.outSeq !== s.menuBlockedOutSeq) {
        const lines = this.readSyncedScreenLines(s);
        if (lines === null) {
          if (s.screenTerm && !s.screenWriting && (s.screenOps.length > 0 || s.screenNeedsResync)) {
            this.drainScreenTerm(s);
          }
        } else if (!inspectDeliveryScreen(s.info.agent, lines).menu) {
          s.menuBlocked = false;
          s.menuBlockedOutSeq = 0;
        } else {
          s.menuBlockedOutSeq = s.outSeq;
        }
      }
      if (deliverable({ ...s, status: s.info.status, statusSince: s.info.statusSince, agyLaunchGate: Boolean(s.agyGate?.active), enterPending: s.enterTimer !== null || s.enterPending || s.pasteWriter !== null, interactivePending: s.interactiveActive !== null || s.interactiveSteps.length > 0 }, now)) {
        if (isRealDeepTui(s.info.agent) && s.outSeq > 0 && s.screenTerm) {
          const lines = this.readSyncedScreenLines(s);
          if (lines === null) {
            if (!s.screenWriting && (s.screenOps.length > 0 || s.screenNeedsResync)) {
              this.drainScreenTerm(s);
            }
            continue;
          }
          const screen = inspectDeliveryScreen(s.info.agent, lines);
          if (screen.menu) {
            s.menuBlocked = true;
            s.menuBlockedOutSeq = s.outSeq;
            this.log({
              kind: 'inject-menu-blocked',
              queueItemId: s.queue[0]?.id,
              sessionId: s.info.id,
              agent: s.info.agent,
              stage: 'pre-deliver',
              at: now,
            });
            continue;
          }
          if (screen.busy) continue;
        }
        // Only apply sibling-coalescing grace when EVERY queued item is a deferrable system item;
        // human messages, slash commands, or urgent blocked/failed alerts are never held back.
        const canHold = s.queue.every(item => item.system && item.coalesceWaitMs !== undefined);
        const holdMs = canHold ? s.queue[0].coalesceWaitMs!(now, s.queue[0].queuedAt) : 0;
        if (holdMs <= 0) {
          this.deliver(s, now);
        }
      }
    }
    // Re-check all live queues after callbacks finish so an item re-enqueued onto an earlier session never loses queueTimer.
    this.stopQueueTimerIfIdle();
  }

  private rollbackPostEnterSystem(s: Live) {
    if (s.postEnterSystemArmed) {
      s.postEnterSystemArmed = false;
      if (s.systemInjectedPending > 0) s.systemInjectedPending--;
      if (s.systemInjectedPending === 0) s.systemInjectedUntil = 0;
    }
    const rb = s.postEnterOnRollback;
    s.postEnterOnRollback = null;
    rb?.();
  }

  private clearPostEnter(s: Live, mode: 'disarm' | 'rollback' | 'pause-timer' = 'disarm') {
    if (s.postEnterTimer) {
      clearTimeout(s.postEnterTimer);
      s.postEnterTimer = null;
    }
    s.deliveryGen++;
    if (mode === 'rollback') {
      s.postEnterPromptEmpty = false;
      this.rollbackPostEnterSystem(s);
    } else if (mode === 'disarm') {
      s.postEnterSystemArmed = false;
      s.postEnterPromptEmpty = false;
      s.postEnterOnRollback = null;
    }
  }

  private resolveScreenFlushWaiters(s: Live) {
    const waiters = s.screenFlushWaiters.splice(0);
    for (const w of waiters) w();
  }

  private feedScreenTerm(s: Live, data: string) {
    if (s.removed || !s.screenTerm || !data) return;
    if (s.screenNeedsResync) return;
    if (data.length > SCREEN_TERM_MAX_PENDING_BYTES || s.screenPendingBytes + data.length > SCREEN_TERM_MAX_PENDING_BYTES) {
      s.screenOps = [];
      s.screenPendingBytes = 0;
      s.screenNeedsResync = true;
      if (!s.screenWriting) this.drainScreenTerm(s);
      return;
    }
    for (let off = 0; off < data.length; off += SCREEN_TERM_CHUNK_BYTES) {
      const piece = off === 0 && data.length <= SCREEN_TERM_CHUNK_BYTES ? data : data.slice(off, off + SCREEN_TERM_CHUNK_BYTES);
      const tail = s.screenOps.at(-1);
      if (tail?.kind === 'write' && tail.data.length + piece.length <= SCREEN_TERM_CHUNK_BYTES) {
        tail.data += piece;
      } else {
        s.screenOps.push({ kind: 'write', data: piece });
      }
      s.screenPendingBytes += piece.length;
    }
    if (!s.screenWriting) this.drainScreenTerm(s);
  }

  private resizeScreenTerm(s: Live, cols: number, rows: number) {
    if (s.removed || !s.screenTerm) return;
    if (s.screenNeedsResync) return;
    if (!s.screenWriting && s.screenOps.length === 0) {
      try {
        s.screenTerm.resize(cols, rows);
      } catch {
        s.screenNeedsResync = true;
      }
      return;
    }
    const tail = s.screenOps.at(-1);
    if (tail?.kind === 'resize') {
      tail.cols = cols;
      tail.rows = rows;
    } else {
      s.screenOps.push({ kind: 'resize', cols, rows });
    }
  }

  private drainScreenTerm(s: Live) {
    if (s.removed || !s.screenTerm || s.screenWriting) return;
    while (true) {
      if (s.removed || !s.screenTerm) return;
      if (s.screenNeedsResync) {
        s.screenNeedsResync = false;
        s.screenResyncSeq++;
        s.screenOps = [];
        s.screenPendingBytes = 0;
        const oldTerm = s.screenTerm;
        const nextTerm = new HeadlessTerminal({
          cols: s.info.cols || 120,
          rows: s.info.rows || 36,
          scrollback: 0,
          allowProposedApi: true,
        });
        s.screenTerm = nextTerm;
        try { oldTerm.dispose(); } catch { /* ignore */ }
        const prefix = s.trimmed || s.buf.length > SCREEN_TAIL_BYTES ? modePrefix(s.modes) : '';
        const replay = prepareScreenReplay(s.buf, prefix);
        if (!replay) {
          this.resolveScreenFlushWaiters(s);
          return;
        }
        s.screenWriting = true;
        try {
          nextTerm.write(replay, () => {
            if (s.removed || s.screenTerm !== nextTerm) return;
            s.screenWriting = false;
            this.drainScreenTerm(s);
          });
        } catch {
          s.screenWriting = false;
          this.resolveScreenFlushWaiters(s);
        }
        return;
      }
      const op = s.screenOps.shift();
      if (!op) {
        this.resolveScreenFlushWaiters(s);
        return;
      }
      if (op.kind === 'resize') {
        try {
          s.screenTerm.resize(op.cols, op.rows);
        } catch {
          s.screenNeedsResync = true;
        }
        continue;
      }
      s.screenPendingBytes = Math.max(0, s.screenPendingBytes - op.data.length);
      const term = s.screenTerm;
      s.screenWriting = true;
      try {
        term.write(op.data, () => {
          if (s.removed || s.screenTerm !== term) return;
          s.screenWriting = false;
          this.drainScreenTerm(s);
        });
      } catch {
        s.screenWriting = false;
        s.screenNeedsResync = true;
        this.drainScreenTerm(s);
      }
      return;
    }
  }

  private disposeScreenTerm(s: Live) {
    const term = s.screenTerm;
    s.screenTerm = null;
    s.screenOps = [];
    s.screenPendingBytes = 0;
    s.screenWriting = false;
    s.screenNeedsResync = false;
    if (term) {
      try {
        term.dispose();
      } catch { /* ignore */ }
    }
    this.resolveScreenFlushWaiters(s);
  }

  private readSyncedScreenLines(s: Live): string[] | null {
    const term = s.screenTerm;
    if (s.removed || !term || s.screenWriting || s.screenOps.length > 0 || s.screenNeedsResync) return null;
    const buf = term.buffer.active;
    const rows = s.info.rows || 36;
    const lines: string[] = [];
    for (let r = 0; r < rows; r++) {
      lines.push(buf.getLine(buf.viewportY + r)?.translateToString(true) ?? '');
    }
    return lines;
  }

  private async renderLiveScreen(s: Live): Promise<string[]> {
    if (!s.screenTerm) {
      const prefix = s.trimmed || s.buf.length > SCREEN_TAIL_BYTES ? modePrefix(s.modes) : '';
      return renderScreen(s.buf, s.info.cols || 120, s.info.rows || 36, prefix);
    }
    if (s.screenWriting || s.screenOps.length > 0 || s.screenNeedsResync) {
      await new Promise<void>(resolve => {
        s.screenFlushWaiters.push(resolve);
        if (!s.screenWriting) this.drainScreenTerm(s);
      });
    }
    const term = s.screenTerm;
    if (s.removed || !term) return [];
    const buf = term.buffer.active;
    const rows = s.info.rows || 36;
    const lines: string[] = [];
    for (let r = 0; r < rows; r++) {
      lines.push(buf.getLine(buf.viewportY + r)?.translateToString(true) ?? '');
    }
    return lines;
  }

  private async isClaudePastePending(
    s: Live,
    opts: {
      sawPasting: boolean;
      mayBeAsync: boolean;
      pasteStartAt: number;
      finalWriteAt: number;
      pasteStartOutSeq: number;
      cache: ClaudePasteProbeCache;
    },
  ): Promise<ClaudePasteGateResult> {
    const now = Date.now();
    const elapsed = Math.max(0, now - opts.finalWriteAt);
    const timedOut = elapsed >= CLAUDE_PASTE_MAX_WAIT_MS;
    if (opts.mayBeAsync && !opts.sawPasting && s.outSeq === opts.pasteStartOutSeq) {
      if (elapsed < CLAUDE_ASYNC_FIRST_ECHO_WAIT_MS) {
        return { status: 'pending', nextDelayMs: Math.min(CLAUDE_PASTE_POLL_MS, CLAUDE_ASYNC_FIRST_ECHO_WAIT_MS - elapsed) };
      }
      return { status: 'ready' };
    }
    if (opts.cache.outSeq === s.outSeq) {
      if (opts.cache.pending) {
        return timedOut
          ? { status: 'timed_out' }
          : { status: 'pending', nextDelayMs: Math.min(CLAUDE_PASTE_POLL_MS, CLAUDE_PASTE_MAX_WAIT_MS - elapsed) };
      }
      if (opts.sawPasting || opts.cache.wasPending) {
        const quietRem = Math.max(0, ECHO_QUIET_MS - Math.max(0, now - s.lastOutAt));
        if (quietRem > 0 && !timedOut) return { status: 'pending', nextDelayMs: Math.max(ENTER_POLL_MS, quietRem) };
      }
      return { status: 'ready' };
    }
    if (s.outSeq === 0) {
      return { status: 'ready' };
    }
    const snapOutSeq = s.outSeq;
    const lines = await this.renderLiveScreen(s);
    if (s.removed || s.info.status === 'exited') return { status: 'timed_out' };
    const screen = inspectClaudePasteScreen(lines);
    const pending =
      screen.pasting ||
      (opts.mayBeAsync && !screen.busy && !screen.menu && screen.promptRow >= 0 && screen.promptText === '');
    // Only cache against the snapshot we actually rendered; if newer PTY output arrived mid-await,
    // never trust a stale `pending === false` decision (e.g. `Pasting…` may have arrived during await).
    opts.cache.outSeq = snapOutSeq;
    opts.cache.pending = pending;
    if (pending) {
      opts.cache.wasPending = true;
      const rem = CLAUDE_PASTE_MAX_WAIT_MS - Math.max(0, Date.now() - opts.finalWriteAt);
      return rem > 0 ? { status: 'pending', nextDelayMs: Math.min(CLAUDE_PASTE_POLL_MS, rem) } : { status: 'timed_out' };
    }
    if (s.outSeq !== snapOutSeq) {
      const rem = CLAUDE_PASTE_MAX_WAIT_MS - Math.max(0, Date.now() - opts.finalWriteAt);
      if (rem > 0) return { status: 'pending', nextDelayMs: Math.min(ENTER_POLL_MS, rem) };
      if (s.lastClaudePastingAt >= opts.pasteStartAt || opts.cache.wasPending) return { status: 'timed_out' };
      return { status: 'ready' };
    }
    if (opts.sawPasting || opts.cache.wasPending) {
      const quietRem = Math.max(0, ECHO_QUIET_MS - Math.max(0, Date.now() - s.lastOutAt));
      if (quietRem > 0 && Date.now() - opts.finalWriteAt < CLAUDE_PASTE_MAX_WAIT_MS) {
        return { status: 'pending', nextDelayMs: Math.max(ENTER_POLL_MS, quietRem) };
      }
    }
    return { status: 'ready' };
  }

  private schedulePostEnterVerify(
    s: Live,
    opts: {
      deliveryId: number;
      deliveryGen: number;
      inputSeq: number;
      cleanText: string;
      system: boolean;
      hasRollback: boolean;
      enterSentAt: number;
      preEnterBytes: number;
      screenResyncSeq: number;
      retriesLeft: number;
      batch: QueuedMessage[];
      delayMs?: number;
      quietSince?: number;
      sawBusy?: boolean;
    },
  ) {
    const guardValid = () =>
      !s.removed &&
      s.deliveryGen === opts.deliveryGen &&
      s.inputSeq === opts.inputSeq &&
      (s.info.status === 'needs_you' || s.info.status === 'idle') &&
      !s.permBlocked &&
      !s.startupBlocked &&
      !s.questionWaiting &&
      s.pendingClearSeq === null &&
      !s.enterPending &&
      s.enterTimer === null &&
      s.pasteWriter === null &&
      s.interactiveActive === null;

    const abandonStuck = (reason: string, at: number) => {
      this.rollbackPostEnterSystem(s);
      s.hasDraft = s.draftComplex = true;
      if (this.syncDraft(s)) this.emit({ t: 'session', session: s.info });
      this.log({
        kind: 'inject-stuck',
        deliveryId: opts.deliveryId,
        sessionId: s.info.id,
        agent: s.info.agent,
        reason,
        at,
      });
    };

    const delay = opts.delayMs ?? CLAUDE_POST_ENTER_VERIFY_MS;
    s.postEnterTimer = setTimeout(() => {
      s.postEnterTimer = null;
      if (!guardValid()) return;
      if (s.outSeq === 0) return;
      const snapOutSeq = s.outSeq;
      void this.renderLiveScreen(s).then(
        lines => {
          if (!guardValid()) return;
          const now = Date.now();
          if (s.outSeq !== snapOutSeq) {
            if (now - opts.enterSentAt < CLAUDE_POST_ENTER_PASTING_MAX_MS) {
              s.deliveringUntil = Math.max(s.deliveringUntil, now + CLAUDE_PASTE_POLL_MS + DELIVERY_INFLIGHT_MS);
              this.schedulePostEnterVerify(s, { ...opts, delayMs: CLAUDE_PASTE_POLL_MS });
            } else {
              abandonStuck('screen-unstable', now);
            }
            return;
          }
          const screen = inspectDeliveryScreen(s.info.agent, lines);
          if (screen.busy) {
            // Turn is visibly running without a start hook yet: extend deliveringUntil so queued items never interleave
            // or trigger rollback while the active turn is still running, and keep watching within SYSTEM_INJECT_TTL_MS.
            if ((opts.system || opts.hasRollback) && (s.postEnterSystemArmed || s.postEnterOnRollback !== null) && now - opts.enterSentAt < SYSTEM_INJECT_TTL_MS) {
              s.deliveringUntil = Math.max(s.deliveringUntil, now + POST_ENTER_BUSY_POLL_MS + DELIVERY_INFLIGHT_MS);
              this.schedulePostEnterVerify(s, { ...opts, delayMs: POST_ENTER_BUSY_POLL_MS, sawBusy: true });
              return;
            }
            // Past TTL while STILL visibly busy: decrement expired systemInjectedPending WITHOUT invoking onDeliveryFailed
            // on a live running turn; drain()'s screen.busy check continues holding queued items until the turn finishes.
            if (s.postEnterSystemArmed) {
              s.postEnterSystemArmed = false;
              if (s.systemInjectedPending > 0) s.systemInjectedPending--;
              if (s.systemInjectedPending === 0) s.systemInjectedUntil = 0;
            }
            s.postEnterPromptEmpty = false;
            s.postEnterOnRollback = null;
            return;
          }
          if (screen.menu) {
            s.menuBlocked = true;
            s.menuBlockedOutSeq = s.outSeq;
            s.deliveringUntil = 0;
            this.rollbackPostEnterSystem(s);
            this.log({
              kind: 'inject-menu-blocked',
              deliveryId: opts.deliveryId,
              sessionId: s.info.id,
              agent: s.info.agent,
              stage: 'post-enter',
              at: now,
            });
            return;
          }
          if (screen.pasting) {
            if (now - opts.enterSentAt < CLAUDE_POST_ENTER_PASTING_MAX_MS) {
              s.deliveringUntil = Math.max(s.deliveringUntil, now + CLAUDE_PASTE_POLL_MS + DELIVERY_INFLIGHT_MS);
              this.schedulePostEnterVerify(s, { ...opts, delayMs: CLAUDE_PASTE_POLL_MS });
            } else {
              abandonStuck('pasting-timeout', now);
            }
            return;
          }
          if (!deliveryPromptMatches(s.info.agent, screen.promptText, opts.cleanText)) {
            const postEnterBytes = Math.min(s.buf.length, Math.max(0, s.totalOutBytes - opts.preEnterBytes));
            const postEnterRaw = postEnterBytes > 0 ? s.buf.slice(s.buf.length - postEnterBytes) : '';
            const ranWithoutHook =
              opts.sawBusy === true ||
              s.screenResyncSeq !== opts.screenResyncSeq ||
              hasActiveTurnOutput(s.info.agent, postEnterRaw) ||
              (screen.promptRow >= 0 && deliveryEchoedAbovePrompt(lines, screen.promptRow, opts.cleanText));
            if (ranWithoutHook) {
              // Turn already executed and returned to idle without emitting a start hook: roll back unconsumed
              // system markers/obligations so they can never hijack the user's next manual turn, without flagging turnError.
              this.rollbackPostEnterSystem(s);
              this.log({
                kind: 'inject-unacked',
                deliveryId: opts.deliveryId,
                sessionId: s.info.id,
                agent: s.info.agent,
                system: opts.system,
                reason: s.screenResyncSeq !== opts.screenResyncSeq ? 'screen-resynced' : 'missing-start-hook',
                at: now,
              });
              return;
            }
            const trackUnacked = opts.system || opts.hasRollback;
            const confirmedIdleEmptyPrompt =
              trackUnacked &&
              s.hookSeen &&
              screen.promptRow >= 0 &&
              screen.promptText === '';
            if (!confirmedIdleEmptyPrompt) {
              if (trackUnacked && screen.promptRow >= 0 && screen.promptText !== '') {
                // Screen positively shows an unrelated non-empty draft while idle: roll back unconsumed system marker
                // and callbacks so they cannot leak onto the user's next manual turn.
                this.rollbackPostEnterSystem(s);
                this.log({
                  kind: 'inject-unacked',
                  deliveryId: opts.deliveryId,
                  sessionId: s.info.id,
                  agent: s.info.agent,
                  system: opts.system,
                  reason: 'prompt-mismatch',
                  at: now,
                });
                return;
              }
              s.postEnterSystemArmed = false;
              s.postEnterPromptEmpty = false;
              s.postEnterOnRollback = null;
              return;
            }
            s.postEnterPromptEmpty = true;
            const unackedRem = POST_ENTER_UNACKED_MS - Math.max(0, now - opts.enterSentAt);
            if (unackedRem > 0) {
              s.deliveringUntil = Math.max(s.deliveringUntil, now + unackedRem + DELIVERY_INFLIGHT_MS);
              this.schedulePostEnterVerify(s, { ...opts, delayMs: unackedRem });
              return;
            }
            // Empty prompt is ambiguous (swallowed paste/Enter vs fast cleared turn with lost hook): NEVER blindly
            // re-paste a second copy. Roll back markers/obligations/room locks, log telemetry, and surface turnError.
            const allStale = opts.batch.length > 0 && opts.batch.every(b => b.shouldDeliver && !b.shouldDeliver());
            s.deliveringUntil = 0;
            s.postEnterPromptEmpty = false;
            this.rollbackPostEnterSystem(s);
            this.log({
              kind: 'inject-unacked',
              deliveryId: opts.deliveryId,
              sessionId: s.info.id,
              agent: s.info.agent,
              system: opts.system,
              reason: allStale ? 'stale-before-ack' : 'no-turn-hook',
              at: now,
            });
            if (!allStale && !s.info.limit && !s.info.turnError) {
              s.info.turnError = { kind: 'error', message: '自动回传未确认生效，请检查终端或手动触发', at: now };
              this.emit({ t: 'session', session: s.info });
            }
            return;
          }
          const quietRem = Math.max(0, ECHO_QUIET_MS - Math.max(0, now - s.lastOutAt));
          const quietSince = opts.quietSince ?? now;
          if (quietRem > 0 && now - quietSince < CLAUDE_POST_ENTER_QUIET_MAX_MS && now - opts.enterSentAt < CLAUDE_POST_ENTER_PASTING_MAX_MS) {
            const nextDelay = Math.max(ENTER_POLL_MS, quietRem);
            s.deliveringUntil = Math.max(s.deliveringUntil, now + nextDelay + DELIVERY_INFLIGHT_MS);
            this.schedulePostEnterVerify(s, { ...opts, delayMs: nextDelay, quietSince });
            return;
          }
          if (opts.retriesLeft > 0) {
            s.lastDeliveryAt = now;
            s.deliveringUntil = now + DELIVERY_INFLIGHT_MS;
            if (opts.system) {
              if (s.systemInjectedPending === 0) s.systemInjectedPending = 1;
              s.systemInjectedUntil = now + SYSTEM_INJECT_TTL_MS;
              s.postEnterSystemArmed = true;
            }
            const retryPreEnterBytes = s.totalOutBytes;
            const retryScreenResyncSeq = s.screenResyncSeq;
            try {
              s.proc.write('\r');
            } catch (e) {
              console.warn('[inject-retry]', (e as Error).message);
              abandonStuck('retry-write-error', now);
              return;
            }
            this.log({
              kind: 'inject-enter-retry',
              deliveryId: opts.deliveryId,
              sessionId: s.info.id,
              agent: s.info.agent,
              retriesLeft: opts.retriesLeft - 1,
              at: now,
            });
            this.schedulePostEnterVerify(s, {
              ...opts,
              enterSentAt: now,
              preEnterBytes: retryPreEnterBytes,
              screenResyncSeq: retryScreenResyncSeq,
              retriesLeft: opts.retriesLeft - 1,
              delayMs: CLAUDE_POST_ENTER_VERIFY_MS,
              quietSince: undefined,
            });
            return;
          }
          abandonStuck('unsubmitted-after-retry', now);
        },
        err => {
          this.log({
            kind: 'inject-verify-error',
            deliveryId: opts.deliveryId,
            sessionId: s.info.id,
            agent: s.info.agent,
            message: err instanceof Error ? err.message : String(err),
            at: Date.now(),
          });
        },
      );
    }, delay);
    s.postEnterTimer.unref?.();
  }

  private stopEnter(
    s: Live,
    state: 'failed' | 'uncertain',
    reason: 'write-error' | 'interrupted',
    abort?: { stage: 'paste' | 'enter'; reason: string },
  ) {
    const wasInFlight = s.pasteWriter?.source === 'deliver' || s.enterPending || s.enterTimer !== null;
    const enterSystem = s.enterSystem;
    const deliveryId = s.enterDeliveryId;
    if (wasInFlight && abort) {
      this.log({
        kind: 'inject-aborted',
        deliveryId,
        sessionId: s.info.id,
        agent: s.info.agent,
        stage: abort.stage,
        reason: abort.reason,
        system: enterSystem,
        at: Date.now(),
      });
    }
    if (s.pasteWriter?.source === 'deliver') this.cancelPasteWriter(s, false);
    if (s.enterTimer) clearTimeout(s.enterTimer);
    s.enterTimer = null;
    s.enterPending = false;
    s.enterSystem = false;
    s.enterDeliveryId = 0;
    s.enterGen++;
    this.clearPostEnter(s, 'disarm');
    s.deliveringUntil = 0;
    if (s.enterSystemArmed && s.systemInjectedPending > 0) s.systemInjectedPending--;
    s.enterSystemArmed = false;
    const enterRb = s.enterOnRollback;
    s.enterOnRollback = null;
    enterRb?.();
    if (s.enteringInput) {
      s.enteringInput.state = state;
      s.enteringInput.reason = reason;
      s.enteringInput = null;
    }
  }

  // Committed-on-wire delivery: stale items are synchronously pruned right before this call in drain().
  // Once paste bytes start writing into the PTY composer, we do not abort the trailing `\r` on a later child-state
  // change, because leaving pasted text stranded in the TUI composer would set `hasDraft = true` and wedge future sends.
  private deliver(s: Live, now: number) {
    if (this.repoGuard) {
      const access = this.repoGuard.checkRepoAccess(s.cwd, {
        agent: s.info.agent,
        readOnly: s.readOnly,
        cachedLockKey: s.repoLockKey,
      });
      if (!access.allowed) return;
    }
    this.clearPostEnter(s, 'rollback');
    this.abortInteractiveSteps(s, 'aborted');
    const deliveryId = ++this.deliverySeq;
    const item = s.queue.shift()!;
    const batch: QueuedMessage[] = [item];
    const formatBatch = (group: string, texts: readonly string[]): string =>
      group === 'delegation'
        ? formatCoalescedDelegations(texts)
        : texts.map(t => t.trim()).filter(Boolean).join('\n\n---\n\n');
    let text = stripUnsafeControlChars(item.text);
    if (item.system && !item.silent && item.coalesceGroup) {
      let extraPruned = 0;
      while (s.queue.length > 0) {
        const next = s.queue[0];
        if (!next.system || next.silent || next.coalesceGroup !== item.coalesceGroup) break;
        if (next.shouldDeliver && !next.shouldDeliver()) {
          s.queue.shift();
          next.onDeliveryFailed?.();
          extraPruned++;
          continue;
        }
        const candidateText = stripUnsafeControlChars(formatBatch(item.coalesceGroup, [...batch.map(b => b.text), next.text]));
        if (candidateText.length > MAX_COALESCE_CHARS) break;
        s.queue.shift();
        batch.push(next);
        text = candidateText;
      }
      if (extraPruned > 0) {
        this.log({ kind: 'inject-pruned', sessionId: s.info.id, count: extraPruned, at: now });
      }
    }
    const { system, silent } = item;
    const onDelivered = batch.some(b => b.onDelivered)
      ? () => {
          const batchSeq = ++this.deliveryBatchSeq;
          const ctx: DeliveryCallbackContext = { coalesced: batch.length > 1, batchSeq };
          for (const b of batch) b.onDelivered?.(ctx);
        }
      : undefined;
    const onDeliveryFailed = batch.some(b => b.onDeliveryFailed)
      ? () => {
          for (const b of batch) b.onDeliveryFailed?.();
        }
      : undefined;
    const rawSlash = !item.isLaunchPrompt && isSingleLineSlashCommand(text);
    const cleanText = rawSlash ? sanitizePaste(text.trim()) : sanitizePaste(text);
    const cleanChars = cleanText.length;
    const pasteStartAt = now;
    const pasteStartOutSeq = s.outSeq;
    const mayBeAsyncClaudePaste = s.info.agent === 'claude' && !rawSlash && claudeTextTriggersImageProbe(cleanText);
    const pasteCache: ClaudePasteProbeCache = { outSeq: -1, pending: false, wasPending: false };
    // Single-line CLI slash commands must be typed directly rather than wrapped in bracketed paste,
    // otherwise TUI input handlers (Claude Code / Codex / agy) treat them as pasted text instead of commands.
    // agy always supports bracketed paste (DEC 2004); never collapse multiline launch prompts to one line.
    const useBracketed = s.modes.get(2004) === true || (s.info.agent === 'agy' && s.modes.get(2004) !== false);
    const frame = rawSlash
      ? cleanText
      : pasteFrame(text, useBracketed, s.info.agent === 'codex' && process.platform === 'win32' ? CODEX_NEWLINE : '\n');
    const chunks = this.conptyChunks(frame);
    const estChunkMs = chunks.length > 1 ? (chunks.length - 1) * CONPTY_WRITE_GAP_MS + CONPTY_PASTE_END_GAP_MS : 0;
    const initialEst = enterReady({ agent: s.info.agent, chars: cleanChars, injectAt: now, lastOutAt: s.lastOutAt, now });
    s.lastDeliveryAt = now;
    s.deliveringUntil = now + estChunkMs + initialEst.nextDelayMs + DELIVERY_INFLIGHT_MS;
    if (item.isLaunchPrompt) {
      s.initialPromptPending = true;
      // Launch prompt text may mention phrases like "Trust this project"; stop scanning echoed PTY bytes as startup trust prompts.
      s.firstTurnSeen = true;
    }
    if (s.info.agent === 'agy' && !rawSlash) this.beginAgyTurn(s, cleanText, now, undefined, system);
    s.permBlocked = false;
    s.questionWaiting = false;
    this.clearPromptWait(s);
    s.waitSeq++;
    this.syncBlocked(s);
    if (!system && !silent) {
      s.enteringInput = { id: item.id, text, at: now, state: 'sending' };
      s.recentDeliveries.push(s.enteringInput);
    }
    s.enterSystemArmed = false;
    s.enterOnRollback = onDeliveryFailed ?? null;
    const seq = s.inputSeq;
    const myEnterGen = ++s.enterGen;
    s.enterPending = true;
    s.enterSystem = system;
    s.enterDeliveryId = deliveryId;

    const deliveryBlockReason = (): string | null => {
      if (s.removed) return 'removed';
      if (s.info.status === 'exited') return 'exited';
      if (s.inputSeq !== seq) return 'user-input';
      if (s.permBlocked) return 'permission-request';
      if (s.startupBlocked) return 'startup-blocked';
      if (s.questionWaiting) return 'question-waiting';
      return null;
    };

    const abortPendingEnter = (stage: 'paste' | 'enter', abortReason: string, stuckReason?: string) => {
      this.stopEnter(s, 'uncertain', 'interrupted', { stage, reason: abortReason });
      if (!s.removed && s.info.status !== 'exited') {
        s.hasDraft = s.draftComplex = true;
        this.syncDraft(s);
        this.emitQueue(s);
        if (stuckReason) {
          this.log({ kind: 'inject-stuck', deliveryId, sessionId: s.info.id, agent: s.info.agent, reason: stuckReason, at: Date.now() });
        }
      }
    };

    const startEnterWait = (injectAt: number) => {
      if (s.enterGen !== myEnterGen) return;
      const blocked = deliveryBlockReason();
      if (blocked) {
        abortPendingEnter('enter', blocked);
        return;
      }
      const waitNow = Date.now();
      const initial = enterReady({ agent: s.info.agent, chars: cleanChars, injectAt, lastOutAt: s.lastOutAt, now: waitNow });
      s.lastDeliveryAt = waitNow;
      s.deliveringUntil = waitNow + initial.nextDelayMs + DELIVERY_INFLIGHT_MS;

      const submitEnter = () => {
        if (s.enterGen !== myEnterGen) return;
        const submitBlocked = deliveryBlockReason();
        if (submitBlocked) {
          abortPendingEnter('enter', submitBlocked);
          return;
        }
        if (isRealDeepTui(s.info.agent) && s.outSeq > 0) {
          const lines = this.readSyncedScreenLines(s);
          if (lines !== null && inspectDeliveryScreen(s.info.agent, lines).menu) {
            s.menuBlocked = true;
            s.menuBlockedOutSeq = s.outSeq;
            abortPendingEnter('enter', 'menu-open');
            return;
          }
        }
        const submitNow = Date.now();
        s.lastDeliveryAt = submitNow;
        s.deliveringUntil = submitNow + DELIVERY_INFLIGHT_MS;
        // Arm systemInjectedPending only right before writing `\r` so a late hook from a prior turn
        // arriving during chunking or enterReady() can never consume this delivery's system marker.
        if (system) {
          if (s.systemInjectedPending > 0 && submitNow > s.systemInjectedUntil) s.systemInjectedPending = 0;
          s.systemInjectedPending++;
          s.systemInjectedUntil = submitNow + SYSTEM_INJECT_TTL_MS;
          s.enterSystemArmed = true;
        }
        const preEnterBytes = s.totalOutBytes;
        const screenResyncSeq = s.screenResyncSeq;
        try {
          s.proc.write('\r');
        } catch (e) {
          console.warn('[inject]', (e as Error).message);
          this.stopEnter(s, 'failed', 'write-error', { stage: 'enter', reason: 'write-error' });
          s.hasDraft = s.draftComplex = true;
          this.syncDraft(s);
          this.emitQueue(s);
          return;
        }
        s.enterPending = false;
        s.enterSystem = false;
        s.enterDeliveryId = 0;
        s.enterSystemArmed = false;
        s.enterOnRollback = null;
        s.enteringInput = null;
        this.log({
          kind: 'inject-enter',
          deliveryId,
          sessionId: s.info.id,
          agent: s.info.agent,
          system,
          at: submitNow,
        });
        const postGen = s.deliveryGen;
        onDelivered?.();
        if (
          !s.removed &&
          s.deliveryGen === postGen &&
          isRealDeepTui(s.info.agent) &&
          !rawSlash &&
          !cleanText.trimStart().startsWith('!') &&
          (s.info.status === 'needs_you' || s.info.status === 'idle')
        ) {
          s.postEnterSystemArmed = system;
          s.postEnterPromptEmpty = false;
          s.postEnterOnRollback = onDeliveryFailed ?? null;
          this.schedulePostEnterVerify(s, {
            deliveryId,
            deliveryGen: postGen,
            inputSeq: seq,
            cleanText,
            system,
            hasRollback: Boolean(onDeliveryFailed),
            enterSentAt: submitNow,
            preEnterBytes,
            screenResyncSeq,
            retriesLeft: 1,
            batch,
          });
        }
      };

      const submitEnterWithSyncedScreen = () => {
        if (isRealDeepTui(s.info.agent) && s.outSeq > 0 && s.screenTerm && this.readSyncedScreenLines(s) === null) {
          void this.renderLiveScreen(s).then(
            () => submitEnter(),
            () => submitEnter(),
          );
          return;
        }
        submitEnter();
      };

      const scheduleEnter = (delayMs: number) => {
        s.enterTimer = setTimeout(() => {
          s.enterTimer = null;
          if (s.enterGen !== myEnterGen) return;
          const pollBlocked = deliveryBlockReason();
          if (pollBlocked) {
            abortPendingEnter('enter', pollBlocked);
            return;
          }
          const pollNow = Date.now();
          const r = enterReady({
            agent: s.info.agent,
            chars: cleanChars,
            injectAt,
            lastOutAt: s.lastOutAt,
            now: pollNow,
          });
          if (!r.ready) {
            s.deliveringUntil = pollNow + r.nextDelayMs + DELIVERY_INFLIGHT_MS;
            scheduleEnter(r.nextDelayMs);
            return;
          }
          const sawPasting = s.info.agent === 'claude' && s.lastClaudePastingAt >= pasteStartAt;
          if (s.info.agent === 'claude' && (sawPasting || mayBeAsyncClaudePaste)) {
            void this.isClaudePastePending(s, {
              sawPasting,
              mayBeAsync: mayBeAsyncClaudePaste,
              pasteStartAt,
              finalWriteAt: injectAt,
              pasteStartOutSeq,
              cache: pasteCache,
            }).then(
              res => {
                if (s.enterGen !== myEnterGen) return;
                const asyncBlocked = deliveryBlockReason();
                if (asyncBlocked) {
                  abortPendingEnter('enter', asyncBlocked);
                  return;
                }
                if (res.status === 'pending') {
                  const nextNow = Date.now();
                  s.deliveringUntil = nextNow + res.nextDelayMs + DELIVERY_INFLIGHT_MS;
                  scheduleEnter(res.nextDelayMs);
                  return;
                }
                if (res.status === 'timed_out') {
                  abortPendingEnter('enter', 'pasting-timeout', 'pasting-timeout');
                  return;
                }
                submitEnterWithSyncedScreen();
              },
              () => {
                submitEnterWithSyncedScreen();
              },
            );
            return;
          }
          submitEnterWithSyncedScreen();
        }, delayMs);
      };
      scheduleEnter(initial.nextDelayMs);
    };

    const ok = this.writePaced(s, chunks, 'deliver', {
      guard: () => {
        if (s.enterGen !== myEnterGen) return false;
        const chunkBlocked = deliveryBlockReason();
        if (chunkBlocked) {
          this.cancelPasteWriter(s, true);
          abortPendingEnter('paste', chunkBlocked);
          return false;
        }
        return true;
      },
      onChunk: remaining => {
        const t = Date.now();
        const remMs = remaining * CONPTY_WRITE_GAP_MS + CONPTY_PASTE_END_GAP_MS + initialEst.nextDelayMs;
        s.lastDeliveryAt = t;
        s.deliveringUntil = t + remMs + DELIVERY_INFLIGHT_MS;
      },
      onError: (e, partialWritten) => {
        console.warn('[inject]', (e as Error).message);
        this.stopEnter(s, 'failed', 'write-error', { stage: 'paste', reason: 'write-error' });
        if (partialWritten && !s.removed && s.info.status !== 'exited') {
          s.hasDraft = s.draftComplex = true;
          this.syncDraft(s);
        }
        this.emitQueue(s);
      },
      onDone: finalWriteAt => {
        startEnterWait(finalWriteAt);
      },
    });
    if (!ok) return;
    this.emitQueue(s);
    this.log({
      kind: 'inject',
      deliveryId,
      queueItemId: item.id,
      sessionId: s.info.id,
      chars: text.length,
      system,
      ...(chunks.length > 1 ? { chunks: chunks.length } : {}),
      ...(batch.length > 1 ? { coalesced: batch.length } : {}),
      at: now,
    });
  }

  private dropQueue(s: Live) {
    if (s.queue.length) this.log({ kind: 'inject-dropped', sessionId: s.info.id, count: s.queue.length, at: Date.now() });
    const dropped = s.queue.splice(0);
    for (const item of dropped) item.onDeliveryFailed?.();
    s.recentDeliveries = [];
    s.enteringInput = null;
    if (s.info.queued) s.info.queued = 0;
  }

  resize(id: string, cols: number, rows: number) {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited' || !Number.isFinite(cols) || !Number.isFinite(rows)) return;
    cols = clamp(cols, 20, 500);
    rows = clamp(rows, 5, 200);
    try {
      s.proc.resize(cols, rows);
    } catch (e) {
      console.warn('[resize]', (e as Error).message);
      return;
    }
    s.info.cols = cols;
    s.info.rows = rows;
    this.resizeScreenTerm(s, cols, rows);
    this.emit({ t: 'session', session: s.info });
  }

  // Ends the PTY but keeps the session, so it can still be resumed; onExit marks it exited.
  kill(id: string) {
    const s = this.live.get(id);
    if (!s || s.info.status === 'exited') return;
    void this.endProc(s);
  }

  // Kills the PTY, but leaves a young claude running until it is past its fullscreen health check (CLAUDE_HEALTHY_MS).
  // On Windows ConPTY, `node-pty`'s `kill()` uses an async `conpty_console_list_agent` fork and does not wait for the
  // shell process to exit; calling `process.exit(0)` right away then deadlocks inside `conpty.node`'s ThreadSafeFunction
  // finalizer (`th->join()`). Killing the process tree first with `taskkill.exe` and awaiting `onExit` avoids both
  // leaked `CREATE_NO_WINDOW` descendants and the exit deadlock.
  private endProc(s: Live): Promise<void> {
    const kill = (): Promise<void> => {
      if (s.info.exitCode !== null) return Promise.resolve();
      const realWinPty = process.platform === 'win32' && '_agent' in s.proc && Number.isInteger(s.proc.pid) && s.proc.pid > 0;
      if (!realWinPty) {
        try {
          s.proc.kill();
        } catch (e) {
          console.warn('[kill]', (e as Error).message);
        }
        return Promise.resolve();
      }
      return new Promise<void>(resolve => {
        let settled = false;
        let ptyExited = false;
        let treeKilled = false;
        const done = () => {
          if (settled || !ptyExited || !treeKilled) return;
          settled = true;
          clearTimeout(timer);
          const idx = s.exitWaiters.indexOf(onPtyExit);
          if (idx >= 0) s.exitWaiters.splice(idx, 1);
          // Yield one event-loop turn so `conpty.node` finishes `ThreadSafeFunction.Release()` after `onExit`.
          setImmediate(resolve);
        };
        const onPtyExit = () => {
          ptyExited = true;
          done();
        };
        const timer = setTimeout(() => {
          ptyExited = true;
          treeKilled = true;
          done();
        }, 3000);
        timer.unref?.();
        s.exitWaiters.push(onPtyExit);
        // Kill the whole ConPTY process tree BEFORE calling `s.proc.kill()` (`ClosePseudoConsole`),
        // otherwise `ClosePseudoConsole` kills the root shell first and `taskkill /T` misses `CREATE_NO_WINDOW` children.
        execFile('taskkill.exe', ['/PID', String(s.proc.pid), '/T', '/F'], { windowsHide: true, timeout: 2500 }, () => {
          try {
            s.proc.kill();
          } catch (e) {
            console.warn('[kill]', (e as Error).message);
          }
          treeKilled = true;
          done();
        });
      });
    };
    const wait = s.info.agent === 'claude' ? (s.firstOutAt || Date.now()) + CLAUDE_HEALTHY_MS - Date.now() : 0;
    if (wait <= 0) return kill();
    return new Promise(resolve => setTimeout(() => { void kill().then(resolve); }, wait));
  }

  // Kills the PTY and forgets the session (no further broadcasts for it), including its saved output.
  remove(id: string): Promise<void> {
    this.deleteScrollback(id);
    return this.drop(id);
  }

  private drop(id: string): Promise<void> {
    this.dead.delete(id);
    const s = this.live.get(id);
    if (!s) return Promise.resolve();
    this.peerTokens.delete(s.peerToken);
    this.removePeerAuthFile(s.peerAuthFile);
    s.peerAuthFile = undefined;
    s.removed = true;
    s.scrollSaveGen++;
    this.dropQueue(s);
    this.clearEscInterrupt(s);
    this.clearLastPtyInterrupt(s);
    this.clearDraftTimer(s);
    this.abortInteractiveSteps(s, 'exited');
    if (s.pasteWriter?.source === 'deliver' || s.enterPending || s.enterTimer !== null) {
      this.log({
        kind: 'inject-aborted',
        deliveryId: s.enterDeliveryId,
        sessionId: s.info.id,
        agent: s.info.agent,
        stage: s.pasteWriter?.source === 'deliver' ? 'paste' : 'enter',
        reason: 'removed',
        system: s.enterSystem,
        at: Date.now(),
      });
    }
    s.enterSystem = false;
    s.enterDeliveryId = 0;
    this.cancelPasteWriter(s, false);
    const enterRb = s.enterOnRollback;
    s.enterOnRollback = null;
    enterRb?.();
    this.clearPostEnter(s, 'rollback');
    this.disposeScreenTerm(s);
    s.enterPending = false;
    s.enterGen++;
    if (s.quiet) clearTimeout(s.quiet);
    this.stopAgyLaunchGate(s);
    this.clearAgyTurnTimer(s);
    this.clearCodexTurn(s);
    if (s.enterTimer) {
      clearTimeout(s.enterTimer);
      s.enterTimer = null;
    }
    if (s.info.status !== 'exited') {
      const lockKey = s.repoLockKey ?? this.repoGuard?.resolveRepoKey(s.cwd);
      if (lockKey) {
        this.closingSessions.set(id, { sessionId: id, lockKey, agent: s.info.agent, readOnly: s.readOnly });
      }
    }
    this.live.delete(id);
    // Killing an already-exited ConPTY makes node-pty's console-list helper print an AttachConsole stack.
    if (s.info.status === 'exited') return Promise.resolve();
    return this.endProc(s);
  }

  // Resolves once every PTY is killed (young claude sessions take up to CLAUDE_HEALTHY_MS).
  async killAll(): Promise<void> {
    if (this.queueTimer) clearInterval(this.queueTimer);
    this.queueTimer = null;
    if (this.scrollTimer) clearInterval(this.scrollTimer);
    this.scrollTimer = null;
    // Saved before the kill, so the output survives a restart (onExit skips removed sessions).
    for (const s of this.live.values()) if (s.scrollDirty || s.scrollWriting) this.saveScrollback(s);
    await Promise.all([...this.live.keys()].map(id => this.drop(id)));
  }
}
