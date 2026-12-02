import { describe, expect, it } from 'vitest';
import type { AgentKind, SessionInfo, SessionStatus, Task, TaskPhase } from '../../shared/protocol.ts';
import { awaitingDelegation, isActionableReview } from '../../shared/protocol.ts';
import { activeFilterTasks, isActiveFilterTask, isTitleShimmering, needsList, nestDelegated, reviewList, sortProjectTasks, splitModelEffort, taskActivityAt } from './util.ts';

function mkTask(id: string, o: {
  agent?: AgentKind;
  sessionId?: string | null;
  createdAt: number;
  phase?: TaskPhase;
  phaseSince?: number;
  lastActiveAt?: number;
}): Task {
  return {
    id,
    projectId: 'p1',
    title: id,
    prompt: '',
    titleAuto: false,
    color: '#8baeda',
    agent: o.agent ?? 'claude',
    sessionId: o.sessionId === undefined ? `s-${id}` : o.sessionId,
    createdAt: o.createdAt,
    phase: o.phase ?? 'active',
    phaseSince: o.phaseSince ?? o.createdAt,
    ...(o.lastActiveAt !== undefined && { lastActiveAt: o.lastActiveAt }),
  };
}

function mkSession(id: string, taskId: string, o: {
  agent?: AgentKind;
  status: SessionStatus;
  startedAt: number;
  statusSince?: number;
}): SessionInfo {
  return {
    id,
    taskId,
    agent: o.agent ?? 'claude',
    nativeSessionId: `n-${id}`,
    resumable: true,
    status: o.status,
    statusSince: o.statusSince ?? o.startedAt,
    startedAt: o.startedAt,
    exitCode: o.status === 'exited' ? 0 : null,
    cols: 120,
    rows: 36,
  };
}

describe('sortProjectTasks', () => {
  it('orders exited sessions by most recent activity descending instead of oldest creation or vendor', () => {
    // Exact reproduction of mixed-vendor exited list: two older claude tasks followed by three newer agy tasks.
    const tasks = [
      mkTask('claude-old-1', { agent: 'claude', createdAt: 1000 }),
      mkTask('claude-old-2', { agent: 'claude', createdAt: 2000 }),
      mkTask('agy-mid-1', { agent: 'agy', createdAt: 3000 }),
      mkTask('agy-idle', { agent: 'agy', createdAt: 4000 }),
      mkTask('agy-latest', { agent: 'agy', createdAt: 5000 }),
    ];
    const sessions = new Map<string, SessionInfo>([
      ['s-claude-old-1', mkSession('s-claude-old-1', 'claude-old-1', { agent: 'claude', status: 'exited', startedAt: 1000, statusSince: 1500 })],
      ['s-claude-old-2', mkSession('s-claude-old-2', 'claude-old-2', { agent: 'claude', status: 'exited', startedAt: 2000, statusSince: 2500 })],
      // Both agy-mid-1 and agy-latest were running until server restart at t=9000; startedAt breaks the tie.
      ['s-agy-mid-1', mkSession('s-agy-mid-1', 'agy-mid-1', { agent: 'agy', status: 'exited', startedAt: 6000, statusSince: 9000 })],
      ['s-agy-idle', mkSession('s-agy-idle', 'agy-idle', { agent: 'agy', status: 'exited', startedAt: 4000, statusSince: 4500 })],
      ['s-agy-latest', mkSession('s-agy-latest', 'agy-latest', { agent: 'agy', status: 'exited', startedAt: 6100, statusSince: 9000 })],
    ]);

    expect(sortProjectTasks(tasks, sessions).map((t) => t.id)).toEqual([
      'agy-latest',
      'agy-mid-1',
      'agy-idle',
      'claude-old-2',
      'claude-old-1',
    ]);
  });

  it('places live active above approved open above exited, newest active first, and ignores mid-turn status/phase ticks', () => {
    const tExited = mkTask('exited-recent', { createdAt: 8000, lastActiveAt: 8000 });
    const tApproved = mkTask('approved-open', { createdAt: 7000, phase: 'approved', phaseSince: 7500, lastActiveAt: 7000 });
    const tOlderLive = mkTask('live-older', { agent: 'claude', createdAt: 3000, phase: 'review', phaseSince: 9999, lastActiveAt: 3000 });
    const tNewerLive = mkTask('live-newer', { agent: 'agy', createdAt: 5000, phase: 'active', phaseSince: 5000, lastActiveAt: 5000 });
    const tResumedOld = mkTask('resumed-oldest', { agent: 'codex', createdAt: 1000, phase: 'active', phaseSince: 6000, lastActiveAt: 6000 });

    const sessions = new Map<string, SessionInfo>([
      ['s-exited-recent', mkSession('s-exited-recent', 'exited-recent', { status: 'exited', startedAt: 8000, statusSince: 9500 })],
      ['s-approved-open', mkSession('s-approved-open', 'approved-open', { status: 'needs_you', startedAt: 7000, statusSince: 7500 })],
      // Even though live-older just flipped to review at t=9999, live sessions ignore statusSince/phaseSince so rows never jump mid-click.
      ['s-live-older', mkSession('s-live-older', 'live-older', { status: 'needs_you', startedAt: 3000, statusSince: 9999 })],
      ['s-live-newer', mkSession('s-live-newer', 'live-newer', { status: 'working', startedAt: 5000, statusSince: 5100 })],
      ['s-resumed-oldest', mkSession('s-resumed-oldest', 'resumed-oldest', { status: 'working', startedAt: 6000, statusSince: 6050 })],
    ]);

    expect(taskActivityAt(tOlderLive, sessions.get('s-live-older'))).toBe(3000);
    expect(sortProjectTasks([tExited, tApproved, tOlderLive, tNewerLive, tResumedOld], sessions).map((t) => t.id)).toEqual([
      'resumed-oldest',
      'live-newer',
      'live-older',
      'approved-open',
      'exited-recent',
    ]);
  });
});

