// Contract shared by server/ and web/. Change it only together with both sides.

export type BuiltinDeepAgent = 'claude' | 'codex' | 'agy' | 'pi' | 'fake';
export type AgentKind = string;
export type PermissionMode = 'full' | 'normal';
export type CliTier = 'deep' | 'generic';

export const DEEP_AGENTS = new Set<string>(['claude', 'codex', 'agy', 'pi', 'fake']);
export const BUILTIN_CLI_IDS = new Set<string>([
  'claude', 'codex', 'agy', 'pi', 'fake',
  'gemini', 'kimi', 'droid', 'qwen', 'opencode', 'copilot', 'cursor-agent', 'aider', 'amp', 'cline', 'goose',
]);
export const RESERVED_CLI_IDS = new Set<string>([
  ...BUILTIN_CLI_IDS,
  'all', 'none', 'default', 'constructor', 'prototype', '__proto__', 'tostring', 'valueof',
]);

export const isDeepAgent = (agent: string): boolean => DEEP_AGENTS.has(agent);

export function isValidCustomCliId(id: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/.test(id) && !RESERVED_CLI_IDS.has(id);
}

export function parseCliArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        cur += raw[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// starting: spawned, no hook yet. idle: the CLI reported SessionStart and sits at an empty prompt (就绪), nothing to look at.
// working: a turn is running.
// needs_you: stopped and waiting for the user (turn finished, permission prompt, Ctrl+C, startup dialog).
// exited: the PTY process is gone.
export type SessionStatus = 'starting' | 'idle' | 'working' | 'needs_you' | 'exited';

export interface Project {
  id: string;
  name: string;
  path: string;
  createdAt: number;
  /** When true, lightweight privacy mode keeps this project's name and path readable; full privacy still masks it. */
  privacyPublic?: boolean;
}

// active: being worked on (or waiting in 需要你). review: a turn finished with a result card, waiting in 待验收.
// approved: the user accepted the result (通过); stays in the list, counted in neither queue.
// archived: the user closed it (×); its session process is ended and it is hidden under 已归档.
// A turn starting in the task's session moves approved / review / archived back to active.
export type TaskPhase = 'active' | 'review' | 'approved' | 'archived';

export interface AgyModelOption {
  slug: string; // '' = follow global ~/.gemini/antigravity-cli/settings.json default
  label: string;
  desc: string;
}

// Curated Antigravity CLI models (Gemini 4 + Orchestrator + 3p Claude pool; gemini-3.8-flash* is intentionally excluded).
export const AGY_MODELS: readonly AgyModelOption[] = [
  { slug: '', label: '跟随全局默认（settings.json）', desc: '沿用 ~/.gemini/antigravity-cli/settings.json 中的默认模型' },
  { slug: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', desc: '旗舰高推理，适合复杂规划、深度评审与疑难定位' },
  { slug: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', desc: '日常编码、多轮联调、特性规划与常规评审主力' },
  { slug: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', desc: '旗舰均衡档位，兼顾质量与速度' },
  { slug: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', desc: '快速问答与轻量检索' },
  { slug: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', desc: '复杂架构设计、隐蔽并发与安全审计' },
  { slug: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)', desc: '单模型均衡深度推理' },
  { slug: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)', desc: 'Carbon 快速档位' },
  { slug: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)', desc: '轻量模型高推理' },
  { slug: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', desc: '固定 SOP 与批量重构高速执行' },
  { slug: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)', desc: '日常维护、脚本与单测高速执行' },
  { slug: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)', desc: '极速轻量执行' },
  { slug: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', desc: '单指令全自动长跑（Neon 规划 + Hydrogen 执行）' },
  { slug: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', desc: '单指令全自动长跑（Carbon 规划 + Hydrogen 执行，不建议多轮对话默认）' },
  { slug: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High) · 3p 池', desc: 'Antigravity 自带 3p 共享池高推理，适合复杂架构与深度评审' },
  { slug: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium) · 3p 池', desc: 'Antigravity 自带 3p 共享池，适合 Claude 视角只读评审与大方案' },
  { slug: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low) · 3p 池', desc: 'Antigravity 自带 3p 共享池轻量 Opus 档位' },
  { slug: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High) · 3p 池', desc: 'Antigravity 自带 3p 共享池高推理 Sonnet 档位' },
  { slug: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium) · 3p 池', desc: 'Antigravity 自带 3p 共享池轻量 Claude 档位' },
  { slug: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low) · 3p 池', desc: 'Antigravity 自带 3p 共享池极速 Sonnet 档位' },
] as const;

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: '无推理 (None)',
  low: '低 (Low)',
  medium: '中 (Medium)',
  high: '高 (High)',
  xhigh: '超高 (XHigh)',
  max: '极限 (Max)',
  ultra: '极深 (Ultra)',
};

export const isValidReasoningEffort = (v: unknown): v is ReasoningEffort | '' =>
  typeof v === 'string' && (v === '' || (REASONING_EFFORTS as readonly string[]).includes(v));

export interface CliModelOption {
  slug: string; // '' = follow CLI default
  label: string;
  desc?: string;
  group?: string;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  effortBakedIn?: boolean; // true for agy tiered slugs whose default effort is encoded in the slug
}

export interface CliModelCatalog {
  agent: AgentKind;
  source: 'live' | 'config' | 'curated';
  sourceNote?: string;
  currentDefaultModel?: string;
  currentDefaultEffort?: ReasoningEffort;
  supportsEffort: boolean;
  supportedEfforts: ReasoningEffort[];
  models: CliModelOption[];
  allowCustomModel: boolean;
  fetchedAt: number;
}

const SAFE_AGY_MODEL_RE = /^(?:gemini-4-[a-z0-9-]+|gemini-pro-orchestrator(?:-[a-z0-9-]+)?|claude-(?:opus|sonnet|haiku)-[a-z0-9.-]+|gpt-[a-z0-9.-]+)$/;

export const isValidAgyModel = (slug: unknown): slug is string => {
  if (typeof slug !== 'string') return false;
  if (slug === '') return true;
  if (/3\.8-flash/i.test(slug)) return false;
  return AGY_MODELS.some(m => m.slug === slug) || SAFE_AGY_MODEL_RE.test(slug);
};

export const isAgyClaudeModel = (slug: string | undefined): boolean =>
  typeof slug === 'string' && /^claude-/i.test(slug.trim());

// Allows provider-prefixed slugs such as `codeplan-fast/gpt-6.2-sol` or `auto/gpt-6-astra` while rejecting path traversal & shell chars.
const SAFE_GENERIC_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:-]*){0,3}$/;

export const isValidModelForAgent = (agent: AgentKind, slug: unknown): slug is string => {
  if (typeof slug !== 'string') return false;
  if (slug === '') return true;
  if (slug.length > 120 || slug.includes('..')) return false;
  if (agent === 'agy') return isValidAgyModel(slug);
  return SAFE_GENERIC_MODEL_RE.test(slug);
};

export interface Task {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  titleAuto: boolean; // true = title was generated and may still be replaced by the first prompt
  color: string; // CSS color, assigned by the server from TASK_COLORS
  agent: AgentKind;
  model?: string; // optional per-task CLI model slug (agy --model, claude --model, codex -m)
  reasoningEffort?: ReasoningEffort; // optional per-task reasoning effort (claude --effort, codex -c model_reasoning_effort, agy --effort)
  permissionMode?: PermissionMode; // effective permission mode of this task's session (inherited by delegated children)
  sessionId: string | null; // current session
  createdAt: number;
  phase: TaskPhase; // missing in state saved before M2: loaded as 'active'
  phaseSince: number; // ms epoch of the last phase change (待验收 sorts by it)
  lastActiveAt?: number; // ms epoch of the latest user-initiated session/turn activity (sidebar sorts by it within a band)
  lastPrompt?: string; // one-line preview of the latest prompt typed into the current session (see promptPreview); shown under the title
  delegation?: TaskDelegation; // set on a task dispatched by another task's `shoal delegate`
  roomId?: string; // set on a task backing a member bot inside a multi-agent ChatRoom (excluded from single-task sidebar & peer API)
  roomRoleId?: string; // BotRole id owned by this room member task
}

// ---- Cross-CLI delegation ----
// A delegated task belongs to the main task that dispatched it, not to that task's session or agent, so switching the
// main task's agent keeps its children. Only one level: a delegated task cannot delegate.
export interface TaskDelegation {
  parentTaskId: string; // the main task (it may have been deleted since)
  brief: string; // one-line preview of the dispatched brief
  round: number; // 1 on dispatch, +1 on every `shoal rework`
  createdAt: number;
  // Written when the delegation is closed. Read only while the task's phase is 'archived'.
  outcome?: 'accepted' | 'canceled';
  settledAt?: number; // ms epoch of the close
  mode?: DelegationMode; // read-only child dispatched with `shoal delegate --review` / `--plan`; missing = executor
}

// review: read-only reviewer returning PASS/FAIL. plan: read-only advisor drafting an independent plan.
export type DelegationMode = 'review' | 'plan';
// Hard cap on rounds of one delegated task (round 1 plus reworks), for every mode. Enforced by `shoal rework`.
export const MAX_DELEGATION_ROUNDS = 4;
export const DELEGATION_MODE_LABEL: Record<DelegationMode, string> = { review: '评审', plan: '方案' };
// One-character form for the narrow sidebar status column.
export const DELEGATION_MODE_SHORT: Record<DelegationMode, string> = { review: '审', plan: '方' };

// working: running its first round. rework: running round 2 or later.
// needs_you: stopped where only the user can continue (permission or startup dialog, Ctrl+C, out of quota).
// review: a round finished and its result is waiting for the main task. failed: its process is gone without a result.
// accepted / canceled: closed, the task is archived.
export type DelegationState = 'working' | 'rework' | 'needs_you' | 'review' | 'failed' | 'accepted' | 'canceled';

export const DELEGATION_LABEL: Record<DelegationState, string> = {
  working: '执行中', rework: '返工中', needs_you: '等你处理', review: '待验收', failed: '已中断', accepted: '已通过', canceled: '已取消',
};

// Derived, never stored: null for a task that was not delegated.
export function delegationState(
  task: Pick<Task, 'phase' | 'phaseSince' | 'delegation'>,
  session: Pick<SessionInfo, 'status' | 'statusSince' | 'blocked' | 'limit'> | undefined,
): DelegationState | null {
  const d = task.delegation;
  if (!d) return null;
  if (task.phase === 'archived') return d.outcome ?? 'canceled';
  if (task.phase === 'review' || task.phase === 'approved') return 'review';
  if (!session || session.status === 'exited') return 'failed';
  if (session.blocked || session.limit) return 'needs_you';
  // A rework note puts the task back to 'active' while its session still shows the previous round's stop until the
  // note is delivered. Only a stop that came after the phase change (Ctrl+C in the child) is the user's to handle.
  if (session.status === 'needs_you' && session.statusSince >= task.phaseSince) return 'needs_you';
  return d.round > 1 ? 'rework' : 'working';
}

export interface AwaitingDelegationInfo {
  open: number; // active delegated children still running or waiting for user unblock (working / rework / needs_you)
  working: number; // working + rework
  needsYou: number; // child stopped on permission / startup / quota / interrupt
  queued: number; // main session queued delivery count while an open delegation exists (transition window before main turns working)
  firstNeedsYouTaskId?: string;
  firstNeedsYouSessionId?: string;
}

// Whether a parent task still owns any non-archived delegated child (used to protect parents from auto/bulk archiving).
export function hasOpenDelegatedChildren(
  taskId: string,
  tasks: readonly Pick<Task, 'phase' | 'delegation'>[],
): boolean {
  return tasks.some((t) => t.delegation?.parentTaskId === taskId && t.phase !== 'archived');
}

// Derived, never stored: non-null when a main task finished its turn (phase === 'review') solely to wait on active
// delegated children (or their just-queued relay back). Terminal child states (review / failed / accepted / canceled)
// never hold the parent in waiting, preventing deadlocks when a child is canceled, fails without relay, or hits hop cap.
export function awaitingDelegation(
  task: Pick<Task, 'id' | 'phase' | 'delegation' | 'roomId' | 'sessionId'>,
  tasks: readonly Pick<Task, 'id' | 'phase' | 'phaseSince' | 'delegation' | 'sessionId'>[],
  sessionsById: ReadonlyMap<string, Pick<SessionInfo, 'status' | 'statusSince' | 'blocked' | 'limit' | 'queued'>>,
): AwaitingDelegationInfo | null {
  if (task.phase !== 'review' || task.delegation || task.roomId) return null;
  let open = 0;
  let working = 0;
  let needsYou = 0;
  let hasOpenChild = false;
  let firstNeedsYouTaskId: string | undefined;
  let firstNeedsYouSessionId: string | undefined;
  for (const child of tasks) {
    if (child.delegation?.parentTaskId !== task.id || child.phase === 'archived') continue;
    hasOpenChild = true;
    const childSess = child.sessionId ? sessionsById.get(child.sessionId) : undefined;
    const st = delegationState(child, childSess);
    if (st === 'working' || st === 'rework') {
      open++;
      working++;
    } else if (st === 'needs_you') {
      open++;
      needsYou++;
      if (!firstNeedsYouTaskId) {
        firstNeedsYouTaskId = child.id;
        firstNeedsYouSessionId = child.sessionId ?? undefined;
      }
    }
  }
  const mainSess = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
  const queued = hasOpenChild && (mainSess?.queued ?? 0) > 0 ? mainSess!.queued! : 0;
  if (open === 0 && queued === 0) return null;
  return {
    open,
    working,
    needsYou,
    queued,
    ...(firstNeedsYouTaskId ? { firstNeedsYouTaskId } : {}),
    ...(firstNeedsYouSessionId ? { firstNeedsYouSessionId } : {}),
  };
}

// Single source of truth for whether a task is genuinely ready for user acceptance (待验收) across desktop, mobile, and
// notifications: excludes delegated tasks, room tasks, and main tasks currently waiting on active delegated children.
export function isActionableReview(
  task: Pick<Task, 'id' | 'phase' | 'delegation' | 'roomId' | 'sessionId'>,
  tasks: readonly Pick<Task, 'id' | 'phase' | 'phaseSince' | 'delegation' | 'sessionId'>[],
  sessionsById: ReadonlyMap<string, Pick<SessionInfo, 'status' | 'statusSince' | 'blocked' | 'limit' | 'queued'>>,
  requireSessionRecord = false,
): boolean {
  if (task.phase !== 'review' || task.delegation || task.roomId) return false;
  if (requireSessionRecord && (!task.sessionId || !sessionsById.has(task.sessionId))) return false;
  return awaitingDelegation(task, tasks, sessionsById) === null;
}

// Title of a delegated task for display: strips legacy '委派：' prefix and leading markdown heading hashes.
export const delegationDisplayTitle = (title: string): string =>
  title.replace(/^委派[：:]\s*/, '').replace(/^#+\s+/, '').trim() || title;

// System-injected XML messages (e.g. Claude Code background-task completion notifications) are never user prompts.
const SYSTEM_PROMPT_TAG = /^\s*<(?:task-notification|system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-caveat)\b/i;

export const isSystemPromptText = (text: string): boolean => SYSTEM_PROMPT_TAG.test(text);

// Strip NUL (\u0000) and unsafe C0/DEL control bytes (preserving \t, \n, \r) so Windows CreateProcessW argv
// and PTY bracketed pastes can never be truncated mid-string by an embedded NUL byte.
const UNSAFE_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export const stripUnsafeControlChars = (text: string): string => text.replace(UNSAFE_CTRL_RE, '');

// Display-time sanitizer for stored prompt previews (drops legacy system XML payloads and leading markdown '# ').
export const cleanPreviewText = (text: string): string => {
  const trimmed = stripUnsafeControlChars(text).trim();
  if (!trimmed || isSystemPromptText(trimmed)) return '';
  return trimmed.replace(/^#+\s+/, '').trim();
};

// Short id the main agent uses in `shoal rework / done / cancel`: '#n' indexes shift when tasks are archived.
export const delegationHandle = (taskId: string): string => taskId.slice(0, 8);

// Git state of a project directory, polled by the server. Derived: never persisted.
// branch: current branch, or the short commit id when detached. dirty: changed + untracked entries.
export interface GitInfo {
  branch: string;
  detached: boolean;
  dirty: number;
  added?: number;
  deleted?: number;
}

// ---- Project Inspector (Changes & Files) ----
export type ChangeStatus = 'M' | 'A' | 'D' | 'R' | 'U' | '?';

export interface ChangedFile {
  path: string; // POSIX path relative to project root
  origPath?: string; // original POSIX path when renamed (status === 'R')
  status: ChangeStatus;
  added: number | null; // null for binary files or when unavailable
  deleted: number | null;
}

export interface ProjectChanges {
  git: GitInfo | null;
  files: ChangedFile[];
  truncated?: boolean; // true when total dirty entries exceeded MAX_CHANGED_FILES
  statsSkipped?: boolean; // true when untracked/added count exceeded MAX_UNTRACKED_LINE_STAT
}

export interface TreeEntry {
  name: string;
  path: string; // POSIX path relative to project root
  kind: 'dir' | 'file';
  ignored?: boolean; // heavy build/dependency dir dimmed by default (e.g. node_modules, dist)
  gitStatus?: ChangeStatus; // dirty marker on file or folder
  size?: number;
}

export interface TreeListing {
  path: string; // '' for project root
  entries: TreeEntry[];
}

export interface FileListResult {
  files: string[]; // POSIX paths relative to project root: tracked plus untracked files that are not gitignored
  truncated: boolean; // hit the 20,000 cap
}

// Gitignored files are searched on the server: folders such as .tmp/ can hold hundreds of thousands of files.
export interface IgnoredFileSearch {
  files: string[]; // best gitignored matches for the query, best first (at most 60)
  indexed: number; // gitignored files searched; dependency stores (node_modules/ etc.), nested repos and worktrees are skipped
  truncated: boolean; // the index stopped at its 500,000-file cap or 15 s budget, so some gitignored files were not searched
  unreadable: number; // ignored folders that could not be read (permission denied, I/O error): their files were not searched
}

// Both sides cut the trimmed Ctrl+P query to this length, so the server's top matches are the ones the client re-ranks.
export const FINDER_QUERY_MAX = 1024;

// Server-side full-text task search (GET /api/tasks/search?q=... & GET /api/mobile/tasks/search?q=...).
// Complements instant client-side matching by searching CLI session transcripts on disk with mtime+size caching.
export interface TaskSearchServerHit {
  taskId: string;
  source: 'transcript' | 'card' | 'prompt';
  snippet: string;
}

export interface TaskSearchIndexState {
  indexed: number;
  total: number;
  indexing: boolean;
}

export interface TaskSearchServerResponse {
  query: string;
  hits: TaskSearchServerHit[];
  scanned: number;
  truncated: boolean;
  indexState?: TaskSearchIndexState;
}

/** Ctrl+P fuzzy score, shared by the client (tracked files) and the server (gitignored index). -1 means no match. */
export function scoreFinderPath(candidate: string, query: string): number {
  if (!query) return 1;
  const lowC = candidate.toLowerCase();
  const lowQ = query.toLowerCase();
  // A pasted full path beats every partial match, and its exact spelling beats a copy differing only in case.
  if (lowC === lowQ) return candidate === query ? 1002 : 1001;
  const base = lowC.slice(lowC.lastIndexOf('/') + 1);
  if (base === lowQ) return 1000;
  if (base.startsWith(lowQ)) return 800 - base.length;
  const baseIdx = base.indexOf(lowQ);
  if (baseIdx !== -1) return 600 - baseIdx * 5 - base.length;
  const fullIdx = lowC.indexOf(lowQ);
  if (fullIdx !== -1) return 400 - fullIdx * 2;
  // Subsequence match
  let qi = 0;
  for (let ci = 0; ci < lowC.length && qi < lowQ.length; ci++) {
    if (lowC[ci] === lowQ[qi]) qi++;
  }
  return qi === lowQ.length ? 100 - lowC.length : -1;
}

export type FileKind = 'text' | 'image' | 'video' | 'audio' | 'pdf' | 'binary' | 'too_large' | 'missing';
export type RawPreviewKind = 'image' | 'video' | 'audio' | 'pdf';

// Files the Inspector renders natively, served by GET /api/projects/:id/raw. Whether a given video or audio codec
// actually plays depends on the WebView, so the player falls back to "open externally" on a decode error.
// Never add .ts / .mts here: those are TypeScript sources, not MPEG transport streams.
const RAW_PREVIEW_TYPES: Record<string, { kind: RawPreviewKind; mime: string }> = {
  png: { kind: 'image', mime: 'image/png' },
  apng: { kind: 'image', mime: 'image/apng' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  gif: { kind: 'image', mime: 'image/gif' },
  webp: { kind: 'image', mime: 'image/webp' },
  avif: { kind: 'image', mime: 'image/avif' },
  bmp: { kind: 'image', mime: 'image/bmp' },
  ico: { kind: 'image', mime: 'image/x-icon' },
  svg: { kind: 'image', mime: 'image/svg+xml' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  m4v: { kind: 'video', mime: 'video/mp4' },
  webm: { kind: 'video', mime: 'video/webm' },
  mov: { kind: 'video', mime: 'video/quicktime' },
  ogv: { kind: 'video', mime: 'video/ogg' },
  mkv: { kind: 'video', mime: 'video/x-matroska' },
  avi: { kind: 'video', mime: 'video/x-msvideo' },
  wmv: { kind: 'video', mime: 'video/x-ms-wmv' },
  flv: { kind: 'video', mime: 'video/x-flv' },
  '3gp': { kind: 'video', mime: 'video/3gpp' },
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  wav: { kind: 'audio', mime: 'audio/wav' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  oga: { kind: 'audio', mime: 'audio/ogg' },
  opus: { kind: 'audio', mime: 'audio/ogg' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  aac: { kind: 'audio', mime: 'audio/aac' },
  flac: { kind: 'audio', mime: 'audio/flac' },
  weba: { kind: 'audio', mime: 'audio/webm' },
  pdf: { kind: 'pdf', mime: 'application/pdf' },
};

export const rawPreviewOf = (filePath: string): { kind: RawPreviewKind; mime: string } | null => {
  const ext = /\.([A-Za-z0-9]+)$/.exec(filePath)?.[1].toLowerCase();
  return ext && Object.hasOwn(RAW_PREVIEW_TYPES, ext) ? RAW_PREVIEW_TYPES[ext] : null;
};

export interface FilePayload {
  path: string;
  kind: FileKind;
  content?: string; // omitted when statOnly=true or non-text
  size: number;
  mtimeMs: number | null;
  mime?: string;
}

export interface DiffPayload {
  path: string;
  status: ChangeStatus | null;
  base: string; // HEAD content ('' for added / untracked)
  head: string; // working tree content ('' for deleted)
  binary: boolean;
  tooLarge: boolean;
  isDirectory?: boolean; // true for submodule gitlinks or untracked nested git directories
  size: number;
  mtimeMs: number | null;
}

export interface WriteFileBody {
  path: string;
  content: string;
  expectedMtimeMs?: number | null;
  force?: boolean;
}

export interface WriteFileResult {
  path: string;
  size: number;
  mtimeMs: number;
}

export type OpenMode = 'default' | 'reveal' | 'editor';

export interface FsCreateBody {
  parentDir: string; // '' for project root
  name: string;
  kind: 'file' | 'dir';
}

export interface FsCreateResult {
  path: string;
  kind: 'file' | 'dir';
}

export interface FsRenameBody {
  path: string;
  newName: string;
}

export interface FsRenameResult {
  oldPath: string;
  newPath: string;
  kind: 'file' | 'dir';
}

export interface FsDeleteBody {
  path: string;
  onlyFile?: boolean;
}

export interface FsDeleteResult {
  path: string;
  kind: 'file' | 'dir';
}

export interface FsPasteBody {
  mode: 'copy' | 'cut';
  targetDir: string; // '' for project root
  sourceProjectId?: string;
  sourcePath?: string;
  externalPaths?: string[];
}

export interface FsPasteResult {
  paths: string[];
  targetDir: string;
  skipped?: boolean;
}

// result: the agent's last reply when a turn ended (Stop hook). feedback: what the user wrote back.
// handoff: card made when switching agent; sessionId is the new session that took over.
// forward: content sent over from another task; sessionId is the session that received it.
export type CardKind = 'result' | 'feedback' | 'handoff' | 'forward';

export interface Card {
  id: string;
  taskId: string;
  sessionId: string; // session the result came from / the feedback was sent to
  kind: CardKind;
  body: string; // plain text, capped at CARD_MAX chars by the server
  createdAt: number;
  meta?: {
    from?: AgentKind;
    to?: AgentKind;
    generated?: boolean;
    sourceTaskId?: string;
    sourceCardId?: string;
    replyBack?: boolean;
    isAutoReply?: boolean;
    peerHop?: number;
    // Set on a forward card written by delegation: a child's round result, blocked notice or failure notice sent to the
    // main task, or the rework note sent to the child.
    delegation?: 'result' | 'rework' | 'blocked' | 'failed';
    // Set on a same-CLI lossless phase relay card or an explicit milestone checkpoint card.
    relay?: boolean;
    checkpoint?: boolean;
  };
}

export const CARD_MAX = 50_000;
export const CARDS_PER_TASK = 20; // older cards of a task are dropped

export interface SessionTurnError {
  kind: 'error' | 'interrupted';
  message: string;
  detail?: string;
  at: number;
}

export interface SessionInfo {
  id: string; // workbench session id (also WORKBENCH_SESSION_ID in the child env)
  taskId: string;
  agent: AgentKind;
  nativeSessionId: string | null; // claude uuid / codex session_id / agy conversationId
  // A prompt was submitted, so the CLI has saved a conversation that `resume` can reopen.
  // Missing on sessions persisted before this field existed: treat as resumable when nativeSessionId is set.
  resumable?: boolean;
  status: SessionStatus;
  statusSince: number; // ms epoch of the last status change
  startedAt: number;
  exitCode: number | null;
  cols: number;
  rows: number;
  queued?: number; // messages waiting to be pasted into this session (see POST /api/tasks/:id/feedback); 0/missing = none
  transcriptPath?: string; // the CLI's own conversation file, from hook payloads
  // True when the session was still running when the previous server exited, until resumed or dismissed.
  interrupted?: boolean;
  // The session ran out of quota (resetsAt: ms epoch or null); cleared when the next turn starts.
  limit?: { message: string; resetsAt: number | null; at: number };
  // The latest turn ended with a runtime/network error or user interruption; cleared when the next turn starts.
  turnError?: SessionTurnError;
  // Set while paused at an interactive CLI permission or startup folder-trust prompt.
  blocked?: 'startup' | 'permission';
  // Live runtime indicator: user typed uncommitted characters at the PTY prompt (never persisted).
  hasTerminalDraft?: boolean;
  // Server inputSeq snapshot tied to hasTerminalDraft so clear/ignore confirmations never race newer typing.
  terminalDraftSeq?: number;
  // Permission mode this session was spawned with ('full' = skip approvals, 'normal' = CLI defaults).
  permissionMode?: PermissionMode;
}

// Subscription quota windows of one agent's account (claude: 5-hour and 7-day, codex: from its rollout's rate_limits,
// agy: Gemini 5-hour and weekly buckets from its statusLine quota). Per agent kind, not per session; the latest
// observation wins. Fed by the 'RateLimits' hook event (see below) and, for codex, read from the transcript on Stop.
// Persisted to <stateDir>/quota.json. Agents without data have no entry.
export interface QuotaWindow {
  label: string; // '5h' / '7d', or generic ('60m', '2d')
  usedPercent: number; // 0-100
  resetsAt: number; // ms epoch; a window whose reset has passed is stale
  windowMinutes?: number; // rolling window duration in minutes for time-pace calculation (300 = 5h, 10080 = 7d)
  pool?: string; // logical model pool id (e.g. 'gemini', '3p', 'claude', 'codex')
  poolLabel?: string; // human-readable pool name (e.g. 'Gemini', 'Claude & GPT 共享')
  primary?: boolean; // primary pool shown in compact pills; omitted counts as true
}
export interface QuotaInfo {
  windows: QuotaWindow[];
  at: number; // ms epoch when observed
  plan?: string; // optional subscription tier/account source (e.g. 'plus', 'pro', 'Google')
  source?: 'statusline' | 'rollout' | 'transcript' | 'log';
}

// Live prompt context window occupancy of one session (cached vs uncached vs remaining), derived from statusLine or transcripts.
// Never persisted to state.json; broadcast incrementally via WS.
export interface SessionContext {
  contextWindowSize: number; // max context tokens (e.g. 200_000 or 1_048_576)
  usedTokens: number; // total prompt tokens in latest turn (cached + uncached)
  cachedTokens: number; // cached prompt tokens
  uncachedTokens: number; // non-cached input tokens
  usedPercent: number; // 0-100
  cacheHitRate: number | null; // 0-1 for the latest turn
  model?: string;
  turns?: number;
  updatedAt: number;
}

export type ActivityPhase = 'thinking' | 'tool' | 'subagent' | 'compacting' | 'error';

export interface ActivityStep {
  at: number; // ms epoch when observed
  kind: 'plan' | 'tool' | 'note' | 'error';
  summary: string; // concise human-readable Chinese / tool summary
  detail?: string; // optional raw tool name or secondary context
  status?: 'running' | 'done' | 'error';
}

// Live white-box execution state for a working session, derived from lifecycle hooks and incremental transcript tailing.
// Never persisted to state.json; cleared when the session stops working or exits.
export interface SessionActivity {
  sessionId: string;
  turnStartedAt: number; // ms epoch when the current working turn began
  lastProgressAt: number; // ms epoch of the latest observable hook / transcript progress (never bumped by PTY redraws)
  phase: ActivityPhase;
  summary: string; // current one-line Chinese status shown in Pane HUD & sidebar TaskRow
  model?: string; // active model reported by hook or transcript
  stepCount: number; // steps observed in the current turn
  thinkingSnippet?: string; // latest short snippet of planner progress/thinking
  recentSteps: ActivityStep[]; // newest last, capped by server
  filesRead: string[]; // recent distinct file paths read in this turn
  filesWritten: string[]; // recent distinct file paths written/edited in this turn
  consecutiveErrors?: number; // consecutive call_id-paired tool errors in the current turn (Phase 3 watchdog)
  lastErrorTool?: string; // tool name of the latest consecutive error
  lastErrorSummary?: string; // concise summary of the latest consecutive error
}

export interface CliToolPreference {
  enabled?: boolean;
  permissionMode?: PermissionMode;
}

export interface CustomCliConfig {
  id: string; // lowercase slug (/^[a-z][a-z0-9_-]{0,31}$/), cannot collide with built-in ids
  label: string;
  command: string; // executable name on PATH or absolute file path
  normalArgs?: string[];
  fullAccessArgs?: string[];
  promptArg?: 'positional' | 'none';
}

export interface CliToolInfo {
  id: string;
  label: string;
  tier: CliTier;
  source: 'builtin' | 'custom';
  installed: boolean;
  usable: boolean;
  unusableReason?: string;
  path: string | null;
  version?: string | null;
  command: string;
  enabled: boolean;
  permissionMode: PermissionMode;
  fullAccessArgs: string[];
  normalArgs: string[];
  supportsFullAccessFlag: boolean;
  fullAccessNote?: string;
  capabilities: string[];
  limitations?: string;
  promptArg: 'positional' | 'none';
  quotaAgent?: 'codex'; // vendor family for icon/badge/accent when a custom CLI is recognized as Codex
  quotaKey?: AgentKind; // authoritative quota bucket key in Snapshot.quota ('codex' when sharing default CODEX_HOME, or tool.id for an isolated CODEX_HOME); never contains local paths
}

export interface CliScanResult {
  agents: AgentKind[];
  cliTools: CliToolInfo[];
  scannedAt: number;
}

export type WindowCloseAction = 'tray' | 'quit';

// Workbench-wide settings, stored in the state file.
export interface Settings {
  aiTitles: boolean; // replace a task's first-line title with one written by a short headless call of its agent
  // Desktop window close-button behavior: 'tray' hides to system tray (default), 'quit' exits the workbench.
  closeAction?: WindowCloseAction;
  agyModel?: string; // default model slug passed to new Antigravity tasks ('' or undefined = follow global settings.json)
  // Tell Claude Code, Codex and Antigravity sessions at launch how to delegate work to another CLI with `shoal` (see
  // DELEGATION_INSTRUCTIONS). Off: `shoal` still works, but an agent only uses it when the user asks. Missing = on.
  autoDelegate?: boolean;
  // Inject a concise visual formatting & chart guide (Mermaid / ECharts / GitHub Alerts / KaTeX) into new sessions
  // so CLI agents proactively use charts and callouts where helpful. Missing = on.
  richOutputHints?: boolean;
  // Show the personal Butler ("管家") tab in top navigation.
  // undefined = auto (hidden when no cockpit.json exists; shown automatically when cockpit.json is configured).
  // true = always show (even without cockpit.json); false = hide tab on desktop & full-mode mobile.
  showCockpit?: boolean;
  // Which kind of work goes to which CLI and when to ask the other two for a joint review; appended to the standing
  // delegation instructions. undefined = the built-in DEFAULT_DELEGATION_RULES, '' = inject no rules.
  delegationRules?: string;
  // Per-CLI enablement and permission mode preferences (keyed by CLI id). Default permissionMode = 'full'.
  cliPrefs?: Record<string, CliToolPreference>;
  // User-defined custom CLIs added manually from Settings.
  customClis?: CustomCliConfig[];
}
export const DELEGATION_RULES_MAX = 4000;
// Built-in division of labor, from each vendor's own docs plus hands-on experience (Nov 2026; sources in
// docs/collab-spec.md §4.5). Names capabilities, not model versions, so it ages slowly; users replace it in Settings.
export const DEFAULT_DELEGATION_RULES = [
  '三个模型家族（Claude、OpenAI/Codex、Gemini）各用各的订阅额度，按长处分工、独立把关。本会话是主会话：负责拆解、派发、独立核实与转述，不原样转贴长报告。',
  '',
  '### 能力与额度池',
  '- Claude（Claude Code 独立池 / Antigravity `3p` 共享池）：长于拆解设计、多步重构、前端视觉动效、代码评审与写作；弱项：易改不全或未验先报、不能生图、安全类易拦。',
  '- Codex（OpenAI 独立池）：最严谨，长于接口已定的后端/算法/迁移/批量改造、排障与代码评审；弱项：照字面执行、少反问、汇报密、审美弱、普通权限沙箱无网络。',
  '- Antigravity（`Gemini` 主池 + `3p` Claude/GPT 池）：Gemini 长于独立方案、多模态、全库通读与交互文案，但最易编造行号和结论须核实；同时自带 `3p` 池可直接跑 Claude 只读评审。',
  '',
  '### 委派门槛与验收',
  '- 按「模型家族」计数：同次多方评审每家族至多一方；允许同宿主异模型家族（如 agy-Gemini 派 agy-Claude）。',
  '- 免委派：几十行内非核心修改、修评审意见、高频微调自己做。执行派发：成块后端/批量改造优先 Codex；重度重构与前端视觉优先 Claude Code；排障两轮未果换家族。',
  '- 验收铁律：执行交回必审 diff 并自跑检查，同批文件不同时派双写者，提交/推送/发版留主会话。只读子任务交回后核对未误改工作区（主会话并发有改动时按非主会话文件范围核查）。',
  '',
  '### Claude 评审优先走 Antigravity `3p` 额度',
  '- 只读类（Claude 视角评审、`--plan` 大方案、文案顾问）优先用 agy `3p` 池 Claude（`shoal delegate agy --model <claude-slug> --review` / `--plan`，动态查 `agy models`），把 Claude Code 独立周额度留给重度编码重构。',
  '- 降级条件：派前先跑 `shoal quota --json` 查 `agy` `3p` 池（忽略已过重置点窗口）；仅当新鲜窗口 5h ≥ 90% 或 7d ≥ 95%、无可用 Claude 模型或实测限流失败时，改派 `shoal delegate claude`。汇报须注明 agy-Claude 或降级 Claude Code。',
  '- 严禁静默换源：agy 3p 不足时严禁悄悄切回 Gemini 冒充 Claude；两者皆不可用则如实降为两方并汇报。',
  '',
  '### 路由矩阵（按主会话当前家族）',
  '| 主会话家族 | 单人评审 | 三方评审（3 家族独立上下文） | 大方案（`--plan`） | 文案/交互顾问 |',
  '|---|---|---|---|---|',
  '| Claude | Codex | 主会话 Claude + Codex + agy/Gemini（禁切 Claude） | agy/Gemini | agy/Gemini |',
  '| OpenAI (Codex) | agy/Claude | 主会话 OpenAI + agy/Gemini + agy/Claude（两独立会话） | agy/Gemini | agy/Gemini（中文精修用 agy/Claude） |',
  '| Gemini (agy) | 代码用 Codex；点名用 agy/Claude | 主会话 Gemini + Codex + agy/Claude | agy/Claude | agy/Claude |',
  '- 表中 agy/Claude 均遵循「优先 agy 3p，不足降级 Claude Code」；用户点名 Claude Code 时按指定执行。若 agy 主会话已切 Claude，按第一行补齐 Codex + 独立 Gemini。大方案 brief 只给原话与事实，不附草稿。',
  '',
  '### 评审触发、裁决与轮次',
  '- 主动评审：动手前涉跨模块/迁移/安全/计费/权限/公开接口；交付前超约 300 行/跨多模块/难回滚；用户说「评审一下/三方评审」。高风险或点名做三方，其余中等改动请一位。',
  '- 裁决：仅后果严重且说得出触发路径（算错钱、丢数据、越权泄露、发错消息、发布事故、不达验收）才为 BLOCKING；同类缺陷同步写成类型检查或守卫测试。',
  '- 轮次：不设上限。改了 BLOCKING 必须送复核，直到没有 BLOCKING 或新一轮没有新信息；每轮要带新改动、新证据或更具体的问题。同一条连续两轮未关闭，先请评审者写清触发路径和期望结果再改；双方补过证据仍谈不拢的分歧才交用户拍板。单个评审会话满 4 轮就新开一个并附历史结论，第 5 轮时向用户简报一次，不停下等。',
  '- 格式：公开发布以最终待发文本 PASS 为准，brief 指定格式（如 `VERDICT: PASS/FAIL`）优先。',
  '- 三方步骤：写项目内自包含 brief → 并行派另两家族 → 等待期间主会话先独立写结论防被带偏 → 收齐逐条裁决、`shoal done` 关闭并汇总各方结论、分歧与取舍。',
].join('\n');
export const DEFAULT_SETTINGS: Settings = { aiTitles: false, closeAction: 'tray', autoDelegate: true, richOutputHints: true };

export interface AgyOptimizeStatus {
  optimized: boolean;
  cliSettings: {
    optimized: boolean;
    path: string;
    verbosity?: string;
    colorScheme?: string;
  };
  outputRule: {
    optimized: boolean;
    source: 'rule_file' | 'gemini_md' | 'none';
    path: string;
  };
  fastToolsMcp: {
    optimized: boolean;
    path: string;
    scriptPath?: string;
  };
  appliedChanges?: string[];
  backupsCreated?: string[];
}

export interface PiOptimizeStatus {
  optimized: boolean;
  cliSettings: {
    optimized: boolean;
    path: string;
    cacheWarming?: string;
    compactionEnabled?: boolean;
    retryEnabled?: boolean;
    quietStartup?: boolean;
  };
  outputRule: {
    optimized: boolean;
    source: 'append_system' | 'agents_md' | 'none';
    path: string;
  };
  appliedChanges?: string[];
  backupsCreated?: string[];
}

export interface Snapshot {
  projects: Project[];
  tasks: Task[];
  sessions: SessionInfo[];
  cards: Card[];
  roles?: BotRole[];
  rooms?: ChatRoom[];
  agents: AgentKind[]; // enabled & usable agents that can be launched on this machine
  cliTools?: CliToolInfo[]; // full catalog + detected/custom CLIs for labels, badges & Settings
  settings: Settings;
  git: Record<string, GitInfo | null>; // by project id; null = not a git repo. Derived, not stored in state.json
  quota: Partial<Record<AgentKind, QuotaInfo>>; // from <stateDir>/quota.json
  telemetry?: TelemetrySummary; // derived live token / cache / speed telemetry from usage.ts
  context?: Record<string, SessionContext>; // by sessionId: live prompt context occupancy
  activity?: Record<string, SessionActivity>; // by sessionId for currently working sessions
  cockpit?: CockpitSnapshot; // optional personal command center snapshot (derived from <stateDir>/cockpit.json)
}

// ---- Multi-Agent Shared Group Chat Hall (Roles + Rooms) ----

export interface BotRole {
  id: string; // stable slug (e.g. 'ideator', 'frontend', 'backend', 'reviewer')
  name: string; // display name used for @mention matching (unique)
  avatar: string; // preset avatar badge key or emoji
  color: string; // hex color for lanyard & message badge
  description: string; // short summary on role card & @autocomplete
  systemPrompt: string; // role persona & standing constraints
  agent: AgentKind; // bound CLI ('claude' | 'codex' | 'agy' | 'fake' | ...)
  model?: string; // optional per-role CLI model slug
  reasoningEffort?: ReasoningEffort; // optional per-role reasoning effort override
  readOnly: boolean; // true = read-only advisor/reviewer; false = write-capable executor
  permissionMode?: PermissionMode;
  builtin?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RoomGuardConfig {
  allowAgentHandoff: boolean; // default false: bots cannot auto-trigger each other unless explicitly enabled
  maxChainHops: number; // default 2, hard cap 4
  maxTurnsPerTrigger: number; // default 4, hard cap 8
  cooldownMs: number; // default 3000ms for non-human triggers to same role
  autoCompactThresholdPct: number; // default 75% context warning threshold
}

export const DEFAULT_ROOM_GUARD: RoomGuardConfig = {
  allowAgentHandoff: false,
  maxChainHops: 2,
  maxTurnsPerTrigger: 4,
  cooldownMs: 3000,
  autoCompactThresholdPct: 75,
};

export type RoomMemberStatus = 'idle' | 'queued' | 'working' | 'needs_you' | 'error' | 'exited';

export interface RoomMemberState {
  roleId: string;
  taskId: string | null;
  sessionId: string | null;
  retiredTaskIds?: string[]; // preserved old task ids after lossless handoff resets (keeps usage history queryable)
  launchFingerprint?: string; // captures active session's agent/model/effort/readOnly/permission/prompt signature to prevent config drift reuse
  lastDeliveredSeq: number; // highest contiguous room message seq confirmed delivered to this bot's live session
  contextResetAtSeq: number; // seq baseline after last lossless handoff reset
  turnCount: number;
  status: RoomMemberStatus;
  queueDepth?: number;
  queueReason?: 'write_lock' | 'busy' | 'cooldown';
  lastError?: string;
}

export interface RoomCheckpoint {
  id: string;
  upToSeq: number; // covers messages 1..upToSeq
  summary: string;
  sourceMessagesCount: number;
  originalTokens: number;
  summaryTokens: number;
  createdAt: number;
  createdBy: 'manual' | 'auto';
  mode: 'deterministic' | 'ai';
}

export interface RoomStepSummary {
  toolCount: number;
  errorCount: number;
  durationMs: number;
  blocks: StreamBlock[]; // current-turn execution blocks captured on turn end
}

export interface RoomSuggestedHandoff {
  roleId: string;
  roleName: string;
  reason?: string;
  blockedReason?: string;
}

export interface RoomMessageRoleSnapshot {
  agent: AgentKind;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  readOnly: boolean;
}

export interface RoomMessage {
  id: string;
  roomId: string;
  seq: number;
  senderKind: 'human' | 'bot' | 'system';
  roleId?: string;
  senderName: string;
  roleSnapshot?: RoomMessageRoleSnapshot; // role config at the time this bot message was produced
  content: string; // full, never truncated
  attachments?: string[];
  mentions: string[]; // resolved target roleIds in order
  triggerId: string;
  hop: number;
  taskId?: string;
  sessionId?: string;
  stepSummary?: RoomStepSummary;
  readOnlyViolation?: string[]; // files changed when a readOnly bot ran alone
  suggestedHandoffs?: RoomSuggestedHandoff[]; // manual 1-click triggers when auto-handoff is off or blocked
  handoffBlockedReason?: string;
  createdAt: number;
}

export interface RoomWriteLockInfo {
  roleId: string;
  roomId: string;
  roomTitle?: string;
  sessionId?: string | null;
  startedAt: number;
  stalled?: boolean; // true if holder is in needs_you, blocked, limited, or wedged by terminal draft
}

export interface ChatRoom {
  id: string;
  projectId: string;
  title: string;
  members: Record<string, RoomMemberState>; // ordered keys define room roster
  guard: RoomGuardConfig;
  lastSeq: number;
  latestCheckpointUpToSeq?: number;
  paused: boolean;
  writeLock?: RoomWriteLockInfo | null; // derived live lock on this room's repo (not persisted)
  externalWriteWarning?: string | null; // derived warning when a non-room Workbench task is actively writing same repo
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
}

export type ContextHealthLevel = 'healthy' | 'warn' | 'critical';

export interface RoomMemberDiagnostic {
  roleId: string;
  roleName: string;
  agent: AgentKind;
  model?: string;
  readOnly: boolean;
  strictReadOnly: boolean; // false for agy (no OS sandbox flag, participates in repo write lock)
  supportsCompact?: boolean; // true when CLI supports native /compact slash command
  taskId: string | null;
  sessionId: string | null;
  retiredTaskIds: string[];
  status: RoomMemberStatus;
  lastDeliveredSeq: number;
  pendingDeltaCount: number;
  context: SessionContext | null;
  quota: QuotaInfo | null;
  anomalies: TaskUsageAnomaly[];
  totalTokens: number;
  peakContextTokens: number;
  health: ContextHealthLevel;
  recommendations: string[];
}

export interface RoomDiagnostics {
  roomId: string;
  generatedAt: number;
  lastSeq: number;
  uncompactedCount: number;
  uncompactedTokens: number;
  totalMessagesCount: number;
  latestCheckpoint: RoomCheckpoint | null;
  recommendRoomCompact: boolean;
  roomHealth: ContextHealthLevel;
  writeLock: RoomWriteLockInfo | null;
  externalWriteWarning: string | null;
  members: RoomMemberDiagnostic[];
}

export interface CreateRoleBody {
  name: string;
  avatar?: string;
  color?: string;
  description?: string;
  systemPrompt: string;
  agent: AgentKind;
  model?: string;
  reasoningEffort?: ReasoningEffort | '';
  readOnly?: boolean;
  permissionMode?: PermissionMode;
}

export interface UpdateRoleBody extends Partial<CreateRoleBody> {}

export interface CreateRoomBody {
  projectId: string;
  title?: string;
  roleIds: string[];
  guard?: Partial<RoomGuardConfig>;
}

export interface UpdateRoomBody {
  title?: string;
  roleIds?: string[];
  guard?: Partial<RoomGuardConfig>;
  archived?: boolean;
}

export interface SendRoomMessageBody {
  content: string;
  attachments?: string[];
  localFiles?: string[];
  explicitRoleIds?: string[]; // optional explicit targets (e.g. @全体只读 or UI chips)
}

export interface TriggerRoomRoleBody {
  roleId: string;
  note?: string;
  sourceMessageId?: string;
}

export interface CompactRoomBody {
  keepRecent?: number;
  useAi?: boolean;
}

// Nine muted colors that stay distinguishable on a dark background.
export const TASK_COLORS = [
  '#8baeda', '#d6998f', '#74bbac', '#c69ac2', '#92b78a',
  '#aea2d6', '#6fb8c5', '#d397a9', '#adaf78',
] as const;

// ---- REST (JSON bodies; same-origin only) ----
// GET    /api/state                      -> Snapshot
// POST   /api/projects  CreateProjectBody -> Project            (400 { error } if path is not an existing directory)
// PATCH  /api/projects/:id UpdateProjectBody -> Project         (400 { error } if invalid/empty, 404 if unknown)
// POST   /api/tasks     CreateTaskBody    -> { task, session }  (spawns the PTY in the project path)
// PATCH  /api/tasks/:id  RenameTaskBody  -> Task              (400 { error } if empty / over 80 chars, 404 if unknown; sets titleAuto=false)
// POST   /api/tasks/:id/resume ResumeTaskBody -> ResumeResult (new session for the task; reopens the last conversation, or starts a
//                                                new one when fresh; 404 unknown task, 409 if the current session still runs,
//                                                409 { code: 'no-conversation' } if there is nothing to reopen and not fresh;
//                                                nothing changes in that case)
// POST   /api/tasks/:id/approve          -> Task              (通过: phase -> approved; 404 unknown task)
// POST   /api/tasks/:id/archive          -> Task              (×: ends the session process if live, keeping the session so it can be
//                                                resumed later; phase -> archived; 404 unknown task)
// POST   /api/tasks/:id/unarchive        -> Task              (phase -> active; 404 unknown task)
// POST   /api/tasks/:id/feedback FeedbackBody -> FeedbackResult (saves a feedback card, phase -> active, then
//          mode 'new':  replaces the current session (killed if live) with a new one whose initial prompt is
//                       feedbackPrompt(task, last result card, text);
//          mode 'same': pastes the text into the current session, queued until it is idle; an exited session is
//                       resumed first (400 if it has no conversation to reopen). 400 on empty text, 404 unknown task)
// POST   /api/tasks/:id/switch SwitchAgentBody -> SwitchResult (builds a handoff card, then replaces the current session with a new
//          one on the target agent; 400 agent unavailable, 404 unknown task, 409 already switching)
// POST   /api/cards/:id/forward ForwardBody -> ForwardResult (sends the card to another task, queued like feedback 'same', or to a new task;
//          400 empty card / same task / target has no conversation to reopen, 404 unknown card or target)
// DELETE /api/tasks/:id                   -> { ok: true }       (kills the session if live, removes the task, its sessions and cards)
// GET    /api/tasks/search?q=text         -> TaskSearchServerResponse (async transcript/full-text search across non-room tasks; mobile uses /api/mobile/tasks/search with path scrubbing)
// DELETE /api/projects/:id                -> { ok: true }       (removes the project and all its tasks, archived ones included, with their
//                                                sessions and cards; live sessions are killed. Disk dir, CLI transcripts and usage.json stay; 404 unknown)
// GET    /api/dirs?path=<abs>|?drives=1   -> DirListing       (subdirectories only; no params = start dir; 400 { error } if missing/unreadable)
// GET    /api/usage?from=<ms>&to=<ms>     -> UsageReport      (token usage of workbench sessions in [from, to), hour precision;
//                                                missing from/to = unbounded; rescans the CLI transcripts first)
// GET    /api/usage/tasks/:id[?from=&to=] -> TaskUsageDetail  (step-by-step token breakdown, prompts, tools & anomalies of one task)
// GET    /api/usage/tasks/:id/content?ref= -> TaskUsageContentResponse (lazy full text for a truncated block in TaskUsageDetail)
// POST   /api/attachments  Content-Type image/png|jpeg|gif|webp, raw body -> { path }  (saves to <stateDir>/attachments, path is absolute;
//                                                415 other types, 413 over 20 MB, 400 empty body)
// POST   /api/attachments/file  desktop-only common file upload (x-file-name header, raw body up to 100 MB) -> { path, name, originalName, size }
// POST   /api/clipboard/image   desktop-only clipboard bitmap fallback -> { path, name } | { path: null, name: null }
// POST   /api/open  { target } -> { action, path }  (a terminal link: file: URI or X:\ path, optional #L12 / :12:3 suffix; opens it in VS Code,
//                                                Explorer or the default viewer, never executes it; 400 UNC / remote host / relative / other
//                                                scheme, 404 missing file)
// GET    /api/projects/:id/changes       -> ProjectChanges   (git branch + uncommitted files with +/- line counts)
// GET    /api/projects/:id/diff?path=p   -> DiffPayload      (HEAD vs working tree text for one file; >2MB or binary flagged)
// GET    /api/projects/:id/tree?path=dir -> TreeListing      (single-level lazy directory listing with git dirty badges)
// GET    /api/projects/:id/files         -> FileListResult   (relative file paths for Ctrl+P quick search, gitignored files excluded, capped at 20,000)
// GET    /api/projects/:id/ignored-files?q=text -> IgnoredFileSearch (Ctrl+P matches among gitignored files, from a per-project index rebuilt when /files is fetched)
// GET    /api/projects/:id/file?path=p[&stat=1] -> FilePayload (text content or metadata; stat=1 omits content for fast mtime check)
// GET    /api/projects/:id/raw?path=p    -> binary stream    (rawPreviewOf types only, single-range Range support, strict CSP: default-src 'none')
// PUT    /api/projects/:id/file WriteFileBody -> WriteFileResult (saves UTF-8 text; 409 { code: 'conflict', mtimeMs } on mtime mismatch)
// POST   /api/projects/:id/discard { path } -> { ok: true }  (restores tracked file to HEAD or deletes untracked file)
// GET    /api/agy/optimize               -> AgyOptimizeStatus (read-only status of Antigravity CLI output & fast-tools optimization)
// POST   /api/agy/optimize               -> AgyOptimizeStatus (backs up existing configs to *.shoal.bak and applies non-destructive optimization; 400 on corrupt JSON)
// POST   /hook  Authorization: Bearer <token>  HookBody -> 204  (called by hooks/notify.mjs, and by hooks/statusline.mjs with the
//                                                synthetic event 'RateLimits', payload { rate_limits } in claude's status line format
//                                                ({ five_hour?, seven_day? }, each { used_percentage: 0-100, resets_at: unix seconds })
//                                                or { quota } in agy's status line format ({ 'gemini-5h'?, 'gemini-weekly'?, ... },
//                                                each { remaining_fraction?: 0-1, reset_time?: ISO string, reset_in_seconds?: number }).
//                                                It updates the quota only: no effect on session status, log-based features or titles)

// Token counts in one shape for all CLIs. input excludes cache reads/writes; output includes reasoning (reasoning is a subset).
// unallocated holds coarse historical tokens whose input/output/cache breakdown is unavailable (e.g. Claude stats-cache partial backfill).
export interface UsageCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  requests: number; // model responses that reported usage
  unallocated?: number;
}

export const usageTotal = (c: UsageCounts) =>
  c.input + c.output + c.cacheRead + c.cacheWrite + (c.unallocated ?? 0);
export const usageCacheHitRate = (c: UsageCounts): number | null => {
  const inputSide = c.input + c.cacheRead + c.cacheWrite;
  return inputSide > 0 ? c.cacheRead / inputSide : null;
};

export type UsageScope = 'shoal' | 'all';
export type UsageCompleteness = 'exact' | 'partial';

// Live per-task / today telemetry derived from CLI transcripts.
export interface TaskMetrics extends UsageCounts {
  tps: number | null; // recent output generation speed (tokens/s)
  updatedAt: number; // ms epoch of last recorded model response
}

export interface TelemetrySummary {
  byTask: Record<string, TaskMetrics>;
  today: UsageCounts & { tps: number | null; updatedAt: number };
}

export interface UsageRow extends UsageCounts {
  key: string; // vendor / model / agent / task id / project id / account; '' = unknown
  label: string;
  vendor?: string; // byModel
  agents?: AgentKind[]; // byTask, byProject, byAccount
  project?: string; // byTask: project name
  projectId?: string; // byTask: project id (for per-project privacy lookup)
  deleted?: boolean; // byTask, byProject: no longer in the workbench
  private?: boolean; // external or private project marker for privacy redaction
  costUsd?: number | null; // API-equivalent estimate (null if model unpriced)
  pricedTokens?: number;
  unpricedTokens?: number;
  sessions?: number;
  activeDays?: number;
  completeness?: UsageCompleteness;
  sourceKind?: 'shoal' | 'external' | 'mixed';
}

export interface UsageDailyPoint extends UsageCounts {
  day: string; // YYYY-MM-DD in requested IANA timezone
  t: number; // start-of-day ms epoch in requested timezone
  sessions: number;
  costUsd: number | null;
  pricedTokens: number;
  completeness: UsageCompleteness;
}

export interface UsageFilterOption {
  key: string;
  label: string;
  private?: boolean;
}

export interface UsageUnverifiedForkEntry {
  threadId: string;
  account: string;
  createdAt: number;
  tokensUsed: number;
  source: string;
  title: string;
}

export interface UsageIndexingStatus {
  ready: boolean;
  scanning: boolean;
  scannedFiles: number;
  totalFiles: number;
  lastFullScanAt: number | null;
  indexVersion: number;
  shoalGen: number;
  syncedShoalGen: number;
  unverifiedForkCount: number;
  unverifiedForkTokens: number;
  unverifiedForks?: UsageUnverifiedForkEntry[];
  partialDaysCount: number;
  sourcesDetected: string[];
  error?: string;
}

export interface UsageSummaryMeta {
  sessions: number;
  activeDays: number;
  costUsd: number | null;
  pricedTokens: number;
  unpricedTokens: number;
  costCoverageRatio: number | null;
  pricingVersion: string;
  approximateBoundary?: boolean;
  unverifiedForkCount?: number;
  unverifiedForkTokens?: number;
  partialTokens?: number;
  shoalBackfillTokens?: number;
}

export interface UsageReport {
  from: number | null;
  to: number | null;
  since: number | null; // earliest recorded hour/event
  scannedAt: number;
  total: UsageCounts;
  byVendor: UsageRow[]; // sorted by total, descending
  byModel: UsageRow[];
  byAgent: UsageRow[];
  byTask: UsageRow[];
  byProject: UsageRow[];
  hours: ({ t: number; costUsd?: number | null } & UsageCounts)[]; // hour start (ms epoch) ascending, only hours with usage
  scope?: UsageScope;
  tz?: string;
  summary?: UsageSummaryMeta;
  byAccount?: UsageRow[];
  daily?: UsageDailyPoint[];
  filters?: {
    agents: UsageFilterOption[];
    projects: UsageFilterOption[];
    accounts: UsageFilterOption[];
  };
  indexing?: UsageIndexingStatus;
}

export interface UsageHeatmapDay {
  day: string; // YYYY-MM-DD
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  unallocated: number;
  requests: number;
  sessions: number;
  costUsd: number | null;
  completeness: UsageCompleteness;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface UsageHeatmapResponse {
  tz: string;
  scope: UsageScope;
  fromDay: string;
  toDay: string;
  totalDays: number;
  activeDays: number;
  totalTokens: number;
  maxDayTokens: number;
  indexVersion: number;
  days: UsageHeatmapDay[];
}

export interface UsageDaySessionRow extends UsageCounts {
  sessionId: string;
  taskId?: string;
  agent: AgentKind;
  account: string;
  projectKey: string;
  projectLabel: string;
  projectPrivate: boolean;
  title: string;
  models: string[];
  firstAt: number;
  lastAt: number;
  source: 'shoal' | 'shoal_backfill' | 'external' | 'partial';
  completeness: UsageCompleteness;
  costUsd: number | null;
}

export interface UsageDayResponse {
  day: string;
  tz: string;
  scope: UsageScope;
  total: UsageCounts;
  costUsd: number | null;
  pricedTokens: number;
  sessionCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  hours: Array<{ t: number; hour: number; costUsd: number | null } & UsageCounts>;
  sessions: UsageDaySessionRow[];
}

// ---- Per-task token audit, flow timeline & anomaly diagnosis ----
export type TokenEstimateAccuracy = 'exact' | 'estimated' | 'inferred';

export type TaskUsageBlockKind =
  | 'system'
  | 'tool_schema'
  | 'developer'
  | 'user'
  | 'attachment'
  | 'tool_call'
  | 'tool_result'
  | 'thinking'
  | 'assistant'
  | 'system_notice';

export interface TaskUsageContentBlock {
  id: string;
  kind: TaskUsageBlockKind;
  label: string;
  toolName?: string;
  toolCallId?: string;
  status?: 'ok' | 'error';
  chars: number;
  estimatedTokens: number;
  preview: string; // inline text (capped at ~4000 chars); full text when truncated === false
  truncated: boolean;
  contentRef?: string; // opaque server-side ref for GET /api/usage/tasks/:id/content?ref=...
  meta?: string; // concise secondary tag (e.g. file path, command preview, media count)
  amplifiedTokens?: number; // for tool_result: estimated extra context tokens across remaining steps in track
}

export type TaskUsageAnomalySeverity = 'high' | 'warn' | 'info';
export type TaskUsageAnomalyCode =
  | 'cache_miss_spike'
  | 'oversized_tool_output'
  | 'long_context_compounding'
  | 'tool_retry_loop'
  | 'reasoning_overhead'
  | 'heavy_system_baseline'
  | 'subagent_spend_spike'
  | 'model_thrashing';

export interface UsageImpactBreakdown {
  uncachedInput: number;
  cacheWrite: number;
  output: number;
  cacheRead: number;
  weightedTokens: number; // cost-normalized equivalent input tokens: 1*uncached + 1.25*cacheWrite + 4*output + 0.1*cacheRead
}

export function usageWeightedCost(c: Pick<UsageCounts, 'input' | 'cacheWrite' | 'output' | 'cacheRead'>): number {
  return Math.round(c.input + c.cacheWrite * 1.25 + c.output * 4 + c.cacheRead * 0.1);
}

export interface TaskUsageAnomaly {
  id: string;
  code: TaskUsageAnomalyCode;
  severity: TaskUsageAnomalySeverity;
  title: string;
  summary: string;
  suggestion: string;
  stepIds: string[];
  trackId?: string;
  impactTokens?: number;
  impactBreakdown?: UsageImpactBreakdown;
  signature?: string; // stable cross-task grouping key (e.g. 'oversized_tool_output:read_file')
}

export interface TaskUsageTrack {
  id: string;
  sessionId: string;
  agent: AgentKind;
  kind: 'main' | 'subagent';
  label: string;
  models: string[];
  startedAt: number | null;
  endedAt: number | null;
  counts: UsageCounts;
  stepCount: number;
  peakContextTokens: number;
  contextWindowSize: number;
  anomalyCount: number;
  fileMissing?: boolean;
  fileName?: string;
}

export interface TaskUsageToolSchemaEntry {
  name: string;
  chars: number;
  estimatedTokens: number;
  description?: string;
}

export interface TaskUsageSystemAsset {
  id: string;
  trackId: string;
  trackLabel: string;
  agent: AgentKind;
  source: 'explicit' | 'inferred';
  systemChars: number;
  systemTokens: number;
  systemAccuracy: TokenEstimateAccuracy;
  toolsCount: number;
  toolsChars: number;
  toolsTokens: number;
  toolsAccuracy: TokenEstimateAccuracy;
  developerChars: number;
  developerTokens: number;
  note?: string;
  toolSchemas: TaskUsageToolSchemaEntry[];
  blocks: TaskUsageContentBlock[];
}

export interface TaskUsageToolStat {
  name: string;
  calls: number;
  errors: number;
  argChars: number;
  argTokens: number;
  resultChars: number;
  resultTokens: number;
  maxResultTokens: number;
  amplifiedTokens: number; // sum(resultTokens * remainingStepsInTrack)
  avgDeltaContextTokens: number | null;
}

export type TaskUsageBreakdownKey =
  | 'system_tools'
  | 'user_prompt'
  | 'tool_results'
  | 'developer_inject'
  | 'reasoning'
  | 'tool_calls_out'
  | 'assistant_text'
  | 'subagents';

export interface TaskUsageBreakdownItem {
  key: TaskUsageBreakdownKey;
  label: string;
  tokens: number;
  accuracy: TokenEstimateAccuracy;
  share: number;
  side: 'context' | 'output' | 'subagent';
  detail?: string;
}

export interface TaskUsageStepToolRef {
  id: string;
  name: string;
  summary: string;
  status: 'ok' | 'error' | 'pending';
  argChars: number;
  argTokens: number;
  resultChars: number;
  resultTokens: number;
  amplifiedTokens: number;
}

export interface TaskUsageStep {
  id: string;
  seq: number; // 1-based global chronological index
  trackSeq: number; // 1-based index within track
  trackId: string;
  trackKind: 'main' | 'subagent';
  trackLabel: string;
  sessionId: string;
  agent: AgentKind;
  model: string;
  at: number; // ms epoch
  durationMs: number | null;
  counts: UsageCounts; // exact API usage for this request
  contextTokens: number; // input + cacheRead + cacheWrite
  deltaContextTokens: number | null; // change vs previous step in same track
  contextWindowSize: number;
  cacheHitRate: number | null;
  reasoningTokens: number;
  reasoningAccuracy: TokenEstimateAccuracy;
  toolCallTokens: number;
  assistantTextTokens: number;
  triggerKind: 'user' | 'tool_result' | 'system' | 'continuation';
  triggerSummary: string;
  thinkingSummary?: string;
  assistantSummary?: string;
  tools: TaskUsageStepToolRef[];
  inputs: TaskUsageContentBlock[];
  outputs: TaskUsageContentBlock[];
  anomalyIds: string[];
  stopReason?: string;
}

export interface TaskUsageRelatedTask {
  taskId: string;
  relation: 'parent' | 'child';
  title: string;
  agents: AgentKind[];
  mode?: DelegationMode;
  totalTokens: number;
  requests: number;
  deleted?: boolean;
}

export interface TaskUsageDetail {
  taskId: string;
  title: string;
  project: string;
  projectId: string;
  deleted: boolean;
  liveSessionId: string | null;
  from: number | null;
  to: number | null;
  agents: AgentKind[];
  models: string[];
  startedAt: number | null;
  endedAt: number | null;
  total: UsageCounts;
  parsedTotal: UsageCounts;
  bucketTotal: UsageCounts;
  transcriptCoverage: {
    totalFiles: number;
    availableFiles: number;
    missingFiles: number;
    coverageRatio: number;
  };
  peakContextTokens: number;
  contextWindowSize: number;
  avgDurationMs: number | null;
  avgTps: number | null;
  breakdown: TaskUsageBreakdownItem[];
  tracks: TaskUsageTrack[];
  systemAssets: TaskUsageSystemAsset[];
  toolStats: TaskUsageToolStat[];
  anomalies: TaskUsageAnomaly[];
  steps: TaskUsageStep[];
  relatedTasks: TaskUsageRelatedTask[];
  detectorVersion?: number;
  deduplicatedImpact?: UsageImpactBreakdown; // union of all anomaly-tagged steps (zero double-counting)
}

export interface UsageAuditCliCoverage {
  agent: AgentKind;
  tasks: number;
  analyzedTasks: number;
  totalTokens: number;
  analyzedTokens: number;
  requests: number;
  analyzedRequests: number;
  availableFiles: number;
  missingFiles: number;
  coveragePct: number;
  breakdown: UsageImpactBreakdown;
}

export type AuditSignatureStatus = 'open' | 'dispatched' | 'resolved' | 'ignored';

export interface AuditSignatureAction {
  signature: string;
  status: AuditSignatureStatus;
  updatedAt: number;
  resolvedAt?: number;
  taskId?: string;
  note?: string;
}

export interface SetAuditActionBody {
  signature: string;
  status: AuditSignatureStatus;
  taskId?: string;
  note?: string;
}

export interface UsageAuditAnomalyGroup {
  code: TaskUsageAnomalyCode;
  signature: string;
  severity: TaskUsageAnomalySeverity;
  occurrences: number;
  affectedTasks: number;
  per100Requests: number;
  prevPer100Requests?: number | null;
  trendDeltaPer100?: number | null;
  impactBreakdown: UsageImpactBreakdown;
  sampleTitle: string;
  sampleSummary: string;
  suggestion: string;
  action?: AuditSignatureAction;
  regressedAfterResolve?: boolean;
  topTasks: Array<{ taskId: string; title: string; project: string; agent: AgentKind; weightedTokens: number }>;
}

export interface UsageAuditToolHotspot {
  name: string;
  calls: number;
  errors: number;
  rawTokens: number;
  amplifiedTokens: number;
  byCli: Partial<Record<AgentKind, number>>;
}

export interface UsageAuditReport {
  detectorVersion: number;
  generatedAt: number;
  days: number | null;
  projectId: string | null;
  projectName: string | null;
  totalTasks: number;
  analyzedTasks: number;
  pendingTasks: number;
  totalRequests: number;
  totalTokens: number;
  totalBreakdown: UsageImpactBreakdown;
  deduplicatedAnomalyImpact: UsageImpactBreakdown;
  cliCoverage: UsageAuditCliCoverage[];
  anomalyGroups: UsageAuditAnomalyGroup[];
  topOversizedTools: UsageAuditToolHotspot[];
  topErrorTools: UsageAuditToolHotspot[];
  topTasks: Array<{
    taskId: string;
    title: string;
    project: string;
    agents: AgentKind[];
    totalTokens: number;
    requests: number;
    peakContextTokens: number;
    highCount: number;
    warnCount: number;
    deduplicatedWeightedTokens: number;
    codes: TaskUsageAnomalyCode[];
  }>;
}

export interface TaskUsageContentResponse {
  ref: string;
  label: string;
  kind: TaskUsageBlockKind;
  text: string;
  chars: number;
  offset: number;
  nextOffset: number | null;
  truncated: boolean;
}

const VENDORS: [RegExp, string][] = [
  [/claude|opus|sonnet|haiku|fable/, 'Anthropic'],
  [/gemini|gemma/, 'Google'],
  [/gpt|codex|^o\d|chatgpt/, 'OpenAI'],
  [/deepseek/, 'DeepSeek'],
  [/qwen/, '阿里 Qwen'],
  [/glm|zhipu/, '智谱'],
  [/kimi|moonshot/, 'Moonshot'],
  [/doubao/, '字节豆包'],
  [/minimax|abab/, 'MiniMax'],
  [/grok/, 'xAI'],
];
const AGENT_VENDOR: Partial<Record<string, string>> = {
  claude: 'Anthropic',
  codex: 'OpenAI',
  agy: 'Google',
  pi: 'Pi',
  gemini: 'Google',
  kimi: 'Moonshot',
  droid: 'Factory',
  dsh: 'DeepSeek',
  fake: '测试',
};

// Vendor from the model name (a CLI can be pointed at another vendor's model), else from the CLI.
export function vendorOf(model: string, agent: AgentKind): string {
  const m = model.toLowerCase().split('/').at(-1) ?? '';
  for (const [re, v] of VENDORS) if (re.test(m)) return v;
  return AGENT_VENDOR[agent] ?? '未知';
}

export interface DirListing {
  path: string | null; // null = drive list
  parent: string | null; // null at a drive root and for the drive list
  entries: { name: string; path: string }[];
}

export interface CreateProjectBody {
  name: string;
  path: string;
}

export interface UpdateProjectBody {
  name?: string;
  privacyPublic?: boolean;
}

export interface CreateTaskBody {
  projectId: string;
  title?: string; // empty/missing: derived from prompt, else "新任务 N" (titleAuto)
  agent: AgentKind;
  model?: string; // optional CLI model slug (for agy)
  prompt?: string;
  attachments?: string[]; // basename-only attachment filenames stored in <stateDir>/attachments
  cols?: number;
  rows?: number;
}

export interface RenameTaskBody {
  title: string;
}

export interface ResumeTaskBody {
  fresh?: boolean; // true: start a new conversation instead of reopening the last one
  cols?: number;
  rows?: number;
}

export interface ResumeResult {
  task: Task;
  session: SessionInfo;
  resumed: boolean; // false: started a new conversation (asked for, or nothing to reopen)
  replacedSessionId?: string; // previous session id replaced by this resume
}

export interface ArchiveStoppedResult {
  tasks: Task[]; // tasks moved to phase 'archived'
}

export interface ResumeInterruptedResult {
  resumed: ResumeResult[];
  skipped: number; // interrupted sessions that had no conversation to reopen (cleared so they do not re-prompt)
}

export interface FeedbackBody {
  text: string;
  mode: 'new' | 'same';
  attachments?: string[]; // basename-only attachment filenames stored in <stateDir>/attachments
  filePaths?: string[]; // desktop-only existing local file paths (e.g. copied in Explorer/Finder)
  cols?: number;
  rows?: number;
  fromStream?: boolean; // explicit desktop StreamView submit: skip stale terminal typing-quiet wait
  draftAction?: 'guard' | 'ignore'; // 'guard' preserves server hasDraft collision lock; 'ignore' releases it after verification
  draftSeq?: number; // terminalDraftSeq observed by client when requesting draftAction: 'ignore'
  expectedSessionId?: string; // 409 conflict guard against concurrent agent switch / session replacement
  clientMsgId?: string; // optional client-generated idempotency key for safe retries
}

export interface FeedbackResult {
  task: Task;
  session: SessionInfo; // the new session (mode 'new', or 'same' on an exited one) or the current one
  card: Card; // the saved feedback card
}

export const AGENT_LABEL: Partial<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  pi: 'Pi',
  fake: 'Fake',
  gemini: 'Gemini CLI',
  kimi: 'Kimi Code',
  droid: 'Factory Droid',
  dsh: 'DeepSeek Harness',
  qwen: 'Qwen Code',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot CLI',
  'cursor-agent': 'Cursor Agent',
  aider: 'Aider',
  amp: 'Amp',
  cline: 'Cline CLI',
  goose: 'Goose',
};

export function agentLabel(agent: AgentKind, cliTools?: readonly Pick<CliToolInfo, 'id' | 'label'>[]): string {
  const fromTools = cliTools?.find((t) => t.id === agent)?.label;
  return fromTools ?? AGENT_LABEL[agent] ?? agent;
}

export function quotaVendorOf(agent: AgentKind, cliTools?: readonly Pick<CliToolInfo, 'id' | 'quotaAgent'>[]): AgentKind {
  return cliTools?.find((t) => t.id === agent)?.quotaAgent ?? agent;
}

export function quotaKeyOf(agent: AgentKind, cliTools?: readonly Pick<CliToolInfo, 'id' | 'quotaKey'>[]): AgentKind {
  return cliTools?.find((t) => t.id === agent)?.quotaKey ?? agent;
}

export function piQuotaBucketForModel(model?: string): AgentKind | null {
  const m = (model ?? '').trim().toLowerCase();
  if (!m) return null;
  const slash = m.indexOf('/');
  const provider = slash >= 0 ? m.slice(0, slash) : '';
  if (provider === 'anthropic' || provider === 'claude-code' || provider === 'claude') return 'claude';
  if (provider === 'openai-codex' || provider === 'codex') return 'codex';
  // Note: `google-ai-ultra` (Google's 30-day third-party pilot) uses a separate monthly allowance
  // independent from Google Antigravity (`agy`), so only Antigravity/Gemini-CLI providers map to `agy`.
  if (provider === 'google-antigravity' || provider === 'google-gemini-cli' || provider === 'antigravity') return 'agy';
  if (provider === 'google-ai-ultra') return null;
  if (/^claude(?:[-/]|$)|(?:^|\/)(?:claude|opus|sonnet|haiku)/.test(m)) return 'claude';
  if (/(?:^|\/)gpt-5.*codex|codex/.test(m)) return 'codex';
  if (/(?:^|\/)gemini/.test(m)) return 'agy';
  return null;
}

export interface SwitchAgentBody {
  agent: AgentKind;
  note?: string;
  cols?: number;
  rows?: number;
}

export interface SwitchResult {
  task: Task;
  session: SessionInfo; // the new session
  card: Card; // the saved handoff card
  generated: boolean; // false: the target agent could not write the card, an excerpt of the transcript was used
}

export interface TaskReviewBody {
  agent: AgentKind;
  note?: string;
  title?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface TaskReviewResult {
  task: Task;
  session: SessionInfo;
}

export interface RelayTaskBody {
  note?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  cols?: number;
  rows?: number;
}

export interface RelayResult {
  task: Task;
  session: SessionInfo;
  card: Card;
  migratedPending: number;
  migratedBuffered: number;
}

export interface CheckpointBody {
  note: string;
}

export interface CheckpointResult {
  taskId: string;
  card: Card;
}

export interface ForwardBody {
  to: { taskId: string } | { projectId: string; agent: AgentKind };
  note?: string;
  replyBack?: boolean;
  cols?: number;
  rows?: number;
}

export interface ForwardResult {
  task: Task; // the target task
  session: SessionInfo;
  card: Card; // the forward card saved on the target
  replyBack?: boolean;
}

export interface PeerTaskSummary {
  index: number; // 1-based '#1', '#2' within project
  id: string;
  title: string;
  agent: AgentKind;
  phase: TaskPhase;
  status: SessionStatus | 'none';
  isSelf: boolean;
  lastPrompt?: string;
  latestReplyFile?: string;
  // Set on a delegated task.
  delegation?: { parentTaskId: string; state: DelegationState; round: number };
}

export interface PeerListResult {
  projectId: string;
  projectName: string;
  selfTaskId: string;
  peersFile: string;
  tasks: PeerTaskSummary[];
}

export interface PeerSendBody {
  target: string;
  note?: string;
  stdinText?: string;
  filePath?: string;
  replyBack?: boolean;
  createIfAgent?: boolean;
}

export interface PeerSendResult {
  targetTaskId: string;
  targetTitle: string;
  targetAgent: AgentKind;
  created: boolean;
  queued: boolean;
  replyBack: boolean;
  hop: number;
}

export interface PeerDelegateBody {
  agent: string; // 'claude' | 'codex' | 'agy'
  title?: string;
  note?: string;
  stdinText?: string;
  filePath?: string;
  model?: string; // optional model slug supported across claude / codex / agy
  reasoningEffort?: ReasoningEffort; // optional reasoning effort override (low|medium|high|xhigh|max)
  review?: boolean; // dispatch a read-only reviewer instead of an executor
  plan?: boolean; // dispatch a read-only advisor that drafts an independent plan; exclusive with review
}

export interface DelegationSummary {
  id: string;
  handle: string; // delegationHandle(id)
  title: string;
  agent: AgentKind;
  model?: string; // requested model slug when explicitly specified
  reasoningEffort?: ReasoningEffort; // requested reasoning effort when explicitly specified
  actualModel?: string; // observed active model from hook / transcript when available
  state: DelegationState;
  round: number;
  brief: string;
  status: SessionStatus | 'none';
  createdAt: number;
  mode?: DelegationMode;
  latestReplyFile?: string;
}

export interface PeerQuotaWindow extends QuotaWindow {
  expired: boolean; // resetsAt <= now (window already rolled over; stale 100% must not be treated as exhausted)
  remainingPercent: number;
}

export interface PeerQuotaAgent {
  at: number;
  stale: boolean; // sample older than freshness window
  plan?: string;
  source?: string;
  windows: PeerQuotaWindow[];
}

export interface PeerQuotaResult {
  now: number;
  agents: Partial<Record<AgentKind, PeerQuotaAgent>>;
  agyClaude: {
    status: 'available' | 'insufficient' | 'unknown';
    recommended: 'use_agy_claude' | 'fallback_claude_code' | 'try_agy_claude';
    reason: string;
    pool: '3p' | 'claude' | null;
    at: number | null;
    stale: boolean;
    windows: PeerQuotaWindow[];
  };
}

export interface PeerDelegateResult {
  task: DelegationSummary;
  hop: number;
}

// The caller's delegated tasks, newest last. `parent` is set when the caller is itself a delegated task.
export interface PeerDelegationList {
  projectName: string;
  selfTaskId: string;
  parent?: { id: string; title: string };
  tasks: DelegationSummary[];
}

export interface PeerDelegationActionBody {
  target: string; // handle / task id prefix, '#n' from `shoal peers`, or a unique title fragment
  note?: string;
  stdinText?: string;
  filePath?: string;
}

export interface PeerDelegationActionResult {
  task: DelegationSummary;
  queued?: boolean; // rework only: the note waits for the child's current turn
}

// Standing instructions of every session that is not a delegated task, when Settings.autoDelegate is on. Each CLI gets
// them its own way (see buildLaunch): claude --append-system-prompt, codex developer_instructions, agy an always-on AGENTS.md.
export const DELEGATION_INSTRUCTIONS = [
  '## Shoal delegation',
  'You run inside Shoal, a workbench that hosts the Claude Code, Codex and Antigravity CLIs side by side on the user\'s own subscriptions. The `shoal` command is on PATH.',
  '- Ordinary work needs no shoal command. Work your own CLI\'s subagents can do stays with them.',
  '- Delegate with `shoal delegate <claude|codex|agy|pi> [--model <slug>]` when the user asks for it, when the user\'s instruction files route that kind of work to another model family, or when an independent implementation or review by a different model family is worth a separate session. `--model <slug>` is supported for `claude`, `codex`, `agy` (e.g. `claude-opus-5-5-medium` on the 3p pool), and `pi` (e.g. `provider/model`). Do not silently switch model family.',
  '- The child sees only your brief, not this conversation. Write it self-contained: goal, files to read, behavior that must not change, checks to run. Pass it with `--stdin` or `--file <path inside the project>`; `-m` is for a single line.',
  '- `shoal delegate <agent> --review` dispatches a read-only reviewer: it changes no files and returns a PASS/FAIL verdict with BLOCKING / NON-BLOCKING findings. A three-way review means 3 independent model families (Claude, OpenAI/Codex, Gemini) each reviewing independently before you rule on every finding and summarize.',
  '- `shoal delegate <agent> --plan` dispatches a read-only advisor: it changes no files and returns an independent plan (recommendation, trade-offs, risks) or replacement copy.',
  '- After delegating, do not wait or poll. Continue other work or end your turn: the child\'s result (or quota/failure notice) is pasted into this session when its round finishes.',
  '- Review each result yourself. Then `shoal done <id>` accepts and closes the child, `shoal rework <id> --stdin` sends it back after its round finishes, and `shoal cancel <id>` drops it. Fix small findings yourself instead of sending them back.',
  '- `shoal quota [--json]` checks live per-pool subscription usage (including Antigravity\'s `gemini` and `3p` Claude/GPT pools and whether a window has expired); `shoal status` lists your delegated tasks; `shoal help` lists every command.',
  '- When the user asks about another task in this project: `shoal peers` lists them with the file holding each one\'s latest reply, `shoal send <target>` messages one, and `shoal ask <target>` also brings its reply back.',
].join('\n');

// Standing instructions plus the installed-CLI line and the user-editable division-of-labor rules.
export function composeDelegationInstructions(opts: { host: AgentKind; available: AgentKind[]; rules: string }): string {
  const rules = opts.rules.trim();
  return [
    DELEGATION_INSTRUCTIONS,
    '',
    `This session runs ${agentLabel(opts.host)}. CLIs installed in this Shoal: ${opts.available.map(a => agentLabel(a)).join(', ')}. Only these can be delegated to.`,
    ...(rules ? ['', '## 分工与评审规则（Shoal 设置，用户可修改）', rules] : []),
  ].join('\n');
}

// Concise rich-output & visualization hint injected into new sessions when Settings.richOutputHints is enabled.
export const RICH_OUTPUT_INSTRUCTIONS = [
  '## Shoal 对话排版与图表渲染支持',
  'Shoal 对话视图原生支持可视化图表、提示卡片与公式渲染，在适合的场景主动善用（克制使用，不为画图而画图）：',
  '- 架构、流程、状态机、时序或关系说明：使用 ` ```mermaid ` 代码块（节点文字简短清晰）。',
  '- 多组数据对比、性能基准、趋势或占比分析：使用 ` ```echarts ` 代码块，内容为严格合法的 ECharts JSON option（不要写 JS 函数或注释，无需指定背景色，界面会自动套用暗色主题）。',
  '- 关键结论、操作建议或风险提醒：可使用 GitHub 提示块（`> [!TIP]`、`> [!IMPORTANT]`、`> [!WARNING]`、`> [!CAUTION]`）；数学公式支持 `$...$` 与 `$$...$$`。',
].join('\n');

// Composes standing session instructions from enabled Shoal settings (delegation + optional rich-output hints).
export function composeSessionInstructions(opts: {
  host: AgentKind;
  available: AgentKind[];
  autoDelegate: boolean;
  rules: string;
  richOutputHints: boolean;
}): string | undefined {
  const parts: string[] = [];
  if (opts.autoDelegate) {
    parts.push(composeDelegationInstructions({ host: opts.host, available: opts.available, rules: opts.rules }));
  }
  if (opts.richOutputHints) {
    parts.push(RICH_OUTPUT_INSTRUCTIONS);
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

const READ_ONLY_LIMITS = '- 本会话由 Shoal 按只读权限启动，写文件和不在只读名单里的命令会被拦截（git status / diff / log / show 等可用；Pi 只有读文件和搜索）。被拦截时不要换写法重试；需要跑测试或执行脚本才能确认的，标「未验证」并写明要主任务跑什么命令。';

// First prompt of a delegated task; `review` makes it a read-only reviewer, `plan` a read-only advisor.
export function delegationPrompt(parent: { title: string; agent: AgentKind }, brief: string, opts?: { mode?: DelegationMode }): string {
  const safeTitle = stripUnsafeControlChars(parent.title).replace(/\s+/g, ' ').trim() || '主任务';
  const safeBrief = stripUnsafeControlChars(brief).trim();
  if (opts?.mode === 'plan') {
    return [
      `你是任务「${safeTitle}」（${agentLabel(parent.agent)}）请来的独立方案顾问。只按下面「任务」里给的问题和背景出方案。`,
      '',
      '- 只读：不修改、创建或删除项目文件，不提交，不安装依赖，不运行会改动工作区或外部状态的命令；可以读文件、搜索、运行只读检查（若任务说明禁用工具则不调工具）。',
      READ_ONLY_LIMITS,
      '- 独立出方案：不要猜主任务倾向哪种做法；需要时自己读代码和资料核实现状。任务给了现有版本请你改进的（例如界面文案），在回复里给出替代版本和理由，不直接改文件。',
      '- 用一条回复交付：先写推荐方案和理由，再写考虑过的其他做法和取舍、主要风险和还没定的问题（若任务说明指定了专门输出格式，以任务说明为准）。关键判断写依据（文件:行号、命令输出或来源链接），没核实的标「未验证」。这条回复会自动送回主任务，不需要你自己回传。',
      '- 需要更多信息就在回复里提问并结束本轮，主任务会补充。',
      '- 不要调用 `shoal` 向其他会话发送、委派或转发消息（本 CLI 内部只读子代理不受限）。',
      '',
      '## 任务',
      safeBrief,
    ].join('\n');
  }
  if (opts?.mode === 'review') {
    return [
      `你是任务「${safeTitle}」（${agentLabel(parent.agent)}）请来的独立评审者。只按下面「任务」里给的评审对象和角度评审。`,
      '',
      '- 只读：不修改、创建或删除项目文件，不提交，不安装依赖，不运行会改动工作区或外部状态的命令；可以读文件、搜索、运行只读检查（若任务说明明确要求不使用工具，则严禁调用任何工具）。',
      READ_ONLY_LIMITS,
      '- 用一条回复交付：默认第一行写「结论：PASS」或「结论：FAIL」，然后列 BLOCKING 和 NON-BLOCKING；若下面「任务」指定了专门输出格式（例如 `VERDICT: PASS` / `FAIL`），严格以任务说明为准。有 BLOCKING 就是 FAIL。每条写依据（文件:行号、命令输出或来源链接），没核实的标「未验证」。这条回复会自动送回主任务，不需要你自己回传。',
      '- BLOCKING 只放后果严重、并且说得出怎么发生的问题，例如算错钱、丢数据、越权或泄露、发错消息、发布出事故、达不到任务里的验收标准；任务另给了标准的按任务。其余都放 NON-BLOCKING（建议）。',
      '- 需要更多信息就在回复里提问并结束本轮，主任务会补充。',
      '- 不要调用 `shoal` 向其他会话发送、委派或转发消息（本 CLI 内部只读子代理不受限）。',
      '',
      '## 任务',
      safeBrief,
    ].join('\n');
  }
  return [
    `你是任务「${safeTitle}」（${agentLabel(parent.agent)}）委派的子任务执行者。只做下面「任务」里的事。`,
    '',
    '- 完成后用一条回复交付：做了什么、改了哪些文件、跑了哪些检查和结果、还有什么没解决。若交付报告很长（超数千字），请在回复最开头写一段不超过 1500 字的 `## 交付摘要` 概括关键改动与验证结果，正文放其后。这条回复会自动送回主任务验收，不需要你自己回传。',
    '- 需求不清楚时直接在回复里提问并结束本轮，主任务会补充。',
    '- 工作目录和主任务共用：只改任务范围内的文件；除非任务明确要求，不要提交、推送或发版。',
    '- 不要再用 `shoal` 把任务委派或转发给其他 CLI。',
    '',
    '## 任务',
    safeBrief,
  ].join('\n');
}

function delegationActorLabel(child: { agent: AgentKind; model?: string; actualModel?: string }): string {
  const base = agentLabel(child.agent);
  const req = child.model?.trim();
  const obs = child.actualModel?.trim();
  if (req && obs && req.toLowerCase() !== obs.toLowerCase()) return `${base}，请求模型 ${req} / 实际 ${obs}`;
  if (obs) return `${base} / ${obs}`;
  if (req) return `${base} / ${req}`;
  return base;
}

export interface DelegationTurnMetrics {
  durationMs?: number;
  totalTokens: number;
  uncachedTokens?: number;
  cacheWriteTokens?: number;
  peakContextTokens?: number;
  contextWindowSize?: number;
}

function fmtShortTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(Math.round(n));
}

function fmtDelegationMetricsLine(m?: DelegationTurnMetrics): string | null {
  if (!m || m.totalTokens <= 0) return null;
  const parts: string[] = [];
  if (typeof m.durationMs === 'number' && Number.isFinite(m.durationMs) && m.durationMs > 0) {
    const sec = Math.round(m.durationMs / 1000);
    parts.push(sec >= 60 ? `耗时 ${Math.floor(sec / 60)}m${sec % 60}s` : `耗时 ${sec}s`);
  }
  parts.push(`消耗 ${fmtShortTok(m.totalTokens)} tok`);
  const fresh = (m.uncachedTokens ?? 0) + (m.cacheWriteTokens ?? 0);
  if (fresh > 0) parts.push(`未缓存/写 ${fmtShortTok(fresh)}`);
  if (m.peakContextTokens && m.peakContextTokens > 0) {
    const pctStr = m.contextWindowSize && m.contextWindowSize > 0
      ? ` (${Math.round((m.peakContextTokens / m.contextWindowSize) * 100)}%)`
      : '';
    parts.push(`峰值上下文 ${fmtShortTok(m.peakContextTokens)}${pctStr}`);
  }
  return `[实测账单：${parts.join(' · ')}]`;
}

export const EXECUTION_DELIVERY_SUMMARY_THRESHOLD = 10_000;
const DELIVERY_SUMMARY_MAX_CHARS = 2_000;

// Extracts an explicit `## 交付摘要` section from a long execution reply (never used for review/plan).
export function extractDeliverySummary(reply: string): string | null {
  const m = /(?:^|\n)##\s*交付摘要[ \t]*\r?\n([\s\S]*?)(?=\n##\s+\S|$)/.exec(reply);
  if (!m) return null;
  const body = m[1].trim();
  if (body.length < 8) return null;
  return body.length > DELIVERY_SUMMARY_MAX_CHARS ? body.slice(0, DELIVERY_SUMMARY_MAX_CHARS) + '…' : body;
}

// Pasted into the main task when a delegated task finishes a round.
export function delegationResultText(
  child: {
    id: string; title: string; agent: AgentKind; round: number; mode?: DelegationMode;
    model?: string; actualModel?: string; hopLimitReached?: boolean; metrics?: DelegationTurnMetrics;
    roundReplyFile?: string;
  },
  reply: string,
): string {
  const h = delegationHandle(child.id);
  const last = child.round >= MAX_DELEGATION_ROUNDS;
  const actor = delegationActorLabel(child);
  const metricsLine = fmtDelegationMetricsLine(child.metrics);
  const hopNote = child.hopLimitReached
    ? ['- 已达自动委派跳数上限，不能继续自动委派或复核；如需继续请由用户介入']
    : [];
  if (child.mode === 'plan') {
    return [
      `方案顾问「${child.title}」（${actor}，第 ${child.round} 轮）交来了独立方案。它是只读的，不改文件。`,
      ...(metricsLine ? [metricsLine] : []),
      '',
      '## 方案',
      reply.trim() || '（没有拿到这一轮的回复，请打开子任务的终端查看）',
      '',
      '## 下一步',
      '- 和你自己的方案对照合并：分歧以代码、数据和实测为准，标「未验证」的先核实再采用；向用户汇报时说明两份方案的主要分歧和你的取舍。',
      ...hopNote,
      ...(!child.hopLimitReached ? [last
        ? `- 已到第 ${MAX_DELEGATION_ROUNDS} 轮上限，不能再追问；还有疑问的自己核实或问用户`
        : `- 需要它回答追问或按补充背景修订：\`shoal rework ${h} --stdin\``] : []),
      `- 结束：\`shoal done ${h}\``,
    ].join('\n');
  }
  if (child.mode === 'review') {
    return [
      `评审者「${child.title}」（${actor}，第 ${child.round} 轮）给出了评审结论。它是只读的，修改由你来做。`,
      ...(metricsLine ? [metricsLine] : []),
      '',
      '## 评审结论',
      reply.trim() || '（没有拿到这一轮的回复，请打开子任务的终端查看）',
      '',
      '## 下一步',
      '- 逐条裁决：认可的自己修改；有异议的写明依据。BLOCKING 全部解决后再继续；是否复核按分工与评审规则，双方补过证据仍谈不拢的分歧才交给用户决定。',
      ...hopNote,
      ...(!child.hopLimitReached ? [last
        ? `- 这个评审会话已满 ${MAX_DELEGATION_ROUNDS} 轮，不能再 rework；还需要复核就先关闭它，再用 \`shoal delegate ${child.agent}${child.model?.trim() ? ` --model ${child.model.trim()}` : ''} --review --stdin\` 新开一个，附上历史结论、未关闭的 BLOCKING 和本次改动`
        : `- 需要它复核修改或补充意见：\`shoal rework ${h} --stdin\`，写清改了什么、请它看什么`] : []),
      `- 评审结束：\`shoal done ${h}\``,
    ].join('\n');
  }
  const trimmedReply = reply.trim();
  const summary = trimmedReply.length > EXECUTION_DELIVERY_SUMMARY_THRESHOLD && child.roundReplyFile
    ? extractDeliverySummary(trimmedReply)
    : null;
  const resultSection = summary
    ? [
        '## 交付摘要',
        summary,
        '',
        `> 本轮完整未截断报告（共 ${trimmedReply.length.toLocaleString('en-US')} 字符）已保存至 \`${child.roundReplyFile}\`，如需核查细节请按需分段读取。`,
      ]
    : [
        '## 结果',
        trimmedReply || '（没有拿到这一轮的回复，请打开子任务的终端查看）',
      ];
  return [
    `委派任务「${child.title}」（${actor}，第 ${child.round} 轮）交付了结果，请验收。`,
    ...(metricsLine ? [metricsLine] : []),
    '',
    ...resultSection,
    '',
    '## 下一步',
    `- 通过并关闭：\`shoal done ${h}\``,
    ...hopNote,
    ...(!child.hopLimitReached ? [last
      ? `- 已到第 ${MAX_DELEGATION_ROUNDS} 轮上限，不能再打回；没解决的自己接手修改，或请用户决定`
      : `- 打回返工：\`shoal rework ${h} --stdin\`，写清具体问题；小问题直接自己改`] : []),
    `- 放弃：\`shoal cancel ${h}\``,
    '改动在同一个工作目录里，可以用 git status / git diff 查看。',
  ].join('\n');
}

// Pasted into a delegated task by `shoal rework`. A reviewer is asked to re-check and an advisor to revise its plan;
// neither is ever asked to make the changes itself.
export function delegationReworkText(parent: { title: string }, round: number, feedback: string, mode?: DelegationMode): string {
  if (mode === 'plan') {
    return [
      `主任务「${parent.title}」请你补充方案，这是第 ${round} 轮。你仍是只读的方案顾问：不修改、创建或删除项目文件。`,
      '根据下面的追问或补充背景修订方案，按同样的格式用一条回复交付；没有变化的部分不用重复。',
      '',
      '## 补充说明',
      feedback.trim(),
    ].join('\n');
  }
  if (mode === 'review') {
    return [
      `主任务「${parent.title}」请你复核，这是第 ${round} 轮。你仍是只读评审者：不修改、创建或删除项目文件，修改由主任务来做。`,
      '上一轮你只提了问题的，根据下面补充的信息完成评审。否则核对上一轮的意见是否解决、这次的改动有没有带来新问题：仍没解决的 BLOCKING 保留，上一轮已经提过的问题不要换个说法再提。沿用首轮约定的格式用一条回复交付（默认第一行写「结论：PASS」或「结论：FAIL」，若首轮/复核说明指定了 `VERDICT: PASS/FAIL` 等格式或禁用工具，以说明为准）。',
      '',
      '## 复核说明',
      feedback.trim(),
    ].join('\n');
  }
  return [
    `主任务「${parent.title}」验收没有通过，这是第 ${round} 轮。请按下面的意见修改，完成后同样用一条回复说明改动和检查结果。`,
    '',
    '## 验收意见',
    feedback.trim(),
  ].join('\n');
}

// Pasted into the main task once per round when a delegated task stops at a dialog only the user can answer.
export function delegationBlockedText(child: { title: string; agent: AgentKind; model?: string; actualModel?: string }, blocked: NonNullable<SessionInfo['blocked']>): string {
  const what = blocked === 'startup' ? '启动确认' : '权限确认';
  return `委派任务「${child.title}」（${delegationActorLabel(child)}）停在${what}提示上，需要用户到它的终端里处理，你无法代为确认。请告诉用户，然后继续其他工作。这一轮里同类提示不再重复通知。`;
}

// Pasted into the main task once per round when a delegated child fails due to quota/rate limit, StopFailure, or unexpected exit.
export function delegationFailedText(
  child: { id: string; title: string; agent: AgentKind; round: number; mode?: DelegationMode; model?: string; actualModel?: string },
  failure: { kind: 'limit' | 'error' | 'exited'; message?: string },
): string {
  const h = delegationHandle(child.id);
  const actor = delegationActorLabel(child);
  const what = failure.kind === 'limit' ? '额度用完或触发限流' : failure.kind === 'exited' ? '进程意外退出且未交付结果' : '本轮执行失败';
  const isAgyClaude = child.agent === 'agy' && (isAgyClaudeModel(child.model) || isAgyClaudeModel(child.actualModel));
  const detail = failure.message?.trim() ? `\n原因：${failure.message.trim()}` : '';
  const fallback = isAgyClaude && (child.mode === 'review' || child.mode === 'plan')
    ? `\n- 按规则降级改派 Claude Code：先 \`shoal cancel ${h}\` 释放槽位，再运行 \`shoal delegate claude ${child.mode === 'review' ? '--review' : '--plan'} ...\`（汇报中注明因 agy 3p 额度不足降级）`
    : '';
  return [
    `委派任务「${child.title}」（${actor}，第 ${child.round} 轮）${what}，未产生有效结果。${detail}`,
    '',
    '## 下一步',
    `- 关闭并释放槽位：\`shoal cancel ${h}\`${fallback}`,
    '- 可运行 `shoal quota --json` 核查各池余量后决定改派或告知用户。',
  ].join('\n');
}

// Combines multiple consecutive queued delegation notifications into a single paste so a busy parent
// processes all ready children in one turn instead of waking up repeatedly for one child at a time.
export function formatCoalescedDelegations(parts: readonly string[]): string {
  const cleaned = parts.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length <= 1) return cleaned[0] ?? '';
  const header = `以下 ${cleaned.length} 个委派任务有新进展（已合并为一次送达，请一并处理并逐个执行 \`shoal done\` / \`shoal rework\` / \`shoal cancel\`）：`;
  return [
    header,
    ...cleaned.map((body, idx) => `\n---\n\n### [${idx + 1}/${cleaned.length}]\n${body}`),
  ].join('\n');
}

export const FORWARD_NOTE = '下面是另一个任务的结果，供你参考。';

export function forwardText(
  source: { title: string; agent: AgentKind },
  body: string,
  note?: string,
  opts?: { replyBack?: boolean },
): string {
  const base = [note?.trim() || FORWARD_NOTE, '', `## 转发自任务「${source.title}」（${agentLabel(source.agent)}）`, body.trim()].join('\n');
  if (!opts?.replyBack) return base;
  return `${base}\n\n（注：你完成本轮回复后，工作台会自动把你的结论回传给任务「${source.title}」。）`;
}

// Initial prompt of the new session started by feedback mode 'new'.
export function feedbackPrompt(task: Pick<Task, 'title' | 'prompt'>, result: string | undefined, feedback: string): string {
  return [
    `继续任务「${task.title}」。上一个会话已经结束，下面是你需要的上下文。`,
    '',
    '## 任务需求',
    task.prompt.trim() || '（创建任务时没有写需求，以上一轮的结果和反馈为准）',
    '',
    '## 上一轮的结果',
    result?.trim() || '（没有记录到上一轮的结果）',
    '',
    '## 用户的反馈',
    feedback.trim(),
  ].join('\n');
}

// Whether the session's conversation can be reopened with the CLI's resume command.
export const canResume = (s: Pick<SessionInfo, 'nativeSessionId' | 'resumable'>) =>
  s.nativeSessionId !== null && s.resumable !== false;

export interface CopyableSessionId {
  id: string;
  kind: 'native' | 'shoal';
  nativeId: string | null;
  shoalId: string | null;
}

// Prefer the CLI's native conversation/session ID (for --resume & transcript lookup), falling back to Shoal's internal session ID.
export function resolveCopyableSessionId(
  session?: Pick<SessionInfo, 'id' | 'nativeSessionId'> | null,
  fallbackSessionId?: string | null,
): CopyableSessionId | null {
  const nativeId = typeof session?.nativeSessionId === 'string' ? session.nativeSessionId.trim() || null : null;
  const shoalId = (typeof session?.id === 'string' ? session.id.trim() : '') || (fallbackSessionId?.trim() ?? '') || null;
  if (nativeId) return { id: nativeId, kind: 'native', nativeId, shoalId };
  if (shoalId) return { id: shoalId, kind: 'shoal', nativeId: null, shoalId };
  return null;
}

export const shortSessionId = (id: string): string => (id.length > 10 ? id.slice(0, 8) : id);

export interface HookBody {
  sessionId: string;
  agent: string;
  event: string;
  at: number;
  payload: unknown;
}

// ---- Mobile Access, Tunnel & Notifications ----
export type MobileRouteVia = 'lan' | 'tunnel' | 'local';
export type MobileTunnelState = 'stopped' | 'starting' | 'running' | 'error';
export type MobileTunnelMode = 'named' | 'quick';

export interface MobileTunnelStatus {
  state: MobileTunnelState;
  mode: MobileTunnelMode;
  pid: number | null;
  startedAt: number | null;
  connectedEdges: number;
  quickUrl?: string;
  lastError?: string;
  binaryPath: string | null;
}

export type MobileDeviceScope = 'cockpit' | 'full';

export interface PairedDeviceSummary {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  lastIp: string;
  via: MobileRouteVia;
  online: boolean;
  scope?: MobileDeviceScope;
  effectiveMode?: MobileDeviceScope;
}

export interface MobilePairChallengeView {
  id: string;
  status: 'waiting_scan' | 'claimed';
  pairUrl: string;
  qrUrls: { label: string; url: string }[];
  expiresAt: number;
  deviceName?: string;
  claimedIp?: string;
  attemptsLeft: number;
}

export interface MobilePairClaimResult {
  claimId: string;
  claimSecret: string;
  code: string;
  deviceName: string;
  expiresAt: number;
}

export interface MobilePairRedeemResult {
  status: 'pending' | 'approved';
  device?: PairedDeviceSummary;
}

export interface MobileConfigView {
  enabled: boolean;
  port: number;
  lanEnabled: boolean;
  keepAwake: boolean;
  publicOrigin: string;
  tunnelEnabled: boolean;
  tunnelMode: MobileTunnelMode;
  hasTunnelToken: boolean;
  cfAccessTeamDomain: string;
  cfAccessAud: string;
  feishuEnabled: boolean;
  feishuWebhookUrlMasked: string;
  hasFeishuSecret: boolean;
  quietWhenDesktopActive: boolean;
  allowFreeTaskCreation?: boolean;
  hasCockpitConfig?: boolean;
}

export interface MobileConfigPatch {
  enabled?: boolean;
  lanEnabled?: boolean;
  keepAwake?: boolean;
  publicOrigin?: string;
  tunnelEnabled?: boolean;
  tunnelMode?: MobileTunnelMode;
  tunnelToken?: string;
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
  feishuEnabled?: boolean;
  feishuWebhookUrl?: string;
  feishuSecret?: string;
  quietWhenDesktopActive?: boolean;
  allowFreeTaskCreation?: boolean | null;
}

export interface MobileAdminStatus {
  config: MobileConfigView;
  listening: boolean;
  listenHost: string;
  actualPort: number | null;
  lanUrls: string[];
  powerAwake: boolean;
  tunnel: MobileTunnelStatus;
  devices: PairedDeviceSummary[];
  activePair: MobilePairChallengeView | null;
}

export type PromptKind = 'yn' | 'menu' | 'confirm' | 'unknown';
export interface PromptKey { label: string; data: string }
export interface PromptView {
  kind: PromptKind;
  lines: string[];
  keys: PromptKey[];
  fingerprint: string;
  waitSeq: number;
}

export type PaneViewMode = 'term' | 'stream';

export type StreamTodoStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface StreamTodoItem {
  title: string;
  status: StreamTodoStatus;
}

export interface StreamToolEntry {
  id: string;
  name: string;
  summary: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  files?: string[];
  subagentId?: string; // links invoke_subagent / swarm / Agent / Task tool calls to StreamSubagent.id
  bgTaskId?: string; // links backgrounded Bash / Monitor / run_command / exec_command calls to StreamBgTask.id
}

export type StreamBgTaskStatus = 'running' | 'done' | 'error' | 'stopped';
export type StreamBgTaskKind = 'shell' | 'monitor' | 'daemon' | 'task';

export interface StreamBgTask {
  id: string;
  kind: StreamBgTaskKind;
  name: string;
  command?: string;
  status: StreamBgTaskStatus;
  recovered?: boolean;
  startedAt?: number;
  updatedAt?: number;
  exitCode?: number;
  summary?: string;
  outputTail?: string;
  outputFile?: string;
  outputBytes?: number;
}

export type StreamSubagentStatus = 'running' | 'done' | 'error';

export interface StreamSubagentStep {
  summary: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
  files?: string[];
}

export interface StreamSubagent {
  id: string;
  kind: 'subagent' | 'swarm';
  name: string;
  role?: string;
  model?: string;
  status: StreamSubagentStatus;
  startedAt?: number;
  updatedAt?: number;
  summary?: string;
  stepCount?: number;
  recentSteps?: StreamSubagentStep[];
  files?: string[];
}

export type PendingInputState = 'queued' | 'sending' | 'failed' | 'uncertain';
export type PendingInputReason = 'terminal-draft' | 'working' | 'blocked' | 'write-error' | 'interrupted';

export type StreamBlock =
  | {
      id: string;
      kind: 'user';
      text: string;
      at?: number;
      pending?: PendingInputState;
      pendingId?: string;
      pendingReason?: PendingInputReason;
    }
  | {
      id: string;
      kind: 'step';
      thinking?: string;
      thinkingSec?: number;
      tools: StreamToolEntry[];
      model?: string;
      at?: number;
      active?: boolean;
    }
  | {
      id: string;
      kind: 'assistant';
      text: string;
      model?: string;
      at?: number;
    }
  | {
      id: string;
      kind: 'card';
      card: Card;
    }
  | {
      id: string;
      kind: 'error';
      severity: 'error' | 'interrupted';
      summary: string;
      detail?: string;
      attempts?: number;
      recovered?: boolean;
      at?: number;
    }
  | {
      id: string;
      kind: 'compact';
      summary: string;
      at?: number;
    };

export interface LiveStreamTail {
  phase: 'preparing' | 'thinking' | 'tool' | 'subagent' | 'answering' | 'error';
  thinkingText?: string;
  answerText?: string;
  toolSummary?: string;
  startedAt: number;
  updatedAt: number;
  source: 'pty' | 'activity';
}

export interface SessionStreamState {
  sessionId: string;
  taskId: string;
  agent: AgentKind;
  rev: number;
  blocks: StreamBlock[];
  todos?: StreamTodoItem[];
  subagents?: StreamSubagent[];
  bgTasks?: StreamBgTask[];
  live: LiveStreamTail | null;
  prompt: PromptView | null;
  truncated?: boolean; // true when large transcript head+tail slicing omitted middle turns
}

export type ConversationItem =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'tools'; count: number; tools: string[] }
  | { id: string; kind: 'card'; card: Card }
  | { id: string; kind: 'error'; text: string; severity?: 'error' | 'interrupted' }
  | { id: string; kind: 'compact'; summary: string };

export interface TaskConversationResponse {
  taskId: string;
  sessionId: string | null;
  agent: AgentKind;
  items: ConversationItem[];
  activity: SessionActivity | null;
}

// ---- WebSocket /ws (same-origin only) ----
export type ServerMsg =
  | { t: 'snapshot'; state: Snapshot }
  | { t: 'project'; project: Project }
  | { t: 'task'; task: Task }
  | { t: 'task-removed'; id: string } // its cards are gone too
  | { t: 'project-removed'; id: string } // sent after a task-removed for each of its tasks
  | { t: 'card'; card: Card }
  | { t: 'role'; role: BotRole }
  | { t: 'role-removed'; id: string }
  | { t: 'room'; room: ChatRoom }
  | { t: 'room-removed'; id: string }
  | { t: 'room-message'; roomId: string; message: RoomMessage }
  | { t: 'room-checkpoint'; roomId: string; checkpoint: RoomCheckpoint }
  | { t: 'settings'; settings: Settings }
  | { t: 'clis'; agents: AgentKind[]; cliTools: CliToolInfo[] }
  | { t: 'git'; projectId: string; git: GitInfo | null } // sent only when the value changed
  | { t: 'quota'; agent: AgentKind; quota: QuotaInfo | null } // sent only when the windows changed or a custom bucket was cleared
  | { t: 'telemetry'; telemetry: TelemetrySummary } // sent when token usage / cache / speed changes
  | { t: 'context'; sessionId: string; context: SessionContext | null } // live session context window update
  | { t: 'activity'; sessionId: string; activity: SessionActivity | null } // live white-box execution HUD update
  | { t: 'stream'; state: SessionStreamState } // dual-source rich streaming conversation view update
  | { t: 'draft-action-result'; id: string; action: 'clear' | 'send'; ok: boolean; reason?: 'stale' | 'blocked' | 'busy' | 'error'; draftSeq?: number }
  | { t: 'interactive-input-result'; id: string; reqId?: string; ok: boolean; reason?: InteractiveInputReason }
  | { t: 'session'; session: SessionInfo }
  | { t: 'replay'; id: string; d: string } // buffered history, sent once per running session right after snapshot, or on 'want-replay'
  | { t: 'out'; id: string; d: string }
  | { t: 'pong'; ts: number; via: MobileRouteVia }
  | { t: 'revoked' }
  | { t: 'cockpit'; cockpit: CockpitSnapshot }
  | { t: 'error'; code: string; message: string };

export type InteractiveKey = 'up' | 'down' | 'left' | 'right' | 'enter' | 'space' | 'esc' | 'ctrl+r' | 'tab' | 'shift+tab';
export type InteractiveInputReason = 'busy' | 'blocked' | 'invalid' | 'exited' | 'too-large' | 'aborted';
export const MAX_INTERACTIVE_TEXT = 32_000;

export type ClientMsg =
  | { t: 'in'; id: string; d: string }
  | { t: 'interactive-input'; id: string; reqId?: string; keys?: InteractiveKey[]; text?: string; submit?: boolean }
  | { t: 'clear-input'; id: string; d: string; draftSeq?: number }
  | { t: 'confirm-clear-input'; id: string; draftSeq?: number }
  | { t: 'send-draft'; id: string; draftSeq?: number }
  | { t: 'confirm-empty-draft'; id: string; draftSeq: number }
  | { t: 'cancel-pending-input'; id: string; pendingId: string }
  | { t: 'retry-pending-input'; id: string; pendingId: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'watch-term'; id: string }
  | { t: 'unwatch-term' }
  | { t: 'watch-stream'; id: string }
  | { t: 'unwatch-stream'; id: string }
  | { t: 'want-replay'; id: string } // saved output of a session that is not running (answered with 'replay', d may be '')
  | { t: 'term-key'; id: string; d: string }
  | { t: 'ping'; ts: number };

// ---- CLI Slash Commands (StreamView autocomplete & execution) ----
export type SlashCommandSource = 'builtin' | 'user' | 'project';

/**
 * How a slash command behaves when invoked from StreamView:
 * - 'chat': starts/continues a normal agent turn (e.g. /plan, /review, custom skills); stays in StreamView.
 * - 'control': session control command without an interactive TUI picker (e.g. /compact, /clear, /new);
 *   writes directly to PTY without creating a feedback card or optimistic pending bubble.
 * - 'terminal': opens an interactive TUI menu/panel (e.g. /model, /config, /permissions, /mcp, /status);
 *   when run without arguments, sends to PTY and switches the pane to terminal view so the user can interact.
 */
export type SlashCommandBehavior = 'chat' | 'control' | 'terminal';

export interface SlashCommandItem {
  name: string;        // command token without leading '/' or '$', e.g. 'compact', 'prompts:review'
  description: string;
  source: SlashCommandSource;
  behavior: SlashCommandBehavior;
  argHint?: string;    // optional parameter hint, e.g. '<目标>' or '[说明]'
  isSkill?: boolean;   // true when discovered from a SKILL.md directory
  prefix?: '/' | '$';  // trigger prefix for this CLI (Codex skills use '$', others default to '/')
}

export interface SlashCommandsResult {
  agent: AgentKind;
  commands: SlashCommandItem[];
}

export interface SlashExecuteBody {
  command: string;
  expectedSessionId?: string;
  draftAction?: 'guard' | 'ignore';
  draftSeq?: number;
}

export interface SlashExecuteResult {
  ok: true;
  command: string;
}

const SINGLE_LINE_SLASH_RE = /^\/([a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63})(?:[ \t]+([^\r\n]*))?$/;

export function parseSlashCommand(text: string): { name: string; args: string; raw: string } | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return null;
  const m = SINGLE_LINE_SLASH_RE.exec(trimmed);
  if (!m) return null;
  return { name: m[1], args: (m[2] ?? '').trim(), raw: trimmed };
}

export function isSingleLineSlashCommand(text: string): boolean {
  return parseSlashCommand(text) !== null;
}

// ---- Personal AI Command Center (Cockpit Phase 1) ----

export type CockpitRiskLevel = 'read' | 'write-local' | 'external';
export type CockpitLockMode = 'none' | 'exclusive';
export type CockpitLockTarget = 'cwd' | 'param:projectId' | { path: string };
export type CockpitCardSeverity = 'info' | 'ok' | 'warn' | 'urgent';
export type CockpitTone = 'neutral' | 'info' | 'ok' | 'warn' | 'danger';

export type CockpitRunStatus =
  | 'claimed'
  | 'running'
  | 'awaiting_approval'
  | 'approved_executing'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'expired'
  | 'invalidated'
  | 'timed_out'
  | 'unknown_outcome'
  | 'stalled';

export type CockpitApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'invalidated';

export interface CockpitCardMetric {
  label: string;
  value: string;
  tone?: CockpitTone;
}

export type JarvisAlertSeverity = 'urgent' | 'warn' | 'info';
export type JarvisAlertCategory =
  | 'approval'
  | 'exception'
  | 'review_due'
  | 'experiment_ready'
  | 'backlink_anomaly'
  | 'site_probe'
  | 'creator_due'
  | 'radar';

export interface CockpitCardItem {
  title: string;
  subtitle?: string;
  badge?: string;
  tone?: CockpitTone;
  dedupeKey?: string;
  projectId?: string;
  projectPath?: string; // desktop-only hint resolved via canonicalPath; omitted on mobile
  sessionId?: string; // dynamically overlaid live session id when linked project has activity today
  liveStatus?: 'running' | 'needs_you' | 'review' | 'done';
  // Optional Jarvis convergence hints from connectors (strictly validated server-side; desktop routing stripped on mobile)
  category?: JarvisAlertCategory;
  pluginId?: string;
  pluginRoute?: string;
  playbookId?: string;
  playbookParams?: Record<string, unknown>;
  launchLabel?: string;
  nonIdempotent?: boolean;
}

export interface CockpitSuggestedPlaybook {
  playbookId: string;
  label: string;
  params?: Record<string, unknown>;
}

export interface CockpitCardInput {
  id: string;
  dedupeKey?: string;
  title: string;
  summary: string;
  severity?: CockpitCardSeverity;
  groupId?: string;
  projectKey?: string;
  metrics?: CockpitCardMetric[];
  items?: CockpitCardItem[];
  suggestedPlaybook?: CockpitSuggestedPlaybook;
  updatedAt?: number;
}

export interface CockpitCardView extends CockpitCardInput {
  sourceKind: 'connector' | 'run';
  sourceId: string;
  sourceName: string;
  playbookId?: string; // set for run-sourced cards to allow one-click rescan
  groupId: string;
  stale?: boolean;
  degraded?: boolean;
}

export interface CockpitProjectGroup {
  id: string;
  name: string;
  order: number;
  projectIds: string[]; // Shoal Project.id list belonging to this group
  unregisteredProjects: CockpitRegistryProjectView[]; // in external projects.yaml but not yet added to Shoal state.json
}

export interface CockpitRegistryProjectView {
  registryId: string;
  name: string;
  groupId: string;
  stage?: string;
  domain?: string;
  types?: string[];
  path?: string; // omitted in mobile views
}

export interface CockpitProjectGroupLink {
  projectId: string;
  groupId: string;
  groupName: string;
  registryId?: string;
  stage?: string;
  domain?: string;
}

export interface CockpitPlaybookParamSchema {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'projectId';
  required?: boolean;
  enum?: string[];
  pattern?: string;
  maxLength?: number;
  min?: number;
  max?: number;
  defaultValue?: string | number | boolean;
}

export interface CockpitPlaybookQuotaGuard {
  agent: AgentKind;
  pool?: string;
  maxUsedPercent: number;
}

export interface CockpitPlaybookView {
  id: string;
  name: string;
  description: string;
  groupId: string;
  kind: 'script' | 'cli_session';
  riskLevel: CockpitRiskLevel;
  lockMode: CockpitLockMode;
  approvalOnly?: boolean;
  allowMobile: boolean;
  allowMobileApprove: boolean;
  agent?: AgentKind;
  model?: string;
  quotaGuard?: CockpitPlaybookQuotaGuard;
  paramsSchema: CockpitPlaybookParamSchema[];
}

export interface CockpitConnectorStatusView {
  id: string;
  name: string;
  groupId: string;
  enabled: boolean;
  status: 'idle' | 'running' | 'ok' | 'degraded';
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  stale: boolean;
  staleAt?: number; // when the cached data expires; the cockpit is not re-broadcast at that moment, so clients compare it with their clock
  errorCode?: string;
  errorMessage?: string;
  cardCount: number;
}

export interface CockpitScheduleMissedView {
  latestSlotAt: number;
  latestSlotKey: string;
  missedCount: number;
  detectedAt: number;
  reason: 'misfire' | 'runner-busy';
  dismissed?: boolean;
}

export interface CockpitScheduleView {
  id: string;
  name: string;
  cron: string;
  playbookId: string;
  playbookName: string;
  groupId: string;
  enabled: boolean;
  misfirePolicy: 'skip';
  graceWindowSec: number;
  lastSlotKey?: string;
  lastRunId?: string;
  missed: CockpitScheduleMissedView | null;
}

export interface CockpitApprovalArtifact {
  id: string;
  label: string;
  relPath: string;
  sha256: string;
  sizeBytes: number;
  previewText: string;
}

export interface CockpitApprovalView {
  approvalId: string;
  runId: string;
  version: number;
  status: CockpitApprovalStatus;
  riskLevel: CockpitRiskLevel;
  allowMobileApprove: boolean;
  title: string;
  summary: string;
  targetLabel?: string;
  artifacts: CockpitApprovalArtifact[];
  contentSha256: string;
  nonce?: string; // present only while status === 'pending'
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: string;
  decisionNote?: string;
  invalidReason?: string;
}

export interface CockpitRunOrigin {
  kind: 'todo' | 'routine' | 'suggestion' | 'card' | 'launcher';
  todoId?: string;
  cardId?: string;
  cardItemKey?: string;
  suggestionId?: string;
  actionKey?: string;
}

export interface CockpitRunView {
  runId: string;
  playbookId: string;
  playbookName: string;
  kind: 'script' | 'cli_session';
  riskLevel: CockpitRiskLevel;
  trigger: {
    source: 'scheduler' | 'desktop' | 'mobile' | 'catchup';
    scheduleId?: string;
    slotKey?: string;
  };
  origin?: CockpitRunOrigin;
  actionKey?: string;
  groupId?: string;
  projectId?: string;
  status: CockpitRunStatus;
  linkedTaskId?: string;
  linkedSessionId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  summary?: string;
  errorCode?: string;
  error?: string;
  cards?: CockpitCardInput[];
  approval?: CockpitApprovalView;
  resolution?: {
    resolvedAt: number;
    actorId: string;
    note: string;
    releasedLock?: boolean;
  };
}

export interface CockpitBatchTriggerItemResult {
  projectId: string;
  projectName: string;
  agent: AgentKind;
  status: 'started' | 'skipped' | 'failed';
  run?: CockpitRunView;
  code?: string;
  message?: string;
  /** Desktop only; never populated on mobile (47801) responses. */
  sessionId?: string;
}

export interface CockpitBatchTriggerResponse {
  playbookId: string;
  startedCount: number;
  skippedCount: number;
  failedCount: number;
  results: CockpitBatchTriggerItemResult[];
}

export interface CockpitQuotaPoolView {
  agent: AgentKind;
  pool: string;
  poolLabel: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: number;
  sampledAt: number;
  expired: boolean;
  stale: boolean;
  status: 'ok' | 'warn' | 'depleted';
  windows: QuotaWindow[];
}

export interface CockpitLockView {
  lockKeyHash: string;
  runId: string;
  phase: 'preparing' | 'running';
  state: 'held' | 'tainted';
  acquiredAt: number;
  label?: string; // desktop-only friendly label
}

export interface CockpitAuditEntry {
  ts: number;
  actor: string;
  source: 'desktop' | 'mobile' | 'scheduler' | 'system';
  action: string;
  ok: boolean;
  code?: string;
  runId?: string;
  approvalId?: string;
  playbookId?: string;
  scheduleId?: string;
  idempotencyKey?: string;
  detail?: string;
}

export type ButlerTodoStatus = 'open' | 'done' | 'snoozed' | 'dismissed';
export type ButlerTodoPriority = 'high' | 'normal' | 'low';

export interface ButlerTodoLinks {
  runId?: string;
  taskId?: string;
  sessionId?: string;
  actionKey?: string;
}

export interface ButlerTodoItem {
  id: string;
  title: string;
  note?: string;
  priority: ButlerTodoPriority;
  status: ButlerTodoStatus;
  source: 'manual' | 'brief' | 'playbook';
  groupId?: string;
  projectId?: string;
  playbookId?: string;
  playbookParams?: Record<string, unknown>;
  suggestionKey?: string;
  links?: ButlerTodoLinks;
  closedBy?: 'user' | 'auto';
  manualOverrideAt?: number;
  snoozeUntilDate?: string; // YYYY-MM-DD in configured timezone
  createdAt: number;
  updatedAt: number;
}

export type ButlerLiveState = 'idle' | 'running' | 'needs_you' | 'review' | 'done' | 'failed';

export interface ButlerActionView {
  id: string;
  kind: 'todo' | 'routine' | 'suggestion';
  groupId: string;
  title: string;
  subtitle?: string;
  note?: string;
  priority: ButlerTodoPriority;
  liveState: ButlerLiveState;
  liveBadge?: string;
  projectId?: string;
  projectName?: string;
  playbookId?: string;
  playbookLabel?: string;
  playbookParams?: Record<string, unknown>;
  todoId?: string;
  suggestionId?: string;
  cardId?: string;
  cardItemKey?: string;
  actionKey?: string;
  linkedTaskId?: string;
  linkedSessionId?: string;
  linkedRunId?: string;
  closedBy?: 'user' | 'auto';
  updatedAt?: number;
}

export interface ButlerLaneView {
  groupId: string;
  name: string;
  order: number;
  summary: string;
  collapsedByDefault: boolean;
  counts: {
    needsYou: number;
    running: number;
    openActions: number;
    doneToday: number;
    activeProjects: number;
  };
  actions: ButlerActionView[];
  doneTodayActions: ButlerActionView[];
  pulseCards: CockpitCardView[];
  activeProjects: string[];
  backlog: {
    staleReviewCount: number;
    dirtyRepoCount: number;
  };
}

export interface ButlerProjectSignal {
  projectId: string;
  source: 'status_file' | 'tasks_file' | 'git' | 'shoal';
  stage?: string;
  summary?: string;
  nextStep?: string;
  blocker?: string;
  branch?: string;
  dirtyCount?: number;
  lastCommitAt?: number;
  lastCommitSubject?: string;
  activeTaskCount: number;
  needsAttentionCount: number;
  updatedAt: number;
  activeScore: number;
}

export interface ButlerBriefPriority {
  id: string;
  title: string;
  reason: string;
  urgency: 'high' | 'normal';
  projectId?: string;
  playbookId?: string;
  playbookParams?: Record<string, unknown>;
}

export interface ButlerSuggestion {
  id: string;
  title: string;
  rationale: string;
  category: 'focus' | 'risk' | 'growth' | 'cleanup';
  projectId?: string;
  suggestedPlaybook?: CockpitSuggestedPlaybook;
  status: 'open' | 'accepted' | 'dismissed' | 'snoozed';
}

export interface ButlerBriefing {
  date: string; // YYYY-MM-DD in configured timezone
  mode: 'ai' | 'deterministic';
  provider?: 'claude' | 'codex';
  generatedAt: number;
  greeting: string;
  headline: string;
  paragraphs: string[];
  priorities: ButlerBriefPriority[];
  suggestions: ButlerSuggestion[];
  factPackBytes: number;
  error?: string;
}

export type CockpitPluginIcon = 'chart' | 'link' | 'video' | 'book' | 'grid';
export type CockpitPluginServiceState = 'stopped' | 'starting' | 'running' | 'external' | 'crashed';

export interface CockpitPluginView {
  id: string;
  name: string;
  shortName?: string; // tab label; falls back to name
  quiet?: boolean; // never shows a status dot or a count
  description?: string;
  icon?: CockpitPluginIcon;
  order: number;
  url: string;
  startMode: 'eager' | 'on-demand';
  hasService: boolean;
  serviceState?: CockpitPluginServiceState;
  serviceManaged?: boolean;
  serviceRestarts?: number;
  serviceError?: string;
}

export interface JarvisDecisionItem {
  id: string; // canonical dedupe key: `${source}:${entityId}:${issueType}`
  source: string; // 'site-probe', 'cockpit', or an id from jarvis.sources in cockpit.json
  category: JarvisAlertCategory;
  severity: JarvisAlertSeverity;
  title: string;
  detail?: string;
  badge?: string;
  nonIdempotent?: boolean;
  undoHint?: string;
  projectId?: string;
  projectName?: string;
  playbookId?: string;
  playbookParams?: Record<string, unknown>;
  launchLabel?: string;
  pluginId?: string; // desktop-only; omitted on mobile
  pluginRoute?: string; // desktop-only; omitted on mobile
  pluginLabel?: string;
  connectorId?: string; // desktop-only; set on a degraded connector so it can be re-collected in place
  liveState?: ButlerLiveState;
  linkedTaskId?: string;
  linkedSessionId?: string; // desktop-only; omitted on mobile
  updatedAt: number;
}

// 'info' decisions are routine items a source lists for reference. They never count as "needs you"
// (headline, tab badges, plugin badges); every surface must use this one predicate.
export const isJarvisActionable = (d: Pick<JarvisDecisionItem, 'severity'>): boolean => d.severity !== 'info';

export const jarvisActionableCount = (jarvis: Pick<JarvisSnapshot, 'decisions'> | null | undefined): number =>
  (jarvis?.decisions ?? []).filter(isJarvisActionable).length;

// One data source on the overview's metrics strip.
export interface JarvisPulseSource {
  cardId: string;
  sourceId: string;
  label: string;
  metrics: CockpitCardMetric[];
  updatedAt?: number;
  quiet?: boolean; // shown, but never in an alert colour
  stale?: boolean;
  pluginId?: string;
  pluginRoute?: string;
  pluginLabel?: string;
}

export type JarvisProbeStatus = 'green' | 'warn' | 'alert' | 'pending' | 'error';

export interface JarvisLaunchpadSite {
  projectId: string;
  projectName: string;
  domain?: string;
  tier?: string;
  probeStatus: JarvisProbeStatus;
  probeSummary?: string;
  todayRule?: string;
  probeUpdatedAt?: number;
  needsAttention: boolean;
  attentionReason?: string;
  checkpointDue?: boolean; // a dated checkpoint is due; stays open even after today's run
  hasProbeScript: boolean;
  liveState: ButlerLiveState;
  linkedTaskId?: string;
  linkedSessionId?: string; // desktop-only; omitted on mobile
  playbookId?: string;
}

export interface JarvisStudyItem {
  id: string;
  label: string;
  title: string;
  subtitle: string;
  pluginId?: string; // desktop-only; omitted on mobile
  pluginRoute?: string; // desktop-only; omitted on mobile
  actionLabel?: string;
  prompt?: string; // desktop-only; omitted on mobile
  projectId?: string;
  updatedAt?: number;
}

export interface JarvisPluginBadge {
  pluginId: string;
  count: number;
  tone: 'danger' | 'warn' | 'info' | 'none';
}

export interface JarvisReviewLaunch {
  label: string;
  dueCount: number;
  readyExperimentsCount: number;
  summary: string;
  projectId?: string;
  playbookId?: string;
  playbookParams?: Record<string, unknown>; // desktop-only; omitted on mobile
  pluginLabel?: string; // desktop-only; omitted on mobile
  pluginId?: string; // desktop-only; omitted on mobile
  pluginRoute?: string; // desktop-only; omitted on mobile
}

export interface JarvisSnapshot {
  headline: string;
  allClear: boolean;
  actionableTotal: number; // everything waiting for the user; the headline and every tab badge show this number
  desktopOnlyTotal: number; // the part of actionableTotal that mobile can only name: abnormal runs, leftover repo locks and, in the mobile projection, missed schedules not allowed there
  decisions: JarvisDecisionItem[];
  snoozedCount: number;
  launchpad: JarvisLaunchpadSite[];
  probesRunning: boolean;
  probesLastRunAt?: number;
  reviewLaunch?: JarvisReviewLaunch;
  study: JarvisStudyItem[];
  pluginBadges?: Record<string, JarvisPluginBadge>; // desktop-only; omitted on mobile
  pulse?: JarvisPulseSource[]; // desktop-only; omitted on mobile
}

export interface JarvisSiteLaunchResultItem {
  projectId: string;
  projectName: string;
  agent: AgentKind;
  status: 'started' | 'already_running' | 'failed';
  taskId?: string;
  sessionId?: string; // desktop-only; omitted on mobile
  runId?: string;
  code?: string;
  message?: string;
}

export interface JarvisSiteLaunchResponse {
  startedCount: number;
  alreadyRunningCount: number;
  failedCount: number;
  results: JarvisSiteLaunchResultItem[];
}

export interface CockpitSnapshot {
  configured: boolean; // true whenever <stateDir>/cockpit.json file exists (fail-closed)
  assistantName: string; // display name for personal assistant home tab (default '贾维斯')
  configError?: string;
  configWarnings: string[];
  timezone: string;
  hasProjectGroups: boolean;
  groups: CockpitProjectGroup[];
  projectLinks: Record<string, CockpitProjectGroupLink>;
  connectors: CockpitConnectorStatusView[];
  cards: CockpitCardView[];
  playbooks: CockpitPlaybookView[];
  schedules: CockpitScheduleView[];
  runs: CockpitRunView[];
  pendingApprovals: CockpitApprovalView[];
  locks: CockpitLockView[]; // desktop-only; empty on mobile
  plugins?: CockpitPluginView[]; // desktop-only local loopback web plugins; omitted on mobile
  quotaPools: CockpitQuotaPoolView[];
  briefing: ButlerBriefing;
  briefingGenerating: boolean;
  briefingAiEnabled: boolean;
  briefingProvider: 'claude' | 'codex';
  todos: ButlerTodoItem[];
  lanes: ButlerLaneView[];
  personalActions: ButlerActionView[];
  personalDoneToday: ButlerActionView[];
  projectSignals: Record<string, ButlerProjectSignal>;
  jarvis?: JarvisSnapshot;
  ideaCaptureEnabled: boolean;
  updatedAt: number;
}

