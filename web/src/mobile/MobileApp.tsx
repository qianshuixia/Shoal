import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClientMsg, MobileDeviceScope, MobileRouteVia, ServerMsg, SessionActivity, Snapshot, Task } from '../../../shared/protocol.ts';
import { delegationDisplayTitle } from '../../../shared/protocol.ts';
import type { TaskSearchScope } from '../../../shared/taskSearch.ts';
import { usePrivacyState } from '../privacy.ts';
import { redactSessionIdNotice } from '../util.ts';
import { connect, send } from '../ws.ts';
import { isTransientError, mobileGet, mobilePost, setMobileUnauthorizedHandler } from './api.ts';
import type { TermStreamEvent } from './EmergencyTerminalDrawer.tsx';
import { buildMobileHomeHierarchy, type MobileHomeTab } from './homeModel.ts';
import { MobileHome, type MobileServerSearchCache } from './MobileHome.tsx';
import { NewTaskSheet } from './MobileSheets.tsx';
import { MobileTaskView } from './MobileTaskView.tsx';
import { PairScreen } from './PairScreen.tsx';
import { dropLayersForExit, useBackLayer } from './useBackLayer.ts';

interface MobileToast {
  id: number;
  text: string;
  action?: { label: string; onClick(): void };
}

function parseHashRoute(): { pairToken: string | null; taskId: string | null } {
  if (typeof location === 'undefined') return { pairToken: null, taskId: null };
  const h = location.hash.replace(/^#/, '');
  if (!h) return { pairToken: null, taskId: null };
  const params = new URLSearchParams(h);
  return {
    pairToken: params.get('pair'),
    taskId: params.get('task'),
  };
}

function applyServerMsg(prev: Snapshot, m: ServerMsg): Snapshot {
  switch (m.t) {
    case 'snapshot':
      return m.state;
    case 'project': {
      const idx = prev.projects.findIndex((p) => p.id === m.project.id);
      const projects = idx >= 0
        ? prev.projects.map((p, i) => (i === idx ? m.project : p))
        : [...prev.projects, m.project];
      return { ...prev, projects };
    }
    case 'project-removed': {
      const git = { ...prev.git };
      delete git[m.id];
      const dropTaskIds = new Set(prev.tasks.filter((t) => t.projectId === m.id).map((t) => t.id));
      const dropSessIds = new Set(prev.sessions.filter((s) => dropTaskIds.has(s.taskId)).map((s) => s.id));
      const activity = prev.activity
        ? Object.fromEntries(Object.entries(prev.activity).filter(([sid]) => !dropSessIds.has(sid)))
        : prev.activity;
      return {
        ...prev,
        projects: prev.projects.filter((p) => p.id !== m.id),
        tasks: prev.tasks.filter((t) => !dropTaskIds.has(t.id)),
        sessions: prev.sessions.filter((s) => !dropSessIds.has(s.id)),
        cards: prev.cards.filter((c) => !dropTaskIds.has(c.taskId)),
        activity,
        git,
      };
    }
    case 'task': {
      const idx = prev.tasks.findIndex((t) => t.id === m.task.id);
      const tasks = idx >= 0
        ? prev.tasks.map((t, i) => (i === idx ? m.task : t))
        : [...prev.tasks, m.task];
      return { ...prev, tasks };
    }
    case 'task-removed': {
      const dropSessIds = new Set(prev.sessions.filter((s) => s.taskId === m.id).map((s) => s.id));
      const activity = prev.activity
        ? Object.fromEntries(Object.entries(prev.activity).filter(([sid]) => !dropSessIds.has(sid)))
        : prev.activity;
      return {
        ...prev,
        tasks: prev.tasks.filter((t) => t.id !== m.id),
        sessions: prev.sessions.filter((s) => s.taskId !== m.id),
        cards: prev.cards.filter((c) => c.taskId !== m.id),
        activity,
      };
    }
    case 'card': {
      const cards = prev.cards.some((c) => c.id === m.card.id)
        ? prev.cards.map((c) => (c.id === m.card.id ? m.card : c))
        : [...prev.cards, m.card];
      return { ...prev, cards };
    }
    case 'session': {
      const idx = prev.sessions.findIndex((s) => s.id === m.session.id);
      const sessions = idx >= 0
        ? prev.sessions.map((s, i) => (i === idx ? m.session : s))
        : [...prev.sessions, m.session];
      if (m.session.status !== 'working' && prev.activity?.[m.session.id]) {
        const nextAct = { ...prev.activity };
        delete nextAct[m.session.id];
        return { ...prev, sessions, activity: nextAct };
      }
      return { ...prev, sessions };
    }
    case 'settings':
      return { ...prev, settings: m.settings };
    case 'clis':
      return { ...prev, agents: m.agents, cliTools: m.cliTools };
    case 'git':
      return { ...prev, git: { ...prev.git, [m.projectId]: m.git } };
    case 'quota': {
      const next = { ...prev.quota };
      if (m.quota) next[m.agent] = m.quota;
      else delete next[m.agent];
      return { ...prev, quota: next };
    }
    case 'telemetry':
      return { ...prev, telemetry: m.telemetry };
    case 'cockpit':
      return { ...prev, cockpit: m.cockpit };
    case 'activity': {
      const activity: Record<string, SessionActivity> = { ...(prev.activity ?? {}) };
      if (m.activity) activity[m.sessionId] = m.activity;
      else delete activity[m.sessionId];
      return { ...prev, activity };
    }
    default:
      return prev;
  }
}

export function MobileApp() {
  const initialRoute = useRef(parseHashRoute());
  const [pairToken, setPairToken] = useState<string | null>(() => initialRoute.current.pairToken);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => initialRoute.current.taskId);
  const [auth, setAuth] = useState<'checking' | 'paired' | 'unpaired'>('checking');
  const [effectiveMode, setEffectiveMode] = useState<MobileDeviceScope>('full');
  const [via, setVia] = useState<MobileRouteVia>('lan');
  const [pairNotice, setPairNotice] = useState('');
  const [state, setState] = useState<Snapshot | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [checkFailing, setCheckFailing] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const lastSyncRef = useRef<number | null>(null);
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [newTaskProjectId, setNewTaskProjectId] = useState<string | null>(null);
  const [showNewTask, setShowNewTask] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const termSubsRef = useRef(new Set<(ev: TermStreamEvent) => void>());

  // Preserve home screen browsing state across task opens/returns for smooth navigation.
  const [homeTab, setHomeTab] = useState<MobileHomeTab>('active');
  const [homeQuery, setHomeQuery] = useState('');
  const [homeSearchScope, setHomeSearchScope] = useState<TaskSearchScope>('all');
  const [homeServerSearch, setHomeServerSearch] = useState<MobileServerSearchCache>(() => ({
    query: '',
    hitsByScope: {},
    truncatedByScope: {},
  }));
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedTrees, setCollapsedTrees] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedClosedKids, setExpandedClosedKids] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedHistoryProjects, setExpandedHistoryProjects] = useState<ReadonlySet<string>>(() => new Set());
  const homeScrollTopRef = useRef(0);

  const [toast, setToast] = useState<MobileToast | null>(null);
  const toastSeqRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const showToast = useCallback((text: string, action?: { label: string; onClick(): void }) => {
    clearTimeout(toastTimerRef.current);
    const id = ++toastSeqRef.current;
    setToast({ id, text, action });
    toastTimerRef.current = setTimeout(() => {
      setToast((cur) => (cur?.id === id ? null : cur));
    }, action ? 5500 : 3200);
  }, []);
  useEffect(() => () => clearTimeout(toastTimerRef.current), []);

  const newTaskLayer = useBackLayer(showNewTask, () => {
    setShowNewTask(false);
    setNewTaskProjectId(null);
  });
  const privacy = usePrivacyState();

  // 隐私模式挂在 <html> 上，sheet、抽屉等不在 .mob-root 里的层也一起模糊。
  useEffect(() => {
    document.documentElement.classList.toggle('mob-privacy', privacy.on);
    document.documentElement.classList.toggle('mob-privacy-full', privacy.full);
  }, [privacy.on, privacy.full]);

  // Strip #pair= from URL bar immediately so referrer/history do not keep ephemeral tokens.
  useEffect(() => {
    if (initialRoute.current.pairToken) {
      history.replaceState(null, '', location.pathname + location.search);
    }
    // Task deep link without our own stack entry (cold start, notification link): make home the entry below it,
    // so system back returns to the home list instead of leaving the app.
    const ensureTaskEntry = () => {
      if (!parseHashRoute().taskId || history.state?.shoalTask) return;
      const url = location.pathname + location.search + location.hash;
      history.replaceState(null, '', location.pathname + location.search);
      history.pushState({ shoalTask: true }, '', url);
    };
    ensureTaskEntry();
    const onRoute = () => {
      const r = parseHashRoute();
      if (r.pairToken) {
        setPairToken(r.pairToken);
        history.replaceState(null, '', location.pathname + location.search);
      }
      ensureTaskEntry();
      setSelectedTaskId(parseHashRoute().taskId);
    };
    window.addEventListener('hashchange', onRoute);
    window.addEventListener('popstate', onRoute);
    return () => {
      window.removeEventListener('hashchange', onRoute);
      window.removeEventListener('popstate', onRoute);
    };
  }, []);

  // iOS keyboard: the layout viewport does not shrink, the visual viewport does. On Android (resizes-content) both
  // match, so the variable equals 100dvh. Multiplying by scale ignores pinch-zoom.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let raf = 0;
    const apply = () => {
      raf = 0;
      const h = Math.round(vv.height * vv.scale);
      if (h > 0) document.documentElement.style.setProperty('--mob-vvh', `${h}px`);
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(apply); };
    apply();
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    return () => {
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      if (raf) cancelAnimationFrame(raf);
      document.documentElement.style.removeProperty('--mob-vvh');
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const dropToPair = useCallback((reason: string) => {
    setAuth('unpaired');
    setState(null);
    setWsConnected(false);
    setRttMs(null);
    if (reason) setPairNotice(reason);
  }, []);

  useEffect(() => {
    setMobileUnauthorizedHandler(() => dropToPair('设备授权已失效，请重新配对。'));
    return () => setMobileUnauthorizedHandler(null);
  }, [dropToPair]);

  // Startup session check. Only HTTP 401 or a 200 with authenticated === false goes to the pairing page; a network
  // error / 5xx / unreadable body retries with backoff, and any other error (e.g. 403 host not allowed) shows the
  // server's message on the check page and keeps retrying slowly.
  useEffect(() => {
    let alive = true;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      try {
        const res = await mobileGet<{ authenticated: boolean; via: MobileRouteVia; effectiveMode?: MobileDeviceScope }>('/api/mobile/session');
        if (!alive) return;
        setCheckFailing(false);
        setCheckError('');
        setVia(res.via);
        if (res.authenticated === true) {
          const mode: MobileDeviceScope = res.effectiveMode === 'cockpit' ? 'cockpit' : 'full';
          setEffectiveMode(mode);
          if (mode === 'cockpit') setHomeTab('cockpit');
          setPairNotice('');
          setAuth('paired');
        } else if (res.authenticated === false) {
          setAuth('unpaired');
        } else {
          // 200 without a verdict: not a conclusion.
          setCheckError('服务端返回了无法识别的授权状态，正在重试…');
          timer = setTimeout(() => void run(), 10_000);
        }
      } catch (e) {
        if (!alive) return;
        const status = (e as { status?: number }).status;
        if (status === 401) {
          setCheckFailing(false);
          setCheckError('');
          setAuth('unpaired');
        } else if (isTransientError(e)) {
          setCheckFailing(true);
          setCheckError('');
          timer = setTimeout(() => void run(), Math.min(8000, 1000 * 2 ** attempt++));
        } else {
          setCheckFailing(false);
          setCheckError((e as Error).message || `请求失败 (${status})`);
          timer = setTimeout(() => void run(), 10_000);
        }
      }
    };
    void run();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (auth !== 'paired') return;
    let alive = true;
    // Always sync effectiveMode upon entering paired state (covers fresh pairing without page reload).
    const syncSessionMode = (allowAutoSwitchTab: boolean) => {
      void mobileGet<{ authenticated: boolean; via: MobileRouteVia; effectiveMode?: MobileDeviceScope }>('/api/mobile/session').then(
        (res) => {
          if (!alive || !res.authenticated) return;
          setVia(res.via);
          const mode: MobileDeviceScope = res.effectiveMode === 'cockpit' ? 'cockpit' : 'full';
          setEffectiveMode(mode);
          if (allowAutoSwitchTab && mode === 'cockpit') setHomeTab('cockpit');
        },
        () => {},
      );
    };
    syncSessionMode(true);
    // The server pushes a snapshot as soon as the socket is up; it is the source of truth for this connection. The
    // initial HTTP snapshot only fills the gap before the first one and must never overwrite WS state, even after a
    // disconnect (so this flag is never reset; `wsConnected` tracks the current connection).
    let wsSnapshotSeen = false;
    void mobileGet<Snapshot>('/api/state').then(
      (snap) => {
        if (!alive || wsSnapshotSeen) return;
        lastSyncRef.current = Date.now();
        setState(snap);
      },
      () => {},
    );

    const stopWs = connect({
      onOpen: () => {
        if (!alive) return;
        // Not "connected" until this connection's snapshot arrives (a reconnect missed events; task views reload their own data).
        lastSyncRef.current = Date.now();
        send({ t: 'ping', ts: Date.now() });
      },
      onClose: () => {
        if (!alive) return;
        setWsConnected(false);
        setLastSyncAt(lastSyncRef.current);
      },
      onMsg: (m) => {
        if (!alive) return;
        lastSyncRef.current = Date.now();
        if (m.t === 'revoked') {
          dropToPair('当前设备已被桌面端撤销授权。');
          return;
        }
        if (m.t === 'error') {
          showToast(m.message || '操作被服务端拒绝');
          return;
        }
        if (m.t === 'pong') {
          setVia(m.via);
          setRttMs(Math.max(1, Date.now() - m.ts));
          return;
        }
        if (m.t === 'replay' || m.t === 'out') {
          const ev: TermStreamEvent = { kind: m.t, id: m.id, d: m.d };
          for (const fn of termSubsRef.current) fn(ev);
          return;
        }
        if (m.t === 'snapshot') {
          wsSnapshotSeen = true;
          setWsConnected(true);
        }
        if (m.t === 'cockpit') {
          syncSessionMode(false);
        }
        setState((prev) => {
          if (m.t === 'snapshot') return m.state;
          return prev ? applyServerMsg(prev, m) : prev;
        });
      },
    });

    const pingTimer = setInterval(() => {
      send({ t: 'ping', ts: Date.now() });
    }, 15_000);

    return () => {
      alive = false;
      clearInterval(pingTimer);
      stopWs();
    };
  }, [auth, dropToPair]);

  const subscribeTerm = useCallback((fn: (ev: TermStreamEvent) => void) => {
    termSubsRef.current.add(fn);
    return () => { termSubsRef.current.delete(fn); };
  }, []);

  const sendMsg = useCallback((m: ClientMsg) => {
    send(m);
  }, []);

  // Open a task: push an entry from home, replace when already inside a task (or when taking over a layer entry).
  const openTask = useCallback((taskId: string, replace = false) => {
    const url = `${location.pathname}${location.search}#task=${encodeURIComponent(taskId)}`;
    if (replace || history.state?.shoalTask) history.replaceState({ shoalTask: true }, '', url);
    else history.pushState({ shoalTask: true }, '', url);
    setSelectedTaskId(taskId);
  }, []);

  const closeTask = useCallback(() => {
    if (history.state?.shoalTask) {
      history.back(); // popstate handler resets selectedTaskId
    } else {
      history.replaceState(null, '', location.pathname + location.search);
      setSelectedTaskId(null);
    }
  }, []);

  // If the currently viewed task is deleted externally (e.g. from desktop), cleanly unwind any open layer entries
  // together with the task entry in one atomic history jump so no deleted #task= entry remains in the back stack.
  // Guard with exitedMissingTaskRef so intervening WS snapshots before popstate lands never trigger a second history.go().
  const activeTask = selectedTaskId && state ? state.tasks.find((t) => t.id === selectedTaskId) : undefined;
  const hasState = Boolean(state);
  const hasActiveTask = Boolean(activeTask);
  const exitedMissingTaskRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedTaskId || hasActiveTask) {
      exitedMissingTaskRef.current = null;
      return;
    }
    if (!hasState) return;
    if (exitedMissingTaskRef.current === selectedTaskId) return;
    exitedMissingTaskRef.current = selectedTaskId;
    const openLayers = dropLayersForExit();
    if (history.state?.shoalTask) {
      history.go(-(openLayers + 1));
    } else if (openLayers > 0) {
      history.go(-openLayers);
      setSelectedTaskId(null);
    } else {
      history.replaceState(null, '', location.pathname + location.search);
      setSelectedTaskId(null);
    }
    showToast('该任务已被移除，已返回列表');
  }, [hasState, selectedTaskId, hasActiveTask, showToast]);

  const sortedProjectsForNew = useMemo(() => {
    if (!state) return [];
    const sessionsById = new Map(state.sessions.map((s) => [s.id, s]));
    return buildMobileHomeHierarchy(state.projects, state.tasks, sessionsById).sections.map((s) => s.project);
  }, [state]);

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>, id: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleTaskArchived = useCallback((archived: Task) => {
    const label = archived.delegation ? delegationDisplayTitle(archived.title) : archived.title;
    showToast(
      archived.delegation ? `已关闭子任务「${label}」` : `已归档「${label}」`,
      {
        label: '恢复',
        onClick: () => {
          setToast(null);
          void mobilePost(`/api/tasks/${encodeURIComponent(archived.id)}/unarchive`, {})
            .then(() => {
              showToast(`已恢复「${label}」`, { label: '打开', onClick: () => openTask(archived.id) });
            })
            .catch((e: Error) => showToast(`恢复失败：${e.message}`));
        },
      },
    );
  }, [openTask, showToast]);

  // Throws when the server did not confirm: the caller shows the error and the device stays paired.
  const handleLogout = async () => {
    const res = await mobilePost<{ ok?: boolean }>('/api/mobile/logout', {});
    if (res?.ok !== true) throw new Error('服务端没有确认解除配对');
    dropToPair('已解除本机配对。');
  };

  const toastNode = toast ? (
    <div className="mob-toast" role="status" data-testid="mobile-toast">
      <span className="mob-toast-text" data-private="">{privacy.full ? redactSessionIdNotice(toast.text) : toast.text}</span>
      {toast.action && (
        <button
          type="button"
          className="mob-toast-action"
          data-testid="mobile-toast-action"
          onClick={toast.action.onClick}
        >
          {toast.action.label}
        </button>
      )}
    </div>
  ) : null;

  if (auth === 'checking') {
    return (
      <div className="mob-root" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="mob-sub" data-testid="mobile-checking">
          {checkFailing ? '无法连接到电脑，正在重试…' : '正在检查设备授权…'}
        </div>
        {checkError && (
          <div className="form-error" style={{ marginTop: '0.75rem', textAlign: 'center' }} data-testid="mobile-check-error">{checkError}</div>
        )}
      </div>
    );
  }

  if (auth === 'unpaired') {
    return (
      <PairScreen
        initialPairToken={pairToken}
        notice={pairNotice}
        onClearInitialToken={() => setPairToken(null)}
        onPaired={() => {
          setPairNotice('');
          setAuth('paired');
        }}
      />
    );
  }

  if (!state) {
    return (
      <div className="mob-root" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="mob-sub">{wsConnected ? '正在同步桌面工作台状态…' : '无法连接到电脑，正在重试…'}</div>
      </div>
    );
  }

  if (activeTask) {
    return (
      <>
        <MobileTaskView
          key={activeTask.id}
          task={activeTask}
          state={state}
          now={now}
          wsConnected={wsConnected}
          lastSyncAt={lastSyncAt}
          subscribeTerm={subscribeTerm}
          sendMsg={sendMsg}
          onBack={closeTask}
          onOpenTask={(id) => openTask(id)}
          onTaskArchived={handleTaskArchived}
          onNotify={(text) => showToast(text)}
        />
        {toastNode}
      </>
    );
  }

  return (
    <>
      <MobileHome
        state={state}
        via={via}
        effectiveMode={effectiveMode}
        rttMs={rttMs}
        wsConnected={wsConnected}
        lastSyncAt={lastSyncAt}
        now={now}
        viewState={{
          tab:
            homeTab === 'cockpit' &&
            effectiveMode !== 'cockpit' &&
            !(state.settings.showCockpit ?? Boolean(state.cockpit?.configured))
              ? 'active'
              : homeTab,
          query: homeQuery,
          searchScope: homeSearchScope,
          serverSearch: homeServerSearch,
          collapsedProjects,
          collapsedTrees,
          expandedClosedKids,
          expandedHistoryProjects,
          scrollTop: homeScrollTopRef.current,
        }}
        onChangeTab={(t) => {
          setHomeTab(t);
          homeScrollTopRef.current = 0;
        }}
        onChangeQuery={setHomeQuery}
        onChangeSearchScope={setHomeSearchScope}
        onUpdateServerSearch={setHomeServerSearch}
        onToggleProject={(id) => toggleSet(setCollapsedProjects, id)}
        onToggleTree={(id) => toggleSet(setCollapsedTrees, id)}
        onToggleClosedKids={(id) => toggleSet(setExpandedClosedKids, id)}
        onToggleProjectHistory={(id) => toggleSet(setExpandedHistoryProjects, id)}
        onSaveScrollTop={(top) => { homeScrollTopRef.current = top; }}
        onSelectTask={(id) => openTask(id)}
        onOpenNewTask={(projId) => {
          setNewTaskProjectId(projId ?? null);
          setShowNewTask(true);
        }}
        onNotify={showToast}
        onLogout={handleLogout}
      />
      {showNewTask && (
        <NewTaskSheet
          projects={sortedProjectsForNew}
          initialProjectId={newTaskProjectId}
          agents={state.agents}
          cliTools={state.cliTools}
          defaultAgyModel={state.settings.agyModel}
          onCreated={(id) => {
            // The sheet's history entry becomes the task entry, so back returns to home.
            const tookOver = newTaskLayer.release();
            setShowNewTask(false);
            setNewTaskProjectId(null);
            openTask(id, tookOver);
          }}
          onClose={newTaskLayer.close}
        />
      )}
      {toastNode}
    </>
  );
}