describe('nestDelegated', () => {
  const deleg = (id: string, parent: string, createdAt: number): Task => ({
    ...mkTask(id, { createdAt: 1 }),
    delegation: { parentTaskId: parent, brief: id, round: 1, createdAt },
  });

  it('nests children under a main task in the list, oldest dispatch first, and keeps the rest in order', () => {
    const main = mkTask('main', { createdAt: 1 });
    const other = mkTask('other', { createdAt: 2 });
    const late = deleg('late', 'main', 300);
    const early = deleg('early', 'main', 100);
    const orphan = deleg('orphan', 'gone', 50);
    const { top, childrenOf } = nestDelegated([late, main, orphan, other, early]);
    expect(top.map((t) => t.id)).toEqual(['main', 'orphan', 'other']);
    expect(childrenOf.get('main')!.map((t) => t.id)).toEqual(['early', 'late']);
    expect(childrenOf.has('orphan')).toBe(false);
  });
});

describe('needsList / reviewList', () => {
  it('counts 需要你 only on active tasks and 待验收 only on main tasks with a live session, oldest first', () => {
    const tasks = [
      mkTask('ask-late', { createdAt: 1 }),
      mkTask('ask-early', { createdAt: 1 }),
      mkTask('review-old', { createdAt: 1, phase: 'review', phaseSince: 10 }),
      mkTask('review-new', { createdAt: 1, phase: 'review', phaseSince: 20 }),
      { ...mkTask('review-deleg', { createdAt: 1, phase: 'review', phaseSince: 5 }), delegation: { parentTaskId: 'ask-late' } } as Task,
      mkTask('review-gone', { createdAt: 1, phase: 'review', phaseSince: 1 }),
      mkTask('approved', { createdAt: 1, phase: 'approved' }),
    ];
    const sessions = [
      mkSession('s-ask-late', 'ask-late', { status: 'needs_you', startedAt: 1, statusSince: 30 }),
      mkSession('s-ask-early', 'ask-early', { status: 'needs_you', startedAt: 1, statusSince: 3 }),
      // Finished rounds also sit in needs_you; they are 待验收, not 需要你.
      mkSession('s-review-old', 'review-old', { status: 'needs_you', startedAt: 1 }),
      mkSession('s-review-new', 'review-new', { status: 'needs_you', startedAt: 1 }),
      mkSession('s-review-deleg', 'review-deleg', { status: 'needs_you', startedAt: 1 }),
      mkSession('s-approved', 'approved', { status: 'needs_you', startedAt: 1 }),
    ];
    expect(needsList({ tasks, sessions })).toEqual(['s-ask-early', 's-ask-late']);
    expect(reviewList({ tasks, sessions })).toEqual(['s-review-old', 's-review-new']);
  });

  it('suppresses review on main tasks awaiting active delegated children without misreporting them as 需要你', () => {
    const mkDeleg = (id: string, parent: string, o: { phase?: TaskPhase; phaseSince?: number; round?: number; outcome?: 'accepted' | 'canceled' } = {}): Task => ({
      ...mkTask(id, { createdAt: 10, phase: o.phase ?? 'active', phaseSince: o.phaseSince ?? 10 }),
      delegation: { parentTaskId: parent, brief: id, round: o.round ?? 1, createdAt: 10, ...(o.outcome ? { outcome: o.outcome, settledAt: 20 } : {}) },
    });

    // Main paused in review while child-1 is working and child-2 is blocked on permission (needs_you).
    const main = mkTask('main', { createdAt: 1, phase: 'review', phaseSince: 100 });
    const childRun = mkDeleg('c-run', 'main', { phase: 'active', phaseSince: 10 });
    const childBlocked = mkDeleg('c-blk', 'main', { phase: 'active', phaseSince: 10 });
    const tasks = [main, childRun, childBlocked];
    const sessions = [
      mkSession('s-main', 'main', { status: 'needs_you', startedAt: 1, statusSince: 100 }),
      mkSession('s-c-run', 'c-run', { status: 'working', startedAt: 10 }),
      { ...mkSession('s-c-blk', 'c-blk', { status: 'needs_you', startedAt: 10, statusSince: 20 }), blocked: 'permission' as const },
    ];
    const byId = new Map(sessions.map((s) => [s.id, s]));

    expect(awaitingDelegation(main, tasks, byId)).toEqual({
      open: 2,
      working: 1,
      needsYou: 1,
      queued: 0,
      firstNeedsYouTaskId: 'c-blk',
      firstNeedsYouSessionId: 's-c-blk',
    });
    expect(isActionableReview(main, tasks, byId, true)).toBe(false);
    // Main is neither in reviewList nor falsely pushed into needsList; the blocked child is in needsList.
    expect(reviewList({ tasks, sessions })).toEqual([]);
    expect(needsList({ tasks, sessions })).toEqual(['s-c-blk']);

    // Once all children are in terminal/settled states (review / failed / archived) and main queue is empty, review releases (no deadlock).
    const settledTasks = [
      main,
      mkDeleg('c-run', 'main', { phase: 'review', phaseSince: 30 }),
      mkDeleg('c-blk', 'main', { phase: 'active', phaseSince: 10 }), // session exited -> failed
    ];
    const settledSessions = [
      mkSession('s-main', 'main', { status: 'needs_you', startedAt: 1, statusSince: 100 }),
      mkSession('s-c-run', 'c-run', { status: 'needs_you', startedAt: 10, statusSince: 30 }),
      mkSession('s-c-blk', 'c-blk', { status: 'exited', startedAt: 10, statusSince: 40 }),
    ];
    const settledById = new Map(settledSessions.map((s) => [s.id, s]));
    expect(awaitingDelegation(main, settledTasks, settledById)).toBeNull();
    expect(reviewList({ tasks: settledTasks, sessions: settledSessions })).toEqual(['s-main']);

    // Transition window: child already entered review and queued its relay into main (queued > 0) -> still suppressed.
    const queuedSessions = [
      { ...mkSession('s-main', 'main', { status: 'needs_you', startedAt: 1, statusSince: 100 }), queued: 1 },
      settledSessions[1],
      settledSessions[2],
    ];
    expect(awaitingDelegation(main, settledTasks, new Map(queuedSessions.map((s) => [s.id, s])))).toEqual({
      open: 0,
      working: 0,
      needsYou: 0,
      queued: 1,
    });
    expect(reviewList({ tasks: settledTasks, sessions: queuedSessions })).toEqual([]);
  });
});

