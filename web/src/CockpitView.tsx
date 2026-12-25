import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentKind,
  ButlerTodoItem,
  Card,
  CockpitApprovalView,
  CockpitBatchTriggerResponse,
  CockpitCardMetric,
  CockpitCardView,
  CockpitPlaybookView,
  CockpitPluginView,
  CockpitRunOrigin,
  CockpitRunView,
  CockpitSnapshot,
  GitInfo,
  JarvisDecisionItem,
  JarvisLaunchpadSite,
  JarvisSiteLaunchResponse,
  Project,
  SessionActivity,
  SessionInfo,
  Task,
} from '../../shared/protocol.ts';
import { cleanPreviewText, isActionableReview, isJarvisActionable } from '../../shared/protocol.ts';
import { needsList, waitText } from './util.ts';
import { projectPrivacyAttr } from './privacy.ts';
import { claimLaunch, dropStaleLaunchKeys, settleLaunch } from './launchKeys.ts';
import { LaunchPicker, sitePickItem, siteStatusText, type LaunchOutcome, type LaunchPick, type LaunchPickItem } from './LaunchPicker.tsx';
import {
  PluginIcon,
  isPluginReady,
  pluginShortLabel,
  stateDotClass,
  stateLabel,
} from './PluginHubView.tsx';

export interface CockpitViewProps {
  visible: boolean;
  cockpit?: CockpitSnapshot;
  plugins?: CockpitPluginView[];
  projects: readonly Project[];
  tasks: readonly Task[];
  sessions: readonly SessionInfo[];
  cards: readonly Card[];
  activity: Record<string, SessionActivity>;
  agents: readonly AgentKind[];
  git: Record<string, GitInfo | null>;
  now: number;
  onOpenSession: (sessionId: string) => void;
  onOpenProject: (projectId: string) => void;
  onApproveTask: (taskId: string) => Promise<void>;
  onQuickCreateTask: (projectId: string, agent: AgentKind, prompt: string) => Promise<void>;
  onAddProjectFromRegistry: (name: string, path: string) => Promise<void>;
  onCockpitUpdated: (snap: CockpitSnapshot) => void;
  onNotice: (msg: string) => void;
}

const DEFAULT_LAUNCH_AGENT_KEY = 'shoal.jarvis.launchAgent';
const RISK_LABEL: Record<string, string> = {
  read: '只读',
  'write-local': '本地写入',
  external: '不可逆外发',
};

