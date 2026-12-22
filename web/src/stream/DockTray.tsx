import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type {
  DelegationState, StreamBgTask, StreamBgTaskKind, StreamSubagentStatus, StreamTodoItem,
} from '../../../shared/protocol.ts';
import { DELEGATION_LABEL, DELEGATION_MODE_LABEL, delegationDisplayTitle } from '../../../shared/protocol.ts';
import { AgentIcon } from '../agentIcons.tsx';
import type { DelegateView } from '../DelegationHud.tsx';
import { fmtClock } from '../util.ts';
import { usePrivacyState } from '../privacy.ts';
import { classifyBgTasks, formatBgTrayLabel, isRecoveredBgError } from './bgTasks.ts';
import { fileBase, fmtCompactSec } from './format.ts';
import type { MergedSubagent } from './subagents.ts';
import { useTick } from './useTick.ts';

type DockTrayTab = 'todo' | 'subagent' | 'bgtask';
type TrayChoice = DockTrayTab | 'closed' | null;

const TRAY_KEY_PREFIX = 'shoal.stream.tray.';
const STALE_MS = 90_000;
// Completed-only internal subagents & bg tasks briefly linger as a collapsed `✓` pill, then disappear cleanly.
export const SUBAGENT_DONE_LINGER_MS = 60_000;
export const BG_TASK_DONE_LINGER_MS = 60_000;

const DELEGATION_SORT_RANK: Record<DelegationState, number> = {
  needs_you: 0,
  failed: 1,
  review: 2,
  working: 3,
  rework: 3,
  accepted: 4,
  canceled: 4,
};

const SUBAGENT_SORT_RANK: Record<StreamSubagentStatus, number> = {
  running: 0,
  error: 1,
  done: 2,
};

const BG_TASK_KIND_LABEL: Record<StreamBgTaskKind, string> = {
  shell: '脚本',
  monitor: '监听',
  daemon: '守护',
  task: '后台',
};

function loadTrayChoice(sessionId: string | null): TrayChoice {
  if (!sessionId) return null;
  try {
    const v = sessionStorage.getItem(TRAY_KEY_PREFIX + sessionId);
    return v === 'todo' || v === 'subagent' || v === 'bgtask' || v === 'closed' ? v : null;
  } catch {
    return null;
  }
}

function saveTrayChoice(sessionId: string | null, choice: TrayChoice): void {
  if (!sessionId) return;
  try {
    if (choice) sessionStorage.setItem(TRAY_KEY_PREFIX + sessionId, choice);
    else sessionStorage.removeItem(TRAY_KEY_PREFIX + sessionId);
  } catch {
    // storage unavailable: component state only
  }
}

// "12s 前有进展", or the gentle stale mark once a running item has been silent for 90s.
function activityNote(lastAt: number | undefined, now: number, noun = '进展'): { text: string; stale: boolean } | null {
  if (!lastAt || lastAt <= 0) return null;
  const idle = Math.max(0, now - lastAt);
  if (idle > STALE_MS) return { text: `暂无新${noun}`, stale: true };
  if (idle < 5000) return { text: `刚有${noun}`, stale: false };
  return { text: `${fmtCompactSec(idle / 1000)} 前有${noun}`, stale: false };
}