describe('isActiveFilterTask / activeFilterTasks', () => {
  const deleg = (id: string, parent: string, phase: TaskPhase, createdAt: number): Task => ({
    ...mkTask(id, { createdAt, phase }),
    delegation: { parentTaskId: parent, brief: id, round: 1, createdAt, ...(phase === 'archived' ? { outcome: 'accepted', settledAt: createdAt + 10 } : {}) },
  });

  it('keeps live active sessions and all review tasks (live or exited), while excluding approved, exited, and archived', () => {
    const tasks = [
      mkTask('starting', { createdAt: 1, phase: 'active' }),
      mkTask('idle', { createdAt: 2, phase: 'active' }),
      mkTask('working', { createdAt: 3, phase: 'active' }),
      mkTask('needs', { createdAt: 4, phase: 'active' }),
      mkTask('review-live', { createdAt: 5, phase: 'review' }),
      mkTask('review-exited', { createdAt: 6, phase: 'review' }),
      mkTask('review-nosess', { createdAt: 7, phase: 'review', sessionId: null }),
      mkTask('approved-live', { createdAt: 8, phase: 'approved' }),
      mkTask('approved-exited', { createdAt: 9, phase: 'approved' }),
      mkTask('active-exited', { createdAt: 10, phase: 'active' }),
      mkTask('active-nosess', { createdAt: 11, phase: 'active', sessionId: null }),
      mkTask('archived-live', { createdAt: 12, phase: 'archived' }),
    ];
    const sessions = new Map<string, SessionInfo>([
      ['s-starting', mkSession('s-starting', 'starting', { status: 'starting', startedAt: 1 })],
      ['s-idle', mkSession('s-idle', 'idle', { status: 'idle', startedAt: 2 })],
      ['s-working', mkSession('s-working', 'working', { status: 'working', startedAt: 3 })],
      ['s-needs', mkSession('s-needs', 'needs', { status: 'needs_you', startedAt: 4 })],
      ['s-review-live', mkSession('s-review-live', 'review-live', { status: 'needs_you', startedAt: 5 })],
      ['s-review-exited', mkSession('s-review-exited', 'review-exited', { status: 'exited', startedAt: 6 })],
      ['s-approved-live', mkSession('s-approved-live', 'approved-live', { status: 'needs_you', startedAt: 8 })],
      ['s-approved-exited', mkSession('s-approved-exited', 'approved-exited', { status: 'exited', startedAt: 9 })],
      ['s-active-exited', mkSession('s-active-exited', 'active-exited', { status: 'exited', startedAt: 10 })],
      ['s-archived-live', mkSession('s-archived-live', 'archived-live', { status: 'working', startedAt: 12 })],
    ]);

    expect(tasks.filter((t) => isActiveFilterTask(t, sessions)).map((t) => t.id)).toEqual([
      'starting',
      'idle',
      'working',
      'needs',
      'review-live',
      'review-exited',
      'review-nosess',
    ]);
  });

  it('keeps parents with open delegated kids, strips closed delegated kids, and yields empty top for projects with only approved/exited work', () => {
    const parentApprovedWithOpenKid = mkTask('parent-open-kid', { createdAt: 1, phase: 'approved' });
    const openKid = deleg('kid-open', 'parent-open-kid', 'active', 100);
    const closedKidOnOpen = deleg('kid-closed-1', 'parent-open-kid', 'archived', 90);
    const parentLiveWithClosedKid = mkTask('parent-live', { createdAt: 2, phase: 'active' });
    const closedKidOnLive = deleg('kid-closed-2', 'parent-live', 'archived', 80);
    const approvedAlone = mkTask('approved-alone', { createdAt: 3, phase: 'approved' });
    const exitedAlone = mkTask('exited-alone', { createdAt: 4, phase: 'active' });

    const sessions = new Map<string, SessionInfo>([
      ['s-parent-open-kid', mkSession('s-parent-open-kid', 'parent-open-kid', { status: 'needs_you', startedAt: 1 })],
      ['s-kid-open', mkSession('s-kid-open', 'kid-open', { status: 'working', startedAt: 100 })],
      ['s-parent-live', mkSession('s-parent-live', 'parent-live', { status: 'working', startedAt: 2 })],
      ['s-approved-alone', mkSession('s-approved-alone', 'approved-alone', { status: 'needs_you', startedAt: 3 })],
      ['s-exited-alone', mkSession('s-exited-alone', 'exited-alone', { status: 'exited', startedAt: 4 })],
    ]);

    const res = activeFilterTasks(
      [parentApprovedWithOpenKid, openKid, closedKidOnOpen, parentLiveWithClosedKid, closedKidOnLive, approvedAlone, exitedAlone],
      sessions,
    );
    expect(res.top.map((t) => t.id)).toEqual(['parent-open-kid', 'parent-live']);
    expect(res.childrenOf.get('parent-open-kid')?.map((t) => t.id)).toEqual(['kid-open']);
    expect(res.childrenOf.has('parent-live')).toBe(false);

    // Project with only approved / exited tasks becomes empty in 活跃 mode.
    expect(activeFilterTasks([approvedAlone, exitedAlone], sessions).top).toEqual([]);
  });
});

