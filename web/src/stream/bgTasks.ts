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
