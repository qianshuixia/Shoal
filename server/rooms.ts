import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AgentKind,
  BotRole,
  ChatRoom,
  CompactRoomBody,
  ContextHealthLevel,
  CreateRoleBody,
  CreateRoomBody,
  PermissionMode,
  Project,
  QuotaInfo,
  ReasoningEffort,
  RoomCheckpoint,
  RoomDiagnostics,
  RoomGuardConfig,
  RoomMemberDiagnostic,
  RoomMemberState,
  RoomMessage,
  RoomMessageRoleSnapshot,
  RoomStepSummary,
  RoomSuggestedHandoff,
  RoomWriteLockInfo,
  SendRoomMessageBody,
  ServerMsg,
  SessionContext,
  SessionInfo,
  SessionStreamState,
  StreamBlock,
  Task,
  TaskUsageDetail,
  TriggerRoomRoleBody,
  UpdateRoleBody,
  UpdateRoomBody,
} from '../shared/protocol.ts';
import {
  DEFAULT_ROOM_GUARD,
  isDeepAgent,
  isValidModelForAgent,
  isValidReasoningEffort,
  TASK_COLORS,
} from '../shared/protocol.ts';
import { codexHasUserDeveloperInstructions, isValidEffortForAgent } from './agents.ts';
import type { SessionManager } from './sessions.ts';
import type { Store } from './store.ts';
import { runHeadless } from './handoff.ts';
import { estimateTokens } from './usageDetail.ts';

const execFileAsync = promisify(execFile);

export const ROOM_INBOX_SPILLOVER_BYTES = 6144;
export const ROOM_INITIAL_TOKEN_BUDGET = 24_000;
export const ROOM_COMPACT_RECOMMEND_TOKENS = 18_000;
export const ROOM_COMPACT_RECOMMEND_MSGS = 30;
export const MAX_QUEUE_PER_ROLE = 5;
export const MAX_HARD_CHAIN_HOPS = 4;
export const MAX_HARD_TURNS_PER_TRIGGER = 8;
const MAX_STEP_BLOCKS_PER_MSG = 60;
const MAX_OMITTED_INDEX_LINES = 30;
const MAX_PREV_SUMMARY_CHARS = 1800;
const MAX_INBOX_FILES_PER_ROOM = 80;
const EPHEMERAL_TTL_MS = 60 * 60_000;
const DIAG_CACHE_TTL_MS = 5_000;
const ROOM_SYSTEM_PREFIX = '[Shoal 群聊大厅';

export class RoomError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function normRepoPath(p: string): string {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch { /* fall back to path.resolve if path does not yet exist */ }
  const clean = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

export function supportsNativeCompact(agent: AgentKind): boolean {
  return agent === 'claude' || agent === 'agy' || agent === 'pi';
}

export function isRoomSupportedAgent(agent: AgentKind): boolean {
  return isDeepAgent(agent) || agent === 'fake';
}

function computeLaunchFingerprint(role: BotRole, permissionMode: PermissionMode): string {
  const promptHash = crypto.createHash('sha256').update(role.systemPrompt).digest('hex').slice(0, 12);
  return [
    role.agent,
    role.model ?? '',
    role.reasoningEffort ?? '',
    role.readOnly ? 'ro' : 'rw',
    permissionMode,
    promptHash,
  ].join('|');
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeGuardConfig(input?: Partial<RoomGuardConfig>, base: RoomGuardConfig = DEFAULT_ROOM_GUARD): RoomGuardConfig {
  return {
    allowAgentHandoff: typeof input?.allowAgentHandoff === 'boolean' ? input.allowAgentHandoff : base.allowAgentHandoff,
    maxChainHops: clampInt(input?.maxChainHops, base.maxChainHops, 0, MAX_HARD_CHAIN_HOPS),
    maxTurnsPerTrigger: clampInt(input?.maxTurnsPerTrigger, base.maxTurnsPerTrigger, 1, MAX_HARD_TURNS_PER_TRIGGER),
    cooldownMs: clampInt(input?.cooldownMs, base.cooldownMs, 0, 60_000),
    autoCompactThresholdPct: clampInt(input?.autoCompactThresholdPct, base.autoCompactThresholdPct, 40, 95),
  };
}

// True only when the underlying CLI enforces a real OS/tool-level read-only boundary.
// agy has no read-only CLI flag, so readOnly agy roles safely participate in the repo write lock.
export function isStrictReadOnly(role: Pick<BotRole, 'readOnly' | 'agent'>): boolean {
  if (!role.readOnly) return false;
  return role.agent === 'claude' || role.agent === 'codex' || role.agent === 'fake';
}

export function needsRepoWriteLock(role: Pick<BotRole, 'readOnly' | 'agent'>): boolean {
  return !isStrictReadOnly(role);
}

function pickPreferredAgent(preferred: AgentKind, available: AgentKind[]): { agent: AgentKind; model?: string } {
  if (available.includes(preferred)) {
    return {
      agent: preferred,
      ...(preferred === 'agy' ? { model: 'gemini-4-neon-medium' } : {}),
    };
  }
  const deep = available.find(isDeepAgent);
  const chosen = deep ?? available[0] ?? preferred;
  return {
    agent: chosen,
    ...(chosen === 'agy' ? { model: 'gemini-4-neon-medium' } : {}),
  };
}

export function buildDefaultRoles(available: AgentKind[], now = Date.now()): BotRole[] {
  const defs: Array<{
    id: string;
    name: string;
    avatar: string;
    color: string;
    description: string;
    preferredAgent: AgentKind;
    readOnly: boolean;
    systemPrompt: string;
  }> = [
    {
      id: 'ideator',
      name: '点子王',
      avatar: 'bulb',
      color: '#e2a856',
      description: '想新点子、提替代方案、做技术选型与交互脑暴',
      preferredAgent: 'agy',
      readOnly: true,
      systemPrompt:
        '你是群聊团队里的「点子王」（只读顾问）。负责发散思路、提出不同角度的架构/产品/交互方案、对比优劣与权衡。你处于只读角色：严禁修改代码文件或运行破坏性命令。回答要直接给观点、取舍和可执行建议，简洁不啰嗦。',
    },
    {
      id: 'frontend',
      name: '前端设计师',
      avatar: 'palette',
      color: '#e06c9f',
      description: '负责页面视觉布局、组件交互、动效与前端代码实现',
      preferredAgent: 'claude',
      readOnly: false,
      systemPrompt:
        '你是群聊团队里的「前端设计师」。负责前端组件架构、样式视觉打磨、交互体验与响应式细节。动手改代码前先核对现有样式体系和组件规范，改动保持最小必要并自测构建与类型检查，完成后简明汇报改了哪些文件及验证结果。',
    },
    {
      id: 'backend',
      name: '后端大师',
      avatar: 'gear',
      color: '#6c9ce0',
      description: '负责服务端架构、数据结构、并发防护、接口与性能优化',
      preferredAgent: 'codex',
      readOnly: false,
      systemPrompt:
        '你是群聊团队里的「后端大师」。负责服务端逻辑、存储持久化、并发与状态机安全、接口契约与自动化测试。改动前先查清调用链与边界条件，完成后跑通类型检查与相关单测，汇报改动文件、命令与遗留风险。',
    },
    {
      id: 'reviewer',
      name: '审查官',
      avatar: 'shield',
      color: '#56b89a',
      description: '发出或合并前严格把关，区分阻塞缺陷与普通建议',
      preferredAgent: 'codex',
      readOnly: true,
      systemPrompt:
        '你是群聊团队里的「审查官」（只读评审）。负责以挑剔但客观的工程视角审查方案、代码 diff、安全边界、并发竞态与数据一致性。严禁修改工作区文件。输出明确区分为「阻塞项（BLOCKING）」与「非阻塞建议（NON-BLOCKING）」，每条附具体文件路径或触发路径。',
    },
    {
      id: 'pm',
      name: '项目经理',
      avatar: 'briefcase',
      color: '#9a8ce0',
      description: '理清目标、拆解可交付任务、对齐验收标准与推进节奏',
      preferredAgent: 'claude',
      readOnly: true,
      systemPrompt:
        '你是群聊团队里的「项目经理」（只读统筹）。负责梳理模糊需求、拆解阶段里程碑、明确角色分工与验收口径、发现范围蔓延。严禁修改工作区文件。输出清晰的任务拆解、优先级和下一步行动。',
    },
    {
      id: 'verifier',
      name: '核查员',
      avatar: 'check',
      color: '#7da5b8',
      description: '核对事实、日志、行号引用与边界条件，标出存疑点',
      preferredAgent: 'agy',
      readOnly: true,
      systemPrompt:
        '你是群聊团队里的「核查员」（只读核验）。负责核实讨论中的代码行号、配置项、报错日志、数据口径和结论依据，把无法证实或有矛盾的点明确标出来。严禁修改工作区文件。',
    },
  ];

  return defs.map(d => {
    const picked = pickPreferredAgent(d.preferredAgent, available);
    return {
      id: d.id,
      name: d.name,
      avatar: d.avatar,
      color: d.color,
      description: d.description,
      systemPrompt: d.systemPrompt,
      agent: picked.agent,
      ...(picked.model ? { model: picked.model } : {}),
      readOnly: d.readOnly,
      builtin: true,
      createdAt: now,
      updatedAt: now,
    };
  });
}

// Strip fenced code blocks, inline code, and email addresses so `@` inside code/emails never triggers bots.
function stripNonMentionSpans(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Parses human `@roleName` / `@roleId` / `@全体只读` mentions in order, deduplicated.
export function parseRoomMentions(
  text: string,
  roles: BotRole[],
  roomRoleIds: string[],
): string[] {
  const allowed = new Set(roomRoleIds);
  const memberRoles = roles.filter(r => allowed.has(r.id));
  if (!memberRoles.length || !text) return [];
  const cleaned = stripNonMentionSpans(text);

  type Candidate = { token: string; roleIds: string[] };
  const candidates: Candidate[] = [];
  const readOnlyIds = memberRoles.filter(r => r.readOnly).map(r => r.id);
  if (readOnlyIds.length > 0) {
    candidates.push({ token: '全体只读', roleIds: readOnlyIds });
    candidates.push({ token: '所有只读', roleIds: readOnlyIds });
  }
  for (const r of memberRoles) {
    candidates.push({ token: r.name, roleIds: [r.id] });
    if (r.id.toLowerCase() !== r.name.toLowerCase()) {
      candidates.push({ token: r.id, roleIds: [r.id] });
    }
  }
  // Longest token first so e.g. `@前端设计师` wins over `@前端`.
  candidates.sort((a, b) => b.token.length - a.token.length);

  const found: Array<{ idx: number; roleIds: string[] }> = [];
  const consumed: Array<[number, number]> = [];
  const overlaps = (start: number, end: number) => consumed.some(([s, e]) => start < e && end > s);

  for (const cand of candidates) {
    const isAsciiTail = /[A-Za-z0-9_-]$/.test(cand.token);
    // Allow Chinese chars directly before `@` (e.g. `请让@审查官看下`), while rejecting ASCII email local-part chars.
    const re = new RegExp(`(^|[^A-Za-z0-9_.+-])@${escapeRegExp(cand.token)}${isAsciiTail ? '(?![A-Za-z0-9_-])' : ''}`, 'gi');
    for (const m of cleaned.matchAll(re)) {
      const start = (m.index ?? 0) + m[1].length;
      const end = start + 1 + cand.token.length;
      if (overlaps(start, end)) continue;
      consumed.push([start, end]);
      found.push({ idx: start, roleIds: cand.roleIds });
    }
  }
  found.sort((a, b) => a.idx - b.idx);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of found) {
    for (const id of item.roleIds) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export interface ParsedBotHandoff {
  explicit: Array<{ roleId: string; roleName: string; reason: string }>;
  informal: Array<{ roleId: string; roleName: string }>;
}

// Explicit bot handoff protocol: standalone line `[[HANDOFF:@roleName]] optional reason`.
// Plain `@roleName` in bot replies NEVER auto-triggers; it is only surfaced as an optional human 1-click button.
export function parseBotHandoffs(
  text: string,
  roles: BotRole[],
  roomRoleIds: string[],
  sourceRoleId: string,
): ParsedBotHandoff {
  const allowed = new Set(roomRoleIds);
  const memberRoles = roles.filter(r => allowed.has(r.id) && r.id !== sourceRoleId);
  const byKey = new Map<string, BotRole>();
  for (const r of memberRoles) {
    byKey.set(r.name.toLowerCase(), r);
    byKey.set(r.id.toLowerCase(), r);
  }

  const explicit: ParsedBotHandoff['explicit'] = [];
  const explicitSeen = new Set<string>();
  // Strip fenced/inline code before scanning explicit handoff lines so quoted protocol docs never hijack auto-handoff.
  const cleanedForHandoff = stripNonMentionSpans(text);
  const lines = cleanedForHandoff.split(/\r?\n/);
  for (const rawLine of lines) {
    const m = rawLine.trim().match(/^\[\[HANDOFF:@([^\]]+)\]\]\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const role = byKey.get(key);
    if (!role || explicitSeen.has(role.id)) continue;
    explicitSeen.add(role.id);
    explicit.push({ roleId: role.id, roleName: role.name, reason: m[2].trim() });
  }

  const informalIds = parseRoomMentions(text, memberRoles, memberRoles.map(r => r.id))
    .filter(id => id !== sourceRoleId && !explicitSeen.has(id));
  const informal = informalIds
    .map(id => memberRoles.find(r => r.id === id))
    .filter((r): r is BotRole => Boolean(r))
    .map(r => ({ roleId: r.id, roleName: r.name }));

  return { explicit, informal };
}

function clipLine(text: string, max = 180): string {
  const one = text.replace(/\s+/g, ' ').trim();
  const cps = [...one];
  return cps.length > max ? cps.slice(0, max).join('') + '…' : one;
}

// Deterministic structured compaction summary (zero external quota, instant, preserves files, decisions & conclusions).
export function buildDeterministicCheckpointSummary(
  messages: RoomMessage[],
  prevSummary?: string,
): string {
  const sections: string[] = [];
  if (prevSummary?.trim()) {
    const trimmedPrev = prevSummary.trim();
    const clippedPrev = trimmedPrev.length > MAX_PREV_SUMMARY_CHARS
      ? `${trimmedPrev.slice(0, MAX_PREV_SUMMARY_CHARS)}\n…（更早期摘要已折叠，完整原文见 transcript.md）`
      : trimmedPrev;
    sections.push(`### 早期阶段摘要（继承）\n${clippedPrev}`);
  }
  const fileRefs = new Set<string>();
  const attachmentRefs = new Set<string>();
  const fileRe = /\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}\b/g;
  const highlights: string[] = [];
  const alerts: string[] = [];

  for (const m of messages) {
    if (m.senderKind === 'system') continue;
    for (const f of m.content.matchAll(fileRe)) {
      if (fileRefs.size < 40) fileRefs.add(f[0]);
    }
    if (m.attachments?.length) {
      for (const att of m.attachments) {
        if (attachmentRefs.size < 20) attachmentRefs.add(path.basename(att.replace(/^"|"$/g, '')));
      }
    }
    const roleTag = m.senderKind === 'human' ? '用户' : `@${m.senderName}`;
    // Extract first meaningful non-heading summary line and key bullet lines
    const lines = m.content
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('```'));
    const lead = lines.slice(0, 2).join(' / ');
    highlights.push(`- [#${m.seq} ${roleTag}] ${clipLine(lead || m.content, 200)}`);
    if (m.readOnlyViolation?.length) {
      alerts.push(`- [#${m.seq} @${m.senderName}] 只读越权告警：${m.readOnlyViolation.join(', ')}`);
    }
  }

  if (highlights.length) {
    sections.push(`### 关键讨论与角色结论（#${messages[0]?.seq ?? 0}–#${messages.at(-1)?.seq ?? 0}，共 ${messages.length} 条）\n${highlights.join('\n')}`);
  }
  if (fileRefs.size) {
    sections.push(`### 涉及文件路径\n${[...fileRefs].map(f => `- \`${f}\``).join('\n')}`);
  }
  if (attachmentRefs.size) {
    sections.push(`### 历史附件\n${[...attachmentRefs].map(a => `- ${a}`).join('\n')}`);
  }
  if (alerts.length) {
    sections.push(`### 防护与异常记录\n${alerts.join('\n')}`);
  }
  return sections.join('\n\n') || '（本段历史无有效正文消息）';
}

function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      fs.writeFileSync(file, content, 'utf8');
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      return;
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

async function readGitPorcelain(cwd: string): Promise<Set<string> | null> {
  // Fast-skip spawning git when directory is not inside a git worktree (avoids unnecessary subprocess latency).
  let cur = path.resolve(cwd);
  let hasGit = false;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) { hasGit = true; break; }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!hasGit) return null;
  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', 'status', '--porcelain=v1'], {
      cwd,
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    const out = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      if (line.trim()) out.add(line);
    }
    return out;
  } catch {
    return null;
  }
}

