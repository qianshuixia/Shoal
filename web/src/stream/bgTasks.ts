import type { StreamBgTask } from '../../../shared/protocol.ts';
import type { PtyBgTasksState } from '../../../shared/ptyLive.ts';

export const FOOTER_CLEAR_GRACE_MS = 5_000;

export function mergeBgTasks(
  serverTasks: StreamBgTask[] | undefined,
  ptyBg: PtyBgTasksState | null,
  exited: boolean,
  opts?: { clearConfirmedAt?: number | null; clearConfirmed?: boolean; now?: number },
): StreamBgTask[] {
  const list: StreamBgTask[] = (serverTasks ?? []).map((t) => ({
    ...t,
    ...(exited && t.status === 'running' ? { status: 'stopped' as const } : {}),
  }));
  if (exited) return list;

  // If Claude's idle status footer is stably confirmed clear of any shells/tasks/monitors,
  // settle stale pre-resume or manually-stopped running transcript entries once past the launch grace window,
  // stamping `updatedAt` with the exact settlement time so DockTray grants a fresh 60s linger window.
  const clearAt = opts?.clearConfirmedAt ?? (opts?.clearConfirmed ? (opts.now ?? Date.now()) : null);
  if (clearAt !== null && ptyBg?.footerClear) {
    const now = opts?.now ?? Date.now();
    for (const item of list) {
      if (item.status === 'running' && (!item.startedAt || now - item.startedAt > FOOTER_CLEAR_GRACE_MS)) {
        const settledAt = item.startedAt ? Math.max(clearAt, item.startedAt + FOOTER_CLEAR_GRACE_MS) : clearAt;
        item.status = 'stopped';
        item.updatedAt = Math.max(item.updatedAt ?? 0, settledAt);
        if (!item.summary) item.summary = '后台脚本已结束';
      }
    }
  }

  if (!ptyBg || ptyBg.count <= 0) return list;

  const runningCount = list.filter((t) => t.status === 'running').length;
  const missing = ptyBg.count - runningCount;
  if (missing <= 0) return list;

  list.push({
    id: 'pty-bg-shell',
    kind: 'shell',
    name: runningCount === 0
      ? (missing === 1 ? '终端后台脚本' : `${missing} 个终端后台脚本`)
      : `另有 ${missing} 个终端后台脚本`,
    status: 'running',
    summary: ptyBg.label
      ? `终端状态栏显示：${ptyBg.label}（可切到终端查看输出或按 ↓ 管理）`
      : '终端正在运行后台脚本（可切到终端查看输出或管理）',
  });

  return list;
}

export interface BgTaskClassification {
  sorted: StreamBgTask[];
  running: StreamBgTask[];
  activeErrors: StreamBgTask[];
  recoveredErrors: StreamBgTask[];
  done: StreamBgTask[];
  stopped: StreamBgTask[];
  primary: StreamBgTask[];
  collapsed: StreamBgTask[];
  collapsedKind: 'finished' | 'recovered' | null;
  autoLingerSignature: string | null;
  dismissableSignature: string | null;
  tone: 'is-running' | 'is-error' | 'is-done' | 'is-stopped';
  shouldAutoOpen: boolean;
}

export function isRecoveredBgError(bg: StreamBgTask): boolean {
  return bg.status === 'error' && Boolean(bg.recovered);
}

function bgSortRank(bg: StreamBgTask): number {
  if (bg.status === 'running') return 0;
  if (bg.status === 'error') return bg.recovered ? 4 : 1;
  if (bg.status === 'done') return 2;
  return 3;
}

function bgRecency(bg: StreamBgTask): number {
  return bg.updatedAt ?? bg.startedAt ?? 0;
}

export function classifyBgTasks(
  bgTasks: readonly StreamBgTask[],
): BgTaskClassification {
  const sorted = [...bgTasks].sort((a, b) => {
    const ra = bgSortRank(a);
    const rb = bgSortRank(b);
    if (ra !== rb) return ra - rb;
    // Keep running scripts in launch order; surface the most recent completed/failed runs first.
    if (ra === 0) return 0;
    return bgRecency(b) - bgRecency(a);
  });

  const running: StreamBgTask[] = [];
  const activeErrors: StreamBgTask[] = [];
  const recoveredErrors: StreamBgTask[] = [];
  const done: StreamBgTask[] = [];
  const stopped: StreamBgTask[] = [];
  for (const t of sorted) {
    if (t.status === 'running') running.push(t);
    else if (t.status === 'error') {
      if (t.recovered) recoveredErrors.push(t);
      else activeErrors.push(t);
    } else if (t.status === 'done') done.push(t);
    else stopped.push(t);
  }

  const active = [...running, ...activeErrors];
  const nonErrorFinished = [...done, ...stopped];
  let primary: StreamBgTask[];
  let collapsed: StreamBgTask[];
  let collapsedKind: 'finished' | 'recovered' | null = null;
  if (active.length > 0) {
    primary = active;
    collapsed = [...nonErrorFinished, ...recoveredErrors];
    collapsedKind = collapsed.length > 0 ? 'finished' : null;
  } else if (nonErrorFinished.length > 0) {
    primary = nonErrorFinished;
    collapsed = recoveredErrors;
    collapsedKind = collapsed.length > 0 ? 'recovered' : null;
  } else {
    primary = recoveredErrors;
    collapsed = [];
  }

  const dismissableSignature = running.length === 0 && sorted.length > 0
    ? [...bgTasks]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((t) => `${t.id}:${t.status}:${t.updatedAt ?? 0}`)
        .join('|')
    : null;
  const autoLingerSignature = running.length === 0 && activeErrors.length === 0 && sorted.length > 0
    ? sorted.map((t) => `${t.id}:${t.status}:${t.recovered ? 1 : 0}:${t.updatedAt ?? 0}`).join('|')
    : null;

  let tone: BgTaskClassification['tone'] = 'is-done';
  if (running.length > 0) tone = 'is-running';
  else if (activeErrors.length > 0) tone = 'is-error';
  else if (done.length > 0) tone = 'is-done';
  else tone = 'is-stopped';

  return {
    sorted,
    running,
    activeErrors,
    recoveredErrors,
    done,
    stopped,
    primary,
    collapsed,
    collapsedKind,
    autoLingerSignature,
    dismissableSignature,
    tone,
    shouldAutoOpen: running.length > 0 || activeErrors.length > 0,
  };
}

export function formatBgTrayLabel(
  view: BgTaskClassification,
  opts: { hasTodos: boolean; hasSubs: boolean },
): string {
  const total = view.sorted.length;
  if (view.running.length > 0) {
    const lead = view.running[0];
    return view.running.length === 1 && lead && !opts.hasTodos && !opts.hasSubs
      ? `后台脚本 · ${lead.name}`
      : `后台脚本 ${view.running.length} 运行中`;
  }
  if (view.activeErrors.length > 0) {
    return `后台脚本 ${view.activeErrors.length} 失败`;
  }
  if (view.done.length > 0) {
    return `后台脚本 ${view.done.length} ✓`;
  }
  if (view.stopped.length > 0 && view.recoveredErrors.length === 0) {
    return `后台脚本 ${total} 已停止`;
  }
  return `后台脚本 ${total} 已结束`;
}
