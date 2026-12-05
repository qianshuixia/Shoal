import { describe, expect, it } from 'vitest';
import { mergeBgTasks } from './bgTasks.ts';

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
