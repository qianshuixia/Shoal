import type { Project, SessionInfo, Task } from '../../../shared/protocol.ts';
import { awaitingDelegation, delegationState, isActionableReview } from '../../../shared/protocol.ts';
import { isActiveFilterTask, nestDelegated, taskActivityAt } from '../util.ts';

export type MobileHomeTab = 'cockpit' | 'active' | 'all' | 'archived';

// Lower number = higher priority (shown earlier on mobile).
// 0: needs_you / blocked / limit (or delegated child needs_you)
// 1: working / starting / awaiting active delegation (or delegated child working/rework)
// 2: actionable review (待验收) or child review
// 3: live idle session (活跃就绪窗口)
// 4: live approved session
// 5: exited / unstarted (non-archived)
// 6: archived / empty project
export type MobilePriorityTier = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface MobileTaskFamily {
  parent: Task;
  parentSession?: SessionInfo;
  isOrphanChild: boolean;
  activeKids: Task[];
  closedKids: Task[];
  priority: MobilePriorityTier;
  activityAt: number;
  isLiveActive: boolean;
  isExitedStopped: boolean;
}

export interface MobileProjectSection {
  project: Project;
  families: MobileTaskFamily[];
  activeFamilies: MobileTaskFamily[];
  activeFamilyCount: number;
  runningCount: number;
  priority: MobilePriorityTier;
  activityAt: number;
}

export interface MobileHomeHierarchy {
  sections: MobileProjectSection[];
  archivedTasks: Task[];
  counts: {
    active: number;   // active families + active kids
    all: number;      // all non-archived regular tasks
    archived: number; // standalone archived tasks (excluding closed kids nested under listed parents)
  };
}

function childSortOrder(task: Task, session?: SessionInfo): number {
  const st = delegationState(task, session);
  if (st === 'needs_you') return 0;
  if (st === 'working' || st === 'rework') return 1;
  if (st === 'review') return 2;
  if (st === 'failed') return 3;
  return 4;
}

function childPriorityTier(task: Task, session?: SessionInfo): MobilePriorityTier {
  const st = delegationState(task, session);
  if (st === 'needs_you') return 0;
  if (st === 'working' || st === 'rework') return 1;
  if (st === 'review') return 2;
  if (session && session.status !== 'exited') return 3;
  return 5;
}

function parentPriorityTier(
  task: Task,
  session: SessionInfo | undefined,
  allTasks: readonly Task[],
  sessionsById: ReadonlyMap<string, SessionInfo>,
): MobilePriorityTier {
  if (task.phase === 'archived') return 6;
  const awaiting = awaitingDelegation(task, allTasks, sessionsById);
  if (session && session.status !== 'exited') {
    if (session.blocked || session.limit || session.status === 'needs_you') return 0;
    if (awaiting && awaiting.needsYou > 0) return 0;
    if (session.status === 'working' || session.status === 'starting') return 1;
    if (awaiting && (awaiting.open > 0 || awaiting.queued > 0)) return 1;
    if (isActionableReview(task, allTasks, sessionsById, false)) return 2;
    if (task.phase === 'approved') return 4;
    return 3;
  }
  if (awaiting) return awaiting.needsYou > 0 ? 0 : 1;
  if (isActionableReview(task, allTasks, sessionsById, false)) return 2;
  return 5;
}

function isRunningLike(task: Task, session?: SessionInfo): boolean {
  if (task.phase === 'archived' || !session || session.status === 'exited') return false;
  return (
    session.status === 'working' ||
    session.status === 'starting' ||
    session.status === 'needs_you' ||
    Boolean(session.blocked) ||
    Boolean(session.limit)
  );
}

/**
 * Organizes projects and tasks for the mobile home view:
 * - Groups delegated subtasks directly underneath their parent main task (same closedKid rule as desktop).
 * - Prioritizes active/running/needs-you task windows at the front within each project AND sorts active projects first.
 */
