import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  MobileDeviceScope,
  MobileRouteVia,
  SessionInfo,
  Snapshot,
  Task,
  TaskSearchIndexState,
  TaskSearchServerHit,
  TaskSearchServerResponse,
} from '../../../shared/protocol.ts';
import {
  agentLabel,
  awaitingDelegation,
  cleanPreviewText,
  DELEGATION_LABEL,
  DELEGATION_MODE_SHORT,
  delegationDisplayTitle,
  delegationState,
  quotaVendorOf,
  resolveCopyableSessionId,
  shortSessionId,
} from '../../../shared/protocol.ts';
import {
  hasSearchableFreeText,
  MATCH_SOURCE_LABEL,
  searchTasks,
  splitHighlightSegments,
  TASK_SEARCH_QUERY_MAX,
  type TaskSearchScope,
  type TaskSearchSort,
  type TextRange,
} from '../../../shared/taskSearch.ts';
import { AgentIcon } from '../agentIcons.tsx';
import { CheckIcon, CopyIdIcon } from '../bits.tsx';
import { ShoalMark } from '../ShoalMark.tsx';
import { copyText } from '../ContextMenu.tsx';
import { liveWindows, quotaDisplayAgents, QUOTA_WARN, quotaTitle } from '../quota.ts';
import { projectPrivacyAttr, setPrivacy, setPrivacyMode, usePrivacyState } from '../privacy.ts';
import { fmtCompactDateTime, formatSessionIdCopyNotice, isTitleShimmering, needsList, reviewList, sessionIdTooltip, STATUS_LABEL, waitText } from '../util.ts';
import { mobileGet, mobilePost } from './api.ts';
import { ConfirmSheet } from './ConfirmSheet.tsx';
import { ConnBar } from './ConnBar.tsx';
import { MobileCockpit } from './MobileCockpit.tsx';
import { buildMobileHomeHierarchy, type MobileHomeTab, type MobileTaskFamily } from './homeModel.ts';
import { useBackLayer } from './useBackLayer.ts';

const VIA_NAME: Record<MobileRouteVia, string> = {
  lan: '同 Wi-Fi',
  tunnel: 'Cloudflare',
  local: '本机',
};

const RECENT_STOPPED_LIMIT = 2;
const SERVER_SEARCH_DEBOUNCE_MS = 160;

function HighlightedText({ text, ranges }: { text: string; ranges?: readonly TextRange[] }) {
  const segs = splitHighlightSegments(text, ranges);
  return (
    <>
      {segs.map((seg, idx) =>
        seg.hit ? (
          <mark key={idx} className="mob-hl">{seg.text}</mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        ),
      )}
    </>
  );
}

// 「需要你」「待验收」与桌面同源（util.ts 的 needsList / reviewList）；其余是手机端额外提醒（额度、上次中断）。
function needLabel(need: boolean, review: boolean, blocked?: string, hasLimit?: boolean, interrupted?: boolean): string | null {
  if (need) {
    if (blocked === 'permission') return '待终端授权';
    if (blocked === 'startup') return '待确认启动';
    if (hasLimit) return '额度已用完';
    return '需要你';
  }
  if (review) return '待验收';
  if (hasLimit) return '额度已用完';
  if (interrupted) return '上次中断';
  return null;
}

function mainStatusPill(
  task: Task,
  session: SessionInfo | undefined,
  tasks: readonly Task[],
  sessionsById: ReadonlyMap<string, SessionInfo>,
): { text: string; tone: string; pulse?: boolean } {
  const delegSt = delegationState(task, session);
  if (delegSt) {
    const modePrefix = task.delegation?.mode ? `${DELEGATION_MODE_SHORT[task.delegation.mode]} · ` : '';
    const tone =
      delegSt === 'needs_you' ? 'is-warn'
        : delegSt === 'working' || delegSt === 'rework' ? 'is-working'
          : delegSt === 'review' ? 'is-review'
            : delegSt === 'accepted' ? 'is-ok'
              : 'is-muted';
    return {
      text: `${modePrefix}${DELEGATION_LABEL[delegSt]}`,
      tone,
      pulse: delegSt === 'working' || delegSt === 'rework',
    };
  }
  if (task.phase === 'archived') return { text: '已归档', tone: 'is-muted' };
  const awaiting = awaitingDelegation(task, tasks, sessionsById);
  if (awaiting) {
    if (awaiting.needsYou > 0) return { text: '子任务需要你', tone: 'is-warn' };
    if (awaiting.open > 0) return { text: awaiting.open > 1 ? `等委派 ${awaiting.open}` : '等委派', tone: 'is-working', pulse: true };
    return { text: '等回传', tone: 'is-working', pulse: true };
  }
  if (session && session.status !== 'exited') {
    if (session.limit) return { text: '额度用完', tone: 'is-warn' };
    if (session.blocked === 'permission') return { text: '待授权', tone: 'is-warn' };
    if (session.blocked === 'startup') return { text: '待确认', tone: 'is-warn' };
    if (session.status === 'needs_you') return { text: '需要你', tone: 'is-warn' };
    if (session.status === 'working' || session.status === 'starting') {
      return { text: STATUS_LABEL[session.status], tone: 'is-working', pulse: true };
    }
  }
  if (task.phase === 'approved') return { text: '已通过', tone: 'is-ok' };
  if (task.phase === 'review') return { text: '待验收', tone: 'is-review' };
  if (!session || session.status === 'exited') {
    return { text: session?.interrupted ? '上次中断' : '已退出', tone: session?.interrupted ? 'is-warn' : 'is-muted' };
  }
  return { text: STATUS_LABEL[session.status], tone: 'is-live' };
}

function childStatusPill(task: Task, session?: SessionInfo): { text: string; tone: string; pulse?: boolean } {
  const st = delegationState(task, session);
  if (!st) return { text: session ? STATUS_LABEL[session.status] : '已退出', tone: 'is-muted' };
  const tone =
    st === 'needs_you' ? 'is-warn'
      : st === 'working' || st === 'rework' ? 'is-working'
        : st === 'review' ? 'is-review'
          : st === 'accepted' ? 'is-ok'
            : 'is-muted';
  return { text: DELEGATION_LABEL[st], tone, pulse: st === 'working' || st === 'rework' };
}