function diffGitPorcelain(before: Set<string>, after: Set<string>): string[] {
  const changed: string[] = [];
  for (const line of after) {
    if (!before.has(line)) {
      const file = line.slice(3).trim();
      if (file) changed.push(file);
    }
  }
  return changed;
}

interface QueuedDispatch {
  roomId: string;
  roleId: string;
  triggerId: string;
  triggerSeq: number;
  hop: number;
  chainPath: string[];
  reason?: string;
  enqueuedAt: number;
  isHuman: boolean;
}

interface ActiveDispatch {
  roomId: string;
  roleId: string;
  taskId: string;
  sessionId: string;
  triggerId: string;
  triggerSeq: number;
  hop: number;
  chainPath: string[];
  startedAt: number;
  prevDeliveredSeq: number;
  deliveredSeq: number;
  holdsWriteLock: boolean;
  gitBaseline: Set<string> | null;
  writeLockTouchedDuringRun: boolean;
  roleSnapshot: RoomMessageRoleSnapshot;
  epoch: number;
}

interface TriggerBudget {
  triggerId: string;
  turnsDispatched: number;
  startedAt: number;
}

interface RepoWriteLock {
  repoKey: string;
  roomId: string;
  roleId: string;
  sessionId: string | null;
  startedAt: number;
  releasing?: boolean; // true while awaiting async PTY exit after kill/stop/release
}

export interface RoomManagerDeps {
  stateDir: string;
  store: Store;
  sessions: SessionManager;
  availableAgents: () => AgentKind[];
  broadcast: (msg: ServerMsg) => void;
  getContexts: () => Record<string, SessionContext>;
  getQuotas: () => Partial<Record<AgentKind, QuotaInfo>>;
  getUsageDetail: (taskId: string) => TaskUsageDetail | null;
  getStreamSnapshot: (task: Task, session?: SessionInfo) => Promise<SessionStreamState>;
  resolvePermissionMode: (agent: AgentKind, override?: PermissionMode) => PermissionMode;
  resolveCliMeta: (agent: AgentKind) => ReturnType<typeof import('./cliRegistry.ts').getCliTool>;
  refreshGit: (projectId: string) => void;
  onBeforeDeleteTasks?: (taskIds: string[]) => void;
  onCleanupSession?: (sessionId: string) => void;
}

