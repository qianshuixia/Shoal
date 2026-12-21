import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, DragEvent, RefObject } from 'react';
import type { ActivityPhase, AgentKind, AwaitingDelegationInfo, Card, CliToolInfo, PaneViewMode, Project, SessionActivity, SessionContext, SessionInfo, SessionStreamState, Task, TaskMetrics } from '../../shared/protocol.ts';
import { agentLabel, DELEGATION_LABEL, DELEGATION_MODE_LABEL, canResume, delegationState, isDeepAgent, quotaVendorOf, resolveCopyableSessionId, shortSessionId } from '../../shared/protocol.ts';
import { extractPtyPromptState } from '../../shared/ptyLive.ts';
import { attach, detach, fitEntry, focusOnly, isAttachedTo, isReplayEmpty, readTermLiveSnapshot, refreshTerminalCanvas, requestReplay, subscribeReplayEmpty, subscribeTermOutput } from './terms.ts';
import { send, watchStream } from './ws.ts';
import { CheckIcon, CopyIdIcon, EditableTitle, PencilIcon, StatusTag, TelemetryPill } from './bits.tsx';
import { ContextMiniBar } from './QuotaPanel.tsx';
import { AgentIcon } from './agentIcons.tsx';
import { projectPrivacyAttr, shouldMaskProject, usePrivacyState } from './privacy.ts';
import { fmtClock, formatSessionIdCopyNotice, isTitleShimmering, sessionIdTooltip, splitModelEffort } from './util.ts';
import { copyText } from './ContextMenu.tsx';
import { DelegationHud, hudVisibleBox, type DelegateView } from './DelegationHud.tsx';
import { StreamView, type StreamSendOpts } from './StreamView.tsx';
import type { FsClipboardItem, FsMutationEvent } from './ContextMenu.tsx';
import { hasStreamDraft, subscribeStreamDrafts } from './streamDrafts.ts';

interface Props {
  index: number;
  visible?: boolean;
  sessionId: string | null;
  session?: SessionInfo;
  task?: Task;
  project?: Project;
  projects?: Project[];
  focused: boolean;
  dual: boolean;
  now: number;
  connected?: boolean;
  viewMode?: PaneViewMode;
  onViewModeChange?(mode: PaneViewMode): void;
  streamState?: SessionStreamState | null;
  onSendMessage?(text: string, attachments?: string[], opts?: StreamSendOpts): Promise<void>;
  onAnswerPrompt?(fingerprint: string, waitSeq: number, data: string): Promise<void>;
  context?: SessionContext;
  onOpenOverview?(): void;
  metrics?: TaskMetrics;
  activity?: SessionActivity;
  onInterrupt?(): void;
  onInspectFile?(filePath: string): void;
  onNotice?(msg: string): void;
  onFsMutation?(ev: Omit<FsMutationEvent, 'seq'>): void;
  onSetFsClipboard?(item: FsClipboardItem | null): void;
  onCheckDirtyGuard?(projectId: string, pathPrefix: string): boolean;
  onFocus(): void;
  onRename(title: string): void;
  onResume(fresh: boolean): void;
  card?: Card; // latest result card of the task
  onApprove(): void;
  onFeedback(): void; // open the new-session feedback dialog
  onSwitch(): void; // open the switch-agent dialog
  onRelay?(): void; // same-CLI lossless phase relay
  onOpenUsageDetail?(): void; // open TaskUsageDetail diagnostics for this task
  onForward(): void; // open the forward dialog for the result card
  handoff?: Card; // latest handoff card of the task
  onDropSession?(sessionId: string): void; // a sidebar task row was dropped on this pane (dual layout only)
  delegates?: DelegateView[]; // tasks this task delegated to other CLIs (open ones, plus recently closed ones)
  awaitingDeleg?: AwaitingDelegationInfo | null; // non-null while this main task's review is paused waiting on active delegated children
  onOpenDelegate?(sessionId: string): void;
  parentTask?: Task; // set on a delegated task: the main task that dispatched it (when it still exists)
  onOpenParent?(): void;
  onOpenPath?(path: string): void; // open a file outside the project (the CLI's transcript) with the system handler
  cliTools?: CliToolInfo[];
}

export const SESSION_DRAG_TYPE = 'application/x-wb-session';

// Shown over an exited session's empty terminal (no output was saved, e.g. it ran before Shoal kept scrollback):
// the task's last reply and a way to the CLI's own conversation file.
function ExitedSummary({ card, transcriptPath, onOpenPath }: { card?: Card; transcriptPath?: string; onOpenPath?(path: string): void }) {
  const privacy = usePrivacyState();
  return (
    <div className="pane-exited-summary" data-testid="pane-exited-summary">
      <div className="pane-exited-summary-head">
        <span>终端内容没有保存下来{card ? `，下面是最后一轮回复（${new Date(card.createdAt).toLocaleString('zh-CN', { hour12: false })}）` : ''}</span>
        {transcriptPath && onOpenPath && (
          <button className="btn" data-testid="pane-open-transcript" title={privacy.on ? undefined : transcriptPath} onClick={() => onOpenPath(transcriptPath)}>打开对话记录</button>
        )}
      </div>
      {card
        ? <div className="pane-exited-summary-body" data-testid="pane-exited-reply" data-private="">{card.body}</div>
        : <div className="pane-exited-summary-none">这个会话没有留下回复记录。</div>}
    </div>
  );
}
export const ACTIVITY_STALL_MS = 60_000;

