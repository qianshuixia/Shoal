import { describe, expect, it } from 'vitest';
import { classifyBgTasks, formatBgTrayLabel, mergeBgTasks } from './bgTasks.ts';

describe('mergeBgTasks', () => {
  it('synthesizes a PTY fallback item when terminal footer reports running shells missing from transcript', () => {
    const merged = mergeBgTasks(
      undefined,
      { count: 1, label: '1 shell', footerClear: false },
      false,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: 'pty-bg-shell',
      kind: 'shell',
      name: '终端后台脚本',
      status: 'running',
    });
    expect(merged[0].summary).toContain('1 shell');
  });

  it('does not duplicate when transcript already covers the PTY running shell count', () => {
    const merged = mergeBgTasks(
      [{ id: 'b4kk', kind: 'shell', name: '全套自检', status: 'running' }],
      { count: 1, label: '1 shell', footerClear: false },
      false,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('b4kk');
  });

  it('settles stale running transcript items when idle footer is stably clear past launch grace and stamps updatedAt', () => {
    const now = 100_000;
    const merged = mergeBgTasks(
      [
        { id: 'old', kind: 'shell', name: '旧脚本', status: 'running', startedAt: now - 120_000, updatedAt: now - 120_000 },
        { id: 'fresh', kind: 'shell', name: '刚启动', status: 'running', startedAt: now - 1_000, updatedAt: now - 1_000 },
      ],
      { count: 0, footerClear: true },
      false,
      { clearConfirmedAt: now, now },
    );
    expect(merged[0].status).toBe('stopped');
    expect(merged[0].updatedAt).toBe(now);
    expect(merged[1].status).toBe('running');
  });

  it('settles a task whose footer cleared early once real wall clock passes the 5s launch grace window', () => {
    const t0 = 50_000;
    const clearAt = t0 + 1_500;
    const item = { id: 'early', kind: 'shell' as const, name: '早清底栏', status: 'running' as const, startedAt: t0, updatedAt: t0 };

    // Inside 5s launch grace -> stays running.
    const duringGrace = mergeBgTasks([item], { count: 0, footerClear: true }, false, { clearConfirmedAt: clearAt, now: clearAt });
    expect(duringGrace[0].status).toBe('running');

    // Past 5s grace with the same fixed `clearConfirmedAt` -> settles cleanly with updatedAt at grace expiry (fresh 60s linger).
    const afterGrace = mergeBgTasks([item], { count: 0, footerClear: true }, false, { clearConfirmedAt: clearAt, now: clearAt + 10_000 });
    expect(afterGrace[0].status).toBe('stopped');
    expect(afterGrace[0].updatedAt).toBe(t0 + 5_000);

    // Calling without explicit `now` uses live wall clock (not frozen `clearAt`)!
    const liveClock = mergeBgTasks([item], { count: 0, footerClear: true }, false, { clearConfirmedAt: clearAt });
    expect(liveClock[0].status).toBe('stopped');
  });

  it('settles all running items and ignores PTY fallback once session exits', () => {
    const merged = mergeBgTasks(
      [{ id: 'b1', kind: 'shell', name: '后台脚本', status: 'running' }],
      { count: 1, label: '1 shell', footerClear: false },
      true,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].status).toBe('stopped');
  });
});

describe('classifyBgTasks & formatBgTrayLabel', () => {
  it('converges recovered retry failures into collapsed history and keeps pill green/auto-lingering', () => {
    const view = classifyBgTasks([
      { id: 't1', kind: 'shell', name: '探针1', status: 'error', exitCode: 1, recovered: true, updatedAt: 1000 },
      { id: 't2', kind: 'shell', name: '探针2', status: 'error', exitCode: 1, recovered: true, updatedAt: 2000 },
      { id: 't3', kind: 'shell', name: '首次灌入', status: 'done', exitCode: 0, updatedAt: 3000 },
      { id: 't4', kind: 'shell', name: '纯净重灌', status: 'done', exitCode: 0, updatedAt: 5000 },
    ]);

    expect(view.tone).toBe('is-done');
    expect(view.shouldAutoOpen).toBe(false);
    expect(view.activeErrors).toHaveLength(0);
    expect(view.recoveredErrors.map(t => t.id)).toEqual(['t2', 't1']);
    expect(view.primary.map(t => t.id)).toEqual(['t4', 't3']);
    expect(view.collapsed.map(t => t.id)).toEqual(['t2', 't1']);
    expect(view.collapsedKind).toBe('recovered');
    expect(view.autoLingerSignature).not.toBeNull();
    expect(view.dismissableSignature).not.toBeNull();
    expect(formatBgTrayLabel(view, { hasTodos: true, hasSubs: false })).toBe('后台脚本 2 ✓');
  });

  it('keeps running scripts prioritized over unrecovered errors and blocks dismiss while running', () => {
    const view = classifyBgTasks([
      { id: 'e1', kind: 'shell', name: '失败脚本', status: 'error', exitCode: 1, updatedAt: 1000 },
      { id: 'r1', kind: 'shell', name: '重试脚本', status: 'running', startedAt: 2000 },
    ]);

    expect(view.tone).toBe('is-running');
    expect(view.shouldAutoOpen).toBe(true);
    expect(view.dismissableSignature).toBeNull();
    expect(view.autoLingerSignature).toBeNull();
    expect(view.primary.map(t => t.id)).toEqual(['r1', 'e1']);
    expect(formatBgTrayLabel(view, { hasTodos: false, hasSubs: false })).toBe('后台脚本 · 重试脚本');
  });

  it('surfaces unrecovered errors with stable dismiss button when idle and converges server-recovered failures cleanly', () => {
    const idleErr = classifyBgTasks([
      { id: 'e1', kind: 'shell', name: '失败测试', status: 'error', exitCode: 1, updatedAt: 1000 },
    ]);
    expect(idleErr.tone).toBe('is-error');
    expect(idleErr.shouldAutoOpen).toBe(true);
    expect(idleErr.autoLingerSignature).toBeNull();
    expect(idleErr.dismissableSignature).not.toBeNull();
    expect(formatBgTrayLabel(idleErr, { hasTodos: false, hasSubs: false })).toBe('后台脚本 1 失败');

    const recoveredOnly = classifyBgTasks([
      { id: 'e1', kind: 'shell', name: '中间试错', status: 'error', exitCode: 1, recovered: true, updatedAt: 1000 },
    ]);
    expect(recoveredOnly.tone).toBe('is-stopped');
    expect(recoveredOnly.shouldAutoOpen).toBe(false);
    expect(recoveredOnly.activeErrors).toHaveLength(0);
    expect(recoveredOnly.autoLingerSignature).not.toBeNull();
    // Server transitioning `recovered` MUST NOT mutate dismissableSignature so a manually dismissed failure stays hidden.
    expect(recoveredOnly.dismissableSignature).toBe(idleErr.dismissableSignature);
    expect(formatBgTrayLabel(recoveredOnly, { hasTodos: true, hasSubs: false })).toBe('后台脚本 1 已结束');

    const daemonCrash = classifyBgTasks([
      { id: 'd1', kind: 'daemon', name: 'dev server', status: 'error', exitCode: 1, updatedAt: 1000 },
    ]);
    expect(daemonCrash.tone).toBe('is-error');
    expect(daemonCrash.shouldAutoOpen).toBe(true);
    expect(daemonCrash.activeErrors).toHaveLength(1);
    expect(daemonCrash.autoLingerSignature).toBeNull();
    expect(daemonCrash.dismissableSignature).not.toBeNull();
  });
});