export function buildMobileHomeHierarchy(
  projects: readonly Project[],
  tasks: readonly Task[],
  sessionsById: ReadonlyMap<string, SessionInfo>,
): MobileHomeHierarchy {
  const regularTasks = tasks.filter((t) => !t.roomId);
  const listedIds = new Set(regularTasks.filter((t) => t.phase !== 'archived').map((t) => t.id));
  const isClosedKid = (t: Task) =>
    t.phase === 'archived' && Boolean(t.delegation) && listedIds.has(t.delegation!.parentTaskId);

  const archivedTasks = regularTasks
    .filter((t) => t.phase === 'archived' && !isClosedKid(t))
    .sort((a, b) => b.phaseSince - a.phaseSince || b.createdAt - a.createdAt);

  let totalActiveCount = 0;
  let totalAllNonArchived = 0;

  const sections: MobileProjectSection[] = projects.map((project) => {
    const projTasks = regularTasks.filter(
      (t) => t.projectId === project.id && (t.phase !== 'archived' || isClosedKid(t)),
    );
    totalAllNonArchived += projTasks.filter((t) => t.phase !== 'archived').length;

    const { top, childrenOf } = nestDelegated(projTasks);

    const families: MobileTaskFamily[] = top.map((parent) => {
      const parentSession = parent.sessionId ? sessionsById.get(parent.sessionId) : undefined;
      const kids = childrenOf.get(parent.id) ?? [];
      const activeKids = kids
        .filter((k) => k.phase !== 'archived')
        .sort((a, b) => {
          const sa = a.sessionId ? sessionsById.get(a.sessionId) : undefined;
          const sb = b.sessionId ? sessionsById.get(b.sessionId) : undefined;
          return childSortOrder(a, sa) - childSortOrder(b, sb) || a.delegation!.createdAt - b.delegation!.createdAt;
        });
      const closedKids = kids
        .filter((k) => k.phase === 'archived')
        .sort((a, b) => (b.delegation?.settledAt ?? b.phaseSince) - (a.delegation?.settledAt ?? a.phaseSince));

      let priority: MobilePriorityTier = parent.delegation
        ? childPriorityTier(parent, parentSession)
        : parentPriorityTier(parent, parentSession, projTasks, sessionsById);

      let activityAt = taskActivityAt(parent, parentSession);
      for (const k of activeKids) {
        const ks = k.sessionId ? sessionsById.get(k.sessionId) : undefined;
        const kt = childPriorityTier(k, ks);
        if (kt < priority) priority = kt;
        const ka = taskActivityAt(k, ks);
        if (ka > activityAt) activityAt = ka;
      }

      const isLiveActive = isActiveFilterTask(parent, sessionsById, activeKids.length > 0);
      const isExitedStopped =
        (!parentSession || parentSession.status === 'exited') &&
        parent.phase !== 'review' &&
        activeKids.length === 0;

      return {
        parent,
        parentSession,
        isOrphanChild: Boolean(parent.delegation),
        activeKids,
        closedKids,
        priority,
        activityAt,
        isLiveActive,
        isExitedStopped,
      };
    });

    families.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.activityAt !== b.activityAt) return b.activityAt - a.activityAt;
      return b.parent.createdAt - a.parent.createdAt;
    });

    const activeFamilies = families.filter((f) => f.isLiveActive);
    for (const f of activeFamilies) {
      totalActiveCount += 1 + f.activeKids.length;
    }

    let runningCount = 0;
    for (const f of families) {
      if (isRunningLike(f.parent, f.parentSession)) runningCount++;
      for (const k of f.activeKids) {
        const ks = k.sessionId ? sessionsById.get(k.sessionId) : undefined;
        if (isRunningLike(k, ks)) runningCount++;
      }
    }

    const priority: MobilePriorityTier = families.length > 0 ? families[0].priority : 6;
    const activityAt = families.reduce((max, f) => Math.max(max, f.activityAt), 0);

    return {
      project,
      families,
      activeFamilies,
      activeFamilyCount: activeFamilies.length,
      runningCount,
      priority,
      activityAt,
    };
  });

  sections.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount;
    if (a.activeFamilyCount !== b.activeFamilyCount) return b.activeFamilyCount - a.activeFamilyCount;
    if (a.activityAt !== b.activityAt) return b.activityAt - a.activityAt;
    return a.project.createdAt - b.project.createdAt;
  });

  return {
    sections,
    archivedTasks,
    counts: {
      active: totalActiveCount,
      all: totalAllNonArchived,
      archived: archivedTasks.length,
    },
  };
}
