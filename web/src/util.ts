import type { CopyableSessionId, SessionInfo, SessionStatus, Snapshot, Task, UsageCounts } from '../../shared/protocol.ts';
import { isActionableReview, shortSessionId, usageCacheHitRate } from '../../shared/protocol.ts';

// 0: live active/review/idle/starting, 1: live approved, 2: exited.
export function taskBand(task: Pick<Task, 'phase'>, session?: Pick<SessionInfo, 'status'>): 0 | 1 | 2 {
  if (!session || session.status === 'exited') return 2;
  return task.phase === 'approved' ? 1 : 0;
}

// Whether a top-level task belongs in the focused 活跃 sidebar view:
// - Live active sessions (starting / idle / working / needs_you / quota limit)
// - Unapproved review tasks (待验收), even if the session process has exited
// - Any non-archived parent that still has an open (non-archived) delegated child
// Approved (已通过), archived (已归档), and non-review exited tasks are excluded.
export function isActiveFilterTask(
  task: Pick<Task, 'phase' | 'sessionId'>,
  sessionsById: ReadonlyMap<string, Pick<SessionInfo, 'status'>>,
  hasOpenKids = false,
): boolean {
  if (task.phase === 'archived') return false;
  if (hasOpenKids) return true;
  if (task.phase === 'review') return true;
  if (task.phase !== 'active') return false;
  const session = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
  return !!session && session.status !== 'exited';
}

// Filter a project's listed tasks for the 活跃 sidebar view: keep only matching top-level tasks and their open
// (non-archived) delegated children. Closed delegations are omitted in 活跃 mode.
export function activeFilterTasks(
  tasks: readonly Task[],
  sessionsById: ReadonlyMap<string, Pick<SessionInfo, 'status'>>,
): { top: Task[]; childrenOf: Map<string, Task[]> } {
  const { top, childrenOf } = nestDelegated(tasks);
  const activeTop: Task[] = [];
  const activeChildren = new Map<string, Task[]>();
  for (const t of top) {
    const openKids = (childrenOf.get(t.id) ?? []).filter((k) => k.phase !== 'archived');
    if (!isActiveFilterTask(t, sessionsById, openKids.length > 0)) continue;
    activeTop.push(t);
    if (openKids.length > 0) activeChildren.set(t.id, openKids);
  }
  return { top: activeTop, childrenOf: activeChildren };
}

// Recency key for sorting within a band (descending). Live sessions intentionally ignore statusSince / phaseSince so
// background hook transitions (working <-> needs_you <-> review) never move rows under the pointer.
export function taskActivityAt(
  task: Pick<Task, 'createdAt' | 'phaseSince' | 'lastActiveAt'>,
  session?: Pick<SessionInfo, 'status' | 'startedAt' | 'statusSince'>,
): number {
  const base = Math.max(task.lastActiveAt ?? 0, session?.startedAt ?? 0, task.createdAt);
  if (!session || session.status === 'exited') {
    return Math.max(base, session?.statusSince ?? 0, task.phaseSince ?? 0);
  }
  return base;
}

export function sortProjectTasks(tasks: readonly Task[], sessionsById: ReadonlyMap<string, SessionInfo>): Task[] {
  return [...tasks].sort((a, b) => {
    const sa = a.sessionId ? sessionsById.get(a.sessionId) : undefined;
    const sb = b.sessionId ? sessionsById.get(b.sessionId) : undefined;
    const ba = taskBand(a, sa);
    const bb = taskBand(b, sb);
    if (ba !== bb) return ba - bb;
    return (
      taskActivityAt(b, sb) - taskActivityAt(a, sa)
      || (sb?.startedAt ?? 0) - (sa?.startedAt ?? 0)
      || b.createdAt - a.createdAt
    );
  });
}

// Delegated tasks whose main task is in the same list nest under it (oldest dispatch first); the rest stay top level in
// their given order, including delegated tasks whose main task is gone or lives elsewhere.
export function nestDelegated(tasks: readonly Task[]): { top: Task[]; childrenOf: Map<string, Task[]> } {
  const ids = new Set(tasks.map((t) => t.id));
  const top: Task[] = [];
  const childrenOf = new Map<string, Task[]>();
  for (const t of tasks) {
    const parent = t.delegation?.parentTaskId;
    if (parent && parent !== t.id && ids.has(parent)) {
      const list = childrenOf.get(parent);
      if (list) list.push(t);
      else childrenOf.set(parent, [t]);
    } else {
      top.push(t);
    }
  }
  for (const list of childrenOf.values()) list.sort((a, b) => a.delegation!.createdAt - b.delegation!.createdAt);
  return { top, childrenOf };
}