describe('splitModelEffort', () => {
  it('separates trailing effort tokens into an uppercase badge and leaves plain slugs intact', () => {
    expect(splitModelEffort('gemini-4-neon-xhigh')).toEqual({ name: 'gemini-4-neon', effort: 'XHIGH' });
    expect(splitModelEffort('claude-opus-5-5-medium')).toEqual({ name: 'claude-opus-5-5', effort: 'MEDIUM' });
    expect(splitModelEffort('gpt-5.4')).toEqual({ name: 'gpt-5.4' });
    expect(splitModelEffort('  ')).toEqual({ name: '' });
  });
});

describe('isTitleShimmering', () => {
  it('enables shimmer only while starting or working without blockers, limits, or archive', () => {
    const active = { phase: 'active' as const };
    const archived = { phase: 'archived' as const };
    expect(isTitleShimmering(active, { status: 'starting' })).toBe(true);
    expect(isTitleShimmering(active, { status: 'working' })).toBe(true);
    expect(isTitleShimmering(active, { status: 'idle' })).toBe(false);
    expect(isTitleShimmering(active, { status: 'needs_you' })).toBe(false);
    expect(isTitleShimmering(active, { status: 'exited' })).toBe(false);
    expect(isTitleShimmering(active, { status: 'working', blocked: 'permission' })).toBe(false);
    expect(isTitleShimmering(active, { status: 'starting', blocked: 'startup' })).toBe(false);
    expect(isTitleShimmering(active, { status: 'working', limit: { at: 1, resetsAt: null, message: 'limit' } })).toBe(false);
    expect(isTitleShimmering(archived, { status: 'working' })).toBe(false);
    expect(isTitleShimmering(active, undefined)).toBe(false);
  });
});
