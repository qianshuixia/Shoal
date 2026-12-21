import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type {
  AgentKind, ArchiveStoppedResult, AwaitingDelegationInfo, BotRole, Card, ChatRoom, CliToolInfo, CreateTaskBody, FeedbackBody, FeedbackResult, FilePayload, ForwardBody, ForwardResult, FsPasteResult, GitInfo, OpenMode, PaneViewMode, Project, ResumeInterruptedResult, ResumeResult, RoomCheckpoint, RoomMessage, ServerMsg, SessionActivity, SessionContext, SessionInfo, SessionStreamState, Settings, Snapshot, SwitchResult, Task, TaskReviewResult,
} from '../../shared/protocol.ts';
import { agentLabel, awaitingDelegation, cleanPreviewText, DEFAULT_SETTINGS, DELEGATION_LABEL, DELEGATION_MODE_LABEL, DELEGATION_MODE_SHORT, canResume, delegationDisplayTitle, delegationState, isActionableReview, isDeepAgent, quotaVendorOf, resolveCopyableSessionId, shortSessionId } from '../../shared/protocol.ts';
import { connect, send } from './ws.ts';
import { disposeExcept, dispose, fitEntry, focusOnly, forgetSentSizes, isInspectKey, isJumpKey, isModeKey, isNewTaskKey, isPaneKey, isSearchKey, pasteToTerminal, pruneDetachedTerminals, replay, resendWantedReplays, zoomKey, setTermFileLinkHandler, setTermNotice, setTermScale, sizeOf, syncServerSize, termFontSize, termGlDebug, termText, writeOut } from './terms.ts';
import type { TermGlDebug } from './terms.ts';
import { ACTIVITY_STALL_MS, Pane, SESSION_DRAG_TYPE } from './Pane.tsx';
import { Inspector, type InspectOpenRequest, type InspectorTab } from './Inspector.tsx';
import {
  ContextMenu, NamePromptDialog, contextMenuPointForElement, copyText, formatPathForTerminal, isContextMenuKey, isMacClient,
  type ContextMenuEntry, type ContextMenuState, type FsClipboardItem, type FsMutationEvent, type NamePromptConfig,
} from './ContextMenu.tsx';
import { matchProjectFileLink } from './linkParse.ts';
import { redactLocalPaths } from './stream/format.ts';
import {
  isProjectPrivate, projectPrivacyAttr, setPrivacy, shouldMaskProject, usePrivacyState,
} from './privacy.ts';
import { PrivacyPopover } from './PrivacyPopover.tsx';
import { toggleUiTheme, useUiTheme } from './theme.ts';
import { presetMetaOf, useBackdropEffect } from './backdrop.ts';
import { AmbientBackdrop, BackdropIcon, BackdropPopover } from './AmbientBackdrop.tsx';
import { FeedbackDialog, ForwardDialog, ProjectDialog, ReviewDialog, SwitchDialog, TaskDialog, post } from './Dialogs.tsx';
import { CheckIcon, CopyIdIcon, EditableTitle, PencilIcon, StatusTag, TelemetryPill } from './bits.tsx';
import { AgentIcon, agentShortLabel } from './agentIcons.tsx';
import { QuotaPopover, TopQuotaBar } from './QuotaPanel.tsx';
import { compactQuotaHint, fmtRelativeAge, loadQuotaMode, saveQuotaMode, type QuotaDisplayMode } from './quota.ts';
import { SettingsView, type SettingsSectionId } from './SettingsView.tsx';
import { StatsView } from './Stats.tsx';
import { ShoalMark } from './ShoalMark.tsx';
import { RoomHall } from './RoomHall.tsx';
import { CockpitView } from './CockpitView.tsx';
import { TaskSearch } from './TaskSearch.tsx';
import { isFlowingDelegationState, TaskFamily } from './TaskTreeLink.tsx';
import type { DelegateView } from './DelegationHud.tsx';
import type { StreamSendOpts } from './StreamView.tsx';
import { emitDraftActionResult } from './stream/draftActions.ts';
import { emitInteractiveInputResult } from './stream/interactiveActions.ts';
import { sameDelegates } from './stream/delegates.ts';
import { reconcileStreamState } from './stream/reconcile.ts';
import { activeFilterTasks, formatSessionIdCopyNotice, needsList, nestDelegated, redactSessionIdNotice, reviewList, sessionIdTooltip, sortProjectTasks, taskActivityAt, taskBand } from './util.ts';

// Skip re-rendering hidden top-level views on every per-second `now` tick while preserving their local state.
const keepWhileHidden = (prev: { visible: boolean }, next: { visible: boolean }) => !prev.visible && !next.visible;
const MemoCockpitView = memo(CockpitView, keepWhileHidden);
const MemoRoomHall = memo(RoomHall, keepWhileHidden);
const MemoStatsView = memo(StatsView, keepWhileHidden);
const MemoSettingsView = memo(SettingsView, keepWhileHidden);
const EMPTY_TASKS: readonly Task[] = [];

// File kinds the Inspector Files panel can show; anything else (binary, too large, missing) opens externally.
const INSPECTABLE_KINDS: ReadonlySet<FilePayload['kind']> = new Set(['text', 'image', 'video', 'audio', 'pdf']);

type PaneSessions = [string | null, string | null];
type LayoutMode = 1 | 2 | 'inspect';
type Dialog = 'project' | 'task' | 'switch' | 'review' | 'forward' | 'feedback' | 'search' | null;
type SideFilter = 'active' | 'all';
type View = 'cockpit' | 'work' | 'rooms' | 'stats' | 'settings';

const paneCount = (l: LayoutMode): 1 | 2 => (l === 2 ? 2 : 1);

declare global {
  interface Window {
    __wbTermText?: (sessionId: string) => string;
    __wbTermFontSize?: (sessionId: string) => number | null;
    __wbTermSize?: (sessionId: string) => { cols: number; rows: number } | null;
    __wbTermGlState?: (sessionId: string, opts?: { fireWindowChange?: boolean }) => TermGlDebug;
  }
}

const upsert = <T extends { id: string }>(list: T[], item: T): T[] =>
  list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];

function safeStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function safeStorageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore disabled or full storage
  }
}