export interface MobileServerSearchCache {
  query: string;
  hitsByScope: Partial<Record<TaskSearchScope, Map<string, TaskSearchServerHit>>>;
  truncatedByScope: Partial<Record<TaskSearchScope, boolean>>;
  indexState?: TaskSearchIndexState;
}

export interface MobileHomeViewState {
  tab: MobileHomeTab;
  query: string;
  searchScope: TaskSearchScope;
  serverSearch: MobileServerSearchCache;
  collapsedProjects: ReadonlySet<string>;
  collapsedTrees: ReadonlySet<string>;
  expandedClosedKids: ReadonlySet<string>;
  expandedHistoryProjects: ReadonlySet<string>;
  scrollTop: number;
}

export function MobileHome({
  state,
  via,
  effectiveMode = 'full',
  rttMs,
  wsConnected,
  lastSyncAt,
  now,
  viewState,
  onChangeTab,
  onChangeQuery,
  onChangeSearchScope,
  onUpdateServerSearch,
  onToggleProject,
  onToggleTree,
  onToggleClosedKids,
  onToggleProjectHistory,
  onSaveScrollTop,
  onSelectTask,
  onOpenNewTask,
  onNotify,
  onLogout,
}: {
  state: Snapshot;
  via: MobileRouteVia;
  effectiveMode?: MobileDeviceScope;
  rttMs: number | null;
  wsConnected: boolean;
  lastSyncAt: number | null;
  now: number;
  viewState: MobileHomeViewState;
  onChangeTab(tab: MobileHomeTab): void;
  onChangeQuery(q: string): void;
  onChangeSearchScope(scope: TaskSearchScope): void;
  onUpdateServerSearch(updater: (prev: MobileServerSearchCache) => MobileServerSearchCache): void;
  onToggleProject(projectId: string): void;
  onToggleTree(parentTaskId: string): void;
  onToggleClosedKids(parentTaskId: string): void;
  onToggleProjectHistory(projectId: string): void;
  onSaveScrollTop(top: number): void;
  onSelectTask(taskId: string): void;
  onOpenNewTask(projectId?: string): void;
  onNotify(text: string, action?: { label: string; onClick(): void }): void;
  onLogout(): Promise<void>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const [searchingServer, setSearchingServer] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [searchSort, setSearchSort] = useState<TaskSearchSort>('relevance');
  const [serverPollTick, setServerPollTick] = useState(0);
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const privacy = usePrivacyState();
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);
  const handleCopySessionId = useCallback(async (task: Task, session?: SessionInfo) => {
    const resolved = resolveCopyableSessionId(session, task.sessionId);
    if (!resolved) return;
    const ok = await copyText(resolved.id);
    onNotify(formatSessionIdCopyNotice(resolved, ok, privacy.full));
    if (ok) {
      setCopiedTaskId(task.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedTaskId(null), 1500);
    }
  }, [onNotify, privacy.full]);
  const menuLayer = useBackLayer(menuOpen, () => setMenuOpen(false));
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Restore exact scroll offset when returning from a task detail view.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && viewState.scrollTop > 0) {
      el.scrollTop = viewState.scrollTop;
    }
    // Only on initial mount of MobileHome
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sessionsById = useMemo(() => new Map(state.sessions.map((s) => [s.id, s])), [state.sessions]);
  const projectsById = useMemo(() => new Map(state.projects.map((p) => [p.id, p])), [state.projects]);
  const tasksById = useMemo(() => new Map(state.tasks.map((t) => [t.id, t])), [state.tasks]);

  const needIds = useMemo(() => needsList(state), [state]);
  const reviewIds = useMemo(() => reviewList(state), [state]);

  const attention = useMemo(() => {
    const needRank = new Map(needIds.map((id, i) => [id, i]));
    const reviewRank = new Map(reviewIds.map((id, i) => [id, i]));
    const items = state.tasks
      .filter((t) => !t.roomId && t.phase !== 'archived')
      .map((t) => {
        const s = t.sessionId ? sessionsById.get(t.sessionId) : undefined;
        const nr = s ? needRank.get(s.id) : undefined;
        const rr = s ? reviewRank.get(s.id) : undefined;
        const need = needLabel(nr !== undefined, rr !== undefined, s?.blocked, Boolean(s?.limit), Boolean(s?.interrupted));
        if (!need) return null;
        // 置顶顺序同桌面：先需要你（终端按键优先），再待验收，各自按等待时间从久到近。
        const prio = nr !== undefined ? (s?.blocked ? 0 : 1) : rr !== undefined ? 2 : 3;
        const rank = nr ?? rr ?? 0;
        const since = s?.statusSince ?? t.phaseSince;
        return { task: t, session: s, need, prio, rank, waitMs: Math.max(0, now - since) };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    items.sort((a, b) => a.prio - b.prio || a.rank - b.rank || b.waitMs - a.waitMs);
    return items;
  }, [state.tasks, sessionsById, needIds, reviewIds, now]);

  const hierarchy = useMemo(
    () => buildMobileHomeHierarchy(state.projects, state.tasks, sessionsById),
    [state.projects, state.tasks, sessionsById],
  );

  const deferredQuery = useDeferredValue(viewState.query);
  const trimmedQuery = deferredQuery.trim().slice(0, TASK_SEARCH_QUERY_MAX);
  const searchScope = viewState.searchScope;
  const isSearching = viewState.query.trim().length > 0;
  const shouldServerSearch = useMemo(() => hasSearchableFreeText(trimmedQuery), [trimmedQuery]);

  useEffect(() => {
    if (!shouldServerSearch) {
      setSearchingServer(false);
      return;
    }
    const ac = new AbortController();
    setSearchingServer(true);
    const timer = setTimeout(async () => {
      try {
        const res = await mobileGet<TaskSearchServerResponse>(
          `/api/mobile/tasks/search?q=${encodeURIComponent(trimmedQuery)}&scope=${encodeURIComponent(searchScope)}`,
          ac.signal,
        );
        if (ac.signal.aborted) return;
        const map = new Map<string, TaskSearchServerHit>();
        for (const h of res.hits) map.set(h.taskId, h);
        onUpdateServerSearch((prev) =>
          prev.query === trimmedQuery
            ? {
                query: trimmedQuery,
                hitsByScope: { ...prev.hitsByScope, [searchScope]: map },
                truncatedByScope: { ...prev.truncatedByScope, [searchScope]: Boolean(res.truncated) },
                indexState: res.indexState,
              }
            : {
                query: trimmedQuery,
                hitsByScope: { [searchScope]: map },
                truncatedByScope: { [searchScope]: Boolean(res.truncated) },
                indexState: res.indexState,
              },
        );
      } catch {
        if (!ac.signal.aborted) {
          onUpdateServerSearch((prev) =>
            prev.query === trimmedQuery
              ? {
                  query: trimmedQuery,
                  hitsByScope: { ...prev.hitsByScope, [searchScope]: new Map() },
                  truncatedByScope: { ...prev.truncatedByScope, [searchScope]: false },
                }
              : { query: trimmedQuery, hitsByScope: {}, truncatedByScope: {} },
          );
        }
      } finally {
        if (!ac.signal.aborted) setSearchingServer(false);
      }
    }, SERVER_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [trimmedQuery, searchScope, shouldServerSearch, onUpdateServerSearch, serverPollTick]);

  const activeServerHits = useMemo(() => {
    if (!shouldServerSearch || viewState.serverSearch.query !== trimmedQuery) return undefined;
    const merged = new Map<string, TaskSearchServerHit>();
    for (const map of Object.values(viewState.serverSearch.hitsByScope)) {
      if (!map) continue;
      for (const [id, hit] of map) merged.set(id, hit);
    }
    return merged.size > 0 ? merged : undefined;
  }, [shouldServerSearch, viewState.serverSearch, trimmedQuery]);

  const serverTruncated =
    shouldServerSearch &&
    viewState.serverSearch.query === trimmedQuery &&
    Boolean(viewState.serverSearch.truncatedByScope[searchScope]);
  const serverIndexState =
    shouldServerSearch && viewState.serverSearch.query === trimmedQuery
      ? viewState.serverSearch.indexState
      : undefined;
  const isIndexingNow = Boolean(
    shouldServerSearch &&
    serverIndexState?.indexing &&
    serverIndexState.total > 0 &&
    serverIndexState.indexed < serverIndexState.total,
  );
  useEffect(() => {
    if (!isIndexingNow) return;
    const t = setTimeout(() => setServerPollTick((n) => n + 1), 2500);
    return () => clearTimeout(t);
  }, [isIndexingNow, serverPollTick]);

  const searchOutput = useMemo(() => {
    if (!isSearching) return null;
    return searchTasks({
      tasks: state.tasks,
      projects: state.projects,
      sessionsById,
      cards: state.cards,
      activityById: state.activity,
      cliTools: state.cliTools,
      query: deferredQuery,
      scope: searchScope,
      sort: searchSort,
      serverHits: activeServerHits,
      limit: 80,
    });
  }, [isSearching, state.tasks, state.projects, sessionsById, state.cards, state.activity, state.cliTools, deferredQuery, searchScope, searchSort, activeServerHits]);

  const quotaChips = useMemo(() => {
    return quotaDisplayAgents(state.quota, state.cliTools).flatMap((agent) => {
      const q = state.quota[agent];
      const wins = liveWindows(q, now);
      if (!q || wins.length === 0) return [];
      const peak = Math.max(...wins.map((w) => w.usedPercent));
      return [{ agent, q, wins, peak }];
    });
  }, [state.quota, state.cliTools, now]);

  const connLabel = wsConnected
    ? `${VIA_NAME[via] ?? via}${rttMs !== null ? ` · ${rttMs}ms` : ''}`
    : '重连中…';

  const handleUnarchiveQuick = async (task: Task) => {
    if (restoringId) return;
    setRestoringId(task.id);
    try {
      await mobilePost(`/api/tasks/${encodeURIComponent(task.id)}/unarchive`, {});
      onNotify(`已恢复「${task.title}」`, {
        label: '打开',
        onClick: () => onSelectTask(task.id),
      });
    } catch (e) {
      onNotify(`恢复失败：${(e as Error).message}`);
    } finally {
      setRestoringId(null);
    }
  };

  const renderFamily = (fam: MobileTaskFamily, showClosedKids: boolean) => {
    const { parent, parentSession, isOrphanChild, activeKids, closedKids } = fam;
    const act = parentSession ? state.activity?.[parentSession.id] : undefined;
    const pill = mainStatusPill(parent, parentSession, state.tasks, sessionsById);
    const shimmer = isTitleShimmering(parent, parentSession);
    const parentTitle = isOrphanChild ? delegationDisplayTitle(parent.title) : parent.title;
    const summaryText = act?.summary || (parent.lastPrompt ? cleanPreviewText(parent.lastPrompt) : '');
    const hasAnyVisibleKids = activeKids.length > 0 || (showClosedKids && closedKids.length > 0);
    const treeFolded = activeKids.length > 0 && viewState.collapsedTrees.has(parent.id);
    const showAllClosed = viewState.expandedClosedKids.has(parent.id);

    const kidsRunning = activeKids.filter((k) => {
      const st = delegationState(k, k.sessionId ? sessionsById.get(k.sessionId) : undefined);
      return st === 'working' || st === 'rework';
    }).length;
    const kidsNeedsYou = activeKids.filter((k) => {
      const st = delegationState(k, k.sessionId ? sessionsById.get(k.sessionId) : undefined);
      return st === 'needs_you';
    }).length;

    const cardTone =
      fam.priority === 0 ? 'is-attention'
        : fam.priority === 1 ? 'is-working'
          : fam.priority === 2 ? 'is-review'
            : fam.priority >= 5 ? 'is-muted'
              : '';

    const railTone = kidsNeedsYou > 0 ? 'is-warn' : kidsRunning > 0 ? 'is-flowing' : '';

    const parentCard = (
      <div
        role="button"
        tabIndex={0}
        className={`mob-task-card ${cardTone} ${hasAnyVisibleKids ? 'has-kids' : ''}`}
        data-testid={`mobile-task-card-${parent.id}`}
        data-task-kind={isOrphanChild ? 'subtask' : 'main'}
        data-priority={fam.priority}
        onClick={() => onSelectTask(parent.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectTask(parent.id);
          }
        }}
      >
        <div className="mob-task-top">
          <span className="mob-swatch" style={{ background: parent.color }} />
          <AgentIcon
            agent={parentSession?.agent ?? parent.agent}
            fallbackAgent={quotaVendorOf(parentSession?.agent ?? parent.agent, state.cliTools)}
            className="agent-icon"
          />
          {isOrphanChild && (
            <span className={`mob-kind-badge ${parent.delegation?.mode ? `is-${parent.delegation.mode}` : ''}`}>
              {parent.delegation?.mode ? DELEGATION_MODE_SHORT[parent.delegation.mode] : '子任务'}
            </span>
          )}
          <span className={`mob-task-name ${shimmer ? 'is-shimmer' : ''}`} data-private="">
            {parentTitle}
          </span>
          <span className={`mob-pill ${pill.tone}`}>
            {pill.pulse && <span className="dot is-pulse" />}
            {pill.text}
          </span>
          {(() => {
            const c = resolveCopyableSessionId(parentSession, parent.sessionId);
            if (!c) return null;
            const copied = copiedTaskId === parent.id;
            return (
              <button
                type="button"
                className={`mob-copy-sid ${copied ? 'is-copied' : ''}`}
                data-testid="mobile-copy-session-id"
                data-session-id-value={c.id}
                aria-label={copied ? '已复制会话 ID' : '复制会话 ID'}
                title={sessionIdTooltip(c, privacy.full)}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCopySessionId(parent, parentSession);
                }}
              >
                {copied ? <CheckIcon /> : <CopyIdIcon />}
              </button>
            );
          })()}
        </div>
        {summaryText && (
          <div className="mob-task-summary" data-private="">{summaryText}</div>
        )}
        {(parentSession?.queued || activeKids.length > 0 || (showClosedKids && closedKids.length > 0)) && (
          <div className="mob-task-meta">
            {activeKids.length > 0 && (
              <button
                type="button"
                className="mob-kids-chip"
                data-testid={`mobile-family-toggle-${parent.id}`}
                aria-expanded={!treeFolded}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleTree(parent.id);
                }}
              >
                <span className="mob-chev">{treeFolded ? '▸' : '▾'}</span>
                <span>
                  {activeKids.length} 个子任务
                  {kidsNeedsYou > 0 ? ` · ${kidsNeedsYou} 待处理` : kidsRunning > 0 ? ` · ${kidsRunning} 执行中` : ''}
                </span>
              </button>
            )}
            {showClosedKids && closedKids.length > 0 && activeKids.length === 0 && (
              <button
                type="button"
                className="mob-kids-chip is-muted"
                data-testid={`mobile-closed-kids-toggle-${parent.id}`}
                aria-expanded={showAllClosed}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleClosedKids(parent.id);
                }}
              >
                <span className="mob-chev">{showAllClosed ? '▾' : '▸'}</span>
                <span>{closedKids.length} 个已完成子任务</span>
              </button>
            )}
            {parentSession?.queued ? <span>队列中 {parentSession.queued} 条</span> : null}
          </div>
        )}
      </div>
    );

    if (!hasAnyVisibleKids) {
      return <div key={parent.id} className="mob-task-single">{parentCard}</div>;
    }

    const renderKid = (kid: Task, closed = false) => {
      const ks = kid.sessionId ? sessionsById.get(kid.sessionId) : undefined;
      const kAct = ks ? state.activity?.[ks.id] : undefined;
      const kPill = childStatusPill(kid, ks);
      const kShimmer = !closed && isTitleShimmering(kid, ks);
      const mode = kid.delegation?.mode;
      const round = kid.delegation?.round ?? 1;
      const kSummary = !closed ? (kAct?.summary || kid.delegation?.brief || '') : '';
      const kidCopyable = resolveCopyableSessionId(ks, kid.sessionId);
      const kidCopied = copiedTaskId === kid.id;
      return (
        <div
          key={kid.id}
          role="button"
          tabIndex={0}
          className={`mob-subtask-card ${kPill.tone} ${closed ? 'is-closed' : ''}`}
          data-testid={`mobile-task-card-${kid.id}`}
          data-task-kind="subtask"
          data-delegated="true"
          data-parent-task-id={parent.id}
          onClick={() => onSelectTask(kid.id)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectTask(kid.id);
            }
          }}
        >
          <div className="mob-subtask-top">
            <span className={`mob-kind-badge ${mode ? `is-${mode}` : ''}`}>
              {mode ? DELEGATION_MODE_SHORT[mode] : '子'}
              {round > 1 ? ` R${round}` : ''}
            </span>
            <AgentIcon
              agent={ks?.agent ?? kid.agent}
              fallbackAgent={quotaVendorOf(ks?.agent ?? kid.agent, state.cliTools)}
              className="agent-icon mob-subtask-ico"
            />
            <span className={`mob-subtask-name ${kShimmer ? 'is-shimmer' : ''}`} data-private="">
              {delegationDisplayTitle(kid.title)}
            </span>
            <span className={`mob-pill compact ${kPill.tone}`}>
              {kPill.pulse && <span className="dot is-pulse" />}
              {kPill.text}
            </span>
            {kidCopyable && (
              <button
                type="button"
                className={`mob-copy-sid compact ${kidCopied ? 'is-copied' : ''}`}
                data-testid="mobile-copy-session-id"
                data-session-id-value={kidCopyable.id}
                aria-label={kidCopied ? '已复制会话 ID' : '复制会话 ID'}
                title={sessionIdTooltip(kidCopyable, privacy.full)}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCopySessionId(kid, ks);
                }}
              >
                {kidCopied ? <CheckIcon /> : <CopyIdIcon />}
              </button>
            )}
          </div>
          {kSummary && (
            <div className="mob-subtask-summary" data-private="">{kSummary}</div>
          )}
        </div>
      );
    };

    return (
      <div key={parent.id} className="mob-task-family" data-testid={`mobile-task-family-${parent.id}`}>
        {parentCard}
        {!treeFolded && (activeKids.length > 0 || (showClosedKids && showAllClosed && closedKids.length > 0)) && (
          <div className={`mob-subtask-list ${railTone}`} data-testid={`mobile-subtask-list-${parent.id}`}>
            {activeKids.map((k) => renderKid(k, false))}
            {showClosedKids && closedKids.length > 0 && activeKids.length > 0 && (
              <button
                type="button"
                className="mob-closed-kids-btn"
                data-testid={`mobile-closed-kids-toggle-${parent.id}`}
                aria-expanded={showAllClosed}
                onClick={() => onToggleClosedKids(parent.id)}
              >
                <span>{showAllClosed ? '▾' : '▸'}</span>
                <span>{showAllClosed ? `收起已完成子任务（${closedKids.length}）` : `${closedKids.length} 个已完成子任务`}</span>
              </button>
            )}
            {showClosedKids && showAllClosed && closedKids.map((k) => renderKid(k, true))}
          </div>
        )}
      </div>
    );
  };

  const visibleSections = viewState.tab === 'active'
    ? hierarchy.sections.filter((s) => s.activeFamilyCount > 0)
    : hierarchy.sections;

  const nonEmptyAllSections = visibleSections.filter((s) => s.families.length > 0);
  const emptyAllSections = viewState.tab === 'all' ? visibleSections.filter((s) => s.families.length === 0) : [];

  return (
    <div className="mob-root" data-testid="mobile-home">
      <header className="mob-header">
        <div className="mob-title-wrap">
          <span className="mob-brand-row">
            <ShoalMark size={18} eye={needIds.length > 0 ? 'signal' : 'void'} disconnected={!wsConnected} />
            <span className="mob-title">Shoal</span>
          </span>
          <span className="mob-sub" data-testid="mobile-home-sub">
            {needIds.length > 0 || reviewIds.length > 0
              ? [needIds.length > 0 && `${needIds.length} 需要你`, reviewIds.length > 0 && `${reviewIds.length} 待验收`].filter(Boolean).join(' · ')
              : `${hierarchy.counts.active} 个活跃 · ${state.projects.length} 个项目`}
          </span>
        </div>
        <span className={`mob-pill ${wsConnected ? 'is-online' : 'is-warn'}`} data-testid="mobile-conn-pill">
          <span className="dot" />
          {connLabel}
        </span>
        {effectiveMode === 'full' && (
          <button type="button" className="mob-btn compact primary" data-testid="mobile-new-task-btn" onClick={() => onOpenNewTask()}>
            + 新建
          </button>
        )}
        <button type="button" className="mob-btn compact ghost" data-testid="mobile-home-more-btn" onClick={() => setMenuOpen(true)} aria-label="更多">
          ⋯
        </button>
      </header>
      <ConnBar wsConnected={wsConnected} lastSyncAt={lastSyncAt} />

      <div className="mob-home-controls">
        <div className="mob-search-bar">
          <svg className="mob-search-ico" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.25" />
            <path d="M10.25 10.25L13.5 13.5" />
          </svg>
          <input
            ref={searchInputRef}
            type="search"
            className="mob-search-input"
            data-testid="mobile-search-input"
            data-private=""
            placeholder="搜索任务、项目、需求或对话记录…"
            value={viewState.query}
            onChange={(e) => onChangeQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && viewState.query) {
                e.preventDefault();
                onChangeQuery('');
              }
            }}
          />
          {viewState.query && (
            <button
              type="button"
              className="mob-search-clear"
              data-testid="mobile-search-clear"
              aria-label="清空搜索"
              onClick={() => {
                onChangeQuery('');
                searchInputRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
        </div>

        {!isSearching ? (
          <div className="mob-seg" role="tablist" aria-label="任务视图切换" data-testid="mobile-filter-tabs">
            {([
              ...(effectiveMode === 'cockpit' || (state.settings.showCockpit ?? Boolean(state.cockpit?.configured))
                ? ([
                    [
                      'cockpit',
                      state.cockpit?.assistantName || '贾维斯',
                      (state.cockpit?.pendingApprovals.length ?? 0) +
                        (state.cockpit?.schedules.filter((s) => s.missed && !s.missed.dismissed).length ?? 0) +
                        (state.cockpit?.jarvis?.decisions.length ?? 0),
                    ],
                  ] as const)
                : []),
              ['active', '活跃', hierarchy.counts.active],
              ['all', '全部', hierarchy.counts.all],
              ['archived', '已归档', hierarchy.counts.archived],
            ] as ReadonlyArray<readonly [MobileHomeTab, string, number]>).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={viewState.tab === key}
                className={`mob-seg-btn ${viewState.tab === key ? 'on' : ''}`}
                data-testid={`mobile-tab-${key}`}
                onClick={() => onChangeTab(key)}
              >
                <span>{label}</span>
                <span className="mob-seg-count">{count}</span>
              </button>
            ))}
          </div>
        ) : searchOutput ? (
          <div className="mob-search-scopes" role="tablist" aria-label="搜索范围">
            {([
              ['all', '全部', searchOutput.counts.all],
              ['active', '活跃', searchOutput.counts.active],
              ['archived', '已归档', searchOutput.counts.archived],
            ] as const).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={searchScope === key}
                className={`mob-scope-pill ${searchScope === key ? 'on' : ''}`}
                data-testid={`mobile-search-scope-${key}`}
                onClick={() => onChangeSearchScope(key)}
              >
                {label} {count}
              </button>
            ))}
            <button
              type="button"
              className={`mob-scope-pill ${searchSort === 'recent' ? 'on' : ''}`}
              data-testid="mobile-search-sort-toggle"
              onClick={() => setSearchSort((s) => (s === 'relevance' ? 'recent' : 'relevance'))}
            >
              {searchSort === 'relevance' ? '相关度' : '最近'}
            </button>
            <span className="mob-search-status">
              {searchingServer
                ? '检索对话中…'
                : serverIndexState?.indexing && serverIndexState.total > 0 && serverIndexState.indexed < serverIndexState.total
                  ? `${searchOutput.totalScoped} 条 · 索引 ${serverIndexState.indexed}/${serverIndexState.total}`
                  : serverTruncated
                    ? `${searchOutput.totalScoped} 条（部分）`
                    : `${searchOutput.totalScoped} 条`}
            </span>
          </div>
        ) : null}
      </div>

      <div
        className="mob-scroll"
        ref={scrollRef}
        onScroll={(e) => onSaveScrollTop(e.currentTarget.scrollTop)}
      >
        {isSearching && searchOutput ? (
          <div className="mob-card-list" data-testid="mobile-search-results">
            {searchOutput.results.length === 0 ? (
              <div className="mob-empty-card">
                <div className="mob-sub" style={{ whiteSpace: 'normal' }}>
                  {searchingServer ? '正在检索历史对话记录…' : '没有找到匹配的任务'}
                </div>
                {!searchingServer && searchScope !== 'all' && searchOutput.counts.all > 0 && (
                  <button type="button" className="mob-btn compact" onClick={() => onChangeSearchScope('all')}>
                    查看全部范围（{searchOutput.counts.all}）
                  </button>
                )}
              </div>
            ) : (
              searchOutput.results.map((r) => {
                const { task, session, project, parentTask, displayTitle } = r;
                const pill = mainStatusPill(task, session, state.tasks, sessionsById);
                const mode = task.delegation?.mode;
                const copyable = resolveCopyableSessionId(session, task.sessionId);
                const copied = copiedTaskId === task.id;
                const timeText = fmtCompactDateTime(r.recency, now);
                return (
                  <div
                    key={task.id}
                    role="button"
                    tabIndex={0}
                    className={`mob-task-card ${task.delegation ? 'is-sub-hit' : ''}`}
                    data-testid="mobile-search-item"
                    data-task-id={task.id}
                    onClick={() => onSelectTask(task.id)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectTask(task.id);
                      }
                    }}
                  >
                    <div className="mob-task-top">
                      <span className="mob-swatch" style={{ background: task.color }} />
                      <AgentIcon
                        agent={session?.agent ?? task.agent}
                        fallbackAgent={quotaVendorOf(session?.agent ?? task.agent, state.cliTools)}
                        className="agent-icon"
                      />
                      {task.delegation && (
                        <span className={`mob-kind-badge ${mode ? `is-${mode}` : ''}`}>
                          {mode ? DELEGATION_MODE_SHORT[mode] : '子'}
                        </span>
                      )}
                      <span className="mob-task-name" data-private="">
                        <HighlightedText text={displayTitle} ranges={r.titleRanges} />
                      </span>
                      <span className={`mob-pill compact ${pill.tone}`}>{pill.text}</span>
                      {copyable && (
                        <button
                          type="button"
                          className={`mob-copy-sid compact ${copied ? 'is-copied' : ''}`}
                          data-testid="mobile-copy-session-id"
                          data-session-id-value={copyable.id}
                          aria-label={copied ? '已复制会话 ID' : '复制会话 ID'}
                          title={sessionIdTooltip(copyable, privacy.full)}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCopySessionId(task, session);
                          }}
                        >
                          {copied ? <CheckIcon /> : <CopyIdIcon />}
                        </button>
                      )}
                    </div>
                    {r.snippet && r.matchSource && (
                      <div className="mob-search-hit-line">
                        <span className="mob-src-tag">{MATCH_SOURCE_LABEL[r.matchSource]}</span>
                        <span className="mob-task-summary" data-private="">
                          <HighlightedText text={r.snippet} ranges={r.snippetRanges} />
                        </span>
                      </div>
                    )}
                    <div className="mob-task-meta">
                      {project?.name && (
                        <span data-private={projectPrivacyAttr(project)}>
                          <HighlightedText text={project.name} ranges={r.projectRanges} />
                        </span>
                      )}
                      {timeText && (
                        <>
                          {project?.name && <span>·</span>}
                          <span>{timeText}</span>
                        </>
                      )}
                      {copyable && (
                        <>
                          <span>·</span>
                          <span className="mob-sid-chip" data-private="">{shortSessionId(copyable.id)}</span>
                        </>
                      )}
                      {parentTask && r.matchSource !== 'parent' && (
                        <>
                          <span>·</span>
                          <span data-private="">↳ 主任务：{parentTask.title}</span>
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <>
            {quotaChips.length > 0 && viewState.tab !== 'archived' && viewState.tab !== 'cockpit' && (
              <div className="mob-quota-row">
                {quotaChips.map(({ agent, q, wins, peak }) => (
                  <div
                    key={agent}
                    className={`mob-quota-chip ${peak >= QUOTA_WARN ? 'is-warn' : ''}`}
                    title={quotaTitle(agent, q, wins, now, 'remaining', state.cliTools)}
                  >
                    <AgentIcon agent={agent} fallbackAgent={quotaVendorOf(agent, state.cliTools)} className="agent-icon" />
                    <span>{agentLabel(agent, state.cliTools)}</span>
                    <strong>{Math.round(peak)}%</strong>
                  </div>
                ))}
              </div>
            )}

            {viewState.tab !== 'archived' && attention.length > 0 && (
              <section className="mob-attention-sec">
                <div className="mob-section-title">
                  <span data-testid="mobile-attention-title">需要你 {needIds.length} · 待验收 {reviewIds.length}</span>
                </div>
                <div className="mob-card-list" data-testid="mobile-attention-list" style={{ marginTop: '0.375rem' }}>
                  {attention.map(({ task, session, need, waitMs }) => {
                    const proj = projectsById.get(task.projectId);
                    const act = session ? state.activity?.[session.id] : undefined;
                    const parentTask = task.delegation ? tasksById.get(task.delegation.parentTaskId) : undefined;
                    const mode = task.delegation?.mode;
                    const displayName = task.delegation ? delegationDisplayTitle(task.title) : task.title;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className="mob-task-card is-attention"
                        data-testid={`mobile-attention-task-${task.id}`}
                        data-task-kind={task.delegation ? 'subtask' : 'main'}
                        onClick={() => onSelectTask(task.id)}
                      >
                        <div className="mob-task-top">
                          <span className="mob-swatch" style={{ background: task.color }} />
                          <AgentIcon
                            agent={session?.agent ?? task.agent}
                            fallbackAgent={quotaVendorOf(session?.agent ?? task.agent, state.cliTools)}
                            className="agent-icon"
                          />
                          {task.delegation && (
                            <span className={`mob-kind-badge ${mode ? `is-${mode}` : ''}`}>
                              {mode ? DELEGATION_MODE_SHORT[mode] : '子任务'}
                            </span>
                          )}
                          <span className="mob-task-name" data-private="">{displayName}</span>
                          <span className="mob-pill is-warn">{need}</span>
                        </div>
                        {(act?.summary || task.lastPrompt) && (
                          <div className="mob-task-summary" data-private="">{act?.summary ?? task.lastPrompt}</div>
                        )}
                        <div className="mob-task-meta">
                          <span data-private={projectPrivacyAttr(proj)}>{proj?.name ?? '未知项目'}</span>
                          <span>·</span>
                          <span>{waitText(waitMs)}</span>
                          {parentTask && (
                            <>
                              <span>·</span>
                              <span data-private="">↳ {parentTask.title}</span>
                            </>
                          )}
                          {session?.blocked && <span>· 需终端按键确认</span>}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {viewState.tab === 'cockpit' ? (
              <MobileCockpit
                cockpit={state.cockpit}
                projects={state.projects}
                agents={state.agents}
                now={now}
                restricted={effectiveMode === 'cockpit'}
                onNotify={onNotify}
              />
            ) : viewState.tab === 'archived' ? (
              <section data-testid="mobile-archived-section">
                {hierarchy.archivedTasks.length === 0 ? (
                  <div className="mob-empty-card">
                    <div className="mob-sub">暂无已归档任务</div>
                  </div>
                ) : (
                  <div className="mob-card-list">
                    {hierarchy.archivedTasks.map((task) => (
                      <div
                        key={task.id}
                        role="button"
                        tabIndex={0}
                        className="mob-task-card is-muted"
                        data-testid={`mobile-task-card-${task.id}`}
                        onClick={() => onSelectTask(task.id)}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectTask(task.id);
                          }
                        }}
                      >
                        <div className="mob-task-top">
                          <span className="mob-swatch" style={{ background: task.color }} />
                          <AgentIcon
                            agent={task.agent}
                            fallbackAgent={quotaVendorOf(task.agent, state.cliTools)}
                            className="agent-icon"
                          />
                          <span className="mob-task-name" data-private="">{task.title}</span>
                          {(() => {
                            const archSession = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
                            const c = resolveCopyableSessionId(archSession, task.sessionId);
                            if (!c) return null;
                            const copied = copiedTaskId === task.id;
                            return (
                              <button
                                type="button"
                                className={`mob-copy-sid compact ${copied ? 'is-copied' : ''}`}
                                data-testid="mobile-copy-session-id"
                                data-session-id-value={c.id}
                                aria-label={copied ? '已复制会话 ID' : '复制会话 ID'}
                                title={sessionIdTooltip(c, privacy.full)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleCopySessionId(task, archSession);
                                }}
                              >
                                {copied ? <CheckIcon /> : <CopyIdIcon />}
                              </button>
                            );
                          })()}
                          <button
                            type="button"
                            className="mob-btn compact"
                            data-testid={`mobile-unarchive-quick-${task.id}`}
                            disabled={restoringId === task.id || !wsConnected}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleUnarchiveQuick(task);
                            }}
                          >
                            {restoringId === task.id ? '…' : '恢复'}
                          </button>
                        </div>
                        <div className="mob-task-meta">
                          <span data-private={projectPrivacyAttr(projectsById.get(task.projectId))}>{projectsById.get(task.projectId)?.name ?? ''}</span>
                          <span>·</span>
                          <span>已归档</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ) : state.projects.length === 0 ? (
              <div className="mob-empty-card">
                <div className="mob-sub" style={{ whiteSpace: 'normal' }}>
                  暂无项目，请先在电脑桌面工作台添加本地代码目录。
                </div>
              </div>
            ) : viewState.tab === 'active' && nonEmptyAllSections.length === 0 ? (
              <div className="mob-empty-card" data-testid="mobile-active-empty">
                <div className="mob-sub" style={{ whiteSpace: 'normal' }}>
                  当前没有进行中或待验收的活跃任务窗口
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'center' }}>
                  {hierarchy.counts.all > 0 && (
                    <button
                      type="button"
                      className="mob-btn compact"
                      data-testid="mobile-switch-all-btn"
                      onClick={() => onChangeTab('all')}
                    >
                      查看全部任务（{hierarchy.counts.all}）
                    </button>
                  )}
                  <button
                    type="button"
                    className="mob-btn compact primary"
                    onClick={() => onOpenNewTask()}
                  >
                    + 新建任务
                  </button>
                </div>
              </div>
            ) : (
              <>
                {nonEmptyAllSections.map((sec) => {
                  const { project: proj, runningCount } = sec;
                  const git = state.git[proj.id];
                  const collapsed = viewState.collapsedProjects.has(proj.id);
                  const allFamilies = viewState.tab === 'active' ? sec.activeFamilies : sec.families;
                  const historyExpanded = viewState.expandedHistoryProjects.has(proj.id);

                  let seenStopped = 0;
                  const shownFamilies = viewState.tab === 'active' || historyExpanded
                    ? allFamilies
                    : allFamilies.filter((f) => {
                        if (!f.isExitedStopped) return true;
                        seenStopped++;
                        return seenStopped <= RECENT_STOPPED_LIMIT;
                      });
                  const hiddenStopped = allFamilies.length - shownFamilies.length;

                  return (
                    <section key={proj.id} className="mob-project-sec" data-testid={`mobile-project-${proj.id}`}>
                      <div className="mob-project-head">
                        <button
                          type="button"
                          className="mob-project-toggle"
                          aria-expanded={!collapsed}
                          onClick={() => onToggleProject(proj.id)}
                        >
                          <span className="mob-chev">{collapsed ? '▸' : '▾'}</span>
                          <span className="mob-project-name" data-private={projectPrivacyAttr(proj)}>{proj.name}</span>
                          {runningCount > 0 ? (
                            <span className="mob-proj-badge is-working">{runningCount} 活跃</span>
                          ) : (
                            <span className="mob-proj-badge">{allFamilies.length}</span>
                          )}
                          {git && (
                            <span className="mob-project-git">
                              {git.branch}{git.dirty > 0 ? ` · ${git.dirty}` : ''}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="mob-proj-add"
                          data-testid={`mobile-project-new-${proj.id}`}
                          aria-label={`在 ${proj.name} 新建任务`}
                          onClick={() => onOpenNewTask(proj.id)}
                        >
                          +
                        </button>
                      </div>
                      {!collapsed && (
                        <div className="mob-card-list" style={{ marginTop: '0.375rem' }}>
                          {shownFamilies.map((f) => renderFamily(f, viewState.tab === 'all'))}
                          {hiddenStopped > 0 && (
                            <button
                              type="button"
                              className="mob-fold-btn"
                              data-testid={`mobile-project-more-${proj.id}`}
                              onClick={() => onToggleProjectHistory(proj.id)}
                            >
                              展开其余 {hiddenStopped} 个已退出任务
                            </button>
                          )}
                          {viewState.tab === 'all' && historyExpanded && allFamilies.filter((f) => f.isExitedStopped).length > RECENT_STOPPED_LIMIT && (
                            <button
                              type="button"
                              className="mob-fold-btn"
                              onClick={() => onToggleProjectHistory(proj.id)}
                            >
                              收起历史已退出任务
                            </button>
                          )}
                        </div>
                      )}
                    </section>
                  );
                })}

                {emptyAllSections.length > 0 && (
                  <section className="mob-empty-projects">
                    <div className="mob-section-title">
                      <span>暂无任务的项目（{emptyAllSections.length}）</span>
                    </div>
                    <div className="mob-empty-proj-list">
                      {emptyAllSections.map(({ project: proj }) => (
                        <div key={proj.id} className="mob-empty-proj-row" data-testid={`mobile-project-${proj.id}`}>
                          <span className="mob-project-name" data-private={projectPrivacyAttr(proj)}>{proj.name}</span>
                          <button
                            type="button"
                            className="mob-btn compact ghost"
                            data-testid={`mobile-project-new-${proj.id}`}
                            onClick={() => onOpenNewTask(proj.id)}
                          >
                            + 新建
                          </button>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}
          </>
        )}
      </div>

      {menuOpen && (
        <div className="mob-sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && menuLayer.close()}>
          <div className="mob-sheet" data-testid="mobile-home-more-sheet">
            <div className="mob-sheet-handle" />
            <h3>设置</h3>
            <button
              type="button"
              className={`mob-btn ${privacy.on ? 'primary' : ''}`}
              data-testid="mobile-privacy-toggle"
              aria-pressed={privacy.on}
              onClick={() => setPrivacy(!privacy.on)}
            >
              {privacy.on
                ? (privacy.full ? '隐私模式：开（全面打码）' : '隐私模式：开（仅遮挡项目名）')
                : '隐私模式：关'}
            </button>
            <div className="mob-privacy-modes" role="radiogroup" aria-label="隐私模式强度">
              <button
                type="button"
                role="radio"
                aria-checked={privacy.mode === 'projects'}
                className={`mob-btn compact ${privacy.mode === 'projects' ? 'primary' : 'ghost'}`}
                data-testid="mobile-privacy-mode-projects"
                onClick={() => {
                  setPrivacyMode('projects');
                  if (!privacy.on) setPrivacy(true);
                }}
              >
                仅项目名
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={privacy.mode === 'full'}
                className={`mob-btn compact ${privacy.mode === 'full' ? 'primary' : 'ghost'}`}
                data-testid="mobile-privacy-mode-full"
                onClick={() => {
                  setPrivacyMode('full');
                  if (!privacy.on) setPrivacy(true);
                }}
              >
                全面打码
              </button>
            </div>
            {logoutError && <div className="form-error" data-testid="mobile-logout-error">{logoutError}</div>}
            <button type="button" className="mob-btn danger" data-testid="mobile-logout-btn" onClick={() => setConfirmLogout(true)}>
              退出并解除本机配对
            </button>
            <button type="button" className="mob-btn ghost" onClick={menuLayer.close}>取消</button>
          </div>
        </div>
      )}

      {confirmLogout && (
        <ConfirmSheet
          title="解除本机配对？"
          message="解除后这台手机需要在电脑桌面端重新扫码配对，才能继续遥控。"
          confirmLabel="退出并解除配对"
          danger
          onCancel={() => setConfirmLogout(false)}
          onConfirm={() => {
            setConfirmLogout(false);
            setLogoutError('');
            onLogout().catch((e: Error) => setLogoutError(`退出失败：${e.message}。仍保持已配对状态。`));
          }}
        />
      )}
    </div>
  );
}