function genIdempotencyKey(prefix: string): string {
  const rand = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`.slice(0, 64);
}

function fmtCountdown(expiresAt: number, now: number): string {
  const left = Math.max(0, Math.floor((expiresAt - now) / 1000));
  if (left <= 0) return '已过期';
  const m = Math.floor(left / 60);
  const s = left % 60;
  return `${m}分${String(s).padStart(2, '0')}秒`;
}

function fmtTime(ms?: number): string {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function fmtShortDate(now: number, tz?: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      month: 'long',
      day: 'numeric',
      weekday: 'short',
    }).format(new Date(now));
  } catch {
    return new Date(now).toLocaleDateString('zh-CN');
  }
}

function stripMdSnippet(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\|?[\s:-]*\|[\s|:-]*/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|\s)#{1,6}\s+/g, ' ')
    .replace(/[*_`~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// One line per item, grouped by what kind of attention it needs; 'routine' is reference only and never counted.
type InboxGroupId = 'fault' | 'session' | 'due' | 'radar' | 'routine' | 'backlog';
const INBOX_GROUP_LABEL: Record<InboxGroupId, string> = {
  fault: '异常',
  session: '会话',
  due: '到期',
  radar: '雷达',
  routine: '例行',
  backlog: '积压',
};
const INBOX_GROUP_LIMIT = 6;
const AUTO_COLLECT_COOLDOWN_MS = 10 * 60_000;

function decisionGroup(d: JarvisDecisionItem): InboxGroupId {
  if (!isJarvisActionable(d)) return 'routine';
  if (d.category === 'radar') return 'radar';
  if (d.category === 'exception' || d.category === 'backlink_anomaly' || d.category === 'site_probe') return 'fault';
  return 'due';
}

interface InboxRow {
  key: string;
  testId?: string;
  tone: 'urgent' | 'warn' | 'info' | 'muted';
  chip?: string;
  extraChip?: string;
  project?: { name: string; privacy: string | undefined };
  title: string;
  titlePrivate?: boolean;
  note?: string;
  detail?: string;
  acts: React.ReactNode;
}

// Time only for today, date and time otherwise, so yesterday's data never reads as fresh
function fmtStamp(ms: number, now: number): string {
  const d = new Date(ms);
  const hm = fmtTime(ms);
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function buildPluginUrl(baseUrl: string, route?: string): string {
  if (!route) return baseUrl;
  try {
    const u = new URL(baseUrl);
    if (route.startsWith('#')) {
      u.hash = route;
      return u.toString();
    }
    if (route.startsWith('/')) {
      u.pathname = route;
      return u.toString();
    }
  } catch {
    // fallback
  }
  return baseUrl;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

async function cockpitReq<T>(
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<T> {
  const hasJsonBody = body !== undefined || method === 'POST' || method === 'PATCH';
  const headers: Record<string, string> = {};
  if (hasJsonBody) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await fetch(url, {
    method,
    headers,
    ...(hasJsonBody ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) {
    throw Object.assign(new Error(json.error ?? `请求失败 (${res.status})`), {
      status: res.status,
      code: json.code,
      extra: json,
    });
  }
  return json as T;
}

function OverviewIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M10.4 5.6L8.9 8.9 5.6 10.4 7.1 7.1 10.4 5.6z" strokeLinejoin="round" />
    </svg>
  );
}

const EMPTY_COCKPIT: CockpitSnapshot = {
  configured: false,
  assistantName: '贾维斯',
  configWarnings: [],
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
  hasProjectGroups: false,
  groups: [],
  projectLinks: {},
  connectors: [],
  cards: [],
  playbooks: [],
  schedules: [],
  runs: [],
  pendingApprovals: [],
  locks: [],
  quotaPools: [],
  briefing: {
    date: new Date().toISOString().slice(0, 10),
    mode: 'deterministic',
    generatedAt: Date.now(),
    greeting: '你好',
    headline: '暂未接入私有总控配置，当前仅汇总工作台动态与个人待办。',
    paragraphs: [],
    priorities: [],
    suggestions: [],
    factPackBytes: 0,
  },
  briefingGenerating: false,
  briefingAiEnabled: false,
  briefingProvider: 'codex',
  todos: [],
  lanes: [],
  personalActions: [],
  personalDoneToday: [],
  projectSignals: {},
  ideaCaptureEnabled: true,
  updatedAt: Date.now(),
};

export function CockpitView({
  visible,
  cockpit,
  plugins = [],
  projects,
  tasks,
  sessions,
  cards,
  agents,
  git,
  now,
  onOpenSession,
  onOpenProject,
  onApproveTask,
  onQuickCreateTask,
  onAddProjectFromRegistry,
  onCockpitUpdated,
  onNotice,
}: CockpitViewProps) {
  const snap = cockpit ?? EMPTY_COCKPIT;
  const jarvis = snap.jarvis;

  // Sub-tab state: 'overview' (default) or a plugin.id
  const [activeSubTab, setActiveSubTab] = useState<string>('overview');
  const [mountedPluginIds, setMountedPluginIds] = useState<string[]>([]);
  const [pluginRoutes, setPluginRoutes] = useState<Record<string, string>>({});
  const [pluginReloadNonce, setPluginReloadNonce] = useState<Record<string, number>>({});
  const [pluginErr, setPluginErr] = useState<string | null>(null);
  const iframeRefs = useRef<Record<string, HTMLIFrameElement | null>>({});
  const autoStartedPluginsRef = useRef<Set<string>>(new Set());

  // Command bar (calm 2-mode capture: todo | idea)
  const [cmdMode, setCmdMode] = useState<'todo' | 'idea'>('todo');
  const [cmdText, setCmdText] = useState('');
  const [cmdProjectId, setCmdProjectId] = useState('');

  // Launchpad state
  const [launchAgent, setLaunchAgent] = useState<AgentKind>(() => {
    try {
      const saved = localStorage.getItem(DEFAULT_LAUNCH_AGENT_KEY) as AgentKind | null;
      if (saved && (agents.length === 0 || agents.includes(saved))) return saved;
    } catch {
      // ignore
    }
    return (agents.includes('agy') ? 'agy' : agents[0]) ?? 'agy';
  });
  const [showGreenSites, setShowGreenSites] = useState(false);
  const [showLaunchPicker, setShowLaunchPicker] = useState(false);
  const [quotaRetryBanner, setQuotaRetryBanner] = useState<{
    message: string;
    projectId: string;
  } | null>(null);
  const [pendingPluginDispatch, setPendingPluginDispatch] = useState<{
    pluginName: string;
    projectId: string;
    projectName: string;
    agent: AgentKind;
    prompt: string;
  } | null>(null);
  const [confirmDecisionKey, setConfirmDecisionKey] = useState<string | null>(null);

  // Inbox & fold state
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedApprovalIds, setExpandedApprovalIds] = useState<Record<string, boolean>>({});
  const [confirmingApprovalId, setConfirmingApprovalId] = useState<string | null>(null);
  const [expandedDetailIds, setExpandedDetailIds] = useState<Record<string, boolean>>({});
  const [openGroups, setOpenGroups] = useState<Partial<Record<InboxGroupId, boolean>>>({});
  // Collecting data runs beside the user's clicks, so it never takes busyId
  const [collecting, setCollecting] = useState(false);
  const [collectError, setCollectError] = useState<string | null>(null);
  const autoCollectAtRef = useRef(0);
  const [showStaleReviews, setShowStaleReviews] = useState(false);
  const [showClosedTodos, setShowClosedTodos] = useState(false);
  const [snoozeMenuId, setSnoozeMenuId] = useState<string | null>(null);

  // Drawers & Playbook Modal
  const [drawer, setDrawer] = useState<
    | null
    | { kind: 'projects' }
    | { kind: 'card'; sourceId: string; cardId: string }
    | { kind: 'runs' }
  >(null);
  const [projectSearch, setProjectSearch] = useState('');
  const [expandedUnregTracks, setExpandedUnregTracks] = useState<Record<string, boolean>>({});
  const [newGroupName, setNewGroupName] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');
  const [drawerDropGroupId, setDrawerDropGroupId] = useState<string | null>(null);

  const [triggerModal, setTriggerModal] = useState<{
    playbook: CockpitPlaybookView;
    agent?: AgentKind;
    values: Record<string, string | number | boolean>;
    selectedProjectIds?: string[];
    projectFilter?: 'group' | 'all';
    perProjectAgents?: Record<string, AgentKind>;
    showPerProjectAgent?: boolean;
    projectOrigins?: Record<string, CockpitRunOrigin>;
    dueProjectIds?: string[];
    origin?: CockpitRunOrigin;
    originProjectId?: string;
    confirmed: boolean;
    forceOnLowQuota: boolean;
    idempotencyKey: string;
    error?: string;
    quotaError?: string;
    conflictSessionId?: string;
    batchResult?: CockpitBatchTriggerResponse;
  } | null>(null);

  const resolvedLaunchAgent = useMemo<AgentKind>(() => {
    if (agents.length === 0) return launchAgent;
    if (agents.includes(launchAgent)) return launchAgent;
    return agents.includes('agy') ? 'agy' : agents[0];
  }, [agents, launchAgent]);

  const setAndSaveLaunchAgent = (next: AgentKind) => {
    setLaunchAgent(next);
    try {
      localStorage.setItem(DEFAULT_LAUNCH_AGENT_KEY, next);
    } catch {
      // ignore
    }
  };

  // Keep activeSubTab valid if plugins list changes
  const activePlugin = useMemo(
    () => (activeSubTab === 'overview' ? null : plugins.find((p) => p.id === activeSubTab) ?? null),
    [activeSubTab, plugins],
  );
  useEffect(() => {
    if (activeSubTab !== 'overview' && !plugins.some((p) => p.id === activeSubTab)) {
      setActiveSubTab('overview');
    }
  }, [activeSubTab, plugins]);

  // Prune removed plugins from mounted set
  useEffect(() => {
    const valid = new Set(plugins.map((p) => p.id));
    setMountedPluginIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [plugins]);

  const runPluginPost = useCallback(
    async (endpoint: string, busyKey: string) => {
      setBusyId(busyKey);
      setPluginErr(null);
      try {
        const nextSnap = await cockpitReq<CockpitSnapshot>('POST', endpoint, {});
        onCockpitUpdated(nextSnap);
      } catch (e) {
        setPluginErr((e as Error).message || '插件服务操作失败');
      } finally {
        setBusyId(null);
      }
    },
    [onCockpitUpdated],
  );

  // Lazy-mount plugin iframe only once user visits its tab AND service is ready
  useEffect(() => {
    if (!visible || !activePlugin) return;
    if (isPluginReady(activePlugin)) {
      setMountedPluginIds((prev) => (prev.includes(activePlugin.id) ? prev : [...prev, activePlugin.id]));
    } else if (
      activePlugin.hasService &&
      activePlugin.serviceState === 'stopped' &&
      activePlugin.startMode === 'on-demand' &&
      !autoStartedPluginsRef.current.has(activePlugin.id)
    ) {
      autoStartedPluginsRef.current.add(activePlugin.id);
      void runPluginPost(`/api/cockpit/plugins/${encodeURIComponent(activePlugin.id)}/start`, `start:${activePlugin.id}`);
    }
  }, [visible, activePlugin, runPluginPost]);

  const openPluginAt = useCallback(
    (pluginId: string, route?: string) => {
      const target = plugins.find((p) => p.id === pluginId);
      if (!target) {
        onNotice(`未启用对应本地看板（${pluginId}）`);
        return;
      }
      setPluginErr(null);
      setActiveSubTab(pluginId);
      if (isPluginReady(target)) {
        setMountedPluginIds((prev) => (prev.includes(pluginId) ? prev : [...prev, pluginId]));
      }
      if (route) {
        // Only mutate iframe src for hash (#) navigation so mounted plugins never suffer full-page reload
        if (route.startsWith('#')) {
          setPluginRoutes((prev) => ({ ...prev, [pluginId]: route }));
        }
        const frame = iframeRefs.current[pluginId];
        const targetOrigin = safeOrigin(target.url);
        if (frame?.contentWindow && targetOrigin) {
          try {
            frame.contentWindow.postMessage({ type: 'shoal:navigate', route }, targetOrigin);
          } catch {
            // iframe may still be initializing; URL hash covers initial navigation
          }
        }
      }
    },
    [plugins, onNotice],
  );

  const refreshPluginFrame = useCallback((id: string) => {
    setPluginReloadNonce((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
    setMountedPluginIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }, []);

  // Strict-origin inbound message bus from embedded local plugins (shoal:dispatch requires explicit user confirm!)
  useEffect(() => {
    if (plugins.length === 0) return;
    const onMessage = (ev: MessageEvent) => {
      const senderPlugin = plugins.find((p) => {
        const origin = safeOrigin(p.url);
        const frame = iframeRefs.current[p.id];
        return Boolean(origin && ev.origin === origin && frame?.contentWindow && ev.source === frame.contentWindow);
      });
      if (!senderPlugin) return;
      const msg = ev.data as { type?: string; projectId?: string; agent?: AgentKind; prompt?: string } | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'shoal:dispatch' && typeof msg.projectId === 'string' && typeof msg.prompt === 'string' && msg.prompt.trim()) {
        const targetProj = projects.find((p) => p.id === msg.projectId);
        if (!targetProj) return;
        const ag = msg.agent && agents.includes(msg.agent) ? msg.agent : resolvedLaunchAgent;
        setPendingPluginDispatch({
          pluginName: senderPlugin.name,
          projectId: targetProj.id,
          projectName: targetProj.name,
          agent: ag,
          prompt: msg.prompt.trim().slice(0, 4000),
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [plugins, projects, agents, resolvedLaunchAgent]);

  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const playbooksById = useMemo(() => new Map(snap.playbooks.map((p) => [p.id, p])), [snap.playbooks]);
  const sessById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const latestCardByTask = useMemo(() => {
    const map = new Map<string, Card>();
    for (const c of cards) {
      const prev = map.get(c.taskId);
      if (!prev || c.createdAt > prev.createdAt) map.set(c.taskId, c);
    }
    return map;
  }, [cards]);

  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  // Live Workbench attention split: urgent (<48h) vs stale historical (>48h)
  const { urgentAttention, staleReviewBacklog } = useMemo(() => {
    const STALE_MS = 48 * 3600_000;
    const urgent: Array<{
      task: Task;
      session?: SessionInfo;
      kind: 'needs_you' | 'review';
      waitMs: number;
      snippet: string;
    }> = [];
    const stale: Array<{
      task: Task;
      session?: SessionInfo;
      kind: 'review';
      waitMs: number;
      snippet: string;
    }> = [];
    const seen = new Set<string>();

    for (const sid of needsList({ tasks: [...tasks], sessions: [...sessions] })) {
      const session = sessById.get(sid);
      const task = session ? tasksById.get(session.taskId) : undefined;
      if (!task || seen.has(task.id)) continue;
      seen.add(task.id);
      const c = latestCardByTask.get(task.id);
      urgent.push({
        task,
        session,
        kind: 'needs_you',
        waitMs: Math.max(0, now - (session?.statusSince ?? task.phaseSince)),
        snippet: c ? stripMdSnippet(cleanPreviewText(c.body || '')).slice(0, 140) : '',
      });
    }
    for (const task of tasks) {
      if (seen.has(task.id) || task.roomId) continue;
      if (!isActionableReview(task, tasks, sessById, false)) continue;
      seen.add(task.id);
      const session = task.sessionId ? sessById.get(task.sessionId) : undefined;
      const waitMs = Math.max(0, now - task.phaseSince);
      const c = latestCardByTask.get(task.id);
      const snippet = c ? stripMdSnippet(cleanPreviewText(c.body || '')).slice(0, 140) : '';
      // Split at the snapshot's own clock: the headline and tab badges were counted at that instant
      if (snap.updatedAt - task.phaseSince > STALE_MS) stale.push({ task, session, kind: 'review', waitMs, snippet });
      else urgent.push({ task, session, kind: 'review', waitMs, snippet });
    }
    urgent.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'needs_you' ? -1 : 1) : b.waitMs - a.waitMs));
    stale.sort((a, b) => b.waitMs - a.waitMs);
    return { urgentAttention: urgent, staleReviewBacklog: stale };
  }, [tasks, sessions, sessById, tasksById, latestCardByTask, now, snap.updatedAt]);

  const missedSchedules = useMemo(
    () => snap.schedules.filter((s) => s.missed && !s.missed.dismissed),
    [snap.schedules],
  );
  const stalledRuns = useMemo(
    () => snap.runs.filter((r) => r.status === 'unknown_outcome' || r.status === 'stalled'),
    [snap.runs],
  );
  const orphanTaintedLocks = useMemo(() => {
    const stalledRunIds = new Set(stalledRuns.map((r) => r.runId));
    return snap.locks.filter((l) => l.state === 'tainted' && (!l.runId || !stalledRunIds.has(l.runId)));
  }, [snap.locks, stalledRuns]);

  const jarvisDecisions = useMemo(() => jarvis?.decisions ?? [], [jarvis?.decisions]);
  const launchpadSites = useMemo(() => jarvis?.launchpad ?? [], [jarvis?.launchpad]);
  // A site already run today only stays in view while its probe is failing or a dated checkpoint is due
  const isSiteFolded = (s: JarvisLaunchpadSite): boolean =>
    s.liveState === 'done'
      ? s.probeStatus !== 'alert' && s.probeStatus !== 'error' && !s.checkpointDue
      : !s.needsAttention && s.liveState !== 'running' && s.liveState !== 'needs_you' && s.liveState !== 'review';
  const attentionSites = useMemo(() => launchpadSites.filter((s) => !isSiteFolded(s)), [launchpadSites]);
  const foldedSites = useMemo(() => launchpadSites.filter(isSiteFolded), [launchpadSites]);
  const attentionIdleSiteIds = useMemo(
    () => attentionSites.filter((s) => s.liveState === 'idle' || s.liveState === 'failed').map((s) => s.projectId),
    [attentionSites],
  );

  const openTodos = useMemo(
    () => snap.todos.filter((t) => t.status === 'open'),
    [snap.todos],
  );
  const closedTodos = useMemo(
    () => snap.todos.filter((t) => t.status === 'done' || t.status === 'snoozed'),
    [snap.todos],
  );
  const triggerablePlaybooks = useMemo(
    () => snap.playbooks.filter((p) => !p.approvalOnly && p.riskLevel !== 'external'),
    [snap.playbooks],
  );

  const displayGroups = useMemo(() => {
    if (snap.groups.length > 0) return snap.groups;
    if (projects.length === 0) return [];
    return [{ id: 'all', name: '工作台项目', order: 0, projectIds: projects.map((p) => p.id), unregisteredProjects: [] }];
  }, [snap.groups, projects]);

  const totalRegisteredCount = useMemo(() => {
    const unreg = displayGroups.reduce((acc, g) => acc + g.unregisteredProjects.length, 0);
    return projects.length + unreg;
  }, [displayGroups, projects.length]);

  const activeCardForDrawer = useMemo(
    () => (drawer?.kind === 'card' ? snap.cards.find((c) => c.id === drawer.cardId && c.sourceId === drawer.sourceId) ?? null : null),
    [drawer, snap.cards],
  );

  // Data can expire while no new snapshot arrives, so staleness also follows the local clock
  const enabledConnectors = snap.connectors.filter((c) => c.enabled);
  const staleConnectorIds = enabledConnectors
    .filter((c) => c.stale || (c.staleAt !== undefined && now > c.staleAt))
    .map((c) => c.id)
    .join('\n');
  const hasStaleConnector = staleConnectorIds !== '';
  const pulseSources = useMemo(() => {
    const staleIds = new Set(staleConnectorIds.split('\n'));
    return (jarvis?.pulse ?? []).map((p) => (!p.stale && staleIds.has(p.sourceId) ? { ...p, stale: true } : p));
  }, [jarvis?.pulse, staleConnectorIds]);
  const activeCardPulse = activeCardForDrawer
    ? pulseSources.find((p) => p.cardId === activeCardForDrawer.id && p.sourceId === activeCardForDrawer.sourceId)
    : undefined;
  const pulseStaleCount = pulseSources.filter((p) => p.stale && !p.quiet).length;
  const pulseUpdatedAt = pulseSources.reduce((max, p) => Math.max(max, p.updatedAt ?? 0), 0);

  const workbenchMetrics = useMemo<CockpitCardMetric[]>(() => {
    const working = tasks.filter(
      (t) => t.phase === 'active' && !t.roomId && t.sessionId && sessById.get(t.sessionId)?.status === 'working',
    ).length;
    const waiting = urgentAttention.filter((a) => a.kind === 'needs_you').length;
    const review = urgentAttention.length - waiting;
    const doneSites = launchpadSites.filter((s) => s.liveState === 'done').length;
    const badSites = launchpadSites.filter((s) => s.probeStatus === 'alert' || s.probeStatus === 'error').length;
    return [
      { label: '进行中', value: String(working) },
      { label: '等你回复', value: String(waiting), ...(waiting > 0 ? { tone: 'warn' as const } : {}) },
      { label: '待验收', value: String(review), ...(review > 0 ? { tone: 'warn' as const } : {}) },
      ...(launchpadSites.length > 0
        ? [
            { label: '站点已跑', value: `${doneSites}/${launchpadSites.length}` },
            { label: '站点告警', value: String(badSites), ...(badSites > 0 ? { tone: 'danger' as const } : {}) },
          ]
        : []),
    ];
  }, [tasks, sessById, urgentAttention, launchpadSites]);

  // ---- Action Handlers ----

  // force=false re-collects only expired sources (no AI call); force=true re-runs every connector
  const collectData = async (force: boolean) => {
    autoCollectAtRef.current = Date.now();
    setCollecting(true);
    setCollectError(null);
    try {
      const next = force
        ? await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/connectors/all/refresh', {})
        : await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/briefing/refresh', { forceAi: false, refreshData: true });
      onCockpitUpdated(next);
    } catch (e) {
      setCollectError((e as Error).message);
    } finally {
      setCollecting(false);
    }
  };

  // Connectors are only collected at startup, so the overview tops up expired ones while it is on screen
  const autoCollectTick = Math.floor(now / AUTO_COLLECT_COOLDOWN_MS);
  useEffect(() => {
    if (!visible || activeSubTab !== 'overview' || !hasStaleConnector || collecting) return;
    if (Date.now() - autoCollectAtRef.current < AUTO_COLLECT_COOLDOWN_MS) return;
    void collectData(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, activeSubTab, hasStaleConnector, autoCollectTick]);

  const handleRetryConnector = async (connectorId: string) => {
    setBusyId(`conn:${connectorId}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>(
        'POST',
        `/api/cockpit/connectors/${encodeURIComponent(connectorId)}/refresh`,
        {},
      );
      onCockpitUpdated(next);
      const st = next.connectors.find((c) => c.id === connectorId);
      onNotice(st?.status === 'degraded' ? `仍采集失败：${st.errorMessage || '请检查连接器脚本'}` : '已重新采集');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshAll = async () => {
    setBusyId('sync');
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/briefing/refresh', {
        forceAi: false,
        refreshData: true,
      });
      onCockpitUpdated(next);
      onNotice('已同步最新状态');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRunProbes = async () => {
    setBusyId('probes');
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/jarvis/probes/run', {});
      onCockpitUpdated(next);
      onNotice('L0 零 Token 站点探针已刷新');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReload = async () => {
    setBusyId('reload');
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/reload', {});
      onCockpitUpdated(next);
      onNotice('已重载贾维斯与插件配置');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCommandSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = cmdText.trim();
    if (!text) return;
    setBusyId('cmd');
    try {
      if (cmdMode === 'todo') {
        const res = await cockpitReq<{ todo: ButlerTodoItem; cockpit: CockpitSnapshot }>('POST', '/api/cockpit/todos', {
          title: text,
          ...(cmdProjectId ? { projectId: cmdProjectId } : {}),
        });
        onCockpitUpdated(res.cockpit);
        setCmdText('');
        onNotice('已加入今日待办');
      } else {
        const res = await cockpitReq<{ ok: boolean; message: string }>('POST', '/api/cockpit/ideas', { text });
        setCmdText('');
        onNotice(res.message || '已记录闪念');
      }
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  // Zero-modal 1-click daily launcher for one site; several go through the launch list
  const handleLaunchSite = async (projectId: string, forceOnLowQuota = false) => {
    setBusyId(`launch:${projectId}`);
    setQuotaRetryBanner(null);
    dropStaleLaunchKeys();
    try {
      const res = await cockpitReq<JarvisSiteLaunchResponse>('POST', '/api/cockpit/jarvis/launch-site', {
        projectIds: [projectId],
        agent: resolvedLaunchAgent,
        launchKeys: { [projectId]: claimLaunch(`site:${projectId}`, resolvedLaunchAgent, forceOnLowQuota).key },
        forceOnLowQuota,
      });
      const only = res.results[0];
      settleLaunch(`site:${projectId}`);
      if (only?.sessionId) {
        onNotice(only.status === 'already_running' ? `已有会话，未重复启动：${only.projectName}` : `已一键发车：${only.projectName}（${only.agent}）`);
        onOpenSession(only.sessionId);
        return;
      }
      onNotice(only?.message || '发车未产生新会话');
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'quota-low') {
        setQuotaRetryBanner({ message: err.message, projectId });
      } else {
        onNotice(err.message);
      }
    } finally {
      setBusyId(null);
    }
  };

  // Exactly what a 1-click launch submits, so a confirmation can be bound to it
  const resolvePlaybookParams = (pb: CockpitPlaybookView, params?: Record<string, unknown>): Record<string, unknown> => {
    const merged: Record<string, unknown> = {};
    for (const s of pb.paramsSchema) {
      if (params && params[s.name] !== undefined) merged[s.name] = params[s.name];
      else if (s.defaultValue !== undefined) merged[s.name] = s.defaultValue;
      else if (s.enum && s.enum.length > 0) merged[s.name] = s.enum[0];
    }
    return merged;
  };

  // Zero-modal 1-click playbook trigger (for site-review or read playbooks)
  const handleDirectPlaybookTrigger = async (
    pb: CockpitPlaybookView,
    params?: Record<string, unknown>,
    origin?: CockpitRunOrigin,
  ) => {
    setBusyId(`pb:${pb.id}`);
    try {
      const res = await cockpitReq<{ run?: CockpitRunView; session?: SessionInfo }>(
        'POST',
        `/api/cockpit/playbooks/${encodeURIComponent(pb.id)}/trigger`,
        {
          params: resolvePlaybookParams(pb, params),
          ...(pb.kind === 'cli_session' ? { agent: resolvedLaunchAgent } : {}),
          ...(origin ? { origin } : {}),
          ...(pb.riskLevel === 'write-local' ? { confirmed: true } : {}),
        },
        genIdempotencyKey(`jarvis-${pb.id}`),
      );
      onNotice(`已发车：${pb.name}`);
      const sid = res.run?.linkedSessionId ?? res.session?.id;
      if (sid) onOpenSession(sid);
    } catch (e) {
      const err = e as Error & { code?: string; extra?: { sessionId?: string } };
      if (err.code === 'action-already-running' && err.extra?.sessionId) {
        onNotice('该任务已在运行，正在切回会话');
        onOpenSession(err.extra.sessionId);
      } else if (err.code === 'quota-low') {
        openTriggerModal(pb, params, origin);
        setTriggerModal((cur) => (cur ? { ...cur, quotaError: err.message } : null));
      } else {
        onNotice(err.message);
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleSnoozeDecision = async ({ id, severity }: JarvisDecisionItem, mode: '4h' | 'tomorrow') => {
    setBusyId(`snooze:${id}`);
    setSnoozeMenuId(null);
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/jarvis/snooze', { id, mode, severity });
      onCockpitUpdated(next);
      // The server keeps a row that got worse after this screen was drawn
      const stillOpen = next.jarvis?.decisions.some((d) => d.id === id);
      onNotice(stillOpen ? '该事项已升级，未延后，仍需处理' : mode === '4h' ? '已延后 4 小时提醒' : '已延后至明天');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleUnsnoozeAll = async () => {
    setBusyId('unsnooze');
    try {
      const next = await cockpitReq<CockpitSnapshot>('DELETE', '/api/cockpit/jarvis/snooze');
      onCockpitUpdated(next);
      onNotice('已恢复全部延后事项');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleApprovalDecision = async (apr: CockpitApprovalView, decision: 'approve' | 'reject') => {
    setBusyId(`apr:${apr.approvalId}`);
    try {
      await cockpitReq(
        'POST',
        `/api/cockpit/approvals/${encodeURIComponent(apr.approvalId)}/decision`,
        {
          decision,
          runId: apr.runId,
          version: apr.version,
          contentSha256: apr.contentSha256,
          nonce: apr.nonce ?? '',
        },
        genIdempotencyKey(`apr-${apr.approvalId}-${decision}`),
      );
      onNotice(decision === 'approve' ? `已通过并执行：${apr.title}` : `已拒绝：${apr.title}`);
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCatchup = async (scheduleId: string, missedSlotKey: string) => {
    setBusyId(`catchup:${scheduleId}`);
    try {
      await cockpitReq(
        'POST',
        `/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/catchup`,
        { missedSlotKey },
        genIdempotencyKey(`catchup-${scheduleId}`),
      );
      onNotice('已补跑最新一次定时任务');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDismissMissed = async (scheduleId: string) => {
    setBusyId(`dismiss:${scheduleId}`);
    try {
      await cockpitReq(
        'POST',
        `/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/dismiss`,
        {},
        genIdempotencyKey(`dismiss-${scheduleId}`),
      );
      onNotice('已忽略本次错过提醒');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleResolveRun = async (runId: string, releaseLock: boolean) => {
    setBusyId(`resolve:${runId}`);
    try {
      await cockpitReq(
        'POST',
        `/api/cockpit/runs/${encodeURIComponent(runId)}/resolve`,
        { note: '桌面端已核查确认', releaseLock },
        genIdempotencyKey(`resolve-${runId}`),
      );
      onNotice('已标记核查并释放锁定');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReleaseTaintedLock = async (lockKeyHash: string) => {
    setBusyId(`lock:${lockKeyHash}`);
    try {
      await cockpitReq(
        'POST',
        `/api/cockpit/locks/${encodeURIComponent(lockKeyHash)}/release`,
        {},
        genIdempotencyKey(`lock-${lockKeyHash}`),
      );
      onNotice('已手动释放污染锁');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleTodo = async (todo: ButlerTodoItem) => {
    setBusyId(`todo:${todo.id}`);
    try {
      const res = await cockpitReq<{ todo: ButlerTodoItem; cockpit: CockpitSnapshot }>(
        'PATCH',
        `/api/cockpit/todos/${encodeURIComponent(todo.id)}`,
        { status: todo.status === 'done' ? 'open' : 'done' },
      );
      onCockpitUpdated(res.cockpit);
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleSnoozeTodo = async (todo: ButlerTodoItem) => {
    setBusyId(`todo:${todo.id}`);
    try {
      const res = await cockpitReq<{ todo: ButlerTodoItem; cockpit: CockpitSnapshot }>(
        'PATCH',
        `/api/cockpit/todos/${encodeURIComponent(todo.id)}`,
        { status: 'snoozed' },
      );
      onCockpitUpdated(res.cockpit);
      onNotice('已推迟至明天');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteTodo = async (todo: ButlerTodoItem) => {
    setBusyId(`todo:${todo.id}`);
    try {
      const res = await cockpitReq<{ ok: boolean; cockpit: CockpitSnapshot }>(
        'DELETE',
        `/api/cockpit/todos/${encodeURIComponent(todo.id)}`,
      );
      onCockpitUpdated(res.cockpit);
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newGroupName.trim();
    if (!name) return;
    setBusyId('grp:new');
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/groups', { name });
      onCockpitUpdated(next);
      setNewGroupName('');
      onNotice(`已新建分类：${name}`);
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRenameGroup = async (groupId: string) => {
    const name = editingGroupName.trim();
    if (!name) return;
    setBusyId(`grp:ren:${groupId}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>('PATCH', `/api/cockpit/groups/${encodeURIComponent(groupId)}`, { name });
      onCockpitUpdated(next);
      setEditingGroupId(null);
      onNotice(`已重命名为：${name}`);
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteGroup = async (groupId: string, groupName: string) => {
    setBusyId(`grp:del:${groupId}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>('DELETE', `/api/cockpit/groups/${encodeURIComponent(groupId)}`);
      onCockpitUpdated(next);
      onNotice(`已删除分类「${groupName}」`);
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleMoveGroupOrder = async (groupId: string, dir: -1 | 1) => {
    const ids = snap.groups.map((g) => g.id);
    const idx = ids.indexOf(groupId);
    if (idx < 0) return;
    const swap = idx + dir;
    if (swap < 0 || swap >= ids.length) return;
    [ids[idx], ids[swap]] = [ids[swap], ids[idx]];
    setBusyId(`grp:ord:${groupId}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/groups/reorder', { groupIds: ids });
      onCockpitUpdated(next);
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleAssignProjectGroup = async (projectId: string, targetGroupId: string) => {
    setBusyId(`grp:assign:${projectId}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/groups/assign', {
        projectId,
        groupId: targetGroupId,
      });
      onCockpitUpdated(next);
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const openTriggerModal = (
    pb: CockpitPlaybookView,
    preset?: Record<string, unknown>,
    origin?: CockpitRunOrigin,
  ) => {
    const projectParamField = pb.paramsSchema.find((s) => s.type === 'projectId');
    const isMultiProjectCli = pb.kind === 'cli_session' && Boolean(projectParamField);
    const groupProjects = pb.groupId
      ? projects.filter((p) => snap.projectLinks[p.id]?.groupId === pb.groupId)
      : [];
    const fallbackProjectId = groupProjects[0]?.id ?? projects[0]?.id ?? '';
    const values: Record<string, string | number | boolean> = {};
    for (const s of pb.paramsSchema) {
      if (preset && preset[s.name] !== undefined) values[s.name] = preset[s.name] as string | number | boolean;
      else if (s.defaultValue !== undefined) values[s.name] = s.defaultValue;
      else if (s.type === 'projectId') values[s.name] = fallbackProjectId;
      else if (s.enum && s.enum.length > 0) values[s.name] = s.enum[0];
      else if (s.type === 'boolean') values[s.name] = false;
      else values[s.name] = '';
    }
    const validIds = new Set(projects.map((p) => p.id));
    const selectedProjectIds = isMultiProjectCli
      ? typeof preset?.projectId === 'string' && validIds.has(preset.projectId)
        ? [preset.projectId]
        : fallbackProjectId
          ? [fallbackProjectId]
          : []
      : undefined;
    const defaultAgent: AgentKind | undefined =
      pb.kind === 'cli_session'
        ? pb.agent && (agents.length === 0 || agents.includes(pb.agent))
          ? pb.agent
          : resolvedLaunchAgent
        : undefined;
    setTriggerModal({
      playbook: pb,
      ...(defaultAgent ? { agent: defaultAgent } : {}),
      values,
      ...(selectedProjectIds ? { selectedProjectIds } : {}),
      ...(isMultiProjectCli ? { projectFilter: groupProjects.length > 0 ? 'group' : 'all' } : {}),
      perProjectAgents: {},
      showPerProjectAgent: false,
      ...(origin ? { origin } : {}),
      ...(typeof preset?.projectId === 'string' ? { originProjectId: preset.projectId } : {}),
      confirmed: pb.riskLevel !== 'write-local',
      forceOnLowQuota: false,
      idempotencyKey: genIdempotencyKey(`pb-${pb.id}`),
    });
  };

  const submitTrigger = async () => {
    if (!triggerModal) return;
    const {
      playbook,
      agent,
      values,
      selectedProjectIds,
      perProjectAgents,
      origin,
      originProjectId,
      confirmed,
      forceOnLowQuota,
      idempotencyKey,
    } = triggerModal;
    const projectParamField = playbook.paramsSchema.find((s) => s.type === 'projectId');
    const isMultiProjectCli = playbook.kind === 'cli_session' && Boolean(projectParamField);
    const chosenIds = isMultiProjectCli ? (selectedProjectIds ?? []) : [];
    if (isMultiProjectCli && chosenIds.length === 0) {
      setTriggerModal((cur) => (cur ? { ...cur, error: '请至少选择一个目标项目' } : null));
      return;
    }

    setBusyId(`pb:${playbook.id}`);
    try {
      const baseParams: Record<string, unknown> = {};
      for (const s of playbook.paramsSchema) {
        const v = values[s.name];
        if (s.type === 'number') baseParams[s.name] = Number(v);
        else if (s.type === 'boolean') baseParams[s.name] = Boolean(v);
        else if (v !== '' || s.required) baseParams[s.name] = String(v ?? '');
      }

      if (isMultiProjectCli && chosenIds.length >= 2 && projectParamField) {
        const items = chosenIds.map((pid) => ({
          params: { ...baseParams, [projectParamField.name]: pid },
          ...((perProjectAgents?.[pid] ?? agent) ? { agent: perProjectAgents?.[pid] ?? agent } : {}),
          origin: origin && originProjectId === pid ? origin : { kind: 'launcher' as const },
        }));
        const res = await cockpitReq<CockpitBatchTriggerResponse>(
          'POST',
          `/api/cockpit/playbooks/${encodeURIComponent(playbook.id)}/trigger-batch`,
          {
            items,
            ...(agent ? { agent } : {}),
            ...(playbook.riskLevel === 'write-local' && confirmed ? { confirmed: true } : {}),
            ...(forceOnLowQuota ? { forceOnLowQuota: true } : {}),
          },
          idempotencyKey,
        );
        setTriggerModal((cur) => (cur ? { ...cur, batchResult: res, error: undefined, quotaError: undefined } : null));
        onNotice(`批量发车完成：已启动 ${res.startedCount} 个`);
        return;
      }

      const params = { ...baseParams };
      let effectiveAgent = agent;
      let effectiveOrigin = origin;
      if (isMultiProjectCli && chosenIds.length === 1 && projectParamField) {
        const onlyPid = chosenIds[0];
        params[projectParamField.name] = onlyPid;
        if (perProjectAgents?.[onlyPid]) effectiveAgent = perProjectAgents[onlyPid];
        if (origin && originProjectId && onlyPid !== originProjectId) effectiveOrigin = { kind: 'launcher' };
      }
      const res = await cockpitReq<{ run?: CockpitRunView; session?: SessionInfo }>(
        'POST',
        `/api/cockpit/playbooks/${encodeURIComponent(playbook.id)}/trigger`,
        {
          params,
          ...(playbook.kind === 'cli_session' && effectiveAgent ? { agent: effectiveAgent } : {}),
          ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
          ...(playbook.riskLevel === 'write-local' && confirmed ? { confirmed: true } : {}),
          ...(forceOnLowQuota ? { forceOnLowQuota: true } : {}),
        },
        idempotencyKey,
      );
      setTriggerModal(null);
      onNotice(`已发车：${playbook.name}`);
      const sid = res.run?.linkedSessionId ?? res.session?.id;
      if (sid) onOpenSession(sid);
    } catch (e) {
      const err = e as Error & { code?: string; extra?: { sessionId?: string } };
      if (err.code === 'quota-low') {
        setTriggerModal((cur) => (cur ? { ...cur, quotaError: err.message, error: undefined } : null));
      } else {
        setTriggerModal((cur) =>
          cur
            ? {
                ...cur,
                error: err.message,
                conflictSessionId: err.code === 'action-already-running' ? err.extra?.sessionId : undefined,
              }
            : null,
        );
      }
    } finally {
      setBusyId(null);
    }
  };

  const decisionTotal =
    snap.pendingApprovals.length +
    missedSchedules.length +
    stalledRuns.length +
    orphanTaintedLocks.length +
    urgentAttention.length +
    jarvisDecisions.filter(isJarvisActionable).length;

  const foldedDoneCount = foldedSites.filter((x) => x.liveState === 'done').length;
  const foldedSummary = [
    foldedDoneCount > 0 ? `${foldedDoneCount} 站今日已跑` : '',
    foldedSites.length > foldedDoneCount ? `${foldedSites.length - foldedDoneCount} 站无需处理` : '',
  ].filter(Boolean).join(' · ');
  const studyItems = jarvis?.study ?? [];
  const reviewLaunch = jarvis?.reviewLaunch;
  const reviewPb = reviewLaunch?.playbookId ? playbooksById.get(reviewLaunch.playbookId) : undefined;
  const pluginBadges = jarvis?.pluginBadges ?? {};

  // CLI tasks offered in the launch list next to the sites: today's review plus due items that open a CLI session
  const launchTasks = new Map<string, { item: LaunchPickItem; pb: CockpitPlaybookView; params: Record<string, unknown> }>();
  const addLaunchTask = (pb: CockpitPlaybookView | undefined, raw: Record<string, unknown> | undefined, name: string, status: string, sub?: string) => {
    if (!pb || pb.kind !== 'cli_session' || pb.approvalOnly || pb.riskLevel === 'external') return;
    const params = resolvePlaybookParams(pb, raw);
    if (pb.paramsSchema.some((s) => s.required && (params[s.name] === undefined || params[s.name] === ''))) return;
    // Several due items often open the same session, which must start only once
    const key = `task:${pb.id}:${JSON.stringify(params)}`;
    const seen = launchTasks.get(key);
    if (seen) {
      seen.item.sub = [seen.item.sub, name].filter(Boolean).join('、');
      return;
    }
    launchTasks.set(key, { item: { key, kind: 'task', name, status, sub, preselected: false }, pb, params });
  };
  if (reviewLaunch) {
    addLaunchTask(
      reviewPb,
      reviewLaunch.projectId ? { projectId: reviewLaunch.projectId, ...reviewLaunch.playbookParams } : undefined,
      reviewLaunch.label,
      reviewLaunch.dueCount > 0 ? `${reviewLaunch.dueCount} 项到期` : '无到期',
      reviewLaunch.summary,
    );
  }
  for (const d of jarvisDecisions) {
    // Non-idempotent work keeps its own two-step confirmation in the inbox
    if (d.source === 'site-probe' || d.nonIdempotent || d.linkedSessionId || d.connectorId || !d.playbookId) continue;
    addLaunchTask(playbooksById.get(d.playbookId), d.playbookParams, d.title, d.badge ?? '待处理');
  }
  const launchItems: LaunchPickItem[] = [
    ...[...attentionSites, ...foldedSites].map((s) =>
      sitePickItem(s, attentionIdleSiteIds.includes(s.projectId), projectPrivacyAttr(projectsById.get(s.projectId))),
    ),
    ...[...launchTasks.values()].map((t) => t.item),
  ];

  const handleLaunchPicks = async (picks: LaunchPick[], forceOnLowQuota: boolean): Promise<LaunchOutcome> => {
    const sitePicks = picks.filter((p) => p.key.startsWith('site:')).map((p) => ({ ...p, projectId: p.key.slice('site:'.length) }));
    const taskPicks = picks.filter((p) => p.key.startsWith('task:'));
    const errors: Record<string, string> = {};
    let started = 0;
    let alreadyRunning = 0;
    let quotaLow = false;
    let firstSessionId: string | undefined;
    setBusyId('launch:batch');
    try {
      if (sitePicks.length > 0) {
        try {
          const res = await cockpitReq<JarvisSiteLaunchResponse>('POST', '/api/cockpit/jarvis/launch-site', {
            projectIds: sitePicks.map((p) => p.projectId),
            agents: Object.fromEntries(sitePicks.map((p) => [p.projectId, p.agent])),
            launchKeys: Object.fromEntries(sitePicks.map((p) => [p.projectId, claimLaunch(p.key, p.agent, forceOnLowQuota).key])),
            forceOnLowQuota,
          });
          started += res.startedCount;
          alreadyRunning += res.alreadyRunningCount;
          for (const r of res.results) {
            settleLaunch(`site:${r.projectId}`);
            if (r.status === 'failed') errors[`site:${r.projectId}`] = r.message || '启动失败';
            else if (r.status === 'started') firstSessionId ??= r.sessionId;
          }
        } catch (e) {
          // Refused as a whole, or the answer got lost: the tasks wait, and the kept keys stop a retry from starting a site twice
          const err = e as Error & { code?: string };
          return { remaining: picks.map((p) => p.key), message: err.message, quotaLow: err.code === 'quota-low' };
        }
      }
      for (const pick of taskPicks) {
        const task = launchTasks.get(pick.key);
        if (!task) {
          errors[pick.key] = '该任务已更新，请重新打开清单';
          continue;
        }
        const claim = claimLaunch(pick.key, pick.agent, forceOnLowQuota);
        try {
          const res = await cockpitReq<{ run?: CockpitRunView }>(
            'POST',
            `/api/cockpit/playbooks/${encodeURIComponent(task.pb.id)}/trigger`,
            {
              params: task.params,
              agent: pick.agent,
              origin: { kind: 'routine' },
              ...(task.pb.riskLevel === 'write-local' ? { confirmed: true } : {}),
              ...(claim.force ? { forceOnLowQuota: true } : {}),
            },
            claim.key,
          );
          // cockpitReq turns a cut-off body into {}: the task may have started, so its key has to stay
          if (!res.run) throw Object.assign(new Error('响应不完整，请重试'), { status: 200, code: 'bad-response' });
          settleLaunch(pick.key);
          started += 1;
          firstSessionId ??= res.run.linkedSessionId;
        } catch (e) {
          const err = e as Error & { code?: string };
          settleLaunch(pick.key, err);
          if (err.code === 'quota-low') quotaLow = true;
          errors[pick.key] =
            err.code === 'action-already-running'
              ? '该任务已有会话在运行，未重复启动'
              : err.code === 'idempotency-payload-mismatch' || err.code === 'idempotency-unknown-outcome'
                ? '上次请求已送达，可能已经启动。请先核对会话，再点发车会另开一个'
                : err.message;
        }
      }
    } finally {
      setBusyId(null);
    }
    const remaining = picks.map((p) => p.key).filter((key) => errors[key]);
    const summary = [
      started > 0 ? `已发车 ${started} 个` : '',
      alreadyRunning > 0 ? `已有会话，未重复启动 ${alreadyRunning} 个` : '',
      remaining.length > 0 ? `未启动 ${remaining.length} 个` : '',
    ].filter(Boolean).join(' · ');
    if (remaining.length === 0) {
      onNotice(summary || '发车完成');
      if (firstSessionId) onOpenSession(firstSessionId);
    }
    return { remaining, errors, message: summary, quotaLow };
  };

  const renderSiteRow = (site: JarvisLaunchpadSite) => {
    const isBusy = busyId === `launch:${site.projectId}` || busyId === 'launch:batch';
    const dotCls =
      site.probeStatus === 'alert' || site.liveState === 'failed'
        ? 'is-danger'
        : site.probeStatus === 'warn' || site.probeStatus === 'error' || site.liveState === 'needs_you' || site.liveState === 'review'
          ? 'is-warn'
          : site.liveState === 'running'
            ? 'is-info'
            : site.liveState === 'done' || site.probeStatus === 'green'
              ? 'is-ok'
              : 'is-muted';

    const statusTag = siteStatusText(site);
    const proj = projectsById.get(site.projectId);
    return (
      <div
        key={site.projectId}
        className={`jarvis-site-row ${site.probeStatus === 'alert' ? 'is-alert' : ''} ${site.liveState === 'running' ? 'is-running' : ''}`}
        data-testid={`jarvis-site-${site.projectId}`}
      >
        <span className={`jarvis-dot ${dotCls}`} aria-hidden="true" />
        <button
          type="button"
          className="jarvis-site-name"
          data-private={projectPrivacyAttr(proj)}
          title="打开项目"
          onClick={() => onOpenProject(site.projectId)}
        >
          {site.projectName}
        </button>
        <span className={`jarvis-chip ${dotCls}`}>{statusTag}</span>
        <span className="jarvis-site-sub" title={site.probeSummary || site.todayRule}>
          {site.probeSummary || site.todayRule}
        </span>
        <div className="jarvis-site-acts">
          {(site.liveState === 'running' || site.liveState === 'needs_you') && site.linkedSessionId ? (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              onClick={() => onOpenSession(site.linkedSessionId!)}
            >
              查看会话
            </button>
          ) : site.liveState === 'review' && site.linkedSessionId ? (
            <>
              {site.linkedTaskId && (
                <button
                  type="button"
                  className="butler-mini-btn is-accent"
                  onClick={() => void onApproveTask(site.linkedTaskId!)}
                >
                  通过
                </button>
              )}
              <button
                type="button"
                className="butler-mini-btn"
                onClick={() => onOpenSession(site.linkedSessionId!)}
              >
                去验收
              </button>
            </>
          ) : (
            <button
              type="button"
              className={`butler-mini-btn ${site.liveState === 'done' ? 'is-muted' : 'is-accent'}`}
              data-testid={`jarvis-launch-${site.projectId}`}
              disabled={isBusy}
              onClick={() => void handleLaunchSite(site.projectId)}
            >
              {isBusy ? '发车中…' : site.liveState === 'done' ? '再发' : '发车'}
            </button>
          )}
        </div>
      </div>
    );
  };

  const decisionRow = (d: JarvisDecisionItem): InboxRow => {
    const pb = d.playbookId ? playbooksById.get(d.playbookId) : undefined;
    // Bound to what the user read and what would be submitted: a collection or config reload may change either between the two clicks
    const confirmKey = JSON.stringify([d.id, d.title, d.detail, d.playbookId, pb && resolvePlaybookParams(pb, d.playbookParams)]);
    const isBusy = busyId === `snooze:${d.id}` || (pb ? busyId === `pb:${pb.id}` : false) || (d.projectId ? busyId === `launch:${d.projectId}` : false);
    const hasPlugin = Boolean(d.pluginId && plugins.some((p) => p.id === d.pluginId));
    const hasPrimary = Boolean(d.linkedSessionId || d.connectorId || pb || d.projectId);
    return {
      key: d.id,
      testId: `jarvis-decision-${d.id}`,
      tone: d.severity === 'info' ? 'muted' : d.severity,
      chip: d.badge,
      extraChip: d.nonIdempotent ? '非幂等' : undefined,
      title: d.title,
      detail: d.detail,
      acts: (
        <>
          {d.linkedSessionId ? (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              onClick={() => onOpenSession(d.linkedSessionId!)}
            >
              查看会话
            </button>
          ) : d.connectorId ? (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              disabled={busyId !== null}
              onClick={() => void handleRetryConnector(d.connectorId!)}
            >
              {busyId === `conn:${d.connectorId}` ? '采集中…' : '重试采集'}
            </button>
          ) : d.source === 'site-probe' && d.projectId ? (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              disabled={isBusy}
              onClick={() => void handleLaunchSite(d.projectId!)}
            >
              {d.launchLabel || '一键修复'}
            </button>
          ) : pb ? (
            d.nonIdempotent && confirmDecisionKey !== confirmKey ? (
              <button
                type="button"
                className="butler-mini-btn is-accent"
                disabled={isBusy}
                onClick={() => setConfirmDecisionKey(confirmKey)}
              >
                {d.launchLabel || '一键发车'}
              </button>
            ) : d.nonIdempotent ? (
              <span className="jarvis-snooze-inline">
                <button
                  type="button"
                  className="butler-mini-btn is-accent"
                  disabled={isBusy}
                  onClick={() => {
                    setConfirmDecisionKey(null);
                    void handleDirectPlaybookTrigger(pb, d.playbookParams, { kind: 'routine' });
                  }}
                >
                  确认执行
                </button>
                <button
                  type="button"
                  className="butler-mini-btn is-muted"
                  onClick={() => setConfirmDecisionKey(null)}
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="butler-mini-btn is-accent"
                disabled={isBusy}
                onClick={() => void handleDirectPlaybookTrigger(pb, d.playbookParams, { kind: 'routine' })}
              >
                {d.launchLabel || '一键发车'}
              </button>
            )
          ) : d.projectId ? (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              onClick={() => onOpenProject(d.projectId!)}
            >
              进项目
            </button>
          ) : null}

          {hasPlugin && d.pluginId && (
            <button
              type="button"
              className={`butler-mini-btn ${hasPrimary ? '' : 'is-accent'}`}
              title={d.pluginLabel || '打开看板'}
              onClick={() => openPluginAt(d.pluginId!, d.pluginRoute)}
            >
              {hasPrimary ? '看板' : d.pluginLabel || '打开看板'}
            </button>
          )}

          {snoozeMenuId === d.id ? (
            <span className="jarvis-snooze-inline">
              <button
                type="button"
                className="butler-mini-btn is-muted"
                disabled={isBusy}
                onClick={() => void handleSnoozeDecision(d, '4h')}
              >
                4h
              </button>
              <button
                type="button"
                className="butler-mini-btn is-muted"
                disabled={isBusy}
                onClick={() => void handleSnoozeDecision(d, 'tomorrow')}
              >
                明天
              </button>
              <button
                type="button"
                className="butler-mini-btn is-muted"
                onClick={() => setSnoozeMenuId(null)}
              >
                ×
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="butler-mini-btn is-muted"
              title="延后提醒"
              onClick={() => setSnoozeMenuId(d.id)}
            >
              延后
            </button>
          )}
        </>
      ),
    };
  };

  const sessionRow = (a: (typeof urgentAttention)[number] | (typeof staleReviewBacklog)[number], backlog = false): InboxRow => {
    const proj = projectsById.get(a.task.projectId);
    return {
      key: a.task.id,
      tone: backlog ? 'muted' : a.kind === 'needs_you' ? 'warn' : 'info',
      chip: a.kind === 'needs_you' ? '等你回复' : '待验收',
      project: { name: proj?.name ?? a.task.projectId, privacy: projectPrivacyAttr(proj) },
      title: a.task.title,
      titlePrivate: true,
      note: waitText(a.waitMs),
      detail: a.snippet,
      acts: (
        <>
          {a.kind === 'review' && (
            <button
              type="button"
              className={`butler-mini-btn ${backlog ? '' : 'is-accent'}`}
              onClick={() => void onApproveTask(a.task.id)}
            >
              直接通过
            </button>
          )}
          <button
            type="button"
            className={`butler-mini-btn ${a.kind === 'needs_you' ? 'is-accent' : ''}`}
            onClick={() => {
              if (a.session?.id) onOpenSession(a.session.id);
              else onOpenProject(a.task.projectId);
            }}
          >
            {a.kind === 'needs_you' ? '去处理' : '去验收'}
          </button>
        </>
      ),
    };
  };

  const inboxGroups: Array<{ id: InboxGroupId; rows: InboxRow[] }> = [
    {
      id: 'fault' as const,
      rows: [
        ...stalledRuns.map((r): InboxRow => ({
          key: r.runId,
          tone: 'urgent',
          chip: '运行异常',
          title: r.playbookName,
          detail: r.error || '服务中断后结果未知，已暂停自动重试',
          acts: (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              disabled={busyId === `resolve:${r.runId}`}
              onClick={() => void handleResolveRun(r.runId, true)}
            >
              核查并解锁
            </button>
          ),
        })),
        ...orphanTaintedLocks.map((l): InboxRow => ({
          key: l.lockKeyHash,
          tone: 'urgent',
          chip: '残留锁',
          title: l.label || l.lockKeyHash.slice(0, 10),
          acts: (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              disabled={busyId === `lock:${l.lockKeyHash}`}
              onClick={() => void handleReleaseTaintedLock(l.lockKeyHash)}
            >
              释放锁
            </button>
          ),
        })),
        ...missedSchedules.map((sch): InboxRow => ({
          key: sch.id,
          tone: 'warn',
          chip: '错过计划',
          title: sch.name,
          note: `错过 ${sch.missed!.missedCount} 次`,
          detail: sch.missed!.reason === 'runner-busy' ? '原因：通道忙' : '原因：休眠或重启',
          acts: (
            <>
              <button
                type="button"
                className="butler-mini-btn is-accent"
                disabled={busyId === `catchup:${sch.id}`}
                onClick={() => void handleCatchup(sch.id, sch.missed!.latestSlotKey)}
              >
                补跑最新
              </button>
              <button
                type="button"
                className="butler-mini-btn is-muted"
                disabled={busyId === `dismiss:${sch.id}`}
                onClick={() => void handleDismissMissed(sch.id)}
              >
                忽略
              </button>
            </>
          ),
        })),
        ...jarvisDecisions.filter((d) => decisionGroup(d) === 'fault').map(decisionRow),
      ],
    },
    { id: 'session' as const, rows: urgentAttention.map((a) => sessionRow(a)) },
    ...(['due', 'radar', 'routine'] as const).map((id) => ({
      id,
      rows: jarvisDecisions.filter((d) => decisionGroup(d) === id).map(decisionRow),
    })),
    { id: 'backlog' as const, rows: showStaleReviews ? staleReviewBacklog.map((a) => sessionRow(a, true)) : [] },
  ].filter((g) => g.rows.length > 0);

  const renderInboxRow = (r: InboxRow) => {
    const open = Boolean(expandedDetailIds[r.key]);
    const chipCls = r.tone === 'urgent' ? 'is-danger' : r.tone === 'warn' ? 'is-warn' : r.tone === 'info' ? 'is-info' : 'is-muted';
    return (
      <div key={r.key} className={`jarvis-inbox-row is-${r.tone} ${open ? 'is-open' : ''}`} data-testid={r.testId}>
        <button
          type="button"
          className="jarvis-inbox-main"
          aria-expanded={open}
          title={open ? '收起' : r.titlePrivate ? '展开全文' : [r.title, r.detail].filter(Boolean).join('\n')}
          onClick={() => setExpandedDetailIds((prev) => ({ ...prev, [r.key]: !open }))}
        >
          {r.chip && <span className={`jarvis-chip ${chipCls}`}>{r.chip}</span>}
          {r.extraChip && <span className="jarvis-chip is-danger">{r.extraChip}</span>}
          {r.project && (
            <span className="butler-proj-tag" data-private={r.project.privacy}>
              {r.project.name}
            </span>
          )}
          <strong className="jarvis-inbox-title" data-private={r.titlePrivate ? '' : undefined}>{r.title}</strong>
          {!open && r.detail && <span className="jarvis-inbox-sub" data-private={r.titlePrivate ? '' : undefined}>{r.detail}</span>}
          {r.note && <span className="butler-wait butler-num">{r.note}</span>}
        </button>
        <div className="jarvis-inbox-acts">{r.acts}</div>
        {open && r.detail && <p className="jarvis-inbox-detail" data-private={r.titlePrivate ? '' : undefined}>{r.detail}</p>}
      </div>
    );
  };

  const renderMetrics = (metrics: readonly CockpitCardMetric[], quiet = false) => (
    <dl className="jarvis-metrics">
      {metrics.map((m, i) => (
        <div key={`${i}:${m.label}`} className={`jarvis-metric ${!quiet && m.tone ? `is-${m.tone}` : ''}`} title={`${m.label}：${m.value}`}>
          <dt>{m.label}</dt>
          <dd className="butler-num">{m.value}</dd>
        </div>
      ))}
    </dl>
  );

  return (
    <section
      className="jarvis-root"
      data-testid="cockpit-view"
      aria-label={snap.assistantName || '贾维斯'}
      style={{ display: visible ? 'flex' : 'none' }}
    >
      {/* Fused Sub-Tab Navigation Bar (Overview + Local Domain Plugins) */}
      <header className="jarvis-subbar">
        <div className="jarvis-subtabs" role="tablist" aria-label="贾维斯子视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'overview'}
            className={`jarvis-subtab ${activeSubTab === 'overview' ? 'is-on' : ''}`}
            data-testid="jarvis-subtab-overview"
            onClick={() => {
              setPluginErr(null);
              setActiveSubTab('overview');
            }}
          >
            <OverviewIcon />
            <span>今日决策</span>
            {decisionTotal > 0 && <span className="jarvis-subbadge is-warn butler-num">{decisionTotal}</span>}
          </button>

          {plugins.map((p) => {
            const on = activeSubTab === p.id;
            // Quiet plugins never display status dots or counts
            const badge = p.quiet ? undefined : pluginBadges[p.id];
            const showDot = !p.quiet && p.hasService && (p.serviceState === 'crashed' || p.serviceState === 'starting');
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={on}
                className={`jarvis-subtab ${on ? 'is-on' : ''}`}
                data-testid={`plugin-tab-${p.id}`}
                title={p.description ? `${p.name} — ${p.description}` : p.name}
                onClick={() => openPluginAt(p.id)}
              >
                {showDot && <span className={`plugin-dot ${stateDotClass(p)}`} aria-hidden="true" />}
                <PluginIcon icon={p.icon} />
                <span>{pluginShortLabel(p)}</span>
                {badge && badge.count > 0 && (
                  <span className={`jarvis-subbadge is-${badge.tone === 'danger' ? 'danger' : 'warn'} butler-num`}>
                    {badge.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Context-aware right toolbar */}
        {activeSubTab === 'overview' ? (
          <div className="jarvis-subbar-acts">
            {launchpadSites.some((s) => s.hasProbeScript) && (
              <button
                type="button"
                className="plugin-act-btn"
                data-testid="jarvis-run-probes-btn"
                disabled={busyId !== null || Boolean(jarvis?.probesRunning)}
                onClick={() => void handleRunProbes()}
                title="零 Token 并发运行所有站点的只读探针"
              >
                {busyId === 'probes' || jarvis?.probesRunning ? '探针运行中…' : '预跑探针'}
              </button>
            )}
            <button
              type="button"
              className="plugin-act-btn"
              data-testid="cockpit-refresh-connectors"
              disabled={busyId !== null}
              onClick={() => void handleRefreshAll()}
            >
              {busyId === 'sync' ? '同步中…' : '刷新'}
            </button>
            <button
              type="button"
              className="plugin-act-btn"
              onClick={() => setDrawer({ kind: 'runs' })}
            >
              运行记录 <span className="butler-num">{snap.runs.length}</span>
            </button>
            <button
              type="button"
              className="plugin-act-btn"
              data-testid="butler-open-projects-drawer"
              onClick={() => setDrawer({ kind: 'projects' })}
            >
              全部项目 <span className="butler-num">{totalRegisteredCount}</span>
            </button>
            <button
              type="button"
              className="plugin-act-btn"
              disabled={busyId !== null}
              onClick={() => void handleReload()}
            >
              重载
            </button>
          </div>
        ) : activePlugin ? (
          <div className="jarvis-subbar-acts">
            <span className="plugin-hub-status" title={activePlugin.serviceError || activePlugin.url}>
              <span
                className={`plugin-dot ${activePlugin.quiet ? 'is-muted' : stateDotClass(activePlugin)}`}
                aria-hidden="true"
              />
              <span>{stateLabel(activePlugin)}</span>
            </span>
            <button
              type="button"
              className="plugin-act-btn"
              disabled={!isPluginReady(activePlugin)}
              onClick={() => refreshPluginFrame(activePlugin.id)}
            >
              刷新
            </button>
            {activePlugin.hasService && (
              <button
                type="button"
                className="plugin-act-btn"
                disabled={busyId !== null}
                onClick={() => {
                  const ready = isPluginReady(activePlugin);
                  const ep = ready
                    ? `/api/cockpit/plugins/${encodeURIComponent(activePlugin.id)}/restart`
                    : `/api/cockpit/plugins/${encodeURIComponent(activePlugin.id)}/start`;
                  void runPluginPost(ep, `${ready ? 'restart' : 'start'}:${activePlugin.id}`).then(() => {
                    refreshPluginFrame(activePlugin.id);
                  });
                }}
              >
                {busyId?.endsWith(`:${activePlugin.id}`)
                  ? '处理中…'
                  : isPluginReady(activePlugin)
                    ? '重启服务'
                    : '启动服务'}
              </button>
            )}
            <a
              className="plugin-act-btn"
              href={buildPluginUrl(activePlugin.url, pluginRoutes[activePlugin.id])}
              target="_blank"
              rel="noreferrer"
            >
              新窗口 ↗
            </a>
            <button
              type="button"
              className="plugin-act-btn"
              disabled={busyId !== null}
              onClick={() => void handleReload()}
            >
              重载插件
            </button>
          </div>
        ) : null}
      </header>

      {pendingPluginDispatch && (
        <div className="plugin-hub-alert" role="alert" data-testid="jarvis-plugin-dispatch-confirm">
          <span>
            来自「{pendingPluginDispatch.pluginName}」的发车请求 → {pendingPluginDispatch.projectName}（{pendingPluginDispatch.agent}）：
            {pendingPluginDispatch.prompt.slice(0, 120)}
            {pendingPluginDispatch.prompt.length > 120 ? '…' : ''}
          </span>
          <div className="jarvis-banner-acts">
            <button
              type="button"
              className="butler-mini-btn is-accent"
              onClick={() => {
                const req = pendingPluginDispatch;
                setPendingPluginDispatch(null);
                void onQuickCreateTask(req.projectId, req.agent, req.prompt);
              }}
            >
              确认拉起
            </button>
            <button
              type="button"
              className="butler-mini-btn is-muted"
              onClick={() => setPendingPluginDispatch(null)}
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {pluginErr && activeSubTab !== 'overview' && (
        <div className="plugin-hub-alert" role="alert">
          <span>{pluginErr}</span>
          <button type="button" className="plugin-act-btn" onClick={() => setPluginErr(null)}>
            关闭
          </button>
        </div>
      )}

      {/* SUB-TAB 0: Converged Decision-First Jarvis Desk */}
      <div
        className="jarvis-desk-scroll"
        style={{ display: activeSubTab === 'overview' ? 'block' : 'none' }}
      >
        <div className="jarvis-shell">
          {/* Band 0: Calm Executive Header & 1-Line Capture */}
          <div className="jarvis-hero" data-testid="butler-brief">
            <div className="jarvis-hero-title">
              <h1>{snap.briefing.greeting}</h1>
              <span className="butler-date">{fmtShortDate(now, snap.timezone)}</span>
              <span className={`jarvis-headline ${jarvis?.allClear ? 'is-clear' : ''}`}>
                {jarvis?.headline || snap.briefing.headline}
              </span>
            </div>

            <form className="jarvis-capture" data-testid="butler-cmdbar" onSubmit={(e) => void handleCommandSubmit(e)}>
              <div className="butler-cmd-modes" role="radiogroup" aria-label="快捷记录">
                <button
                  type="button"
                  className={`butler-mode-btn ${cmdMode === 'todo' ? 'on' : ''}`}
                  onClick={() => setCmdMode('todo')}
                >
                  待办
                </button>
                <button
                  type="button"
                  className={`butler-mode-btn ${cmdMode === 'idea' ? 'on' : ''}`}
                  onClick={() => setCmdMode('idea')}
                >
                  闪念
                </button>
              </div>
              <input
                type="text"
                className="butler-cmd-input"
                data-testid="butler-cmd-input"
                value={cmdText}
                onChange={(e) => setCmdText(e.target.value)}
                placeholder={cmdMode === 'todo' ? '记一条今日待办，Enter 入列…' : '随手记一条闪念，静默留存…'}
                maxLength={cmdMode === 'idea' ? 1000 : 240}
              />
              {cmdMode === 'todo' && projects.length > 0 && (
                <select
                  className="butler-cmd-select"
                  aria-label="关联项目"
                  value={cmdProjectId}
                  onChange={(e) => setCmdProjectId(e.target.value)}
                >
                  <option value="">不关联项目</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="submit"
                className="btn primary butler-cmd-submit"
                data-testid="butler-cmd-submit"
                disabled={busyId === 'cmd' || !cmdText.trim()}
              >
                {busyId === 'cmd' ? '保存中' : cmdMode === 'todo' ? '加入' : '记下'}
              </button>
            </form>
          </div>

          {snap.configError && (
            <div className="butler-banner is-danger" role="alert">
              <span>{snap.configError}</span>
            </div>
          )}
          {snap.configWarnings.length > 0 && (
            <div className="butler-banner is-warn">
              <span>
                配置提示：{snap.configWarnings[0]}
                {snap.configWarnings.length > 1 ? `（另有 ${snap.configWarnings.length - 1} 条）` : ''}
              </span>
            </div>
          )}
          {quotaRetryBanner && (
            <div className="butler-banner is-warn" role="alert">
              <span>{quotaRetryBanner.message}</span>
              <div className="jarvis-banner-acts">
                <button
                  type="button"
                  className="butler-mini-btn is-accent"
                  onClick={() => void handleLaunchSite(quotaRetryBanner.projectId, true)}
                >
                  仍要强行发车
                </button>
                <button
                  type="button"
                  className="butler-mini-btn is-muted"
                  onClick={() => setQuotaRetryBanner(null)}
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {/* Band 1: today's numbers from every source */}
          <section className="jarvis-pulse" data-testid="jarvis-pulse" aria-label="今日数据">
            <div className="jarvis-sec-head">
              <div className="jarvis-sec-title">
                <h2>今日数据</h2>
                {pulseUpdatedAt > 0 && <span className="butler-muted butler-num">更新于 {fmtStamp(pulseUpdatedAt, now)}</span>}
                {pulseStaleCount > 0 && !collecting && (
                  <span className="jarvis-chip is-warn">{pulseStaleCount} 个来源已过期</span>
                )}
                {collectError && <span className="jarvis-chip is-danger" title={collectError}>采集失败</span>}
              </div>
              {enabledConnectors.length > 0 && (
                <button
                  type="button"
                  className="butler-link-btn"
                  data-testid="jarvis-collect-btn"
                  disabled={collecting}
                  onClick={() => void collectData(true)}
                >
                  {collecting ? '采集中…' : '立即采集'}
                </button>
              )}
            </div>
            <div className="jarvis-tiles">
              <div className="jarvis-tile">
                <div className="jarvis-tile-head">
                  <span className="jarvis-tile-name">工作台</span>
                  <span className="jarvis-tile-time">实时</span>
                </div>
                {renderMetrics(workbenchMetrics)}
              </div>
              {snap.quotaPools.length > 0 && (
                <div className="jarvis-tile" data-testid="jarvis-pulse-quota">
                  <div className="jarvis-tile-head">
                    <span className="jarvis-tile-name">订阅额度</span>
                    <span className="jarvis-tile-time">已用</span>
                  </div>
                  {renderMetrics(
                    snap.quotaPools.slice(0, 6).map((q) => ({
                      label: q.poolLabel,
                      value: q.expired ? '已重置' : `${Math.round(q.usedPercent)}%`,
                      ...(q.expired || q.status === 'ok' ? {} : { tone: q.status === 'depleted' ? ('danger' as const) : ('warn' as const) }),
                    })),
                  )}
                </div>
              )}
              {pulseSources.map((p) => (
                <div
                  key={`${p.sourceId}:${p.cardId}`}
                  className={`jarvis-tile is-link ${p.stale && !p.quiet ? 'is-stale' : ''}`}
                  data-testid={`jarvis-pulse-${p.cardId}`}
                >
                  <div className="jarvis-tile-head">
                    <button
                      type="button"
                      className="jarvis-tile-name"
                      title={`查看「${p.label}」明细`}
                      onClick={() => setDrawer({ kind: 'card', sourceId: p.sourceId, cardId: p.cardId })}
                    >
                      {p.label}
                    </button>
                    {p.updatedAt && (
                      <span className="jarvis-tile-time butler-num" title={p.stale ? '数据已过期' : '最近更新'}>
                        {fmtStamp(p.updatedAt, now)}
                        {p.stale && !p.quiet ? ' 已过期' : ''}
                      </span>
                    )}
                    {p.pluginId && plugins.some((x) => x.id === p.pluginId) && (
                      <button
                        type="button"
                        className="jarvis-tile-open"
                        title={p.pluginLabel || '打开看板'}
                        aria-label={`${p.label}：${p.pluginLabel || '打开看板'}`}
                        onClick={() => openPluginAt(p.pluginId!, p.pluginRoute)}
                      >
                        ↗
                      </button>
                    )}
                  </div>
                  {renderMetrics(p.metrics, p.quiet)}
                </div>
              ))}
            </div>
          </section>

          <div className="jarvis-cols">
          <div className="jarvis-col">
          {/* Band 2: what needs the user now */}
          <section className="jarvis-sec" data-testid="butler-decisions">
            <div className="jarvis-sec-head">
              <div className="jarvis-sec-title">
                <h2>要你处理</h2>
                {decisionTotal > 0 && <span className="butler-count butler-num">{decisionTotal}</span>}
              </div>
              <div className="jarvis-sec-meta">
                {(jarvis?.snoozedCount ?? 0) > 0 && (
                  <button
                    type="button"
                    className="butler-link-btn"
                    disabled={busyId === 'unsnooze'}
                    onClick={() => void handleUnsnoozeAll()}
                  >
                    已延后 {jarvis!.snoozedCount} 项 · 恢复
                  </button>
                )}
                {staleReviewBacklog.length > 0 && (
                  <button
                    type="button"
                    className="butler-link-btn"
                    onClick={() => setShowStaleReviews((v) => !v)}
                  >
                    {showStaleReviews ? '收起历史积压' : `历史待验收 (${staleReviewBacklog.length})`}
                  </button>
                )}
              </div>
            </div>

            {snap.pendingApprovals.length === 0 && inboxGroups.length === 0 ? (
              <div className="jarvis-clear-strip">
                <span className="jarvis-dot is-ok" aria-hidden="true" />
                <span>没有要你处理的事。</span>
              </div>
            ) : (
              <div className="jarvis-inbox-list">
                {/* 1a. Pending Irreversible Approvals */}
                {snap.pendingApprovals.map((apr) => {
                  const expanded = Boolean(expandedApprovalIds[apr.approvalId]);
                  const isBusy = busyId === `apr:${apr.approvalId}`;
                  return (
                    <div
                      key={apr.approvalId}
                      className="butler-approval-item"
                      data-testid={`approval-card-${apr.approvalId}`}
                    >
                      <div className="butler-approval-top">
                        <div className="butler-approval-title-row">
                          <span className={`jarvis-chip ${apr.riskLevel === 'external' ? 'is-danger' : 'is-warn'}`}>
                            {RISK_LABEL[apr.riskLevel] ?? apr.riskLevel}
                          </span>
                          <strong>{apr.title}</strong>
                          {apr.targetLabel && <span className="butler-muted">{apr.targetLabel}</span>}
                        </div>
                        <span className="butler-ttl butler-num">剩余 {fmtCountdown(apr.expiresAt, now)}</span>
                      </div>
                      <p className="butler-desc">{apr.summary}</p>
                      <div className="butler-meta-row">
                        <span className="butler-mono">SHA {apr.contentSha256.slice(0, 12)}</span>
                        <span>v{apr.version} · {apr.artifacts.length} 份受审产物</span>
                        <button
                          type="button"
                          className="butler-link-btn"
                          onClick={() => setExpandedApprovalIds((p) => ({ ...p, [apr.approvalId]: !expanded }))}
                        >
                          {expanded ? '收起预览' : '查看受审产物'}
                        </button>
                      </div>
                      {expanded && (
                        <div className="butler-artifacts jarvis-artifact-scroll">
                          {apr.artifacts.map((art) => (
                            <div key={art.id} className="butler-artifact">
                              <div className="butler-artifact-head">
                                <span>{art.label} ({art.relPath})</span>
                                <span className="butler-num">{art.sizeBytes} B</span>
                              </div>
                              <pre className="butler-artifact-pre">{art.previewText}</pre>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="butler-row-actions">
                        {confirmingApprovalId === apr.approvalId ? (
                          <>
                            <button
                              type="button"
                              className="btn primary"
                              disabled={isBusy}
                              onClick={() => {
                                setConfirmingApprovalId(null);
                                void handleApprovalDecision(apr, 'approve');
                              }}
                            >
                              {isBusy ? '执行中…' : '确认产物无误并执行'}
                            </button>
                            <button
                              type="button"
                              className="btn ghost"
                              disabled={isBusy}
                              onClick={() => setConfirmingApprovalId(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn primary"
                              disabled={isBusy}
                              onClick={() => {
                                setExpandedApprovalIds((p) => ({ ...p, [apr.approvalId]: true }));
                                setConfirmingApprovalId(apr.approvalId);
                              }}
                            >
                              {isBusy ? '执行中…' : '通过并执行'}
                            </button>
                            <button
                              type="button"
                              className="btn ghost"
                              disabled={isBusy}
                              onClick={() => void handleApprovalDecision(apr, 'reject')}
                            >
                              拒绝
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}

                {/* 1b. Everything else, one line each, grouped by type */}
                {inboxGroups.map((g) => {
                  const all = Boolean(openGroups[g.id]);
                  const hidden = g.rows.length - INBOX_GROUP_LIMIT;
                  return (
                    <div key={g.id} className={`jarvis-group is-${g.id}`} data-testid={`jarvis-group-${g.id}`}>
                      <div className="jarvis-group-label">
                        <span>{INBOX_GROUP_LABEL[g.id]}</span>
                        <span className="butler-num">{g.rows.length}</span>
                      </div>
                      <div className="jarvis-group-rows">
                        {(all ? g.rows : g.rows.slice(0, INBOX_GROUP_LIMIT)).map(renderInboxRow)}
                        {hidden > 0 && (
                          <button
                            type="button"
                            className="butler-link-btn butler-expand-link"
                            onClick={() => setOpenGroups((p) => ({ ...p, [g.id]: !all }))}
                          >
                            {all ? '收起' : `展开其余 ${hidden} 项`}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Band 3: Personal Todos (compact, collapsed when quiet) */}
          <section className="jarvis-sec jarvis-todos-sec" data-testid="butler-todos">
            <div className="jarvis-sec-head">
              <div className="jarvis-sec-title">
                <h2>今日待办</h2>
                {openTodos.length > 0 && <span className="butler-count butler-num">{openTodos.length}</span>}
              </div>
              {closedTodos.length > 0 && (
                <button
                  type="button"
                  className="butler-link-btn"
                  onClick={() => setShowClosedTodos((v) => !v)}
                >
                  {showClosedTodos ? '收起已完成' : `已完成 / 已推迟 (${closedTodos.length})`}
                </button>
              )}
            </div>

            {openTodos.length === 0 ? (
              <div className="butler-empty-line">暂无待办，在顶部输入即可添加。</div>
            ) : (
              <div className="butler-action-list">
                {openTodos.map((todo) => {
                  const proj = todo.projectId ? projectsById.get(todo.projectId) : undefined;
                  const pb = todo.playbookId ? playbooksById.get(todo.playbookId) : undefined;
                  return (
                    <div key={todo.id} className="butler-action-row" data-testid={`butler-todo-${todo.id}`}>
                      <button
                        type="button"
                        className="butler-check-btn"
                        aria-label={`完成待办：${todo.title}`}
                        disabled={busyId === `todo:${todo.id}`}
                        onClick={() => void handleToggleTodo(todo)}
                      >
                        <span className="butler-check-circle" />
                      </button>
                      <div className="butler-action-body">
                        <div className="butler-action-line1">
                          <span className="butler-action-title">{todo.title}</span>
                          {proj && (
                            <button
                              type="button"
                              className="butler-proj-tag is-clickable"
                              data-private={projectPrivacyAttr(proj)}
                              onClick={() => onOpenProject(proj.id)}
                            >
                              {proj.name}
                            </button>
                          )}
                        </div>
                        {todo.note && <p className="butler-action-sub">{todo.note}</p>}
                      </div>
                      <div className="butler-action-btns">
                        {pb && (
                          <button
                            type="button"
                            className="butler-mini-btn is-accent"
                            onClick={() =>
                              openTriggerModal(
                                pb,
                                { ...(todo.projectId ? { projectId: todo.projectId } : {}), ...(todo.playbookParams ?? {}) },
                                { kind: 'todo', todoId: todo.id },
                              )
                            }
                          >
                            发车
                          </button>
                        )}
                        <button
                          type="button"
                          className="butler-mini-btn is-muted"
                          disabled={busyId === `todo:${todo.id}`}
                          onClick={() => void handleSnoozeTodo(todo)}
                        >
                          明天
                        </button>
                        <button
                          type="button"
                          className="butler-mini-btn is-muted"
                          disabled={busyId === `todo:${todo.id}`}
                          onClick={() => void handleDeleteTodo(todo)}
                        >
                          删
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {showClosedTodos && closedTodos.length > 0 && (
              <div className="butler-todo-list is-closed">
                {closedTodos.map((todo) => (
                  <div key={todo.id} className="butler-todo-row is-done">
                    <button
                      type="button"
                      className="butler-check-btn"
                      aria-label={`恢复待办：${todo.title}`}
                      onClick={() => void handleToggleTodo(todo)}
                    >
                      <span className={`butler-check-circle ${todo.status === 'done' ? 'is-checked' : ''}`} />
                    </button>
                    <div className="butler-todo-body">
                      <span className="butler-todo-title">{todo.title}</span>
                      {todo.closedBy === 'auto' && <span className="butler-muted">自动完成</span>}
                      {todo.status === 'snoozed' && todo.snoozeUntilDate && (
                        <span className="butler-muted">推迟至 {todo.snoozeUntilDate}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="butler-mini-btn is-muted"
                      onClick={() => void handleDeleteTodo(todo)}
                    >
                      删
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
          </div>

          <div className="jarvis-col">
          {/* Band 4: one-click site launches and reviews */}
          {(launchpadSites.length > 0 || reviewLaunch || triggerablePlaybooks.length > 0) && (
            <section className="jarvis-sec" data-testid="jarvis-launchpad">
              <div className="jarvis-sec-head">
                <div className="jarvis-sec-title">
                  <h2>一键发车台</h2>
                  {launchpadSites.length > 0 && (
                    <span className="butler-muted butler-num">
                      {attentionSites.length} 站待处理 / 共 {launchpadSites.length} 站
                    </span>
                  )}
                </div>
                <div className="jarvis-sec-meta">
                  {agents.length > 1 && launchpadSites.length > 0 && (
                    <div className="jarvis-agent-switch" role="radiogroup" aria-label="默认发车 CLI">
                      {agents.slice(0, 4).map((a) => (
                        <button
                          key={a}
                          type="button"
                          className={`jarvis-agent-pill ${resolvedLaunchAgent === a ? 'is-on' : ''}`}
                          onClick={() => setAndSaveLaunchAgent(a)}
                        >
                          {a}
                        </button>
                      ))}
                    </div>
                  )}
                  {launchItems.filter((i) => !i.blocked).length >= 2 && (
                    <button
                      type="button"
                      className="btn primary jarvis-batch-btn"
                      data-testid="jarvis-batch-launch-btn"
                      disabled={busyId !== null}
                      onClick={() => setShowLaunchPicker(true)}
                    >
                      {attentionIdleSiteIds.length > 0 ? `选择发车 (${attentionIdleSiteIds.length})` : '选择发车'}
                    </button>
                  )}
                </div>
              </div>

              {attentionSites.length > 0 && (
                <div className="jarvis-site-grid">
                  {attentionSites.map(renderSiteRow)}
                </div>
              )}

              {foldedSites.length > 0 && (
                <div className="jarvis-green-fold">
                  <button
                    type="button"
                    className="jarvis-green-toggle"
                    data-testid="jarvis-green-toggle"
                    onClick={() => setShowGreenSites((v) => !v)}
                  >
                    <span className="jarvis-dot is-ok" aria-hidden="true" />
                    <span>
                      {foldedSummary}
                    </span>
                    <span className="jarvis-green-chevron">
                      {showGreenSites ? '收起 ▾' : '展开 ▸'}
                    </span>
                  </button>
                  {showGreenSites && (
                    <div className="jarvis-site-grid is-folded-list">
                      {foldedSites.map(renderSiteRow)}
                    </div>
                  )}
                </div>
              )}

              {/* Review 1-Click Strip */}
              {reviewLaunch && (
                <div className="jarvis-review-strip" data-testid="jarvis-review-strip">
                  <div className="jarvis-review-info">
                    <span
                      className={`jarvis-dot ${reviewLaunch.dueCount > 0 || reviewLaunch.readyExperimentsCount > 0 ? 'is-warn' : 'is-ok'}`}
                      aria-hidden="true"
                    />
                    <strong>{reviewLaunch.label}</strong>
                    <span className="butler-muted">{reviewLaunch.summary}</span>
                  </div>
                  <div className="jarvis-site-acts">
                    {reviewPb && (
                      <button
                        type="button"
                        className="butler-mini-btn is-accent"
                        data-testid="jarvis-review-launch-btn"
                        disabled={busyId === `pb:${reviewPb.id}`}
                        onClick={() =>
                          void handleDirectPlaybookTrigger(
                            reviewPb,
                            reviewLaunch.projectId ? { projectId: reviewLaunch.projectId, ...reviewLaunch.playbookParams } : undefined,
                            { kind: 'routine' },
                          )
                        }
                      >
                        {busyId === `pb:${reviewPb.id}` ? '启动中…' : '发车复盘'}
                      </button>
                    )}
                    {reviewLaunch.pluginId && plugins.some((p) => p.id === reviewLaunch.pluginId) && (
                      <button
                        type="button"
                        className="butler-mini-btn"
                        onClick={() => openPluginAt(reviewLaunch.pluginId!, reviewLaunch.pluginRoute)}
                      >
                        {reviewLaunch.pluginLabel || '看详情'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Fallback Playbook Chips for minimal/custom configs without daily-checklist sites */}
              {launchpadSites.length === 0 && triggerablePlaybooks.length > 0 && (
                <div className="jarvis-pb-chips">
                  {triggerablePlaybooks.slice(0, 6).map((pb) => (
                    <button
                      key={pb.id}
                      type="button"
                      className="butler-mini-btn"
                      data-testid={`playbook-btn-${pb.id}`}
                      onClick={() => openTriggerModal(pb, undefined, { kind: 'launcher' })}
                    >
                      {pb.name}
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Band 5: Serene Sanctuary Study Slot (ZERO badges / ZERO streaks) */}
          {studyItems.length > 0 && (
            <section className="jarvis-sanctuary" data-testid="jarvis-sanctuary" aria-label="静谧学习">
              <div className="jarvis-sanctuary-head">
                <h2>静谧学习</h2>
                <span className="jarvis-sanctuary-note">无打卡压力 · 随时接续上次进度</span>
              </div>
              <div className="jarvis-sanctuary-grid">
                {studyItems.map((st) => {
                  const hasKbPlugin = Boolean(st.pluginId && plugins.some((p) => p.id === st.pluginId));
                  return (
                    <div key={st.id} className="jarvis-study-card" data-testid={`jarvis-study-${st.id}`}>
                      <div className="jarvis-study-info">
                        <span className="jarvis-study-label">{st.label}</span>
                        <strong className="jarvis-study-title">{st.title}</strong>
                        <span className="jarvis-study-sub">{st.subtitle}</span>
                      </div>
                      <div className="jarvis-study-acts">
                        {hasKbPlugin && st.pluginId && (
                          <button
                            type="button"
                            className="butler-mini-btn"
                            onClick={() => openPluginAt(st.pluginId!, st.pluginRoute)}
                          >
                            {st.actionLabel || '继续学习'}
                          </button>
                        )}
                        {st.projectId && (
                          <button
                            type="button"
                            className="butler-mini-btn is-muted"
                            onClick={() =>
                              void onQuickCreateTask(
                                st.projectId!,
                                resolvedLaunchAgent,
                                st.prompt
                                  || `学习伴读：读取「${st.title}」的当前进度（${st.subtitle}），讲解下一小节并提出 1 个思考问题。`,
                              )
                            }
                          >
                            伴读
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          </div>
          </div>
        </div>
      </div>

      {/* SUB-TABS 1..N: Keep-Alive Embedded Local Domain Plugins */}
      {plugins.length > 0 && (
        <div
          className="plugin-hub-stage"
          data-testid="plugin-hub-view"
          style={{ display: activeSubTab === 'overview' ? 'none' : 'flex' }}
        >
          {plugins.map((p) => {
            const isActive = activeSubTab === p.id;
            const ready = isPluginReady(p);
            const mounted = mountedPluginIds.includes(p.id);
            const nonce = pluginReloadNonce[p.id] ?? 0;
            const src = buildPluginUrl(p.url, pluginRoutes[p.id]);
            if (!mounted && !isActive) return null;
            return (
              <div
                key={p.id}
                className="plugin-hub-pane"
                style={{ display: isActive ? 'flex' : 'none' }}
              >
                {mounted && ready ? (
                  <iframe
                    ref={(el) => {
                      iframeRefs.current[p.id] = el;
                    }}
                    key={`${p.id}-${nonce}`}
                    className="plugin-hub-frame"
                    src={src}
                    title={p.name}
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="plugin-hub-empty">
                    <div className="plugin-hub-empty-card">
                      <div className="plugin-hub-empty-head">
                        <span className={`plugin-dot ${p.quiet ? 'is-muted' : stateDotClass(p)}`} />
                        <strong>{p.name}</strong>
                        <span className="plugin-hub-empty-state">{stateLabel(p)}</span>
                      </div>
                      {p.description && <p className="plugin-hub-empty-desc">{p.description}</p>}
                      {p.serviceError && <p className="plugin-hub-empty-err">{p.serviceError}</p>}
                      <div className="plugin-hub-empty-btns">
                        {p.hasService && (
                          <button
                            type="button"
                            className="btn primary"
                            disabled={busyId !== null}
                            onClick={() =>
                              void runPluginPost(
                                `/api/cockpit/plugins/${encodeURIComponent(p.id)}/start`,
                                `start:${p.id}`,
                              )
                            }
                          >
                            {p.serviceState === 'starting' ? '启动中…' : '立即启动服务'}
                          </button>
                        )}
                        <button type="button" className="btn ghost" onClick={() => refreshPluginFrame(p.id)}>
                          直接加载页面
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* SLIDE-OVER DRAWERS: Projects / Runs & Playbooks / Card Detail */}
      {drawer && (
        <div className="butler-drawer-backdrop" onClick={() => setDrawer(null)}>
          <div
            className="butler-drawer"
            role="dialog"
            aria-modal="true"
            data-testid={`butler-drawer-${drawer.kind}`}
            onClick={(e) => e.stopPropagation()}
          >
            {drawer.kind === 'projects' && (
              <>
                <div className="butler-drawer-head">
                  <div>
                    <h3>全部项目总盘</h3>
                    <span className="butler-muted">{projects.length} 个工作台项目 · {displayGroups.length} 个分类</span>
                  </div>
                  <button type="button" className="btn ghost" onClick={() => setDrawer(null)}>关闭</button>
                </div>
                <div className="butler-drawer-toolbar">
                  <input
                    type="search"
                    className="butler-drawer-search"
                    placeholder="按项目名或分类筛选…"
                    value={projectSearch}
                    onChange={(e) => setProjectSearch(e.target.value)}
                  />
                  <form className="butler-drawer-newgrp" onSubmit={(e) => void handleCreateGroup(e)}>
                    <input
                      type="text"
                      placeholder="新分类名…"
                      maxLength={40}
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                    />
                    <button type="submit" className="butler-mini-btn" disabled={!newGroupName.trim() || busyId !== null}>
                      + 新建
                    </button>
                  </form>
                </div>
                <div className="butler-drawer-body">
                  {displayGroups.map((grp, grpIdx) => {
                    const q = projectSearch.trim().toLowerCase();
                    const regProjs = grp.projectIds
                      .map((id) => projectsById.get(id))
                      .filter((p): p is Project => Boolean(p))
                      .filter((p) => !q || p.name.toLowerCase().includes(q) || grp.name.toLowerCase().includes(q));
                    const unregProjs = grp.unregisteredProjects.filter(
                      (u) => !q || u.name.toLowerCase().includes(q) || grp.name.toLowerCase().includes(q),
                    );
                    if (q && regProjs.length === 0 && unregProjs.length === 0) return null;
                    const showUnreg = Boolean(expandedUnregTracks[grp.id]) || Boolean(q);
                    const isRealGrp = snap.hasProjectGroups;
                    const isEditing = editingGroupId === grp.id;
                    const isDropOver = drawerDropGroupId === grp.id;
                    return (
                      <section
                        key={grp.id}
                        className={`butler-drawer-track ${isDropOver ? 'is-drop-target' : ''}`}
                        data-testid={`cockpit-track-${grp.id}`}
                        onDragOver={(e) => {
                          if (!isRealGrp || !e.dataTransfer.types.includes('application/x-butler-proj')) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          setDrawerDropGroupId(grp.id);
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            setDrawerDropGroupId((cur) => (cur === grp.id ? null : cur));
                          }
                        }}
                        onDrop={(e) => {
                          setDrawerDropGroupId(null);
                          if (!isRealGrp) return;
                          const pid = e.dataTransfer.getData('application/x-butler-proj');
                          if (pid) {
                            e.preventDefault();
                            void handleAssignProjectGroup(pid, grp.id);
                          }
                        }}
                      >
                        <div className="butler-drawer-track-head">
                          {isEditing ? (
                            <form
                              className="butler-inline-rename"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleRenameGroup(grp.id);
                              }}
                            >
                              <input
                                type="text"
                                value={editingGroupName}
                                maxLength={40}
                                autoFocus
                                onChange={(e) => setEditingGroupName(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') setEditingGroupId(null);
                                }}
                              />
                              <button type="submit" className="butler-mini-btn is-accent">保存</button>
                              <button type="button" className="butler-mini-btn" onClick={() => setEditingGroupId(null)}>取消</button>
                            </form>
                          ) : (
                            <>
                              <h4>{grp.name}</h4>
                              <div className="butler-drawer-track-actions">
                                <span className="butler-muted butler-num">{regProjs.length} 个</span>
                                {isRealGrp && (
                                  <>
                                    <button
                                      type="button"
                                      className="butler-mini-btn"
                                      onClick={() => {
                                        setEditingGroupId(grp.id);
                                        setEditingGroupName(grp.name);
                                      }}
                                    >
                                      改名
                                    </button>
                                    {grpIdx > 0 && (
                                      <button type="button" className="butler-mini-btn" onClick={() => void handleMoveGroupOrder(grp.id, -1)}>
                                        ↑
                                      </button>
                                    )}
                                    {grpIdx < displayGroups.length - 1 && (
                                      <button type="button" className="butler-mini-btn" onClick={() => void handleMoveGroupOrder(grp.id, 1)}>
                                        ↓
                                      </button>
                                    )}
                                    {displayGroups.length > 1 && (
                                      <button
                                        type="button"
                                        className="butler-mini-btn is-muted"
                                        onClick={() => void handleDeleteGroup(grp.id, grp.name)}
                                      >
                                        删
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                        <div className="butler-drawer-proj-list">
                          {regProjs.map((p) => {
                            const sig = snap.projectSignals[p.id];
                            const dirty = sig?.dirtyCount ?? git[p.id]?.dirty ?? 0;
                            const link = snap.projectLinks[p.id];
                            return (
                              <div
                                key={p.id}
                                className="butler-drawer-proj"
                                draggable={isRealGrp}
                                onDragStart={(e) => {
                                  if (!isRealGrp) return;
                                  e.dataTransfer.setData('application/x-butler-proj', p.id);
                                  e.dataTransfer.effectAllowed = 'move';
                                }}
                              >
                                <div className="butler-drawer-proj-row">
                                  <button
                                    type="button"
                                    className="butler-drawer-proj-main"
                                    onClick={() => {
                                      setDrawer(null);
                                      onOpenProject(p.id);
                                    }}
                                  >
                                    <div className="butler-radar-top">
                                      <span className="butler-radar-name" data-private={projectPrivacyAttr(p)}>{p.name}</span>
                                      {link?.stage && <span className="butler-muted">{link.stage}</span>}
                                      {dirty > 0 && <span className="butler-dirty butler-num">+{dirty}</span>}
                                    </div>
                                    {(sig?.nextStep || sig?.lastCommitSubject) && (
                                      <div className="butler-radar-sub">
                                        {sig.nextStep ? `下一步：${sig.nextStep}` : sig.lastCommitSubject}
                                      </div>
                                    )}
                                  </button>
                                  {isRealGrp && displayGroups.length > 1 && (
                                    <select
                                      className="butler-proj-group-select"
                                      aria-label={`修改 ${p.name} 分类`}
                                      value={grp.id}
                                      onChange={(e) => void handleAssignProjectGroup(p.id, e.target.value)}
                                    >
                                      {displayGroups.map((opt) => (
                                        <option key={opt.id} value={opt.id}>{opt.name}</option>
                                      ))}
                                    </select>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                        {unregProjs.length > 0 && (
                          <div className="butler-unreg-box">
                            <button
                              type="button"
                              className="butler-link-btn"
                              onClick={() => setExpandedUnregTracks((prev) => ({ ...prev, [grp.id]: !showUnreg }))}
                            >
                              {showUnreg ? '收起注册表项目' : `+ 注册表未加入 (${unregProjs.length})`}
                            </button>
                            {showUnreg && (
                              <div className="butler-unreg-list">
                                {unregProjs.map((u) => (
                                  <div key={u.registryId} className="butler-unreg-row">
                                    <div>
                                      <span>{u.name}</span>
                                      {u.stage && <span className="butler-muted"> · {u.stage}</span>}
                                    </div>
                                    {u.path && (
                                      <button
                                        type="button"
                                        className="butler-mini-btn"
                                        onClick={() => void onAddProjectFromRegistry(u.name, u.path!)}
                                      >
                                        加入工作台
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              </>
            )}

            {drawer.kind === 'runs' && (
              <>
                <div className="butler-drawer-head">
                  <div>
                    <h3>运行记录与手动剧本</h3>
                    <span className="butler-muted">最近 {snap.runs.length} 次记录 · {triggerablePlaybooks.length} 个可执行剧本</span>
                  </div>
                  <button type="button" className="btn ghost" onClick={() => setDrawer(null)}>关闭</button>
                </div>
                <div className="butler-drawer-body">
                  {triggerablePlaybooks.length > 0 && (
                    <div className="jarvis-drawer-sec">
                      <h4>全部白名单剧本</h4>
                      <div className="jarvis-pb-chips">
                        {triggerablePlaybooks.map((pb) => (
                          <button
                            key={pb.id}
                            type="button"
                            className="butler-mini-btn"
                            onClick={() => {
                              setDrawer(null);
                              openTriggerModal(pb, undefined, { kind: 'launcher' });
                            }}
                          >
                            {pb.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="butler-detail-items">
                    {snap.runs.slice(0, 20).map((r) => (
                      <div key={r.runId} className="butler-detail-item">
                        <div className="butler-detail-item-top">
                          <strong className="butler-detail-item-title">{r.playbookName}</strong>
                          <span
                            className={`butler-tag is-${r.status === 'succeeded' ? 'ok' : r.status === 'failed' || r.status === 'timed_out' ? 'danger' : 'warn'}`}
                          >
                            {r.status}
                          </span>
                        </div>
                        <p className="butler-detail-item-sub">
                          {r.summary || r.error || r.runId} · {fmtTime(r.finishedAt ?? r.createdAt)}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}

            {drawer.kind === 'card' && activeCardForDrawer && (
              <>
                <div className="butler-drawer-head">
                  <div>
                    <h3>{activeCardForDrawer.title}</h3>
                    <span className="butler-muted">{activeCardForDrawer.sourceName}</span>
                  </div>
                  <button type="button" className="btn ghost" onClick={() => setDrawer(null)}>关闭</button>
                </div>
                <div className="butler-drawer-body">
                  <p className="butler-drawer-summary">{activeCardForDrawer.summary}</p>
                  {activeCardForDrawer.metrics && activeCardForDrawer.metrics.length > 0 && renderMetrics(activeCardForDrawer.metrics, activeCardPulse?.quiet)}
                  <div className="jarvis-drawer-acts">
                    {activeCardPulse?.pluginId && plugins.some((p) => p.id === activeCardPulse.pluginId) && (
                      <button
                        type="button"
                        className="butler-mini-btn is-accent"
                        onClick={() => {
                          setDrawer(null);
                          openPluginAt(activeCardPulse.pluginId!, activeCardPulse.pluginRoute);
                        }}
                      >
                        {activeCardPulse.pluginLabel || '打开看板'}
                      </button>
                    )}
                    {activeCardForDrawer.sourceKind === 'connector' && (
                      <button
                        type="button"
                        className="butler-mini-btn"
                        disabled={busyId !== null}
                        onClick={() => void handleRetryConnector(activeCardForDrawer.sourceId)}
                      >
                        {busyId === `conn:${activeCardForDrawer.sourceId}` ? '采集中…' : '重新采集'}
                      </button>
                    )}
                  </div>
                  {activeCardForDrawer.items && activeCardForDrawer.items.length > 0 && (
                    <div className="butler-detail-items">
                      {activeCardForDrawer.items.map((it, idx) => (
                        <div key={idx} className="butler-detail-item">
                          <div className="butler-detail-item-top">
                            <strong className="butler-detail-item-title">{it.title}</strong>
                            {it.badge && <span className={`butler-tag ${activeCardPulse?.quiet ? '' : `is-${it.tone ?? 'info'}`}`}>{it.badge}</span>}
                          </div>
                          {it.subtitle && <p className="butler-detail-item-sub">{it.subtitle}</p>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {showLaunchPicker && (
        <LaunchPicker
          variant="desktop"
          items={launchItems}
          agents={agents}
          defaultAgent={resolvedLaunchAgent}
          onLaunch={handleLaunchPicks}
          onClose={() => setShowLaunchPicker(false)}
        />
      )}

      {/* Manual Playbook Trigger Modal */}
      {triggerModal && (() => {
        const pb = triggerModal.playbook;
        const projectParamField = pb.paramsSchema.find((s) => s.type === 'projectId');
        const isMultiProjectCli = pb.kind === 'cli_session' && Boolean(projectParamField);
        const selectedIds = triggerModal.selectedProjectIds ?? [];
        const selectedSet = new Set(selectedIds);
        const availableAgents = agents.length > 0 ? agents : ([triggerModal.agent ?? pb.agent].filter(Boolean) as AgentKind[]);
        const defaultAgent = triggerModal.agent ?? pb.agent;
        const toggleProject = (pid: string) => {
          setTriggerModal((cur) => {
            if (!cur) return null;
            const prev = cur.selectedProjectIds ?? [];
            const next = prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid];
            return {
              ...cur,
              selectedProjectIds: next,
              values: projectParamField ? { ...cur.values, [projectParamField.name]: next[0] ?? '' } : cur.values,
              error: undefined,
              idempotencyKey: genIdempotencyKey(`pb-${cur.playbook.id}`),
            };
          });
        };
        return (
          <div className="cockpit-modal-backdrop" onClick={() => setTriggerModal(null)}>
            <div
              className={`cockpit-modal ${isMultiProjectCli ? 'is-wide' : ''}`}
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
            >
              <h3>{pb.name}</h3>
              {pb.description && <p className="butler-desc">{pb.description}</p>}

              {triggerModal.batchResult ? (
                <div className="cockpit-batch-result" data-testid="cockpit-batch-result">
                  <div className="butler-meta-row">
                    <span className="butler-tag is-ok butler-num">已启动 {triggerModal.batchResult.startedCount}</span>
                    {triggerModal.batchResult.skippedCount > 0 && (
                      <span className="butler-tag is-warn butler-num">跳过 {triggerModal.batchResult.skippedCount}</span>
                    )}
                    {triggerModal.batchResult.failedCount > 0 && (
                      <span className="butler-tag is-danger butler-num">失败 {triggerModal.batchResult.failedCount}</span>
                    )}
                  </div>
                  <div className="cockpit-batch-result-list">
                    {triggerModal.batchResult.results.map((item) => (
                      <div key={item.projectId} className="cockpit-batch-result-row">
                        <div className="cockpit-batch-result-main">
                          <strong>{item.projectName}</strong>
                          <span className="butler-tag">{item.agent}</span>
                          <span className={`butler-tag ${item.status === 'started' ? 'is-ok' : 'is-warn'}`}>
                            {item.status === 'started' ? '已启动' : item.status === 'skipped' ? '已跳过' : '失败'}
                          </span>
                        </div>
                        {item.sessionId && (
                          <button
                            type="button"
                            className="butler-mini-btn is-accent"
                            onClick={() => {
                              const sid = item.sessionId!;
                              setTriggerModal(null);
                              onOpenSession(sid);
                            }}
                          >
                            查看会话
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="butler-row-actions">
                    <button type="button" className="btn primary" onClick={() => setTriggerModal(null)}>完成</button>
                  </div>
                </div>
              ) : (
                <>
                  {pb.kind === 'cli_session' && availableAgents.length > 0 && (
                    <div className="cockpit-field">
                      <label>执行 CLI</label>
                      <select
                        value={defaultAgent ?? ''}
                        onChange={(e) =>
                          setTriggerModal((cur) => (cur ? { ...cur, agent: e.target.value as AgentKind } : null))
                        }
                      >
                        {availableAgents.map((a) => (
                          <option key={a} value={a}>{a}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  {isMultiProjectCli && (
                    <div className="cockpit-field">
                      <label>目标项目（已选 {selectedIds.length}）</label>
                      <div className="cockpit-batch-proj-list">
                        {projects.map((p) => (
                          <label key={p.id} className="butler-check-inline">
                            <input
                              type="checkbox"
                              checked={selectedSet.has(p.id)}
                              onChange={() => toggleProject(p.id)}
                            />
                            <span data-private={projectPrivacyAttr(p)}>{p.name}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {pb.paramsSchema
                    .filter((s) => !(isMultiProjectCli && s.type === 'projectId'))
                    .map((s) => (
                      <div key={s.name} className="cockpit-field">
                        <label>{s.label || s.name}</label>
                        {s.enum && s.enum.length > 0 ? (
                          <select
                            value={String(triggerModal.values[s.name] ?? '')}
                            onChange={(e) =>
                              setTriggerModal((cur) =>
                                cur ? { ...cur, values: { ...cur.values, [s.name]: e.target.value } } : null,
                              )
                            }
                          >
                            {s.enum.map((opt) => (
                              <option key={opt} value={opt}>{opt}</option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            value={String(triggerModal.values[s.name] ?? '')}
                            onChange={(e) =>
                              setTriggerModal((cur) =>
                                cur ? { ...cur, values: { ...cur.values, [s.name]: e.target.value } } : null,
                              )
                            }
                          />
                        )}
                      </div>
                    ))}

                  {pb.riskLevel === 'write-local' && (
                    <label className="butler-check-inline">
                      <input
                        type="checkbox"
                        checked={triggerModal.confirmed}
                        onChange={(e) =>
                          setTriggerModal((cur) => (cur ? { ...cur, confirmed: e.target.checked } : null))
                        }
                      />
                      <span>我已知晓该剧本会在本地工作区启动会话并修改文件</span>
                    </label>
                  )}

                  {triggerModal.quotaError && (
                    <div className="butler-banner is-warn">
                      <span>{triggerModal.quotaError}</span>
                      <label className="butler-check-inline">
                        <input
                          type="checkbox"
                          checked={triggerModal.forceOnLowQuota}
                          onChange={(e) =>
                            setTriggerModal((cur) => (cur ? { ...cur, forceOnLowQuota: e.target.checked } : null))
                          }
                        />
                        <span>强行发车</span>
                      </label>
                    </div>
                  )}

                  {triggerModal.error && (
                    <div className="butler-banner is-danger">
                      <span>{triggerModal.error}</span>
                      {triggerModal.conflictSessionId && (
                        <button
                          type="button"
                          className="butler-mini-btn is-accent"
                          onClick={() => {
                            const sid = triggerModal.conflictSessionId!;
                            setTriggerModal(null);
                            onOpenSession(sid);
                          }}
                        >
                          查看运行中会话
                        </button>
                      )}
                    </div>
                  )}

                  <div className="butler-row-actions">
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busyId !== null || (pb.riskLevel === 'write-local' && !triggerModal.confirmed)}
                      onClick={() => void submitTrigger()}
                    >
                      {busyId ? '发车中…' : '确认发车'}
                    </button>
                    <button type="button" className="btn ghost" onClick={() => setTriggerModal(null)}>
                      取消
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}
    </section>
  );
}