const COLLAPSED_KEY = 'wb.collapsed';
const ARCHIVE_OPEN_KEY = 'wb.archiveOpen';
const FILTER_KEY = 'wb.sideFilter';
const VIEW_MODE_KEY = 'wb.paneViewMode';
const loadPaneViewMode = (): PaneViewMode => (safeStorageGet(VIEW_MODE_KEY) === 'stream' ? 'stream' : 'term');
// In 全部 mode each project keeps at most the N most recently active exited tasks visible; older ones fold locally.
const RECENT_STOPPED_LIMIT = 2;
// A closed delegated task stays in the main task's HUD this long, so the outcome can still be seen.
const DELEGATION_LINGER_MS = 5 * 60_000;
// Closed delegated tasks stay folded behind a single summary toggle by default so active tasks stay scannable.
const CLOSED_KIDS_SHOWN = 0;
const loadFilter = (): SideFilter => (safeStorageGet(FILTER_KEY) === 'active' ? 'active' : 'all');
function loadCollapsed(): Set<string> {
  try {
    const v = JSON.parse(safeStorageGet(COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

// Sidebar project order & pinning: pinned projects stay at the top while keeping drag order inside each band.
const ORDER_KEY = 'wb.projectOrder';
const PINNED_KEY = 'wb.pinnedProjects';
const SIDE_COLLAPSED_KEY = 'wb.sideCollapsed';
const PROJECT_DRAG_PINNED = 'application/x-wb-project-pinned';
const PROJECT_DRAG_UNPINNED = 'application/x-wb-project-unpinned';
const PROJECT_DRAG_ANY = 'application/x-wb-project-any';
const TRACK_DRAG_TYPE = 'application/x-wb-track';
function loadOrder(): string[] {
  try {
    const v = JSON.parse(safeStorageGet(ORDER_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
function loadPinned(): Set<string> {
  try {
    const v = JSON.parse(safeStorageGet(PINNED_KEY) ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}
function loadSideCollapsed(): boolean {
  return safeStorageGet(SIDE_COLLAPSED_KEY) === '1';
}
function sortProjects(projects: Project[], order: string[], pinned?: ReadonlySet<string>): Project[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  const at = (p: Project) => rank.get(p.id) ?? order.length;
  return projects
    .map((p, i) => ({ p, i, pin: pinned?.has(p.id) ? 0 : 1 }))
    .sort((a, b) => a.pin - b.pin || at(a.p) - at(b.p) || a.i - b.i)
    .map((x) => x.p);
}

// Whole-UI zoom in percent: the root font size (all sizes are rem) and the terminal font follow it.
const SCALE_KEY = 'wb.scale';
const SCALE_MIN = 80;
const SCALE_MAX = 150;
const SCALE_STEP = 5;
function loadScale(): number {
  const v = Number(safeStorageGet(SCALE_KEY));
  return Number.isFinite(v) && v >= SCALE_MIN && v <= SCALE_MAX ? Math.round(v / 5) * 5 : 100;
}

// Sidebar width in rem (so it follows the zoom), dragged on its right edge; double-click resets.
const SIDE_KEY = 'wb.sideWidth';
const SIDE_DEFAULT = 17;
const SIDE_MIN = 13;
const SIDE_MAX = 32;
const clampSide = (v: number) => Math.min(SIDE_MAX, Math.max(SIDE_MIN, Math.round(v * 4) / 4));
function loadSide(): number {
  const v = Number(safeStorageGet(SIDE_KEY));
  return Number.isFinite(v) && v > 0 ? clampSide(v) : SIDE_DEFAULT;
}

// Right Inspector width share in percent of the main work area (28%..68%), double-click resets to 50%.
const INSPECT_SPLIT_KEY = 'wb.inspectSplit';
const INSPECT_SPLIT_DEFAULT = 50;
const INSPECT_SPLIT_MIN = 28;
const INSPECT_SPLIT_MAX = 68;
const clampInspectSplit = (v: number) => Math.min(INSPECT_SPLIT_MAX, Math.max(INSPECT_SPLIT_MIN, Math.round(v * 2) / 2));
function loadInspectSplit(): number {
  const v = Number(safeStorageGet(INSPECT_SPLIT_KEY));
  return Number.isFinite(v) && v > 0 ? clampInspectSplit(v) : INSPECT_SPLIT_DEFAULT;
}

// The agent of the most recently active task in the project, so quick-create repeats what you just did.
function defaultAgentFor(d: Snapshot, projectId: string): AgentKind {
  const agents = d.agents as AgentKind[];
  const byId = new Map(d.sessions.map((s) => [s.id, s]));
  const last = d.tasks
    .filter((t) => t.projectId === projectId)
    .sort((a, b) => {
      const sa = a.sessionId ? byId.get(a.sessionId) : undefined;
      const sb = b.sessionId ? byId.get(b.sessionId) : undefined;
      return taskActivityAt(b, sb) - taskActivityAt(a, sa) || b.createdAt - a.createdAt;
    })[0];
  if (last && agents.includes(last.agent)) return last.agent;
  return agents.includes('claude') ? 'claude' : (agents[0] ?? '');
}

export function App() {
  const [data, setData] = useState<Snapshot>({ projects: [], tasks: [], sessions: [], cards: [], agents: [], settings: DEFAULT_SETTINGS, git: {}, quota: {} });
  const [panes, setPanes] = useState<PaneSessions>([null, null]);
  const [focusedPane, setFocusedPane] = useState(0);
  const [layout, setLayout] = useState<LayoutMode>(1);
  const [inspectSplit, setInspectSplit] = useState(loadInspectSplit);
  const [pinnedInspectProjectId, setPinnedInspectProjectId] = useState<string | null>(null);
  const [inspectReq, setInspectReq] = useState<InspectOpenRequest | null>(null);
  const [inspectWatchRev, setInspectWatchRev] = useState(0);
  const inspectSeqRef = useRef(0);
  const [connected, setConnected] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [dialogTarget, setDialogTarget] = useState(''); // task id (switch) or card id (forward) the open dialog is about
  const [now, setNow] = useState(Date.now());
  const [focusTick, setFocusTick] = useState(0);
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  const [notice, setNotice] = useState('');
  const [view, setView] = useState<View>('work');
  const switchView = useCallback((next: View) => {
    setView(next);
  }, []);
  const [scale, setScale] = useState(loadScale);
  const zoomBy = (dir: 1 | -1) => setScale((v) => Math.min(SCALE_MAX, Math.max(SCALE_MIN, v + dir * SCALE_STEP)));
  const privacy = usePrivacyState();
  const uiTheme = useUiTheme();
  const backdropEffect = useBackdropEffect();
  const [backdropPopoverOpen, setBackdropPopoverOpen] = useState(false);
  const [privacyPopoverOpen, setPrivacyPopoverOpen] = useState(false);
  const [settingsFocusSec, setSettingsFocusSec] = useState<{ id: SettingsSectionId; seq: number } | null>(null);
  const settingsFocusSeqRef = useRef(0);
  const localPlugins = data.cockpit?.plugins ?? [];
  const showJarvisTab = data.settings.showCockpit ?? (Boolean(data.cockpit?.configured) || localPlugins.length > 0);
  useEffect(() => {
    if (!showJarvisTab && view === 'cockpit') {
      setView('work');
    }
  }, [showJarvisTab, view]);

  const openSettingsAt = useCallback((id: SettingsSectionId) => {
    switchView('settings');
    setSettingsFocusSec({ id, seq: ++settingsFocusSeqRef.current });
  }, [switchView]);
  const [statsFocusTask, setStatsFocusTask] = useState<{ taskId: string; seq: number } | null>(null);
  const statsFocusSeqRef = useRef(0);
  const openUsageDetail = useCallback((taskId: string) => {
    switchView('stats');
    setStatsFocusTask({ taskId, seq: ++statsFocusSeqRef.current });
  }, [switchView]);
  const [liveRoomMessages, setLiveRoomMessages] = useState<Record<string, RoomMessage[]>>({});
  const [liveRoomCheckpoints, setLiveRoomCheckpoints] = useState<Record<string, RoomCheckpoint[]>>({});
  const [roomEventTick, setRoomEventTick] = useState<{ roomId: string; seq: number } | null>(null);
  const [order, setOrder] = useState(loadOrder);
  const [pinned, setPinned] = useState<Set<string>>(loadPinned);
  const [sideCollapsed, setSideCollapsed] = useState(loadSideCollapsed);
  const [sideW, setSideW] = useState(loadSide);
  const [filter, setFilter] = useState<SideFilter>(loadFilter);
  const [groupByTrack, setGroupByTrack] = useState(true);
  const [collapsedTracks, setCollapsedTracks] = useState<Set<string>>(() => new Set());
  const [trackDropTarget, setTrackDropTarget] = useState<string | null>(null);
  const [expandedHistory, setExpandedHistory] = useState<Set<string>>(() => new Set());
  const [resumingAll, setResumingAll] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(() => safeStorageGet(ARCHIVE_OPEN_KEY) === '1');
  const [quotaMode, setQuotaModeState] = useState<QuotaDisplayMode>(loadQuotaMode);
  const [quotaPopoverOpen, setQuotaPopoverOpen] = useState(false);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const setQuotaMode = useCallback((next: QuotaDisplayMode) => {
    setQuotaModeState(next);
    saveQuotaMode(next);
  }, []);
  const [fsClipboard, setFsClipboard] = useState<FsClipboardItem | null>(null);
  const [fsMutation, setFsMutation] = useState<FsMutationEvent | null>(null);
  const fsMutationSeqRef = useRef(0);
  const inspectorDirtyGuardRef = useRef<((pid: string, pathPrefix: string) => boolean) | null>(null);
  const inspectorNavGuardRef = useRef<((pid: string, tab: InspectorTab, filePath?: string) => boolean) | null>(null);
  const [sidebarCtx, setSidebarCtx] = useState<(ContextMenuState & { projectId?: string; taskId?: string }) | null>(null);
  const [renamePrompt, setRenamePrompt] = useState<NamePromptConfig | null>(null);

  const [paneViewMode, setPaneViewMode] = useState<PaneViewMode>(loadPaneViewMode);
  const [streamStates, setStreamStates] = useState<Record<string, SessionStreamState>>({});

  // Latest state for handlers registered once (WebSocket, window listeners).
  const live = useRef({ data, panes, focusedPane, layout, dialog, view, pinnedInspectProjectId, order, pinned, paneViewMode });
  live.current = { data, panes, focusedPane, layout, dialog, view, pinnedInspectProjectId, order, pinned, paneViewMode };

  const sessionsById = useMemo(() => new Map(data.sessions.map((s) => [s.id, s])), [data.sessions]);
  const tasksById = useMemo(() => new Map(data.tasks.map((t) => [t.id, t])), [data.tasks]);
  const projectsById = useMemo(() => new Map(data.projects.map((p) => [p.id, p])), [data.projects]);

  useEffect(() => {
    safeStorageSet(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  }, [collapsed]);

  useEffect(() => {
    safeStorageSet(PINNED_KEY, JSON.stringify([...pinned]));
  }, [pinned]);

  useEffect(() => {
    safeStorageSet(SIDE_COLLAPSED_KEY, sideCollapsed ? '1' : '0');
  }, [sideCollapsed]);

  useEffect(() => {
    safeStorageSet(SIDE_KEY, String(sideW));
  }, [sideW]);

  useEffect(() => {
    safeStorageSet(INSPECT_SPLIT_KEY, String(inspectSplit));
  }, [inspectSplit]);

  useEffect(() => {
    safeStorageSet(FILTER_KEY, filter);
  }, [filter]);

  useEffect(() => {
    safeStorageSet(ARCHIVE_OPEN_KEY, archiveOpen ? '1' : '0');
  }, [archiveOpen]);

  useEffect(() => {
    safeStorageSet(VIEW_MODE_KEY, paneViewMode);
  }, [paneViewMode]);

  useLayoutEffect(() => {
    document.documentElement.style.fontSize = `${(16 * scale) / 100}px`;
    setTermScale(scale / 100);
    safeStorageSet(SCALE_KEY, String(scale));
  }, [scale]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  // No pane given (sidebar click, jumps): a session already on screen just gets the focus, nothing moves.
  // A given pane (drag and drop) takes the session, swapping with the other pane if it showed it.
  const showSession = useCallback((id: string, pane?: number) => {
    const s = live.current;
    const count = paneCount(s.layout);
    const shown = s.panes.slice(0, count).indexOf(id);
    const target = pane ?? (shown !== -1 ? shown : count === 2 ? s.focusedPane : 0);
    setPanes((p) => {
      const next: PaneSessions = [...p];
      const other = 1 - target;
      if (next[other] === id) next[other] = next[target]; // never the same session in two panes
      next[target] = id;
      return next;
    });
    setFocusedPane(target);
    setPinnedInspectProjectId(null);
    setView('work');
    setFocusTick((n) => n + 1);
    // Reveal the row if its project is folded.
    const { data: d } = live.current;
    const projectId = d.tasks.find((t) => t.id === d.sessions.find((s) => s.id === id)?.taskId)?.projectId;
    if (projectId) setCollapsed((c) => (c.has(projectId) ? new Set([...c].filter((x) => x !== projectId)) : c));
  }, []);

  const needsYou = useMemo(() => needsList(data), [data.tasks, data.sessions]);
  const reviewing = useMemo(() => reviewList(data), [data.tasks, data.sessions]);
  // "(3) Shoal" in the tab / taskbar; the desktop shell also flashes the taskbar button when the number grows.
  const waitingCount = needsYou.length + reviewing.length;
  useEffect(() => {
    document.title = waitingCount ? `(${waitingCount}) Shoal` : 'Shoal';
  }, [waitingCount]);

  // Opens the next session of the list after the focused one (the first if the focused one is not in it).
  const cycle = useCallback((pick: (d: Snapshot) => string[]) => {
    const { data: d, panes: p, focusedPane: f } = live.current;
    const list = pick(d);
    if (!list.length) return;
    const i = list.indexOf(p[f] ?? '');
    showSession(list[i === -1 ? 0 : (i + 1) % list.length]);
  }, [showSession]);
  const jumpNeeds = useCallback(() => cycle(needsList), [cycle]);
  const jumpReview = useCallback(() => cycle(reviewList), [cycle]);
  const jump = useCallback(() => cycle((d) => [...needsList(d), ...reviewList(d)]), [cycle]);

  const addCreated = useCallback(({ task, session }: { task: Task; session: SessionInfo }) => {
    setData((d) => ({ ...d, tasks: upsert(d.tasks, task), sessions: upsert(d.sessions, session) }));
    showSession(session.id);
  }, [showSession]);

  const focusedSessionOf = (s: typeof live.current) => s.panes[s.layout === 2 ? s.focusedPane : 0];

  // One click / one key: new task in the project, title filled in later from the first prompt.
  const quickCreate = useCallback(async (projectId: string, agent: AgentKind) => {
    const body: CreateTaskBody = { projectId, agent, ...(sizeOf(focusedSessionOf(live.current)) ?? { cols: 120, rows: 36 }) };
    try {
      addCreated(await post<{ task: Task; session: SessionInfo }>('/api/tasks', body));
    } catch (e) {
      setNotice(`新建任务失败：${(e as Error).message}`);
    }
  }, [addCreated]);

  const removeTaskLocal = useCallback((taskId: string) => {
    const gone = live.current.data.sessions.filter((s) => s.taskId === taskId).map((s) => s.id);
    gone.forEach(dispose);
    setData((d) => {
      const nextAct = { ...(d.activity ?? {}) };
      for (const sid of gone) delete nextAct[sid];
      return {
        ...d,
        tasks: d.tasks.filter((t) => t.id !== taskId),
        sessions: d.sessions.filter((s) => s.taskId !== taskId),
        cards: d.cards.filter((c) => c.taskId !== taskId),
        activity: nextAct,
      };
    });
    setStreamStates((prev) => {
      if (!gone.some((sid) => sid in prev)) return prev;
      const next = { ...prev };
      for (const sid of gone) delete next[sid];
      return next;
    });
    setPanes((p) => [gone.includes(p[0] ?? '') ? null : p[0], gone.includes(p[1] ?? '') ? null : p[1]]);
  }, []);

  // The server already sent task-removed for each task; sweep any leftovers to be safe.
  const removeProjectLocal = useCallback((projectId: string) => {
    live.current.data.tasks.filter((t) => t.projectId === projectId).forEach((t) => removeTaskLocal(t.id));
    setData((d) => ({ ...d, projects: d.projects.filter((p) => p.id !== projectId) }));
    setCollapsed((c) => (c.has(projectId) ? new Set([...c].filter((x) => x !== projectId)) : c));
    setPinned((p) => (p.has(projectId) ? new Set([...p].filter((x) => x !== projectId)) : p));
    setFsClipboard((c) => (c?.projectId === projectId ? null : c));
  }, [removeTaskLocal]);

  const currentInspectProjectId = useCallback((): string | undefined => {
    const s = live.current;
    if (s.pinnedInspectProjectId && s.data.projects.some((p) => p.id === s.pinnedInspectProjectId)) {
      return s.pinnedInspectProjectId;
    }
    const sid = s.panes[s.layout === 2 ? s.focusedPane : 0];
    const tid = sid ? s.data.sessions.find((x) => x.id === sid)?.taskId : undefined;
    const fid = tid ? s.data.tasks.find((t) => t.id === tid)?.projectId : undefined;
    if (fid && s.data.projects.some((p) => p.id === fid)) return fid;
    return sortProjects(s.data.projects, s.order, s.pinned)[0]?.id;
  }, []);

  const onMsg = useCallback((msg: ServerMsg) => {
    switch (msg.t) {
      case 'snapshot': {
        const ids = new Set(msg.state.sessions.map((s) => s.id));
        disposeExcept(ids);
        for (const s of msg.state.sessions) syncServerSize(s.id, s.cols, s.rows);
        setStreamStates((prev) => {
          const next: Record<string, SessionStreamState> = {};
          for (const [sid, st] of Object.entries(prev)) if (ids.has(sid)) next[sid] = st;
          return next;
        });
        setData(msg.state);
        setPanes((p) => {
          const next: PaneSessions = [p[0] && ids.has(p[0]) ? p[0] : null, p[1] && ids.has(p[1]) ? p[1] : null];
          if (!next[0] && !next[1]) {
            const latest = msg.state.sessions.filter((s) => s.status !== 'exited').sort((a, b) => b.startedAt - a.startedAt)[0];
            if (latest) next[live.current.layout === 2 ? live.current.focusedPane : 0] = latest.id;
          }
          return next;
        });
        setFocusTick((n) => n + 1);
        setInspectWatchRev((n) => n + 1);
        break;
      }
      case 'project':
        setData((d) => ({ ...d, projects: upsert(d.projects, msg.project) }));
        break;
      case 'task': {
        const prev = live.current.data.tasks.find((t) => t.id === msg.task.id);
        setData((d) => ({ ...d, tasks: upsert(d.tasks, msg.task) }));
        if (prev?.sessionId && msg.task.sessionId && prev.sessionId !== msg.task.sessionId) {
          const oldSid = prev.sessionId;
          const newSid = msg.task.sessionId;
          setPanes((p) => {
            if (p[0] !== oldSid && p[1] !== oldSid) return p;
            return [p[0] === oldSid ? newSid : p[0], p[1] === oldSid ? newSid : p[1]];
          });
          dispose(oldSid);
        }
        if (msg.task.phase === 'review' && prev?.phase !== 'review' && msg.task.projectId === currentInspectProjectId()) {
          setInspectWatchRev((n) => n + 1);
        }
        break;
      }
      case 'task-removed':
        removeTaskLocal(msg.id);
        break;
      case 'project-removed':
        removeProjectLocal(msg.id);
        break;
      case 'settings':
        setData((d) => ({ ...d, settings: msg.settings }));
        break;
      case 'clis':
        setData((d) => ({ ...d, agents: msg.agents, cliTools: msg.cliTools }));
        break;
      case 'git': {
        const prevGit = live.current.data.git[msg.projectId];
        const changed = prevGit === undefined || JSON.stringify(prevGit) !== JSON.stringify(msg.git);
        setData((d) => ({ ...d, git: { ...d.git, [msg.projectId]: msg.git } }));
        if (changed && msg.projectId === currentInspectProjectId()) {
          setInspectWatchRev((n) => n + 1);
        }
        break;
      }
      case 'quota':
        setData((d) => {
          const next = { ...d.quota };
          if (msg.quota) next[msg.agent] = msg.quota;
          else delete next[msg.agent];
          return { ...d, quota: next };
        });
        break;
      case 'telemetry':
        setData((d) => ({ ...d, telemetry: msg.telemetry }));
        break;
      case 'cockpit':
        setData((d) => ({ ...d, cockpit: msg.cockpit }));
        break;
      case 'error':
        if (msg.message) setNotice(msg.message);
        break;
      case 'context':
        setData((d) => {
          const nextCtx = { ...(d.context ?? {}) };
          if (msg.context) nextCtx[msg.sessionId] = msg.context;
          else delete nextCtx[msg.sessionId];
          return { ...d, context: nextCtx };
        });
        break;
      case 'card':
        setData((d) => ({ ...d, cards: upsert(d.cards, msg.card) }));
        break;
      case 'role':
        setData((d) => ({ ...d, roles: upsert(d.roles ?? [], msg.role) }));
        break;
      case 'role-removed':
        setData((d) => ({ ...d, roles: (d.roles ?? []).filter((r) => r.id !== msg.id) }));
        break;
      case 'room':
        setData((d) => ({ ...d, rooms: upsert(d.rooms ?? [], msg.room) }));
        break;
      case 'room-removed':
        setData((d) => ({ ...d, rooms: (d.rooms ?? []).filter((r) => r.id !== msg.id) }));
        setLiveRoomMessages((prev) => {
          if (!prev[msg.id]) return prev;
          const next = { ...prev };
          delete next[msg.id];
          return next;
        });
        setLiveRoomCheckpoints((prev) => {
          if (!prev[msg.id]) return prev;
          const next = { ...prev };
          delete next[msg.id];
          return next;
        });
        break;
      case 'room-message':
        setLiveRoomMessages((prev) => {
          const cur = prev[msg.roomId] ?? [];
          if (cur.some((m) => m.id === msg.message.id)) return prev;
          return { ...prev, [msg.roomId]: [...cur, msg.message] };
        });
        setRoomEventTick({ roomId: msg.roomId, seq: msg.message.seq });
        break;
      case 'room-checkpoint':
        setLiveRoomCheckpoints((prev) => {
          const cur = prev[msg.roomId] ?? [];
          if (cur.some((c) => c.id === msg.checkpoint.id)) return prev;
          return { ...prev, [msg.roomId]: [...cur, msg.checkpoint] };
        });
        break;
      case 'session':
        syncServerSize(msg.session.id, msg.session.cols, msg.session.rows);
        setData((d) => {
          const sessions = upsert(d.sessions, msg.session);
          if (msg.session.status !== 'working' && d.activity?.[msg.session.id]) {
            const nextAct = { ...d.activity };
            delete nextAct[msg.session.id];
            return { ...d, sessions, activity: nextAct };
          }
          return { ...d, sessions };
        });
        break;
      case 'activity':
        setData((d) => {
          const nextAct = { ...(d.activity ?? {}) };
          if (msg.activity) nextAct[msg.sessionId] = msg.activity;
          else delete nextAct[msg.sessionId];
          return { ...d, activity: nextAct };
        });
        break;
      case 'stream':
        setStreamStates((prev) => ({
          ...prev,
          [msg.state.sessionId]: reconcileStreamState(prev[msg.state.sessionId], msg.state),
        }));
        break;
      case 'draft-action-result':
        // Not state: StreamView awaits the one reply it asked for via a module-level pub/sub.
        emitDraftActionResult(msg);
        break;
      case 'interactive-input-result':
        emitInteractiveInputResult(msg);
        break;
      case 'replay':
        replay(msg.id, msg.d);
        break;
      case 'out':
        writeOut(msg.id, msg.d);
        break;
    }
  }, [removeTaskLocal, removeProjectLocal, currentInspectProjectId]);

  useEffect(
    () =>
      connect({
        onMsg,
        onOpen: () => {
          setConnected(true);
          forgetSentSizes();
          resendWantedReplays();
          live.current.panes.forEach((id) => id && fitEntry(id));
        },
        onClose: () => setConnected(false),
      }),
    [onMsg],
  );

  useEffect(() => {
    let timer = 0;
    const arm = () => {
      if (timer || document.visibilityState === 'hidden') return;
      timer = window.setInterval(() => setNow(Date.now()), 1000);
    };
    const disarm = () => {
      if (!timer) return;
      window.clearInterval(timer);
      timer = 0;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        disarm();
      } else {
        setNow(Date.now());
        arm();
      }
    };
    arm();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disarm();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const switchLayout = useCallback((next: LayoutMode, focusTerminal = true) => {
    const s = live.current;
    if (s.layout === 2 && next !== 2) {
      setPanes([s.panes[s.focusedPane], null]);
      setFocusedPane(0);
    }
    setLayout(next);
    if (focusTerminal) setFocusTick((n) => n + 1);
  }, []);

  // Shows a session beside the one in `fromPane`: switches to the dual layout first when needed, the left pane keeps its session.
  const openBeside = useCallback((sessionId: string, fromPane: number) => {
    if (live.current.layout !== 2) setLayout(2);
    showSession(sessionId, live.current.layout === 2 ? 1 - fromPane : 1);
  }, [showSession]);

  const openInspectorAt = useCallback((projectId: string, tab: InspectorTab, filePath?: string, line?: number, col?: number) => {
    if (
      live.current.layout === 'inspect' &&
      inspectorNavGuardRef.current &&
      !inspectorNavGuardRef.current(projectId, tab, filePath)
    ) {
      return;
    }
    setView('work');
    setPinnedInspectProjectId(projectId);
    switchLayout('inspect', !line);
    const seq = ++inspectSeqRef.current;
    setInspectReq({ projectId, tab, filePath, line, col, seq });
  }, [switchLayout]);

  const isSessionInStream = useCallback((sid: string) => {
    const s = live.current;
    if (s.paneViewMode !== 'stream') return false;
    const ses = s.data.sessions.find((x) => x.id === sid);
    return !!ses && isDeepAgent(ses.agent);
  }, []);

  const interruptSession = useCallback((sid: string) => {
    // Focus first only in Terminal mode: in StreamView, focusing the hidden xterm steals keystrokes and injects \x1b[I.
    if (!isSessionInStream(sid)) focusOnly(sid);
    send({ t: 'in', id: sid, d: '\x1b' });
    setNotice('已向终端发送 Esc 中断信号');
  }, [isSessionInStream]);

  const refreshQuota = useCallback(async () => {
    if (refreshingQuota) return;
    setRefreshingQuota(true);
    try {
      const r = await post<{ quota: Snapshot['quota']; context?: Snapshot['context'] }>('/api/quota/refresh', {});
      setData((d) => ({ ...d, quota: r.quota, ...(r.context ? { context: r.context } : {}) }));
    } catch (e) {
      setNotice(`刷新配额失败：${(e as Error).message}`);
    } finally {
      setRefreshingQuota(false);
    }
  }, [refreshingQuota]);

  const sendCompactToSession = useCallback((sid: string) => {
    if (!isSessionInStream(sid)) focusOnly(sid);
    send({ t: 'in', id: sid, d: '/compact\r' });
    setNotice('已向终端发送 /compact 压缩指令');
  }, [isSessionInStream]);

  const relayTask = useCallback(async (taskId: string) => {
    try {
      const s = live.current;
      const curTask = s.data.tasks.find((t) => t.id === taskId);
      const old = curTask?.sessionId ?? null;
      const paneIdx = old ? s.panes.slice(0, paneCount(s.layout)).indexOf(old) : -1;
      const size = sizeOf(old) ?? sizeOf(focusedSessionOf(s)) ?? { cols: 120, rows: 36 };
      const r = await post<{ task: Task; session: SessionInfo; card: Card; migratedPending: number; migratedBuffered: number }>(
        `/api/tasks/${encodeURIComponent(taskId)}/relay`,
        { ...size },
      );
      setData((d) => ({
        ...d,
        tasks: upsert(d.tasks, r.task),
        sessions: upsert(d.sessions.filter((x) => x.id !== old), r.session),
        cards: upsert(d.cards, r.card),
      }));
      setView('work');
      showSession(r.session.id, paneIdx === -1 ? undefined : paneIdx);
      if (old) dispose(old);
      const extra = r.migratedPending + r.migratedBuffered > 0
        ? `（已无损迁移 ${r.migratedPending + r.migratedBuffered} 条待处理消息）`
        : '';
      setNotice(`已完成同 CLI 无损阶段接力${extra}`);
    } catch (e) {
      setNotice(`阶段接力失败：${(e as Error).message}`);
    }
  }, [showSession]);

  const inspectActivityFile = useCallback(async (rawPath: string, fallbackProject?: Project) => {
    // A POSIX project (path starts with /) also treats a leading / as absolute and joins with /.
    const posixProject = fallbackProject?.path.startsWith('/') === true;
    const candidate = /^[A-Za-z]:[\\/]|^file:/i.test(rawPath.trim()) || (posixProject && rawPath.trim().startsWith('/')) || !fallbackProject
      ? rawPath
      : `${fallbackProject.path.replace(/[\\/]+$/, '')}${posixProject ? '/' : '\\'}${rawPath.replace(/^[\\/]+/, '')}`;
    const match = matchProjectFileLink(candidate, live.current.data.projects);
    if (match) {
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(match.project.id)}/file?path=${encodeURIComponent(match.relPosix)}&stat=1`);
        if (res.ok) {
          const stat = (await res.json()) as FilePayload;
          if (INSPECTABLE_KINDS.has(stat.kind)) {
            openInspectorAt(match.project.id, 'files', stat.path || match.relPosix, match.line, match.col);
            return;
          }
        }
      } catch {
        // fall through to external open
      }
    }
    try {
      await post('/api/open', { target: candidate });
    } catch (e) {
      setNotice(`无法打开文件：${(e as Error).message}`);
    }
  }, [openInspectorAt]);

  // Pane callbacks keep ONE identity per pane across the per-second `now` re-render (the memoized StreamView would
  // otherwise re-render every tick). They read the latest panes/data from `live` and the latest actions from a ref
  // that is refreshed in a layout effect.
  const paneActionsRef = useRef({ showSession, openBeside, interruptSession, inspectActivityFile });
  useLayoutEffect(() => {
    paneActionsRef.current = { showSession, openBeside, interruptSession, inspectActivityFile };
  });
  const paneCallbacks = useMemo(() => {
    const resolve = (i: number) => {
      const s = live.current;
      const id = s.panes[i] ?? null;
      const session = id ? s.data.sessions.find((x) => x.id === id) : undefined;
      const task = session ? s.data.tasks.find((t) => t.id === session.taskId) : undefined;
      const project = task ? s.data.projects.find((p) => p.id === task.projectId) : undefined;
      return { id, task, project };
    };
    return [0, 1].map((i) => ({
      onSendMessage: async (text: string, attachments?: string[], opts?: StreamSendOpts): Promise<void> => {
        const { id, task } = resolve(i);
        // Throw (never silently return) so StreamView keeps the draft and shows the reason.
        if (!task) throw new Error('任务不存在或已移除');
        const sid = opts?.expectedSessionId ?? id ?? undefined;
        const size = sizeOf(id) ?? { cols: 120, rows: 36 };
        const res = await post<FeedbackResult>(`/api/tasks/${encodeURIComponent(task.id)}/feedback`, {
          text,
          mode: 'same',
          fromStream: true,
          draftAction: opts?.draftAction ?? 'guard',
          ...(opts?.draftSeq !== undefined ? { draftSeq: opts.draftSeq } : {}),
          ...(attachments?.length ? { attachments } : {}),
          ...(opts?.filePaths?.length ? { filePaths: opts.filePaths } : {}),
          ...(sid ? { expectedSessionId: sid } : {}),
          ...(opts?.clientMsgId ? { clientMsgId: opts.clientMsgId } : {}),
          ...size,
        });
        // The old session may have exited and been replaced by a new one: drop it like sendFeedback does.
        const replaced = !!sid && res.session.id !== sid;
        setData((d) => ({
          ...d,
          tasks: upsert(d.tasks, res.task),
          sessions: upsert(replaced ? d.sessions.filter((x) => x.id !== sid) : d.sessions, res.session),
          cards: upsert(d.cards, res.card),
        }));
        if (res.session.id !== id) {
          paneActionsRef.current.showSession(res.session.id, i);
          if (replaced) dispose(sid);
        }
      },
      onAnswerPrompt: async (fingerprint: string, waitSeq: number, answerData: string): Promise<void> => {
        const { task } = resolve(i);
        if (!task) throw new Error('任务不存在或已移除');
        await post(`/api/tasks/${encodeURIComponent(task.id)}/prompt-answer`, { fingerprint, waitSeq, data: answerData });
      },
      onInterrupt: () => {
        const { id } = resolve(i);
        if (id) paneActionsRef.current.interruptSession(id);
      },
      onInspectFile: (fp: string) => {
        const { project } = resolve(i);
        void paneActionsRef.current.inspectActivityFile(fp, project);
      },
      onFsMutation: (ev: Omit<FsMutationEvent, 'seq'>) => {
        setFsMutation({ ...ev, seq: ++fsMutationSeqRef.current });
        if ((ev.kind === 'move' || ev.kind === 'delete') && ev.sourceProjectId && ev.sourcePath) {
          const srcPid = ev.sourceProjectId;
          const srcPath = ev.sourcePath;
          const srcProj = live.current.data.projects.find((p) => p.id === srcPid);
          const ci = srcProj ? !srcProj.path.startsWith('/') : false;
          setFsClipboard((cur) => {
            if (!cur || cur.projectId !== srcPid) return cur;
            const hit = ci
              ? cur.path.toLowerCase() === srcPath.toLowerCase() || cur.path.toLowerCase().startsWith(`${srcPath.toLowerCase()}/`)
              : cur.path === srcPath || cur.path.startsWith(`${srcPath}/`);
            return hit ? null : cur;
          });
        }
      },
      onCheckDirtyGuard: (projectId: string, pathPrefix: string) =>
        inspectorDirtyGuardRef.current ? inspectorDirtyGuardRef.current(projectId, pathPrefix) : true,
      onOpenDelegate: (sid: string) => paneActionsRef.current.openBeside(sid, i),
    }));
  }, []);

  useEffect(() => {
    window.__wbTermText = termText;
    window.__wbTermFontSize = termFontSize;
    window.__wbTermSize = sizeOf;
    window.__wbTermGlState = termGlDebug;
    setTermNotice(setNotice);
    setTermFileLinkHandler(async (uri: string) => {
      const match = matchProjectFileLink(uri, live.current.data.projects);
      if (!match) return false;
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(match.project.id)}/file?path=${encodeURIComponent(match.relPosix)}&stat=1`);
        if (!res.ok) return false;
        const stat = (await res.json()) as FilePayload;
        if (!INSPECTABLE_KINDS.has(stat.kind)) return false;
        openInspectorAt(match.project.id, 'files', stat.path || match.relPosix, match.line, match.col);
        return true;
      } catch {
        return false;
      }
    });
    const onKey = (e: KeyboardEvent) => {
      const zoom = zoomKey(e);
      const inTerm = e.target instanceof Element && !!e.target.closest('.xterm');
      if (zoom !== null && !(zoom === -1 && inTerm)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.type === 'keydown') zoom ? zoomBy(zoom) : setScale(100);
        return;
      }
      const paneKey = isPaneKey(e);
      const isSearch = isSearchKey(e);
      const isJump = isJumpKey(e);
      const isNew = isNewTaskKey(e);
      const isInspect = isInspectKey(e);
      const isMode = isModeKey(e);
      if (paneKey === null && !isSearch && !isJump && !isNew && !isInspect && !isMode) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type !== 'keydown' || e.repeat) return;
      if (isMode) {
        const s = live.current;
        if (s.view === 'work' && !s.dialog) {
          setPaneViewMode((m) => (m === 'stream' ? 'term' : 'stream'));
        }
        return;
      }
      if (isInspect) {
        const s = live.current;
        if (!s.dialog) {
          setView('work');
          switchLayout(s.layout === 'inspect' ? 1 : 'inspect');
        }
        return;
      }
      if (paneKey !== null) {
        const s = live.current;
        if (s.layout === 2 && !s.dialog) {
          setFocusedPane(paneKey);
          setFocusTick((n) => n + 1);
        }
        return;
      }
      if (isSearch) {
        const s = live.current;
        if (s.dialog === 'search') setDialog(null);
        else if (!s.dialog) setDialog('search');
        return;
      }
      if (isJump) return jump();
      const s = live.current;
      if (s.dialog) return;
      const sid = focusedSessionOf(s);
      const projectId = s.data.tasks.find((t) => t.id === s.data.sessions.find((x) => x.id === sid)?.taskId)?.projectId
        ?? s.data.projects[0]?.id;
      const agent = projectId ? defaultAgentFor(s.data, projectId) : '';
      if (projectId && agent) void quickCreate(projectId, agent);
      else if (projectId) setNotice('当前没有已启用的 CLI，请先在「设置 → CLI 工具与权限」中启用');
    };
    window.addEventListener('keydown', onKey, true);
    // Ctrl+wheel zooms the whole UI anywhere, terminals included (they never see it).
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !e.deltaY) return;
      e.preventDefault();
      e.stopPropagation();
      zoomBy(e.deltaY < 0 ? 1 : -1);
    };
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    const onUnload = (e: BeforeUnloadEvent) => {
      if (live.current.data.sessions.some((s) => s.status !== 'exited')) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      setTermFileLinkHandler(null);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [jump, quickCreate, switchLayout, openInspectorAt]);

  // Focus after Pane attaches its terminal, before the browser paints the new session.
  // Skip terminal focus while the focused pane is in StreamView so hidden xterm never steals keystrokes from the composer.
  useLayoutEffect(() => {
    if (dialog || renamePrompt) return;
    const activeSid = view === 'work' ? panes[layout === 2 ? focusedPane : 0] : null;
    const activeSession = activeSid ? live.current.data.sessions.find((s) => s.id === activeSid) : undefined;
    const inStream = paneViewMode === 'stream' && !!activeSession && isDeepAgent(activeSession.agent);
    focusOnly(inStream ? null : activeSid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panes, focusedPane, dialog, renamePrompt, focusTick, view, paneViewMode]);

  // Hidden terminals skip fitting; refit once the workbench is shown again (the zoom may have changed meanwhile).
  useEffect(() => {
    if (view !== 'work') return;
    const raf = requestAnimationFrame(() => live.current.panes.forEach((id) => id && fitEntry(id)));
    return () => cancelAnimationFrame(raf);
  }, [view]);

  // ×: an archived task is deleted for good; any other is archived and its session process ended (resumable after 恢复).
  const removeTask = async (task: Task) => {
    if (task.phase !== 'archived') {
      const status = task.sessionId ? live.current.data.sessions.find((s) => s.id === task.sessionId)?.status : undefined;
      if (status === 'working' && !confirm(`「${task.title}」还在工作，归档会结束会话进程。确定归档吗？`)) return;
      return setPhase(task, 'archive');
    }
    if (!confirm(`永久删除任务「${task.title}」？结果卡片和反馈记录会一起删除。`)) return;
    const res = await fetch(`/api/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE' });
    if (res.ok) removeTaskLocal(task.id);
    else setNotice(`删除失败 (${res.status})`);
  };

  const removeProject = async (project: Project) => {
    const { tasks, sessions } = live.current.data;
    const mine = tasks.filter((t) => t.projectId === project.id);
    const ids = new Set(mine.map((t) => t.id));
    const running = sessions.filter((s) => ids.has(s.taskId) && s.status !== 'exited').length;
    const ok = confirm(
      `从工作台移除项目「${project.name}」？\n其中 ${mine.length} 个任务会一起移除${running ? `，${running} 个正在运行的会话会被结束` : ''}。\n项目目录、对话记录和 Token 统计不会删除；之后可以用「新建项目」重新添加。`,
    );
    if (!ok) return;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' });
      if (res.ok) removeProjectLocal(project.id);
      else setNotice(`移除失败 (${res.status})`);
    } catch {
      setNotice('移除失败 (网络错误)');
    }
  };

  const updateProject = useCallback(async (
    projectId: string,
    patch: { name?: string; privacyPublic?: boolean },
  ): Promise<{ project?: Project; error?: string }> => {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = (await res.json().catch(() => ({}))) as Project & { error?: string };
      if (!res.ok) return { error: json.error ?? `更新项目失败 (${res.status})` };
      setData((d) => ({ ...d, projects: upsert(d.projects, json) }));
      return { project: json };
    } catch {
      return { error: '更新项目失败 (网络错误)' };
    }
  }, []);

  const openRenameProjectPrompt = useCallback((project: Project) => {
    setRenamePrompt({
      title: '重命名项目',
      label: '项目名称',
      placeholder: '输入新的项目名称',
      initialValue: project.name,
      submitLabel: '保存',
      onSubmit: async (nextName) => {
        if (nextName === project.name) return null;
        const r = await updateProject(project.id, { name: nextName });
        return r.error ?? null;
      },
    });
  }, [updateProject]);

  const toggleProjectPrivacyPublic = useCallback(async (project: Project) => {
    const nextPublic = !project.privacyPublic;
    const r = await updateProject(project.id, { privacyPublic: nextPublic });
    if (r.error) setNotice(r.error);
  }, [updateProject]);

  const setAllProjectsPrivacyPublic = useCallback(async (privacyPublic: boolean) => {
    const targets = live.current.data.projects.filter((p) => Boolean(p.privacyPublic) !== privacyPublic);
    if (!targets.length) return;
    const results = await Promise.all(targets.map((p) => updateProject(p.id, { privacyPublic })));
    const firstErr = results.find((r) => r.error)?.error;
    if (firstErr) setNotice(firstErr);
  }, [updateProject]);

  const renameTask = async (task: Task, title: string) => {
    const res = await fetch(`/api/tasks/${encodeURIComponent(task.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    const json = (await res.json().catch(() => ({}))) as Task & { error?: string };
    if (res.ok) setData((d) => ({ ...d, tasks: upsert(d.tasks, json) }));
    else setNotice(json.error ?? `重命名失败 (${res.status})`);
  };

  // New session for an exited task, reopening its last conversation unless fresh; it takes the old session's pane.
  const resumeTask = async (task: Task, fresh = false) => {
    const s = live.current;
    const old = task.sessionId;
    const pane = old ? s.panes.slice(0, paneCount(s.layout)).indexOf(old) : -1;
    const size = sizeOf(old) ?? sizeOf(focusedSessionOf(s)) ?? { cols: 120, rows: 36 };
    try {
      const r = await post<ResumeResult>(`/api/tasks/${encodeURIComponent(task.id)}/resume`, { fresh, ...size });
      // The server drops the replaced session; do the same here.
      setData((d) => ({ ...d, tasks: upsert(d.tasks, r.task), sessions: upsert(d.sessions.filter((x) => x.id !== old), r.session) }));
      showSession(r.session.id, pane === -1 ? undefined : pane);
      if (old) dispose(old);
    } catch (e) {
      if ((e as { code?: string }).code === 'no-conversation') {
        if (confirm(`任务「${task.title}」上次的会话找不到可续接的对话记录。\n新开会话会替换面板里这个会话的终端内容。\n要新开会话吗？`)) void resumeTask(task, true);
        return;
      }
      setNotice(`续接失败：${(e as Error).message}`);
    }
  };

  const setPhase = async (task: Task, action: 'approve' | 'archive' | 'unarchive'): Promise<boolean> => {
    try {
      const payload = action === 'approve' ? { phaseSince: task.phaseSince } : {};
      const t = await post<Task>(`/api/tasks/${encodeURIComponent(task.id)}/${action}`, payload);
      setData((d) => ({ ...d, tasks: upsert(d.tasks, t) }));
      return true;
    } catch (e) {
      setNotice(`${{ approve: '通过', archive: '归档', unarchive: '恢复' }[action]}失败：${(e as Error).message}`);
      return false;
    }
  };

  const changeFilter = (next: SideFilter) => {
    setFilter(next);
    setExpandedHistory(new Set());
  };

  const toggleProjectHistory = (projectId: string) =>
    setExpandedHistory((prev) => {
      const next = new Set(prev);
      if (!next.delete(projectId)) next.add(projectId);
      return next;
    });

  const archiveStopped = async (project: Project) => {
    try {
      const r = await post<ArchiveStoppedResult>(`/api/projects/${encodeURIComponent(project.id)}/archive-stopped`, {});
      if (r.tasks.length) {
        const byId = new Map(r.tasks.map((t) => [t.id, t]));
        setData((d) => ({ ...d, tasks: d.tasks.map((t) => byId.get(t.id) ?? t) }));
        setExpandedHistory((prev) => {
          if (!prev.has(project.id)) return prev;
          const next = new Set(prev);
          next.delete(project.id);
          return next;
        });
        setNotice(`已归档「${project.name}」下 ${r.tasks.length} 个已退出会话`);
      }
    } catch (e) {
      setNotice(`归档失败：${(e as Error).message}`);
    }
  };

  const resumeAllInterrupted = async () => {
    if (resumingAll) return;
    setResumingAll(true);
    const s = live.current;
    const size = sizeOf(focusedSessionOf(s)) ?? { cols: 120, rows: 36 };
    try {
      const r = await post<ResumeInterruptedResult>('/api/sessions/resume-interrupted', size);
      if (r.resumed.length) {
        const taskMap = new Map(r.resumed.map((x) => [x.task.id, x.task]));
        const dropIds = new Set(r.resumed.map((x) => x.replacedSessionId).filter((x): x is string => !!x));
        setData((d) => ({
          ...d,
          tasks: d.tasks.map((t) => taskMap.get(t.id) ?? t),
          sessions: [
            ...d.sessions.filter((x) => !dropIds.has(x.id)).map((x) => (x.interrupted ? { ...x, interrupted: undefined } : x)),
            ...r.resumed.map((x) => x.session),
          ],
        }));
        const replacePane = new Map(
          r.resumed.filter((x) => x.replacedSessionId).map((x) => [x.replacedSessionId!, x.session.id]),
        );
        setPanes((p) => {
          const next: PaneSessions = [
            p[0] ? (replacePane.get(p[0]) ?? p[0]) : null,
            p[1] ? (replacePane.get(p[1]) ?? p[1]) : null,
          ];
          if (!next[0] && !next[1]) {
            next[live.current.layout === 2 ? live.current.focusedPane : 0] = r.resumed.at(-1)!.session.id;
          }
          return next;
        });
        for (const id of dropIds) dispose(id);
        setFocusTick((n) => n + 1);
      } else {
        setData((d) => ({
          ...d,
          sessions: d.sessions.map((x) => (x.interrupted ? { ...x, interrupted: undefined } : x)),
        }));
      }
      setNotice(
        r.resumed.length
          ? `已续接 ${r.resumed.length} 个会话${r.skipped ? `（${r.skipped} 个无对话记录已跳过）` : ''}`
          : '没有可续接的对话记录',
      );
    } catch (e) {
      setNotice(`批量续接失败：${(e as Error).message}`);
    } finally {
      setResumingAll(false);
    }
  };

  const dismissInterrupted = async () => {
    setData((d) => ({
      ...d,
      sessions: d.sessions.map((x) => (x.interrupted ? { ...x, interrupted: undefined } : x)),
    }));
    try {
      await post('/api/sessions/dismiss-interrupted', {});
    } catch {
      // optimistic local clear is sufficient if offline
    }
  };

  // Search palette result: archived tasks are restored first, then the session is shown like a sidebar click.
  const openFound = async (task: Task) => {
    setDialog(null);
    setFocusTick((n) => n + 1);
    if (task.phase === 'archived') await setPhase(task, 'unarchive');
    if (task.sessionId) {
      if (task.delegation) openChild(task.sessionId, task.delegation.parentTaskId);
      else showSession(task.sessionId);
    } else {
      setNotice(`任务「${task.title}」没有会话`);
    }
  };

  // Feedback on a finished task. A new session takes the old one's pane, like resume; true = sent.
  const sendFeedback = async (task: Task, text: string, mode: FeedbackBody['mode']): Promise<boolean> => {
    const s = live.current;
    const old = task.sessionId;
    const pane = old ? s.panes.slice(0, paneCount(s.layout)).indexOf(old) : -1;
    const size = sizeOf(old) ?? sizeOf(focusedSessionOf(s)) ?? { cols: 120, rows: 36 };
    try {
      const r = await post<FeedbackResult>(`/api/tasks/${encodeURIComponent(task.id)}/feedback`, {
        text,
        mode,
        ...size,
        ...(old ? { expectedSessionId: old } : {}),
      });
      const replaced = !!old && r.session.id !== old;
      setData((d) => ({
        ...d,
        tasks: upsert(d.tasks, r.task),
        sessions: upsert(replaced ? d.sessions.filter((x) => x.id !== old) : d.sessions, r.session),
        cards: upsert(d.cards, r.card),
      }));
      if (r.session.id !== old) {
        showSession(r.session.id, pane === -1 ? undefined : pane);
        if (old) dispose(old);
      }
      return true;
    } catch (e) {
      setNotice(`反馈失败：${(e as Error).message}`);
      return false;
    }
  };

  // Replaces the task's session with one on another agent, in the same pane. Throws so the dialog can show the error.
  const switchAgent = async (task: Task, agent: AgentKind, note: string) => {
    const s = live.current;
    const old = task.sessionId;
    const pane = old ? s.panes.slice(0, paneCount(s.layout)).indexOf(old) : -1;
    const size = sizeOf(old) ?? sizeOf(focusedSessionOf(s)) ?? { cols: 120, rows: 36 };
    const r = await post<SwitchResult>(`/api/tasks/${encodeURIComponent(task.id)}/switch`, { agent, note: note || undefined, ...size });
    setData((d) => ({
      ...d,
      tasks: upsert(d.tasks, r.task),
      sessions: upsert(d.sessions.filter((x) => x.id !== old), r.session),
      cards: upsert(d.cards, r.card),
    }));
    showSession(r.session.id, pane === -1 ? undefined : pane);
    if (old) dispose(old);
    setDialog(null);
    if (!r.generated) setNotice('交接卡片自动整理失败，已按记录摘录');
  };

  // Launches an independent read-only review delegated child for a task and opens it beside the parent when on screen.
  const reviewTask = async (task: Task, agent: AgentKind, note: string) => {
    const r = await post<TaskReviewResult>(`/api/tasks/${encodeURIComponent(task.id)}/review`, {
      agent,
      note: note || undefined,
    });
    setData((d) => ({
      ...d,
      tasks: upsert(d.tasks, r.task),
      sessions: upsert(d.sessions, r.session),
    }));
    openChild(r.session.id, task.id);
    setDialog(null);
    setNotice(`已由 ${agentLabel(agent, data.cliTools)} 发起只读审查`);
  };

  // Sends a card to another task (queued if it is busy) or to a new one. Throws so the dialog can show the error.
  const forward = async (card: Card, to: ForwardBody['to'], note: string, replyBack: boolean) => {
    const s = live.current;
    const target = 'taskId' in to ? s.data.tasks.find((t) => t.id === to.taskId) : undefined;
    const old = target?.sessionId ?? null;
    const pane = old ? s.panes.slice(0, paneCount(s.layout)).indexOf(old) : -1;
    const size = sizeOf(old) ?? sizeOf(focusedSessionOf(s)) ?? { cols: 120, rows: 36 };
    const r = await post<ForwardResult>(`/api/cards/${encodeURIComponent(card.id)}/forward`, {
      to,
      note: note || undefined,
      ...(replyBack ? { replyBack: true } : {}),
      ...size,
    });
    const replaced = !!old && r.session.id !== old;
    setData((d) => ({
      ...d,
      tasks: upsert(d.tasks, r.task),
      sessions: upsert(replaced ? d.sessions.filter((x) => x.id !== old) : d.sessions, r.session),
      cards: upsert(d.cards, r.card),
    }));
    if (replaced) {
      if (pane !== -1) showSession(r.session.id, pane);
      dispose(old);
    }
    setDialog(null);
    const waiting = !!r.session.queued && r.session.status === 'working';
    const tail = replyBack ? '，完成后将自动回传' : '';
    setNotice(!target ? `已转发到新任务「${r.task.title}」${tail}`
      : waiting ? `已转发到「${r.task.title}」，它还在工作，消息排队中，空闲后自动发送${tail}`
      : `已转发到「${r.task.title}」${tail}`);
  };

  const applyCockpitSnap = useCallback((cockpit: Snapshot['cockpit']) => {
    if (!cockpit) return;
    setData((d) => ({ ...d, cockpit }));
  }, []);

  const createProjectGroup = useCallback(async (name: string): Promise<Snapshot['cockpit'] | null> => {
    try {
      const snap = await post<NonNullable<Snapshot['cockpit']>>('/api/cockpit/groups', { name });
      applyCockpitSnap(snap);
      setGroupByTrack(true);
      setNotice(`已新建分类：${name}`);
      return snap;
    } catch (e) {
      setNotice(`新建分类失败：${(e as Error).message}`);
      return null;
    }
  }, [applyCockpitSnap]);

  const renameProjectGroup = useCallback(async (groupId: string, name: string) => {
    try {
      const res = await fetch(`/api/cockpit/groups/${encodeURIComponent(groupId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const json = (await res.json().catch(() => ({}))) as NonNullable<Snapshot['cockpit']> & { error?: string };
      if (!res.ok) throw new Error(json.error || `重命名失败 (${res.status})`);
      applyCockpitSnap(json);
      setNotice(`分类已重命名为「${name}」`);
    } catch (e) {
      setNotice(`重命名分类失败：${(e as Error).message}`);
    }
  }, [applyCockpitSnap]);

  const deleteProjectGroup = useCallback(async (groupId: string, groupName: string) => {
    try {
      const res = await fetch(`/api/cockpit/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
      const json = (await res.json().catch(() => ({}))) as NonNullable<Snapshot['cockpit']> & { error?: string };
      if (!res.ok) throw new Error(json.error || `删除失败 (${res.status})`);
      applyCockpitSnap(json);
      setNotice(`已删除分类「${groupName}」（项目已移入其他分类）`);
    } catch (e) {
      setNotice(`删除分类失败：${(e as Error).message}`);
    }
  }, [applyCockpitSnap]);

  const reorderProjectGroups = useCallback(async (groupIds: string[]) => {
    try {
      const snap = await post<NonNullable<Snapshot['cockpit']>>('/api/cockpit/groups/reorder', { groupIds });
      applyCockpitSnap(snap);
    } catch (e) {
      setNotice(`调整分类顺序失败：${(e as Error).message}`);
    }
  }, [applyCockpitSnap]);

  const assignProjectToGroup = useCallback(async (
    projectId: string,
    groupId: string,
    pos?: { beforeProjectId?: string; afterProjectId?: string },
  ) => {
    try {
      const snap = await post<NonNullable<Snapshot['cockpit']>>('/api/cockpit/groups/assign', {
        projectId,
        groupId,
        ...(pos?.beforeProjectId ? { beforeProjectId: pos.beforeProjectId } : {}),
        ...(pos?.afterProjectId ? { afterProjectId: pos.afterProjectId } : {}),
      });
      applyCockpitSnap(snap);
    } catch (e) {
      setNotice(`移动项目分类失败：${(e as Error).message}`);
    }
  }, [applyCockpitSnap]);

  const openCreateGroupPrompt = useCallback((thenAssignProjectId?: string) => {
    setRenamePrompt({
      title: '新建项目分类',
      label: '分类名称',
      initialValue: '',
      submitLabel: '创建',
      onSubmit: async (nextName) => {
        const name = nextName.trim();
        if (!name) return '分类名称不能为空';
        const snap = await createProjectGroup(name);
        if (!snap) return '创建失败，请重试';
        if (thenAssignProjectId) {
          const created = snap.groups.find((g) => g.name === name);
          if (created) await assignProjectToGroup(thenAssignProjectId, created.id);
        }
        return null;
      },
    });
  }, [assignProjectToGroup, createProjectGroup]);

  const toggleProject = (id: string) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const togglePinProject = (id: string) =>
    setPinned((p) => {
      const next = new Set(p);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const focusedSessionId = panes[layout === 2 ? focusedPane : 0];
  const focusedSession = focusedSessionId ? sessionsById.get(focusedSessionId) : undefined;
  const canSendToTerminal = !!focusedSessionId && !!focusedSession && focusedSession.status !== 'exited';
  const sendPathToTerminal = useCallback((rawPath: string) => {
    const sid = live.current.panes[live.current.layout === 2 ? live.current.focusedPane : 0];
    const ses = sid ? live.current.data.sessions.find((s) => s.id === sid) : undefined;
    if (!sid || !ses || ses.status === 'exited') {
      setNotice('当前没有可输入的活跃终端');
      return;
    }
    const formatted = formatPathForTerminal(rawPath);
    if (!formatted) {
      setNotice('路径包含控制或特殊求值字符，已取消发送到终端（可使用「复制路径」）');
      return;
    }
    if (!pasteToTerminal(sid, `${formatted} `)) {
      setNotice('当前终端尚未就绪，无法发送路径');
      return;
    }
    setNotice('已发送路径到当前终端');
  }, []);

  const openProjectPath = useCallback(async (target: string, mode: OpenMode) => {
    try {
      await post('/api/open', { target, mode });
    } catch (e) {
      setNotice(`打开失败：${(e as Error).message}`);
    }
  }, []);

  const pasteIntoProjectRoot = useCallback(async (project: Project, source: 'internal' | 'system') => {
    try {
      let body: Record<string, unknown>;
      let wasCut = false;
      let cutSourceProjectId = '';
      let cutSourcePath = '';
      if (source === 'internal' && fsClipboard) {
        wasCut = fsClipboard.mode === 'cut';
        cutSourceProjectId = fsClipboard.projectId;
        cutSourcePath = fsClipboard.path;
        if (wasCut && inspectorDirtyGuardRef.current && !inspectorDirtyGuardRef.current(cutSourceProjectId, cutSourcePath)) {
          return;
        }
        body = {
          mode: fsClipboard.mode,
          targetDir: '',
          sourceProjectId: fsClipboard.projectId,
          sourcePath: fsClipboard.path,
        };
      } else {
        const clipRes = await fetch('/api/clipboard/files');
        const clipJson = (await clipRes.json().catch(() => ({}))) as { paths?: string[] };
        const externalPaths = clipRes.ok && Array.isArray(clipJson.paths) ? clipJson.paths : [];
        if (externalPaths.length === 0) {
          setNotice('剪贴板中没有可粘贴的文件');
          return;
        }
        body = { mode: 'copy', targetDir: '', externalPaths };
      }
      const r = await post<FsPasteResult>(`/api/projects/${encodeURIComponent(project.id)}/fs/paste`, body);
      if (wasCut) setFsClipboard(null);
      setFsMutation({
        seq: ++fsMutationSeqRef.current,
        kind: wasCut ? 'move' : 'copy',
        ...(wasCut ? { sourceProjectId: cutSourceProjectId, sourcePath: cutSourcePath, movedTo: r.skipped ? undefined : r.paths[0] } : {}),
        targetProjectId: project.id,
        targetDir: '',
      });
      setInspectWatchRev((n) => n + 1);
      if (r.skipped) setNotice('文件已在项目根目录，未移动');
      else setNotice(`${wasCut ? '已移动' : '已粘贴'} ${r.paths.length} 项到「${project.name}」根目录`);
    } catch (e) {
      setNotice(`粘贴失败：${(e as Error).message}`);
    }
  }, [fsClipboard]);

  const openProjectMenuAt = (x: number, y: number, project: Project) => {
    const projectGit = data.git[project.id] ?? null;
    const pasteItems: ContextMenuEntry[] = fsClipboard
      ? [
        {
          id: 'project-paste',
          label: `${fsClipboard.mode === 'cut' ? '移动' : '粘贴'}「${fsClipboard.name}」到根目录`,
          onSelect: () => void pasteIntoProjectRoot(project, 'internal'),
        },
        {
          id: 'project-paste-system',
          label: '粘贴系统剪贴板文件到根目录',
          onSelect: () => void pasteIntoProjectRoot(project, 'system'),
        },
      ]
      : [
        {
          id: 'project-paste-system',
          label: '粘贴系统剪贴板文件到根目录',
          onSelect: () => void pasteIntoProjectRoot(project, 'system'),
        },
      ];
    const projectHidden = isProjectPrivate(project);
    const privacyMenuIcon = projectHidden ? (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M1.8 8s2.3-3.9 6.2-3.9S14.2 8 14.2 8s-2.3 3.9-6.2 3.9S1.8 8 1.8 8z" />
        <circle cx="8" cy="8" r="1.9" />
      </svg>
    ) : (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.2 8s2.2-3.7 5.8-3.7c1.1 0 2.1.35 2.95.88M13.8 8s-2.2 3.7-5.8 3.7c-1.1 0-2.1-.35-2.95-.88" />
        <path d="M6.6 6.6a2 2 0 0 0 2.8 2.8M2.4 2.4l11.2 11.2" />
      </svg>
    );
    const items: ContextMenuEntry[] = [
      {
        id: 'project-rename',
        label: '重命名项目',
        icon: <PencilIcon />,
        onSelect: () => openRenameProjectPrompt(project),
      },
      {
        id: 'project-privacy-toggle',
        label: projectHidden ? '隐私模式中保持可见' : '隐私模式中隐藏名称',
        icon: privacyMenuIcon,
        hint: projectHidden ? '当前隐藏' : '当前公开',
        onSelect: () => void toggleProjectPrivacyPublic(project),
      },
      { kind: 'sep' },
      { id: 'project-files', label: '查看文件', onSelect: () => openInspectorAt(project.id, 'files') },
      ...(projectGit ? [
        { id: 'project-changes', label: '查看 Git 变更', hint: projectGit.dirty > 0 ? `${projectGit.dirty}` : undefined, onSelect: () => openInspectorAt(project.id, 'changes') },
      ] : []),
      {
        id: 'project-new-task',
        label: '新建任务',
        hint: agentLabel(defaultAgentFor(data, project.id), data.cliTools),
        onSelect: () => void quickCreate(project.id, defaultAgentFor(data, project.id)),
      },
      { kind: 'sep' },
      {
        id: 'project-reveal',
        label: isMacClient() ? '在访达中打开' : '在文件资源管理器中打开',
        onSelect: () => void openProjectPath(project.path, 'reveal'),
      },
      {
        id: 'project-editor',
        label: '在外部编辑器中打开',
        onSelect: () => void openProjectPath(project.path, 'editor'),
      },
      { kind: 'sep' },
      {
        id: 'project-copy-path',
        label: '复制项目路径',
        onSelect: () => void copyText(project.path).then((ok) => setNotice(ok ? '已复制项目路径' : '复制路径失败')),
      },
      {
        id: 'project-send-path',
        label: '发送路径到当前终端',
        disabled: !canSendToTerminal,
        onSelect: () => sendPathToTerminal(project.path),
      },
      ...pasteItems,
      ...(data.cockpit && data.cockpit.groups.length > 0
        ? [
            { kind: 'sep' as const },
            {
              id: 'project-move-group',
              label: '移动到分类',
              submenu: {
                items: [
                  ...data.cockpit.groups.map((g): ContextMenuEntry => {
                    const isCur = data.cockpit?.projectLinks[project.id]?.groupId === g.id;
                    return {
                      id: `project-move-group-${g.id}`,
                      label: g.name,
                      hint: isCur ? '当前' : undefined,
                      disabled: isCur,
                      onSelect: () => void assignProjectToGroup(project.id, g.id),
                    };
                  }),
                  { kind: 'sep' as const },
                  {
                    id: 'project-move-group-new',
                    label: '+ 新建分类并移入...',
                    onSelect: () => openCreateGroupPrompt(project.id),
                  },
                ],
              },
            } as ContextMenuEntry,
          ]
        : [
            { kind: 'sep' as const },
            {
              id: 'project-create-group',
              label: '+ 新建分类并移入...',
              onSelect: () => openCreateGroupPrompt(project.id),
            } as ContextMenuEntry,
          ]),
      { kind: 'sep' },
      {
        id: 'project-remove',
        label: '从工作台移除项目',
        danger: true,
        onSelect: () => void removeProject(project),
      },
    ];
    setSidebarCtx({ x, y, items, projectId: project.id });
  };

  const openProjectMenu = (e: React.MouseEvent, project: Project) => {
    e.preventDefault();
    e.stopPropagation();
    openProjectMenuAt(e.clientX, e.clientY, project);
  };

  const openTaskMenuAt = (x: number, y: number, task: Task) => {
    const session = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
    const status = session?.status ?? 'exited';
    const allAgents = data.agents as AgentKind[];
    const deepAgents = allAgents.filter(isDeepAgent);
    // Prefer other agents first in the independent review submenu while keeping all delegatable agents available.
    const reviewAgents = [
      ...deepAgents.filter((a) => a !== task.agent),
      ...deepAgents.filter((a) => a === task.agent),
    ];
    const canReview = task.phase !== 'archived' && !task.delegation && !task.roomId && reviewAgents.length > 0;
    const canSwitch = task.phase !== 'archived' && allAgents.length > 0;
    const iconSvg = (d: string) => (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d={d} />
      </svg>
    );
    const reviewSubmenuItems: ContextMenuEntry[] = [
      ...reviewAgents.map((a): ContextMenuEntry => {
        const q = compactQuotaHint(a, data.quota, now, quotaMode, data.cliTools);
        return {
          id: `task-review-agent-${a}`,
          label: agentLabel(a, data.cliTools),
          icon: <AgentIcon agent={a} fallbackAgent={quotaVendorOf(a, data.cliTools)} />,
          hint: q?.text,
          hintTone: q?.tone,
          onSelect: () => {
            void reviewTask(task, a, '').catch((err) => setNotice(`发起审查失败：${(err as Error).message}`));
          },
        };
      }),
      { kind: 'sep' },
      {
        id: 'task-review-custom',
        label: '自定义审查范围与重点...',
        icon: iconSvg('M3 4.5h10M3 8h7M3 11.5h5'),
        onSelect: () => {
          setDialogTarget(task.id);
          setDialog('review');
        },
      },
    ];
    const items: ContextMenuEntry[] = [
      {
        id: 'task-rename',
        label: '重命名',
        icon: iconSvg('M11.3 2.7l2 2-7.8 7.8-2.5.5.5-2.5 7.8-7.8z'),
        onSelect: () => {
          setRenamePrompt({
            title: '重命名会话',
            label: '新名称',
            initialValue: task.title,
            submitLabel: '保存',
            onSubmit: async (nextTitle) => {
              if (nextTitle !== task.title) await renameTask(task, nextTitle);
              return null;
            },
          });
        },
      },
      {
        id: 'task-copy-session',
        label: '复制会话 ID',
        icon: iconSvg('M5.5 5.5h7v8h-7zM3.5 10.5h-1v-8h7v1'),
        hint: privacy.full ? undefined : (() => {
          const c = resolveCopyableSessionId(session, task.sessionId);
          return c ? (c.kind === 'native' ? shortSessionId(c.id) : 'Shoal') : undefined;
        })(),
        disabled: !resolveCopyableSessionId(session, task.sessionId),
        onSelect: () => {
          const c = resolveCopyableSessionId(session, task.sessionId);
          if (!c) return;
          void copyText(c.id).then((ok) => setNotice(formatSessionIdCopyNotice(c, ok, privacy.full)));
        },
      },
      ...(session?.id && session.nativeSessionId && session.nativeSessionId !== session.id ? [{
        id: 'task-copy-shoal-session',
        label: '复制 Shoal 内部 ID',
        icon: iconSvg('M5.5 5.5h7v8h-7zM3.5 10.5h-1v-8h7v1'),
        hint: privacy.full ? undefined : shortSessionId(session.id),
        onSelect: () => {
          void copyText(session.id).then((ok) =>
            setNotice(ok ? (privacy.full ? '已复制 Shoal 内部 ID' : `已复制 Shoal 内部 ID（${shortSessionId(session.id)}）`) : '复制 Shoal 内部 ID 失败'),
          );
        },
      } as ContextMenuEntry] : []),
      { kind: 'sep' },
      ...(canReview ? [{
        id: 'task-review',
        label: '发起审查',
        icon: iconSvg('M8 2.2l1.2 3.1 3.1 1.2-3.1 1.2L8 10.8 6.8 7.7 3.7 6.5l3.1-1.2L8 2.2zM12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z'),
        submenu: {
          header: {
            title: '选择独立审查 Agent',
            badge: '只读审查',
            subtitle: '独立只读评审，不修改代码，完成后自动回传',
          },
          items: reviewSubmenuItems,
        },
      } as ContextMenuEntry] : []),
      ...(canSwitch ? [{
        id: 'task-switch',
        label: '换 agent...',
        icon: iconSvg('M3.5 5.5h8.5m0 0L9.5 3m2.5 2.5L9.5 8M12.5 10.5H4m0 0L6.5 8M4 10.5L6.5 13'),
        onSelect: () => {
          setDialogTarget(task.id);
          setDialog('switch');
        },
      } as ContextMenuEntry] : []),
      { kind: 'sep' },
      ...(task.phase === 'archived'
        ? [
            {
              id: 'task-unarchive',
              label: '恢复任务',
              icon: iconSvg('M4 6.5H2.5V2.5M2.8 6.2A5.5 5.5 0 1 1 3 10'),
              onSelect: () => void setPhase(task, 'unarchive'),
            } as ContextMenuEntry,
            {
              id: 'task-delete',
              label: '永久删除任务',
              icon: iconSvg('M4 4l8 8M12 4l-8 8'),
              danger: true,
              onSelect: () => void removeTask(task),
            } as ContextMenuEntry,
          ]
        : [
            ...(status === 'exited' ? [{
              id: 'task-resume',
              label: '续接会话',
              icon: iconSvg('M5 3.5l7 4.5-7 4.5v-9z'),
              onSelect: () => void resumeTask(task),
            } as ContextMenuEntry] : []),
            {
              id: 'task-archive',
              label: '归档并关闭会话',
              icon: iconSvg('M4 4l8 8M12 4l-8 8'),
              danger: true,
              onSelect: () => void removeTask(task),
            } as ContextMenuEntry,
          ]),
    ];
    setSidebarCtx({ x, y, items, taskId: task.id });
  };

  const openTaskMenu = (e: React.MouseEvent, task: Task) => {
    e.preventDefault();
    e.stopPropagation();
    openTaskMenuAt(e.clientX, e.clientY, task);
  };

  const focusedTaskId = focusedSessionId ? sessionsById.get(focusedSessionId)?.taskId : undefined;
  const focusedTask = focusedTaskId ? tasksById.get(focusedTaskId) : undefined;
  const focusedProjectId = focusedTask?.projectId;
  const focusedAgent = focusedTask?.agent ?? focusedSession?.agent;
  const { runningSessionsCount, liveSessionsCount, liveSessionIds } = useMemo(() => {
    let running = 0;
    const liveIds = new Set<string>();
    for (const s of data.sessions) {
      if (s.status !== 'exited') {
        liveIds.add(s.id);
        if (s.status === 'working') running++;
      }
    }
    return { runningSessionsCount: running, liveSessionsCount: liveIds.size, liveSessionIds: liveIds };
  }, [data.sessions]);
  useEffect(() => {
    pruneDetachedTerminals(liveSessionIds);
  }, [panes, liveSessionIds]);

  const { latestResultCardByTaskId, latestHandoffCardByTaskId } = useMemo(() => {
    const resMap = new Map<string, Card>();
    const hoMap = new Map<string, Card>();
    for (const c of data.cards) {
      if (c.kind === 'result') resMap.set(c.taskId, c);
      else if (c.kind === 'handoff' && !c.meta?.checkpoint) hoMap.set(c.taskId, c);
    }
    return { latestResultCardByTaskId: resMap, latestHandoffCardByTaskId: hoMap };
  }, [data.cards]);

  const delegatesByParentId = useMemo(() => {
    const byParent = new Map<string, Task[]>();
    for (const t of data.tasks) {
      const pid = t.delegation?.parentTaskId;
      if (!pid) continue;
      const list = byParent.get(pid);
      if (list) list.push(t);
      else byParent.set(pid, [t]);
    }
    return byParent;
  }, [data.tasks]);

  const visibleIds = panes.slice(0, paneCount(layout));
  const sortedProjects = useMemo(() => sortProjects(data.projects, order, pinned), [data.projects, order, pinned]);
  // A closed delegated task stays listed under its main task while that task is listed, instead of in 已归档.
  const { projectEntries, archivedTasks, interruptedCount } = useMemo(() => {
    const listedIds = new Set<string>();
    for (const t of data.tasks) if (!t.roomId && t.phase !== 'archived') listedIds.add(t.id);
    const byProject = new Map<string, Task[]>();
    const archived: Task[] = [];
    let interrupted = 0;
    for (const t of data.tasks) {
      if (t.roomId) continue;
      const isClosedKid = t.phase === 'archived' && !!t.delegation && listedIds.has(t.delegation.parentTaskId);
      if (t.phase !== 'archived' || isClosedKid) {
        const list = byProject.get(t.projectId);
        if (list) list.push(t);
        else byProject.set(t.projectId, [t]);
      } else {
        archived.push(t);
      }
      if (t.phase !== 'archived' && t.sessionId) {
        const s = sessionsById.get(t.sessionId);
        if (s && s.status === 'exited' && s.interrupted === true && canResume(s)) interrupted++;
      }
    }
    const entries = sortedProjects.flatMap((project) => {
      const projectTasks = byProject.get(project.id) ?? [];
      if (filter === 'active' && activeFilterTasks(projectTasks, sessionsById).top.length === 0) return [];
      return [{ project, tasks: projectTasks }];
    });
    return { projectEntries: entries, archivedTasks: archived, interruptedCount: interrupted };
  }, [data.tasks, sortedProjects, filter, sessionsById]);
  // A delegated row opens beside its main task when that one is on screen, like the main pane's 委派 HUD does.
  const openChild = (sessionId: string, parentTaskId: string) => {
    const parentSession = tasksById.get(parentTaskId)?.sessionId;
    const at = parentSession ? visibleIds.indexOf(parentSession) : -1;
    if (at >= 0 && !visibleIds.includes(sessionId)) openBeside(sessionId, at);
    else showSession(sessionId);
  };
  const activeInspectProject = (pinnedInspectProjectId ? projectsById.get(pinnedInspectProjectId) : undefined)
    ?? (focusedProjectId ? projectsById.get(focusedProjectId) : undefined)
    ?? sortedProjects[0];
  // Moves one project next to another within the same pin band so visual drop indicators match persisted order.
  const reorderProject = (dragged: string, target: string, after: boolean) => {
    if (dragged === target) return;
    if (pinned.has(dragged) !== pinned.has(target)) return;
    const ids = sortedProjects.map((p) => p.id).filter((id) => id !== dragged);
    const i = ids.indexOf(target);
    if (i === -1 || !sortedProjects.some((p) => p.id === dragged)) return;
    ids.splice(after ? i + 1 : i, 0, dragged);
    setOrder(ids);
    safeStorageSet(ORDER_KEY, JSON.stringify(ids));
  };
  const forwardCard = dialog === 'forward' ? data.cards.find((c) => c.id === dialogTarget) : undefined;
  const forwardSource = forwardCard ? tasksById.get(forwardCard.taskId) : undefined;
  const toggleArchive = useCallback(() => setArchiveOpen((v) => !v), []);

  // Delegates are rebuilt each second (linger window depends on `now`); reuse the previous array while its items are
  // unchanged so the memoized StreamView does not re-render. The cache is written in a layout effect.
  const delegCacheRef = useRef<DelegateView[][]>([[], []]);
  const stableDelegates: DelegateView[][] = [0, 1].map((i) => {
    const id = panes[i];
    const session = id ? sessionsById.get(id) : undefined;
    const task = session ? tasksById.get(session.taskId) : undefined;
    const kids = task ? delegatesByParentId.get(task.id) : undefined;
    const next: DelegateView[] = kids?.length
      ? kids
          .filter((t) => t.phase !== 'archived' || now - (t.delegation!.settledAt ?? 0) < DELEGATION_LINGER_MS)
          .sort((a, b) => a.delegation!.createdAt - b.delegation!.createdAt)
          .map((t) => {
            const ses = t.sessionId ? sessionsById.get(t.sessionId) : undefined;
            return { task: t, session: ses, activity: ses ? data.activity?.[ses.id] : undefined, state: delegationState(t, ses)! };
          })
      : [];
    const prev = delegCacheRef.current[i] ?? [];
    return sameDelegates(prev, next) ? prev : next;
  });
  useLayoutEffect(() => {
    delegCacheRef.current = stableDelegates;
  });

  const hasQuotaCapsule = Object.values(data.quota).some((q) => q && q.windows.some((w) => w.resetsAt > now));
  const hasTelemetryCapsule = !!data.telemetry?.today && (
    data.telemetry.today.input + data.telemetry.today.output + data.telemetry.today.cacheRead + data.telemetry.today.cacheWrite > 0
  );
  const showTopCapsule = hasQuotaCapsule || hasTelemetryCapsule;

  return (
    <div
      className={`app ${privacy.on ? (privacy.full ? 'privacy privacy-full' : 'privacy privacy-projects') : ''} ${view === 'work' && sideCollapsed ? 'side-collapsed' : ''}`}
      style={{ '--side-w': `${sideW}rem` } as CSSProperties}
    >
      {!connected && <div className="banner" data-testid="conn-banner">连接断开，正在重连…</div>}
      {connected && notice && (
        <div className="banner" data-testid="notice" onClick={() => setNotice('')}>
          {privacy.full ? redactLocalPaths(redactSessionIdNotice(notice)) : privacy.on ? redactLocalPaths(notice) : notice}
        </div>
      )}
      {connected && !notice && interruptedCount > 0 && (
        <div className="banner resume-banner" data-testid="interrupted-banner">
          <span>上次服务停止前有 {interruptedCount} 个会话仍在运行</span>
          <button className="primary banner-btn" data-testid="resume-interrupted-btn" disabled={resumingAll} onClick={() => void resumeAllInterrupted()}>
            {resumingAll ? '正在续接…' : '一键全部续接'}
          </button>
          <button className="ghost banner-btn" data-testid="dismiss-interrupted-btn" disabled={resumingAll} onClick={() => void dismissInterrupted()}>
            忽略
          </button>
        </div>
      )}
      <header className="topbar">
        <div className="top-left">
          <span className="app-brand">
            <ShoalMark size={19} eye={needsYou.length > 0 ? 'signal' : 'void'} disconnected={!connected} interactive pulseKey={needsYou.length} />
            <span className="app-name">Shoal</span>
          </span>
          {view === 'work' && (
            <button
              type="button"
              className={`icon-btn top-side-toggle ${sideCollapsed ? 'on' : ''}`}
              data-testid="sidebar-toggle"
              aria-label={sideCollapsed ? '展开侧边栏' : '折叠侧边栏'}
              aria-expanded={!sideCollapsed}
              title={sideCollapsed ? '展开侧边栏' : '折叠侧边栏'}
              onClick={() => setSideCollapsed((v) => !v)}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <rect x="2" y="2.5" width="12" height="11" rx="1.6" />
                <path d="M5.75 2.5v11" />
              </svg>
            </button>
          )}
          <span className="view-tabs" role="tablist" aria-label="视图">
            <button role="tab" aria-selected={view === 'work'} className={`view-tab ${view === 'work' ? 'on' : ''}`} data-testid="tab-work" onClick={() => switchView('work')}>
              工作台
            </button>
            {showJarvisTab && (
              <button
                role="tab"
                aria-selected={view === 'cockpit'}
                className={`view-tab ${view === 'cockpit' ? 'on' : ''}`}
                data-testid="tab-cockpit"
                title={localPlugins.length > 0 ? `今日决策 · ${localPlugins.map((p) => p.name).join(' · ')}` : undefined}
                onClick={() => switchView('cockpit')}
              >
                {data.cockpit?.assistantName || '贾维斯'}
                {(() => {
                  const c = data.cockpit;
                  const badge =
                    (c?.pendingApprovals.length ?? 0) +
                    (c?.schedules.filter((s) => s.missed && !s.missed.dismissed).length ?? 0) +
                    (c?.runs.filter((r) => r.status === 'unknown_outcome' || r.status === 'stalled').length ?? 0) +
                    (c?.jarvis?.decisions.filter((d) => d.source !== 'fuxi').length ?? 0);
                  return badge > 0 ? <span className="tab-live-dot">{badge}</span> : null;
                })()}
              </button>
            )}
            <button role="tab" aria-selected={view === 'rooms'} className={`view-tab ${view === 'rooms' ? 'on' : ''}`} data-testid="tab-rooms" onClick={() => switchView('rooms')}>
              群聊大厅
              {(() => {
                const liveRooms = (data.rooms ?? []).reduce(
                  (acc, r) => acc + Object.values(r.members).filter((m) => m.status === 'working' || m.status === 'needs_you').length,
                  0,
                );
                return liveRooms > 0 ? <span className="tab-live-dot">{liveRooms}</span> : null;
              })()}
            </button>
            <button role="tab" aria-selected={view === 'stats'} className={`view-tab ${view === 'stats' ? 'on' : ''}`} data-testid="tab-stats" onClick={() => switchView('stats')}>
              用量与配额
            </button>
            <button role="tab" aria-selected={view === 'settings'} className={`view-tab ${view === 'settings' ? 'on' : ''}`} data-testid="tab-settings" onClick={() => switchView('settings')}>
              设置
            </button>
          </span>
          <button
            className={`needs ${needsYou.length ? 'on' : ''}`}
            data-testid="needs-you"
            disabled={!needsYou.length}
            title="跳到等你最久的会话。Alt+` 在“需要你”和“待验收”里依次跳"
            onClick={jumpNeeds}
          >
            <span className="needs-dot" />需要你 <span data-testid="needs-you-count">{needsYou.length}</span>
          </button>
          <button
            className={`needs review ${reviewing.length ? 'on' : ''}`}
            data-testid="review-queue"
            disabled={!reviewing.length}
            title="跳到等你验收最久的任务。Alt+` 在“需要你”和“待验收”里依次跳"
            onClick={jumpReview}
          >
            <span className="needs-dot" />待验收 <span data-testid="review-count">{reviewing.length}</span>
          </button>
        </div>
        {showTopCapsule && (
          <div className="top-capsule" data-testid="top-capsule">
            <TopQuotaBar
              quota={data.quota}
              cliTools={data.cliTools}
              focusedAgent={focusedAgent}
              now={now}
              mode={quotaMode}
              open={quotaPopoverOpen}
              onToggle={() => {
                setBackdropPopoverOpen(false);
                setPrivacyPopoverOpen(false);
                setQuotaPopoverOpen((v) => !v);
              }}
            />
            {data.telemetry?.today && (
              <TelemetryPill
                counts={data.telemetry.today}
                tps={data.telemetry.today.tps}
                capsule
                summaryOnly
                label="今日用量统计（点击查看详情）"
                testId="top-telemetry"
                onClick={() => setView(view === 'stats' ? 'work' : 'stats')}
              />
            )}
          </div>
        )}
        <div className="top-right">
          {/* Stepper, not a slider: the slider's rem width changed under the cursor while dragging. */}
          <div className="zoom" title="界面缩放，每次 5%：Ctrl+滚轮、Ctrl+= / Ctrl+-（终端里的 Ctrl+- 留给 CLI），Ctrl+0 恢复 100%；也可以点 −/+" onWheel={(e) => e.deltaY && zoomBy(e.deltaY < 0 ? 1 : -1)}>
            <button className="ghost zoom-step" data-testid="zoom-out" aria-label="缩小" disabled={scale <= SCALE_MIN} onClick={() => zoomBy(-1)}>−</button>
            <button className="ghost zoom-val" data-testid="zoom-value" aria-label="恢复 100%" onClick={() => setScale(100)}>{scale}%</button>
            <button className="ghost zoom-step" data-testid="zoom-in" aria-label="放大" disabled={scale >= SCALE_MAX} onClick={() => zoomBy(1)}>+</button>
          </div>
          <button
            type="button"
            className="icon-btn top-theme-btn"
            data-testid="theme-toggle"
            aria-label={uiTheme === 'midnight' ? '切换到曜石黑主题' : '切换到午夜深空主题'}
            title={uiTheme === 'midnight' ? '当前：午夜深空（点击切换曜石黑）' : '当前：曜石黑（点击切换午夜深空）'}
            onClick={toggleUiTheme}
          >
            {uiTheme === 'midnight' ? (
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M12.5 9.8A4.8 4.8 0 0 1 6.2 3.5a5 5 0 1 0 6.3 6.3z" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="8" cy="8" r="3" />
                <path d="M8 2v1.4M8 12.6V14M2 8h1.4M12.6 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className={`icon-btn top-backdrop-btn ${backdropEffect !== 'none' ? 'is-active' : ''} ${backdropPopoverOpen ? 'on' : ''}`}
            data-testid="backdrop-toggle"
            aria-label={`背景氛围：${presetMetaOf(backdropEffect).label}`}
            aria-haspopup="dialog"
            aria-expanded={backdropPopoverOpen}
            title={`背景氛围：${presetMetaOf(backdropEffect).label}（点击快捷预览与切换）`}
            onClick={() => {
              setQuotaPopoverOpen(false);
              setPrivacyPopoverOpen(false);
              setBackdropPopoverOpen((v) => !v);
            }}
          >
            <BackdropIcon effect={backdropEffect} />
          </button>
          <span className={`privacy-split ${privacy.on ? 'on' : ''} ${privacy.full ? 'is-full' : ''}`}>
            <button
              type="button"
              className={`ghost privacy-btn ${privacy.on ? 'on' : ''}`}
              data-testid="privacy-toggle"
              aria-pressed={privacy.on}
              title={privacy.mode === 'full'
                ? '隐私模式（全面打码）：模糊所有项目、标题、路径与对话；点击开关，右键或点右侧箭头调整'
                : '隐私模式（仅项目名与路径）：遮挡受保护项目名称和路径；点击开关，右键或点右侧箭头调整'}
              onClick={() => setPrivacy(!privacy.on)}
              onContextMenu={(e) => {
                e.preventDefault();
                setQuotaPopoverOpen(false);
                setBackdropPopoverOpen(false);
                setPrivacyPopoverOpen((v) => !v);
              }}
            >
              {privacy.full ? '隐私·全' : '隐私'}
            </button>
            <button
              type="button"
              className={`ghost privacy-menu-btn ${privacyPopoverOpen ? 'on' : ''}`}
              data-testid="privacy-menu-btn"
              aria-label="隐私模式设置"
              aria-haspopup="dialog"
              aria-expanded={privacyPopoverOpen}
              title="选择隐私档位与受保护项目"
              onClick={() => {
                setQuotaPopoverOpen(false);
                setBackdropPopoverOpen(false);
                setPrivacyPopoverOpen((v) => !v);
              }}
            >
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
            </button>
          </span>
          <span className="seg" role="radiogroup" aria-label="布局">
            {([
              [1, '单屏', '单屏'],
              [2, '双屏', '双屏：左右两屏，点屏幕或 Alt+1 / Alt+2 切换左右屏'],
              ['inspect', '面板', '右侧检视面板（Alt+E）：会话上下文、实时配额、Git 变更与文件编辑'],
            ] as const).map(([m, label, tip]) => (
              <button
                key={String(m)}
                role="radio"
                aria-checked={layout === m}
                className={`ghost seg-btn ${layout === m ? 'on' : ''}`}
                data-testid={`layout-${m}`}
                disabled={view !== 'work'}
                title={tip}
                onClick={() => layout !== m && switchLayout(m)}
              >
                <span className={`layout-icon l${m}`} />{label}
              </button>
            ))}
          </span>
        </div>
      </header>
      {quotaPopoverOpen && (
        <QuotaPopover
          quota={data.quota}
          agents={data.agents as AgentKind[]}
          cliTools={data.cliTools}
          currentAgent={focusedAgent}
          now={now}
          mode={quotaMode}
          refreshing={refreshingQuota}
          onModeChange={setQuotaMode}
          onRefresh={() => void refreshQuota()}
          onSwitchAgent={focusedTask ? () => {
            setDialogTarget(focusedTask.id);
            setDialog('switch');
          } : undefined}
          onOpenStats={() => setView('stats')}
          onClose={() => setQuotaPopoverOpen(false)}
        />
      )}
      {backdropPopoverOpen && (
        <BackdropPopover
          onOpenSettings={() => openSettingsAt('appearance')}
          onClose={() => setBackdropPopoverOpen(false)}
        />
      )}
      {privacyPopoverOpen && (
        <PrivacyPopover
          projects={sortedProjects}
          onToggleProjectPublic={(project) => void toggleProjectPrivacyPublic(project)}
          onSetAllProjectsPublic={(nextPublic) => void setAllProjectsPrivacyPublic(nextPublic)}
          onClose={() => setPrivacyPopoverOpen(false)}
        />
      )}
      <aside className="sidebar" hidden={view !== 'work' || sideCollapsed}>
        <div
          className="side-resizer"
          data-testid="side-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-valuenow={sideW}
          title="拖动调整侧边栏宽度，双击恢复默认"
          onDoubleClick={() => setSideW(SIDE_DEFAULT)}
          onPointerDown={(e) => {
            e.preventDefault();
            const el = e.currentTarget;
            el.setPointerCapture(e.pointerId);
            const left = el.parentElement!.getBoundingClientRect().left;
            const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
            const move = (ev: PointerEvent) => setSideW(clampSide((ev.clientX - left) / remPx));
            const up = () => {
              el.removeEventListener('pointermove', move);
              el.removeEventListener('pointerup', up);
              el.removeEventListener('pointercancel', up);
            };
            el.addEventListener('pointermove', move);
            el.addEventListener('pointerup', up);
            el.addEventListener('pointercancel', up);
          }}
        />
        <div className="side-head">
          <div className="side-head-row side-head-primary">
            <button
              type="button"
              className="side-search-trigger"
              data-testid="search-btn"
              aria-label="搜索任务"
              title="搜索任务（Alt+K）"
              onClick={() => setDialog('search')}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25" /><path d="M10.25 10.25L13.5 13.5" /></svg>
              <span>搜索…</span>
              <kbd>Alt+K</kbd>
            </button>
            <button
              type="button"
              className="icon-btn side-new-proj-btn"
              data-testid="new-project-btn"
              aria-label="添加项目"
              title="添加项目目录"
              onClick={() => setDialog('project')}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2 4.5a1 1 0 0 1 1-1h3l1.3 1.3H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />
                <path d="M8 7v3.6M6.2 8.8h3.6" />
              </svg>
            </button>
            <button
              type="button"
              className="side-new-task-btn"
              data-testid="new-task-btn"
              title={data.agents.length ? '新建任务（Alt+N：在当前项目用上次的 agent 直接新建）' : '请先在「设置 → CLI 工具与权限」启用至少一个 CLI'}
              disabled={!data.projects.length || !data.agents.length}
              onClick={() => setDialog('task')}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>
              <span>任务</span>
            </button>
          </div>
          <div className="side-head-row side-head-meta">
            <span className="seg side-filter" role="radiogroup" aria-label="任务筛选">
              {([['active', '活跃'], ['all', '全部']] as const).map(([k, label]) => (
                <button
                  key={k}
                  role="radio"
                  aria-checked={filter === k}
                  className={`ghost seg-btn ${filter === k ? 'on' : ''}`}
                  data-testid={`filter-${k}`}
                  title={k === 'active' ? '只显示正在活动和未验收的任务，隐藏已通过、已退出、已归档与空项目' : '每个项目默认保留最近 2 个已退出任务，其余局部收起'}
                  onClick={() => changeFilter(k)}
                >{label}</button>
              ))}
            </span>
            {sortedProjects.length > 0 && (
              <div className="side-summary" data-testid="side-summary">
                <span className="side-summary-counts" title={`${sortedProjects.length} 个项目，${liveSessionsCount} 个活跃会话`}>
                  {sortedProjects.length} 项目 · {liveSessionsCount} 活跃
                </span>
                <span className="side-summary-tools">
                  {data.cockpit?.hasProjectGroups && (
                    <button
                      type="button"
                      className={`icon-btn side-meta-icon ${groupByTrack ? 'on' : ''}`}
                      data-testid="sidebar-group-toggle"
                      aria-label={groupByTrack ? '切换为平铺视图' : '切换为按分类分组'}
                      title={groupByTrack ? '切换为平铺列表' : '按分类分组显示'}
                      onClick={() => setGroupByTrack((v) => !v)}
                    >
                      {groupByTrack ? (
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M2.5 4.2h4l1.2 1.2h5.8v6.4H2.5z" />
                        </svg>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn side-meta-icon"
                    data-testid="sidebar-add-group"
                    aria-label="新建项目分类"
                    title="新建项目分类"
                    onClick={() => openCreateGroupPrompt()}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M2.5 3.5h5v4h-5zM9.5 3.5h4v4h-4zM2.5 9.5h5v3.5h-5zM11.5 9.5v4M9.5 11.5h4" />
                    </svg>
                  </button>
                </span>
              </div>
            )}
          </div>
        </div>
        <div className="side-list">
          {!data.projects.length && (
            <div className="side-empty">
              还没有项目。<button className="link" onClick={() => setDialog('project')}>选一个目录</button>开始。
            </div>
          )}
          {data.projects.length > 0 && filter === 'active' && projectEntries.length === 0 && (
            <div className="side-empty" data-testid="side-active-empty">
              当前没有进行中或未验收的任务。<button className="link" data-testid="side-show-all" onClick={() => changeFilter('all')}>查看全部</button>
            </div>
          )}
          {(() => {
            const isGroupedMode = Boolean(data.cockpit?.hasProjectGroups && groupByTrack);
            const renderProjectRow = ({ project, tasks: projectTasks }: (typeof projectEntries)[number], groupId?: string) => (
              <ProjectGroup
                key={project.id}
                project={project}
                tasks={projectTasks}
                sessionsById={sessionsById}
                activityById={data.activity ?? {}}
                contextById={data.context ?? {}}
                visibleIds={visibleIds}
                focusedId={focusedSessionId}
                now={now}
                filter={filter}
                historyExpanded={expandedHistory.has(project.id)}
                onToggleHistory={() => toggleProjectHistory(project.id)}
                onArchiveStopped={() => void archiveStopped(project)}
                collapsed={collapsed.has(project.id)}
                pinned={pinned.has(project.id)}
                groupedMode={isGroupedMode}
                onTogglePin={() => togglePinProject(project.id)}
                agents={data.agents as AgentKind[]}
                cliTools={data.cliTools}
                defaultAgent={defaultAgentFor(data, project.id)}
                git={data.git[project.id] ?? null}
                onInspectChanges={() => openInspectorAt(project.id, 'changes')}
                onInspectFiles={() => openInspectorAt(project.id, (data.git[project.id]?.dirty ?? 0) > 0 ? 'changes' : 'files')}
                ctxActive={sidebarCtx?.projectId === project.id}
                activeTaskCtxId={sidebarCtx?.taskId}
                onContextMenu={(e) => openProjectMenu(e, project)}
                onOpenContextMenuAt={(x, y) => openProjectMenuAt(x, y, project)}
                onTaskContextMenu={openTaskMenu}
                onOpenTaskContextMenuAt={openTaskMenuAt}
                onToggle={() => toggleProject(project.id)}
                onReorder={(dragged, target, after) => {
                  if (isGroupedMode && groupId && groupId !== '__rest__') {
                    void assignProjectToGroup(
                      dragged,
                      groupId,
                      after ? { afterProjectId: target } : { beforeProjectId: target },
                    );
                  } else {
                    reorderProject(dragged, target, after);
                  }
                }}
                onQuick={(agent) => void quickCreate(project.id, agent)}
                onOpen={(id) => showSession(id)}
                onOpenChild={openChild}
                onRemove={removeTask}
                onRenameProject={() => openRenameProjectPrompt(project)}
                onRemoveProject={() => void removeProject(project)}
                onRename={renameTask}
                onResume={(task) => void resumeTask(task)}
                onNotice={setNotice}
              />
            );

            if (!isGroupedMode || !data.cockpit) {
              return projectEntries.map((entry) => renderProjectRow(entry));
            }

            const entryByProjectId = new Map(projectEntries.map((e) => [e.project.id, e]));
            const used = new Set<string>();
            const sections: Array<{ id: string; name: string; entries: typeof projectEntries }> = [];
            for (const grp of data.cockpit.groups) {
              const items: typeof projectEntries = [];
              for (const pid of grp.projectIds) {
                const hit = entryByProjectId.get(pid);
                if (hit) {
                  items.push(hit);
                  used.add(pid);
                }
              }
              if (items.length > 0 || filter === 'all') {
                sections.push({ id: grp.id, name: grp.name, entries: items });
              }
            }
            const rest = projectEntries.filter((e) => !used.has(e.project.id));
            if (rest.length > 0) sections.push({ id: '__rest__', name: '其他项目', entries: rest });

            const canDeleteGroup = data.cockpit.groups.length > 1;
            return sections.map((sec) => {
              const isFolded = collapsedTracks.has(sec.id);
              const isRealGroup = sec.id !== '__rest__';
              const isDropOver = trackDropTarget === sec.id;
              return (
                <div
                  key={sec.id}
                  className={`side-track-section ${isDropOver ? 'is-drop-target' : ''}`}
                  data-testid={`side-track-${sec.id}`}
                >
                  <div
                    className={`side-track-head ${isDropOver ? 'is-drop-target' : ''}`}
                    draggable={isRealGroup}
                    onDragStart={(e) => {
                      if (!isRealGroup) return;
                      e.dataTransfer.setData(TRACK_DRAG_TYPE, sec.id);
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragOver={(e) => {
                      if (!isRealGroup) return;
                      const types = e.dataTransfer.types;
                      if (!types.includes(PROJECT_DRAG_ANY) && !types.includes(TRACK_DRAG_TYPE)) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      setTrackDropTarget(sec.id);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setTrackDropTarget((cur) => (cur === sec.id ? null : cur));
                      }
                    }}
                    onDrop={(e) => {
                      if (!isRealGroup) return;
                      setTrackDropTarget(null);
                      const draggedProj = e.dataTransfer.getData(PROJECT_DRAG_ANY);
                      if (draggedProj) {
                        e.preventDefault();
                        void assignProjectToGroup(draggedProj, sec.id);
                        return;
                      }
                      const draggedTrack = e.dataTransfer.getData(TRACK_DRAG_TYPE);
                      if (draggedTrack && draggedTrack !== sec.id && data.cockpit) {
                        e.preventDefault();
                        const ids = data.cockpit.groups.map((g) => g.id).filter((id) => id !== draggedTrack);
                        const at = ids.indexOf(sec.id);
                        if (at >= 0) {
                          ids.splice(at, 0, draggedTrack);
                          void reorderProjectGroups(ids);
                        }
                      }
                    }}
                  >
                    <button
                      type="button"
                      className="side-track-toggle"
                      onClick={() =>
                        setCollapsedTracks((prev) => {
                          const next = new Set(prev);
                          if (next.has(sec.id)) next.delete(sec.id);
                          else next.add(sec.id);
                          return next;
                        })
                      }
                    >
                      <span className="side-track-arrow">{isFolded ? '▸' : '▾'}</span>
                      <span className="side-track-name">{sec.name}</span>
                      <span className="side-track-count">{sec.entries.length}</span>
                    </button>
                    {isRealGroup && (
                      <span className="side-track-tools">
                        <button
                          type="button"
                          className="side-track-act"
                          title="重命名分类"
                          aria-label={`重命名分类：${sec.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamePrompt({
                              title: '重命名分类',
                              label: '新名称',
                              initialValue: sec.name,
                              submitLabel: '保存',
                              onSubmit: async (nextName) => {
                                const trimmed = nextName.trim();
                                if (!trimmed) return '分类名称不能为空';
                                if (trimmed !== sec.name) await renameProjectGroup(sec.id, trimmed);
                                return null;
                              },
                            });
                          }}
                        >
                          ✎
                        </button>
                        {canDeleteGroup && (
                          <button
                            type="button"
                            className="side-track-act is-danger"
                            title="删除分类"
                            aria-label={`删除分类：${sec.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteProjectGroup(sec.id, sec.name);
                            }}
                          >
                            ×
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                  {!isFolded && sec.entries.map((entry) => renderProjectRow(entry, sec.id))}
                </div>
              );
            });
          })()}
          {filter === 'all' && (
            <ArchiveSection
              projects={sortedProjects}
              tasks={archivedTasks}
              sessionsById={sessionsById}
              visibleIds={visibleIds}
              focusedId={focusedSessionId}
              now={now}
              open={archiveOpen}
              activeTaskCtxId={sidebarCtx?.taskId}
              onToggle={toggleArchive}
              onOpen={(id) => showSession(id)}
              onRemove={removeTask}
              onRename={renameTask}
              onUnarchive={(task) => void setPhase(task, 'unarchive')}
              onTaskContextMenu={openTaskMenu}
              onOpenTaskContextMenuAt={openTaskMenuAt}
              onNotice={setNotice}
            />
          )}
        </div>
        <div className="side-dock" data-testid="side-dock">
          <button
            type="button"
            className="icon-btn"
            title="设置"
            aria-label="打开设置"
            onClick={() => setView('settings')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="2.2" />
              <path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.95.95M11.15 11.15l.95.95M12.1 3.9l-.95.95M4.85 11.15l-.95.95" />
            </svg>
          </button>
          <button
            type="button"
            className="icon-btn"
            title="用量与配额"
            aria-label="打开用量与配额"
            onClick={() => setView('stats')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 13V8.5M8 13V4M12.5 13V6.5" />
            </svg>
          </button>
          <button
            type="button"
            className={`icon-btn ${quotaPopoverOpen ? 'on' : ''}`}
            title="查看实时订阅配额"
            aria-label="查看实时订阅配额"
            onClick={() => setQuotaPopoverOpen((v) => !v)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 11a5.5 5.5 0 1 1 11 0M8 11l2.4-3.2" />
            </svg>
          </button>
          <span className="side-dock-status" title={connected ? '服务已连接' : '连接已断开'}>
            <span className={`side-dock-dot ${connected ? 'on' : 'off'}`} />
            {runningSessionsCount > 0 ? `${runningSessionsCount} 运行中` : connected ? '已就绪' : '重连中'}
          </span>
          <button
            type="button"
            className={`icon-btn ${refreshingQuota ? 'is-spin' : ''}`}
            title="刷新配额与状态"
            aria-label="刷新配额与状态"
            disabled={refreshingQuota}
            onClick={() => void refreshQuota()}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.4-3.5M13 3v2.8h-2.8" /></svg>
          </button>
        </div>
      </aside>
      <main
        className={`main layout-${layout}`}
        style={layout === 'inspect' ? ({ '--inspect-w': `${inspectSplit}%` } as CSSProperties) : undefined}
        hidden={view !== 'work'}
      >
        {([0, 1] as const).slice(0, paneCount(layout)).map((i) => {
          const id = panes[i];
          const session = id ? sessionsById.get(id) : undefined;
          const task = session ? tasksById.get(session.taskId) : undefined;
          const project = task ? projectsById.get(task.projectId) : undefined;
          const card = task ? latestResultCardByTaskId.get(task.id) : undefined;
          const delegates = stableDelegates[i];
          const cbs = paneCallbacks[i];
          const parentTask = task?.delegation ? tasksById.get(task.delegation.parentTaskId) : undefined;
          return (
            <Pane
              key={i}
              index={i}
              visible={view === 'work'}
              sessionId={id}
              session={session}
              task={task}
              project={project}
              projects={data.projects}
              focused={layout === 2 && focusedPane === i}
              dual={layout === 2}
              now={now}
              connected={connected}
              viewMode={paneViewMode}
              onViewModeChange={setPaneViewMode}
              streamState={id ? streamStates[id] ?? null : null}
              onSendMessage={cbs.onSendMessage}
              onAnswerPrompt={cbs.onAnswerPrompt}
              context={id ? data.context?.[id] : undefined}
              onOpenOverview={project ? () => openInspectorAt(project.id, 'overview') : undefined}
              metrics={task ? data.telemetry?.byTask[task.id] : undefined}
              activity={id ? data.activity?.[id] : undefined}
              onInterrupt={id ? cbs.onInterrupt : undefined}
              onInspectFile={cbs.onInspectFile}
              onNotice={setNotice}
              onFsMutation={cbs.onFsMutation}
              onSetFsClipboard={setFsClipboard}
              onCheckDirtyGuard={cbs.onCheckDirtyGuard}
              onFocus={() => {
                if (layout === 2 && focusedPane !== i) setFocusedPane(i);
              }}
              onRename={(title) => task && renameTask(task, title)}
              onResume={(fresh) => task && void resumeTask(task, fresh)}
              card={card}
              onApprove={() => task && void setPhase(task, 'approve')}
              onFeedback={() => {
                if (!task) return;
                setDialogTarget(task.id);
                setDialog('feedback');
              }}
              onSwitch={() => {
                if (!task) return;
                setDialogTarget(task.id);
                setDialog('switch');
              }}
              onRelay={task && task.phase !== 'archived' ? () => void relayTask(task.id) : undefined}
              onOpenUsageDetail={task ? () => openUsageDetail(task.id) : undefined}
              onForward={() => {
                if (!card) return;
                setDialogTarget(card.id);
                setDialog('forward');
              }}
              handoff={task ? latestHandoffCardByTaskId.get(task.id) : undefined}
              onDropSession={layout === 2 ? (sid) => showSession(sid, i) : undefined}
              delegates={delegates}
              awaitingDeleg={task ? awaitingDelegation(task, delegatesByParentId.get(task.id) ?? EMPTY_TASKS, sessionsById) : null}
              onOpenDelegate={cbs.onOpenDelegate}
              parentTask={parentTask}
              onOpenParent={parentTask?.sessionId ? () => showSession(parentTask.sessionId!) : undefined}
              onOpenPath={(p) => void post('/api/open', { target: p }).catch((e: Error) => setNotice(`无法打开对话记录：${e.message}`))}
              cliTools={data.cliTools}
            />
          );
        })}
        {layout === 'inspect' && (
          <>
            <div
              className="inspect-resizer"
              data-testid="inspect-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-valuenow={inspectSplit}
              title="拖动调整变更/文件面板宽度，双击恢复对半"
              onDoubleClick={() => setInspectSplit(INSPECT_SPLIT_DEFAULT)}
              onPointerDown={(e) => {
                e.preventDefault();
                const el = e.currentTarget;
                el.setPointerCapture(e.pointerId);
                const mainRect = el.parentElement!.getBoundingClientRect();
                const move = (ev: PointerEvent) => {
                  const pct = ((mainRect.right - ev.clientX) / mainRect.width) * 100;
                  setInspectSplit(clampInspectSplit(pct));
                };
                const up = () => {
                  el.removeEventListener('pointermove', move);
                  el.removeEventListener('pointerup', up);
                  el.removeEventListener('pointercancel', up);
                };
                el.addEventListener('pointermove', move);
                el.addEventListener('pointerup', up);
                el.addEventListener('pointercancel', up);
              }}
            />
            <Inspector
              project={activeInspectProject}
              projects={sortedProjects}
              git={activeInspectProject ? (data.git[activeInspectProject.id] ?? null) : null}
              watchRev={inspectWatchRev}
              openRequest={inspectReq}
              fsClipboard={fsClipboard}
              onSetFsClipboard={setFsClipboard}
              fsMutation={fsMutation}
              dirtyGuardRef={inspectorDirtyGuardRef}
              navDirtyGuardRef={inspectorNavGuardRef}
              canSendToTerminal={canSendToTerminal}
              onSendPathToTerminal={sendPathToTerminal}
              onSelectProject={(pid) => setPinnedInspectProjectId(pid)}
              onClose={() => switchLayout(1)}
              onNotice={setNotice}
              focusedTask={focusedTask}
              focusedSession={focusedSession}
              focusedContext={focusedSessionId ? data.context?.[focusedSessionId] : undefined}
              focusedMetrics={focusedTaskId ? data.telemetry?.byTask[focusedTaskId] : undefined}
              allQuota={data.quota}
              agents={data.agents as AgentKind[]}
              cliTools={data.cliTools}
              now={now}
              quotaMode={quotaMode}
              refreshingQuota={refreshingQuota}
              onRefreshQuota={() => void refreshQuota()}
              onCompact={focusedSessionId ? () => sendCompactToSession(focusedSessionId) : undefined}
              onRelay={focusedTask && focusedTask.phase !== 'archived' ? () => void relayTask(focusedTask.id) : undefined}
              onSwitchAgent={focusedTask ? () => {
                setDialogTarget(focusedTask.id);
                setDialog('switch');
              } : undefined}
              onOpenStats={() => setView('stats')}
            />
          </>
        )}
      </main>
      <MemoCockpitView
        visible={view === 'cockpit'}
        cockpit={data.cockpit}
        plugins={localPlugins}
        projects={sortedProjects}
        tasks={data.tasks}
        sessions={data.sessions}
        cards={data.cards}
        activity={data.activity ?? {}}
        agents={data.agents}
        git={data.git}
        now={now}
        onOpenSession={(sid) => {
          switchView('work');
          showSession(sid);
        }}
        onOpenProject={(pid) => {
          switchView('work');
          setCollapsed((prev) => {
            if (!prev.has(pid)) return prev;
            const next = new Set(prev);
            next.delete(pid);
            return next;
          });
          const firstTask = data.tasks.find((t) => !t.roomId && t.projectId === pid && t.phase !== 'archived' && t.sessionId);
          if (firstTask?.sessionId) showSession(firstTask.sessionId);
        }}
        onApproveTask={async (taskId) => {
          const target = tasksById.get(taskId);
          if (!target) {
            setNotice('未找到该待验收任务');
            return;
          }
          const ok = await setPhase(target, 'approve');
          if (ok) setNotice(`已通过验收：${target.title}`);
        }}
        onQuickCreateTask={async (projectId, agent, prompt) => {
          const res = await fetch('/api/tasks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ projectId, agent, prompt }),
          });
          const json = (await res.json().catch(() => ({}))) as { task?: Task; session?: SessionInfo; error?: string };
          if (!res.ok || !json.task || !json.session) {
            setNotice(json.error || '拉起任务失败');
            return;
          }
          setData((d) => ({
            ...d,
            tasks: upsert(d.tasks, json.task!),
            sessions: upsert(d.sessions, json.session!),
          }));
          setNotice(`已发车：${json.task.title}`);
          switchView('work');
          showSession(json.session.id);
        }}
        onAddProjectFromRegistry={async (name, dirPath) => {
          const res = await fetch('/api/projects', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name, path: dirPath }),
          });
          const json = (await res.json().catch(() => ({}))) as Project & { error?: string };
          if (!res.ok) {
            setNotice(json.error || '加入工作台失败');
            return;
          }
          setData((d) => ({ ...d, projects: upsert(d.projects, json) }));
          setNotice(`已加入工作台：${json.name}`);
        }}
        onCockpitUpdated={(cockpit) => setData((d) => ({ ...d, cockpit }))}
        onNotice={setNotice}
      />
      <MemoRoomHall
        visible={view === 'rooms'}
        projects={sortedProjects}
        roles={data.roles ?? []}
        rooms={data.rooms ?? []}
        sessions={data.sessions}
        agents={data.agents as AgentKind[]}
        cliTools={data.cliTools}
        quota={data.quota}
        contextById={data.context ?? {}}
        activityById={data.activity ?? {}}
        streamStates={streamStates}
        roomEventTick={roomEventTick}
        liveRoomMessages={liveRoomMessages}
        liveRoomCheckpoints={liveRoomCheckpoints}
        privacy={privacy.on}
        now={now}
        onRolesChanged={(roles: BotRole[]) => setData((d) => ({ ...d, roles }))}
        onOpenSession={showSession}
        onOpenUsageDetail={openUsageDetail}
        onNotice={setNotice}
      />
      <MemoStatsView
        visible={view === 'stats'}
        projects={sortedProjects}
        quota={data.quota}
        agents={data.agents as AgentKind[]}
        cliTools={data.cliTools}
        now={now}
        quotaMode={quotaMode}
        refreshingQuota={refreshingQuota}
        focusTask={statsFocusTask}
        onQuotaModeChange={setQuotaMode}
        onRefreshQuota={() => void refreshQuota()}
        onOpenSession={showSession}
        onRelayTask={relayTask}
        onNotice={setNotice}
      />
      <MemoSettingsView
        visible={view === 'settings'}
        settings={data.settings}
        cliTools={data.cliTools}
        cockpitConfigured={Boolean(data.cockpit?.configured)}
        focusSection={settingsFocusSec}
        onClisUpdated={(agents, cliTools) => setData((d) => ({ ...d, agents, cliTools }))}
      />
      {dialog === 'project' && (
        <ProjectDialog
          agents={data.agents as AgentKind[]}
          cliTools={data.cliTools}
          defaultAgent={focusedProjectId ? defaultAgentFor(data, focusedProjectId) : (data.agents[0] as AgentKind | undefined)}
          onClose={() => setDialog(null)}
          onCreated={(p: Project, launchAgent?: AgentKind) => {
            setData((d) => ({ ...d, projects: upsert(d.projects, p) }));
            setDialog(null);
            if (launchAgent) {
              void quickCreate(p.id, launchAgent);
            } else if (filter === 'active') {
              setNotice(`已添加项目「${p.name}」，新建任务后将出现在「活跃」列表`);
            }
          }}
        />
      )}
      {dialog === 'task' && (
        <TaskDialog
          projects={sortedProjects}
          agents={data.agents as AgentKind[]}
          cliTools={data.cliTools}
          defaultProjectId={focusedProjectId ?? data.projects[0]?.id ?? ''}
          defaultAgent={(pid) => defaultAgentFor(data, pid)}
          defaultAgyModel={data.settings.agyModel ?? ''}
          size={sizeOf(focusedSessionId) ?? { cols: 120, rows: 36 }}
          onClose={() => setDialog(null)}
          onCreated={(r) => {
            setDialog(null);
            addCreated(r);
          }}
        />
      )}
      {dialog === 'search' && (
        <TaskSearch
          tasks={data.tasks}
          projects={sortedProjects}
          sessionsById={sessionsById}
          cards={data.cards}
          activityById={data.activity}
          cliTools={data.cliTools}
          onPick={(t) => void openFound(t)}
          onNotify={setNotice}
          onClose={() => {
            setDialog(null);
            setFocusTick((n) => n + 1);
          }}
        />
      )}
      {dialog === 'switch' && tasksById.get(dialogTarget) && (
        <SwitchDialog
          task={tasksById.get(dialogTarget)!}
          agents={data.agents as AgentKind[]}
          cliTools={data.cliTools}
          quota={data.quota}
          now={now}
          quotaMode={quotaMode}
          onClose={() => setDialog(null)}
          onSwitch={(agent, note) => switchAgent(tasksById.get(dialogTarget)!, agent, note)}
        />
      )}
      {dialog === 'review' && tasksById.get(dialogTarget) && (
        <ReviewDialog
          task={tasksById.get(dialogTarget)!}
          agents={(data.agents as AgentKind[]).filter(isDeepAgent)}
          cliTools={data.cliTools}
          quota={data.quota}
          now={now}
          quotaMode={quotaMode}
          onClose={() => setDialog(null)}
          onReview={(agent, note) => reviewTask(tasksById.get(dialogTarget)!, agent, note)}
        />
      )}
      {dialog === 'forward' && forwardCard && forwardSource && (
        <ForwardDialog
          source={forwardSource}
          card={forwardCard}
          sourceAgent={sessionsById.get(forwardCard.sessionId)?.agent ?? forwardSource.agent}
          projects={data.projects}
          tasks={data.tasks}
          agents={data.agents as AgentKind[]}
          cliTools={data.cliTools}
          onClose={() => setDialog(null)}
          onForward={(to, note, replyBack) => forward(forwardCard, to, note, replyBack)}
        />
      )}
      {dialog === 'feedback' && tasksById.get(dialogTarget) && (
        <FeedbackDialog
          task={tasksById.get(dialogTarget)!}
          onClose={() => {
            setDialog(null);
            setFocusTick((n) => n + 1);
          }}
          onFeedback={(text) => sendFeedback(tasksById.get(dialogTarget)!, text, 'new')}
        />
      )}
      <ContextMenu state={sidebarCtx} onClose={() => setSidebarCtx(null)} />
      <NamePromptDialog config={renamePrompt} onClose={() => setRenamePrompt(null)} />
      <AmbientBackdrop />
    </div>
  );
}

// Long branch names keep their head and tail: feature prefixes and ticket suffixes are the parts that tell them apart.
const middleCut = (s: string, max = 22) => {
  const cps = [...s];
  return cps.length > max ? cps.slice(0, 10).join('') + '…' + cps.slice(-10).join('') : s;
};

function BranchChip({ git, onInspect }: { git: GitInfo; onInspect?: () => void }) {
  const branch = middleCut(git.branch);
  const short = [...branch].length <= 5;
  const title = git.detached
    ? `游离 HEAD ${git.branch}${git.dirty ? `，${git.dirty} 个文件有未提交的改动` : ''}`
    : `分支 ${git.branch}${git.dirty ? `，${git.dirty} 个文件有未提交的改动` : ''}`;
  return (
    <button
      type="button"
      className={`group-branch${short ? ' short-branch' : ''}`}
      data-testid="project-branch"
      data-dirty={git.dirty > 0 ? 'true' : undefined}
      title={title}
      onClick={onInspect}
    >
      <svg className="branch-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="5" cy="3.8" r="1.5" />
        <circle cx="5" cy="12.2" r="1.5" />
        <circle cx="11.2" cy="6.2" r="1.5" />
        <path d="M5 5.3v5.4M5 10.7c0-2.5 6.2-1.8 6.2-3" />
      </svg>
      <span className="branch-name">{branch}</span>
      {git.dirty > 0 && (
        <span className="branch-dirty" data-testid="project-dirty">
          <span className="branch-sep">· </span>
          {git.dirty}
        </span>
      )}
    </button>
  );
}

function ProjectGroup({ project, tasks, sessionsById, activityById, contextById, visibleIds, focusedId, now, filter, historyExpanded, onToggleHistory, onArchiveStopped, collapsed, pinned, groupedMode, onTogglePin, agents, cliTools, defaultAgent, git, onInspectChanges, onInspectFiles, ctxActive, activeTaskCtxId, onContextMenu, onOpenContextMenuAt, onTaskContextMenu, onOpenTaskContextMenuAt, onToggle, onReorder, onQuick, onOpen, onOpenChild, onRemove, onRenameProject, onRemoveProject, onRename, onResume, onNotice }: {
  project: Project;
  tasks: Task[];
  sessionsById: Map<string, SessionInfo>;
  activityById: Record<string, SessionActivity>;
  contextById: Record<string, SessionContext>;
  visibleIds: (string | null)[];
  focusedId: string | null; // session in the focused pane
  now: number;
  filter: SideFilter;
  historyExpanded: boolean;
  onToggleHistory(): void;
  onArchiveStopped(): void;
  collapsed: boolean;
  pinned: boolean;
  groupedMode?: boolean;
  onTogglePin(): void;
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  defaultAgent: AgentKind;
  git: GitInfo | null;
  onInspectChanges(): void;
  onInspectFiles(): void;
  ctxActive?: boolean;
  activeTaskCtxId?: string;
  onContextMenu(e: React.MouseEvent): void;
  onOpenContextMenuAt(x: number, y: number): void;
  onTaskContextMenu(e: React.MouseEvent, task: Task): void;
  onOpenTaskContextMenuAt(x: number, y: number, task: Task): void;
  onToggle(): void;
  onReorder(dragged: string, target: string, after: boolean): void;
  onQuick(agent: AgentKind): void;
  onOpen(sessionId: string): void;
  onOpenChild(sessionId: string, parentTaskId: string): void; // a delegated task's row: open it beside its main task
  onRemove(task: Task): void;
  onRenameProject(): void;
  onRemoveProject(): void;
  onRename(task: Task, title: string): void;
  onResume(task: Task): void;
  onNotice(message: string): void;
}) {
  const privacy = usePrivacyState();
  const maskProject = shouldMaskProject(privacy, project);
  const [dragging, setDragging] = useState(false);
  const [edge, setEdge] = useState<'before' | 'after' | null>(null); // insertion line while another project is dragged over
  const [menu, setMenu] = useState(false);
  const quickRef = useRef<HTMLDivElement>(null);
  const [expandedKids, setExpandedKids] = useState<ReadonlySet<string>>(() => new Set()); // main tasks listing every closed delegation
  const [collapsedTrees, setCollapsedTrees] = useState<ReadonlySet<string>>(() => new Set()); // main tasks whose active delegation subtree is folded
  const waiting = tasks.filter((t) => t.phase === 'active' && t.sessionId && sessionsById.get(t.sessionId)?.status === 'needs_you').length;
  const reviewing = tasks.filter((t) => isActionableReview(t, tasks, sessionsById, true)).length;
  const working = tasks.filter((t) => t.phase === 'active' && t.sessionId && sessionsById.get(t.sessionId)?.status === 'working').length;
  // Running tasks first, then approved (done, session still open), stopped last; most recently active first within each.
  // Status changes inside a live band (working / needs you / review) never move a row under the cursor.
  tasks = sortProjectTasks(tasks, sessionsById);
  // Delegated tasks sit under their main task: folding, the 已退出 count and ordering apply to the top-level rows only.
  // 活跃 shows only live active or unapproved review tasks (plus parents with open delegated kids) with no history footers;
  // 全部 keeps the latest 2 stopped tasks visible and locally folds older ones.
  const { top, childrenOf } = filter === 'active' ? activeFilterTasks(tasks, sessionsById) : nestDelegated(tasks);
  // Closed delegated tasks are listed too (folded under their main task in 全部); only open ones keep a main task from folding.
  const openKids = (t: Task) => (childrenOf.get(t.id) ?? []).some((k) => k.phase !== 'archived');
  const stopped = (t: Task) => taskBand(t, t.sessionId ? sessionsById.get(t.sessionId) : undefined) === 2 && t.phase !== 'review' && !openKids(t);
  const stoppedTasks = filter === 'active' ? [] : top.filter(stopped);
  const visibleLimit = RECENT_STOPPED_LIMIT;
  let seenStopped = 0;
  const shown = filter === 'active' || historyExpanded
    ? top
    : top.filter((t) => {
        if (!stopped(t)) return true;
        seenStopped++;
        return seenStopped <= visibleLimit;
      });
  const hidden = top.length - shown.length;
  const canCollapseBack = filter === 'all' && historyExpanded && stoppedTasks.length > visibleLimit;
  const showArchiveStopped = filter === 'all' && stoppedTasks.length >= 2;
  const collapsedCount = filter === 'active' ? shown.length : tasks.filter((t) => t.phase !== 'archived').length;
  const toggleTree = (id: string) => setCollapsedTrees((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });
  const row = (task: Task, nested = false, tree?: { activeKidsCount: number; kidsCollapsed: boolean; onToggleKids(): void }) => {
    const awaiting = !nested ? awaitingDelegation(task, tasks, sessionsById) : null;
    return (
    <TaskRow
      key={task.id}
      task={task}
      nested={nested}
      session={task.sessionId ? sessionsById.get(task.sessionId) : undefined}
      awaitingDeleg={awaiting}
      activity={task.sessionId ? activityById[task.sessionId] : undefined}
      context={task.sessionId ? contextById[task.sessionId] : undefined}
      cliTools={cliTools}
      inPane={!!task.sessionId && visibleIds.includes(task.sessionId)}
      paneFocused={!!task.sessionId && task.sessionId === focusedId}
      paneMark={task.sessionId && visibleIds.length === 2 ? (['左', '右'] as const)[visibleIds.indexOf(task.sessionId)] : undefined}
      draggable={visibleIds.length === 2}
      now={now}
      activeKidsCount={tree?.activeKidsCount}
      kidsCollapsed={tree?.kidsCollapsed}
      onToggleKids={tree?.onToggleKids}
      onOpenNeedsYouChild={awaiting?.firstNeedsYouSessionId ? () => onOpenChild(awaiting.firstNeedsYouSessionId!, task.id) : undefined}
      onOpen={nested && task.delegation ? (sid) => onOpenChild(sid, task.delegation!.parentTaskId) : onOpen}
      onRemove={() => onRemove(task)}
      onRename={(title) => onRename(task, title)}
      onResume={() => onResume(task)}
      onUnarchive={() => {}}
      ctxActive={activeTaskCtxId === task.id}
      onContextMenu={(e) => onTaskContextMenu(e, task)}
      onOpenContextMenuAt={(x, y) => onOpenTaskContextMenuAt(x, y, task)}
      onNotice={onNotice}
    />
    );
  };
  // A main task's delegated tasks in a continuous vertical rail: active ones stay grouped at the top, and closed ones
  // fold behind a single compact toggle by default so they never drown out live work.
  const renderTaskWithKids = (parent: Task) => {
    const kids = childrenOf.get(parent.id);
    if (!kids?.length) return [row(parent)];
    const active = kids.filter((k) => k.phase !== 'archived');
    const closed = kids.filter((k) => k.phase === 'archived')
      .sort((a, b) => (b.delegation?.settledAt ?? 0) - (a.delegation?.settledAt ?? 0));
    const treeCollapsed = active.length > 0 && collapsedTrees.has(parent.id);
    const parentRow = row(
      parent,
      false,
      active.length > 0
        ? { activeKidsCount: active.length, kidsCollapsed: treeCollapsed, onToggleKids: () => toggleTree(parent.id) }
        : undefined,
    );
    if (treeCollapsed) return [parentRow];
    const allClosed = expandedKids.has(parent.id);
    const visibleClosed = allClosed ? closed : closed.slice(0, CLOSED_KIDS_SHOWN);
    const hiddenClosed = closed.length - CLOSED_KIDS_SHOWN;
    const visibleKids = [...active, ...visibleClosed];
    const hasFlowing = active.some((k) => isFlowingDelegationState(
      delegationState(k, k.sessionId ? sessionsById.get(k.sessionId) : undefined),
    ));
    const stateSig = [
      parent.id,
      parent.sessionId && visibleIds.includes(parent.sessionId) ? 1 : 0,
      hiddenClosed > 0 ? (allClosed ? 'E' : 'C') : 'N',
      ...visibleKids.map((k) => {
        const ses = k.sessionId ? sessionsById.get(k.sessionId) : undefined;
        const act = k.sessionId ? activityById[k.sessionId] : undefined;
        const hasLiveLine = k.phase === 'active' && ses?.status === 'working' && !!act && (act.stepCount > 0 || act.phase !== 'thinking');
        return `${k.id}:${delegationState(k, ses) ?? ''}:${k.phase}:${k.sessionId && visibleIds.includes(k.sessionId) ? 1 : 0}:${hasLiveLine ? 1 : 0}`;
      }),
    ].join('|');
    return [
      <TaskFamily key={`${parent.id}-family`} parentTaskId={parent.id} stateSig={stateSig} hasFlowing={hasFlowing}>
        {parentRow}
        <div className="task-kids" data-testid="task-kids">
          {active.map((k) => row(k, true))}
          {hiddenClosed > 0 && (
            <button
              type="button"
              className="kids-toggle"
              data-testid="delegation-kids-toggle"
              aria-expanded={allClosed}
              onClick={() => setExpandedKids((s) => {
                const n = new Set(s);
                if (n.has(parent.id)) n.delete(parent.id); else n.add(parent.id);
                return n;
              })}
            >
              <svg className="kids-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
              <span>{allClosed ? `收起已完成委派 (${closed.length})` : `${hiddenClosed} 个已完成委派`}</span>
            </button>
          )}
          {visibleClosed.map((k) => row(k, true))}
        </div>
      </TaskFamily>,
    ];
  };
  const hasDirty = !!git && git.dirty > 0;
  const hasDiffStats = hasDirty && ((git.added ?? 0) > 0 || (git.deleted ?? 0) > 0);
  return (
    <section
      className={`group ${dragging ? 'dragging' : ''} ${edge ? 'drop-' + edge : ''} ${pinned ? 'is-pinned' : ''}`}
      data-testid="project-group"
      data-project-id={project.id}
      data-collapsed={collapsed ? 'true' : 'false'}
      data-pinned={pinned ? 'true' : undefined}
    >
      <div
        className={`group-head ${ctxActive ? 'ctx-active' : ''}`}
        draggable
        onContextMenu={onContextMenu}
        onKeyDown={(e) => {
          if (isContextMenuKey(e)) {
            e.preventDefault();
            const pt = contextMenuPointForElement(e.currentTarget);
            onOpenContextMenuAt(pt.x, pt.y);
          }
        }}
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest('button, .menu')) onToggle();
        }}
        onDragStart={(e) => {
          e.dataTransfer.setData(pinned ? PROJECT_DRAG_PINNED : PROJECT_DRAG_UNPINNED, project.id);
          e.dataTransfer.setData(PROJECT_DRAG_ANY, project.id);
          e.dataTransfer.effectAllowed = 'move';
          setDragging(true);
        }}
        onDragEnd={() => setDragging(false)}
        onDragOver={(e) => {
          const dragType = groupedMode ? PROJECT_DRAG_ANY : pinned ? PROJECT_DRAG_PINNED : PROJECT_DRAG_UNPINNED;
          if (!e.dataTransfer.types.includes(dragType)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const r = e.currentTarget.getBoundingClientRect();
          setEdge(e.clientY < r.top + r.height / 2 ? 'before' : 'after');
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setEdge(null);
        }}
        onDrop={(e) => {
          const dragType = groupedMode ? PROJECT_DRAG_ANY : pinned ? PROJECT_DRAG_PINNED : PROJECT_DRAG_UNPINNED;
          if (!e.dataTransfer.types.includes(dragType)) return;
          e.preventDefault();
          const after = edge === 'after';
          setEdge(null);
          const id = e.dataTransfer.getData(dragType);
          if (id && id !== project.id) onReorder(id, project.id, after);
        }}
      >
        <button className="group-toggle" data-testid="project-toggle" title={maskProject ? undefined : project.path} aria-expanded={!collapsed} onClick={onToggle}>
          <svg className="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
          <svg className="group-folder-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2 4.5a1 1 0 0 1 1-1h3l1.4 1.4H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />
          </svg>
          <span className="group-name" data-private={projectPrivacyAttr(project)}>{project.name}</span>
        </button>
        {git && <BranchChip git={git} onInspect={onInspectChanges} />}
        {collapsed && working > 0 && <span className="group-live" data-testid="group-live">{working} 工作中</span>}
        {collapsed && waiting > 0 && <span className="group-needs" data-testid="group-needs">{waiting} 个在等你</span>}
        {collapsed && reviewing > 0 && <span className="group-review" data-testid="group-review">{reviewing} 待验收</span>}
        {collapsed && !working && !waiting && !reviewing && <span className="group-count">{collapsedCount || ''}</span>}
        <button
          type="button"
          className="icon-btn rename-project"
          data-testid="project-rename"
          title="重命名项目"
          onClick={(e) => {
            e.stopPropagation();
            onRenameProject();
          }}
        >
          <PencilIcon />
        </button>
        <button className="icon-btn remove-project" data-testid="project-remove" title="从工作台移除项目" onClick={onRemoveProject}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8h6l.5-8M7 7v3.5M9 7v3.5" /></svg>
        </button>
        <div className="quick" ref={quickRef}>
          <button
            className="icon-btn group-action-btn"
            data-testid="project-add-task"
            title={maskProject ? undefined : `在「${project.name}」新建任务（Alt+N 在当前项目新建）`}
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu((m) => !m)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>
          </button>
          {menu && (
            <QuickMenu
              anchor={quickRef}
              agents={agents}
              cliTools={cliTools}
              defaultAgent={defaultAgent}
              onPick={(a) => {
                setMenu(false);
                onQuick(a);
              }}
              onClose={() => setMenu(false)}
            />
          )}
        </div>
        <button
          type="button"
          className={`icon-btn group-pin-btn ${pinned ? 'on' : ''}`}
          data-testid="project-pin"
          aria-pressed={pinned}
          title={pinned ? '取消置顶项目' : '置顶项目'}
          onClick={onTogglePin}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M5.5 2.5h5l-.8 3.6 1.8 1.9H4.5l1.8-1.9-.8-3.6zM8 8v5.5" />
          </svg>
        </button>
      </div>
      {!collapsed && (
        <button
          type="button"
          className={`group-files-row ${hasDirty ? 'has-dirty' : ''}`}
          data-testid="project-files-row"
          title={hasDirty ? `查看 ${git.dirty} 项 Git 变更与项目文件（Alt+E）` : '浏览和编辑项目文件（Alt+E）'}
          onClick={onInspectFiles}
        >
          {hasDirty ? (
            <span className="files-dot" aria-hidden="true" />
          ) : (
            <svg className="files-icon" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.5" />
              <path d="M6.2 2.8v10.4" />
            </svg>
          )}
          <span className="files-label">{hasDirty ? 'Files & Diff' : 'Files'}</span>
          {hasDiffStats && (
            <span className="files-diff-stat" data-testid="project-diff-stat">
              {(git.added ?? 0) > 0 && <span className="diff-add">+{git.added}</span>}
              {(git.deleted ?? 0) > 0 && <span className="diff-del">-{git.deleted}</span>}
            </span>
          )}
          {hasDirty && (
            <span className="files-dirty-badge" data-testid="project-files-dirty">{git.dirty}</span>
          )}
          <kbd className="files-kbd">Alt+E</kbd>
        </button>
      )}
      {!collapsed && shown.length > 0 && (
        <div className="group-tasks">
          {shown.flatMap((t) => renderTaskWithKids(t))}
        </div>
      )}
      {!collapsed && (hidden > 0 || canCollapseBack || showArchiveStopped) && (
        <div className="group-foot" data-testid="group-foot">
          {hidden > 0 && (
            <button className="group-hidden" data-testid="group-hidden" onClick={onToggleHistory}>
              展开其余 {hidden} 个已退出
            </button>
          )}
          {hidden === 0 && canCollapseBack && (
            <button className="group-hidden" data-testid="group-collapse-stopped" onClick={onToggleHistory}>
              收起已退出
            </button>
          )}
          {showArchiveStopped && (
            <button
              className="group-tidy"
              data-testid="group-archive-stopped"
              title="将本项目下已退出且非待验收的会话移入底部「已归档」（随时可恢复）"
              onClick={onArchiveStopped}
            >
              归档已退出 ({stoppedTasks.length})
            </button>
          )}
        </div>
      )}
      {!collapsed && !top.length && (
        <div className="group-empty">暂无任务 · 点击右上角 + 新建</div>
      )}
    </section>
  );
}

// All archived tasks in one folded section at the bottom of the sidebar, grouped by project in sidebar order.
const ArchiveSection = memo(function ArchiveSection({ projects, tasks, sessionsById, visibleIds, focusedId, now, open, activeTaskCtxId, onToggle, onOpen, onRemove, onRename, onUnarchive, onTaskContextMenu, onOpenTaskContextMenuAt, onNotice }: {
  projects: Project[];
  tasks: Task[];
  sessionsById: Map<string, SessionInfo>;
  visibleIds: (string | null)[];
  focusedId: string | null;
  now: number;
  open: boolean;
  activeTaskCtxId?: string;
  onToggle(): void;
  onOpen(sessionId: string): void;
  onRemove(task: Task): void;
  onRename(task: Task, title: string): void;
  onUnarchive(task: Task): void;
  onTaskContextMenu(e: React.MouseEvent, task: Task): void;
  onOpenTaskContextMenuAt(x: number, y: number, task: Task): void;
  onNotice(message: string): void;
}) {
  const byProject = useMemo(() => {
    if (!open) return null;
    const grouped = new Map<string, Task[]>();
    for (const t of tasks) {
      const list = grouped.get(t.projectId);
      if (list) list.push(t);
      else grouped.set(t.projectId, [t]);
    }
    for (const list of grouped.values()) list.sort((a, b) => b.phaseSince - a.phaseSince);
    return grouped;
  }, [open, tasks]);
  if (!tasks.length) return null;
  return (
    <section className="archive" data-testid="archive-section">
      <button className="archived-toggle" data-testid="archived-toggle" aria-expanded={open} onClick={onToggle}>
        <svg className="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
        <span>已归档</span>
        <span className="group-count">{tasks.length}</span>
      </button>
      {open && byProject && projects.map((project) => {
        const mine = byProject.get(project.id);
        if (!mine?.length) return null;
        return (
          <div key={project.id} className="archive-group" data-project-id={project.id}>
            <div className="archive-project" data-private={projectPrivacyAttr(project)}>{project.name}</div>
            {mine.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                session={task.sessionId ? sessionsById.get(task.sessionId) : undefined}
                inPane={!!task.sessionId && visibleIds.includes(task.sessionId)}
                paneFocused={!!task.sessionId && task.sessionId === focusedId}
                paneMark={task.sessionId && visibleIds.length === 2 ? (['左', '右'] as const)[visibleIds.indexOf(task.sessionId)] : undefined}
                draggable={visibleIds.length === 2}
                now={now}
                onOpen={onOpen}
                onRemove={() => onRemove(task)}
                onRename={(title) => onRename(task, title)}
                onResume={() => {}}
                onUnarchive={() => onUnarchive(task)}
                ctxActive={activeTaskCtxId === task.id}
                onContextMenu={(e) => onTaskContextMenu(e, task)}
                onOpenContextMenuAt={(x, y) => onOpenTaskContextMenuAt(x, y, task)}
                onNotice={onNotice}
              />
            ))}
          </div>
        );
      })}
    </section>
  );
}, (prev, next) => !prev.open && !next.open && prev.tasks.length === next.tasks.length && prev.onToggle === next.onToggle);

function QuickMenu({ anchor, agents, cliTools, defaultAgent, onPick, onClose }: {
  anchor: RefObject<HTMLElement | null>; // the + button's wrapper: the menu hangs below it and a click on it toggles
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  defaultAgent: AgentKind;
  onPick(agent: AgentKind): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const ordered = [defaultAgent, ...agents.filter((a) => a !== defaultAgent)].filter((a) => agents.includes(a));
  // Portaled and fixed so the scrolling sidebar can't clip it or squeeze it to the + button's width
  // (which wrapped "Claude Code"); right-aligned under the button and kept inside the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      if (!a) return;
      const pad = 8;
      const gap = 4;
      const { offsetWidth: w, offsetHeight: h } = el;
      const left = Math.max(pad, Math.min(a.right - w, window.innerWidth - w - pad));
      const top = a.bottom + gap + h + pad > window.innerHeight ? Math.max(pad, a.top - gap - h) : a.bottom + gap;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    place();
    el.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    // Ctrl+wheel zoom changes the root font size, not the window: the menu resizes, so place it again.
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !anchor.current?.contains(t)) onClose();
    };
    // A fixed menu would drift off its button when the sidebar scrolls; terminals scrolling elsewhere don't matter.
    const scrolled = (e: Event) => {
      const t = e.target;
      if (t instanceof Node && anchor.current && t.contains(anchor.current)) onClose();
    };
    const resized = () => onClose();
    document.addEventListener('mousedown', away);
    document.addEventListener('scroll', scrolled, true);
    window.addEventListener('resize', resized);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('resize', resized);
    };
  }, []);
  const move = (dir: number) => {
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + dir + items.length) % items.length]?.focus();
  };
  return createPortal(
    <div
      className="menu quick-tile-menu"
      role="menu"
      ref={ref}
      data-testid="quick-menu"
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); move(1); }
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); move(-1); }
        else if (e.key === 'Escape') {
          anchor.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
          onClose();
        }
      }}
    >
      <div className="quick-tile-head">
        <span className="menu-label">新开会话</span>
        {defaultAgent && ordered.includes(defaultAgent) && (
          <span className="quick-tile-shortcut" title="在当前项目用上次的 agent 快速新建">
            <kbd>Alt</kbd><kbd>N</kbd>
          </span>
        )}
      </div>
      {ordered.length === 0 ? (
        <div className="group-empty" style={{ padding: '0.375rem 0.5rem' }}>未启用任何 CLI，请在「设置」开启</div>
      ) : (
        <div className="quick-tile-grid">
          {ordered.map((a) => {
            const isLast = a === defaultAgent;
            const full = agentLabel(a, cliTools);
            return (
              <button
                key={a}
                type="button"
                role="menuitem"
                className={`agent-tile quick-tile${isLast ? ' on' : ''}`}
                data-testid="quick-agent"
                data-agent={a}
                title={isLast ? `${full}（上次用的）` : full}
                onClick={() => onPick(a)}
              >
                {isLast && <span className="agent-tile-dot" aria-hidden="true" />}
                <span className="agent-tile-ico">
                  <AgentIcon agent={a} fallbackAgent={quotaVendorOf(a, cliTools)} />
                </span>
                <span className="agent-tile-name">{agentShortLabel(a, cliTools)}</span>
                {isLast && <span className="sr-only">上次用的</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>,
    document.body,
  );
}

function TaskRow({ task, nested, session, awaitingDeleg, activity, context, cliTools, inPane, paneFocused, paneMark, draggable, now, activeKidsCount, kidsCollapsed, ctxActive, onToggleKids, onOpenNeedsYouChild, onOpen, onRemove, onRename, onResume, onUnarchive, onContextMenu, onOpenContextMenuAt, onNotice }: {
  task: Task;
  nested?: boolean; // shown under its main task (delegated tasks only)
  session?: SessionInfo;
  awaitingDeleg?: AwaitingDelegationInfo | null;
  activity?: SessionActivity;
  context?: SessionContext;
  cliTools?: CliToolInfo[];
  inPane: boolean;
  paneFocused: boolean; // shown in the focused pane
  paneMark?: '左' | '右'; // which pane shows this task (dual layout only)
  draggable: boolean; // dual layout: the row can be dropped on a pane
  now: number;
  activeKidsCount?: number; // number of open delegated children under this main task
  kidsCollapsed?: boolean;
  ctxActive?: boolean;
  onToggleKids?(): void;
  onOpenNeedsYouChild?(): void;
  onOpen(sessionId: string): void;
  onRemove(): void;
  onRename(title: string): void;
  onResume(): void;
  onUnarchive(): void;
  onContextMenu?(e: React.MouseEvent): void;
  onOpenContextMenuAt?(x: number, y: number): void;
  onNotice?(message: string): void;
}) {
  const privacy = usePrivacyState();
  const [copiedId, setCopiedId] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);
  const copyableId = resolveCopyableSessionId(session, task.sessionId);
  const handleCopyId = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!copyableId) return;
    void copyText(copyableId.id).then((ok) => {
      onNotice?.(formatSessionIdCopyNotice(copyableId, ok, privacy.full));
      if (ok) {
        setCopiedId(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedId(false), 1500);
      }
    });
  };
  const status = session?.status ?? 'exited';
  const glyph = rowGlyph(task, session, awaitingDeleg);
  const delegState = delegationState(task, session);
  const round = task.delegation?.round ?? 1;
  const delegFullLabel = delegState
    ? `${task.delegation?.mode ? `${DELEGATION_MODE_LABEL[task.delegation.mode]} · ` : ''}${DELEGATION_LABEL[delegState]}${round > 1 ? ` · 第${round}轮` : ''}`
    : undefined;
  const delegStatus = delegState && (
    <span className={`status st-deleg st-deleg-${delegState}`} data-testid="task-delegation-status" title={delegFullLabel}>
      {task.delegation?.mode ? `${DELEGATION_MODE_SHORT[task.delegation.mode]} · ` : ''}{DELEGATION_LABEL[delegState]}{round > 1 ? ` · R${round}` : ''}
    </span>
  );
  const [editing, setEditing] = useState(false);
  const liveAct = task.phase === 'active' && status === 'working' ? activity : undefined;
  const actIdleSec = liveAct ? Math.max(0, Math.floor((now - liveAct.lastProgressAt) / 1000)) : 0;
  const actStalled = !!liveAct && now - liveAct.lastProgressAt >= ACTIVITY_STALL_MS;
  const showLiveAct = !!liveAct && (liveAct.stepCount > 0 || liveAct.phase !== 'thinking' || actStalled);
  const actLine = showLiveAct
    ? (actStalled ? `已 ${actIdleSec}s 无新进展 · ${liveAct.summary}` : liveAct.summary)
    : '';
  // Delegated rows under a main task stay compact single-line (full brief is in hover tooltip & DelegationHud)
  // unless actively reporting live tool progress. Main tasks only show a preview line when attention is needed
  // (working / needs_you / review), never when approved, idle, or exited, and never for system XML payloads.
  const compact = !!nested && !!delegState;
  const displayTitle = delegState ? delegationDisplayTitle(task.title) : task.title;
  const cleanedPrompt = cleanPreviewText(task.lastPrompt ?? '');
  const normTitle = displayTitle.replace(/…$/, '').replace(/^(?:任务包|只读评审|评审)\s*[:：]?\s*/i, '').trim();
  const normPrompt = cleanedPrompt.replace(/^(?:任务包|只读评审|评审)\s*[:：]?\s*/i, '').trim();
  const previewAllowed = !compact && !showLiveAct && task.phase !== 'archived' && task.phase !== 'approved' && status !== 'exited' && status !== 'idle';
  const preview = previewAllowed && cleanedPrompt && (!normTitle || !normPrompt.startsWith(normTitle)) ? cleanedPrompt : '';
  const hasSecondLine = showLiveAct || !!preview;
  const rowTooltip = !privacy.full && compact && cleanedPrompt ? cleanedPrompt : undefined;
  const rowAgent = session?.agent ?? task.agent;
  const rowVendor = quotaVendorOf(rowAgent, cliTools);
  const modelSlug = activity?.model || context?.model || task.model || '';
  const ageText = !compact ? fmtRelativeAge(taskActivityAt(task, session), now) : '';
  const awaitingNode = awaitingDeleg ? (
    awaitingDeleg.needsYou > 0 ? (
      <span
        className="status st-deleg-attention"
        data-testid="status"
        title="有委派子任务正在等你处理，点击打开该子任务"
        onClick={(e) => {
          if (!onOpenNeedsYouChild) return;
          e.stopPropagation();
          onOpenNeedsYouChild();
        }}
      >
        子任务需要你
      </span>
    ) : (
      <span
        className="status st-awaiting"
        data-testid="status"
        title={awaitingDeleg.open > 0 ? `正在等待 ${awaitingDeleg.open} 个委派子任务返回结果` : '委派结果正在送回主任务'}
      >
        {awaitingDeleg.open > 0 ? (awaitingDeleg.open > 1 ? `等委派 ${awaitingDeleg.open}` : '等委派') : '等回传'}
      </span>
    )
  ) : null;
  const statusNode = task.phase === 'archived' && delegStatus ? (
    delegStatus
  ) : task.phase === 'archived' ? (
    <button
      className="resume-chip"
      data-testid="task-unarchive"
      title="移回任务列表"
      onClick={(e) => {
        e.stopPropagation();
        onUnarchive();
      }}
    >恢复</button>
  ) : status === 'exited' ? (
    <>
      {/* The process ending does not settle the result: 待验收 stays until it is approved. */}
      {delegStatus || awaitingNode || (task.phase === 'review' ? <span className="status st-review" data-testid="status">待验收</span> : <span className="status st-exited" data-testid="status">已退出</span>)}
      <button
        className="resume-chip"
        data-testid="task-resume"
        title={session && canResume(session) ? '续接上次的会话' : '上次没有对话记录，点击后可选择新开会话'}
        onClick={(e) => {
          e.stopPropagation();
          onResume();
        }}
      >续接</button>
    </>
  ) : session?.limit ? (
    <span className="status st-needs_you" data-testid="status">额度用完</span>
  ) : session?.turnError ? (
    <span
      className={`status ${session.turnError.kind === 'error' ? 'st-error' : 'st-needs_you'}`}
      data-testid="status"
      title={session.turnError.message}
    >
      已中断
    </span>
  ) : delegStatus ? (
    delegStatus
  ) : awaitingNode ? (
    awaitingNode
  ) : task.phase === 'review' ? (
    <span className="status st-review" data-testid="status">待验收</span>
  ) : task.phase === 'approved' ? (
    <span className="status st-approved" data-testid="status">已通过</span>
  ) : (
    <StatusTag status={status} since={session?.statusSince} now={now} />
  );

  return (
    <div
      className={`task-row ${inPane ? 'in-pane' : ''} ${paneFocused ? 'pane-focused' : ''} ${hasSecondLine ? 'has-preview' : ''} ${compact ? 'nested' : ''} ${ctxActive ? 'ctx-active' : ''}`}
      style={{ '--c': task.color } as CSSProperties}
      data-testid="task-row"
      data-task-id={task.id}
      data-session-id={session?.id ?? ''}
      data-status={status}
      data-phase={task.phase}
      data-limit={session?.limit ? '1' : undefined}
      data-delegated={delegState ? 'true' : undefined}
      data-delegation-state={delegState ?? undefined}
      data-nested={compact ? 'true' : undefined}
      title={rowTooltip}
      draggable={draggable && !!session}
      onDragStart={(e) => {
        if (!session) return;
        e.dataTransfer.setData(SESSION_DRAG_TYPE, session.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      onContextMenu={(e) => onContextMenu?.(e)}
      onKeyDown={(e) => {
        if (isContextMenuKey(e) && onOpenContextMenuAt) {
          e.preventDefault();
          const pt = contextMenuPointForElement(e.currentTarget);
          onOpenContextMenuAt(pt.x, pt.y);
        }
      }}
      onClick={() => session && onOpen(session.id)}
    >
      {inPane && <span className="task-swatch" data-testid="task-swatch" />}
      {!compact && (
        <span className={`task-tree-branch ${glyph === 'working' ? 'is-working' : ''}`} aria-hidden="true">
          {glyph === 'working' && (
            <svg className="branch-flow-svg" viewBox="0 0 11 15" fill="none" preserveAspectRatio="none">
              <path className="branch-flow-glow" d="M 0.5 0 L 0.5 8.5 A 6 6 0 0 0 6.5 14.5 L 11 14.5" pathLength={100} />
              <path className="branch-flow-beam" d="M 0.5 0 L 0.5 8.5 A 6 6 0 0 0 6.5 14.5 L 11 14.5" pathLength={100} />
            </svg>
          )}
        </span>
      )}
      {compact ? (
        <>
          <span className="agent-mark" title={agentLabel(rowAgent, cliTools)}><AgentIcon agent={rowAgent} fallbackAgent={rowVendor} /></span>
          <span className={`row-glyph g-${glyph}`} data-testid="row-glyph" data-glyph={glyph}>
            {glyph === 'working' && (
              <>
                <span className="glyph-wave-dot" />
                <span className="glyph-wave-dot" />
                <span className="glyph-wave-dot" />
              </>
            )}
            {glyph === 'approved' && (
              <svg className="approved-check" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.4l2.5 2.5L9.8 3.5" /></svg>
            )}
          </span>
          <EditableTitle className="task-title" title={displayTitle} onSave={onRename} editing={editing} onEditingChange={setEditing} />
          {paneMark && <span className="pane-mark" data-testid="pane-mark">{paneMark}</span>}
          {!!session?.queued && status !== 'exited' && (
            <span className="queued-mark" data-testid="task-queued" title="有消息排队，agent 空闲后自动发送">队</span>
          )}
          {statusNode}
          {!editing && (
            <span className="row-actions">
              {copyableId && (
                <button
                  type="button"
                  className={`icon-btn ${copiedId ? 'is-copied' : ''}`}
                  data-testid="task-copy-id"
                  data-session-id-value={copyableId.id}
                  data-session-id-kind={copyableId.kind}
                  aria-label={copiedId ? '已复制会话 ID' : '复制会话 ID'}
                  title={sessionIdTooltip(copyableId, privacy.full)}
                  onClick={handleCopyId}
                >
                  {copiedId ? <CheckIcon /> : <CopyIdIcon />}
                </button>
              )}
              <button
                className="icon-btn"
                data-testid="task-rename"
                title="改名（也可以双击标题）"
                onClick={(e) => {
                  e.stopPropagation();
                  setEditing(true);
                }}
              >
                <PencilIcon />
              </button>
              <button
                className="icon-btn remove"
                data-testid="task-remove"
                title={task.phase === 'archived' ? '永久删除任务' : '归档并结束会话'}
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove();
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
              </button>
            </span>
          )}
          {showLiveAct && (
            <span className={`task-preview is-activity ${actStalled ? 'is-stalled' : ''}`} data-testid="task-activity" data-private="">
              {actLine}
            </span>
          )}
        </>
      ) : (
        <>
          <span className="agent-mark" title={agentLabel(rowAgent, cliTools)}><AgentIcon agent={rowAgent} fallbackAgent={rowVendor} /></span>
          <div className="task-main">
            <div className="task-top">
              <EditableTitle className="task-title" title={displayTitle} onSave={onRename} editing={editing} onEditingChange={setEditing} />
              {!!activeKidsCount && onToggleKids && (
                <button
                  type="button"
                  className="kids-fold-btn"
                  data-testid="delegation-tree-toggle"
                  aria-expanded={!kidsCollapsed}
                  title={kidsCollapsed ? `展开 ${activeKidsCount} 个进行中的委派` : `折叠 ${activeKidsCount} 个进行中的委派`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleKids();
                  }}
                >
                  <svg className="kids-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
                  <span>{activeKidsCount}</span>
                </button>
              )}
              {paneMark && <span className="pane-mark" data-testid="pane-mark">{paneMark}</span>}
              {!!session?.queued && status !== 'exited' && (
                <span className="queued-mark" data-testid="task-queued" title="有消息排队，agent 空闲后自动发送">队</span>
              )}
              {ageText && (
                <span className="task-age" title="最近活跃时间">{ageText}</span>
              )}
              {!editing && (
                <span className="row-actions">
                  {copyableId && (
                    <button
                      type="button"
                      className={`icon-btn ${copiedId ? 'is-copied' : ''}`}
                      data-testid="task-copy-id"
                      data-session-id-value={copyableId.id}
                      data-session-id-kind={copyableId.kind}
                      aria-label={copiedId ? '已复制会话 ID' : '复制会话 ID'}
                      title={sessionIdTooltip(copyableId, privacy.full)}
                      onClick={handleCopyId}
                    >
                      {copiedId ? <CheckIcon /> : <CopyIdIcon />}
                    </button>
                  )}
                  <button
                    className="icon-btn"
                    data-testid="task-rename"
                    title="改名（也可以双击标题）"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditing(true);
                    }}
                  >
                    <PencilIcon />
                  </button>
                  <button
                    className="icon-btn remove"
                    data-testid="task-remove"
                    title={task.phase === 'archived' ? '永久删除任务' : '归档并结束会话'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove();
                    }}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
                  </button>
                </span>
              )}
            </div>
            <div className="task-sub">
              <span className={`row-glyph g-${glyph}`} data-testid="row-glyph" data-glyph={glyph}>
                {glyph === 'working' && (
                  <>
                    <span className="glyph-wave-dot" />
                    <span className="glyph-wave-dot" />
                    <span className="glyph-wave-dot" />
                  </>
                )}
                {glyph === 'approved' && (
                  <svg className="approved-check" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.4l2.5 2.5L9.8 3.5" /></svg>
                )}
              </span>
              {statusNode}
              {modelSlug && (
                <span className="task-model" data-testid="task-model" title={modelSlug}>
                  <span className="task-sub-sep" aria-hidden="true">·</span>
                  <span className="task-model-name">{modelSlug}</span>
                </span>
              )}
            </div>
            {showLiveAct && (
              <span className={`task-preview is-activity ${actStalled ? 'is-stalled' : ''}`} data-testid="task-activity" data-private="">
                {actLine}
              </span>
            )}
            {preview && <span className="task-preview" data-testid="task-preview" data-private="">{preview}</span>}
          </div>
        </>
      )}
    </div>
  );
}

// The state glyph at the left edge of a row, so a column of tasks can be scanned without reading the status text.
type RowGlyph = 'archived' | 'exited' | 'needs' | 'review' | 'awaiting' | 'approved' | 'working' | 'idle';
function rowGlyph(task: Task, session?: SessionInfo, awaitingDeleg?: AwaitingDelegationInfo | null): RowGlyph {
  if (task.phase === 'archived') return 'archived';
  if (!session || session.status === 'exited') return awaitingDeleg ? 'awaiting' : task.phase === 'review' ? 'review' : 'exited';
  if (session.limit) return 'needs';
  if (awaitingDeleg) return 'awaiting';
  if (task.phase === 'review') return 'review';
  if (task.phase === 'approved') return 'approved';
  if (session.status === 'needs_you') return 'needs';
  if (session.status === 'working') return 'working';
  return 'idle';
}