export const STATUS_LABEL: Record<SessionStatus, string> = {
  starting: '启动中',
  idle: '就绪',
  working: '工作中',
  needs_you: '需要你',
  exited: '已退出',
};

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  const [d, s] = n < 1e6 ? [1e3, 'K'] : n < 1e9 ? [1e6, 'M'] : [1e9, 'B'];
  const v = n / d;
  return (v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : v.toFixed(0)) + s;
}

export const hitRate = usageCacheHitRate;
export const fmtPct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(v > 0 && v < 0.1 ? 1 : 0)}%`);

export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}:${String(rem).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  return `${h}:${String(m % 60).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function waitText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `等 ${s}秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `等 ${m}分`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `等 ${h}时${rest}分` : `等 ${h}时`;
}

// Shared by desktop and phone so both count 需要你 / 待验收 the same way.
// Sessions that want the user, oldest first: asked a question (需要你, task still active) / finished a task (待验收).
// A delegated task's finished round is the main task's to review, so it never counts as 待验收.
export function needsList(d: Pick<Snapshot, 'tasks' | 'sessions'>): string[] {
  const byId = new Map(d.tasks.map((t) => [t.id, t]));
  return d.sessions
    .filter((s) => {
      const t = byId.get(s.taskId);
      return s.status === 'needs_you' && t?.phase === 'active' && !t.roomId;
    })
    .sort((a, b) => a.statusSince - b.statusSince)
    .map((s) => s.id);
}

export function reviewList(d: Pick<Snapshot, 'tasks' | 'sessions'>): string[] {
  const sessionsById = new Map(d.sessions.map((s) => [s.id, s]));
  return d.tasks
    .filter((t) => isActionableReview(t, d.tasks, sessionsById, true))
    .sort((a, b) => a.phaseSince - b.phaseSince)
    .map((t) => t.sessionId!);
}

const MODEL_EFFORT_RE = /^(.+?)[-_](xhigh|high|medium|low|minimal|max)$/i;

// Splits a CLI model slug such as "gemini-4-neon-xhigh" into a base name and optional uppercase effort badge.
export function splitModelEffort(raw: string): { name: string; effort?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { name: '' };
  const m = MODEL_EFFORT_RE.exec(trimmed);
  if (!m) return { name: trimmed };
  return { name: m[1], effort: m[2].toUpperCase() };
}

// Active task title shimmer: active during CLI startup and running turns, paused when blocked, rate-limited, idle, or archived.
export function isTitleShimmering(
  task: Pick<Task, 'phase'> | undefined,
  session: Pick<SessionInfo, 'status' | 'blocked' | 'limit'> | undefined,
): boolean {
  if (!session || task?.phase === 'archived') return false;
  if (session.blocked || session.limit) return false;
  return session.status === 'starting' || session.status === 'working';
}

export function fmtCompactDateTime(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return '刚刚';
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}天前`;
  const d = new Date(ts);
  const cur = new Date(now);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === cur.getFullYear()) return `${mm}-${dd}`;
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function fmtFullDateTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function formatSessionIdCopyNotice(resolved: CopyableSessionId, ok: boolean, privacy = false): string {
  if (!ok) return '复制会话 ID 失败';
  if (privacy) {
    return resolved.kind === 'native'
      ? '已复制会话 ID'
      : '暂无原生会话 ID，已复制 Shoal ID';
  }
  const short = shortSessionId(resolved.id);
  return resolved.kind === 'native'
    ? `已复制会话 ID（${short}）`
    : `暂无原生会话 ID，已复制 Shoal ID（${short}）`;
}

// Reactively strips short session IDs from already-displayed toast/banner notices if privacy mode is toggled on.
export function redactSessionIdNotice(text: string): string {
  return text.replace(/(已复制(?:会话| Shoal| Shoal 内部) ID)（[^）]+）/g, '$1');
}

export function sessionIdTooltip(resolved: CopyableSessionId | null, privacy: boolean): string {
  if (!resolved) return '暂无会话 ID';
  if (privacy) {
    return resolved.kind === 'native' ? '复制会话 ID' : '暂无原生会话 ID，点击复制 Shoal ID';
  }
  return resolved.kind === 'native'
    ? `复制会话 ID：${resolved.id}`
    : `暂无原生会话 ID，点击复制 Shoal ID：${resolved.id}`;
}

