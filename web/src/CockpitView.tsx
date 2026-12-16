import { useEffect, useMemo, useState } from 'react';
import type {
  AgentKind,
  ButlerActionView,
  ButlerLaneView,
  ButlerTodoItem,
  Card,
  CockpitApprovalView,
  CockpitBatchTriggerResponse,
  CockpitCardView,
  CockpitPlaybookView,
  CockpitRunOrigin,
  CockpitRunView,
  CockpitSnapshot,
  GitInfo,
  Project,
  SessionActivity,
  SessionInfo,
  Task,
} from '../../shared/protocol.ts';
import { cleanPreviewText, isActionableReview } from '../../shared/protocol.ts';
import { needsList, waitText } from './util.ts';

export interface CockpitViewProps {
  visible: boolean;
  cockpit?: CockpitSnapshot;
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

const RISK_LABEL: Record<string, string> = {
  read: '只读',
  'write-local': '本地写入',
  external: '外部动作',
};

const LIVE_BADGE_TONE: Record<ButlerActionView['liveState'], string> = {
  idle: 'neutral',
  running: 'info',
  needs_you: 'warn',
  review: 'warn',
  done: 'ok',
  failed: 'danger',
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

function fmtRelativeTime(ms: number | undefined, now: number): string {
  if (!ms) return '';
  const diffMin = Math.max(0, Math.floor((now - ms) / 60_000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH} 小时前`;
  const diffD = Math.floor(diffH / 24);
  return `${diffD} 天前`;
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

async function cockpitReq<T>(method: 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, idempotencyKey?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) {
    throw Object.assign(new Error(json.error ?? `请求失败 (${res.status})`), { status: res.status, code: json.code, extra: json });
  }
  return json as T;
}

const EMPTY_COCKPIT: CockpitSnapshot = {
  configured: false,
  assistantName: '管家',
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
    paragraphs: ['你可以直接在上方指令栏记一条今日待办，或在状态目录写入 cockpit.json 接入项目分组、只读连接器与定时简报。'],
    priorities: [],
    suggestions: [],
    factPackBytes: 0,
  },
  briefingGenerating: false,
  briefingAiEnabled: false,
  briefingProvider: 'claude',
  todos: [],
  projectSignals: {},
  lanes: [],
  personalActions: [],
  personalDoneToday: [],
  ideaCaptureEnabled: true,
  updatedAt: 0,
};

type CommandMode = 'todo' | 'idea' | 'launch';

export function CockpitView({
  visible,
  cockpit,
  projects,
  tasks,
  sessions,
  cards,
  activity,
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
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedApprovalIds, setExpandedApprovalIds] = useState<Record<string, boolean>>({});
  const [confirmingApprovalId, setConfirmingApprovalId] = useState<string | null>(null);
  const [showAllAttention, setShowAllAttention] = useState(false);
  const [showStaleReviews, setShowStaleReviews] = useState(false);
  const [showClosedTodos, setShowClosedTodos] = useState(false);
  const [selectedThemeId, setSelectedThemeId] = useState<string>('all');
  const [laneCollapseOverrides, setLaneCollapseOverrides] = useState<Record<string, boolean>>({});
  const [expandedDoneLanes, setExpandedDoneLanes] = useState<Record<string, boolean>>({});
  const [showBriefMore, setShowBriefMore] = useState(false);

  // Command bar state
  const [cmdMode, setCmdMode] = useState<CommandMode>('todo');
  const [cmdText, setCmdText] = useState('');
  const [cmdProjectId, setCmdProjectId] = useState<string>('');
  const [cmdGroupId, setCmdGroupId] = useState<string>('');
  const [cmdAgent, setCmdAgent] = useState<AgentKind>(() => agents[0] ?? 'codex');

  // Slide-over drawers
  const [drawer, setDrawer] = useState<null | { kind: 'projects' } | { kind: 'card'; cardId: string } | { kind: 'runs' }>(null);
  const [projectSearch, setProjectSearch] = useState('');
  const [expandedUnregTracks, setExpandedUnregTracks] = useState<Record<string, boolean>>({});
  const [newGroupName, setNewGroupName] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');
  const [drawerDropGroupId, setDrawerDropGroupId] = useState<string | null>(null);

  // Playbook trigger modal (supports single & multi-project batch launch for cli_session playbooks)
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
    quotaError?: string;
    error?: string;
    conflictSessionId?: string;
    batchResult?: CockpitBatchTriggerResponse;
  } | null>(null);

  useEffect(() => {
    if (agents.length > 0 && !agents.includes(cmdAgent)) {
      setCmdAgent(agents[0]);
    }
  }, [agents, cmdAgent]);

  useEffect(() => {
    if (!drawer && !triggerModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (triggerModal) setTriggerModal(null);
        else setDrawer(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, triggerModal]);

  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const playbooksById = useMemo(() => new Map(snap.playbooks.map((p) => [p.id, p])), [snap.playbooks]);
  const cardsByTaskId = useMemo(() => {
    const m = new Map<string, string>();
    for (let i = cards.length - 1; i >= 0; i--) {
      const c = cards[i];
      if (!m.has(c.taskId) && c.body) {
        const clean = stripMdSnippet(cleanPreviewText(c.body));
        if (clean) m.set(c.taskId, clean);
      }
    }
    return m;
  }, [cards]);

  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const needSessionIds = useMemo(() => needsList({ tasks: [...tasks], sessions: [...sessions] }), [tasks, sessions]);
  const attentionQueue = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ task: Task; session?: SessionInfo; kind: 'needs_you' | 'review'; waitMs: number; snippet: string }> = [];
    for (const sid of needSessionIds) {
      const session = sessionsById.get(sid);
      const task = session ? tasksById.get(session.taskId) : undefined;
      if (!task || seen.has(task.id)) continue;
      seen.add(task.id);
      const act = session ? activity[session.id]?.summary : undefined;
      list.push({
        task,
        session,
        kind: 'needs_you',
        waitMs: Math.max(0, now - (session?.statusSince ?? task.phaseSince)),
        snippet: (act ? cleanPreviewText(act) : '') || cardsByTaskId.get(task.id) || '',
      });
    }
    const actionableReviews = tasks
      .filter((t) => !seen.has(t.id) && isActionableReview(t, tasks, sessionsById, false))
      .sort((a, b) => a.phaseSince - b.phaseSince);
    for (const task of actionableReviews) {
      seen.add(task.id);
      const session = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
      const act = session ? activity[session.id]?.summary : undefined;
      list.push({
        task,
        session,
        kind: 'review',
        waitMs: Math.max(0, now - task.phaseSince),
        snippet: (act ? cleanPreviewText(act) : '') || cardsByTaskId.get(task.id) || '',
      });
    }
    return list;
  }, [needSessionIds, tasks, tasksById, sessionsById, now, activity, cardsByTaskId]);

  const missedSchedules = useMemo(
    () => snap.schedules.filter((s) => s.missed && !s.missed.dismissed),
    [snap.schedules],
  );
  const stalledRuns = useMemo(
    () => snap.runs.filter((r) => r.status === 'unknown_outcome' || r.status === 'stalled'),
    [snap.runs],
  );
  const stalledRunIds = useMemo(() => new Set(stalledRuns.map((r) => r.runId)), [stalledRuns]);
  // Merge locks already attached to a visible stalled/unknown run to avoid duplicate decision rows
  const orphanTaintedLocks = useMemo(
    () => snap.locks.filter((l) => l.state === 'tainted' && (!l.runId || !stalledRunIds.has(l.runId))),
    [snap.locks, stalledRunIds],
  );

  // Split attention queue: urgent (needs_you + <=48h reviews) vs >48h historical review backlog
  const STALE_REVIEW_MS = 48 * 3600_000;
  const urgentAttention = useMemo(
    () => attentionQueue.filter((item) => item.kind === 'needs_you' || item.waitMs <= STALE_REVIEW_MS),
    [attentionQueue],
  );
  const staleReviewBacklog = useMemo(
    () => attentionQueue.filter((item) => item.kind === 'review' && item.waitMs > STALE_REVIEW_MS),
    [attentionQueue],
  );

  const closedTodos = useMemo(() => snap.todos.filter((t) => t.status === 'done' || t.status === 'snoozed'), [snap.todos]);
  const todosById = useMemo(() => new Map(snap.todos.map((t) => [t.id, t])), [snap.todos]);
  const warnQuotas = useMemo(
    () => snap.quotaPools.filter((q) => !q.expired && q.usedPercent >= 85),
    [snap.quotaPools],
  );

  const displayGroups = useMemo(() => {
    if (snap.hasProjectGroups && snap.groups.length > 0) return snap.groups;
    return [
      {
        id: 'all',
        name: '全部项目',
        order: 1,
        projectIds: projects.map((p) => p.id),
        unregisteredProjects: [],
      },
    ];
  }, [snap.hasProjectGroups, snap.groups, projects]);

  const triggerablePlaybooks = useMemo(
    () => snap.playbooks.filter((p) => !p.approvalOnly),
    [snap.playbooks],
  );

  const effectiveLanes: ButlerLaneView[] = useMemo(() => snap.lanes ?? [], [snap.lanes]);
  const visibleLanes = useMemo(() => {
    if (selectedThemeId === 'all') return effectiveLanes;
    if (selectedThemeId === 'personal') return [];
    return effectiveLanes.filter((l) => l.groupId === selectedThemeId);
  }, [effectiveLanes, selectedThemeId]);

  useEffect(() => {
    if (selectedThemeId !== 'all' && selectedThemeId !== 'personal' && !effectiveLanes.some((l) => l.groupId === selectedThemeId)) {
      setSelectedThemeId('all');
    }
  }, [effectiveLanes, selectedThemeId]);

  const activeCardForDrawer: CockpitCardView | null = useMemo(() => {
    if (drawer?.kind !== 'card') return null;
    return snap.cards.find((c) => c.id === drawer.cardId) ?? null;
  }, [drawer, snap.cards]);

  const totalRegisteredCount = useMemo(() => {
    const unreg = displayGroups.reduce((acc, g) => acc + g.unregisteredProjects.length, 0);
    return projects.length + unreg;
  }, [displayGroups, projects.length]);

  if (!visible) return null;

  // ---- Actions ----

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newGroupName.trim();
    if (!name) return;
    setBusyId('grp:create');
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
    setBusyId(`grp:rename:${groupId}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>('PATCH', `/api/cockpit/groups/${encodeURIComponent(groupId)}`, { name });
      onCockpitUpdated(next);
      setEditingGroupId(null);
      onNotice(`分类已重命名为「${name}」`);
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteGroup = async (groupId: string, name: string) => {
    setBusyId(`grp:del:${groupId}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>('DELETE', `/api/cockpit/groups/${encodeURIComponent(groupId)}`);
      onCockpitUpdated(next);
      onNotice(`已删除分类「${name}」`);
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleMoveGroupOrder = async (groupId: string, dir: -1 | 1) => {
    const ids = displayGroups.map((g) => g.id);
    const idx = ids.indexOf(groupId);
    const nextIdx = idx + dir;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    [ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]];
    setBusyId(`grp:order:${groupId}`);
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

  const handleRescanCard = async (playbookId: string) => {
    setBusyId(`rescan:${playbookId}`);
    try {
      await cockpitReq(
        'POST',
        `/api/cockpit/playbooks/${encodeURIComponent(playbookId)}/trigger`,
        { params: {} },
        genIdempotencyKey(`rescan-${playbookId}`),
      );
      onNotice('已重新扫描，稍后自动更新卡片');
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReload = async () => {
    setBusyId('reload');
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/reload', {});
      onCockpitUpdated(next);
      onNotice('已重载管家配置');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshAll = async (forceAi: boolean) => {
    const key = forceAi ? 'brief-ai' : 'brief-sync';
    setBusyId(key);
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', '/api/cockpit/briefing/refresh', {
        forceAi,
        refreshData: !forceAi,
      });
      onCockpitUpdated(next);
      onNotice(forceAi ? '已完成 AI 简报更新' : '已刷新业务脉搏与项目动态');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshConnectors = async (id = 'all') => {
    setBusyId(`conn:${id}`);
    try {
      const next = await cockpitReq<CockpitSnapshot>('POST', `/api/cockpit/connectors/${encodeURIComponent(id)}/refresh`, {});
      onCockpitUpdated(next);
      onNotice('已刷新只读连接器');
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
        const effectiveGroup =
          cmdGroupId || (selectedThemeId !== 'all' && selectedThemeId !== 'personal' ? selectedThemeId : '');
        const res = await cockpitReq<{ cockpit: CockpitSnapshot }>('POST', '/api/cockpit/todos', {
          title: text,
          ...(effectiveGroup ? { groupId: effectiveGroup } : {}),
          ...(cmdProjectId ? { projectId: cmdProjectId } : {}),
        });
        onCockpitUpdated(res.cockpit);
        setCmdText('');
        onNotice('已加入今日待办');
      } else if (cmdMode === 'idea') {
        const res = await cockpitReq<{ message: string }>('POST', '/api/cockpit/ideas', { text });
        setCmdText('');
        onNotice(res.message);
      } else {
        const targetPid = cmdProjectId || projects[0]?.id;
        if (!targetPid) {
          onNotice('请先在工作台添加至少一个项目');
          return;
        }
        await onQuickCreateTask(targetPid, cmdAgent, text);
        setCmdText('');
      }
    } catch (err) {
      onNotice((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleTodo = async (todo: ButlerTodoItem) => {
    const nextStatus = todo.status === 'done' ? 'open' : 'done';
    setBusyId(`todo:${todo.id}`);
    try {
      const res = await cockpitReq<{ cockpit: CockpitSnapshot }>('PATCH', `/api/cockpit/todos/${encodeURIComponent(todo.id)}`, {
        status: nextStatus,
      });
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
      const res = await cockpitReq<{ cockpit: CockpitSnapshot }>('PATCH', `/api/cockpit/todos/${encodeURIComponent(todo.id)}`, {
        status: 'snoozed',
      });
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
      const res = await cockpitReq<{ cockpit: CockpitSnapshot }>('DELETE', `/api/cockpit/todos/${encodeURIComponent(todo.id)}`);
      onCockpitUpdated(res.cockpit);
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleSuggestionActionById = async (suggestionId: string, action: 'accept_todo' | 'dismiss' | 'snooze') => {
    setBusyId(`sug:${suggestionId}`);
    try {
      const res = await cockpitReq<{ cockpit: CockpitSnapshot }>(
        'POST',
        `/api/cockpit/suggestions/${encodeURIComponent(suggestionId)}/action`,
        { action },
      );
      onCockpitUpdated(res.cockpit);
      if (action === 'accept_todo') onNotice('已采纳并加入待办');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCatchup = async (scheduleId: string, missedSlotKey: string) => {
    setBusyId(`catchup:${scheduleId}`);
    try {
      await cockpitReq('POST', `/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/catchup`, { missedSlotKey }, genIdempotencyKey(`catchup-${scheduleId}`));
      onNotice('已触发补跑任务');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDismissMissed = async (scheduleId: string) => {
    setBusyId(`dismiss:${scheduleId}`);
    try {
      await cockpitReq('POST', `/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/dismiss`, {}, genIdempotencyKey(`dismiss-${scheduleId}`));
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
      await cockpitReq('POST', `/api/cockpit/runs/${encodeURIComponent(runId)}/resolve`, {
        note: '桌面端已核查处置',
        releaseLock,
      }, genIdempotencyKey(`resolve-${runId}`));
      onNotice('已标记处理完成');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReleaseTaintedLock = async (lockKeyHash: string) => {
    setBusyId(`lock:${lockKeyHash}`);
    try {
      await cockpitReq('POST', `/api/cockpit/locks/${encodeURIComponent(lockKeyHash)}/release`, {}, genIdempotencyKey(`lock-${lockKeyHash}`));
      onNotice('已释放残留锁');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleApprovalDecision = async (apr: CockpitApprovalView, decision: 'approve' | 'reject') => {
    if (!apr.nonce) {
      onNotice('审批凭证已失效，请刷新页面');
      return;
    }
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
          nonce: apr.nonce,
        },
        genIdempotencyKey(`apr-${apr.approvalId}`),
      );
      onNotice(decision === 'approve' ? '审批已通过，正在执行确定性收尾脚本' : '已拒绝该审批项');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const openTriggerModal = (
    pb: CockpitPlaybookView,
    presetParams?: Record<string, unknown>,
    origin?: CockpitRunOrigin,
    batchOpts?: {
      projectIds?: string[];
      dueProjectIds?: string[];
      projectOrigins?: Record<string, CockpitRunOrigin>;
    },
  ) => {
    const projectParamField = pb.paramsSchema.find((s) => s.type === 'projectId');
    const isMultiProjectCli = pb.kind === 'cli_session' && Boolean(projectParamField);
    const groupProjects = pb.groupId
      ? projects.filter((p) => snap.projectLinks[p.id]?.groupId === pb.groupId)
      : [];
    const fallbackProjectId = groupProjects[0]?.id ?? projects[0]?.id ?? '';

    const values: Record<string, string | number | boolean> = {};
    for (const s of pb.paramsSchema) {
      if (presetParams && presetParams[s.name] !== undefined) {
        values[s.name] = presetParams[s.name] as string | number | boolean;
      } else if (s.defaultValue !== undefined) {
        values[s.name] = s.defaultValue;
      } else if (s.type === 'projectId') {
        values[s.name] = fallbackProjectId;
      } else if (s.type === 'boolean') {
        values[s.name] = false;
      } else if (s.enum && s.enum.length > 0) {
        values[s.name] = s.enum[0];
      } else {
        values[s.name] = '';
      }
    }

    let selectedProjectIds: string[] | undefined;
    let projectFilter: 'group' | 'all' | undefined;
    let dueProjectIds: string[] | undefined = batchOpts?.dueProjectIds;
    let projectOrigins: Record<string, CockpitRunOrigin> | undefined = batchOpts?.projectOrigins;

    if (isMultiProjectCli) {
      const validIds = new Set(projects.map((p) => p.id));
      if (batchOpts?.projectIds && batchOpts.projectIds.length > 0) {
        selectedProjectIds = [...new Set(batchOpts.projectIds.filter((id) => validIds.has(id)))];
      } else if (typeof presetParams?.projectId === 'string' && validIds.has(presetParams.projectId)) {
        selectedProjectIds = [presetParams.projectId];
      } else {
        // When opened generically (e.g. launcher/drawer without explicit project), auto-discover today's idle due actions for this playbook
        const autoDue: string[] = [];
        const autoOrigins: Record<string, CockpitRunOrigin> = {};
        for (const lane of snap.lanes ?? []) {
          for (const act of lane.actions) {
            if (act.liveState === 'idle' && act.playbookId === pb.id && act.projectId && validIds.has(act.projectId)) {
              if (!autoDue.includes(act.projectId)) {
                autoDue.push(act.projectId);
                autoOrigins[act.projectId] = {
                  kind: act.kind === 'todo' ? 'todo' : act.kind === 'routine' ? 'routine' : 'suggestion',
                  ...(act.todoId ? { todoId: act.todoId } : {}),
                  ...(act.cardId ? { cardId: act.cardId } : {}),
                  ...(act.cardItemKey ? { cardItemKey: act.cardItemKey } : {}),
                  ...(act.suggestionId ? { suggestionId: act.suggestionId } : {}),
                  ...(act.actionKey ? { actionKey: act.actionKey } : {}),
                };
              }
            }
          }
        }
        if (autoDue.length > 0) {
          dueProjectIds = autoDue;
          projectOrigins = autoOrigins;
          selectedProjectIds = autoDue;
        } else if (fallbackProjectId) {
          selectedProjectIds = [fallbackProjectId];
        } else {
          selectedProjectIds = [];
        }
      }
      if (projectParamField && selectedProjectIds.length > 0) {
        values[projectParamField.name] = selectedProjectIds[0];
      }
      const groupIdSet = new Set(groupProjects.map((p) => p.id));
      const allSelectedInGroup =
        groupProjects.length > 0 &&
        selectedProjectIds.length > 0 &&
        selectedProjectIds.every((id) => groupIdSet.has(id));
      projectFilter = allSelectedInGroup || (groupProjects.length > 0 && selectedProjectIds.length === 0) ? 'group' : 'all';
    }

    const defaultAgent: AgentKind | undefined =
      pb.kind === 'cli_session'
        ? (pb.agent && (agents.length === 0 || agents.includes(pb.agent)) ? pb.agent : agents[0] ?? pb.agent)
        : undefined;
    setTriggerModal({
      playbook: pb,
      ...(defaultAgent ? { agent: defaultAgent } : {}),
      values,
      ...(selectedProjectIds ? { selectedProjectIds } : {}),
      ...(projectFilter ? { projectFilter } : {}),
      perProjectAgents: {},
      showPerProjectAgent: false,
      ...(projectOrigins ? { projectOrigins } : {}),
      ...(dueProjectIds && dueProjectIds.length > 0 ? { dueProjectIds } : {}),
      ...(origin ? { origin } : {}),
      ...(typeof presetParams?.projectId === 'string' ? { originProjectId: presetParams.projectId } : {}),
      confirmed: pb.riskLevel !== 'write-local',
      forceOnLowQuota: false,
      idempotencyKey: genIdempotencyKey(`pb-${pb.id}`),
    });
  };

  const submitTriggerModal = async () => {
    if (!triggerModal) return;
    const {
      playbook,
      agent,
      values,
      selectedProjectIds,
      perProjectAgents,
      projectOrigins,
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

      // Multi-project batch launch path (>= 2 projects selected)
      if (isMultiProjectCli && chosenIds.length >= 2 && projectParamField) {
        const items = chosenIds.map((pid) => {
          const itemOrigin =
            projectOrigins?.[pid] ??
            (origin && originProjectId === pid ? origin : { kind: 'launcher' as const });
          const itemAgent = perProjectAgents?.[pid] ?? agent;
          return {
            params: { ...baseParams, [projectParamField.name]: pid },
            ...(itemAgent ? { agent: itemAgent } : {}),
            origin: itemOrigin,
          };
        });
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
        setTriggerModal((cur) =>
          cur ? { ...cur, batchResult: res, error: undefined, quotaError: undefined } : null,
        );
        onNotice(
          `批量发车完成：已启动 ${res.startedCount} 个${res.skippedCount > 0 ? ` · 已跳过 ${res.skippedCount} 个` : ''}${res.failedCount > 0 ? ` · 失败 ${res.failedCount} 个` : ''}`,
        );
        return;
      }

      // Single-item launch path (1 project or non-project playbook)
      const params = { ...baseParams };
      let effectiveAgent = agent;
      let effectiveOrigin = origin;
      if (isMultiProjectCli && chosenIds.length === 1 && projectParamField) {
        const onlyPid = chosenIds[0];
        params[projectParamField.name] = onlyPid;
        if (perProjectAgents?.[onlyPid]) effectiveAgent = perProjectAgents[onlyPid];
        if (projectOrigins?.[onlyPid]) {
          effectiveOrigin = projectOrigins[onlyPid];
        } else if (origin && originProjectId && onlyPid !== originProjectId) {
          effectiveOrigin = { kind: 'launcher' as const };
        }
      } else {
        // If user switched target project inside modal, drop stale origin so old todo/card item is NOT cross-bound
        const targetPid = typeof params.projectId === 'string' ? params.projectId : undefined;
        effectiveOrigin =
          origin && originProjectId && targetPid && targetPid !== originProjectId
            ? { kind: 'launcher' as const }
            : origin;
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
      onNotice(`已发车：${playbook.name}${playbook.kind === 'cli_session' && effectiveAgent ? ` (${effectiveAgent})` : ''}`);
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
    urgentAttention.length;

  const visibleAttention = showAllAttention ? urgentAttention : urgentAttention.slice(0, 6);

  const isLaneCollapsed = (lane: ButlerLaneView): boolean => {
    if (selectedThemeId === lane.groupId) return false;
    if (laneCollapseOverrides[lane.groupId] !== undefined) return laneCollapseOverrides[lane.groupId]!;
    return lane.collapsedByDefault;
  };

  const renderActionRow = (act: ButlerActionView) => {
    const todo = act.todoId ? todosById.get(act.todoId) : undefined;
    const pb = act.playbookId ? playbooksById.get(act.playbookId) : undefined;
    // For todo rows, todo.status is the sole source of truth for checkbox state so reopening never renders inverted
    const isDone = act.kind === 'todo' && todo ? todo.status === 'done' : act.liveState === 'done';
    const liveTone = LIVE_BADGE_TONE[act.liveState] ?? 'neutral';
    return (
      <div
        key={act.id}
        className={`butler-action-row ${isDone ? 'is-done' : ''} ${act.liveState === 'running' ? 'is-running' : ''} ${act.liveState === 'needs_you' ? 'is-needs' : ''}`}
        data-testid={`butler-action-${act.id}`}
      >
        {act.kind === 'todo' && todo ? (
          <button
            type="button"
            className="butler-check-btn"
            aria-label={isDone ? `恢复待办：${act.title}` : `完成待办：${act.title}`}
            disabled={busyId === `todo:${todo.id}`}
            onClick={() => void handleToggleTodo(todo)}
          >
            <span className={`butler-check-circle ${isDone ? 'is-checked' : ''}`} />
          </button>
        ) : (
          <span
            className={`butler-act-dot is-${liveTone}`}
            title={act.liveBadge || (act.kind === 'routine' ? '例行任务' : '方向建议')}
            aria-hidden="true"
          />
        )}

        <div className="butler-action-body">
          <div className="butler-action-line1">
            {act.priority === 'high' && !isDone && <span className="butler-prio-dot" title="高优" />}
            <span className="butler-action-title">{act.title}</span>
            {act.projectId && act.projectName && (
              <button
                type="button"
                className="butler-proj-tag is-clickable"
                onClick={() => onOpenProject(act.projectId!)}
              >
                {act.projectName}
              </button>
            )}
            {act.liveBadge && (
              <span className={`butler-tag is-${liveTone}`}>
                {act.liveState === 'running' && <span className="butler-pulse-dot" />}
                {act.liveBadge}
              </span>
            )}
          </div>
          {(act.subtitle || act.note) && (
            <p className="butler-action-sub">{act.note || act.subtitle}</p>
          )}
        </div>

        <div className="butler-action-btns">
          {(act.liveState === 'running' || act.liveState === 'needs_you') && act.linkedSessionId && (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              onClick={() => onOpenSession(act.linkedSessionId!)}
            >
              查看会话
            </button>
          )}
          {act.liveState === 'review' && (
            <>
              {act.linkedTaskId && (
                <button
                  type="button"
                  className="butler-mini-btn is-accent"
                  onClick={() => void onApproveTask(act.linkedTaskId!)}
                >
                  通过
                </button>
              )}
              {act.linkedSessionId && (
                <button
                  type="button"
                  className="butler-mini-btn"
                  onClick={() => onOpenSession(act.linkedSessionId!)}
                >
                  去验收
                </button>
              )}
            </>
          )}
          {!isDone && act.liveState !== 'running' && act.liveState !== 'needs_you' && act.liveState !== 'review' && pb && (
            <button
              type="button"
              className="butler-mini-btn is-accent"
              data-testid={`playbook-btn-${pb.id}`}
              onClick={() =>
                openTriggerModal(
                  pb,
                  { ...(act.projectId ? { projectId: act.projectId } : {}), ...(act.playbookParams ?? {}) },
                  {
                    kind: act.kind === 'todo' ? 'todo' : act.kind === 'routine' ? 'routine' : 'suggestion',
                    ...(act.todoId ? { todoId: act.todoId } : {}),
                    ...(act.cardId ? { cardId: act.cardId } : {}),
                    ...(act.cardItemKey ? { cardItemKey: act.cardItemKey } : {}),
                    ...(act.suggestionId ? { suggestionId: act.suggestionId } : {}),
                    ...(act.actionKey ? { actionKey: act.actionKey } : {}),
                  },
                )
              }
            >
              发车
            </button>
          )}
          {act.kind === 'suggestion' && act.suggestionId && (
            <>
              <button
                type="button"
                className="butler-mini-btn"
                disabled={busyId === `sug:${act.suggestionId}`}
                onClick={() => void handleSuggestionActionById(act.suggestionId!, 'accept_todo')}
              >
                采纳为待办
              </button>
              <button
                type="button"
                className="butler-mini-btn is-muted"
                disabled={busyId === `sug:${act.suggestionId}`}
                onClick={() => void handleSuggestionActionById(act.suggestionId!, 'dismiss')}
              >
                忽略
              </button>
            </>
          )}
          {act.kind === 'todo' && todo && !isDone && (
            <button
              type="button"
              className="butler-mini-btn is-muted"
              disabled={busyId === `todo:${todo.id}`}
              onClick={() => void handleSnoozeTodo(todo)}
            >
              明天
            </button>
          )}
          {act.kind === 'todo' && todo && isDone && act.closedBy === 'auto' && (
            <button
              type="button"
              className="butler-mini-btn is-muted"
              disabled={busyId === `todo:${todo.id}`}
              onClick={() => void handleToggleTodo(todo)}
            >
              撤销完成
            </button>
          )}
          {act.kind === 'todo' && todo && (
            <button
              type="button"
              className="butler-mini-btn is-muted"
              disabled={busyId === `todo:${todo.id}`}
              onClick={() => void handleDeleteTodo(todo)}
            >
              删
            </button>
          )}
        </div>
      </div>
    );
  };

  const cmdPlaceholder =
    cmdMode === 'todo'
      ? '记一条今日待办，按 Enter 立即入列…'
      : cmdMode === 'idea'
        ? '随手记一条闪念或灵感（自动留存并同步知识库）…'
        : '输入任务目标，直接为所选项目拉起一个 CLI 会话…';

  return (
    <div className="butler-view" data-testid="cockpit-view">
      <div className="butler-shell">
        {/* Top Greeting Header */}
        <header className="butler-head">
          <div className="butler-head-left">
            <h1>{snap.briefing.greeting}</h1>
            <span className="butler-date">{fmtShortDate(now, snap.timezone)}</span>
            {snap.configError && <span className="butler-pill is-danger">配置异常</span>}
          </div>
          <div className="butler-head-actions">
            {snap.briefingAiEnabled && (
              <button
                type="button"
                className="btn ghost butler-ai-btn"
                data-testid="butler-ai-brief-btn"
                disabled={busyId !== null || snap.briefingGenerating}
                onClick={() => void handleRefreshAll(true)}
                title={`使用只读 ${snap.briefingProvider} 基于今日紧凑事实包生成 AI 晨报与方向建议`}
              >
                {busyId === 'brief-ai' || snap.briefingGenerating ? 'AI 综合中…' : 'AI 更新简报'}
              </button>
            )}
            <button
              type="button"
              className="btn ghost"
              data-testid="cockpit-refresh-connectors"
              disabled={busyId !== null}
              onClick={() => void handleRefreshAll(false)}
            >
              {busyId === 'brief-sync' ? '同步中…' : '刷新'}
            </button>
            <button
              type="button"
              className="btn ghost"
              onClick={() => setDrawer({ kind: 'runs' })}
            >
              运行记录 <span className="butler-num">{snap.runs.length}</span>
            </button>
            <button
              type="button"
              className="btn ghost"
              data-testid="butler-open-projects-drawer"
              onClick={() => setDrawer({ kind: 'projects' })}
            >
              全部项目 <span className="butler-num">{totalRegisteredCount}</span>
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={busyId !== null}
              onClick={() => void handleReload()}
            >
              重载
            </button>
          </div>
        </header>

        {/* Single-line calm Command Bar */}
        <form className="butler-cmdbar" data-testid="butler-cmdbar" onSubmit={(e) => void handleCommandSubmit(e)}>
          <div className="butler-cmd-modes" role="radiogroup" aria-label="快捷指令模式">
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
            <button
              type="button"
              className={`butler-mode-btn ${cmdMode === 'launch' ? 'on' : ''}`}
              onClick={() => setCmdMode('launch')}
            >
              发车
            </button>
          </div>

          <input
            type="text"
            className="butler-cmd-input"
            data-testid="butler-cmd-input"
            value={cmdText}
            onChange={(e) => setCmdText(e.target.value)}
            placeholder={cmdPlaceholder}
            maxLength={cmdMode === 'idea' ? 1000 : 240}
          />

          {cmdMode === 'todo' && effectiveLanes.length > 0 && (
            <select
              className="butler-cmd-select"
              aria-label="归属主题"
              value={cmdGroupId || (selectedThemeId !== 'all' && selectedThemeId !== 'personal' ? selectedThemeId : '')}
              onChange={(e) => setCmdGroupId(e.target.value)}
            >
              <option value="">个人待办</option>
              {effectiveLanes.map((l) => (
                <option key={l.groupId} value={l.groupId}>
                  {l.name}
                </option>
              ))}
            </select>
          )}

          {(cmdMode === 'todo' || cmdMode === 'launch') && projects.length > 0 && (
            <select
              className="butler-cmd-select"
              aria-label="关联项目"
              value={cmdProjectId}
              onChange={(e) => setCmdProjectId(e.target.value)}
            >
              <option value="">{cmdMode === 'launch' ? projects[0]?.name : '不关联项目'}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}

          {cmdMode === 'launch' && triggerablePlaybooks.length > 0 && (
            <select
              className="butler-cmd-select"
              aria-label="白名单剧本快捷发车"
              value=""
              onChange={(e) => {
                const pb = playbooksById.get(e.target.value);
                if (pb) openTriggerModal(pb, cmdProjectId ? { projectId: cmdProjectId } : undefined, { kind: 'launcher' });
              }}
            >
              <option value="">或选白名单剧本…</option>
              {triggerablePlaybooks.map((pb) => (
                <option key={pb.id} value={pb.id}>
                  {pb.name}
                </option>
              ))}
            </select>
          )}

          {cmdMode === 'launch' && agents.length > 0 && (
            <select
              className="butler-cmd-select is-narrow"
              aria-label="执行 CLI"
              value={cmdAgent}
              onChange={(e) => setCmdAgent(e.target.value as AgentKind)}
            >
              {agents.map((a) => (
                <option key={a} value={a}>
                  {a}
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
            {busyId === 'cmd' ? '处理中' : cmdMode === 'todo' ? '加入' : cmdMode === 'idea' ? '记下' : '启动'}
          </button>
        </form>

        {/* Non-intrusive alerts */}
        {snap.configError && (
          <div className="butler-banner is-danger" role="alert">
            <span>{snap.configError}</span>
          </div>
        )}
        {snap.configWarnings.length > 0 && (
          <div className="butler-banner is-warn">
            <span>配置提示：{snap.configWarnings[0]}{snap.configWarnings.length > 1 ? `（另有 ${snap.configWarnings.length - 1} 条）` : ''}</span>
          </div>
        )}
        {warnQuotas.length > 0 && (
          <div className="butler-quota-strip" role="status">
            <span className="butler-quota-strip-label">额度注意</span>
            {warnQuotas.map((q) => (
              <span key={`${q.agent}:${q.pool}`} className={`butler-quota-chip ${q.usedPercent >= 95 ? 'is-danger' : 'is-warn'}`}>
                {q.poolLabel} <strong className="butler-num">{Math.round(q.usedPercent)}%</strong>
              </span>
            ))}
          </div>
        )}

        {/* Single-Column Theme-Centric Calm Desk */}
        <div className="butler-flow">
          {/* 1. Concise 1-line Cross-Theme Delta Strip */}
          <section className="butler-brief is-compact" data-testid="butler-brief">
            <div className="butler-brief-top">
              <div className="butler-brief-headline">{snap.briefing.headline}</div>
              <div className="butler-brief-meta">
                <span>{snap.briefing.mode === 'ai' ? `AI 幕僚 · ${snap.briefing.provider}` : '实时判断'}</span>
                {snap.briefing.generatedAt > 0 && <span className="butler-num">{fmtTime(snap.briefing.generatedAt)}</span>}
                {snap.briefing.paragraphs.length > 1 && (
                  <button
                    type="button"
                    className="butler-link-btn"
                    onClick={() => setShowBriefMore((v) => !v)}
                  >
                    {showBriefMore ? '收起' : '展开详情'}
                  </button>
                )}
              </div>
            </div>
            {snap.briefing.paragraphs.length > 0 && (
              <div className="butler-brief-body">
                {(showBriefMore ? snap.briefing.paragraphs : snap.briefing.paragraphs.slice(0, 1)).map((para, idx) => (
                  <p key={idx}>{para}</p>
                ))}
              </div>
            )}
            {snap.briefing.error && <div className="butler-brief-warn">{snap.briefing.error}</div>}
          </section>

          {/* 2. Global "待你处理" Decision Bar */}
          <section className="butler-sec butler-inbox" data-testid="butler-decisions">
            <div className="butler-sec-head">
              <h2>待你处理</h2>
              {decisionTotal > 0 && <span className="butler-count butler-num">{decisionTotal}</span>}
              {staleReviewBacklog.length > 0 && (
                <button
                  type="button"
                  className="butler-link-btn butler-stale-toggle"
                  onClick={() => setShowStaleReviews((v) => !v)}
                >
                  {showStaleReviews
                    ? '收起历史积压'
                    : `另有 ${staleReviewBacklog.length} 项超过 48h 的历史待验收`}
                </button>
              )}
            </div>

            {decisionTotal === 0 && !showStaleReviews ? (
              <div className="butler-empty-line">当前没有需要你立刻拍板、审批或介入的事项。</div>
            ) : (
              <div className="butler-decision-list">
                {snap.pendingApprovals.map((apr) => {
                  const expanded = Boolean(expandedApprovalIds[apr.approvalId]);
                  const isBusy = busyId === `apr:${apr.approvalId}`;
                  return (
                    <div key={apr.approvalId} className="butler-approval-item" data-testid={`approval-card-${apr.approvalId}`}>
                      <div className="butler-approval-top">
                        <div className="butler-approval-title-row">
                          <span className={`butler-tag is-${apr.riskLevel === 'external' ? 'danger' : 'warn'}`}>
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
                          {expanded ? '收起预览' : '查看产物内容'}
                        </button>
                      </div>
                      {expanded && (
                        <div className="butler-artifacts">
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

                {missedSchedules.map((s) => (
                  <div key={s.id} className="butler-decision-row is-warn">
                    <div className="butler-decision-body">
                      <div className="butler-decision-line1">
                        <span className="butler-dot is-warn" />
                        <strong>已错过计划：{s.name}</strong>
                        <span className="butler-muted">
                          错过 {s.missed!.missedCount} 次（{s.missed!.reason === 'runner-busy' ? '通道忙跳过' : '休眠/重启跳过'}）
                        </span>
                      </div>
                    </div>
                    <div className="butler-row-actions">
                      <button
                        type="button"
                        className="btn primary"
                        disabled={busyId === `catchup:${s.id}`}
                        onClick={() => void handleCatchup(s.id, s.missed!.latestSlotKey)}
                      >
                        补跑最新
                      </button>
                      <button
                        type="button"
                        className="btn ghost"
                        disabled={busyId === `dismiss:${s.id}`}
                        onClick={() => void handleDismissMissed(s.id)}
                      >
                        忽略
                      </button>
                    </div>
                  </div>
                ))}

                {stalledRuns.map((r) => (
                  <div key={r.runId} className="butler-decision-row is-danger">
                    <div className="butler-decision-body">
                      <div className="butler-decision-line1">
                        <span className="butler-dot is-danger" />
                        <strong>运行待核查：{r.playbookName}</strong>
                        <span className="butler-muted">{r.error || '服务中断后结果未知，已停止自动重试'}</span>
                      </div>
                    </div>
                    <div className="butler-row-actions">
                      <button
                        type="button"
                        className="btn primary"
                        disabled={busyId === `resolve:${r.runId}`}
                        onClick={() => void handleResolveRun(r.runId, true)}
                      >
                        已核查并解锁
                      </button>
                    </div>
                  </div>
                ))}

                {orphanTaintedLocks.map((l) => (
                  <div key={l.lockKeyHash} className="butler-decision-row is-danger">
                    <div className="butler-decision-body">
                      <div className="butler-decision-line1">
                        <span className="butler-dot is-danger" />
                        <strong>仓库残留独占锁：{l.label || l.lockKeyHash.slice(0, 10)}</strong>
                      </div>
                    </div>
                    <div className="butler-row-actions">
                      <button
                        type="button"
                        className="btn ghost"
                        disabled={busyId === `lock:${l.lockKeyHash}`}
                        onClick={() => void handleReleaseTaintedLock(l.lockKeyHash)}
                      >
                        手动释放锁
                      </button>
                    </div>
                  </div>
                ))}

                {visibleAttention.map(({ task, session, kind, waitMs, snippet }) => {
                  const proj = projectsById.get(task.projectId);
                  return (
                    <div key={task.id} className={`butler-decision-row ${kind === 'needs_you' ? 'is-warn' : ''}`}>
                      <div className="butler-decision-body">
                        <div className="butler-decision-line1">
                          <span className={`butler-dot ${kind === 'needs_you' ? 'is-warn' : 'is-review'}`} />
                          <span className="butler-proj-tag">{proj?.name ?? task.projectId}</span>
                          <strong className="butler-decision-title">{task.title}</strong>
                          <span className="butler-wait butler-num">{waitText(waitMs)}</span>
                        </div>
                        {snippet && <p className="butler-decision-snippet">{snippet}</p>}
                      </div>
                      <div className="butler-row-actions">
                        {kind === 'review' && (
                          <button
                            type="button"
                            className="btn ghost"
                            onClick={() => void onApproveTask(task.id)}
                          >
                            直接通过
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn ghost"
                          onClick={() => {
                            if (session?.id) onOpenSession(session.id);
                            else onOpenProject(task.projectId);
                          }}
                        >
                          {kind === 'needs_you' ? '去处理' : '去验收'}
                        </button>
                      </div>
                    </div>
                  );
                })}

                {urgentAttention.length > 6 && (
                  <button
                    type="button"
                    className="butler-link-btn butler-expand-link"
                    onClick={() => setShowAllAttention((v) => !v)}
                  >
                    {showAllAttention ? '收起列表' : `展开其余 ${urgentAttention.length - 6} 项`}
                  </button>
                )}

                {showStaleReviews && staleReviewBacklog.map(({ task, session, waitMs, snippet }) => {
                  const proj = projectsById.get(task.projectId);
                  return (
                    <div key={task.id} className="butler-decision-row is-stale">
                      <div className="butler-decision-body">
                        <div className="butler-decision-line1">
                          <span className="butler-dot" />
                          <span className="butler-proj-tag">{proj?.name ?? task.projectId}</span>
                          <strong className="butler-decision-title">{task.title}</strong>
                          <span className="butler-wait butler-num">积压 {waitText(waitMs)}</span>
                        </div>
                        {snippet && <p className="butler-decision-snippet">{snippet}</p>}
                      </div>
                      <div className="butler-row-actions">
                        <button type="button" className="btn ghost" onClick={() => void onApproveTask(task.id)}>
                          直接通过
                        </button>
                        <button
                          type="button"
                          className="btn ghost"
                          onClick={() => {
                            if (session?.id) onOpenSession(session.id);
                            else onOpenProject(task.projectId);
                          }}
                        >
                          去验收
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3. Theme Filter Bar + Theme-Centric Workspace */}
          <section className="butler-sec butler-workspace" data-testid="butler-todos">
            <div className="butler-theme-bar" role="tablist" aria-label="按主题筛选">
              <div className="butler-theme-tabs">
                <button
                  type="button"
                  role="tab"
                  aria-selected={selectedThemeId === 'all'}
                  className={`butler-theme-tab ${selectedThemeId === 'all' ? 'on' : ''}`}
                  onClick={() => setSelectedThemeId('all')}
                >
                  全部主题
                </button>
                {effectiveLanes.map((lane) => {
                  const badgeCount = lane.counts.needsYou + lane.counts.running + lane.counts.openActions;
                  return (
                    <button
                      key={lane.groupId}
                      type="button"
                      role="tab"
                      aria-selected={selectedThemeId === lane.groupId}
                      className={`butler-theme-tab ${selectedThemeId === lane.groupId ? 'on' : ''}`}
                      onClick={() => setSelectedThemeId(lane.groupId)}
                    >
                      <span>{lane.name}</span>
                      {badgeCount > 0 && <span className="butler-theme-tab-num butler-num">{badgeCount}</span>}
                    </button>
                  );
                })}
                <button
                  type="button"
                  role="tab"
                  aria-selected={selectedThemeId === 'personal'}
                  className={`butler-theme-tab ${selectedThemeId === 'personal' ? 'on' : ''}`}
                  onClick={() => setSelectedThemeId('personal')}
                >
                  <span>个人待办</span>
                  {(snap.personalActions?.length ?? 0) > 0 && (
                    <span className="butler-theme-tab-num butler-num">{snap.personalActions.length}</span>
                  )}
                </button>
              </div>
              <button
                type="button"
                className="butler-link-btn butler-theme-edit-btn"
                onClick={() => setDrawer({ kind: 'projects' })}
              >
                编辑分类 / 拖拽项目
              </button>
            </div>

            {visibleLanes.length > 0 && (
              <div className="butler-lanes">
                {visibleLanes.map((lane) => {
                  const collapsed = isLaneCollapsed(lane);
                  const showDone = Boolean(expandedDoneLanes[lane.groupId]);
                  const laneProjects = lane.activeProjects.slice(0, 6);
                  // Detect batch-launchable idle cli_session actions in this lane (e.g. morning scheduled growth sites)
                  const laneBatchGroups = new Map<
                    string,
                    { playbook: CockpitPlaybookView; projectIds: string[]; projectOrigins: Record<string, CockpitRunOrigin> }
                  >();
                  for (const act of lane.actions) {
                    if (act.liveState !== 'idle' || !act.playbookId || !act.projectId) continue;
                    const pb = playbooksById.get(act.playbookId);
                    if (!pb || pb.kind !== 'cli_session' || !pb.paramsSchema.some((s) => s.type === 'projectId')) continue;
                    let bucket = laneBatchGroups.get(pb.id);
                    if (!bucket) {
                      bucket = { playbook: pb, projectIds: [], projectOrigins: {} };
                      laneBatchGroups.set(pb.id, bucket);
                    }
                    if (!bucket.projectIds.includes(act.projectId)) {
                      bucket.projectIds.push(act.projectId);
                      bucket.projectOrigins[act.projectId] = {
                        kind: act.kind === 'todo' ? 'todo' : act.kind === 'routine' ? 'routine' : 'suggestion',
                        ...(act.todoId ? { todoId: act.todoId } : {}),
                        ...(act.cardId ? { cardId: act.cardId } : {}),
                        ...(act.cardItemKey ? { cardItemKey: act.cardItemKey } : {}),
                        ...(act.suggestionId ? { suggestionId: act.suggestionId } : {}),
                        ...(act.actionKey ? { actionKey: act.actionKey } : {}),
                      };
                    }
                  }
                  let laneBatch:
                    | { playbook: CockpitPlaybookView; projectIds: string[]; projectOrigins: Record<string, CockpitRunOrigin> }
                    | undefined;
                  for (const g of laneBatchGroups.values()) {
                    if (g.projectIds.length >= 2 && (!laneBatch || g.projectIds.length > laneBatch.projectIds.length)) {
                      laneBatch = g;
                    }
                  }
                  return (
                    <article
                      key={lane.groupId}
                      className={`butler-lane ${collapsed ? 'is-collapsed' : ''}`}
                      data-testid={`butler-lane-${lane.groupId}`}
                    >
                      <header
                        className="butler-lane-head"
                        onClick={() =>
                          setLaneCollapseOverrides((prev) => ({
                            ...prev,
                            [lane.groupId]: !collapsed,
                          }))
                        }
                      >
                        <div className="butler-lane-title-wrap">
                          <span className="butler-lane-chevron" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                          <h3>{lane.name}</h3>
                          <span className="butler-lane-summary">{lane.summary}</span>
                        </div>
                        <div className="butler-lane-pills">
                          {laneBatch && (
                            <button
                              type="button"
                              className="butler-mini-btn is-accent"
                              data-testid={`lane-batch-launch-${lane.groupId}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                openTriggerModal(laneBatch.playbook, undefined, undefined, {
                                  projectIds: laneBatch.projectIds,
                                  dueProjectIds: laneBatch.projectIds,
                                  projectOrigins: laneBatch.projectOrigins,
                                });
                              }}
                            >
                              一键批量发车 ({laneBatch.projectIds.length} 站)
                            </button>
                          )}
                          {lane.counts.running > 0 && (
                            <span className="butler-tag is-info butler-num">进行中 {lane.counts.running}</span>
                          )}
                          {lane.counts.needsYou > 0 && (
                            <span className="butler-tag is-warn butler-num">需要你 {lane.counts.needsYou}</span>
                          )}
                          {lane.backlog.staleReviewCount > 0 && (
                            <span className="butler-muted butler-num">积压 {lane.backlog.staleReviewCount}</span>
                          )}
                        </div>
                      </header>

                      {!collapsed && (
                        <div className="butler-lane-body">
                          {lane.pulseCards.length > 0 && (
                            <div className="butler-lane-pulses">
                              {lane.pulseCards.map((c) => (
                                <div
                                  key={`${c.sourceKind}:${c.sourceId}:${c.id}`}
                                  className={`butler-lane-pulse ${c.degraded ? 'is-degraded' : ''} ${c.severity === 'warn' ? 'is-warn' : ''}`}
                                  data-testid={`cockpit-card-${c.id}`}
                                  role="button"
                                  tabIndex={0}
                                  onClick={() => setDrawer({ kind: 'card', cardId: c.id })}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      setDrawer({ kind: 'card', cardId: c.id });
                                    }
                                  }}
                                >
                                  <div className="butler-lane-pulse-main">
                                    <strong>{c.title}</strong>
                                    <span className="butler-lane-pulse-sum">{c.summary}</span>
                                  </div>
                                  <div className="butler-lane-pulse-right">
                                    {c.metrics && c.metrics.slice(0, 3).map((m, idx) => (
                                      <span key={idx} className={`butler-tag is-${m.tone === 'ok' ? 'ok' : m.tone === 'warn' ? 'warn' : m.tone === 'danger' ? 'danger' : 'neutral'}`}>
                                        {m.label} <strong className="butler-num">{m.value}</strong>
                                      </span>
                                    ))}
                                    <button
                                      type="button"
                                      className="butler-mini-btn"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setDrawer({ kind: 'card', cardId: c.id });
                                      }}
                                    >
                                      详情
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          {lane.actions.length > 0 ? (
                            <div className="butler-action-list">
                              {lane.actions.map(renderActionRow)}
                            </div>
                          ) : lane.pulseCards.length === 0 ? (
                            <div className="butler-lane-quiet">该主题暂无待推进动作。</div>
                          ) : null}

                          {lane.doneTodayActions.length > 0 && (
                            <div className="butler-lane-done">
                              <button
                                type="button"
                                className="butler-link-btn"
                                onClick={() =>
                                  setExpandedDoneLanes((prev) => ({ ...prev, [lane.groupId]: !showDone }))
                                }
                              >
                                {showDone ? '收起今日已完成' : `今日已完成 (${lane.doneTodayActions.length})`}
                              </button>
                              {showDone && (
                                <div className="butler-action-list is-done-list">
                                  {lane.doneTodayActions.map(renderActionRow)}
                                </div>
                              )}
                            </div>
                          )}

                          {laneProjects.length > 0 && (
                            <div className="butler-lane-projects">
                              <span className="butler-lane-sub-label">今日动态项目</span>
                              <div className="butler-lane-proj-grid">
                                {laneProjects.map((pid) => {
                                  const proj = projectsById.get(pid);
                                  if (!proj) return null;
                                  const sig = snap.projectSignals[pid];
                                  const dirty = sig?.dirtyCount ?? git[pid]?.dirty ?? 0;
                                  return (
                                    <button
                                      key={pid}
                                      type="button"
                                      className="butler-lane-proj-chip"
                                      onClick={() => onOpenProject(pid)}
                                    >
                                      <div className="butler-lane-proj-top">
                                        <span className="butler-radar-name">{proj.name}</span>
                                        {sig?.blocker && <span className="butler-tag is-danger">阻塞</span>}
                                        {sig && sig.activeTaskCount > 0 && (
                                          <span className="butler-tag is-info butler-num">运行 {sig.activeTaskCount}</span>
                                        )}
                                        {dirty > 0 && <span className="butler-dirty butler-num">+{dirty}</span>}
                                      </div>
                                      {(sig?.nextStep || sig?.lastCommitSubject) && (
                                        <div className="butler-lane-proj-sub">
                                          {sig.nextStep
                                            ? `下一步：${sig.nextStep}`
                                            : `${sig.lastCommitSubject}${sig.lastCommitAt ? ` · ${fmtRelativeTime(sig.lastCommitAt, now)}` : ''}`}
                                        </div>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}

            {(selectedThemeId === 'all' || selectedThemeId === 'personal') && (
              <div className="butler-personal-box">
                <div className="butler-sec-head">
                  <h2>个人待办与未归类事项</h2>
                  {(snap.personalActions?.length ?? 0) > 0 && (
                    <span className="butler-count butler-num">{snap.personalActions.length}</span>
                  )}
                </div>
                {(snap.personalActions?.length ?? 0) === 0 ? (
                  <div className="butler-empty-line">
                    没有未归类待办。在上方指令栏输入待办即可按主题或个人入列。
                  </div>
                ) : (
                  <div className="butler-action-list">
                    {snap.personalActions.map(renderActionRow)}
                  </div>
                )}

                {closedTodos.length > 0 && (
                  <div className="butler-closed-todos">
                    <button
                      type="button"
                      className="butler-link-btn"
                      onClick={() => setShowClosedTodos((v) => !v)}
                    >
                      {showClosedTodos ? '收起历史完成 / 已推迟' : `全部已完成 / 已推迟待办 (${closedTodos.length})`}
                    </button>
                    {showClosedTodos && (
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
                              删除
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* SLIDE-OVER DRAWER: All 24 Projects by Track / Pulse Detail / Runs */}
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
                    <span className="butler-muted">{projects.length} 个工作台项目 · {displayGroups.length} 个分类（支持拖拽与编辑）</span>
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
                      + 新建分类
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
                                <span className="butler-muted butler-num">{regProjs.length} 个活跃</span>
                                {isRealGrp && (
                                  <>
                                    <button
                                      type="button"
                                      className="butler-mini-btn"
                                      title="重命名分类"
                                      onClick={() => {
                                        setEditingGroupId(grp.id);
                                        setEditingGroupName(grp.name);
                                      }}
                                    >
                                      改名
                                    </button>
                                    {grpIdx > 0 && (
                                      <button
                                        type="button"
                                        className="butler-mini-btn"
                                        title="上移"
                                        onClick={() => void handleMoveGroupOrder(grp.id, -1)}
                                      >
                                        ↑
                                      </button>
                                    )}
                                    {grpIdx < displayGroups.length - 1 && (
                                      <button
                                        type="button"
                                        className="butler-mini-btn"
                                        title="下移"
                                        onClick={() => void handleMoveGroupOrder(grp.id, 1)}
                                      >
                                        ↓
                                      </button>
                                    )}
                                    {displayGroups.length > 1 && (
                                      <button
                                        type="button"
                                        className="butler-mini-btn is-muted"
                                        title="删除分类"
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
                                      <span className="butler-radar-name">{p.name}</span>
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
                              {showUnreg ? '收起注册表项目' : `+ 展开注册表未加入项目 (${unregProjs.length})`}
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

            {drawer.kind === 'card' && activeCardForDrawer && (
              <>
                <div className="butler-drawer-head">
                  <div>
                    <h3>{activeCardForDrawer.title}</h3>
                    <span className="butler-muted">
                      {activeCardForDrawer.sourceName}
                      {activeCardForDrawer.updatedAt ? ` · ${fmtTime(activeCardForDrawer.updatedAt)}` : ''}
                    </span>
                  </div>
                  <div className="butler-drawer-head-acts">
                    {activeCardForDrawer.sourceKind === 'run' && activeCardForDrawer.playbookId && playbooksById.has(activeCardForDrawer.playbookId) && (
                      <button
                        type="button"
                        className="btn ghost"
                        disabled={busyId !== null}
                        onClick={() => void handleRescanCard(activeCardForDrawer.playbookId!)}
                      >
                        {busyId === `rescan:${activeCardForDrawer.playbookId}` ? '扫描中…' : '重新扫描'}
                      </button>
                    )}
                    <button type="button" className="btn ghost" onClick={() => setDrawer(null)}>关闭</button>
                  </div>
                </div>
                <div className="butler-drawer-body">
                  <p className="butler-drawer-summary">{activeCardForDrawer.summary}</p>
                  {activeCardForDrawer.metrics && activeCardForDrawer.metrics.length > 0 && (
                    <div className="butler-drawer-metrics">
                      {activeCardForDrawer.metrics.map((m, idx) => (
                        <div key={idx} className={`butler-pm tone-${m.tone ?? 'neutral'}`}>
                          <span className="butler-pm-label">{m.label}</span>
                          <strong className="butler-num">{m.value}</strong>
                        </div>
                      ))}
                    </div>
                  )}
                  {activeCardForDrawer.items && activeCardForDrawer.items.length > 0 && (
                    <div className="butler-detail-items">
                      {activeCardForDrawer.items.map((it, idx) => {
                        const suggestedPb = activeCardForDrawer.suggestedPlaybook
                          ? playbooksById.get(activeCardForDrawer.suggestedPlaybook.playbookId)
                          : undefined;
                        return (
                          <div key={idx} className="butler-detail-item">
                            <div className="butler-detail-item-top">
                              <strong className="butler-detail-item-title">{it.title}</strong>
                              <div className="butler-detail-item-right">
                                {it.badge && <span className={`butler-tag is-${it.tone ?? 'info'}`}>{it.badge}</span>}
                                {it.sessionId ? (
                                  <button
                                    type="button"
                                    className="butler-mini-btn is-accent"
                                    onClick={() => {
                                      setDrawer(null);
                                      onOpenSession(it.sessionId!);
                                    }}
                                  >
                                    查看会话
                                  </button>
                                ) : it.projectId && suggestedPb ? (
                                  <button
                                    type="button"
                                    className="butler-mini-btn"
                                    onClick={() => {
                                      setDrawer(null);
                                      openTriggerModal(
                                        suggestedPb,
                                        {
                                          ...(activeCardForDrawer.suggestedPlaybook?.params ?? {}),
                                          projectId: it.projectId,
                                        },
                                        {
                                          kind: 'card',
                                          cardId: activeCardForDrawer.id,
                                          cardItemKey: it.title,
                                        },
                                      );
                                    }}
                                  >
                                    发车
                                  </button>
                                ) : null}
                              </div>
                            </div>
                            {it.subtitle && <p className="butler-detail-item-sub">{it.subtitle}</p>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {activeCardForDrawer.suggestedPlaybook && playbooksById.has(activeCardForDrawer.suggestedPlaybook.playbookId) && (() => {
                    const sp = activeCardForDrawer.suggestedPlaybook!;
                    const pb = playbooksById.get(sp.playbookId)!;
                    const supportsBatch = pb.kind === 'cli_session' && pb.paramsSchema.some((s) => s.type === 'projectId');
                    const dueItems = supportsBatch
                      ? (activeCardForDrawer.items ?? []).filter(
                          (it) => it.projectId && it.badge === '待开局' && !it.liveStatus,
                        )
                      : [];
                    const dueIds = [...new Set(dueItems.map((it) => it.projectId!))];
                    const dueOrigins: Record<string, CockpitRunOrigin> = {};
                    for (const it of dueItems) {
                      if (it.projectId && !dueOrigins[it.projectId]) {
                        dueOrigins[it.projectId] = {
                          kind: 'card',
                          cardId: activeCardForDrawer.id,
                          cardItemKey: it.title,
                        };
                      }
                    }
                    return (
                      <div className="butler-drawer-cta">
                        <button
                          type="button"
                          className="btn primary"
                          data-testid="drawer-primary-launch-btn"
                          onClick={() => {
                            setDrawer(null);
                            if (dueIds.length >= 2) {
                              openTriggerModal(pb, sp.params, undefined, {
                                projectIds: dueIds,
                                dueProjectIds: dueIds,
                                projectOrigins: dueOrigins,
                              });
                            } else {
                              openTriggerModal(pb, sp.params, {
                                kind: 'card',
                                cardId: activeCardForDrawer.id,
                              });
                            }
                          }}
                        >
                          {dueIds.length >= 2 ? `一键批量发车（${dueIds.length} 站待开局）` : sp.label}
                        </button>
                      </div>
                    );
                  })()}
                </div>
              </>
            )}

            {drawer.kind === 'runs' && (
              <>
                <div className="butler-drawer-head">
                  <div>
                    <h3>近期运行账本</h3>
                    <span className="butler-muted">最近 {snap.runs.length} 次脚本与白名单剧本执行</span>
                  </div>
                  <button type="button" className="btn ghost" onClick={() => setDrawer(null)}>关闭</button>
                </div>
                <div className="butler-drawer-body">
                  <div className="butler-detail-items">
                    {snap.runs.slice(0, 20).map((r) => (
                      <div key={r.runId} className="butler-detail-item">
                        <div className="butler-detail-item-top">
                          <strong className="butler-detail-item-title">{r.playbookName}</strong>
                          <span className={`butler-tag is-${r.status === 'succeeded' ? 'ok' : r.status === 'failed' || r.status === 'timed_out' ? 'danger' : 'warn'}`}>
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
          </div>
        </div>
      )}

      {/* Playbook Trigger Modal */}
      {triggerModal && (() => {
        const pb = triggerModal.playbook;
        const projectParamField = pb.paramsSchema.find((s) => s.type === 'projectId');
        const isMultiProjectCli = pb.kind === 'cli_session' && Boolean(projectParamField);
        const selectedIds = triggerModal.selectedProjectIds ?? [];
        const selectedSet = new Set(selectedIds);
        const dueSet = new Set(triggerModal.dueProjectIds ?? []);
        const groupProjects = pb.groupId
          ? projects.filter((p) => snap.projectLinks[p.id]?.groupId === pb.groupId)
          : [];
        const groupNameById = new Map(snap.groups.map((g) => [g.id, g.name]));
        const projectFilter = triggerModal.projectFilter ?? (groupProjects.length > 0 ? 'group' : 'all');
        const visibleProjects = projectFilter === 'group' && groupProjects.length > 0 ? groupProjects : projects;
        const availableAgents =
          agents.length > 0
            ? agents
            : ([triggerModal.agent ?? pb.agent].filter(Boolean) as AgentKind[]);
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
        const setSelection = (nextIds: string[]) => {
          setTriggerModal((cur) => {
            if (!cur) return null;
            const unique = [...new Set(nextIds)];
            return {
              ...cur,
              selectedProjectIds: unique,
              values: projectParamField ? { ...cur.values, [projectParamField.name]: unique[0] ?? '' } : cur.values,
              error: undefined,
              idempotencyKey: genIdempotencyKey(`pb-${cur.playbook.id}`),
            };
          });
        };

        return (
        <div className="cockpit-modal-backdrop" onClick={() => setTriggerModal(null)}>
          <div className={`cockpit-modal ${isMultiProjectCli ? 'is-wide' : ''}`} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3>{pb.name}</h3>
            {pb.description && <p className="butler-desc">{pb.description}</p>}

            {triggerModal.batchResult ? (
              <div className="cockpit-batch-result" data-testid="cockpit-batch-result">
                <div className="butler-meta-row">
                  <span className="butler-tag is-ok butler-num">已启动 {triggerModal.batchResult.startedCount}</span>
                  {triggerModal.batchResult.skippedCount > 0 && (
                    <span className="butler-tag is-warn butler-num">已跳过 {triggerModal.batchResult.skippedCount}</span>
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
                        <span
                          className={`butler-tag ${
                            item.status === 'started' ? 'is-ok' : item.status === 'skipped' ? 'is-warn' : 'is-danger'
                          }`}
                        >
                          {item.status === 'started' ? '已启动' : item.status === 'skipped' ? '运行中已跳过' : '失败'}
                        </span>
                      </div>
                      {item.message && item.status !== 'started' && (
                        <div className="butler-muted">{item.message}</div>
                      )}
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
                          打开会话
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <div className="cockpit-modal-actions">
                  <button type="button" className="btn primary" onClick={() => setTriggerModal(null)}>
                    完成
                  </button>
                </div>
              </div>
            ) : (
            <>
            <div className="butler-meta-row">
              <span className="butler-tag">{RISK_LABEL[pb.riskLevel]}</span>
              <span className="butler-muted">
                {pb.kind === 'cli_session'
                  ? selectedIds.length >= 2
                    ? `将批量拉起 ${selectedIds.length} 个交互会话（默认 ${defaultAgent}）`
                    : `将拉起 ${defaultAgent} 交互会话`
                  : '确定性脚本'}
              </span>
            </div>

            {pb.kind === 'cli_session' && (
              <div className="cockpit-field">
                <span>{selectedIds.length >= 2 ? '默认执行 Agent *' : '执行 Agent *'}</span>
                <div className="cockpit-agent-picker" role="radiogroup" aria-label="选择执行 Agent" data-testid="cockpit-agent-picker">
                  {availableAgents.map((ag) => {
                    const active = defaultAgent === ag;
                    const pool = snap.quotaPools.find((q) => q.agent === ag && !q.expired);
                    const remText = pool ? `余 ${Math.max(0, Math.round(pool.remainingPercent))}%` : '';
                    return (
                      <button
                        key={ag}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`cockpit-agent-chip ${active ? 'on' : ''}`}
                        data-testid={`cockpit-agent-opt-${ag}`}
                        onClick={() =>
                          setTriggerModal((cur) =>
                            cur
                              ? {
                                  ...cur,
                                  agent: ag,
                                  quotaError: undefined,
                                  forceOnLowQuota: false,
                                  idempotencyKey: genIdempotencyKey(`pb-${cur.playbook.id}`),
                                }
                              : null,
                          )
                        }
                      >
                        <span className="cockpit-agent-chip-name">{ag}</span>
                        {remText && <span className="cockpit-agent-chip-quota butler-num">{remText}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {pb.paramsSchema.length > 0 && (
              <div className="cockpit-modal-fields">
                {pb.paramsSchema.map((s) => {
                  if (s.type === 'projectId' && isMultiProjectCli) {
                    return (
                      <div key={s.name} className="cockpit-field" data-testid="cockpit-project-picker">
                        <div className="cockpit-proj-head">
                          <span>
                            {s.label}{s.required ? ' *' : ''}{' '}
                            <strong className="butler-num">（已选 {selectedIds.length}）</strong>
                          </span>
                          <div className="cockpit-proj-tools">
                            {groupProjects.length > 0 && (
                              <>
                                <button
                                  type="button"
                                  className={`cockpit-proj-pill ${projectFilter === 'group' ? 'on' : ''}`}
                                  onClick={() => setTriggerModal((cur) => (cur ? { ...cur, projectFilter: 'group' } : null))}
                                >
                                  本赛道 ({groupProjects.length})
                                </button>
                                <button
                                  type="button"
                                  className={`cockpit-proj-pill ${projectFilter === 'all' ? 'on' : ''}`}
                                  onClick={() => setTriggerModal((cur) => (cur ? { ...cur, projectFilter: 'all' } : null))}
                                >
                                  全部 ({projects.length})
                                </button>
                              </>
                            )}
                            {dueSet.size > 0 && (
                              <button
                                type="button"
                                className="cockpit-proj-pill"
                                onClick={() => setSelection([...dueSet])}
                              >
                                待开局 ({dueSet.size})
                              </button>
                            )}
                            <button
                              type="button"
                              className="cockpit-proj-pill"
                              onClick={() => setSelection(visibleProjects.map((p) => p.id))}
                            >
                              全选
                            </button>
                            <button
                              type="button"
                              className="cockpit-proj-pill"
                              onClick={() => setSelection([])}
                            >
                              清空
                            </button>
                          </div>
                        </div>

                        <div className="cockpit-proj-list">
                          {visibleProjects.map((p) => {
                            const checked = selectedSet.has(p.id);
                            const pGroupId = snap.projectLinks[p.id]?.groupId;
                            const pGroupName = pGroupId ? groupNameById.get(pGroupId) : undefined;
                            const overrideAgent = triggerModal.perProjectAgents?.[p.id];
                            return (
                              <div key={p.id} className={`cockpit-proj-row ${checked ? 'is-checked' : ''}`}>
                                <label className="cockpit-proj-check">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    data-testid={`cockpit-proj-chk-${p.id}`}
                                    onChange={() => toggleProject(p.id)}
                                  />
                                  <span className="cockpit-proj-name">{p.name}</span>
                                  {dueSet.has(p.id) && <span className="butler-tag is-warn">待开局</span>}
                                  {projectFilter === 'all' && pGroupName && (
                                    <span className="butler-muted cockpit-proj-grp">{pGroupName}</span>
                                  )}
                                </label>
                                {checked && triggerModal.showPerProjectAgent && availableAgents.length > 1 && (
                                  <select
                                    className="cockpit-proj-agent-sel"
                                    aria-label={`${p.name} 指定 Agent`}
                                    data-testid={`cockpit-proj-agent-${p.id}`}
                                    value={overrideAgent ?? ''}
                                    onChange={(e) => {
                                      const val = e.target.value as AgentKind | '';
                                      setTriggerModal((cur) => {
                                        if (!cur) return null;
                                        const nextMap = { ...(cur.perProjectAgents ?? {}) };
                                        if (val) nextMap[p.id] = val;
                                        else delete nextMap[p.id];
                                        return {
                                          ...cur,
                                          perProjectAgents: nextMap,
                                          quotaError: undefined,
                                          forceOnLowQuota: false,
                                          idempotencyKey: genIdempotencyKey(`pb-${cur.playbook.id}`),
                                        };
                                      });
                                    }}
                                  >
                                    <option value="">跟随默认 ({defaultAgent})</option>
                                    {availableAgents.map((ag) => (
                                      <option key={ag} value={ag}>{ag}</option>
                                    ))}
                                  </select>
                                )}
                              </div>
                            );
                          })}
                          {visibleProjects.length === 0 && (
                            <div className="butler-empty-line">当前筛选下暂无可选项目</div>
                          )}
                        </div>

                        {selectedIds.length >= 2 && availableAgents.length > 1 && (
                          <div className="cockpit-proj-foot">
                            <button
                              type="button"
                              className={`cockpit-proj-pill ${triggerModal.showPerProjectAgent ? 'on' : ''}`}
                              data-testid="cockpit-toggle-per-project-agent"
                              onClick={() =>
                                setTriggerModal((cur) =>
                                  cur ? { ...cur, showPerProjectAgent: !cur.showPerProjectAgent } : null,
                                )
                              }
                            >
                              {triggerModal.showPerProjectAgent ? '收起按站分派 Agent' : '按项目单独指定 Agent'}
                            </button>
                            {Object.keys(triggerModal.perProjectAgents ?? {}).length > 0 && (
                              <span className="butler-muted">
                                已自定义 {Object.keys(triggerModal.perProjectAgents ?? {}).length} 项
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  }

                  return (
                    <label key={s.name} className="cockpit-field">
                      <span>{s.label}{s.required ? ' *' : ''}</span>
                      {s.type === 'projectId' ? (
                        <select
                          value={String(triggerModal.values[s.name] ?? '')}
                          onChange={(e) => setTriggerModal((cur) => (cur ? { ...cur, values: { ...cur.values, [s.name]: e.target.value } } : null))}
                        >
                          <option value="">请选择项目</option>
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                          ))}
                        </select>
                      ) : s.enum && s.enum.length > 0 ? (
                        <select
                          value={String(triggerModal.values[s.name] ?? '')}
                          onChange={(e) => setTriggerModal((cur) => (cur ? { ...cur, values: { ...cur.values, [s.name]: e.target.value } } : null))}
                        >
                          {s.enum.map((opt) => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                      ) : s.type === 'boolean' ? (
                        <input
                          type="checkbox"
                          checked={Boolean(triggerModal.values[s.name])}
                          onChange={(e) => setTriggerModal((cur) => (cur ? { ...cur, values: { ...cur.values, [s.name]: e.target.checked } } : null))}
                        />
                      ) : (
                        <input
                          type={s.type === 'number' ? 'number' : 'text'}
                          value={String(triggerModal.values[s.name] ?? '')}
                          onChange={(e) => setTriggerModal((cur) => (cur ? { ...cur, values: { ...cur.values, [s.name]: e.target.value } } : null))}
                        />
                      )}
                    </label>
                  );
                })}
              </div>
            )}

            {isMultiProjectCli && selectedIds.length >= 3 && (
              <div className="butler-banner is-info">
                <span>
                  提示：同时拉起 {selectedIds.length} 个会话会并发消耗所选 Agent 额度；若多站需操作同一浏览器（GEO / 养号），建议按站分派不同 Agent 或分批执行。
                </span>
              </div>
            )}

            {pb.riskLevel === 'write-local' && (
              <div className="butler-banner is-warn">
                <span>
                  {isMultiProjectCli && selectedIds.length >= 2
                    ? `该剧本会修改以下 ${selectedIds.length} 个项目的本地工作区（${selectedIds.map((id) => projectsById.get(id)?.name ?? id).join('、')}），请二次确认后发车。`
                    : '该剧本会修改本地工作区文件，请二次确认后发车。'}
                </span>
                <label className="butler-check-inline">
                  <input
                    type="checkbox"
                    checked={triggerModal.confirmed}
                    onChange={(e) =>
                      setTriggerModal((cur) =>
                        cur
                          ? { ...cur, confirmed: e.target.checked, idempotencyKey: genIdempotencyKey(`pb-${cur.playbook.id}`) }
                          : null,
                      )
                    }
                  />
                  <span>我已确认参数无误，允许改动本地工作区</span>
                </label>
              </div>
            )}

            {triggerModal.quotaError && (
              <div className="butler-banner is-warn">
                <span>{triggerModal.quotaError}</span>
                <label className="butler-check-inline">
                  <input
                    type="checkbox"
                    checked={triggerModal.forceOnLowQuota}
                    onChange={(e) =>
                      setTriggerModal((cur) =>
                        cur
                          ? { ...cur, forceOnLowQuota: e.target.checked, idempotencyKey: genIdempotencyKey(`pb-${cur.playbook.id}`) }
                          : null,
                      )
                    }
                  />
                  <span>仍坚持启动所选 CLI（不自动换模）</span>
                </label>
              </div>
            )}

            {triggerModal.error && (
              <div className="butler-banner is-danger">
                <span>{triggerModal.error}</span>
                {triggerModal.conflictSessionId && (
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => {
                      const sid = triggerModal.conflictSessionId!;
                      setTriggerModal(null);
                      onOpenSession(sid);
                    }}
                  >
                    打开正在运行的会话
                  </button>
                )}
              </div>
            )}

            <div className="cockpit-modal-actions">
              <button type="button" className="btn ghost" onClick={() => setTriggerModal(null)}>取消</button>
              <button
                type="button"
                className="btn primary"
                data-testid="cockpit-trigger-submit"
                disabled={
                  busyId === `pb:${pb.id}` ||
                  (isMultiProjectCli && selectedIds.length === 0) ||
                  (pb.riskLevel === 'write-local' && !triggerModal.confirmed) ||
                  (Boolean(triggerModal.quotaError) && !triggerModal.forceOnLowQuota)
                }
                onClick={() => void submitTriggerModal()}
              >
                {busyId === `pb:${pb.id}`
                  ? '发车中…'
                  : isMultiProjectCli && selectedIds.length >= 2
                    ? `批量发车 (${selectedIds.length} 个项目)`
                    : '确认发车'}
              </button>
            </div>
            </>
            )}
          </div>
        </div>
        );
      })()}
    </div>
  );
}
