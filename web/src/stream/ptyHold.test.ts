import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPtyLiveHoldBuffer } from './ptyHold.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('createPtyLiveHoldBuffer', () => {
  it('holds subagents across a transient blank ConPTY frame (1 -> 0 -> 1) without dropping tray visibility', () => {
    vi.useFakeTimers();
    const expired: Array<ReturnType<ReturnType<typeof createPtyLiveHoldBuffer>['push']>> = [];
    const buf = createPtyLiveHoldBuffer(260, (m) => expired.push(m));
    const sub = {
      kind: 'subagent' as const,
      name: 'gemini-reviewer',
      role: '后端只读评审',
      model: 'Gemini 4 Carbon',
      summary: 'Checking...',
      elapsedText: '12s',
      status: 'running' as const,
    };

    const f1 = buf.push({ subagents: [sub] });
    expect(f1?.subagents).toEqual([sub]);

    // Frame 2: blank ConPTY redraw while subagent is still running -> held seamlessly!
    const f2 = buf.push({});
    expect(f2?.subagents).toEqual([sub]);

    // Frame 3: subagent bar reappears after 80ms -> timer cancelled, never dropped to 0.
    vi.advanceTimersByTime(80);
    const f3 = buf.push({ subagents: [{ ...sub, elapsedText: '13s' }] });
    expect(f3?.subagents).toHaveLength(1);
    expect(f3?.subagents?.[0].elapsedText).toBe('13s');

    vi.advanceTimersByTime(400);
    expect(expired).toHaveLength(0);
    buf.dispose();
  });

  it('clears held subagents once blank persists beyond holdMs while keeping independent thinking/answer holds', () => {
    vi.useFakeTimers();
    const expired: Array<ReturnType<ReturnType<typeof createPtyLiveHoldBuffer>['push']>> = [];
    const buf = createPtyLiveHoldBuffer(260, (m) => expired.push(m));
    const sub = { kind: 'subagent' as const, name: 'gemini-reviewer', role: '评审', status: 'running' as const };

    buf.push({ answerText: 'hello', thinkingText: 'thinking', subagents: [sub] });
    // Answer drops while thinking + subagents stay present
    vi.advanceTimersByTime(100);
    const f2 = buf.push({ thinkingText: 'thinking', subagents: [sub] });
    expect(f2?.answerText).toBe('hello');
    expect(f2?.subagents).toEqual([sub]);

    // All three drop -> answer expires first (after remaining 260ms from drop), thinking/subagents later
    vi.advanceTimersByTime(260);
    expect(expired.at(-1)?.answerText).toBeUndefined();
    expect(expired.at(-1)?.thinkingText).toBe('thinking');
    expect(expired.at(-1)?.subagents).toEqual([sub]);

    buf.push({});
    vi.advanceTimersByTime(260);
    expect(expired.at(-1)).toBeNull();
    buf.dispose();
  });
});