export function createRoomManager(deps: RoomManagerDeps) {
  const { stateDir, store, sessions, broadcast } = deps;

  const messageCache = new Map<string, RoomMessage[]>();
  const checkpointCache = new Map<string, RoomCheckpoint[]>();
  const dispatchQueues = new Map<string, QueuedDispatch[]>(); // `${roomId}:${roleId}` -> queue
  const startingMembers = new Set<string>(); // `${roomId}:${roleId}` synchronous guard against concurrent pumpQueues re-entrancy
  const armedBySession = new Map<string, ActiveDispatch>(); // sessionId -> active dispatch
  const repoWriteLocks = new Map<string, RepoWriteLock>(); // normRepoPath -> lock
  const triggerBudgets = new Map<string, TriggerBudget>(); // triggerId -> budget
  const lastRoleTriggerAt = new Map<string, number>(); // `${roomId}:${roleId}` -> ms
  const diagCache = new Map<string, { at: number; detail: TaskUsageDetail | null }>();
  const compactingRooms = new Set<string>(); // roomId mutex preventing concurrent compactRoom races
  const memberEpochs = new Map<string, number>(); // `${roomId}:${roleId}` -> monotonic epoch bumped on stop/pause/release/reset

  const roomDirOf = (roomId: string) => path.join(stateDir, 'rooms', roomId);
  const messagesFileOf = (roomId: string) => path.join(roomDirOf(roomId), 'messages.jsonl');
  const checkpointsFileOf = (roomId: string) => path.join(roomDirOf(roomId), 'checkpoints.jsonl');
  const transcriptFileOf = (roomId: string) => path.join(roomDirOf(roomId), 'transcript.md');
  const inboxDirOf = (roomId: string) => path.join(roomDirOf(roomId), 'inbox');
  const roleDirOf = (roomId: string, roleId: string) => path.join(roomDirOf(roomId), 'agy-roles', roleId);

  const queueKey = (roomId: string, roleId: string) => `${roomId}:${roleId}`;
  const getMemberEpoch = (roomId: string, roleId: string) => memberEpochs.get(queueKey(roomId, roleId)) ?? 0;
  const bumpMemberEpoch = (roomId: string, roleId: string) => {
    const key = queueKey(roomId, roleId);
    const next = (memberEpochs.get(key) ?? 0) + 1;
    memberEpochs.set(key, next);
    return next;
  };

  function pruneEphemeralMaps(now = Date.now()): void {
    for (const [k, v] of triggerBudgets) {
      if (now - v.startedAt > EPHEMERAL_TTL_MS) triggerBudgets.delete(k);
    }
    for (const [k, ts] of lastRoleTriggerAt) {
      if (now - ts > EPHEMERAL_TTL_MS) lastRoleTriggerAt.delete(k);
    }
    for (const [k, v] of diagCache) {
      if (now - v.at > 5 * 60_000) diagCache.delete(k);
    }
  }

  function pruneRoomInbox(roomId: string): void {
    const dir = inboxDirOf(roomId);
    try {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir)
        .map(name => {
          const full = path.join(dir, name);
          try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
        })
        .filter((x): x is { full: string; mtime: number } => Boolean(x));
      if (entries.length <= MAX_INBOX_FILES_PER_ROOM) return;
      entries.sort((a, b) => a.mtime - b.mtime);
      for (const old of entries.slice(0, entries.length - MAX_INBOX_FILES_PER_ROOM)) {
        try { fs.rmSync(old.full, { force: true }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  // ---- Disk Loaders / Appenders (messages.jsonl & checkpoints.jsonl are source of truth) ----

  function loadMessages(roomId: string): RoomMessage[] {
    const cached = messageCache.get(roomId);
    if (cached) return cached;
    const file = messagesFileOf(roomId);
    const list: RoomMessage[] = [];
    const seen = new Set<string>();
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as RoomMessage;
          if (msg && typeof msg.id === 'string' && !seen.has(msg.id)) {
            seen.add(msg.id);
            list.push(msg);
          }
        } catch { /* ignore truncated tail line from a hard crash */ }
      }
    }
    list.sort((a, b) => a.seq - b.seq);
    messageCache.set(roomId, list);
    return list;
  }

  function appendMessageToDisk(roomId: string, msg: RoomMessage): void {
    const dir = roomDirOf(roomId);
    fs.mkdirSync(dir, { recursive: true });
    const msgFile = messagesFileOf(roomId);
    let prefix = '';
    try {
      if (fs.existsSync(msgFile)) {
        const st = fs.statSync(msgFile);
        if (st.size > 0) {
          const fd = fs.openSync(msgFile, 'r');
          try {
            const buf = Buffer.alloc(1);
            fs.readSync(fd, buf, 0, 1, st.size - 1);
            if (buf[0] !== 0x0a) prefix = '\n';
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    } catch { /* ignore pre-check error */ }
    fs.appendFileSync(msgFile, prefix + JSON.stringify(msg) + '\n', 'utf8');
    // transcript.md is a derived human-readable mirror; never fail the authoritative message commit if mirror write fails.
    try {
      const time = new Date(msg.createdAt).toISOString();
      const tag = msg.senderKind === 'human' ? '用户' : msg.senderKind === 'system' ? '系统' : `@${msg.senderName}`;
      const att = msg.attachments?.length ? `\n附件：${msg.attachments.join(', ')}` : '';
      const entry = `\n## [#${msg.seq}] ${tag} (${time})\n${msg.content}${att}\n`;
      fs.appendFileSync(transcriptFileOf(roomId), entry, 'utf8');
    } catch { /* mirror write best-effort */ }
  }

  function loadCheckpoints(roomId: string): RoomCheckpoint[] {
    const cached = checkpointCache.get(roomId);
    if (cached) return cached;
    const file = checkpointsFileOf(roomId);
    const list: RoomCheckpoint[] = [];
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const cp = JSON.parse(trimmed) as RoomCheckpoint;
          if (cp && typeof cp.id === 'string') list.push(cp);
        } catch { /* ignore corrupted tail */ }
      }
    }
    list.sort((a, b) => a.upToSeq - b.upToSeq);
    checkpointCache.set(roomId, list);
    return list;
  }

  function appendCheckpointToDisk(roomId: string, cp: RoomCheckpoint): void {
    fs.mkdirSync(roomDirOf(roomId), { recursive: true });
    fs.appendFileSync(checkpointsFileOf(roomId), JSON.stringify(cp) + '\n', 'utf8');
  }

  // ---- Boot Initialization: Seed Default Roles & Reconcile Rooms ----

  function ensureRolesSeeded(): BotRole[] {
    const existing = store.roles();
    if (existing.length > 0) return existing;
    const defaults = buildDefaultRoles(deps.availableAgents());
    store.setRoles(defaults);
    return defaults;
  }

  function reconcileOnBoot(): void {
    ensureRolesSeeded();
    const liveSessions = new Set(sessions.list().filter(s => s.status !== 'exited').map(s => s.id));
    for (const room of store.rooms()) {
      const msgs = loadMessages(room.id);
      const cps = loadCheckpoints(room.id);
      const trueLastSeq = msgs.length ? msgs[msgs.length - 1].seq : 0;
      const latestCpSeq = cps.length ? cps[cps.length - 1].upToSeq : undefined;
      let dirty = room.lastSeq !== trueLastSeq || room.latestCheckpointUpToSeq !== latestCpSeq;
      const nextMembers: Record<string, RoomMemberState> = {};
      for (const [roleId, m] of Object.entries(room.members)) {
        const live = m.sessionId ? liveSessions.has(m.sessionId) : false;
        const nextStatus = live ? 'idle' : (m.sessionId ? 'exited' : 'idle');
        if (m.status !== nextStatus || m.queueDepth || m.queueReason) dirty = true;
        nextMembers[roleId] = {
          ...m,
          status: nextStatus,
          queueDepth: 0,
          queueReason: undefined,
          // Cap lastDeliveredSeq at trueLastSeq so crash between state & jsonl never skips messages
          lastDeliveredSeq: Math.min(m.lastDeliveredSeq ?? 0, trueLastSeq),
        };
      }
      if (dirty) {
        store.updateRoom({
          ...room,
          lastSeq: trueLastSeq,
          ...(latestCpSeq !== undefined ? { latestCheckpointUpToSeq: latestCpSeq } : {}),
          members: nextMembers,
        });
      }
    }
  }

  reconcileOnBoot();

  // ---- Room View Enrichment (Derived Repo Lock & External Write Warning) ----

  function repoKeyForRoom(room: ChatRoom): string | null {
    const proj = store.getProject(room.projectId);
    return proj ? normRepoPath(proj.path) : null;
  }

  function externalWriteWarningFor(room: ChatRoom): string | null {
    const proj = store.getProject(room.projectId);
    if (!proj) return null;
    const repoKey = normRepoPath(proj.path);
    const liveById = new Map(sessions.list().map(s => [s.id, s]));
    const busyExternal = store.tasks().filter(t => {
      if (t.roomId || t.phase === 'archived') return false;
      const tp = store.getProject(t.projectId);
      if (!tp || normRepoPath(tp.path) !== repoKey) return false;
      const s = t.sessionId ? liveById.get(t.sessionId) : undefined;
      return s?.status === 'working';
    });
    if (!busyExternal.length) return null;
    return `工作台另有 ${busyExternal.length} 个普通任务正在同仓库运行（如「${busyExternal[0].title}」），写角色修改文件时请注意冲突`;
  }

  function enrichRoom(room: ChatRoom): ChatRoom {
    const repoKey = repoKeyForRoom(room);
    const lock = repoKey ? repoWriteLocks.get(repoKey) : undefined;
    let writeLock: RoomWriteLockInfo | null = null;
    if (lock) {
      const sess = lock.sessionId ? sessions.list().find(s => s.id === lock.sessionId) : undefined;
      const holderRoom = store.getRoom(lock.roomId);
      const stalled = Boolean(lock.releasing || (sess && (sess.status === 'needs_you' || sess.blocked || sess.limit || sess.hasTerminalDraft)));
      writeLock = {
        roleId: lock.roleId,
        roomId: lock.roomId,
        roomTitle: holderRoom?.title,
        sessionId: lock.sessionId,
        startedAt: lock.startedAt,
        stalled,
      };
    }
    const members: Record<string, RoomMemberState> = {};
    for (const [roleId, m] of Object.entries(room.members)) {
      const q = dispatchQueues.get(queueKey(room.id, roleId)) ?? [];
      members[roleId] = { ...m, queueDepth: q.length };
    }
    return {
      ...room,
      members,
      writeLock,
      externalWriteWarning: externalWriteWarningFor(room),
    };
  }

  function emitRoom(room: ChatRoom): ChatRoom {
    const enriched = enrichRoom(room);
    broadcast({ t: 'room', room: enriched });
    return enriched;
  }

  function persistAndEmitRoom(room: ChatRoom): ChatRoom {
    store.updateRoom(room);
    return emitRoom(room);
  }

  function emitRepoRooms(repoKey: string, excludeRoomId?: string): void {
    for (const r of store.rooms()) {
      if (excludeRoomId && r.id === excludeRoomId) continue;
      if (repoKeyForRoom(r) === repoKey) emitRoom(r);
    }
  }

  function releaseRepoLockIfOwned(
    repoKey: string | null | undefined,
    roomId: string,
    roleId: string,
    opts?: { allowReleasing?: boolean },
  ): boolean {
    if (!repoKey) return false;
    const lock = repoWriteLocks.get(repoKey);
    if (!lock || lock.roomId !== roomId || lock.roleId !== roleId) return false;
    if (lock.releasing && !opts?.allowReleasing) return false;
    repoWriteLocks.delete(repoKey);
    emitRepoRooms(repoKey, roomId);
    return true;
  }

  // Kills a live lock-holding PTY and holds the lock in `releasing: true` until the PTY actually exits
  // (preventing async Windows ConPTY exit windows from letting the next writer run concurrently).
  function killAndReleaseRepoLock(
    repoKey: string | null | undefined,
    roomId: string,
    roleId: string,
    sessionId: string | null | undefined,
  ): { killed: boolean; releasedImmediately: boolean } {
    let killed = false;
    if (sessionId) {
      const sess = sessions.list().find(s => s.id === sessionId);
      if (sess && sess.status !== 'exited') {
        sessions.kill(sessionId);
        killed = true;
      }
    }
    if (!repoKey) return { killed, releasedImmediately: false };
    const lock = repoWriteLocks.get(repoKey);
    if (!lock || lock.roomId !== roomId || lock.roleId !== roleId) {
      return { killed, releasedImmediately: false };
    }
    const stillAlive = Boolean(sessionId && sessions.list().some(s => s.id === sessionId && s.status !== 'exited'));
    if (stillAlive) {
      lock.releasing = true;
      lock.sessionId = sessionId ?? lock.sessionId;
      emitRepoRooms(repoKey);
      return { killed, releasedImmediately: false };
    }
    repoWriteLocks.delete(repoKey);
    emitRepoRooms(repoKey, roomId);
    return { killed, releasedImmediately: true };
  }

  function teardownMemberSession(
    roomId: string,
    roleId: string,
    member: RoomMemberState,
    opts: { archiveTask: boolean; removeTasks: boolean },
  ): string[] {
    const room = store.getRoom(roomId);
    const repoKey = room ? repoKeyForRoom(room) : null;
    dispatchQueues.delete(queueKey(roomId, roleId));

    const retired = [...(member.retiredTaskIds ?? [])];
    const seenSids = new Set<string>();
    const removeWaits: Array<Promise<unknown>> = [];
    const liveBeforeRemove = new Set(sessions.list().filter(s => s.status !== 'exited').map(s => s.id));
    bumpMemberEpoch(roomId, roleId);

    const cleanupSid = (sid: string | null | undefined, removeSession: boolean) => {
      if (!sid || seenSids.has(sid)) return;
      seenSids.add(sid);
      armedBySession.delete(sid);
      sessions.dropQueued(sid);
      if (removeSession) {
        deps.onCleanupSession?.(sid);
        const p = sessions.remove(sid);
        if (liveBeforeRemove.has(sid) && p && typeof (p as Promise<unknown>).then === 'function') {
          removeWaits.push(p as Promise<unknown>);
        }
      } else {
        sessions.kill(sid);
      }
    };

    if (opts.removeTasks) {
      const allTaskIds = [member.taskId, ...(member.retiredTaskIds ?? [])].filter((x): x is string => Boolean(x));
      if (allTaskIds.length) deps.onBeforeDeleteTasks?.(allTaskIds);
      for (const tid of allTaskIds) {
        const t = store.getTask(tid);
        if (t?.sessionId) cleanupSid(t.sessionId, true);
        if (t) {
          store.removeTask(tid);
          broadcast({ t: 'task-removed', id: tid });
        }
        diagCache.delete(tid);
      }
      if (member.sessionId) cleanupSid(member.sessionId, true);
      if (repoKey) {
        const lock = repoWriteLocks.get(repoKey);
        if (lock && lock.roomId === roomId && lock.roleId === roleId) {
          if (removeWaits.length > 0) {
            lock.releasing = true;
            emitRepoRooms(repoKey);
            void Promise.allSettled(removeWaits).then(() => {
              if (repoWriteLocks.get(repoKey) === lock) {
                repoWriteLocks.delete(repoKey);
                emitRepoRooms(repoKey);
                void pumpQueues();
              }
            });
          } else {
            releaseRepoLockIfOwned(repoKey, roomId, roleId, { allowReleasing: true });
          }
        }
      }
      return [];
    }

    if (member.taskId) {
      const oldTask = store.getTask(member.taskId);
      if (oldTask) {
        cleanupSid(oldTask.sessionId, false);
        if (opts.archiveTask && oldTask.phase !== 'archived') {
          const archivedTask: Task = { ...oldTask, phase: 'archived', phaseSince: Date.now() };
          store.updateTask(archivedTask);
          broadcast({ t: 'task', task: archivedTask });
        }
      }
      if (!retired.includes(member.taskId)) retired.push(member.taskId);
    }
    if (member.sessionId) cleanupSid(member.sessionId, false);
    killAndReleaseRepoLock(repoKey, roomId, roleId, member.sessionId);
    return retired;
  }

  function addSystemMessage(roomId: string, content: string, triggerId = 'system'): RoomMessage | null {
    const room = store.getRoom(roomId);
    if (!room) return null;
    const msgs = loadMessages(room.id);
    const seq = room.lastSeq + 1;
    const msg: RoomMessage = {
      id: crypto.randomUUID(),
      roomId: room.id,
      seq,
      senderKind: 'system',
      senderName: '系统护栏',
      content,
      mentions: [],
      triggerId,
      hop: 0,
      createdAt: Date.now(),
    };
    msgs.push(msg);
    appendMessageToDisk(room.id, msg);
    const updated: ChatRoom = { ...room, lastSeq: seq, updatedAt: msg.createdAt };
    persistAndEmitRoom(updated);
    broadcast({ t: 'room-message', roomId: room.id, message: msg });
    return msg;
  }

  // ---- Role CRUD ----

  function listRoles(): BotRole[] {
    return ensureRolesSeeded();
  }

  function validateRoleInput(b: CreateRoleBody | UpdateRoleBody, existingId?: string) {
    const name = typeof b.name === 'string' ? b.name.trim() : undefined;
    if (name !== undefined) {
      if (!name || [...name].length > 32) throw new RoomError(400, '职位名称须为 1–32 个字符');
      if (/[@\r\n]/.test(name)) throw new RoomError(400, '职位名称不能包含 @ 或换行符');
      const dup = store.roles().find(r => r.id !== existingId && r.name.toLowerCase() === name.toLowerCase());
      if (dup) throw new RoomError(409, `已存在同名职位「${dup.name}」`);
    }
    if (b.agent !== undefined) {
      if (typeof b.agent !== 'string' || !b.agent.trim() || !/^[a-zA-Z0-9._-]{1,48}$/.test(b.agent.trim())) {
        throw new RoomError(400, '必须绑定有效 CLI 智能体');
      }
      if (!isRoomSupportedAgent(b.agent.trim())) {
        throw new RoomError(400, `群聊大厅暂仅支持深度适配 CLI（claude / codex / agy），不支持通用 CLI：${b.agent.trim()}`);
      }
    }
    const targetAgent = (typeof b.agent === 'string' && b.agent.trim())
      || (existingId ? store.getRole(existingId)?.agent : undefined)
      || 'agy';
    if (b.model !== undefined && b.model !== '') {
      if (!isValidModelForAgent(targetAgent, b.model)) {
        throw new RoomError(400, `无效的模型标识：${String(b.model)}`);
      }
    }
    if (b.reasoningEffort !== undefined && b.reasoningEffort !== '') {
      if (!isValidEffortForAgent(targetAgent, b.reasoningEffort)) {
        throw new RoomError(400, `当前 CLI 不支持该推理等级：${String(b.reasoningEffort)}`);
      }
    }
  }

  function createRole(b: CreateRoleBody): BotRole {
    ensureRolesSeeded();
    if (!b || typeof b.name !== 'string' || !b.name.trim()) throw new RoomError(400, '职位名称不能为空');
    if (typeof b.systemPrompt !== 'string' || !b.systemPrompt.trim()) throw new RoomError(400, '角色提示词不能为空');
    if (typeof b.agent !== 'string' || !b.agent.trim()) throw new RoomError(400, '请选择绑定的 CLI');
    validateRoleInput(b);
    const now = Date.now();
    const baseSlug = b.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'role';
    let id = baseSlug;
    let n = 2;
    while (store.getRole(id)) id = `${baseSlug}-${n++}`;
    const rawEffort = typeof b.reasoningEffort === 'string' && b.reasoningEffort.trim() && isValidReasoningEffort(b.reasoningEffort.trim())
      ? (b.reasoningEffort.trim() as ReasoningEffort)
      : undefined;
    const role: BotRole = {
      id,
      name: b.name.trim(),
      avatar: (typeof b.avatar === 'string' && b.avatar.trim()) || 'bot',
      color: (typeof b.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(b.color.trim()))
        ? b.color.trim()
        : TASK_COLORS[store.roles().length % TASK_COLORS.length],
      description: typeof b.description === 'string' ? b.description.trim().slice(0, 160) : '',
      systemPrompt: b.systemPrompt.trim(),
      agent: b.agent.trim(),
      ...(typeof b.model === 'string' && b.model.trim() ? { model: b.model.trim() } : {}),
      ...(rawEffort ? { reasoningEffort: rawEffort } : {}),
      readOnly: b.readOnly === true,
      ...(b.permissionMode === 'normal' || b.permissionMode === 'full' ? { permissionMode: b.permissionMode } : {}),
      builtin: false,
      createdAt: now,
      updatedAt: now,
    };
    store.upsertRole(role);
    broadcast({ t: 'role', role });
    return role;
  }

  function updateRole(id: string, b: UpdateRoleBody): BotRole {
    ensureRolesSeeded();
    const old = store.getRole(id);
    if (!old) throw new RoomError(404, '职位不存在');
    validateRoleInput(b, id);
    const nextAgent = typeof b.agent === 'string' && b.agent.trim() ? b.agent.trim() : old.agent;
    const rawModel = b.model !== undefined ? (typeof b.model === 'string' ? b.model.trim() : '') : (old.model ?? '');
    if (rawModel && !isValidModelForAgent(nextAgent, rawModel)) {
      throw new RoomError(400, `无效的模型标识：${rawModel}`);
    }
    const rawEffortStr = b.reasoningEffort !== undefined
      ? (typeof b.reasoningEffort === 'string' ? b.reasoningEffort.trim() : '')
      : (old.reasoningEffort ?? '');
    if (rawEffortStr && !isValidEffortForAgent(nextAgent, rawEffortStr)) {
      throw new RoomError(400, `当前 CLI 不支持该推理等级：${rawEffortStr}`);
    }
    const nextEffort = rawEffortStr ? (rawEffortStr as ReasoningEffort) : undefined;
    const role: BotRole = {
      ...old,
      name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : old.name,
      avatar: typeof b.avatar === 'string' && b.avatar.trim() ? b.avatar.trim() : old.avatar,
      color: typeof b.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(b.color.trim()) ? b.color.trim() : old.color,
      description: typeof b.description === 'string' ? b.description.trim().slice(0, 160) : old.description,
      systemPrompt: typeof b.systemPrompt === 'string' && b.systemPrompt.trim() ? b.systemPrompt.trim() : old.systemPrompt,
      agent: nextAgent,
      readOnly: typeof b.readOnly === 'boolean' ? b.readOnly : old.readOnly,
      ...(rawModel ? { model: rawModel } : { model: undefined }),
      ...(nextEffort ? { reasoningEffort: nextEffort } : { reasoningEffort: undefined }),
      ...(b.permissionMode === 'normal' || b.permissionMode === 'full' ? { permissionMode: b.permissionMode } : {}),
      updatedAt: Date.now(),
    };
    if (!rawModel) delete role.model;
    if (!nextEffort) delete role.reasoningEffort;
    store.upsertRole(role);
    broadcast({ t: 'role', role });
    // If security-sensitive or runtime binding fields changed, invalidate idle sessions immediately so no stale session lingers.
    const runtimeChanged = old.agent !== role.agent
      || old.readOnly !== role.readOnly
      || (old.model ?? '') !== (role.model ?? '')
      || (old.reasoningEffort ?? '') !== (role.reasoningEffort ?? '')
      || (old.permissionMode ?? '') !== (role.permissionMode ?? '')
      || old.systemPrompt !== role.systemPrompt;
    if (runtimeChanged) {
      for (const room of store.rooms()) {
        const m = room.members[id];
        if (!m || !m.sessionId) continue;
        if (m.status === 'working' || m.status === 'needs_you' || startingMembers.has(queueKey(room.id, id))) continue;
        const retired = teardownMemberSession(room.id, id, m, { archiveTask: true, removeTasks: false });
        persistAndEmitRoom({
          ...room,
          members: {
            ...room.members,
            [id]: {
              ...m,
              taskId: null,
              sessionId: null,
              launchFingerprint: undefined,
              retiredTaskIds: retired,
              lastDeliveredSeq: 0,
              status: 'idle',
              queueReason: undefined,
            },
          },
          updatedAt: Date.now(),
        });
      }
    }
    return role;
  }

  function deleteRole(id: string): void {
    ensureRolesSeeded();
    if (!store.getRole(id)) throw new RoomError(404, '职位不存在');
    // Phase 1: validate ALL rooms first so partial mutations never occur on 409
    const affectedRooms = store.rooms().filter(room => Boolean(room.members[id]));
    for (const room of affectedRooms) {
      const m = room.members[id];
      const repoKey = repoKeyForRoom(room);
      const holdsLock = Boolean(repoKey && repoWriteLocks.get(repoKey)?.roomId === room.id && repoWriteLocks.get(repoKey)?.roleId === id);
      if (m.status === 'working' || m.status === 'needs_you' || startingMembers.has(queueKey(room.id, id)) || holdsLock) {
        throw new RoomError(409, `职位正在群聊「${room.title}」中执行或等待确认，请先停止该成员或暂停群聊后再删除`);
      }
    }
    // Phase 2: cleanly teardown sessions/tasks and remove from every room
    for (const room of affectedRooms) {
      const m = room.members[id];
      teardownMemberSession(room.id, id, m, { archiveTask: false, removeTasks: true });
      const latest = store.getRoom(room.id);
      if (!latest || !latest.members[id]) continue;
      const nextMembers = { ...latest.members };
      delete nextMembers[id];
      persistAndEmitRoom({ ...latest, members: nextMembers, updatedAt: Date.now() });
    }
    store.removeRole(id);
    broadcast({ t: 'role-removed', id });
  }

  function resetDefaultRoles(): BotRole[] {
    const custom = store.roles().filter(r => !r.builtin);
    const defaults = buildDefaultRoles(deps.availableAgents());
    const merged = [...defaults, ...custom.filter(c => !defaults.some(d => d.id === c.id))];
    store.setRoles(merged);
    for (const r of merged) broadcast({ t: 'role', role: r });
    return merged;
  }

  // ---- Room CRUD ----

  function listRooms(): ChatRoom[] {
    return store.rooms().map(enrichRoom);
  }

  function getRoom(id: string): ChatRoom {
    const r = store.getRoom(id);
    if (!r) throw new RoomError(404, '群聊大厅不存在');
    return enrichRoom(r);
  }

  function makeMemberState(roleId: string): RoomMemberState {
    return {
      roleId,
      taskId: null,
      sessionId: null,
      retiredTaskIds: [],
      lastDeliveredSeq: 0,
      contextResetAtSeq: 0,
      turnCount: 0,
      status: 'idle',
      queueDepth: 0,
    };
  }

  function createRoom(b: CreateRoomBody): ChatRoom {
    ensureRolesSeeded();
    const project = typeof b.projectId === 'string' ? store.getProject(b.projectId) : undefined;
    if (!project) throw new RoomError(400, '所属项目不存在');
    const roleIds = Array.isArray(b.roleIds) ? [...new Set(b.roleIds.filter(x => typeof x === 'string' && store.getRole(x)))] : [];
    if (roleIds.length === 0) throw new RoomError(400, '请至少选择 1 位职位成员加入群聊大厅');
    const now = Date.now();
    const usedTitles = new Set(store.rooms().filter(r => r.projectId === project.id).map(r => r.title));
    let title = typeof b.title === 'string' ? b.title.trim().slice(0, 60) : '';
    if (!title) {
      let n = 1;
      while (usedTitles.has(`${project.name} 群聊 #${n}`)) n++;
      title = `${project.name} 群聊 #${n}`;
    }
    const members: Record<string, RoomMemberState> = {};
    for (const rid of roleIds) members[rid] = makeMemberState(rid);
    const room: ChatRoom = {
      id: crypto.randomUUID(),
      projectId: project.id,
      title,
      members,
      guard: sanitizeGuardConfig(b.guard),
      lastSeq: 0,
      paused: false,
      createdAt: now,
      updatedAt: now,
    };
    fs.mkdirSync(roomDirOf(room.id), { recursive: true });
    store.addRoom(room);
    messageCache.set(room.id, []);
    checkpointCache.set(room.id, []);
    return emitRoom(room);
  }

  function updateRoom(id: string, b: UpdateRoomBody): ChatRoom {
    const old = store.getRoom(id);
    if (!old) throw new RoomError(404, '群聊大厅不存在');
    const nextMembers: Record<string, RoomMemberState> = { ...old.members };
    if (Array.isArray(b.roleIds)) {
      const valid = [...new Set(b.roleIds.filter(x => typeof x === 'string' && store.getRole(x)))];
      if (valid.length === 0) throw new RoomError(400, '群聊大厅至少保留 1 位职位成员');
      for (const rid of valid) {
        if (!nextMembers[rid]) nextMembers[rid] = makeMemberState(rid);
      }
      for (const rid of Object.keys(nextMembers)) {
        if (!valid.includes(rid)) {
          const m = nextMembers[rid];
          const repoKey = repoKeyForRoom(old);
          const holdsLock = Boolean(repoKey && repoWriteLocks.get(repoKey)?.roomId === id && repoWriteLocks.get(repoKey)?.roleId === rid);
          if (m.status === 'working' || m.status === 'needs_you' || startingMembers.has(queueKey(id, rid)) || holdsLock) {
            throw new RoomError(409, '不能移除正在执行或等待确认的职位成员，请先停止该成员');
          }
        }
      }
      for (const rid of Object.keys(nextMembers)) {
        if (!valid.includes(rid)) {
          teardownMemberSession(id, rid, nextMembers[rid], { archiveTask: false, removeTasks: true });
          delete nextMembers[rid];
        }
      }
    }
    const next: ChatRoom = {
      ...old,
      title: typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 60) : old.title,
      members: nextMembers,
      guard: b.guard ? sanitizeGuardConfig(b.guard, old.guard) : old.guard,
      archived: typeof b.archived === 'boolean' ? b.archived : old.archived,
      updatedAt: Date.now(),
    };
    return persistAndEmitRoom(next);
  }

  function deleteRoom(id: string): void {
    const room = store.getRoom(id);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    pauseRoom(id, true);
    const latest = store.getRoom(id) ?? room;
    // Scan usage before dropping room member tasks, then cleanly teardown all sessions/tasks/locks
    const allTaskIds: string[] = [];
    for (const m of Object.values(latest.members)) {
      if (m.taskId) allTaskIds.push(m.taskId);
      if (m.retiredTaskIds?.length) allTaskIds.push(...m.retiredTaskIds);
    }
    if (allTaskIds.length) deps.onBeforeDeleteTasks?.(allTaskIds);
    for (const [roleId, m] of Object.entries(latest.members)) {
      teardownMemberSession(id, roleId, m, { archiveTask: false, removeTasks: true });
    }
    store.removeRoom(id);
    messageCache.delete(id);
    checkpointCache.delete(id);
    compactingRooms.delete(id);
    try { fs.rmSync(roomDirOf(id), { recursive: true, force: true }); } catch { /* ignore */ }
    broadcast({ t: 'room-removed', id });
    void pumpQueues();
  }

  function cleanupProjectRooms(projectId: string): void {
    const list = store.rooms().filter(r => r.projectId === projectId);
    for (const r of list) {
      pauseRoom(r.id, true);
      const repoKey = repoKeyForRoom(r);
      if (repoKey && repoWriteLocks.get(repoKey)?.roomId === r.id) {
        repoWriteLocks.delete(repoKey);
      }
      messageCache.delete(r.id);
      checkpointCache.delete(r.id);
      compactingRooms.delete(r.id);
      try { fs.rmSync(roomDirOf(r.id), { recursive: true, force: true }); } catch { /* ignore */ }
      broadcast({ t: 'room-removed', id: r.id });
    }
  }

  // ---- Messages & Checkpoints Queries ----

  function getRoomHistory(roomId: string): { messages: RoomMessage[]; checkpoints: RoomCheckpoint[] } {
    if (!store.getRoom(roomId)) throw new RoomError(404, '群聊大厅不存在');
    return {
      messages: loadMessages(roomId),
      checkpoints: loadCheckpoints(roomId),
    };
  }

  // ---- Context Assembly & Zero-Truncation Inbox Spillover ----

  function buildRoleInstructions(room: ChatRoom, role: BotRole): string {
    const rosterLines = Object.keys(room.members)
      .map(rid => store.getRole(rid))
      .filter((r): r is BotRole => Boolean(r))
      .map(r => `- @${r.name}（${r.id}，${r.readOnly ? '只读' : '可写'}，${r.agent}${r.model ? `/${r.model}` : ''}）：${r.description || '团队成员'}`);

    const readOnlyRule = role.readOnly
      ? '- **严格只读约束**：你是只读角色，严禁编辑、创建、删除或写入任何项目文件，严禁执行会修改仓库或环境的命令。'
      : '- **工程修改规范**：你是可写角色，修改代码前先确认上下文，尽量保持最小必要改动并验证关键检查。';

    const handoffRule = room.guard.allowAgentHandoff
      ? '- **受控交棒协议**：正文提到其他角色名不会自动触发他们。只有确实需要另一位成员接力时，才在回复最后单独起一行写 `[[HANDOFF:@角色名]] 一句话交接说明`（禁止自交棒、禁止循环互踢）。'
      : '- **交棒说明**：当前群聊已关闭自动接力，你只需完成自己职责并直接回复用户；如需建议下一步找谁，可在末尾正常说明（系统不会自动触发死循环）。';

    return [
      `${ROOM_SYSTEM_PREFIX} · 角色设定]`,
      `你当前在 Shoal 多 Agent 共享群聊大厅「${room.title}」中担任 **@${role.name}**。`,
      '',
      '## 你的核心职责',
      role.systemPrompt,
      '',
      '## 群聊成员花名册',
      ...rosterLines,
      '',
      '## 群聊协作纪律',
      readOnlyRule,
      handoffRule,
      '- 严禁在终端调用 `shoal delegate` / `shoal send` / `shoal ask`（服务端已禁用），所有协作均通过群聊回复完成。',
      '- 回复面向人类和同群成员，直接给结论、证据和改动摘要，避免无意义的寒暄复读。',
    ].join('\n');
  }

  function formatRoomMsgForBot(m: RoomMessage): string {
    const who = m.senderKind === 'human' ? '用户' : m.senderKind === 'system' ? '系统' : `@${m.senderName}`;
    const att = m.attachments?.length ? `\n[附件] ${m.attachments.join(' ')}` : '';
    return `### [#${m.seq}] ${who}\n${m.content}${att}`;
  }

  function buildDispatchPayload(opts: {
    room: ChatRoom;
    project: Project;
    role: BotRole;
    member: RoomMemberState;
    dispatch: QueuedDispatch;
    isColdStart: boolean;
    includeInlineRolePrompt: boolean;
  }): { prompt: string; deliveredSeq: number; inboxFile?: string } {
    const { room, role, member, dispatch, isColdStart, includeInlineRolePrompt } = opts;
    // Include any new messages produced while this bot waited in queue (e.g. an earlier write-locked bot's reply).
    const targetSeq = Math.max(dispatch.triggerSeq, room.lastSeq);
    const allMsgs = loadMessages(room.id).filter(m => m.seq <= targetSeq);
    const checkpoints = loadCheckpoints(room.id);
    const latestCp = checkpoints.length ? checkpoints[checkpoints.length - 1] : null;
    const triggerMsg = allMsgs.find(m => m.seq === dispatch.triggerSeq);
    const transcriptPath = transcriptFileOf(room.id);

    const parts: string[] = [];
    parts.push(`${ROOM_SYSTEM_PREFIX}「${room.title}」· 本轮触发 #${dispatch.triggerSeq}]`);

    if (includeInlineRolePrompt) {
      parts.push(`## 角色身份与约束\n${buildRoleInstructions(room, role)}`);
    }

    if (isColdStart) {
      const startAfterSeq = Math.max(latestCp?.upToSeq ?? 0, member.contextResetAtSeq ?? 0);
      if (latestCp) {
        parts.push(`## 群聊历史压缩摘要（已涵盖 #1–#${latestCp.upToSeq}，共 ${latestCp.sourceMessagesCount} 条）\n${latestCp.summary}`);
      }
      const recent = allMsgs.filter(m => m.seq > startAfterSeq);
      // Fit full messages newest-first within ROOM_INITIAL_TOKEN_BUDGET; never silently drop older messages without archive pointer
      let budget = ROOM_INITIAL_TOKEN_BUDGET;
      const kept: RoomMessage[] = [];
      for (let i = recent.length - 1; i >= 0; i--) {
        const formatted = formatRoomMsgForBot(recent[i]);
        const cost = estimateTokens(formatted);
        if (kept.length > 0 && budget - cost < 0) break;
        budget -= cost;
        kept.push(recent[i]);
      }
      kept.reverse();
      const omittedCount = recent.length - kept.length;
      if (omittedCount > 0) {
        const omitted = recent.slice(0, omittedCount);
        const tailOmitted = omitted.slice(-MAX_OMITTED_INDEX_LINES);
        const hiddenEarlier = omittedCount - tailOmitted.length;
        const indexLines = tailOmitted.map(m => `- #${m.seq} ${m.senderKind === 'human' ? '用户' : `@${m.senderName}`}: ${clipLine(m.content, 90)}`);
        const headerExtra = hiddenEarlier > 0 ? `（仅列最近 ${tailOmitted.length} 条，另有更早 ${hiddenEarlier} 条见归档）` : '';
        parts.push(
          `## 较早消息索引（共 ${omittedCount} 条${headerExtra}；完整原文归档于 ${transcriptPath}，需要任何细节可直接读取）\n${indexLines.join('\n')}`,
        );
      }
      if (kept.length > 0) {
        parts.push(`## 群聊完整消息记录（#${kept[0].seq}–#${kept[kept.length - 1].seq}）\n${kept.map(formatRoomMsgForBot).join('\n\n')}`);
      }
    } else {
      // Warm follow-up: ONLY complete delta in (lastDeliveredSeq, targetSeq], excluding this session's own bot replies so
      // concurrent messages from other bots/humans arriving mid-turn are NEVER skipped!
      const delta = allMsgs.filter(m =>
        m.seq > member.lastDeliveredSeq
        && m.seq <= targetSeq
        && !(m.senderKind === 'bot' && m.roleId === role.id && member.sessionId && m.sessionId === member.sessionId),
      );
      if (delta.length > 0) {
        parts.push(
          `## 自你上次发言后的群聊新增完整消息（#${delta[0].seq}–#${delta[delta.length - 1].seq}，共 ${delta.length} 条）\n${delta.map(formatRoomMsgForBot).join('\n\n')}`,
        );
      } else if (triggerMsg) {
        parts.push(`## 本轮触发消息\n${formatRoomMsgForBot(triggerMsg)}`);
      }
    }

    const focusNote = dispatch.reason
      ? `本轮由接力/手动触发指定你（@${role.name}）处理：${dispatch.reason}`
      : `请以 @${role.name}（${role.readOnly ? '只读' : '可写'}）身份响应上述最新群聊消息 #${dispatch.triggerSeq}（已同步至最新 #${targetSeq}），完整、直接给出你的回答。`;
    parts.push(`## 本轮指令\n${focusNote}\n（如需追溯更早历史原文，完整群聊归档路径：${transcriptPath}）`);

    const fullPayload = parts.join('\n\n');
    const bytes = Buffer.byteLength(fullPayload, 'utf8');
    if (bytes <= ROOM_INBOX_SPILLOVER_BYTES) {
      return { prompt: fullPayload, deliveredSeq: targetSeq };
    }

    // Unified spillover to room inbox file so Windows ConPTY never truncates or chokes on large context
    const inboxFile = path.join(inboxDirOf(room.id), `${role.id}-seq-${targetSeq}-${Date.now()}.md`);
    atomicWrite(inboxFile, fullPayload);
    pruneRoomInbox(room.id);
    const shortPrompt = [
      `${ROOM_SYSTEM_PREFIX}「${room.title}」· #${targetSeq}]`,
      `本轮完整上下文共 ${bytes} 字节，已无损写入文件：${inboxFile}`,
      `请立即完整读取该文件，并严格按其中的角色设定与本轮指令直接回复（@${role.name}，${role.readOnly ? '只读禁止改文件' : '可写'}）。`,
    ].join('\n');
    return { prompt: shortPrompt, deliveredSeq: targetSeq, inboxFile };
  }

  // ---- Scheduler, Repo Write Lock & Dispatch Execution ----

  function enqueueDispatch(item: QueuedDispatch): { accepted: boolean; reason?: string } {
    const key = queueKey(item.roomId, item.roleId);
    const q = dispatchQueues.get(key) ?? [];
    if (q.length >= MAX_QUEUE_PER_ROLE) {
      return { accepted: false, reason: `角色队列已满（上限 ${MAX_QUEUE_PER_ROLE} 条），已拒绝追加以防积压` };
    }
    q.push(item);
    dispatchQueues.set(key, q);
    const room = store.getRoom(item.roomId);
    if (
      room
      && room.members[item.roleId]
      && room.members[item.roleId].status !== 'working'
      && room.members[item.roleId].status !== 'needs_you'
    ) {
      const role = store.getRole(item.roleId);
      const repoKey = repoKeyForRoom(room);
      const locked = Boolean(role && needsRepoWriteLock(role) && repoKey && repoWriteLocks.has(repoKey));
      const nextMembers = {
        ...room.members,
        [item.roleId]: {
          ...room.members[item.roleId],
          status: 'queued' as const,
          queueReason: locked ? ('write_lock' as const) : ('busy' as const),
        },
      };
      persistAndEmitRoom({ ...room, members: nextMembers });
    }
    void pumpQueues(item.roomId);
    return { accepted: true };
  }

  async function pumpQueues(preferredRoomId?: string): Promise<void> {
    const rooms = store.rooms().filter(r => !r.paused && !r.archived);
    if (preferredRoomId) {
      rooms.sort((a, b) => (a.id === preferredRoomId ? -1 : b.id === preferredRoomId ? 1 : 0));
    }
    for (const room of rooms) {
      const repoKey = repoKeyForRoom(room);
      if (!repoKey) continue;
      for (const roleId of Object.keys(room.members)) {
        const key = queueKey(room.id, roleId);
        const q = dispatchQueues.get(key);
        if (!q || q.length === 0) continue;
        const member = room.members[roleId];
        if (!member || member.status === 'working' || member.status === 'needs_you' || startingMembers.has(key)) continue;
        // Drop queued auto-handoffs if allowAgentHandoff was turned off while they waited in queue
        if (!room.guard.allowAgentHandoff && !q[0].isHuman) {
          q.shift();
          if (q.length === 0) dispatchQueues.delete(key);
          continue;
        }
        // If user manually triggered a turn inside the embedded terminal, wait for the underlying PTY to go idle before dispatching.
        if (member.sessionId) {
          const liveSess = sessions.list().find(s => s.id === member.sessionId && s.status !== 'exited');
          if (liveSess && liveSess.status === 'working') {
            if (member.status !== 'queued' || member.queueReason !== 'busy') {
              const cur = store.getRoom(room.id);
              if (cur && cur.members[roleId]) {
                persistAndEmitRoom({
                  ...cur,
                  members: { ...cur.members, [roleId]: { ...cur.members[roleId], status: 'queued', queueReason: 'busy' } },
                });
              }
            }
            continue;
          }
        }
        const role = store.getRole(roleId);
        if (!role) {
          dispatchQueues.delete(key);
          continue;
        }
        const requiresLock = needsRepoWriteLock(role);
        if (requiresLock && repoWriteLocks.has(repoKey)) {
          if (member.status !== 'queued' || member.queueReason !== 'write_lock') {
            const cur = store.getRoom(room.id);
            if (cur && cur.members[roleId]) {
              persistAndEmitRoom({
                ...cur,
                members: { ...cur.members, [roleId]: { ...cur.members[roleId], status: 'queued', queueReason: 'write_lock' } },
              });
            }
          }
          continue;
        }
        const nextDispatch = q.shift()!;
        if (q.length === 0) dispatchQueues.delete(key);
        startingMembers.add(key);
        if (requiresLock) {
          repoWriteLocks.set(repoKey, {
            repoKey,
            roomId: room.id,
            roleId: role.id,
            sessionId: member.sessionId,
            startedAt: Date.now(),
          });
          for (const active of armedBySession.values()) {
            const ar = store.getRoom(active.roomId);
            if (ar && repoKeyForRoom(ar) === repoKey) active.writeLockTouchedDuringRun = true;
          }
          emitRepoRooms(repoKey, room.id);
        }
        void startMemberDispatch(room.id, role, nextDispatch, repoKey, requiresLock)
          .finally(() => { startingMembers.delete(key); });
      }
    }
  }

  async function startMemberDispatch(
    roomId: string,
    role: BotRole,
    dispatch: QueuedDispatch,
    repoKey: string,
    requiresLock: boolean,
  ): Promise<void> {
    const releaseAndPump = () => {
      if (requiresLock) releaseRepoLockIfOwned(repoKey, roomId, role.id);
      void pumpQueues();
    };

    const room = store.getRoom(roomId);
    if (!room || room.paused || room.archived) {
      releaseAndPump();
      return;
    }
    const project = store.getProject(room.projectId);
    const member = room.members[role.id];
    if (!project || !member) {
      releaseAndPump();
      return;
    }

    if (!isRoomSupportedAgent(role.agent) || !deps.availableAgents().includes(role.agent)) {
      if (requiresLock) releaseRepoLockIfOwned(repoKey, roomId, role.id);
      const errMsg = !isRoomSupportedAgent(role.agent)
        ? `职位 @${role.name} 绑定的通用 CLI（${role.agent}）缺少生命周期回调，请在职位管理中切换为 claude / codex / agy`
        : `职位 @${role.name} 绑定的 CLI（${role.agent}）当前不可用，请在职位管理中切换 CLI`;
      persistAndEmitRoom({
        ...room,
        members: { ...room.members, [role.id]: { ...member, status: 'error', lastError: errMsg, queueReason: undefined } },
      });
      addSystemMessage(roomId, errMsg, dispatch.triggerId);
      void pumpQueues();
      return;
    }

    // Snapshot git baseline for read-only audit when no OTHER writer holds the repo lock
    // (allows soft read-only agy roles, which hold the lock themselves, to still run post-turn git audit!)
    const curLock = repoWriteLocks.get(repoKey);
    const canAuditGit = role.readOnly && (!curLock || (curLock.roomId === roomId && curLock.roleId === role.id));
    const gitBaseline = canAuditGit ? await readGitPorcelain(project.path) : null;

    const latestRoom = store.getRoom(roomId);
    if (!latestRoom || latestRoom.paused || latestRoom.archived) {
      releaseAndPump();
      return;
    }
    const curMember = latestRoom.members[role.id];
    if (!curMember) {
      releaseAndPump();
      return;
    }
    // Re-read freshest role definition in case it was edited during await, AND re-verify repo write lock!
    const freshRole = store.getRole(role.id) ?? role;
    const freshNeedsLock = needsRepoWriteLock(freshRole);
    let effectiveRequiresLock = requiresLock;
    if (requiresLock) {
      const lockNow = repoWriteLocks.get(repoKey);
      if (!lockNow || lockNow.roomId !== roomId || lockNow.roleId !== role.id || lockNow.releasing) {
        // Lock was force-released/revoked during await; do NOT spawn without lock!
        void pumpQueues();
        return;
      }
    } else if (freshNeedsLock) {
      // Role was edited from strict read-only -> writable during await! Must acquire repo write lock or re-queue.
      if (repoWriteLocks.has(repoKey)) {
        const key = queueKey(roomId, role.id);
        const q = dispatchQueues.get(key) ?? [];
        q.unshift(dispatch);
        dispatchQueues.set(key, q);
        persistAndEmitRoom({
          ...latestRoom,
          members: { ...latestRoom.members, [role.id]: { ...curMember, status: 'queued', queueReason: 'write_lock' } },
        });
        return;
      }
      repoWriteLocks.set(repoKey, {
        repoKey,
        roomId,
        roleId: freshRole.id,
        sessionId: curMember.sessionId,
        startedAt: Date.now(),
      });
      effectiveRequiresLock = true;
      emitRepoRooms(repoKey, roomId);
    }
    const permissionMode = deps.resolvePermissionMode(freshRole.agent, freshRole.permissionMode);
    const nextFingerprint = computeLaunchFingerprint(freshRole, permissionMode);
    const roleSnapshot: RoomMessageRoleSnapshot = {
      agent: freshRole.agent,
      ...(freshRole.model ? { model: freshRole.model } : {}),
      ...(freshRole.reasoningEffort ? { reasoningEffort: freshRole.reasoningEffort } : {}),
      readOnly: freshRole.readOnly,
    };

    const existingSession = curMember.sessionId
      ? sessions.list().find(s => s.id === curMember.sessionId && s.status !== 'exited')
      : undefined;
    const existingTask = curMember.taskId ? store.getTask(curMember.taskId) : undefined;
    const configMatches = Boolean(curMember.launchFingerprint && curMember.launchFingerprint === nextFingerprint);
    const canWarmFollowUp = Boolean(
      existingSession
      && existingTask
      && curMember.lastDeliveredSeq > 0
      && configMatches
      && existingSession.status !== 'working'
      && !existingSession.hasTerminalDraft,
    );

    // If an old live session exists but cannot be warm-reused (e.g. role config/readOnly drifted or terminal has draft),
    // cleanly retire & kill the old session before cold-spawning with the updated configuration.
    let activeMember = curMember;
    if (existingSession && !canWarmFollowUp) {
      const retired = [...(curMember.retiredTaskIds ?? [])];
      if (existingTask) {
        armedBySession.delete(existingSession.id);
        sessions.dropQueued(existingSession.id);
        sessions.kill(existingSession.id);
        if (existingTask.phase !== 'archived') {
          const archivedTask: Task = { ...existingTask, phase: 'archived', phaseSince: Date.now() };
          store.updateTask(archivedTask);
          broadcast({ t: 'task', task: archivedTask });
        }
        if (!retired.includes(existingTask.id)) retired.push(existingTask.id);
      } else {
        armedBySession.delete(existingSession.id);
        sessions.kill(existingSession.id);
      }
      activeMember = {
        ...curMember,
        taskId: null,
        sessionId: null,
        launchFingerprint: undefined,
        retiredTaskIds: retired,
        lastDeliveredSeq: 0,
      };
      const rClean = store.getRoom(roomId);
      if (rClean && rClean.members[freshRole.id]) {
        persistAndEmitRoom({
          ...rClean,
          members: { ...rClean.members, [freshRole.id]: activeMember },
        });
      }
    }

    const isColdStart = !canWarmFollowUp;
    const needsInlineRolePrompt = (cold: boolean) => cold && (
      freshRole.agent === 'fake'
      || !isDeepAgent(freshRole.agent)
      || (freshRole.agent === 'codex' && codexHasUserDeveloperInstructions())
    );

    const roomForPayload = store.getRoom(roomId) ?? latestRoom;
    const { prompt, deliveredSeq } = buildDispatchPayload({
      room: roomForPayload,
      project,
      role: freshRole,
      member: activeMember,
      dispatch,
      isColdStart,
      includeInlineRolePrompt: needsInlineRolePrompt(isColdStart),
    });

    const startedAt = Date.now();
    lastRoleTriggerAt.set(queueKey(roomId, freshRole.id), startedAt);

    if (canWarmFollowUp && existingSession && existingTask) {
      // Clear any previous panic-stop interrupt when triggered by human
      if (dispatch.isHuman) sessions.clearInterrupt(existingSession.id);
      const prevDelivered = activeMember.lastDeliveredSeq;
      const active: ActiveDispatch = {
        roomId,
        roleId: freshRole.id,
        taskId: existingTask.id,
        sessionId: existingSession.id,
        triggerId: dispatch.triggerId,
        triggerSeq: dispatch.triggerSeq,
        hop: dispatch.hop,
        chainPath: dispatch.chainPath,
        startedAt,
        prevDeliveredSeq: prevDelivered,
        deliveredSeq,
        holdsWriteLock: effectiveRequiresLock,
        gitBaseline,
        writeLockTouchedDuringRun: false,
        roleSnapshot,
        epoch: getMemberEpoch(roomId, freshRole.id),
      };
      armedBySession.set(existingSession.id, active);
      if (effectiveRequiresLock) {
        const lock = repoWriteLocks.get(repoKey);
        if (lock && lock.roomId === roomId && lock.roleId === freshRole.id) lock.sessionId = existingSession.id;
      }

      const ok = sessions.enqueue(existingSession.id, prompt, {
        system: !dispatch.isHuman,
        immediate: true,
        onDelivered: () => {
          const rNow = store.getRoom(roomId);
          if (!rNow || !rNow.members[freshRole.id]) return;
          const mNow = rNow.members[freshRole.id];
          if (deliveredSeq > mNow.lastDeliveredSeq) {
            persistAndEmitRoom({
              ...rNow,
              members: { ...rNow.members, [freshRole.id]: { ...mNow, lastDeliveredSeq: deliveredSeq } },
            });
          }
        },
        onDeliveryFailed: () => {
          if (armedBySession.get(existingSession.id) !== active) return;
          armedBySession.delete(existingSession.id);
          if (active.holdsWriteLock) {
            releaseRepoLockIfOwned(repoKey, roomId, freshRole.id);
          }
          const rFail = store.getRoom(roomId);
          if (rFail && rFail.members[freshRole.id]) {
            const mFail = rFail.members[freshRole.id];
            const rolledBackSeq = mFail.lastDeliveredSeq === deliveredSeq ? active.prevDeliveredSeq : mFail.lastDeliveredSeq;
            persistAndEmitRoom({
              ...rFail,
              members: {
                ...rFail.members,
                [freshRole.id]: {
                  ...mFail,
                  lastDeliveredSeq: rolledBackSeq,
                  status: 'idle',
                  queueReason: undefined,
                  lastError: '自动投递未生效，已释放写锁并回滚未读游标，请检查终端或重新 @',
                },
              },
              updatedAt: Date.now(),
            });
          }
          void pumpQueues(roomId);
        },
      });

      if (!ok) {
        armedBySession.delete(existingSession.id);
        // Session died right before enqueue: KEEP repoWriteLocks (do NOT drop it!) and rebuild a COLD-START payload!
        const rFallback = store.getRoom(roomId) ?? latestRoom;
        const mFallback = rFallback.members[freshRole.id] ?? activeMember;
        const coldPayload = buildDispatchPayload({
          room: rFallback,
          project,
          role: freshRole,
          member: mFallback,
          dispatch,
          isColdStart: true,
          includeInlineRolePrompt: needsInlineRolePrompt(true),
        });
        await spawnFreshMemberSession(
          rFallback, project, freshRole, mFallback, dispatch,
          coldPayload.prompt, coldPayload.deliveredSeq, repoKey, effectiveRequiresLock,
          gitBaseline, startedAt, permissionMode, nextFingerprint, roleSnapshot,
        );
        return;
      }

      // Re-read fresh room so any synchronous onDelivered cursor update is preserved!
      const rAfter = store.getRoom(roomId) ?? latestRoom;
      const mAfter = rAfter.members[freshRole.id] ?? activeMember;
      persistAndEmitRoom({
        ...rAfter,
        members: {
          ...rAfter.members,
          [freshRole.id]: {
            ...mAfter,
            status: 'working',
            queueReason: undefined,
            lastError: undefined,
          },
        },
        updatedAt: startedAt,
      });
      return;
    }

    await spawnFreshMemberSession(
      roomForPayload, project, freshRole, activeMember, dispatch,
      prompt, deliveredSeq, repoKey, effectiveRequiresLock,
      gitBaseline, startedAt, permissionMode, nextFingerprint, roleSnapshot,
    );
  }

  async function spawnFreshMemberSession(
    room: ChatRoom,
    project: Project,
    role: BotRole,
    curMember: RoomMemberState,
    dispatch: QueuedDispatch,
    prompt: string,
    deliveredSeq: number,
    repoKey: string,
    requiresLock: boolean,
    gitBaseline: Set<string> | null,
    startedAt: number,
    permissionMode: PermissionMode,
    launchFingerprint: string,
    roleSnapshot: RoomMessageRoleSnapshot,
  ): Promise<void> {
    const prevDelivered = curMember.lastDeliveredSeq;
    const cliMeta = deps.resolveCliMeta(role.agent);
    const instructions = buildRoleInstructions(room, role);
    const roomDir = roomDirOf(room.id);
    const instructionsDir = role.agent === 'agy' ? roleDirOf(room.id, role.id) : undefined;
    const model = role.model && isValidModelForAgent(role.agent, role.model) ? role.model : undefined;
    const reasoningEffort = role.reasoningEffort && isValidEffortForAgent(role.agent, role.reasoningEffort)
      ? (role.reasoningEffort as ReasoningEffort)
      : undefined;

    // Reuse existing non-archived room Task if present; otherwise create one cleanly marked with roomId/roomRoleId
    let task = curMember.taskId ? store.getTask(curMember.taskId) : undefined;
    if (task && task.phase === 'archived') task = undefined;
    if (!task) {
      task = {
        id: crypto.randomUUID(),
        projectId: project.id,
        title: `[群聊] ${role.name} · ${room.title}`,
        prompt: `@${role.name} in ${room.title}`,
        titleAuto: false,
        color: role.color || TASK_COLORS[0],
        agent: role.agent,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        permissionMode,
        sessionId: null,
        createdAt: startedAt,
        phase: 'active',
        phaseSince: startedAt,
        lastActiveAt: startedAt,
        roomId: room.id,
        roomRoleId: role.id,
      };
      store.addTask(task);
    } else {
      // Keep task agent/model/effort synced with latest role configuration
      const updatedTask: Task = {
        ...task,
        agent: role.agent,
        ...(model ? { model } : { model: undefined }),
        ...(reasoningEffort ? { reasoningEffort } : { reasoningEffort: undefined }),
        permissionMode,
        lastActiveAt: startedAt,
      };
      if (!model) delete updatedTask.model;
      if (!reasoningEffort) delete updatedTask.reasoningEffort;
      store.updateTask(updatedTask);
      task = updatedTask;
    }

    let session: SessionInfo;
    try {
      session = sessions.spawn({
        taskId: task.id,
        projectId: project.id,
        agent: role.agent,
        cwd: project.path,
        prompt,
        model,
        reasoningEffort,
        permissionMode,
        cliMeta,
        instructions,
        instructionsDir,
        extraDirs: [roomDir],
        readOnly: role.readOnly,
        disablePeerToken: true,
      });
    } catch (e) {
      if (requiresLock) releaseRepoLockIfOwned(repoKey, room.id, role.id);
      const errMsg = `启动 @${role.name}（${role.agent}）失败：${(e as Error).message}`;
      const rNow = store.getRoom(room.id);
      if (rNow && rNow.members[role.id]) {
        persistAndEmitRoom({
          ...rNow,
          members: {
            ...rNow.members,
            [role.id]: { ...rNow.members[role.id], status: 'error', lastError: errMsg, queueReason: undefined },
          },
        });
        addSystemMessage(room.id, errMsg, dispatch.triggerId);
      }
      void pumpQueues(room.id);
      return;
    }

    const updatedTask: Task = { ...task, sessionId: session.id, lastActiveAt: startedAt };
    store.updateTask(updatedTask);
    store.saveSession(session);
    broadcast({ t: 'task', task: updatedTask });
    broadcast({ t: 'session', session });

    const active: ActiveDispatch = {
      roomId: room.id,
      roleId: role.id,
      taskId: updatedTask.id,
      sessionId: session.id,
      triggerId: dispatch.triggerId,
      triggerSeq: dispatch.triggerSeq,
      hop: dispatch.hop,
      chainPath: dispatch.chainPath,
      startedAt,
      prevDeliveredSeq: prevDelivered,
      deliveredSeq,
      holdsWriteLock: requiresLock,
      gitBaseline,
      writeLockTouchedDuringRun: false,
      roleSnapshot,
      epoch: getMemberEpoch(room.id, role.id),
    };
    armedBySession.set(session.id, active);
    if (requiresLock) {
      const lock = repoWriteLocks.get(repoKey);
      if (lock && lock.roomId === room.id && lock.roleId === role.id) lock.sessionId = session.id;
    }

    const rNow = store.getRoom(room.id);
    if (rNow && rNow.members[role.id]) {
      persistAndEmitRoom({
        ...rNow,
        members: {
          ...rNow.members,
          [role.id]: {
            ...rNow.members[role.id],
            taskId: updatedTask.id,
            sessionId: session.id,
            launchFingerprint,
            lastDeliveredSeq: deliveredSeq,
            status: 'working',
            queueReason: undefined,
            lastError: undefined,
          },
        },
        updatedAt: startedAt,
      });
    }
  }

  // ---- Human Send & Manual Trigger ----

  function sendHumanMessage(roomId: string, body: SendRoomMessageBody, resolvedAttachments: string[] = []): { message: RoomMessage; triggeredRoleIds: string[]; room: ChatRoom } {
    pruneEphemeralMaps();
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    if (room.archived) throw new RoomError(409, '该群聊已归档，请先取消归档后再发送消息');
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content && resolvedAttachments.length === 0) throw new RoomError(400, '消息内容不能为空');

    const roles = store.roles();
    const roomRoleIds = Object.keys(room.members);
    const parsedMentions = parseRoomMentions(content, roles, roomRoleIds);
    const explicit = Array.isArray(body.explicitRoleIds)
      ? body.explicitRoleIds.filter(id => typeof id === 'string' && room.members[id])
      : [];
    const targetRoleIds = [...new Set([...explicit, ...parsedMentions])];

    const msgs = loadMessages(room.id);
    const seq = room.lastSeq + 1;
    const triggerId = crypto.randomUUID();
    const now = Date.now();
    const msg: RoomMessage = {
      id: crypto.randomUUID(),
      roomId: room.id,
      seq,
      senderKind: 'human',
      senderName: '你',
      content,
      ...(resolvedAttachments.length ? { attachments: resolvedAttachments } : {}),
      mentions: targetRoleIds,
      triggerId,
      hop: 0,
      createdAt: now,
    };
    msgs.push(msg);
    appendMessageToDisk(room.id, msg);

    // Sending a new human message automatically resumes a paused room if mentions are present
    const nextRoom: ChatRoom = {
      ...room,
      lastSeq: seq,
      paused: targetRoleIds.length > 0 ? false : room.paused,
      updatedAt: now,
    };
    persistAndEmitRoom(nextRoom);
    broadcast({ t: 'room-message', roomId: room.id, message: msg });

    if (targetRoleIds.length > 0) {
      triggerBudgets.set(triggerId, { triggerId, turnsDispatched: targetRoleIds.length, startedAt: now });
      // Ensure live member sessions are unstuck from prior panic stop
      for (const rid of targetRoleIds) {
        const sid = nextRoom.members[rid]?.sessionId;
        if (sid) sessions.clearInterrupt(sid);
        const res = enqueueDispatch({
          roomId: room.id,
          roleId: rid,
          triggerId,
          triggerSeq: seq,
          hop: 0,
          chainPath: [rid],
          enqueuedAt: now,
          isHuman: true,
        });
        if (!res.accepted && res.reason) {
          addSystemMessage(room.id, `@${store.getRole(rid)?.name ?? rid}：${res.reason}`, triggerId);
        }
      }
    }

    return { message: msg, triggeredRoleIds: targetRoleIds, room: getRoom(room.id) };
  }

  function triggerRoleManually(roomId: string, body: TriggerRoomRoleBody): ChatRoom {
    pruneEphemeralMaps();
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    if (room.archived) throw new RoomError(409, '该群聊已归档，请先取消归档后再触发角色');
    const roleId = typeof body.roleId === 'string' ? body.roleId.trim() : '';
    const role = store.getRole(roleId);
    if (!role || !room.members[roleId]) throw new RoomError(400, '目标职位不在当前群聊中');

    const now = Date.now();
    const triggerId = crypto.randomUUID();
    triggerBudgets.set(triggerId, { triggerId, turnsDispatched: 1, startedAt: now });
    if (room.paused) {
      persistAndEmitRoom({ ...room, paused: false, updatedAt: now });
    }
    const sid = room.members[roleId]?.sessionId;
    if (sid) sessions.clearInterrupt(sid);
    const res = enqueueDispatch({
      roomId: room.id,
      roleId,
      triggerId,
      triggerSeq: room.lastSeq,
      hop: 0,
      chainPath: [roleId],
      reason: typeof body.note === 'string' && body.note.trim() ? body.note.trim() : `由用户手动触发 @${role.name} 响应当前群聊`,
      enqueuedAt: now,
      isHuman: true,
    });
    if (!res.accepted && res.reason) throw new RoomError(409, res.reason);
    return getRoom(room.id);
  }

  // ---- Turn Completion Hook (Single Authoritative Commit Point) ----

  function extractCurrentTurnSteps(blocks: StreamBlock[], startedAt: number): RoomStepSummary {
    // Take blocks from the last user block onward (current turn only)
    let startIdx = 0;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].kind === 'user') {
        startIdx = i + 1;
        break;
      }
    }
    const turnBlocks = blocks.slice(startIdx).filter(b => b.kind === 'step');
    let toolCount = 0;
    let errorCount = 0;
    for (const b of turnBlocks) {
      if (b.kind === 'step') {
        toolCount += b.tools.length;
        errorCount += b.tools.filter(t => t.status === 'error').length;
      }
    }
    return {
      toolCount,
      errorCount,
      durationMs: Math.max(0, Date.now() - startedAt),
      blocks: turnBlocks.slice(-MAX_STEP_BLOCKS_PER_MSG),
    };
  }

  async function onMemberStop(opts: {
    task: Task;
    session: SessionInfo;
    replyText: string | null;
    canceledOrLimit: boolean;
    undelivered?: boolean;
    failure?: { kind: 'limit' | 'error'; message: string };
  }): Promise<void> {
    const { task, session, replyText, canceledOrLimit, undelivered, failure } = opts;
    if (!task.roomId || !task.roomRoleId) return;
    const active = armedBySession.get(session.id);
    // Ignore stops from manual terminal typing when no room dispatch was armed
    if (!active || active.roomId !== task.roomId) return;
    armedBySession.delete(session.id);

    const room = store.getRoom(active.roomId);
    const role = store.getRole(active.roleId);
    const repoKey = room ? repoKeyForRoom(room) : null;
    const project = room ? store.getProject(room.projectId) : undefined;

    if (!room || !role) {
      if (active.holdsWriteLock && repoKey) releaseRepoLockIfOwned(repoKey, active.roomId, active.roleId);
      void pumpQueues();
      return;
    }
    const member = room.members[active.roleId];
    if (!member) {
      if (active.holdsWriteLock && repoKey) releaseRepoLockIfOwned(repoKey, active.roomId, active.roleId);
      void pumpQueues(room.id);
      return;
    }

    if (canceledOrLimit) {
      if (active.holdsWriteLock && repoKey) releaseRepoLockIfOwned(repoKey, active.roomId, active.roleId);
      const reason = failure?.message
        ? `@${role.name} 本轮因限流或异常中断：${failure.message}`
        : `@${role.name} 本轮已取消`;
      const rollbackSeq = undelivered && member.lastDeliveredSeq === active.deliveredSeq
        ? active.prevDeliveredSeq
        : member.lastDeliveredSeq;
      persistAndEmitRoom({
        ...room,
        members: {
          ...room.members,
          [role.id]: {
            ...member,
            lastDeliveredSeq: rollbackSeq,
            status: failure?.kind === 'limit' ? 'needs_you' : 'idle',
            lastError: failure?.message,
            queueReason: undefined,
          },
        },
        updatedAt: Date.now(),
      });
      addSystemMessage(room.id, reason, active.triggerId);
      void pumpQueues(room.id);
      return;
    }

    // Read-only git audit BEFORE releasing our repo write lock so the next queued writer cannot mutate files mid-audit!
    let readOnlyViolation: string[] | undefined;
    try {
      if (role.readOnly && active.gitBaseline && !active.writeLockTouchedDuringRun && project) {
        const after = await readGitPorcelain(project.path);
        if (after) {
          const diff = diffGitPorcelain(active.gitBaseline, after);
          if (diff.length > 0) readOnlyViolation = diff;
        }
      }
    } finally {
      if (active.holdsWriteLock && repoKey) {
        releaseRepoLockIfOwned(repoKey, active.roomId, active.roleId);
      }
    }

    // Capture current turn's execution process trace
    let stepSummary: RoomStepSummary | undefined;
    try {
      const stream = await deps.getStreamSnapshot(task, session);
      stepSummary = extractCurrentTurnSteps(stream.blocks, active.startedAt);
    } catch { /* stream snapshot optional */ }

    // Re-read authoritative room AFTER awaits; verify room, member, sessionId, AND member epoch still match
    // (prevents a stale callback after stopMember/pauseRoom/reset from publishing old replies or triggering handoffs!).
    const latestRoom = store.getRoom(active.roomId);
    if (
      !latestRoom
      || !latestRoom.members[active.roleId]
      || latestRoom.members[active.roleId].sessionId !== active.sessionId
      || getMemberEpoch(active.roomId, active.roleId) !== active.epoch
    ) {
      void pumpQueues();
      return;
    }

    const finalBody = (replyText && replyText.trim())
      ? replyText.trim()
      : '（本轮未捕获到文本回复，请展开上方执行过程或查看终端）';

    // Parse potential bot handoffs & apply circuit breaker using FRESH latestRoom guard/paused state
    const parsedHandoff = parseBotHandoffs(finalBody, store.roles(), Object.keys(latestRoom.members), role.id);
    const suggestedHandoffs: RoomSuggestedHandoff[] = [];
    const autoDispatchList: Array<{ roleId: string; roleName: string; reason: string }> = [];
    const blockedReasons: string[] = [];

    const budget = triggerBudgets.get(active.triggerId) ?? {
      triggerId: active.triggerId,
      turnsDispatched: 1,
      startedAt: active.startedAt,
    };

    for (const h of parsedHandoff.explicit) {
      if (!latestRoom.guard.allowAgentHandoff) {
        suggestedHandoffs.push({
          roleId: h.roleId,
          roleName: h.roleName,
          reason: h.reason || undefined,
          blockedReason: '自动交棒已关闭（点击手动触发）',
        });
        continue;
      }
      if (latestRoom.paused || latestRoom.archived) {
        blockedReasons.push(`已暂停，未自动交棒给 @${h.roleName}`);
        suggestedHandoffs.push({ roleId: h.roleId, roleName: h.roleName, reason: h.reason, blockedReason: '群聊已暂停' });
        continue;
      }
      const nextHop = active.hop + 1;
      if (nextHop > latestRoom.guard.maxChainHops) {
        const why = `已达最大交棒跳数 (${latestRoom.guard.maxChainHops})，已熔断以防死循环`;
        blockedReasons.push(`@${h.roleName}：${why}`);
        suggestedHandoffs.push({ roleId: h.roleId, roleName: h.roleName, reason: h.reason, blockedReason: why });
        continue;
      }
      if (budget.turnsDispatched >= latestRoom.guard.maxTurnsPerTrigger) {
        const why = `单次人类触发回合预算已满 (${latestRoom.guard.maxTurnsPerTrigger})，需人工确认继续`;
        blockedReasons.push(`@${h.roleName}：${why}`);
        suggestedHandoffs.push({ roleId: h.roleId, roleName: h.roleName, reason: h.reason, blockedReason: why });
        continue;
      }
      if (active.chainPath.includes(h.roleId)) {
        const why = `检测到交棒环路（${active.chainPath.join(' → ')} → ${h.roleId}），已熔断`;
        blockedReasons.push(`@${h.roleName}：${why}`);
        suggestedHandoffs.push({ roleId: h.roleId, roleName: h.roleName, reason: h.reason, blockedReason: why });
        continue;
      }
      const lastAt = lastRoleTriggerAt.get(queueKey(latestRoom.id, h.roleId)) ?? 0;
      if (latestRoom.guard.cooldownMs > 0 && Date.now() - lastAt < latestRoom.guard.cooldownMs) {
        const why = `目标角色处于冷却期（${latestRoom.guard.cooldownMs}ms），请手动确认`;
        blockedReasons.push(`@${h.roleName}：${why}`);
        suggestedHandoffs.push({ roleId: h.roleId, roleName: h.roleName, reason: h.reason, blockedReason: why });
        continue;
      }
      budget.turnsDispatched++;
      triggerBudgets.set(active.triggerId, budget);
      autoDispatchList.push(h);
    }

    // Informal mentions in bot reply are NEVER auto-triggered; surface up to 3 as optional 1-click suggestions
    for (const inf of parsedHandoff.informal.slice(0, 3)) {
      suggestedHandoffs.push({ roleId: inf.roleId, roleName: inf.roleName });
    }

    const msgs = loadMessages(latestRoom.id);
    const seq = latestRoom.lastSeq + 1;
    const now = Date.now();
    const botMsg: RoomMessage = {
      id: crypto.randomUUID(),
      roomId: latestRoom.id,
      seq,
      senderKind: 'bot',
      roleId: role.id,
      senderName: role.name,
      roleSnapshot: active.roleSnapshot,
      content: finalBody,
      mentions: autoDispatchList.map(x => x.roleId),
      triggerId: active.triggerId,
      hop: active.hop,
      taskId: task.id,
      sessionId: session.id,
      ...(stepSummary ? { stepSummary } : {}),
      ...(readOnlyViolation ? { readOnlyViolation } : {}),
      ...(suggestedHandoffs.length ? { suggestedHandoffs } : {}),
      ...(blockedReasons.length ? { handoffBlockedReason: blockedReasons.join('；') } : {}),
      createdAt: now,
    };
    msgs.push(botMsg);
    appendMessageToDisk(latestRoom.id, botMsg);

    const curMember = latestRoom.members[role.id];
    persistAndEmitRoom({
      ...latestRoom,
      lastSeq: seq,
      members: {
        ...latestRoom.members,
        [role.id]: {
          ...curMember,
          // Advance ONLY to contiguous delivered boundary (active.deliveredSeq), NOT `seq`!
          // Concurrent peer/human messages arriving while this bot ran remain > lastDeliveredSeq and will be delivered next turn,
          // while this session's own reply at `seq` is excluded by sessionId in warm delta assembly.
          lastDeliveredSeq: Math.max(curMember.lastDeliveredSeq, active.deliveredSeq),
          turnCount: curMember.turnCount + 1,
          status: 'idle',
          queueReason: undefined,
          lastError: undefined,
        },
      },
      updatedAt: now,
    });
    broadcast({ t: 'room-message', roomId: latestRoom.id, message: botMsg });

    if (active.holdsWriteLock) deps.refreshGit(latestRoom.projectId);

    // Enqueue approved auto-handoffs
    for (const h of autoDispatchList) {
      enqueueDispatch({
        roomId: latestRoom.id,
        roleId: h.roleId,
        triggerId: active.triggerId,
        triggerSeq: seq,
        hop: active.hop + 1,
        chainPath: [...active.chainPath, h.roleId],
        reason: h.reason || `由 @${role.name} 显式交棒`,
        enqueuedAt: now,
        isHuman: false,
      });
    }

    void pumpQueues(latestRoom.id);
  }

  function onSessionChange(session: SessionInfo): void {
    // Even if member/room was already paused/released/reset, an exiting PTY that held a `releasing` write lock MUST unlock now!
    if (session.status === 'exited') {
      for (const [rk, lock] of repoWriteLocks.entries()) {
        if (lock.sessionId === session.id && lock.releasing) {
          repoWriteLocks.delete(rk);
          emitRepoRooms(rk);
          void pumpQueues();
        }
      }
    }

    const task = store.getTask(session.taskId);
    if (!task?.roomId || !task.roomRoleId) return;
    const room = store.getRoom(task.roomId);
    if (!room) return;
    const member = room.members[task.roomRoleId];
    if (!member || member.sessionId !== session.id) return;

    const active = armedBySession.get(session.id);

    if (session.status === 'exited') {
      if (active) {
        armedBySession.delete(session.id);
        const repoKey = repoKeyForRoom(room);
        if (active.holdsWriteLock && repoKey) {
          releaseRepoLockIfOwned(repoKey, room.id, active.roleId);
        }
        // Roll back cursor if cold start exited before ever replying
        const rolledBackSeq = active.prevDeliveredSeq;
        persistAndEmitRoom({
          ...room,
          members: {
            ...room.members,
            [task.roomRoleId]: {
              ...member,
              lastDeliveredSeq: rolledBackSeq,
              status: 'exited',
              queueReason: undefined,
              lastError: '会话意外退出，未完成本轮回复（下次 @ 将自动重建并补全未读消息）',
            },
          },
          updatedAt: Date.now(),
        });
        addSystemMessage(room.id, `@${store.getRole(task.roomRoleId)?.name ?? task.roomRoleId} 会话已退出，写锁已释放`, active.triggerId);
        void pumpQueues(room.id);
      } else if (member.status !== 'exited') {
        persistAndEmitRoom({
          ...room,
          members: { ...room.members, [task.roomRoleId]: { ...member, status: 'exited', queueReason: undefined } },
        });
      }
      return;
    }

    if (active && (session.blocked || session.limit || session.status === 'needs_you')) {
      if (member.status !== 'needs_you') {
        persistAndEmitRoom({
          ...room,
          members: { ...room.members, [task.roomRoleId]: { ...member, status: 'needs_you' } },
        });
      }
    } else if (active && session.status === 'working' && member.status === 'needs_you') {
      persistAndEmitRoom({
        ...room,
        members: { ...room.members, [task.roomRoleId]: { ...member, status: 'working' } },
      });
    } else if (!active && session.status !== 'working') {
      // A manual embedded-terminal turn just finished; wake any room dispatches queued behind it!
      if ((dispatchQueues.get(queueKey(room.id, task.roomRoleId))?.length ?? 0) > 0) {
        void pumpQueues(room.id);
      }
    }
  }

  // ---- Panic Stop, Single-Bot Stop, Resume, Release Lock ----

  function pauseRoom(roomId: string, silent = false): ChatRoom {
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    const repoKey = repoKeyForRoom(room);
    const liveById = new Map(sessions.list().map(s => [s.id, s]));
    const nextMembers: Record<string, RoomMemberState> = {};

    for (const [roleId, m] of Object.entries(room.members)) {
      dispatchQueues.delete(queueKey(roomId, roleId));
      bumpMemberEpoch(roomId, roleId);
      let killedForSafety = false;
      if (m.sessionId) {
        const active = armedBySession.get(m.sessionId);
        if (active) armedBySession.delete(m.sessionId);
        sessions.dropQueued(m.sessionId);
        const sess = liveById.get(m.sessionId);
        const holdsLock = Boolean(repoKey && repoWriteLocks.get(repoKey)?.roomId === roomId && repoWriteLocks.get(repoKey)?.roleId === roleId);
        if (holdsLock && sess && sess.status !== 'exited') {
          // Kill ANY live write-lock holder (working OR needs_you) and defer lock release until actual PTY exit!
          const res = killAndReleaseRepoLock(repoKey, roomId, roleId, m.sessionId);
          killedForSafety = res.killed;
        } else if (sess && sess.status === 'working') {
          // Non-locking read-only bot: send Ctrl+C only to actively working sessions
          try { sessions.input(m.sessionId, '\x03'); } catch { /* ignore */ }
        }
      }
      const sess = m.sessionId ? liveById.get(m.sessionId) : undefined;
      nextMembers[roleId] = {
        ...m,
        status: killedForSafety ? 'exited' : (sess && sess.status !== 'exited' ? 'idle' : (m.sessionId ? 'exited' : 'idle')),
        queueDepth: 0,
        queueReason: undefined,
      };
    }

    if (repoKey) {
      const lock = repoWriteLocks.get(repoKey);
      if (lock && lock.roomId === roomId && !lock.releasing) {
        repoWriteLocks.delete(repoKey);
        emitRepoRooms(repoKey, roomId);
      }
    }

    const updated: ChatRoom = { ...room, paused: true, members: nextMembers, updatedAt: Date.now() };
    persistAndEmitRoom(updated);
    if (!silent) addSystemMessage(roomId, '已触发全局暂停熔断：清空所有待派发队列、释放写锁并中止运行/卡住的 Bot。');
    void pumpQueues();
    return getRoom(roomId);
  }

  function stopMember(roomId: string, roleId: string): ChatRoom {
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    const member = room.members[roleId];
    if (!member) throw new RoomError(404, '该职位不在当前群聊中');
    const roleName = store.getRole(roleId)?.name ?? roleId;
    const repoKey = repoKeyForRoom(room);

    dispatchQueues.delete(queueKey(roomId, roleId));
    bumpMemberEpoch(roomId, roleId);
    let killed = false;
    let released = false;
    let rolledBackSeq = member.lastDeliveredSeq;
    const holdsLock = Boolean(repoKey && repoWriteLocks.get(repoKey)?.roomId === roomId && repoWriteLocks.get(repoKey)?.roleId === roleId);
    if (member.sessionId) {
      const active = armedBySession.get(member.sessionId);
      if (active) {
        rolledBackSeq = active.prevDeliveredSeq;
        armedBySession.delete(member.sessionId);
      }
      sessions.dropQueued(member.sessionId);
      const sess = sessions.list().find(s => s.id === member.sessionId);
      if (holdsLock) {
        const res = killAndReleaseRepoLock(repoKey, roomId, roleId, member.sessionId);
        killed = res.killed;
        released = res.releasedImmediately;
      } else if (sess && sess.status !== 'exited') {
        if (sess.status === 'needs_you' || sess.blocked) {
          sessions.kill(member.sessionId);
          killed = true;
        } else if (sess.status === 'working') {
          try { sessions.input(member.sessionId, '\x03'); } catch { /* ignore */ }
        }
      }
    } else if (holdsLock) {
      released = releaseRepoLockIfOwned(repoKey, roomId, roleId);
    }

    const liveSess = member.sessionId ? sessions.list().find(s => s.id === member.sessionId) : undefined;
    persistAndEmitRoom({
      ...room,
      members: {
        ...room.members,
        [roleId]: {
          ...member,
          lastDeliveredSeq: rolledBackSeq,
          status: killed ? 'exited' : (liveSess && liveSess.status !== 'exited' ? 'idle' : (member.sessionId ? 'exited' : 'idle')),
          queueDepth: 0,
          queueReason: undefined,
        },
      },
      updatedAt: Date.now(),
    });
    const lockNote = holdsLock
      ? (released ? '（已释放其持有的仓库写锁，队列中的后续角色将继续）' : '（正在等待旧进程完全退出后安全交出仓库写锁）')
      : '';
    addSystemMessage(roomId, `已单独中止 @${roleName}${lockNote}。`);
    void pumpQueues(roomId);
    return getRoom(roomId);
  }

  function resumeRoom(roomId: string): ChatRoom {
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    for (const m of Object.values(room.members)) {
      if (m.sessionId) sessions.clearInterrupt(m.sessionId);
    }
    const updated: ChatRoom = { ...room, paused: false, updatedAt: Date.now() };
    persistAndEmitRoom(updated);
    addSystemMessage(roomId, '群聊已恢复，可继续 @ 职位成员。');
    void pumpQueues(roomId);
    return getRoom(roomId);
  }

  function releaseWriteLock(roomId: string): ChatRoom {
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    const repoKey = repoKeyForRoom(room);
    if (!repoKey) return enrichRoom(room);
    const lock = repoWriteLocks.get(repoKey);
    if (!lock) return enrichRoom(room);

    let rolledBackSeq: number | undefined;
    if (lock.sessionId) {
      bumpMemberEpoch(lock.roomId, lock.roleId);
      const active = armedBySession.get(lock.sessionId);
      if (active) {
        rolledBackSeq = active.prevDeliveredSeq;
        armedBySession.delete(lock.sessionId);
      }
      sessions.dropQueued(lock.sessionId);
    }
    const { killed: killedHolder, releasedImmediately } = killAndReleaseRepoLock(repoKey, lock.roomId, lock.roleId, lock.sessionId);

    const holderRoom = store.getRoom(lock.roomId);
    const holderName = store.getRole(lock.roleId)?.name ?? lock.roleId;
    if (holderRoom && holderRoom.members[lock.roleId]) {
      const hm = holderRoom.members[lock.roleId];
      persistAndEmitRoom({
        ...holderRoom,
        members: {
          ...holderRoom.members,
          [lock.roleId]: {
            ...hm,
            ...(rolledBackSeq !== undefined ? { lastDeliveredSeq: rolledBackSeq } : {}),
            status: killedHolder ? 'exited' : 'idle',
            queueReason: undefined,
          },
        },
        updatedAt: Date.now(),
      });
      // Pass roomId (NOT stale holderRoom!) so freshly persisted member status is preserved!
      addSystemMessage(
        holderRoom.id,
        releasedImmediately
          ? `已手动释放 @${holderName} 占用的仓库写锁${killedHolder ? '（已安全终止其原会话防并发双写）' : ''}，队列中的后续角色将自动继续。`
          : `已终止 @${holderName} 的持锁会话，待进程完全退出后自动释放写锁并唤醒队列。`,
      );
    }
    if (releasedImmediately) {
      emitRepoRooms(repoKey, lock.roomId);
      void pumpQueues(roomId);
    }
    return getRoom(roomId);
  }

  // ---- Context Compaction & Diagnostics (Leveraging Existing usageDetail + SessionContext + Quota) ----

  function getCachedUsageDetail(taskId: string): TaskUsageDetail | null {
    const now = Date.now();
    const hit = diagCache.get(taskId);
    if (hit && now - hit.at < DIAG_CACHE_TTL_MS) return hit.detail;
    let detail: TaskUsageDetail | null = null;
    try {
      detail = deps.getUsageDetail(taskId);
    } catch { detail = null; }
    diagCache.set(taskId, { at: now, detail });
    return detail;
  }

  function getDiagnostics(roomId: string): RoomDiagnostics {
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    const msgs = loadMessages(room.id);
    const cps = loadCheckpoints(room.id);
    const latestCp = cps.length ? cps[cps.length - 1] : null;
    const uncompactedMsgs = msgs.filter(m => m.seq > (latestCp?.upToSeq ?? 0));
    const uncompactedTokens = uncompactedMsgs.reduce((sum, m) => sum + estimateTokens(m.content), 0);
    const contexts = deps.getContexts();
    const quotas = deps.getQuotas();

    const members: RoomMemberDiagnostic[] = [];
    let worstHealth: ContextHealthLevel = 'healthy';
    const escalate = (cur: ContextHealthLevel, next: ContextHealthLevel): ContextHealthLevel => {
      const rank: Record<ContextHealthLevel, number> = { healthy: 0, warn: 1, critical: 2 };
      return rank[next] > rank[cur] ? next : cur;
    };

    for (const [roleId, m] of Object.entries(room.members)) {
      const role = store.getRole(roleId);
      if (!role) continue;
      const ctx = m.sessionId ? (contexts[m.sessionId] ?? null) : null;
      const quota = quotas[role.agent] ?? null;
      const detail = m.taskId ? getCachedUsageDetail(m.taskId) : null;
      const anomalies = detail?.anomalies ?? [];
      let totalTokens = detail
        ? (detail.total.input + detail.total.output + detail.total.cacheRead + detail.total.cacheWrite)
        : 0;
      for (const oldTid of m.retiredTaskIds ?? []) {
        const oldDetail = getCachedUsageDetail(oldTid);
        if (oldDetail) {
          totalTokens += oldDetail.total.input + oldDetail.total.output + oldDetail.total.cacheRead + oldDetail.total.cacheWrite;
        }
      }
      const peakContextTokens = detail?.peakContextTokens ?? ctx?.usedTokens ?? 0;

      let health: ContextHealthLevel = 'healthy';
      const recommendations: string[] = [];
      const usedPct = ctx ? Math.round(ctx.usedPercent) : 0;

      if (usedPct >= Math.min(92, room.guard.autoCompactThresholdPct + 12)) {
        health = escalate(health, 'critical');
        recommendations.push(`上下文已占用 ${usedPct}%，建议立即执行「/compact」或「无损重置接力」释放窗口`);
      } else if (usedPct >= room.guard.autoCompactThresholdPct) {
        health = escalate(health, 'warn');
        recommendations.push(`上下文已达 ${usedPct}%（阈值 ${room.guard.autoCompactThresholdPct}%），可提前执行「/compact」`);
      }

      if (ctx && ctx.cacheHitRate !== null && ctx.cacheHitRate < 0.35 && ctx.usedTokens > 12_000) {
        health = escalate(health, 'warn');
        recommendations.push(`提示词缓存命中率偏低（${Math.round(ctx.cacheHitRate * 100)}%），建议减少跨段重放或重置会话`);
      }

      for (const a of anomalies) {
        if (a.severity === 'high') health = escalate(health, 'critical');
        else if (a.severity === 'warn') health = escalate(health, 'warn');
        if (recommendations.length < 4) recommendations.push(`${a.title}：${a.suggestion}`);
      }

      const nowMs = Date.now();
      const activeWindows = (quota?.windows ?? []).filter(w => !(w.resetsAt && w.resetsAt <= nowMs));
      if (activeWindows.some(w => w.usedPercent >= 95)) {
        health = escalate(health, 'critical');
        recommendations.push(`${role.agent} 订阅额度即将耗尽（≥95%），建议改用其他 CLI 角色或等待重置`);
      } else if (activeWindows.some(w => w.usedPercent >= 85)) {
        health = escalate(health, 'warn');
        recommendations.push(`${role.agent} 订阅额度偏高（≥85%），注意控制长对话频率`);
      }

      worstHealth = escalate(worstHealth, health);
      const pendingDeltaCount = msgs.filter(msg =>
        msg.seq > m.lastDeliveredSeq
        && !(msg.senderKind === 'bot' && msg.roleId === roleId && m.sessionId && msg.sessionId === m.sessionId),
      ).length;

      members.push({
        roleId,
        roleName: role.name,
        agent: role.agent,
        ...(role.model ? { model: role.model } : {}),
        readOnly: role.readOnly,
        strictReadOnly: isStrictReadOnly(role),
        supportsCompact: supportsNativeCompact(role.agent),
        taskId: m.taskId,
        sessionId: m.sessionId,
        retiredTaskIds: m.retiredTaskIds ?? [],
        status: m.status,
        lastDeliveredSeq: m.lastDeliveredSeq,
        pendingDeltaCount,
        context: ctx,
        quota,
        anomalies,
        totalTokens,
        peakContextTokens,
        health,
        recommendations,
      });
    }

    const recommendRoomCompact = uncompactedTokens >= ROOM_COMPACT_RECOMMEND_TOKENS || uncompactedMsgs.length >= ROOM_COMPACT_RECOMMEND_MSGS;
    if (recommendRoomCompact) worstHealth = escalate(worstHealth, 'warn');
    const enriched = enrichRoom(room);

    return {
      roomId: room.id,
      generatedAt: Date.now(),
      lastSeq: room.lastSeq,
      uncompactedCount: uncompactedMsgs.length,
      uncompactedTokens,
      totalMessagesCount: msgs.length,
      latestCheckpoint: latestCp,
      recommendRoomCompact,
      roomHealth: worstHealth,
      writeLock: enriched.writeLock ?? null,
      externalWriteWarning: enriched.externalWriteWarning ?? null,
      members,
    };
  }

  function compactMember(roomId: string, roleId: string): { ok: true; message: string } {
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    const member = room.members[roleId];
    if (!member) throw new RoomError(404, '该职位不在当前群聊中');
    const role = store.getRole(roleId);
    if (role && !supportsNativeCompact(role.agent)) {
      throw new RoomError(400, `${role.agent} 暂不支持原生 /compact 指令，请使用「无损重置」接力`);
    }
    if (!member.sessionId) throw new RoomError(400, '该职位尚未启动会话，无需压缩');
    const sess = sessions.list().find(s => s.id === member.sessionId && s.status !== 'exited');
    if (!sess) throw new RoomError(400, '该职位会话已退出，可直接使用「无损重置接力」');
    if (member.status === 'working' || member.status === 'needs_you' || startingMembers.has(queueKey(roomId, roleId))) {
      throw new RoomError(409, '该职位正在执行或等待确认，请完成后再执行 /compact');
    }
    const ok = sessions.enqueue(sess.id, '/compact', { system: false, immediate: true });
    if (!ok) throw new RoomError(409, '无法排队发送 /compact，请检查终端状态');
    const roleName = role?.name ?? roleId;
    addSystemMessage(roomId, `已向 @${roleName} 安全发送 /compact 原生上下文压缩指令。`);
    return { ok: true, message: `已向 @${roleName} 发送 /compact 指令` };
  }

  async function compactRoom(roomId: string, body: CompactRoomBody = {}): Promise<{ checkpoint: RoomCheckpoint; room: ChatRoom }> {
    if (compactingRooms.has(roomId)) throw new RoomError(409, '该群聊正在压缩历史，请稍候');
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    const msgs = loadMessages(room.id);
    const cps = loadCheckpoints(room.id);
    const prevCp = cps.length ? cps[cps.length - 1] : null;
    const keepRecent = clampInt(body.keepRecent, 6, 0, 30);
    const uncompacted = msgs.filter(m => m.seq > (prevCp?.upToSeq ?? 0));
    const sliceEnd = Math.max(0, uncompacted.length - keepRecent);
    const toCompact = uncompacted.slice(0, sliceEnd);
    if (toCompact.length === 0) {
      throw new RoomError(400, `当前仅有 ${uncompacted.length} 条未压缩消息（保留最近 ${keepRecent} 条原文），暂无需压缩`);
    }

    compactingRooms.add(roomId);
    try {
      const originalTokens = toCompact.reduce((sum, m) => sum + estimateTokens(m.content), 0);
      let summary = buildDeterministicCheckpointSummary(toCompact, prevCp?.summary);
      let mode: 'deterministic' | 'ai' = 'deterministic';

      if (body.useAi) {
        // Optional AI refinement using claude or codex headless ONLY (never agy -p!)
        const avail = deps.availableAgents();
        const aiAgent = avail.includes('claude') ? 'claude' : avail.includes('codex') ? 'codex' : null;
        const project = store.getProject(room.projectId);
        if (aiAgent && project) {
          const prompt = [
            '请将以下多 Agent 群聊历史压缩为一份高信息密度、结构化的简体中文 Checkpoint 摘要（不超过 900 字）。',
            '必须保留：1) 用户核心目标与已拍板决策；2) 每个角色的关键结论与修改文件路径；3) 未解决的阻塞项或待办。严禁编造不存在的内容。',
            '',
            summary,
          ].join('\n');
          try {
            const out = await runHeadless(aiAgent, prompt, {
              cwd: project.path,
              stateDir,
              timeoutMs: 45_000,
              what: '压缩群聊上下文',
            });
            if (out && out.trim().length > 40) {
              summary = out.trim();
              mode = 'ai';
            }
          } catch { /* fall back to deterministic summary */ }
        }
      }

      // Re-fetch authoritative room AFTER async AI call so concurrent messages/status changes are NEVER overwritten and deleted rooms NEVER resurrect!
      const latestRoom = store.getRoom(roomId);
      if (!latestRoom) throw new RoomError(404, '群聊大厅已删除');

      const upToSeq = toCompact[toCompact.length - 1].seq;
      const cp: RoomCheckpoint = {
        id: crypto.randomUUID(),
        upToSeq,
        summary,
        sourceMessagesCount: toCompact.length,
        originalTokens,
        summaryTokens: estimateTokens(summary),
        createdAt: Date.now(),
        createdBy: 'manual',
        mode,
      };
      const latestCps = loadCheckpoints(roomId);
      latestCps.push(cp);
      appendCheckpointToDisk(roomId, cp);

      const updated: ChatRoom = {
        ...latestRoom,
        latestCheckpointUpToSeq: Math.max(latestRoom.latestCheckpointUpToSeq ?? 0, upToSeq),
        updatedAt: cp.createdAt,
      };
      persistAndEmitRoom(updated);
      broadcast({ t: 'room-checkpoint', roomId, checkpoint: cp });
      addSystemMessage(
        roomId,
        `已完成群聊上下文压缩（#${toCompact[0].seq}–#${upToSeq}，共 ${toCompact.length} 条；约 ${originalTokens.toLocaleString('en-US')} → ${cp.summaryTokens.toLocaleString('en-US')} tokens；原始完整消息已保留可随时展开）。`,
      );
      return { checkpoint: cp, room: getRoom(roomId) };
    } finally {
      compactingRooms.delete(roomId);
    }
  }

  async function resetMemberContext(roomId: string, roleId: string): Promise<ChatRoom> {
    const room = store.getRoom(roomId);
    if (!room) throw new RoomError(404, '群聊大厅不存在');
    const member = room.members[roleId];
    if (!member) throw new RoomError(404, '该职位不在当前群聊中');
    if (member.status === 'working' || startingMembers.has(queueKey(roomId, roleId))) {
      throw new RoomError(409, '该职位正在执行中，请先停止或等待本轮完成');
    }

    // Auto-create a deterministic checkpoint if there is substantial uncompacted history
    const msgs = loadMessages(room.id);
    const cps = loadCheckpoints(room.id);
    const latestCpSeq = cps.length ? cps[cps.length - 1].upToSeq : 0;
    const uncompacted = msgs.filter(m => m.seq > latestCpSeq);
    if (uncompacted.length >= 8 && !compactingRooms.has(roomId)) {
      try {
        await compactRoom(roomId, { keepRecent: 4, useAi: false });
      } catch { /* ignore if not enough to compact */ }
    }

    const latestRoom = store.getRoom(roomId);
    if (!latestRoom || !latestRoom.members[roleId]) throw new RoomError(404, '群聊大厅或成员已不存在');
    const curMember = latestRoom.members[roleId];

    // Retire old Task, kill PTY, AND release any repo write lock held by this member (e.g. if it was stalled in needs_you!)
    const retired = teardownMemberSession(roomId, roleId, curMember, { archiveTask: true, removeTasks: false });
    const latestCpsAfter = loadCheckpoints(roomId);
    const resetBaselineSeq = latestCpsAfter.length
      ? latestCpsAfter[latestCpsAfter.length - 1].upToSeq
      : Math.max(0, latestRoom.lastSeq - 4);

    const freshRoom = store.getRoom(roomId) ?? latestRoom;
    const updated: ChatRoom = {
      ...freshRoom,
      members: {
        ...freshRoom.members,
        [roleId]: {
          ...curMember,
          taskId: null,
          sessionId: null,
          launchFingerprint: undefined,
          retiredTaskIds: retired,
          lastDeliveredSeq: 0,
          contextResetAtSeq: resetBaselineSeq,
          status: 'idle',
          queueReason: undefined,
          lastError: undefined,
        },
      },
      updatedAt: Date.now(),
    };
    persistAndEmitRoom(updated);
    const roleName = store.getRole(roleId)?.name ?? roleId;
    addSystemMessage(roomId, `已对 @${roleName} 执行无损上下文重置接力：旧会话用量记录已完整保留，下次 @ 时将以精简摘要 + 近期原文开启全新低水位会话。`);
    void pumpQueues(roomId);
    return getRoom(roomId);
  }

  function getReferencedAttachments(): Set<string> {
    const refs = new Set<string>();
    const attRe = /\b\d+-[0-9a-f]{8}(?:-[^\\/:*?"<>|\x00-\x20]{1,48})?\.[a-z0-9]{1,12}\b/gi;
    for (const room of store.rooms()) {
      for (const msg of loadMessages(room.id)) {
        if (!msg.attachments?.length) continue;
        for (const raw of msg.attachments) {
          for (const m of raw.matchAll(attRe)) refs.add(m[0]);
        }
      }
    }
    return refs;
  }

  function onExternalSessionChange(projectId: string): void {
    const proj = store.getProject(projectId);
    if (!proj) return;
    emitRepoRooms(normRepoPath(proj.path));
  }

  function checkTerminalInputLock(sessionId: string): { allowed: boolean; reason?: string } {
    const sess = sessions.list().find(s => s.id === sessionId);
    if (!sess) return { allowed: true };
    const task = store.getTask(sess.taskId);
    if (!task?.roomId || !task.roomRoleId) return { allowed: true };
    const room = store.getRoom(task.roomId);
    const role = store.getRole(task.roomRoleId);
    if (!room || !role) return { allowed: true };
    const member = room.members[task.roomRoleId];
    // Check BOTH current role policy AND the actual launch fingerprint of this PTY so a formerly writable PTY
    // whose role was edited to readOnly mid-turn can NEVER bypass the repo write lock!
    const fp = member?.launchFingerprint;
    const ptyWasWritable = !fp || fp.includes('|rw|') || fp.startsWith('agy|');
    if (!needsRepoWriteLock(role) && !ptyWasWritable) return { allowed: true };
    const repoKey = repoKeyForRoom(room);
    if (!repoKey) return { allowed: true };
    const lock = repoWriteLocks.get(repoKey);
    // Allow input ONLY when THIS session currently holds the repo write lock (and is not being released/killed).
    if (lock && lock.roomId === room.id && lock.roleId === role.id && !lock.releasing) {
      return { allowed: true };
    }
    if (lock) {
      const holderName = store.getRole(lock.roleId)?.name ?? lock.roleId;
      return {
        allowed: false,
        reason: lock.releasing
          ? `正在等待 @${holderName} 原进程退出并释放写锁，暂不可输入`
          : `仓库写锁正由 @${holderName} 持有，暂不可向其他可写成员终端直接输入命令`,
      };
    }
    return {
      allowed: false,
      reason: '可写职位终端请通过群聊 @ 调度触发，以受仓库单写锁保护',
    };
  }

  return {
    listRoles,
    createRole,
    updateRole,
    deleteRole,
    resetDefaultRoles,
    listRooms,
    getRoom,
    createRoom,
    updateRoom,
    deleteRoom,
    cleanupProjectRooms,
    getRoomHistory,
    sendHumanMessage,
    triggerRoleManually,
    onMemberStop,
    onSessionChange,
    pauseRoom,
    stopMember,
    resumeRoom,
    releaseWriteLock,
    getDiagnostics,
    compactMember,
    compactRoom,
    resetMemberContext,
    getReferencedAttachments,
    onExternalSessionChange,
    checkTerminalInputLock,
    isRoomTask: (task: Task | undefined) => Boolean(task?.roomId),
  };
}