export const DockTray = memo(function DockTray({
  sessionId,
  todos,
  subagents,
  bgTasks = [],
  delegates,
  livePhase: _livePhase,
  hasPrompt,
  privacy,
  focusSubagentTick,
  focusBgTaskTick = 0,
  onOpenDelegate,
  onInspectFile,
  onOpenBgLog,
  onOpenTerminal,
}: {
  sessionId: string | null;
  todos: StreamTodoItem[];
  subagents: MergedSubagent[];
  bgTasks?: StreamBgTask[];
  delegates: DelegateView[];
  livePhase?: string;
  hasPrompt: boolean;
  privacy: boolean;
  focusSubagentTick: number;
  focusBgTaskTick?: number;
  onOpenDelegate?(sessionId: string): void;
  onInspectFile?(filePath: string): void;
  onOpenBgLog?(bgTaskId: string): void;
  onOpenTerminal?(): void;
}) {
  const privacyFull = usePrivacyState().full;
  const hasTodos = todos.length > 0;
  const doneCount = todos.filter((t) => t.status === 'done').length;
  const allTodosDone = hasTodos && todos.every((t) => t.status === 'done' || t.status === 'skipped');
  const activeTodo = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status === 'pending');
  const todoPct = hasTodos ? Math.round((doneCount / todos.length) * 100) : 0;

  const sortedDelegates = useMemo(
    () => [...delegates].sort((a, b) => DELEGATION_SORT_RANK[a.state] - DELEGATION_SORT_RANK[b.state]),
    [delegates],
  );
  const sortedInternals = useMemo(
    () => [...subagents].sort((a, b) => SUBAGENT_SORT_RANK[a.status] - SUBAGENT_SORT_RANK[b.status]),
    [subagents],
  );
  const bgView = useMemo(
    () => classifyBgTasks(bgTasks),
    [bgTasks],
  );

  // Remember first-seen completion clock for finished items that lack an explicit updatedAt.
  const doneSeenAtRef = useRef<Map<string, number>>(new Map());
  const bgDoneSeenAtRef = useRef<Map<string, number>>(new Map());
  const [lingerRev, setLingerRev] = useState(0);
  const [dismissedDoneKey, setDismissedDoneKey] = useState<string | null>(null);
  const [dismissedBgKey, setDismissedBgKey] = useState<string | null>(null);
  const [showDoneSubs, setShowDoneSubs] = useState(false);
  const [showDoneBgs, setShowDoneBgs] = useState(false);

  const [userChoice, setUserChoiceState] = useState<TrayChoice>(() => loadTrayChoice(sessionId));
  const setUserChoice = (next: TrayChoice | ((cur: TrayChoice) => TrayChoice)) => {
    setUserChoiceState((cur) => {
      const resolved = typeof next === 'function' ? next(cur) : next;
      saveTrayChoice(sessionId, resolved);
      return resolved;
    });
  };
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);

  const runningDelegates = sortedDelegates.filter((d) => d.state === 'working' || d.state === 'rework');
  const runningInternals = sortedInternals.filter((s) => s.status === 'running');
  const errorInternals = sortedInternals.filter((s) => s.status === 'error');
  const doneInternals = sortedInternals.filter((s) => s.status === 'done');
  const needsYouCount = sortedDelegates.filter((d) => d.state === 'needs_you').length;
  const reviewCount = sortedDelegates.filter((d) => d.state === 'review').length;
  const failedCount = sortedDelegates.filter((d) => d.state === 'failed').length + errorInternals.length;
  const runningCount = runningDelegates.length + runningInternals.length;
  const needsAttention = needsYouCount > 0 || failedCount > 0 || reviewCount > 0;

  const runningBgs = bgView.running;
  const runningBgCount = runningBgs.length;
  const activeErrorBgCount = bgView.activeErrors.length;

  // Completed-only internal subagents (no active subagents, no errors, no delegates) linger briefly,
  // then auto-clear cleanly like the native CLI bottom bar (unless the user currently has the drawer open).
  const doneOnlySignature = useMemo(() => {
    if (sortedDelegates.length > 0 || runningInternals.length > 0 || errorInternals.length > 0 || doneInternals.length === 0) {
      return null;
    }
    return doneInternals.map((s) => `${s.id}:${s.updatedAt ?? 0}`).join('|');
  }, [sortedDelegates.length, runningInternals.length, errorInternals.length, doneInternals]);

  const autoLingerBgSignature = bgView.autoLingerSignature;
  const dismissableBgSignature = bgView.dismissableSignature;

  const nowCheck = Date.now();
  const latestDoneAt = useMemo(() => {
    if (!doneOnlySignature) return 0;
    let latest = 0;
    for (const s of doneInternals) {
      let t = s.updatedAt ?? 0;
      if (!t) {
        const seen = doneSeenAtRef.current.get(s.id);
        t = seen ?? nowCheck;
      }
      if (t > latest) latest = t;
    }
    return latest;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneOnlySignature, doneInternals, lingerRev]);

  const latestBgDoneAt = useMemo(() => {
    if (!autoLingerBgSignature) return 0;
    let latest = 0;
    for (const bg of bgView.sorted) {
      let t = bg.updatedAt ?? 0;
      if (!t) {
        const seen = bgDoneSeenAtRef.current.get(bg.id);
        t = seen ?? nowCheck;
      }
      if (t > latest) latest = t;
    }
    return latest;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoLingerBgSignature, bgView.sorted, lingerRev]);

  useEffect(() => {
    const map = doneSeenAtRef.current;
    const liveIds = new Set(doneInternals.map((s) => s.id));
    for (const k of map.keys()) if (!liveIds.has(k)) map.delete(k);
    const ts = Date.now();
    for (const s of doneInternals) {
      if (!s.updatedAt && !map.has(s.id)) map.set(s.id, ts);
    }
  }, [doneInternals]);

  useEffect(() => {
    const map = bgDoneSeenAtRef.current;
    const settled = bgView.sorted.filter((t) => t.status !== 'running');
    const liveIds = new Set(settled.map((t) => t.id));
    for (const k of map.keys()) if (!liveIds.has(k)) map.delete(k);
    const ts = Date.now();
    for (const t of settled) {
      if (!t.updatedAt && !map.has(t.id)) map.set(t.id, ts);
    }
  }, [bgView.sorted]);

  // Schedule a single timeout (no 1s idle polling) to retire completed-only internal subagents after the linger window.
  useEffect(() => {
    if (!doneOnlySignature || userChoice === 'subagent') return;
    if (dismissedDoneKey === doneOnlySignature) return;
    const remaining = latestDoneAt + SUBAGENT_DONE_LINGER_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setLingerRev((n) => n + 1), remaining + 20);
    return () => window.clearTimeout(timer);
  }, [doneOnlySignature, latestDoneAt, userChoice, dismissedDoneKey]);

  useEffect(() => {
    if (!autoLingerBgSignature || userChoice === 'bgtask') return;
    if (dismissableBgSignature !== null && dismissedBgKey === dismissableBgSignature) return;
    const remaining = latestBgDoneAt + BG_TASK_DONE_LINGER_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setLingerRev((n) => n + 1), remaining + 20);
    return () => window.clearTimeout(timer);
  }, [autoLingerBgSignature, dismissableBgSignature, latestBgDoneAt, userChoice, dismissedBgKey]);

  const doneOnlyExpired =
    doneOnlySignature !== null &&
    userChoice !== 'subagent' &&
    (dismissedDoneKey === doneOnlySignature || nowCheck - latestDoneAt >= SUBAGENT_DONE_LINGER_MS);

  const bgDismissed =
    dismissableBgSignature !== null &&
    dismissedBgKey === dismissableBgSignature;
  const bgLingerExpired =
    autoLingerBgSignature !== null &&
    userChoice !== 'bgtask' &&
    nowCheck - latestBgDoneAt >= BG_TASK_DONE_LINGER_MS;
  const bgHidden = bgDismissed || bgLingerExpired;

  const visibleInternals = doneOnlyExpired ? [] : sortedInternals;
  const visibleDoneInternals = doneOnlyExpired ? [] : doneInternals;
  const activeInternals = useMemo(
    () => visibleInternals.filter((s) => s.status !== 'done'),
    [visibleInternals],
  );
  const totalSubs = sortedDelegates.length + visibleInternals.length;
  const hasSubs = totalSubs > 0;

  const visibleBgTasks = bgHidden ? [] : bgView.sorted;
  const visiblePrimaryBgs = bgHidden ? [] : bgView.primary;
  const visibleCollapsedBgs = bgHidden ? [] : bgView.collapsed;
  const totalBgs = visibleBgTasks.length;
  const hasBg = totalBgs > 0;

  // Auto-collapse the subagent / bgtask drawer the moment all running items finish (no errors/attention),
  // so completed items never remain stuck expanded above the composer.
  // Skip the session-switch transition so Session A's state never overwrites Session B's saved choice.
  const prevRunningRef = useRef(runningCount);
  const prevRunningBgRef = useRef(runningBgCount);
  const prevSessionRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionRef.current !== sessionId) {
      prevSessionRef.current = sessionId;
      prevRunningRef.current = runningCount;
      prevRunningBgRef.current = runningBgCount;
      return;
    }
    const prevRunning = prevRunningRef.current;
    const prevRunningBg = prevRunningBgRef.current;
    prevRunningRef.current = runningCount;
    prevRunningBgRef.current = runningBgCount;
    if (prevRunning > 0 && runningCount === 0 && !needsAttention && userChoice === 'subagent') {
      setUserChoice(null);
    }
    if (prevRunningBg > 0 && runningBgCount === 0 && activeErrorBgCount === 0 && userChoice === 'bgtask') {
      setUserChoice(null);
    }
  }, [sessionId, runningCount, runningBgCount, needsAttention, activeErrorBgCount, userChoice]);

  // Reset stale 'subagent' / 'bgtask' choice when switching sessions if nothing is currently running/needs attention.
  useEffect(() => {
    const loaded = loadTrayChoice(sessionId);
    const nextChoice =
      (loaded === 'subagent' && runningCount === 0 && !needsAttention) ||
      (loaded === 'bgtask' && runningBgCount === 0 && activeErrorBgCount === 0)
        ? null
        : loaded;
    setUserChoiceState(nextChoice);
    setExpandedItemId(null);
    setShowDoneSubs(false);
    setShowDoneBgs(false);
    setDismissedDoneKey(null);
    setDismissedBgKey(null);
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Per-second clock only while something is actually running; an idle tray owns no timer.
  const now = useTick(runningCount > 0 || runningBgCount > 0);

  const lastFocusTickRef = useRef(focusSubagentTick);
  useEffect(() => {
    if (focusSubagentTick !== lastFocusTickRef.current) {
      lastFocusTickRef.current = focusSubagentTick;
      if (hasSubs) setUserChoiceState('subagent');
    }
  }, [focusSubagentTick, hasSubs]);

  const lastFocusBgTickRef = useRef(focusBgTaskTick);
  useEffect(() => {
    if (focusBgTaskTick !== lastFocusBgTickRef.current) {
      lastFocusBgTickRef.current = focusBgTaskTick;
      if (bgView.sorted.length > 0) {
        setDismissedBgKey(null);
        setUserChoiceState('bgtask');
      }
    }
  }, [focusBgTaskTick, bgView.sorted.length]);

  if (!hasTodos && !hasSubs && !hasBg) return null;

  let activeTab: DockTrayTab | null = null;
  if (!hasPrompt) {
    if (userChoice === 'closed') {
      activeTab = null;
    } else if (userChoice === 'todo' && hasTodos) {
      activeTab = 'todo';
    } else if (userChoice === 'subagent' && hasSubs) {
      activeTab = 'subagent';
    } else if (userChoice === 'bgtask' && hasBg) {
      activeTab = 'bgtask';
    } else if (hasSubs && (needsAttention || runningCount > 0)) {
      // Stay steadily on subagent while any subagent/delegation is genuinely running (never flip-flop on livePhase).
      activeTab = 'subagent';
    } else if (hasBg && bgView.shouldAutoOpen) {
      activeTab = 'bgtask';
    } else if (hasTodos && !allTodosDone) {
      activeTab = 'todo';
    }
  }

  const toggleTab = (tab: DockTrayTab) => {
    setUserChoice((cur) => {
      const resolved = cur === 'closed' ? null : cur ?? activeTab;
      return resolved === tab ? 'closed' : tab;
    });
  };

  // Compute concise live subagent pill label + elapsed clock.
  const leadRunning = runningInternals[0];
  let subElapsed = leadRunning?.elapsedText ?? '';
  if (!subElapsed && runningCount > 0) {
    const starts: number[] = [];
    for (const s of runningInternals) if (s.startedAt) starts.push(s.startedAt);
    for (const d of runningDelegates) {
      const st = d.activity?.turnStartedAt ?? d.session?.statusSince;
      if (st) starts.push(st);
    }
    if (starts.length > 0) subElapsed = fmtCompactSec((now - Math.min(...starts)) / 1000);
  }

  let subStatusTone = 'is-done';
  let subLabel = `子代理 ${totalSubs} ✓`;
  if (needsYouCount > 0) {
    subStatusTone = 'is-attention';
    subLabel = `委派待你处理 ${needsYouCount}`;
  } else if (failedCount > 0) {
    subStatusTone = 'is-error';
    subLabel = `子代理 ${failedCount} 失败`;
  } else if (runningCount > 0) {
    subStatusTone = 'is-running';
    subLabel = runningCount === 1 && leadRunning && !hasTodos && !hasBg
      ? `子代理 · ${leadRunning.name}`
      : `子代理 ${runningCount} 运行中`;
  } else if (reviewCount > 0) {
    subStatusTone = 'is-attention';
    subLabel = `委派待验收 ${reviewCount}`;
  }

  const leadBg = runningBgs[0];
  let bgElapsed = '';
  if (runningBgCount > 0) {
    const starts = runningBgs.map((t) => t.startedAt).filter((v): v is number => typeof v === 'number' && v > 0);
    if (starts.length > 0) bgElapsed = fmtCompactSec((now - Math.min(...starts)) / 1000);
  }
  const bgStatusTone = bgView.tone;
  const bgLabel = formatBgTrayLabel(bgView, { hasTodos, hasSubs });

  const hasActiveOrDelegate = activeInternals.length > 0 || sortedDelegates.length > 0;
  const shownDoneInternals = !hasActiveOrDelegate || showDoneSubs ? visibleDoneInternals : [];
  const shownCollapsedBgs = showDoneBgs ? visibleCollapsedBgs : [];

  const renderBgTaskItem = (bg: StreamBgTask) => {
    const key = `bg:${bg.id}`;
    const isOpen = expandedItemId === key;
    const isRecovered = isRecoveredBgError(bg);
    const hasDetail = Boolean(bg.command || bg.outputTail || bg.status === 'running');
    const elapsed = bg.status === 'running'
      ? (bg.startedAt ? fmtCompactSec((now - bg.startedAt) / 1000) : '')
      : (bg.startedAt && bg.updatedAt && bg.updatedAt > bg.startedAt
        ? fmtCompactSec((bg.updatedAt - bg.startedAt) / 1000)
        : '');
    const hasOutput = Boolean(bg.outputTail || (bg.outputBytes !== undefined && bg.outputBytes > 0));
    const note = bg.status === 'running' && hasOutput ? activityNote(bg.updatedAt, now, '输出') : null;
    const previewLine = bg.summary || (bg.command ? `$ ${bg.command}` : '');
    const exitTone = bg.exitCode !== undefined
      ? (bg.exitCode === 0 ? 'st-accepted' : isRecovered ? '' : 'st-failed')
      : '';
    return (
      <div
        key={key}
        className={`sv-sub-item sv-bg-item is-${bg.status}${isRecovered ? ' is-recovered' : ''}`}
        data-testid="sv-bgtask-item"
        data-kind={bg.kind}
        data-status={bg.status}
        data-recovered={isRecovered ? 'true' : undefined}
      >
        <div
          className={`sv-sub-row ${hasDetail ? 'is-clickable' : ''}`}
          onClick={() => hasDetail && setExpandedItemId((cur) => (cur === key ? null : key))}
        >
          <span className={`sv-sub-mark is-${bg.status}`} aria-hidden="true">
            {bg.status === 'running' ? '' : bg.status === 'error' ? '!' : bg.status === 'stopped' ? '■' : '✓'}
          </span>
          <span
            className="sv-sub-name"
            data-private=""
            {...(hasDetail && {
              role: 'button',
              tabIndex: 0,
              'aria-expanded': isOpen,
              onKeyDown: (e: KeyboardEvent) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                setExpandedItemId((cur) => (cur === key ? null : key));
              },
            })}
          >
            {bg.name}
          </span>
          <span className="sv-sub-tag">{BG_TASK_KIND_LABEL[bg.kind]}</span>
          {bg.exitCode !== undefined && bg.status !== 'running' && (
            <span className={`sv-sub-chip ${exitTone}`}>退出码 {bg.exitCode}</span>
          )}
          {isRecovered && (
            <span className="sv-sub-chip">已恢复</span>
          )}
          {bg.status === 'stopped' && bg.exitCode === undefined && (
            <span className="sv-sub-chip">已停止</span>
          )}
          {elapsed && <span className="sv-sub-time">{elapsed}</span>}
          {note && <span className={`sv-sub-note ${note.stale ? 'is-stale' : ''}`}>{note.text}</span>}
          {bg.outputFile && onOpenBgLog && (
            <button
              type="button"
              className="sv-sub-open-btn"
              data-testid="sv-bgtask-open-log"
              title={privacy ? undefined : `打开完整输出日志 ${bg.outputFile}`}
              onClick={(e) => {
                e.stopPropagation();
                onOpenBgLog(bg.id);
              }}
            >
              日志
            </button>
          )}
          {bg.status === 'running' && onOpenTerminal && (
            <button
              type="button"
              className="sv-sub-open-btn"
              data-testid="sv-bgtask-terminal"
              title="切到终端查看交互或按 ↓ 管理后台脚本"
              onClick={(e) => {
                e.stopPropagation();
                onOpenTerminal();
              }}
            >
              到终端管理
            </button>
          )}
        </div>
        {previewLine && !isOpen && (
          <div className="sv-sub-summary sv-bg-preview" data-private="" title={privacy && privacyFull ? undefined : previewLine}>
            {previewLine}
          </div>
        )}
        {isOpen && hasDetail && (
          <div className="sv-sub-detail">
            {bg.command && (
              <div className="sv-bg-cmd" data-testid="sv-bgtask-cmd" data-private="">
                $ {bg.command}
              </div>
            )}
            {bg.outputTail ? (
              <pre className="sv-bg-output" data-testid="sv-bgtask-output" data-private="">{bg.outputTail}</pre>
            ) : bg.status === 'running' ? (
              <div className="sv-bg-empty-out">脚本正在后台运行，尚无标准输出…</div>
            ) : null}
          </div>
        )}
      </div>
    );
  };
  const renderInternalItem = (sub: MergedSubagent) => {
    const key = `int:${sub.id}`;
    const isOpen = expandedItemId === key;
    const steps = sub.recentSteps ? [...sub.recentSteps].reverse() : [];
    const files = sub.files ?? [];
    const hasDetail = steps.length > 0 || files.length > 0;
    const elapsed = sub.status === 'running'
      ? (sub.elapsedText || (sub.startedAt ? fmtCompactSec((now - sub.startedAt) / 1000) : ''))
      : (sub.startedAt && sub.updatedAt && sub.updatedAt > sub.startedAt
        ? fmtCompactSec((sub.updatedAt - sub.startedAt) / 1000)
        : sub.elapsedText ?? '');
    const note = sub.status === 'running' ? activityNote(sub.updatedAt, now) : null;
    return (
      <div
        key={key}
        className={`sv-sub-item is-${sub.status}`}
        data-testid="sv-subagent-item"
        data-kind={sub.kind}
        data-status={sub.status}
      >
        <div
          className={`sv-sub-row ${hasDetail ? 'is-clickable' : ''}`}
          onClick={() => hasDetail && setExpandedItemId((cur) => (cur === key ? null : key))}
        >
          <span className={`sv-sub-mark is-${sub.status}`} aria-hidden="true">
            {sub.status === 'running' ? '' : sub.status === 'error' ? '!' : '✓'}
          </span>
          <span
            className="sv-sub-name"
            data-private=""
            {...(hasDetail && {
              role: 'button',
              tabIndex: 0,
              'aria-expanded': isOpen,
              onKeyDown: (e: KeyboardEvent) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                setExpandedItemId((cur) => (cur === key ? null : key));
              },
            })}
          >
            {sub.name}
            {sub.role ? ` · ${sub.role}` : ''}
          </span>
          {sub.kind === 'swarm' && <span className="sv-sub-tag">Swarm</span>}
          {sub.model && <span className="sv-sub-model">{sub.model}</span>}
          {sub.stepCount && sub.stepCount > 0 ? <span className="sv-sub-steps-n">#{sub.stepCount}</span> : null}
          {elapsed && <span className="sv-sub-time">{elapsed}</span>}
          {note && <span className={`sv-sub-note ${note.stale ? 'is-stale' : ''}`}>{note.text}</span>}
        </div>
        {sub.summary && (
          <div className="sv-sub-summary" data-private="" title={privacy && privacyFull ? undefined : sub.summary}>
            {sub.summary}
          </div>
        )}
        {isOpen && hasDetail && (
          <div className="sv-sub-detail">
            {steps.length > 0 && (
              <div className="sv-sub-detail-group">
                <div className="sv-sub-detail-label">最近步骤</div>
                {steps.map((st, idx) => (
                  <div key={`${idx}-${st.summary}`} className={`sv-sub-step is-${st.status}`}>
                    <span className="sv-sub-step-dot" aria-hidden="true" />
                    <span data-private="">{st.summary}</span>
                  </div>
                ))}
              </div>
            )}
            {files.length > 0 && onInspectFile && (
              <div className="sv-sub-detail-group">
                <div className="sv-sub-detail-label">涉及文件</div>
                <div className="sv-tool-files">
                  {files.map((fp) => (
                    <button
                      key={fp}
                      type="button"
                      className="sv-file-chip"
                      data-testid="sv-subagent-file"
                      data-file-path={fp}
                      data-private=""
                      title={privacy ? undefined : `在右侧面板打开 ${fp}`}
                      onClick={() => onInspectFile(fp)}
                    >
                      {fileBase(fp)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className={`sv-todo-card sv-dock-tray ${activeTab ? 'is-open' : 'is-collapsed'} ${!activeTab && allTodosDone && runningCount === 0 && runningBgCount === 0 && !needsAttention && activeErrorBgCount === 0 ? 'is-all-done' : ''}`}
      data-testid={hasTodos ? 'sv-todo-card' : hasSubs ? 'sv-subagents-card' : 'sv-bgtasks-card'}
      data-has-subagents={hasSubs ? 'true' : 'false'}
      data-has-bgtasks={hasBg ? 'true' : 'false'}
    >
      <div className="sv-tray-bar">
        {hasTodos && (
          <button
            type="button"
            className={`sv-tray-seg ${activeTab === 'todo' ? 'is-active' : ''}`}
            data-testid="sv-todo-toggle"
            aria-expanded={activeTab === 'todo'}
            onClick={() => toggleTab('todo')}
          >
            <span className="sv-todo-count" data-testid="sv-todo-count">
              任务清单 {doneCount}/{todos.length}
            </span>
            <span className="sv-todo-bar" aria-hidden="true">
              <span className="sv-todo-bar-fill" style={{ width: `${todoPct}%` }} />
            </span>
            {!hasSubs && !hasBg && activeTab !== 'todo' && activeTodo && (
              <span className="sv-todo-current" data-private="">{activeTodo.title}</span>
            )}
            <svg className={`sv-chev ${activeTab === 'todo' ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5 6.5l3 3 3-3" />
            </svg>
          </button>
        )}

        {hasTodos && hasSubs && <span className="sv-tray-sep" aria-hidden="true" />}

        {hasSubs && (
          <div className="sv-tray-sub-wrap">
            <button
              type="button"
              className={`sv-tray-seg sv-tray-sub ${subStatusTone} ${activeTab === 'subagent' ? 'is-active' : ''}`}
              data-testid="sv-subagents-toggle"
              aria-expanded={activeTab === 'subagent'}
              onClick={() => toggleTab('subagent')}
            >
              <span className={`sv-sub-dot ${subStatusTone}`} aria-hidden="true" />
              <span className="sv-sub-seg-label">{subLabel}</span>
              {subElapsed && runningCount > 0 && <span className="sv-sub-elapsed">{subElapsed}</span>}
              {!hasTodos && !hasBg && activeTab !== 'subagent' && leadRunning?.summary && (
                <span className="sv-todo-current" data-private="">{leadRunning.summary}</span>
              )}
              <svg className={`sv-chev ${activeTab === 'subagent' ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5 6.5l3 3 3-3" />
              </svg>
            </button>
            {doneOnlySignature !== null && (
              <button
                type="button"
                className="sv-tray-dismiss"
                data-testid="sv-subagents-dismiss"
                title="隐藏已完成的子代理"
                aria-label="隐藏已完成的子代理"
                onClick={() => {
                  setDismissedDoneKey(doneOnlySignature);
                  if (userChoice === 'subagent') setUserChoice(null);
                }}
              >
                ×
              </button>
            )}
          </div>
        )}

        {(hasTodos || hasSubs) && hasBg && <span className="sv-tray-sep" aria-hidden="true" />}

        {hasBg && (
          <div className="sv-tray-sub-wrap">
            <button
              type="button"
              className={`sv-tray-seg sv-tray-sub sv-tray-bg ${bgStatusTone} ${activeTab === 'bgtask' ? 'is-active' : ''}`}
              data-testid="sv-bgtasks-toggle"
              aria-expanded={activeTab === 'bgtask'}
              onClick={() => toggleTab('bgtask')}
            >
              <span className={`sv-sub-dot ${bgStatusTone}`} aria-hidden="true" />
              <span className="sv-sub-seg-label" data-private="">{bgLabel}</span>
              {bgElapsed && runningBgCount > 0 && <span className="sv-sub-elapsed">{bgElapsed}</span>}
              {!hasTodos && !hasSubs && activeTab !== 'bgtask' && leadBg?.summary && (
                <span className="sv-todo-current" data-private="">{leadBg.summary}</span>
              )}
              <svg className={`sv-chev ${activeTab === 'bgtask' ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5 6.5l3 3 3-3" />
              </svg>
            </button>
            {dismissableBgSignature !== null && (
              <button
                type="button"
                className="sv-tray-dismiss"
                data-testid="sv-bgtasks-dismiss"
                title="隐藏已结束的后台脚本"
                aria-label="隐藏已结束的后台脚本"
                onClick={() => {
                  setDismissedBgKey(dismissableBgSignature);
                  if (userChoice === 'bgtask') setUserChoice(null);
                }}
              >
                ×
              </button>
            )}
          </div>
        )}
      </div>

      {activeTab === 'todo' && hasTodos && (
        <ul className="sv-todo-list" data-testid="sv-todo-list">
          {todos.map((item, idx) => (
            <li key={`${idx}-${item.title}`} className={`sv-todo-item is-${item.status}`} data-testid="sv-todo-item">
              <span className={`sv-todo-mark is-${item.status}`} aria-hidden="true">
                {item.status === 'done' ? '✓' : item.status === 'failed' ? '!' : item.status === 'skipped' ? '–' : item.status === 'in_progress' ? '' : '○'}
              </span>
              <span className="sv-todo-title" data-private="">{item.title}</span>
            </li>
          ))}
        </ul>
      )}

      {activeTab === 'subagent' && hasSubs && (
        <div className="sv-subagents-list" data-testid="sv-subagents-list">
          {sortedDelegates.map((d) => {
            const key = `deleg:${d.task.id}`;
            const isWorking = d.state === 'working' || d.state === 'rework';
            const isOpen = expandedItemId === key;
            const liveAct = isWorking && d.activity ? d.activity : undefined;
            const steps = liveAct?.recentSteps.slice(-4).reverse() ?? [];
            const modeLabel = d.task.delegation?.mode ? `委派·${DELEGATION_MODE_LABEL[d.task.delegation.mode]}` : '委派';
            const summaryLine = liveAct?.summary || d.task.delegation?.brief || '';
            const elapsed = liveAct ? fmtClock((now - liveAct.turnStartedAt) / 1000) : '';
            const note = liveAct ? activityNote(liveAct.lastProgressAt, now) : null;
            const hasDetail = steps.length > 0 || !!d.task.delegation?.brief;
            return (
              <div
                key={key}
                className={`sv-sub-item is-deleg st-${d.state}`}
                data-testid="sv-subagent-item"
                data-kind="delegation"
                data-status={d.state}
              >
                <div
                  className={`sv-sub-row ${hasDetail ? 'is-clickable' : ''}`}
                  onClick={() => hasDetail && setExpandedItemId((cur) => (cur === key ? null : key))}
                >
                  <span className={`sv-sub-mark st-${d.state}`} aria-hidden="true">
                    {isWorking ? '' : d.state === 'failed' ? '!' : d.state === 'accepted' ? '✓' : '•'}
                  </span>
                  <AgentIcon agent={d.task.agent ?? d.session?.agent ?? 'fake'} />
                  <span className="sv-sub-name" data-private="">{delegationDisplayTitle(d.task.title)}</span>
                  <span className="sv-sub-tag">{modeLabel}</span>
                  <span className={`sv-sub-chip st-${d.state}`}>{DELEGATION_LABEL[d.state]}</span>
                  {elapsed && <span className="sv-sub-time">{elapsed}</span>}
                  {note && <span className={`sv-sub-note ${note.stale ? 'is-stale' : ''}`}>{note.text}</span>}
                  {d.task.sessionId && onOpenDelegate && (
                    <button
                      type="button"
                      className="sv-sub-open-btn"
                      data-testid="sv-subagent-open"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenDelegate(d.task.sessionId!);
                      }}
                    >
                      打开
                    </button>
                  )}
                </div>
                {summaryLine && (
                  <div className="sv-sub-summary" data-private="" title={privacy && privacyFull ? undefined : summaryLine}>
                    {summaryLine}
                  </div>
                )}
                {isOpen && hasDetail && (
                  <div className="sv-sub-detail">
                    {steps.length > 0 ? (
                      <div className="sv-sub-detail-group">
                        <div className="sv-sub-detail-label">最近步骤</div>
                        {steps.map((st, idx) => (
                          <div key={`${st.at}-${idx}`} className={`sv-sub-step is-${st.status ?? 'done'}`}>
                            <span className="sv-sub-step-dot" aria-hidden="true" />
                            <span data-private="">{st.summary}</span>
                          </div>
                        ))}
                      </div>
                    ) : d.task.delegation?.brief ? (
                      <div className="sv-sub-brief" data-private="">{d.task.delegation.brief}</div>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}

          {activeInternals.map(renderInternalItem)}

          {hasActiveOrDelegate && visibleDoneInternals.length > 0 && (
            <button
              type="button"
              className="sv-sub-done-toggle"
              data-testid="sv-subagents-done-toggle"
              aria-expanded={showDoneSubs}
              onClick={() => setShowDoneSubs((v) => !v)}
            >
              <span>{showDoneSubs ? `收起已完成子代理 (${visibleDoneInternals.length})` : `已完成的子代理 (${visibleDoneInternals.length})`}</span>
              <svg className={`sv-chev ${showDoneSubs ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5 6.5l3 3 3-3" />
              </svg>
            </button>
          )}

          {shownDoneInternals.map(renderInternalItem)}
        </div>
      )}

      {activeTab === 'bgtask' && hasBg && (
        <div className="sv-subagents-list sv-bgtasks-list" data-testid="sv-bgtasks-list">
          {visiblePrimaryBgs.map(renderBgTaskItem)}

          {visibleCollapsedBgs.length > 0 && (
            <button
              type="button"
              className="sv-sub-done-toggle"
              data-testid="sv-bgtasks-done-toggle"
              aria-expanded={showDoneBgs}
              onClick={() => setShowDoneBgs((v) => !v)}
            >
              <span>
                {bgView.collapsedKind === 'recovered'
                  ? (showDoneBgs ? `收起历史重试失败 (${visibleCollapsedBgs.length})` : `历史重试失败 (${visibleCollapsedBgs.length})`)
                  : (showDoneBgs ? `收起已结束的后台脚本 (${visibleCollapsedBgs.length})` : `已结束的后台脚本 (${visibleCollapsedBgs.length})`)}
              </span>
              <svg className={`sv-chev ${showDoneBgs ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5 6.5l3 3 3-3" />
              </svg>
            </button>
          )}

          {shownCollapsedBgs.map(renderBgTaskItem)}
        </div>
      )}
    </div>
  );
});