const PHASE_LABEL: Record<ActivityPhase, string> = {
  thinking: '思考规划',
  tool: '执行工具',
  subagent: '等待子代理',
  compacting: '压缩上下文',
  error: '步骤异常',
};

function fmtNoProgress(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 120) return `已 ${s} 秒无新进展`;
  return `已 ${Math.floor(s / 60)}分${s % 60}秒无新进展`;
}

function fileBase(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
}

// Floating live activity HUD overlaid inside .pane-stage: position:absolute so .pane-body never resizes or clears ConPTY.
function ActivityHud({ activity, now, suspended = false, onInterrupt, onInspectFile, onRestoreFocus, onVacate }: {
  activity: SessionActivity;
  now: number;
  suspended?: boolean;
  onInterrupt?(): void;
  onInspectFile?(filePath: string): void;
  onRestoreFocus?(): void;
  onVacate?(): void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const prevBoxRef = useRef({ w: 0, h: 0, top: 0 });
  const vacateRafRef = useRef(0);
  const onVacateRef = useRef(onVacate);
  onVacateRef.current = onVacate;
  const privacy = usePrivacyState();
  const privacyFull = privacy.full;

  useEffect(() => {
    if (suspended) setOpen(false);
  }, [suspended]);

  const turnSec = Math.max(0, Math.floor((now - activity.turnStartedAt) / 1000));
  const idleMs = Math.max(0, now - activity.lastProgressAt);
  const idleSec = Math.floor(idleMs / 1000);
  const stalled = idleMs >= ACTIVITY_STALL_MS;
  const writtenSet = new Set(activity.filesWritten);
  const touchedFiles = [
    ...activity.filesWritten,
    ...activity.filesRead.filter((f) => !writtenSet.has(f)),
  ].slice(0, 12);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // The container has a fixed width; what is drawn is the bar plus the popover (absolute, below the bar).
    const box = hudVisibleBox(el, '.activity-bar', '.activity-popover');
    const prev = prevBoxRef.current;
    prevBoxRef.current = box;
    if (prev.w > 0 && (box.w < prev.w || box.h < prev.h || box.top !== prev.top)) {
      cancelAnimationFrame(vacateRafRef.current);
      vacateRafRef.current = requestAnimationFrame(() => {
        vacateRafRef.current = 0;
        onVacateRef.current?.();
      });
    }
  });

  useEffect(() => () => {
    cancelAnimationFrame(vacateRafRef.current);
    const fn = onVacateRef.current;
    if (fn) requestAnimationFrame(fn);
  }, []);

  useEffect(() => {
    if (!open || suspended) return;
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        onRestoreFocus?.();
      }
    };
    document.addEventListener('mousedown', away);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, suspended, onRestoreFocus]);

  const steps = activity.recentSteps.slice().reverse();

  return (
    <div
      className={`activity-hud phase-${activity.phase} ${stalled ? 'stalled' : ''}`}
      data-testid="activity-hud"
      data-phase={activity.phase}
      data-stalled={stalled ? 'true' : 'false'}
      ref={ref}
    >
      <div className="activity-bar">
        <button
          type="button"
          className="activity-pill"
          data-testid="activity-toggle"
          aria-expanded={open}
          title={privacyFull ? undefined : `${activity.summary}（点击查看步骤与文件详情）`}
          // Clicking must not take focus from the terminal: a focused pill keeps a ring that reads as a second outline.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="activity-dot" aria-hidden="true" />
          <span className="activity-summary" data-testid="activity-summary" data-private="">
            {activity.summary}
          </span>
          {activity.stepCount > 0 && (
            <span className="activity-steps-count" data-testid="activity-step-count">
              #{activity.stepCount}
            </span>
          )}
          <span className="activity-elapsed" data-testid="activity-elapsed" title="本轮已耗时">
            {fmtClock(turnSec)}
          </span>
          {stalled && (
            <span className="activity-stall-badge" data-testid="activity-stall-badge">
              {fmtNoProgress(idleSec)}
            </span>
          )}
          <svg className={`activity-chev ${open ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4.5 6l3.5 4 3.5-4" />
          </svg>
        </button>
        {stalled && onInterrupt && (
          <button
            type="button"
            className="activity-interrupt"
            data-testid="activity-interrupt"
            title="向终端发送 Esc 中断当前卡住的步骤（不关闭会话）"
            onClick={(e) => {
              e.stopPropagation();
              onInterrupt();
            }}
          >
            发送 Esc 中断
          </button>
        )}
      </div>
      {open && (
        <div className="activity-popover" data-testid="activity-popover">
          <div className="activity-popover-head">
            <span className="activity-phase-tag">{PHASE_LABEL[activity.phase]}</span>
            {activity.model && <span className="activity-model-tag">{activity.model}</span>}
            <span className="activity-meta-stats">
              本轮 {fmtClock(turnSec)} · 距上次进展 {idleSec}s
            </span>
            {onInterrupt && (
              <button
                type="button"
                className="ghost activity-popover-esc"
                data-testid="activity-popover-interrupt"
                title="向当前终端发送 Esc 键"
                onClick={() => onInterrupt()}
              >
                发送 Esc
              </button>
            )}
          </div>
          {activity.thinkingSnippet && (
            <div className="activity-thinking" data-testid="activity-thinking" data-private="">
              {activity.thinkingSnippet}
            </div>
          )}
          {steps.length > 0 && (
            <div className="activity-steps" data-testid="activity-steps">
              {steps.map((st, idx) => (
                <div key={`${st.at}-${idx}`} className={`activity-step is-${st.status ?? 'done'}`} data-testid="activity-step">
                  <span className="activity-step-dot" aria-hidden="true" />
                  <span className="activity-step-label" data-private="" title={privacyFull ? undefined : st.detail ?? st.summary}>
                    {st.summary}
                  </span>
                  {st.detail && <span className="activity-step-tool">{st.detail}</span>}
                </div>
              ))}
            </div>
          )}
          {touchedFiles.length > 0 && (
            <div className="activity-files" data-testid="activity-files">
              {touchedFiles.map((fp) => {
                const isWrite = writtenSet.has(fp);
                return (
                  <button
                    type="button"
                    key={fp}
                    className={`activity-file ${isWrite ? 'is-write' : 'is-read'}`}
                    data-testid="activity-file"
                    data-file-path={fp}
                    data-private=""
                    title={privacyFull ? undefined : `${isWrite ? '已修改' : '已读取'}：${fp}`}
                    onClick={() => {
                      onInspectFile?.(fp);
                      setOpen(false);
                    }}
                  >
                    <span className="activity-file-kind">{isWrite ? '改' : '读'}</span>
                    <span className="activity-file-name">{fileBase(fp)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Floating popover anchored below the header's 待验收 split pill: never alters .pane-body height or triggers PTY resize.
function ReviewPopover({ card, toggleRef, onClose, onEscape, onFeedback, onForward, onEarlyApprove, onVacate }: {
  card: Card;
  toggleRef: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  onEscape(): void;
  onFeedback(): void;
  onForward(): void;
  onEarlyApprove?(): void; // shown only when awaitingDeleg suppresses the top-level 通过 button
  onVacate?(): void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const prevOpenRef = useRef(false);
  const handlersRef = useRef({ onClose, onEscape, onVacate });
  handlersRef.current = { onClose, onEscape, onVacate };
  const privacy = usePrivacyState();
  const bodyText = typeof card.body === 'string' ? card.body : '';
  const summary = bodyText.split('\n').map((l) => l.trim()).find(Boolean) ?? '';

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (wasOpen && !open) {
      const raf = requestAnimationFrame(() => handlersRef.current.onVacate?.());
      return () => cancelAnimationFrame(raf);
    }
  }, [open]);

  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('.review-item')?.focus();
    const away = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (t && !ref.current?.contains(t) && !toggleRef.current?.contains(t)) handlersRef.current.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        handlersRef.current.onEscape();
      }
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', onKey);
    };
  }, [toggleRef]);

  const move = (dir: number) => {
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('.review-item') ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + dir + items.length) % items.length]?.focus();
  };

  return (
    <div
      className="review-popover"
      data-testid="review-popover"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      }}
    >
      <div className="review-menu">
        <button
          type="button"
          className="review-item"
          data-testid="review-feedback"
          onClick={() => {
            onClose();
            onFeedback();
          }}
        >
          <span className="review-item-title">新会话继续…</span>
          <span className="review-item-desc">带上任务需求、本轮结果和新要求重开会话</span>
        </button>
        <button
          type="button"
          className="review-item"
          data-testid="review-forward"
          onClick={() => {
            onClose();
            onForward();
          }}
        >
          <span className="review-item-title">转发结果…</span>
          <span className="review-item-desc">把本轮回复发给其他任务或新建任务</span>
        </button>
        {onEarlyApprove && (
          <button
            type="button"
            className="review-item"
            data-testid="review-early-approve"
            onClick={() => {
              onClose();
              onEarlyApprove();
            }}
          >
            <span className="review-item-title">提前验收通过</span>
            <span className="review-item-desc">委派尚未全部返回，仍要现在标为已通过</span>
          </button>
        )}
      </div>
      <div className="review-card-foot">
        <div className="review-card-head">
          <span className="review-summary" data-testid="review-summary" data-private="" title={privacy.full ? undefined : summary}>
            {summary || '（空回复）'}
          </span>
          <button
            type="button"
            className="ghost review-expand-btn"
            data-testid="review-expand"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? '收起原文' : '查看原文'}
          </button>
        </div>
        {open && <div className="review-body" data-testid="review-body" data-private="">{bodyText}</div>}
      </div>
    </div>
  );
}

// What the session's limit looks like in the pane banner: the CLI's own message, plus the reset time when known.
const limitText = (l: NonNullable<SessionInfo['limit']>) =>
  `额度用完：${l.message}${l.resetsAt ? `，${new Date(l.resetsAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 重置` : ''}`;

// Shown on the session that took over from another agent: one line; its expanded body floats over the terminal so expanding never resizes the PTY.
function HandoffBar({ card, cliTools, onVacate }: { card: Card; cliTools?: CliToolInfo[]; onVacate?(): void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const openRef = useRef(false);
  const onVacateRef = useRef(onVacate);
  onVacateRef.current = onVacate;
  const from = card.meta?.from;

  useEffect(() => {
    const wasOpen = openRef.current;
    openRef.current = open;
    if (wasOpen && !open) {
      const raf = requestAnimationFrame(() => onVacateRef.current?.());
      return () => cancelAnimationFrame(raf);
    }
  }, [open]);

  useEffect(() => () => {
    if (openRef.current) {
      const fn = onVacateRef.current;
      if (fn) requestAnimationFrame(fn);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="handoff-bar" data-testid="pane-handoff" ref={ref}>
      <div className="handoff-line">
        <span>由 {from ? agentLabel(from, cliTools) : '另一个 agent'} 交接（{card.meta?.generated === false ? '按记录摘录' : '自动整理'}）</span>
        <button type="button" className="btn" data-testid="pane-handoff-expand" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? '收起' : '展开'}</button>
      </div>
      {open && <div className="handoff-body" data-testid="pane-handoff-body" data-private="">{card.body}</div>}
    </div>
  );
}

function FolderIcon() {
  return (
    <svg style={{ width: '0.8125rem', height: '0.8125rem', flex: 'none' }} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.5a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />
    </svg>
  );
}

const CLI_COLD_CACHE_MIN: Partial<Record<AgentKind, number>> = {
  agy: 5,
  claude: 30,
  codex: 10,
};

interface ContextHealthSignal {
  key: string;
  tone: 'danger' | 'warn';
  label: string;
  title: string;
  primaryAction?: { label: string; onClick: () => void };
  secondaryAction?: { label: string; onClick: () => void };
}

function computeContextHealthSignal(opts: {
  session?: SessionInfo;
  task?: Task;
  context?: SessionContext;
  activity?: SessionActivity;
  now: number;
  onInterrupt?: () => void;
  onRelay?: () => void;
  onOpenUsageDetail?: () => void;
}): ContextHealthSignal | null {
  const { session, task, context, activity, now, onInterrupt, onRelay, onOpenUsageDetail } = opts;
  if (!session || session.status === 'exited' || !task || task.phase === 'archived') return null;

  // 1. Real-time consecutive tool error alert (UI-only intervention, NEVER auto-injects a turn into PTY)
  const errStreak = activity?.consecutiveErrors ?? 0;
  if (session.status === 'working' && errStreak >= 3) {
    const toolName = activity?.lastErrorTool || 'tool';
    return {
      key: `err:${errStreak}:${toolName}`,
      tone: 'danger',
      label: `连续报错 ${errStreak} 次 · ${toolName}`,
      title: activity?.lastErrorSummary
        ? `最近报错：${activity.lastErrorSummary}（仅 UI 提醒，不自动发新回合）`
        : '检测到连续 3 次以上工具调用失败，建议人工中断介入',
      ...(onInterrupt ? { primaryAction: { label: '中断介入', onClick: onInterrupt } } : {}),
      ...(onOpenUsageDetail ? { secondaryAction: { label: '诊断', onClick: onOpenUsageDetail } } : {}),
    };
  }

  if (!context || context.usedTokens < 150_000) return null;
  const isIdle = session.status === 'idle' || session.status === 'needs_you';
  if (!isIdle) return null;

  // 2. CLI-calibrated passive cold-cache hint (agy >= 5m, claude >= 30m, codex >= 10m)
  const ttlMin = CLI_COLD_CACHE_MIN[session.agent];
  const idleMin = context.updatedAt > 0 ? Math.floor((now - context.updatedAt) / 60_000) : 0;
  if (ttlMin && idleMin >= ttlMin) {
    const kStr = `${Math.round(context.usedTokens / 1000)}K`;
    return {
      key: `cold:${session.agent}:${Math.floor(idleMin / 5)}`,
      tone: 'warn',
      label: `缓存可能已失效（停顿 ${idleMin}m · ${kStr}）`,
      title: `${session.agent} 已停顿 ${idleMin} 分钟，直接续聊可能重付约 ${kStr} 未缓存/写入输入；推荐一键无损阶段接力（不拦截正常输入）`,
      ...(onRelay ? { primaryAction: { label: '阶段接力', onClick: onRelay } } : {}),
    };
  }

  // 3. High-water compounding suggestion (when >= 180K, >= 45% window, >= 12 turns)
  if (context.usedTokens >= 180_000 && context.usedPercent >= 45 && (context.turns ?? 0) >= 12) {
    return {
      key: `high:${Math.round(context.usedPercent / 5)}`,
      tone: 'warn',
      label: `高水位 ${Math.round(context.usedPercent)}% · 建议接力`,
      title: `当前上下文已达 ${Math.round(context.usedTokens / 1000)}K（${context.turns} 轮），完成里程碑后可用同 CLI 无损阶段接力重开轻装新轨`,
      ...(onRelay ? { primaryAction: { label: '阶段接力', onClick: onRelay } } : {}),
    };
  }
  return null;
}

export function Pane({ index, visible = true, sessionId, session, task, project, projects, focused, dual, now, connected = true, viewMode = 'term', onViewModeChange, streamState, onSendMessage, onAnswerPrompt, context, onOpenOverview, metrics, activity, onInterrupt, onInspectFile, onNotice, onFsMutation, onSetFsClipboard, onCheckDirtyGuard, onFocus, onRename, onResume, card, onApprove, onFeedback, onSwitch, onRelay, onOpenUsageDetail, onForward, handoff, onDropSession, delegates, awaitingDeleg, onOpenDelegate, parentTask, onOpenParent, onOpenPath, cliTools }: Props) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const mountedSessionRef = useRef<string | null>(null);
  const repaintFrameRef = useRef(0);
  const reviewToggleRef = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  // Secondary review actions live in a floating popover anchored to the header; Approve sits directly in the header.
  const [openCard, setOpenCard] = useState<string | null>(null);
  const [dismissedHealthKey, setDismissedHealthKey] = useState<string | null>(null);
  const healthSignal = computeContextHealthSignal({ session, task, context, activity, now, onInterrupt, onRelay, onOpenUsageDetail });
  const showHealthHud = Boolean(healthSignal && dismissedHealthKey !== `${sessionId ?? ''}:${healthSignal.key}`);
  const delegState = task ? delegationState(task, session) : null;
  // A delegated task's result is accepted by its main task, not from here.
  const reviewing = task?.phase === 'review' && !!card && !task.delegation;
  const waitingDeleg = reviewing && !!awaitingDeleg;
  const reviewOpen = reviewing && openCard === card.id;
  const paneAgent = task?.agent ?? session?.agent;
  const canStream = !!sessionId && !!paneAgent && isDeepAgent(paneAgent);
  const effectiveMode: PaneViewMode = canStream && viewMode === 'stream' ? 'stream' : 'term';
  const paneModelRaw = activity?.model || context?.model || task?.model || '';
  const paneModel = splitModelEffort(paneModelRaw);
  // Stable reference: StreamView is memoized and must not re-render for the per-second `now` tick.
  const switchToTerminal = useCallback(() => onViewModeChange?.('term'), [onViewModeChange]);

  // Show this session's terminal in the pane and keep it fitted to the pane size.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    mountedSessionRef.current = sessionId;
    if (!sessionId) {
      body.replaceChildren();
      return;
    }
    attach(sessionId, body);
    // A short fade so a switched terminal reads as a change instead of a jump; ends at the pane's own (maybe dimmed) opacity.
    body.animate([{ opacity: 0 }, { opacity: getComputedStyle(body).opacity }], { duration: 160, easing: 'ease-out' });
    const ro = new ResizeObserver(() => fitEntry(sessionId));
    ro.observe(body);
    const raf = requestAnimationFrame(() => fitEntry(sessionId));
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      mountedSessionRef.current = null;
      detach(sessionId, body);
    };
  }, [sessionId]);

  // If this session's xterm element was temporarily borrowed by an embedded view (e.g. RoomHall) while hidden,
  // re-attach it seamlessly when the workbench becomes visible again.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!visible || !sessionId || !body) return;
    if (!isAttachedTo(sessionId, body)) {
      attach(sessionId, body);
    }
  }, [visible, sessionId]);

  const repaintPane = useCallback(() => {
    if (repaintFrameRef.current || !bodyRef.current) return;
    repaintFrameRef.current = requestAnimationFrame(() => {
      repaintFrameRef.current = 0;
      refreshTerminalCanvas(mountedSessionRef.current);
    });
  }, []);

  useLayoutEffect(() => () => {
    cancelAnimationFrame(repaintFrameRef.current);
    repaintFrameRef.current = 0;
  }, []);

  // An exited session's terminal starts empty after a reload or a Shoal restart: fetch its saved output.
  const exited = session?.status === 'exited';
  useEffect(() => {
    if (sessionId && exited) requestReplay(sessionId);
  }, [sessionId, exited]);
  const noReplay = useSyncExternalStore(subscribeReplayEmpty, () => !!sessionId && isReplayEmpty(sessionId));
  const streamDraftActive = useSyncExternalStore(subscribeStreamDrafts, () => !!sessionId && hasStreamDraft(sessionId));

  // Watch dual-source stream updates on demand only while this pane is displaying the rich Dialog view.
  useEffect(() => {
    if (effectiveMode !== 'stream' || !sessionId || !connected) return;
    return watchStream(sessionId);
  }, [effectiveMode, sessionId, connected]);

  // Terminal-mode complex-draft self-heal: when the user stays in Terminal mode (StreamView unmounted), types,
  // uses arrow keys (setting server `draftComplex`), and then deletes back to an empty prompt, observe the live
  // xterm prompt and emit `confirm-empty-draft` once visibly empty and stable so mobile/peer queues never wedge.
  const confirmedTermEmptySeqRef = useRef<number | null>(null);
  const termDraftSeq = session?.terminalDraftSeq;
  const hasServerTermDraft = !!session?.hasTerminalDraft;
  const termAgent = session?.agent ?? task?.agent;
  const termBlocked = !!session?.blocked;
  useEffect(() => {
    if (effectiveMode === 'stream' || !sessionId || !connected || exited || termBlocked || !termAgent) return;
    if (!hasServerTermDraft || termDraftSeq === undefined) {
      confirmedTermEmptySeqRef.current = null;
      return;
    }
    let timer = 0;
    const scheduleIfEmpty = () => {
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
      }
      if (confirmedTermEmptySeqRef.current === termDraftSeq) return;
      const snap = readTermLiveSnapshot(sessionId);
      if (!snap) return;
      const st = extractPtyPromptState(termAgent, snap.lines, snap.isAlternate);
      if (!st.found || st.draft) return;
      timer = window.setTimeout(() => {
        timer = 0;
        const latest = readTermLiveSnapshot(sessionId);
        if (!latest) return;
        const recheck = extractPtyPromptState(termAgent, latest.lines, latest.isAlternate);
        if (!recheck.found || recheck.draft) return;
        confirmedTermEmptySeqRef.current = termDraftSeq;
        send({ t: 'confirm-empty-draft', id: sessionId, draftSeq: termDraftSeq });
      }, 450);
    };
    scheduleIfEmpty();
    const unsub = subscribeTermOutput(sessionId, scheduleIfEmpty);
    return () => {
      unsub();
      if (timer) window.clearTimeout(timer);
    };
  }, [effectiveMode, sessionId, connected, exited, termBlocked, termAgent, hasServerTermDraft, termDraftSeq]);

  // Repaint the WebGL2 canvas when floating notices/popovers vanish, shift vertically, or when leaving StreamView.
  const hasActivity = session?.status === 'working' && activity?.sessionId === sessionId;
  const hasDelegation = !!delegates?.length && !!onOpenDelegate;
  const queued = !!session?.queued;
  const prevFloatingRef = useRef({ sid: sessionId, queued, reviewOpen, hasActivity, hasDelegation, effectiveMode });
  useLayoutEffect(() => {
    const prev = prevFloatingRef.current;
    prevFloatingRef.current = { sid: sessionId, queued, reviewOpen, hasActivity, hasDelegation, effectiveMode };
    const leftStream = prev.effectiveMode === 'stream' && effectiveMode === 'term';
    const queuedShifted = prev.queued && queued && (prev.hasActivity !== hasActivity || prev.hasDelegation !== hasDelegation);
    const switchedWithOverlay = prev.sid !== sessionId && (prev.hasActivity || prev.hasDelegation || prev.queued || prev.reviewOpen);
    if (leftStream || switchedWithOverlay || (prev.queued && !queued) || queuedShifted || (prev.reviewOpen && !reviewOpen)) {
      repaintPane();
    }
    if (leftStream && sessionId && (!dual || focused)) {
      focusOnly(sessionId);
    }
  }, [sessionId, queued, reviewOpen, hasActivity, hasDelegation, effectiveMode, dual, focused, repaintPane]);

  const privacy = usePrivacyState();
  const maskProject = shouldMaskProject(privacy, project);
  const titleShimmer = isTitleShimmering(task, session);
  const [dropOver, setDropOver] = useState(false);
  const [copiedSid, setCopiedSid] = useState(false);
  const copySidTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setCopiedSid(false);
    if (copySidTimerRef.current) {
      clearTimeout(copySidTimerRef.current);
      copySidTimerRef.current = null;
    }
  }, [sessionId, session?.nativeSessionId]);
  useEffect(() => () => {
    if (copySidTimerRef.current) clearTimeout(copySidTimerRef.current);
  }, []);
  const copyableSid = resolveCopyableSessionId(session, sessionId);
  const handleCopyPaneSessionId = () => {
    if (!copyableSid) return;
    void copyText(copyableSid.id).then((ok) => {
      onNotice?.(formatSessionIdCopyNotice(copyableSid, ok, privacy.full));
      if (ok) {
        setCopiedSid(true);
        if (copySidTimerRef.current) clearTimeout(copySidTimerRef.current);
        copySidTimerRef.current = setTimeout(() => setCopiedSid(false), 1600);
      }
    });
  };
  const style = { '--c': task?.color ?? 'var(--text-3)' } as CSSProperties;
  const wantsSession = (e: DragEvent) => !!onDropSession && e.dataTransfer.types.includes(SESSION_DRAG_TYPE);
  const onPaneFocusCapture = (e: { target: EventTarget | null }) => {
    if ((e.target as Element | null)?.closest?.('.activity-hud, .delegation-hud')) return;
    onFocus();
  };
  return (
    <div
      className={`pane ${focused ? 'focused' : ''} ${dual ? 'dual' : ''} ${dropOver ? 'drop-over' : ''}`}
      style={style}
      data-testid="pane"
      data-pane-index={index}
      data-session-id={sessionId ?? ''}
      data-focused={focused ? 'true' : 'false'}
      onMouseDownCapture={onPaneFocusCapture}
      onFocusCapture={onPaneFocusCapture}
      onDragOver={(e) => {
        if (!wantsSession(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setDropOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOver(false);
      }}
      onDrop={(e) => {
        if (!wantsSession(e)) return;
        e.preventDefault();
        setDropOver(false);
        const id = e.dataTransfer.getData(SESSION_DRAG_TYPE);
        if (id) onDropSession?.(id);
      }}
    >
      {sessionId && (
        <div className={titleShimmer ? 'pane-header is-shimmer' : 'pane-header'} data-testid="pane-header" key={sessionId}>
          <span className="task-swatch" />
          <AgentIcon agent={paneAgent ?? 'fake'} fallbackAgent={paneAgent ? quotaVendorOf(paneAgent, cliTools) : undefined} />
          <span className="pane-project" data-testid="pane-project" data-private={projectPrivacyAttr(project)} title={maskProject ? undefined : project?.path}>
            <FolderIcon />
            <span className="pane-project-name">{project?.name ?? '?'}</span>
          </span>
          <span className="pane-crumb-sep" aria-hidden="true">/</span>
          {task ? <EditableTitle className={titleShimmer && !editing ? 'pane-title is-shimmer' : 'pane-title'} testId="pane-title" title={task.title} onSave={onRename} editing={editing} onEditingChange={setEditing} /> : <span className="pane-title">?</span>}
          {task && !editing && (
            <button className="icon-btn pane-rename" data-testid="pane-rename" title="改名（也可以双击标题）" onClick={() => setEditing(true)}>
              <PencilIcon />
            </button>
          )}
          {session?.permissionMode === 'normal' && (
            <span
              className="pane-perm-badge"
              data-testid="pane-perm-mode"
              title="该会话以正常模式运行，未跳过 CLI 权限确认"
            >
              正常模式
            </span>
          )}
          {delegState && (
            <span className={`pane-delegation st-deleg-${delegState}`} data-testid="pane-delegation" data-state={delegState}>
              {task?.delegation?.mode ? DELEGATION_MODE_LABEL[task.delegation.mode] : '委派'} · {DELEGATION_LABEL[delegState]}
            </span>
          )}
          {parentTask?.sessionId && onOpenParent && (
            <button
              type="button"
              className="btn pane-parent"
              data-testid="pane-delegation-parent"
              title={privacy.full ? undefined : `打开主任务「${parentTask.title}」`}
              onClick={onOpenParent}
            >
              ↩ 主任务
            </button>
          )}
          <span className="pane-spacer" aria-hidden="true" />
          {copyableSid && (
            <button
              type="button"
              className={`pane-copy-sid ${copiedSid ? 'is-copied' : ''}`}
              data-testid="pane-copy-session-id"
              data-session-id-value={copyableSid.id}
              data-session-id-kind={copyableSid.kind}
              aria-label={copiedSid ? '已复制会话 ID' : '复制会话 ID'}
              title={sessionIdTooltip(copyableSid, privacy.full)}
              onClick={handleCopyPaneSessionId}
            >
              {copiedSid ? <CheckIcon /> : <CopyIdIcon />}
              <span className="pane-sid-text" data-private="">{shortSessionId(copyableSid.id)}</span>
            </button>
          )}
          {paneModel.name && (
            <span
              className="pane-model"
              data-testid="pane-model"
              title={paneAgent ? `${agentLabel(paneAgent, cliTools)} · ${paneModelRaw}` : paneModelRaw}
            >
              <span className="pane-model-name">{paneModel.name}</span>
              {paneModel.effort && <span className="pane-model-effort">{paneModel.effort}</span>}
            </span>
          )}
          {context && <ContextMiniBar context={context} onClick={onOpenOverview} />}
          {metrics && <TelemetryPill counts={metrics} tps={metrics.tps} label="本任务累计用量" compact testId="pane-metrics" />}
          {session && session.turnError && !session.limit ? (
            <span
              className={`status ${session.turnError.kind === 'error' ? 'st-error' : 'st-needs_you'}`}
              data-testid="pane-turn-error"
              title={session.turnError.detail ? `${session.turnError.message}\n${session.turnError.detail}` : session.turnError.message}
            >
              已中断
            </span>
          ) : (
            session && !((task?.phase === 'approved' || task?.phase === 'review') && session.status === 'needs_you') && <StatusTag status={session.status} since={session.statusSince} now={now} />
          )}
          {reviewing && (
            <span className={`review-split ${waitingDeleg ? (awaitingDeleg.needsYou > 0 ? 'is-deleg-attention' : 'is-awaiting') : ''}`}>
              {waitingDeleg ? (
                <button
                  type="button"
                  className="review-pass review-stage"
                  data-testid="review-awaiting-delegation"
                  title={
                    awaitingDeleg.needsYou > 0
                      ? '有委派子任务正在等你处理，点击直达该子任务'
                      : awaitingDeleg.open > 0
                        ? `本轮为阶段结果，正在等待 ${awaitingDeleg.open} 个委派子任务返回`
                        : '委派结果正在送回主任务'
                  }
                  onClick={() => {
                    if (awaitingDeleg.needsYou > 0 && awaitingDeleg.firstNeedsYouSessionId && onOpenDelegate) {
                      setOpenCard(null);
                      onOpenDelegate(awaitingDeleg.firstNeedsYouSessionId);
                    } else {
                      setOpenCard(reviewOpen ? null : card.id);
                    }
                  }}
                >
                  {awaitingDeleg.needsYou > 0
                    ? '子任务需要你'
                    : awaitingDeleg.open > 0
                      ? `阶段结果 · 等 ${awaitingDeleg.open} 个委派`
                      : '阶段结果 · 回传中'}
                </button>
              ) : (
                <button
                  type="button"
                  className="review-pass"
                  data-testid="review-approve"
                  title="验收通过（移出待验收队列，会话保留）"
                  onClick={() => {
                    setOpenCard(null);
                    onApprove();
                  }}
                >
                  <svg className="pass-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" /></svg>
                  通过
                </button>
              )}
              <button
                type="button"
                ref={reviewToggleRef}
                className={`review-more ${reviewOpen ? 'on' : ''}`}
                data-testid="review-toggle"
                aria-label="更多待验收操作"
                aria-haspopup="true"
                aria-expanded={reviewOpen}
                title={waitingDeleg ? '查看阶段原文、新会话继续、转发或提前通过' : '新会话继续、转发结果或查看本轮卡片原文'}
                onClick={() => setOpenCard(reviewOpen ? null : card.id)}
              >
                <svg className="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
              </button>
            </span>
          )}
          {canStream && onViewModeChange && (
            <span className="seg pane-mode-seg" role="radiogroup" aria-label="视图模式" data-testid="pane-mode-toggle">
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === 'stream'}
                className={`ghost seg-btn ${effectiveMode === 'stream' ? 'on' : ''} ${effectiveMode === 'term' && streamDraftActive ? 'has-draft' : ''}`}
                data-testid="pane-mode-stream"
                title={
                  effectiveMode === 'term' && streamDraftActive
                    ? '对话模式有未发送草稿（Alt+M 切回查看）'
                    : '流式对话视图（Alt+M）：保留原生 CLI 后台运行，前置平滑排版与思考/工具时间线'
                }
                onClick={() => onViewModeChange('stream')}
              >
                对话
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === 'term'}
                className={`ghost seg-btn ${effectiveMode === 'term' ? 'on' : ''}`}
                data-testid="pane-mode-term"
                title="原始终端视图（Alt+M）：直接查看与操作原生 CLI 终端"
                onClick={() => onViewModeChange('term')}
              >
                终端
              </button>
            </span>
          )}
          {task && <button className="btn pane-switch" data-testid="pane-switch" title="让另一个 agent 接手这个任务" onClick={onSwitch}>换 agent</button>}
        </div>
      )}
      {reviewOpen && (
        <ReviewPopover
          key={card.id}
          card={card}
          toggleRef={reviewToggleRef}
          onClose={() => setOpenCard(null)}
          onEscape={() => {
            setOpenCard(null);
            if (effectiveMode !== 'stream' && (!dual || focused)) focusOnly(sessionId);
          }}
          onFeedback={onFeedback}
          onForward={onForward}
          onEarlyApprove={waitingDeleg ? onApprove : undefined}
          onVacate={repaintPane}
        />
      )}
      {session?.limit && (
        <div className="limit-bar" data-testid="pane-limit">
          <span className="limit-text" title={session.limit.message}>{limitText(session.limit)}</span>
          <button className="btn primary" data-testid="pane-limit-switch" onClick={onSwitch}>换 agent</button>
        </div>
      )}
      <div className="pane-stage">
        {handoff && handoff.sessionId === sessionId && <HandoffBar key={handoff.id} card={handoff} cliTools={cliTools} onVacate={repaintPane} />}
        <div
          className={effectiveMode === 'stream' ? 'pane-body is-stream-hidden' : 'pane-body'}
          ref={bodyRef}
          onMouseDown={(e) => {
            if (sessionId && e.target === e.currentTarget) focusOnly(sessionId);
          }}
        />
        <div className="pane-status" data-testid="pane-status">
          <div className="pane-status-health" data-occupied={showHealthHud}>
            {showHealthHud && healthSignal && (
              <div className={`health-hud is-${healthSignal.tone}`} data-testid="pane-health-hud" title={healthSignal.title}>
                <span className="health-hud-dot" aria-hidden="true" />
                <span className="health-hud-label">{healthSignal.label}</span>
                {healthSignal.primaryAction && (
                  <button type="button" className="health-hud-btn" onClick={healthSignal.primaryAction.onClick}>
                    {healthSignal.primaryAction.label}
                  </button>
                )}
                {healthSignal.secondaryAction && (
                  <button type="button" className="health-hud-btn" onClick={healthSignal.secondaryAction.onClick}>
                    {healthSignal.secondaryAction.label}
                  </button>
                )}
                <button
                  type="button"
                  className="health-hud-dismiss"
                  aria-label="忽略提示"
                  onClick={() => {
                    setDismissedHealthKey(`${sessionId ?? ''}:${healthSignal.key}`);
                    repaintPane();
                  }}
                >
                  ×
                </button>
              </div>
            )}
          </div>
          <div className="pane-status-row pane-status-activity" data-occupied={hasActivity}>
            {hasActivity && activity && (
              <ActivityHud
                key={sessionId}
                activity={activity}
                now={now}
                suspended={effectiveMode === 'stream'}
                onInterrupt={onInterrupt}
                onInspectFile={onInspectFile}
                onRestoreFocus={() => {
                  if (effectiveMode !== 'stream' && (!dual || focused)) focusOnly(sessionId);
                }}
                onVacate={repaintPane}
              />
            )}
          </div>
          <div className="pane-status-row pane-status-delegation" data-occupied={hasDelegation}>
            {hasDelegation && delegates && onOpenDelegate && (
              <DelegationHud
                key={sessionId}
                delegates={delegates}
                cliTools={cliTools}
                now={now}
                suspended={effectiveMode === 'stream'}
                onOpen={onOpenDelegate}
                onRestoreFocus={() => {
                  if (effectiveMode !== 'stream' && (!dual || focused)) focusOnly(sessionId);
                }}
                onVacate={repaintPane}
              />
            )}
          </div>
        </div>
        {exited && noReplay && effectiveMode !== 'stream' && (
          <ExitedSummary card={card} transcriptPath={session?.transcriptPath} onOpenPath={onOpenPath} />
        )}
        {!!session?.queued && effectiveMode !== 'stream' && (
          <div className="pane-queued" data-testid="pane-queued">消息排队中，agent 空闲后自动发送</div>
        )}
        {effectiveMode === 'stream' && onSendMessage && onAnswerPrompt && (
          <StreamView
            key={sessionId ?? 'none'}
            task={task}
            project={project}
            projects={projects}
            session={session}
            streamState={streamState ?? null}
            activity={activity}
            context={context}
            delegates={delegates}
            onOpenDelegate={onOpenDelegate}
            privacy={privacy.on}
            onSwitchToTerminal={switchToTerminal}
            onInterrupt={onInterrupt}
            onInspectFile={onInspectFile}
            onNotice={onNotice}
            onFsMutation={onFsMutation}
            onSetFsClipboard={onSetFsClipboard}
            onCheckDirtyGuard={onCheckDirtyGuard}
            onSendMessage={onSendMessage}
            onAnswerPrompt={onAnswerPrompt}
          />
        )}
      </div>
      {session?.status === 'exited' && task && (
        <div className="pane-exited" data-testid="pane-exited">
          <span>会话已退出{session.exitCode ? `（退出码 ${session.exitCode}）` : ''}</span>
          {canResume(session) && (
            <button className="btn primary" data-testid="pane-resume" onClick={() => onResume(false)}>续接上次会话</button>
          )}
          <button className="btn" data-testid="pane-fresh" onClick={() => onResume(true)}>新开会话</button>
        </div>
      )}
      {!sessionId && (
        <div className="pane-empty">
          <span>从左侧选一个任务</span>
          <span className="pane-empty-hint">或按 <kbd>Alt</kbd><kbd>N</kbd> 在当前项目新建</span>
        </div>
      )}
    </div>
  );
}
