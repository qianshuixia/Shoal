import { describe, expect, it } from 'vitest';
import {
  buildBranchPath,
  buildElbowPath,
  buildTrunkSegments,
  isFlowingDelegationState,
  toneForChild,
  type BranchTarget,
} from './TaskTreeLink.tsx';

describe('TaskTreeLink geometry & state rules', () => {
  it('only streams light for actively running delegation states (working / rework)', () => {
    expect(isFlowingDelegationState('working')).toBe(true);
    expect(isFlowingDelegationState('rework')).toBe(true);
    for (const stopped of ['review', 'needs_you', 'failed', 'accepted', 'canceled', null, undefined] as const) {
      expect(isFlowingDelegationState(stopped)).toBe(false);
    }
  });

  it('maps each delegation state to the right rail tone', () => {
    expect(toneForChild('working', 'active')).toBe('live');
    expect(toneForChild('rework', 'active')).toBe('live');
    expect(toneForChild('needs_you', 'active')).toBe('needs');
    expect(toneForChild('review', 'review')).toBe('open');
    expect(toneForChild('failed', 'active')).toBe('failed');
    expect(toneForChild('accepted', 'archived')).toBe('closed');
    expect(toneForChild('canceled', 'archived')).toBe('closed');
  });

  it('builds exact quarter-circle L-branch paths and lengths', () => {
    const p = buildBranchPath(34.5, 32, 46.5, 70.5, 7);
    // Vertical = (70.5 - 7) - 32 = 31.5; Arc = pi/2 * 7; Horizontal = 46.5 - 41.5 = 5
    expect(p.radius).toBe(7);
    expect(p.d).toBe('M 34.5 32 L 34.5 63.5 A 7 7 0 0 0 41.5 70.5 L 46.5 70.5');
    expect(p.length).toBeCloseTo(31.5 + (Math.PI / 2) * 7 + 5, 6);

    const elbow = buildElbowPath(34.5, 32, 46.5, 70.5, 7);
    expect(elbow.yTurn).toBe(63.5);
    expect(elbow.d).toBe('M 34.5 63.5 A 7 7 0 0 0 41.5 70.5 L 46.5 70.5');
  });

  it('clamps corner radius cleanly when dx or dy is tiny', () => {
    const p = buildBranchPath(10, 20, 10.2, 24, 7);
    expect(p.radius).toBe(0);
    expect(p.d).toBe('M 10 20 L 10 24 L 10.2 24');
    expect(p.length).toBeCloseTo(4.2, 6);
  });

  it('merges same-tone trunk spans and splits mixed running/stopped spans cleanly', () => {
    const allReview: BranchTarget[] = [
      { key: 'a', y: 65.5, xEnd: 46, flowing: false, tone: 'open' },
      { key: 'b', y: 92.5, xEnd: 46, flowing: false, tone: 'open' },
    ];
    expect(buildTrunkSegments(34.5, 32, allReview, 7)).toEqual([
      { yStart: 32, yEnd: 85.5, tone: 'open' },
    ]);

    // Child 1 stopped (review), Child 2 running (live), Child 3 archived (closed):
    // trunk carries live energy down to Child 2, then drops to closed down to Child 3.
    const mixed: BranchTarget[] = [
      { key: 'c1', y: 65.5, xEnd: 46, flowing: false, tone: 'open' },
      { key: 'c2', y: 92.5, xEnd: 46, flowing: true, tone: 'live' },
      { key: 'c3', y: 119.5, xEnd: 46, flowing: false, tone: 'closed' },
    ];
    expect(buildTrunkSegments(34.5, 32, mixed, 7)).toEqual([
      { yStart: 32, yEnd: 85.5, tone: 'live' },
      { yStart: 85.5, yEnd: 112.5, tone: 'closed' },
    ]);

    // Child 1 running (live), Child 2 stopped (review):
    // trunk is live only down to Child 1, then static open down to Child 2.
    const topLive: BranchTarget[] = [
      { key: 'c1', y: 65.5, xEnd: 46, flowing: true, tone: 'live' },
      { key: 'c2', y: 92.5, xEnd: 46, flowing: false, tone: 'open' },
    ];
    expect(buildTrunkSegments(34.5, 32, topLive, 7)).toEqual([
      { yStart: 32, yEnd: 58.5, tone: 'live' },
      { yStart: 58.5, yEnd: 85.5, tone: 'open' },
    ]);
  });
});
