import { beforeEach, describe, expect, it } from 'vitest';
import { claimLaunch, dropStaleLaunchKeys, resetLaunchKeys, settleLaunch } from './launchKeys.ts';

const lost = new TypeError('Failed to fetch');
const answered = (status: number, code?: string) => Object.assign(new Error('x'), { status, code });

describe('launch keys', () => {
  beforeEach(resetLaunchKeys);

  it('keeps the key while the outcome is unknown and drops it once the server answered', () => {
    const first = claimLaunch('task:a', 'fake', false, 1000);
    expect(first.key).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(claimLaunch('task:b', 'fake', false, 1000).key).not.toBe(first.key);
    for (const unknown of [lost, answered(502), answered(524), answered(200, 'bad-response')]) {
      settleLaunch('task:a', unknown);
      expect(claimLaunch('task:a', 'fake', false, 2000).key).toBe(first.key);
    }
    settleLaunch('task:a', answered(409, 'quota-low'));
    const second = claimLaunch('task:a', 'fake', false, 3000);
    expect(second.key).not.toBe(first.key);
    settleLaunch('task:a');
    expect(claimLaunch('task:a', 'fake', false, 4000).key).not.toBe(second.key);
  });

  it('repeats a confirmed quota override only for the same CLI', () => {
    claimLaunch('task:a', 'codex', true, 1000);
    settleLaunch('task:a', lost);
    expect(claimLaunch('task:a', 'codex', false, 2000).force).toBe(true);
    expect(claimLaunch('task:a', 'agy', false, 3000).force).toBe(false);
  });

  it('never expires under an open list, and is dropped on a fresh start long after the last attempt', () => {
    const min = 60_000;
    const first = claimLaunch('site:a', 'fake', false, 0);
    settleLaunch('site:a', lost);
    expect(claimLaunch('site:a', 'fake', false, 60 * min).key).toBe(first.key);
    settleLaunch('site:a', lost);
    dropStaleLaunchKeys(69 * min);
    expect(claimLaunch('site:a', 'fake', false, 69 * min).key).toBe(first.key);
    dropStaleLaunchKeys(79 * min);
    expect(claimLaunch('site:a', 'fake', false, 79 * min).key).not.toBe(first.key);
  });
});
